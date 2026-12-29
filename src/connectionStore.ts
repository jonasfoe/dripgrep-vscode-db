import type { ConnectionMetadata, DbConnectionParams } from "./types";

export const CONNECTIONS_KEY = "dripgrepDb.connections.v1";
export const SHARED_CONNECTIONS_SECRET_KEY = "dripgrepDb.sharedConnections.v1";
const SECRET_PREFIX = "dripgrepDb.password.";

export interface DisposableLike {
  dispose(): void;
}

export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  onDidChange?: (listener: (e: { key: string }) => unknown) => DisposableLike;
}

export interface ConnectionStoreContext {
  globalState: MementoLike;
  secrets: SecretStorageLike;
}

const VALID_SSL_MODES = new Set(["require", "pin-cert", "disable", "skip-verify"]);

function isValidConnectionMetadata(value: unknown): value is ConnectionMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.trim().length > 0 &&
    typeof obj.name === "string" &&
    obj.name.trim().length > 0 &&
    typeof obj.host === "string" &&
    typeof obj.port === "number" &&
    Number.isInteger(obj.port) &&
    obj.port >= 1 &&
    obj.port <= 65535 &&
    typeof obj.database === "string" &&
    typeof obj.user === "string" &&
    (obj.dialect === "mysql" || obj.dialect === "postgres") &&
    typeof obj.ssl === "string" &&
    VALID_SSL_MODES.has(obj.ssl)
  );
}

function parseConnectionMetadataArray(raw: string): ConnectionMetadata[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return null;
    }
    if (!parsed.every(isValidConnectionMetadata)) {
      return null;
    }
    return parsed.map((c) => ({ ...c }));
  } catch {
    return null;
  }
}

export class ConnectionStore implements DisposableLike {
  private readonly listeners = new Set<() => void>();
  private readonly secretChangeSub?: DisposableLike;
  private cached: ConnectionMetadata[] | undefined;
  private lastSerialized: string | undefined;
  private loadPromise: Promise<ConnectionMetadata[]> | undefined;

  public readonly onDidChange = (listener: () => void): DisposableLike => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  constructor(private readonly context: ConnectionStoreContext) {
    this.secretChangeSub = this.context.secrets.onDidChange?.((e) => {
      if (e.key === SHARED_CONNECTIONS_SECRET_KEY) {
        void this.handleExternalSharedChange();
      }
    });
  }

  private fireChange(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Ignore listener errors so other subscribers still receive updates.
      }
    }
  }

  private readLegacyGlobalState(): ConnectionMetadata[] {
    const raw = this.context.globalState.get<unknown>(CONNECTIONS_KEY, []);
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.filter(isValidConnectionMetadata).map((c) => ({ ...c }));
  }

  private async mirrorGlobalState(all: ConnectionMetadata[]): Promise<void> {
    try {
      await this.context.globalState.update(CONNECTIONS_KEY, all);
    } catch {
      // Best-effort backup mirror.
    }
  }

  public ready(): Promise<ConnectionMetadata[]> {
    if (this.cached !== undefined) {
      return Promise.resolve([...this.cached]);
    }
    if (!this.loadPromise) {
      this.loadPromise = this.loadInitial().finally(() => {
        this.loadPromise = undefined;
      });
    }
    return this.loadPromise;
  }

  private async loadInitial(): Promise<ConnectionMetadata[]> {
    let rawShared: string | undefined;
    try {
      rawShared = await this.context.secrets.get(SHARED_CONNECTIONS_SECRET_KEY);
    } catch {
      rawShared = undefined;
    }

    const legacy = this.readLegacyGlobalState();
    const legacySerialized = JSON.stringify(legacy);

    if (rawShared !== undefined) {
      const parsed = parseConnectionMetadataArray(rawShared);
      if (parsed !== null) {
        this.cached = parsed;
        this.lastSerialized = rawShared;
        if (legacySerialized !== rawShared) {
          await this.mirrorGlobalState(parsed);
          this.fireChange();
        }
        return [...parsed];
      }
    }

    this.cached = legacy;
    if (legacy.length > 0) {
      const serialized = legacySerialized;
      this.lastSerialized = serialized;
      try {
        await this.context.secrets.store(SHARED_CONNECTIONS_SECRET_KEY, serialized);
      } catch {
        // Keep local globalState data usable even if SecretStorage write fails.
      }
    }
    return [...legacy];
  }

  private async handleExternalSharedChange(): Promise<void> {
    let rawShared: string | undefined;
    try {
      rawShared = await this.context.secrets.get(SHARED_CONNECTIONS_SECRET_KEY);
    } catch {
      return;
    }

    if (rawShared === undefined || rawShared === this.lastSerialized) {
      return;
    }

    const parsed = parseConnectionMetadataArray(rawShared);
    if (parsed === null) {
      return;
    }

    this.cached = parsed;
    this.lastSerialized = rawShared;
    await this.mirrorGlobalState(parsed);
    this.fireChange();
  }

  public list(): ConnectionMetadata[] {
    if (this.cached !== undefined) {
      return [...this.cached];
    }
    return this.readLegacyGlobalState();
  }

  public get(id: string): ConnectionMetadata | undefined {
    return this.list().find((c) => c.id === id);
  }

  public async getWithSecret(id: string): Promise<DbConnectionParams | null> {
    await this.ready();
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
    await this.ready();
    if (password !== undefined) {
      await this.context.secrets.store(`${SECRET_PREFIX}${meta.id}`, password);
    }
    const all = this.list();
    const idx = all.findIndex((c) => c.id === meta.id);
    if (idx >= 0) {
      all[idx] = meta;
    } else {
      all.push(meta);
    }
    const serialized = JSON.stringify(all);
    this.cached = all;
    this.lastSerialized = serialized;
    await this.mirrorGlobalState(all);
    try {
      await this.context.secrets.store(SHARED_CONNECTIONS_SECRET_KEY, serialized);
    } catch {
      // Keep local save resilient if OS keyring/SecretStorage fails transiently.
    }
    this.fireChange();
  }

  public async delete(id: string): Promise<void> {
    await this.ready();
    const all = this.list().filter((c) => c.id !== id);
    const serialized = JSON.stringify(all);
    this.cached = all;
    this.lastSerialized = serialized;
    await this.mirrorGlobalState(all);
    try {
      // Explicitly persist "[]" on last-item deletion so it replicates across windows
      // and never resurrects from stale profile-scoped globalState.
      await this.context.secrets.store(SHARED_CONNECTIONS_SECRET_KEY, serialized);
    } catch {
      // Best-effort shared store update.
    }
    await this.context.secrets.delete(`${SECRET_PREFIX}${id}`);
    this.fireChange();
  }

  public dispose(): void {
    this.secretChangeSub?.dispose();
    this.listeners.clear();
  }
}
