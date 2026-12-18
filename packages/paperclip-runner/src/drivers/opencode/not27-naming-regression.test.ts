/**
 * NOT-27 naming regression: the preserved incident catalog must agree with the
 * canonical tool names, and the OpenCode-facing instructions must name the
 * tools OpenCode actually registers. Expectations are literal on purpose; they
 * must not be derived from the code under test.
 */
import { describe, expect, it } from "vitest";
import { PRP_BLOCK_TOOL_NAME, PRP_COMPLETION_TOOL_NAME } from "../../contracts/completion-result.js";
import { PAPERCLIP_EXECUTION_PROMPT } from "../../contracts/runtime-context-prompts.js";
import { canonicalOpenCodeMcpToolName } from "./mcp-bridge.js";
import {
  OPENCODE_MCP_SERVER_NAME,
  alignOpenCodeCompletionToolNames,
} from "./opencode-server-driver.js";

/** Preserved NOT-27 incident catalog (NOT27-RECONCILIATION.md section 2). */
const NOT27_PRESERVED = {
  registered: ["paperclip_paperclip_finish", "paperclip_paperclip_block"],
  modelCalled: ["paperclip_finish"],
  prompt: ["paperclip_finish", "paperclip_block"],
} as const;

const completionTools = [PRP_COMPLETION_TOOL_NAME, PRP_BLOCK_TOOL_NAME];

describe("NOT-27 naming regression", () => {
  it("uses the OpenCode MCP server key the preserved catalog recorded", () => {
    expect(OPENCODE_MCP_SERVER_NAME).toBe("paperclip");
    expect(NOT27_PRESERVED.registered).toEqual([
      `${OPENCODE_MCP_SERVER_NAME}_paperclip_finish`,
      `${OPENCODE_MCP_SERVER_NAME}_paperclip_block`,
    ]);
  });

  it("canonicalizes the preserved NOT-27 names to the completion contract", () => {
    expect(NOT27_PRESERVED.registered.map(canonicalOpenCodeMcpToolName))
      .toEqual([PRP_COMPLETION_TOOL_NAME, PRP_BLOCK_TOOL_NAME]);
    expect(NOT27_PRESERVED.modelCalled.map(canonicalOpenCodeMcpToolName))
      .toEqual([PRP_COMPLETION_TOOL_NAME]);
  });

  it("instructs only names OpenCode registers, never the legacy standalone names", () => {
    const aligned = alignOpenCodeCompletionToolNames(PAPERCLIP_EXECUTION_PROMPT, completionTools);
    expect(aligned).toContain("`paperclip_paperclip_finish`");
    expect(aligned).toContain("`paperclip_paperclip_block`");
    expect(aligned).not.toMatch(/(?<![\w])paperclip_finish\b/);
    expect(aligned).not.toMatch(/(?<![\w])paperclip_block\b/);
  });
});
