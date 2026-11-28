import * as vscode from "vscode";
import type { ConnectionMetadata, MysqlConnectionParams } from "./types";

const CONNECTIONS_KEY = "dripgrepDb.connections.v1";
const SECRET_PREFIX = "dripgrepDb.password.";

export class ConnectionStore implements vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.changeEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  public list(): ConnectionMetadata[] {
    const raw = this.context.globalState.get<ConnectionMetadata[]>(
      CONNECTIONS_KEY,
      []
    );
    return Array.isArray(raw) ? [...raw] : [];
  }

  public get(id: string): ConnectionMetadata | undefined {
    return this.list().find((c) => c.id === id);
  }

  public async getWithSecret(
    id: string
  ): Promise<MysqlConnectionParams | null> {
    const meta = this.get(id);
    if (!meta) return null;
    const password =
      (await this.context.secrets.get(`${SECRET_PREFIX}${id}`)) ?? "";
    return {
      ...meta,
      password,
      readOnly: true,
    };
  }

  public async save(
    meta: ConnectionMetadata,
    password?: string
  ): Promise<void> {
    const all = this.list();
    const idx = all.findIndex((c) => c.id === meta.id);
    if (idx >= 0) {
      all[idx] = meta;
    } else {
      all.push(meta);
    }
    await this.context.globalState.update(CONNECTIONS_KEY, all);
    if (password !== undefined) {
      await this.context.secrets.store(`${SECRET_PREFIX}${meta.id}`, password);
    }
    this.changeEmitter.fire();
  }

  public async delete(id: string): Promise<void> {
    const all = this.list().filter((c) => c.id !== id);
    await this.context.globalState.update(CONNECTIONS_KEY, all);
    await this.context.secrets.delete(`${SECRET_PREFIX}${id}`);
    this.changeEmitter.fire();
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}
