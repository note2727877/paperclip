import { describe, expect, it } from "vitest";
import { createEnvironmentFlaAvailabilityResolver } from "../services/provider-recovery/fla-availability-config.js";

const AGENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INPUT = { agentId: AGENT, connectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", flaClientId: "client:1" };

describe("R3-H FLA availability configuration", () => {
  it("resolves nothing without an endpoint", async () => {
    const resolve = createEnvironmentFlaAvailabilityResolver({ PAPERCLIP_FLA_AVAILABILITY_TOKEN: "t" });
    expect(await resolve(INPUT)).toBeNull();
  });

  it("resolves nothing without a credential for this client", async () => {
    const resolve = createEnvironmentFlaAvailabilityResolver({
      PAPERCLIP_FLA_AVAILABILITY_URL: "http://fla.test",
      PAPERCLIP_FLA_CLIENT_TOKENS: JSON.stringify({ "client:2": "other" }),
    });
    expect(await resolve(INPUT)).toBeNull();
  });

  it("prefers the per-client credential and falls back to the single token", async () => {
    const perClient = createEnvironmentFlaAvailabilityResolver({
      PAPERCLIP_FLA_AVAILABILITY_URL: "http://fla.test/",
      PAPERCLIP_FLA_CLIENT_TOKENS: JSON.stringify({ "client:1": "client-token" }),
      PAPERCLIP_FLA_AVAILABILITY_TOKEN: "single-token",
    });
    expect(await perClient(INPUT)).toEqual({ baseUrl: "http://fla.test", token: "client-token" });
    const single = createEnvironmentFlaAvailabilityResolver({
      PAPERCLIP_FLA_AVAILABILITY_URL: "http://fla.test",
      PAPERCLIP_FLA_AVAILABILITY_TOKEN: "single-token",
    });
    expect(await single(INPUT)).toEqual({ baseUrl: "http://fla.test", token: "single-token" });
  });

  it("fails closed on malformed client tokens", async () => {
    const resolve = createEnvironmentFlaAvailabilityResolver({
      PAPERCLIP_FLA_AVAILABILITY_URL: "http://fla.test",
      PAPERCLIP_FLA_CLIENT_TOKENS: "{not json",
    });
    expect(await resolve(INPUT)).toBeNull();
  });
});
