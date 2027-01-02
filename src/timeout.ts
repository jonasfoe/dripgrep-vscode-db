export type TimeoutDialect = "mysql" | "postgres";

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;
export const DEFAULT_QUERY_TIMEOUT_MS = 5_000;
export const DEFAULT_CANCEL_GRACE_MS = 1_500;
export const DEFAULT_ROLLBACK_TIMEOUT_MS = 2_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;

export function clampFiniteInt(
  value: number,
  fallback: number,
  min: number,
  max: number
): number {
  const num =
    typeof value === "number" && Number.isFinite(value)
      ? Math.floor(value)
      : Math.floor(fallback);
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

export function formatQueryTimeoutError(
  timeoutMs: number,
  dialect: TimeoutDialect,
  detail?: string,
  settingName = "dripgrepDb.queryTimeoutMs"
): Error {
  const engineLabel = dialect === "postgres" ? "PostgreSQL" : "MySQL/MariaDB";
  const suffix = detail?.trim() ? ` (${detail.trim()})` : "";
  return new Error(
    `Query timed out after ${timeoutMs} ms (${engineLabel})${suffix}. ` +
      `The database query was cancelled. Adjust ${settingName} in DripDB settings if a longer timeout is needed.`
  );
}

export function formatConnectTimeoutError(
  timeoutMs: number,
  dialect: TimeoutDialect,
  phase = "connecting"
): Error {
  const engineLabel = dialect === "postgres" ? "PostgreSQL" : "MySQL/MariaDB";
  return new Error(
    `Timed out after ${timeoutMs} ms while ${phase} (${engineLabel}). ` +
      `Try Refresh Schema to reset the pool, or adjust dripgrepDb.connectTimeoutMs in DripDB settings.`
  );
}

export function isServerQueryTimeoutError(
  err: unknown,
  dialect: TimeoutDialect
): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const obj = err as { code?: unknown; errno?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const errno = typeof obj.errno === "number" ? obj.errno : undefined;
  const msg = typeof obj.message === "string" ? obj.message : "";

  if (dialect === "mysql") {
    return (
      errno === 3024 ||
      errno === 1969 ||
      code === "ER_QUERY_TIMEOUT" ||
      /maximum statement execution time exceeded|max_statement_time exceeded/i.test(
        msg
      )
    );
  }

  return code === "57014" && /statement timeout/i.test(msg);
}

export function acquireWithTimeout<T>(
  acquireFn: () => Promise<T>,
  timeoutMs: number,
  releaseLate: (conn: T) => void,
  onTimeoutError: () => Error,
  cancelToken?: {
    readonly isCancellationRequested: boolean;
    onCancellationRequested(listener: () => void): { dispose(): void };
  },
  onCancelledError: () => Error = () => new Error("SQL execution cancelled.")
): Promise<T> {
  const safeMs = clampFiniteInt(
    timeoutMs,
    DEFAULT_CONNECT_TIMEOUT_MS,
    100,
    MAX_TIMEOUT_MS
  );
  return new Promise<T>((resolve, reject) => {
    if (cancelToken?.isCancellationRequested) {
      reject(onCancelledError());
      return;
    }
    let settled = false;
    let cancelSub: { dispose(): void } | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      cancelSub?.dispose();
      cancelSub = undefined;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(onTimeoutError());
    }, safeMs);
    cancelSub = cancelToken?.onCancellationRequested(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(onCancelledError());
    });

    let acquirePromise: Promise<T>;
    try {
      acquirePromise = acquireFn();
    } catch (syncErr) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(syncErr);
      }
      return;
    }

    acquirePromise.then(
      (conn) => {
        if (settled) {
          try {
            releaseLate(conn);
          } catch {
            // Ignore late release failures after timeout/cancel.
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(conn);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

export async function runWithBoundedRollback(
  rollbackFn: () => Promise<unknown>,
  destroyFn: (err?: unknown) => void,
  releaseFn: () => void,
  tainted: boolean,
  timeoutMs = DEFAULT_ROLLBACK_TIMEOUT_MS
): Promise<void> {
  if (tainted) {
    try {
      destroyFn();
    } catch {
      // ignore destroy errors
    }
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rbPromise = rollbackFn();
    rbPromise.catch(() => {});
    await Promise.race([
      rbPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("ROLLBACK timed out"));
        }, clampFiniteInt(timeoutMs, DEFAULT_ROLLBACK_TIMEOUT_MS, 50, MAX_TIMEOUT_MS));
      }),
    ]);
    releaseFn();
  } catch (err) {
    try {
      destroyFn(err);
    } catch {
      // ignore destroy errors
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function runWithBoundedEnd(
  endFn: () => Promise<unknown>,
  destroyFn: () => void,
  timeoutMs = 1_500
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const endPromise = endFn();
    endPromise.catch(() => {});
    await Promise.race([
      endPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Connection close timed out"));
        }, clampFiniteInt(timeoutMs, 1_500, 50, MAX_TIMEOUT_MS));
      }),
    ]);
  } catch {
    try {
      destroyFn();
    } catch {
      // ignore destroy errors
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function raceWithCancelGrace<T>(opts: {
  fn: () => Promise<T>;
  timeoutMs: number;
  cancelGraceMs?: number;
  dialect: TimeoutDialect;
  settingName?: string;
  requestCancel: () => Promise<boolean>;
  forceDestroy: () => void;
}): Promise<T> {
  const {
    fn,
    timeoutMs,
    cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
    dialect,
    settingName,
    requestCancel,
    forceDestroy,
  } = opts;
  const safeTimeoutMs = clampFiniteInt(
    timeoutMs,
    DEFAULT_QUERY_TIMEOUT_MS,
    1,
    MAX_TIMEOUT_MS
  );
  const safeCancelGraceMs = clampFiniteInt(
    cancelGraceMs,
    DEFAULT_CANCEL_GRACE_MS,
    10,
    MAX_TIMEOUT_MS
  );

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let mainTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (mainTimer) {
        clearTimeout(mainTimer);
        mainTimer = undefined;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };

    const forceFail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        forceDestroy();
      } catch {
        // ignore destroy failures
      }
      reject(err);
    };

    const beginCancel = (reasonErr: Error) => {
      if (settled || graceTimer) return;
      graceTimer = setTimeout(() => {
        forceFail(reasonErr);
      }, safeCancelGraceMs);

      let cancelPromise: Promise<boolean>;
      try {
        cancelPromise = requestCancel();
      } catch {
        forceFail(reasonErr);
        return;
      }
      cancelPromise
        .then((sent) => {
          if (!sent && !settled) {
            forceFail(reasonErr);
          }
        })
        .catch(() => {
          if (!settled) {
            forceFail(reasonErr);
          }
        });
    };

    mainTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      beginCancel(
        formatQueryTimeoutError(safeTimeoutMs, dialect, undefined, settingName)
      );
    }, safeTimeoutMs);

    let fnPromise: Promise<T>;
    try {
      fnPromise = fn();
    } catch (syncErr) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(syncErr);
      return;
    }

    fnPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (timedOut) {
          reject(
            formatQueryTimeoutError(safeTimeoutMs, dialect, undefined, settingName)
          );
          return;
        }
        if (isServerQueryTimeoutError(err, dialect)) {
          const detail = err instanceof Error ? err.message : String(err);
          reject(
            formatQueryTimeoutError(safeTimeoutMs, dialect, detail, settingName)
          );
          return;
        }
        reject(err);
      }
    );
  });
}
