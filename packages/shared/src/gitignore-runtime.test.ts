import { execSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// packages/shared/src/ is three levels below the repo root
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// check-ignore needs a git work tree. The test only cares about the rule in the
// repository's .gitignore, so exercise it in a disposable repository initialised
// with that exact file instead of depending on this checkout's git metadata
// (which may be a worktree pointer, a linked worktree or absent in a build copy).
const disposableRepo = mkdtempSync(path.join(tmpdir(), "paperclip-gitignore-"));
execSync("git init -q", { cwd: disposableRepo });
cpSync(path.join(REPO_ROOT, ".gitignore"), path.join(disposableRepo, ".gitignore"));

afterAll(() => {
  rmSync(disposableRepo, { recursive: true, force: true });
});

describe("gitignore: .paperclip-runtime/", () => {
  it("ignores files under .paperclip-runtime/ via the explicit gitignore rule", () => {
    const output = execSync(
      "git check-ignore -v .paperclip-runtime/codex/home/auth.json",
      { cwd: disposableRepo, encoding: "utf8" },
    ).trim();
    // Output format: <source>:<line>:<pattern>\t<path>
    // Asserts that the rule comes from .gitignore and matches .paperclip-runtime/
    expect(output).toMatch(/^\.gitignore:\d+:\.paperclip-runtime\//);
  });
});
