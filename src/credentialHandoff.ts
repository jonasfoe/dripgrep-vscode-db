import type { DbConnectionParams } from "./types";

export const DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS = [
  "dripgrep.dripview",
  "dripgrep.dripdb-mcp",
] as const;

export interface CredentialRecipientExports {
  receiveConnectionParams?(
    requestId: string,
    params: DbConnectionParams
  ): boolean | Promise<boolean>;
}

export interface ExtensionLookupLike {
  getExtension(id: string):
    | {
        isActive: boolean;
        exports: unknown;
        activate(): Thenable<unknown> | Promise<unknown>;
      }
    | undefined;
}

export function isTrustedCredentialRecipient(
  recipientId: string,
  trustedList: readonly string[]
): boolean {
  if (typeof recipientId !== "string") return false;
  const normalized = recipientId.trim().toLowerCase();
  if (!normalized) return false;
  return trustedList.some(
    (entry) =>
      typeof entry === "string" && entry.trim().toLowerCase() === normalized
  );
}

/**
 * Push database connection parameters directly to an explicitly trusted VS Code
 * extension's `receiveConnectionParams(requestId, params)` export rather than
 * returning credentials to arbitrary callers.
 */
export async function deliverCredentialsToRecipient(opts: {
  requestId: string;
  recipientId: string;
  trustedList: readonly string[];
  loadParams: () => Promise<DbConnectionParams | null>;
  extensions: ExtensionLookupLike;
}): Promise<boolean> {
  if (
    typeof opts.requestId !== "string" ||
    typeof opts.recipientId !== "string"
  ) {
    return false;
  }
  const cleanReqId = opts.requestId.trim();
  const cleanRecipient = opts.recipientId.trim();
  if (
    !cleanReqId ||
    !isTrustedCredentialRecipient(cleanRecipient, opts.trustedList)
  ) {
    return false;
  }

  const ext = opts.extensions.getExtension(cleanRecipient);
  if (!ext) {
    return false;
  }

  const params = await opts.loadParams();
  if (!params) {
    return false;
  }

  const exportsObj = (
    ext.isActive ? ext.exports : await ext.activate()
  ) as CredentialRecipientExports | undefined;
  if (typeof exportsObj?.receiveConnectionParams !== "function") {
    return false;
  }

  const accepted = await exportsObj.receiveConnectionParams(cleanReqId, params);
  return accepted !== false;
}
