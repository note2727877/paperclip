/**
 * R3-H: deployment configuration for the read-only FLA availability probe.
 *
 * The probe needs the FLA base URL and the Coding Group client credential of
 * the agent that owns a recovery. This resolver reads them from the process
 * environment:
 *
 *   PAPERCLIP_FLA_AVAILABILITY_URL   FLA origin, e.g. https://fla.internal
 *   PAPERCLIP_FLA_CLIENT_TOKENS      JSON object { "<clientId>": "<token>" }
 *   PAPERCLIP_FLA_AVAILABILITY_TOKEN one token, used when no per-client entry
 *
 * Credentials are held only in memory by the availability client. Nothing here
 * logs, persists or returns them in an error message. Missing configuration is
 * not treated as availability: the recovery stays WAITING_FOR_PROVIDER.
 */
import type { FlaAvailabilityResolver } from "./scheduler.js";

export interface FlaAvailabilityEnvironment {
  PAPERCLIP_FLA_AVAILABILITY_URL?: string;
  PAPERCLIP_FLA_CLIENT_TOKENS?: string;
  PAPERCLIP_FLA_AVAILABILITY_TOKEN?: string;
}

function parseClientTokens(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const tokens: Record<string, string> = {};
    for (const [clientId, token] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof token === "string" && token.length > 0) tokens[clientId] = token;
    }
    return tokens;
  } catch {
    return {};
  }
}

export function createEnvironmentFlaAvailabilityResolver(
  env: FlaAvailabilityEnvironment = process.env,
): FlaAvailabilityResolver {
  return async (input) => {
    const baseUrl = env.PAPERCLIP_FLA_AVAILABILITY_URL?.trim().replace(/\/+$/, "") ?? "";
    if (!baseUrl) return null;
    const token = parseClientTokens(env.PAPERCLIP_FLA_CLIENT_TOKENS)[input.flaClientId]
      ?? env.PAPERCLIP_FLA_AVAILABILITY_TOKEN?.trim()
      ?? null;
    if (!token) return null;
    return { baseUrl, token };
  };
}
