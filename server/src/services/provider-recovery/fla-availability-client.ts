/**
 * R2-G: authenticated, read-only FLA availability client.
 *
 * Talks to FLA's `GET /api/provider-availability` using the agent's own Coding
 * Group client credential. It never sends an inference request, never mutates
 * eligibility, never logs the credential, and fails closed on any error or
 * unexpected response.
 */
import type { FlaEligibilityPort, FlaEligibilityReadout } from "./index.js";

export const FLA_AVAILABILITY_SCHEMA = "fla.provider-availability.v1";

export interface FlaAvailabilityRoute {
  routeId: string;
  platform: string;
  modelId: string;
  routeKind: string;
  eligibilityState: string;
  accountRef: string;
  approvedForCoding: boolean;
  exhausted: boolean;
  resetAtMs: number | null;
  lastEvaluatedAt: string;
  availabilityKnown: boolean;
}

export interface FlaAvailabilityReport {
  schema: string;
  checkedAt: string;
  agentRef: string;
  clientRef: string;
  connectionRef: string | null;
  approvedFreeRouteAvailable: boolean;
  availabilityKnown: boolean;
  retryAtMs: number | null;
  routes: FlaAvailabilityRoute[];
}

export interface FlaAvailabilityClientOptions {
  baseUrl: string;
  /** Agent client credential. Held in memory; never logged or persisted. */
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

/** Strict, non-secret response validation. Unknown shapes are rejected. */
export function parseAvailabilityReport(body: unknown): FlaAvailabilityReport {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") throw new Error("availability response is not an object");
  if (b.schema !== FLA_AVAILABILITY_SCHEMA) throw new Error("availability response schema mismatch");
  if (typeof b.agentRef !== "string") throw new Error("availability response is missing agentRef");
  if (typeof b.clientRef !== "string") throw new Error("availability response is missing clientRef");
  if (typeof b.approvedFreeRouteAvailable !== "boolean") throw new Error("availability response is missing approvedFreeRouteAvailable");
  if (typeof b.availabilityKnown !== "boolean") throw new Error("availability response is missing availabilityKnown");
  if (!isFiniteNumberOrNull(b.retryAtMs)) throw new Error("availability response has an invalid retryAtMs");
  if (!Array.isArray(b.routes)) throw new Error("availability response is missing routes");
  const routes = b.routes.map((raw): FlaAvailabilityRoute => {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r.routeId !== "string" || typeof r.platform !== "string" ||
        typeof r.eligibilityState !== "string" || typeof r.accountRef !== "string" ||
        typeof r.approvedForCoding !== "boolean" || typeof r.exhausted !== "boolean" ||
        !isFiniteNumberOrNull(r.resetAtMs)) {
      throw new Error("availability response has an invalid route entry");
    }
    return {
      routeId: r.routeId,
      platform: r.platform,
      modelId: typeof r.modelId === "string" ? r.modelId : "",
      routeKind: typeof r.routeKind === "string" ? r.routeKind : "",
      eligibilityState: r.eligibilityState,
      accountRef: r.accountRef,
      approvedForCoding: r.approvedForCoding,
      exhausted: r.exhausted,
      resetAtMs: r.resetAtMs,
      lastEvaluatedAt: typeof r.lastEvaluatedAt === "string" ? r.lastEvaluatedAt : "",
      availabilityKnown: r.availabilityKnown === true,
    };
  });
  return {
    schema: b.schema,
    checkedAt: typeof b.checkedAt === "string" ? b.checkedAt : "",
    agentRef: b.agentRef,
    clientRef: b.clientRef,
    connectionRef: typeof b.connectionRef === "string" ? b.connectionRef : null,
    approvedFreeRouteAvailable: b.approvedFreeRouteAvailable,
    availabilityKnown: b.availabilityKnown,
    retryAtMs: b.retryAtMs,
    routes,
  };
}

export class FlaAvailabilityClient implements FlaEligibilityPort {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: FlaAvailabilityClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async read(input: { agentId: string; connectionId: string; flaClientId: string }): Promise<FlaEligibilityReadout> {
    const url = new URL(`${this.baseUrl}/api/provider-availability`);
    if (input.connectionId) url.searchParams.set("connectionId", input.connectionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new Error(`FLA availability request failed with HTTP ${response.status}`);
    const report = parseAvailabilityReport(await response.json());
    // The credential identifies the agent; a report for another agent is never trusted.
    if (report.agentRef !== `agent:${input.agentId}`) throw new Error("FLA availability response is for a different agent");
    if (input.flaClientId.startsWith("client:") && report.clientRef !== input.flaClientId) {
      throw new Error("FLA availability response is for a different client");
    }
    if (!report.availabilityKnown) {
      return { approvedFreeRouteAvailable: false, retryAtMs: report.retryAtMs, detail: "availability_unknown" };
    }
    return {
      approvedFreeRouteAvailable: report.approvedFreeRouteAvailable === true,
      retryAtMs: report.retryAtMs,
      detail: `routes=${report.routes.length} approved=${report.routes.filter((r) => r.approvedForCoding).length}`,
    };
  }
}
