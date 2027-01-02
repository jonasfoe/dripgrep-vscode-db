import * as vscode from "vscode";
import { engineFor, type FullEngineOptions } from "./connectionPrompts";
import { ConnectionStore } from "./connectionStore";
import {
  DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
  deliverCredentialsToRecipient,
} from "./credentialHandoff";
import { formatEndpoint } from "./engineCommon";
import {
  formatDripDbUri,
  formatSearchSourceId,
  parseDripDbUri,
  parseSearchSourceId,
} from "./glob";
import { MysqlEngine } from "./mysqlEngine";
import { PostgresEngine } from "./postgresEngine";
import type {
  ConnectionMetadata,
  DataSearchSourceConnection,
  DataSearchSourceQuery,
  DbConnectionParams,
  DripGrepDbApi,
  SearchEvent,
} from "./types";

export interface ProviderApiDeps {
  store: ConnectionStore;
  mysqlEngine: MysqlEngine;
  postgresEngine: PostgresEngine;
  getEngineOptions: () => FullEngineOptions;
}

export function createDripGrepDbApi(deps: ProviderApiDeps): DripGrepDbApi {
  const { store, mysqlEngine, postgresEngine, getEngineOptions } = deps;

  const resolveParamsForUri = async (
    uri: string
  ): Promise<DbConnectionParams> => {
    const parsed = parseDripDbUri(uri);
    if (!parsed) throw new Error(`Invalid DripDB URI: ${uri}`);
    const params = await store.getWithSecret(parsed.id);
    if (!params || params.dialect !== parsed.dialect) {
      throw new Error(`Connection '${parsed.id}' not found.`);
    }
    if (parsed.database) {
      return { ...params, database: parsed.database };
    }
    return params;
  };

  return {
    version: 1,

    onDidChangeConnections(listener: () => void) {
      return store.onDidChange(listener);
    },

    async listConnections(): Promise<DataSearchSourceConnection[]> {
      await store.ready();
      const out: DataSearchSourceConnection[] = [];
      for (const c of store.list()) {
        out.push({
          id: c.id,
          uri: formatDripDbUri(c.dialect, c.id),
          name: c.name,
          detail: formatEndpoint(c),
          format: c.dialect,
          defaultEnabled: c.database ? c.defaultEnabled : false,
          ...(c.allowWrite === true ? { allowWrite: true } : {}),
        });
        for (const db of c.extraSearchDatabases ?? []) {
          if (!db || db === c.database) continue;
          out.push({
            id: formatSearchSourceId(c.id, db),
            uri: formatDripDbUri(c.dialect, c.id, db),
            name: `${c.name} / ${db}`,
            detail: formatEndpoint(c, db),
            format: c.dialect,
            defaultEnabled: true,
            ...(c.allowWrite === true ? { allowWrite: true } : {}),
          });
        }
      }
      return out;
    },

    async search(
      query: DataSearchSourceQuery,
      emit: (events: SearchEvent[]) => void,
      token
    ): Promise<void> {
      await store.ready();
      const opts = getEngineOptions();
      const allConns = store.list();
      const knownIds = new Set(allConns.map((c) => c.id));
      const byId = new Map(allConns.map((c) => [c.id, c]));
      const seen = new Set<string>();
      const targets: Array<{
        conn: ConnectionMetadata;
        database: string;
        isExtra: boolean;
      }> = [];
      for (const reqId of query.connectionIds) {
        const parsed = parseSearchSourceId(reqId, knownIds);
        if (!parsed) continue;
        const conn = byId.get(parsed.connId);
        if (!conn) continue;
        const effectiveDb = parsed.database ?? conn.database;
        if (!effectiveDb) continue;
        const dedupeKey = `${conn.id}\0${effectiveDb}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        targets.push({
          conn,
          database: effectiveDb,
          isExtra: Boolean(parsed.database && parsed.database !== conn.database),
        });
      }
      await Promise.all(
        targets.map(async ({ conn, database, isExtra }) => {
          if (token.isCancellationRequested) return;
          const baseParams = await store.getWithSecret(conn.id);
          if (!baseParams || token.isCancellationRequested) return;
          const params = { ...baseParams, database };
          const eng = engineFor(params.dialect, mysqlEngine, postgresEngine);
          await eng.searchConnection(
            params,
            query,
            opts,
            emit,
            () => token.isCancellationRequested,
            isExtra
              ? formatDripDbUri(params.dialect, params.id, database)
              : undefined
          );
        })
      );
    },

    async deliverCredentials(
      uri: string,
      requestId: string,
      recipientExtensionId = "dripgrep.dripview"
    ): Promise<boolean> {
      const parsed = parseDripDbUri(uri);
      if (!parsed) return false;
      const inspected = vscode.workspace
        .getConfiguration("dripgrepDb")
        .inspect<string[]>("trustedCredentialExtensions");
      const trusted =
        inspected?.globalValue ?? [...DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS];
      return deliverCredentialsToRecipient({
        requestId,
        recipientId: recipientExtensionId,
        trustedList: Array.isArray(trusted) ? trusted : [],
        loadParams: async () => {
          const base = await store.getWithSecret(parsed.id);
          if (!base || base.dialect !== parsed.dialect) return null;
          return parsed.database && parsed.database !== base.database
            ? {
                ...base,
                database: parsed.database,
                name: `${base.name} / ${parsed.database}`,
              }
            : base;
        },
        extensions: vscode.extensions,
      });
    },

    async getSchema(uri: string, getOpts?: { forceRefresh?: boolean }) {
      const params = await resolveParamsForUri(uri);
      return engineFor(params.dialect, mysqlEngine, postgresEngine).getSchema(
        params,
        getEngineOptions(),
        Boolean(getOpts?.forceRefresh)
      );
    },

    async getTableData(uri, table, page, pageSize, sortCol, sortDir, where) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).getTableData(
        params,
        table,
        page,
        pageSize,
        sortCol,
        sortDir,
        opts.queryTimeoutMs,
        where,
        opts
      );
    },

    async describeTable(uri, table) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).describeTable(params, table, opts.queryTimeoutMs, opts);
    },

    async getTableDdl(uri, table) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).getTableDdl(params, table, opts.queryTimeoutMs, opts);
    },

    async countTableRows(uri, table) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).countTableRows(params, table, opts.queryTimeoutMs, opts);
    },

    async runReadOnlyQuery(uri, sql) {
      const params = await resolveParamsForUri(uri);
      const opts = getEngineOptions();
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).runReadOnlyQuery(params, sql, opts.queryTimeoutMs, opts);
    },

    async executeUserSql(uri, sql, userOpts, token) {
      const params = await resolveParamsForUri(uri);
      if (!userOpts.readOnly && params.allowWrite !== true) {
        throw new Error(
          `Write access is disabled for connection "${params.name}". Enable Write Access in DripDB to run read/write SQL.`
        );
      }
      const engineOpts = getEngineOptions();
      const timeoutMs =
        userOpts.timeoutMs !== undefined
          ? userOpts.timeoutMs
          : engineOpts.userSqlTimeoutMs;
      return engineFor(
        params.dialect,
        mysqlEngine,
        postgresEngine
      ).executeUserSql(
        params,
        sql,
        { ...userOpts, timeoutMs },
        engineOpts,
        token
      );
    },

    async listDatabases(uri) {
      const params = await resolveParamsForUri(uri);
      return engineFor(params.dialect, mysqlEngine, postgresEngine).listDatabases(
        params,
        getEngineOptions()
      );
    },
  };
}
