/**
 * R2-G: OpenCode adapter side of durable provider recovery.
 *
 * The adapter does not own the database or the recovery state machine. It
 * recognises FLA's explicit `free_providers_exhausted` signal (as opposed to an
 * ordinary provider error) and reports the identity of the session it was
 * running so the Paperclip recovery service can checkpoint it.
 */
import path from "node:path";

export interface ProviderExhaustionSignal {
  exhausted: boolean;
  code: string | null;
  type: string | null;
  httpStatus: number | null;
  retryAtMs: number | null;
  retrySource: "retry-after" | "body" | "unknown";
  source: "stdout" | "stderr" | "parsed" | null;
}

const EXHAUSTION_CODE = "free_providers_exhausted";
const EXHAUSTION_TYPE = "rate_limit_error";

function emptySignal(): ProviderExhaustionSignal {
  return { exhausted: false, code: null, type: null, httpStatus: null, retryAtMs: null, retrySource: "unknown", source: null };
}

function fromObject(value: unknown, source: ProviderExhaustionSignal["source"]): ProviderExhaustionSignal | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const nested = (obj.error && typeof obj.error === "object") ? obj.error as Record<string, unknown> : undefined;
  const code = typeof obj.code === "string" ? obj.code : typeof nested?.code === "string" ? nested.code : null;
  const type = typeof obj.type === "string" ? obj.type : typeof nested?.type === "string" ? nested.type : null;
  const status = typeof obj.status === "number" ? obj.status : typeof obj.statusCode === "number" ? obj.statusCode : null;
  if (code !== EXHAUSTION_CODE) return null;
  const retryRaw = obj.retryAtMs ?? nested?.retryAtMs;
  const retryAt = typeof retryRaw === "number" && Number.isFinite(retryRaw) ? retryRaw : null;
  const retryAtIso = typeof obj.retryAt === "string" && Number.isFinite(Date.parse(obj.retryAt)) ? Date.parse(obj.retryAt) : null;
  const retryAtMs = retryAt ?? retryAtIso;
  return {
    exhausted: type === EXHAUSTION_TYPE,
    code, type, httpStatus: status, retryAtMs,
    retrySource: retryAtMs == null ? "unknown" : "body",
    source,
  };
}

function scanText(text: string, source: "stdout" | "stderr"): ProviderExhaustionSignal | null {
  if (!text || !text.includes(EXHAUSTION_CODE)) return null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.includes(EXHAUSTION_CODE)) continue;
    const start = trimmed.indexOf("{");
    if (start >= 0) {
      try {
        const found = fromObject(JSON.parse(trimmed.slice(start)), source);
        if (found) return found;
      } catch { /* not a single JSON object on this line */ }
    }
    // A structured line that could not be parsed still proves the signal but
    // gives no trustworthy type/status, so it is not treated as exhaustion.
    return { ...emptySignal(), code: EXHAUSTION_CODE, source };
  }
  return null;
}

/**
 * Only FLA's explicit `free_providers_exhausted` with the rate-limit type is
 * exhaustion. A generic 500, a timeout, an auth error or an ordinary 429 is
 * left to normal FLA failover.
 */
export function detectProviderExhaustion(input: {
  stdout?: string;
  stderr?: string;
  parsedErrorMessage?: string | null;
  parsedErrorCode?: string | null;
  exitCode?: number | null;
}): ProviderExhaustionSignal {
  if (input.parsedErrorCode === EXHAUSTION_CODE) {
    return { ...emptySignal(), exhausted: true, code: EXHAUSTION_CODE, type: EXHAUSTION_TYPE, source: "parsed" };
  }
  const fromParsed = fromObject({ code: input.parsedErrorCode, type: EXHAUSTION_TYPE, message: input.parsedErrorMessage }, "parsed");
  if (fromParsed) return fromParsed;
  const fromErr = scanText(input.stderr ?? "", "stderr");
  if (fromErr) return fromErr;
  const fromOut = scanText(input.stdout ?? "", "stdout");
  if (fromOut) return fromOut;
  return emptySignal();
}

export interface RecoverySessionIdentity {
  sessionId: string | null;
  cwd: string;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
}

/**
 * The adapter's existing `canResumeSession` rule: a saved session is only
 * resumed when its id exists and its cwd matches the execution cwd. The
 * recovery checkpoint records the same identity.
 */
export function canResumeOpenCodeSession(input: {
  sessionId: string | null;
  sessionCwd: string | null;
  executionCwd: string;
}): boolean {
  if (!input.sessionId) return false;
  if (!input.sessionCwd) return true;
  return path.resolve(input.sessionCwd).toLowerCase() === path.resolve(input.executionCwd).toLowerCase();
}

export function recoverySessionIdentity(input: {
  sessionId: string | null;
  executionCwd: string;
  workspaceId?: string | null;
  repoUrl?: string | null;
  repoRef?: string | null;
}): RecoverySessionIdentity {
  return {
    sessionId: input.sessionId,
    cwd: input.executionCwd,
    workspaceId: input.workspaceId ?? null,
    repoUrl: input.repoUrl ?? null,
    repoRef: input.repoRef ?? null,
  };
}
