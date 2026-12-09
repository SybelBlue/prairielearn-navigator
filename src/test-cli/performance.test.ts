import * as assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";

test("the element benchmark requires an explicit nonempty baseline", () => {
  for (const value of [undefined, "   "]) {
    const env = { ...process.env };
    delete env.PL_NAVIGATOR_PERF_BASE_REF;
    if (value !== undefined) { env.PL_NAVIGATOR_PERF_BASE_REF = value; }
    const result = spawnSync(process.execPath, [path.resolve(__dirname, "../../scripts/benchmark-elements.mjs")], { env, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Set PL_NAVIGATOR_PERF_BASE_REF to the pre-change Git revision/);
    assert.equal(result.stdout, "");
  }
});

test("the element benchmark extracts baseline archives larger than one MiB", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-perf-archive-"));
  try {
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "scripts"));
    fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/padding.txt"), "x".repeat(2 * 1024 * 1024));
    fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");
    fs.copyFileSync(path.resolve(__dirname, "../../scripts/benchmark-elements.mjs"), path.join(root, "scripts/benchmark-elements.mjs"));
    // Stop at compilation, after verifying the real archive was extracted.
    fs.writeFileSync(path.join(root, "node_modules/.bin/tsc"), '#!/usr/bin/env node\nconst fs = require("node:fs"); const path = require("node:path");\nconsole.error("EXTRACTED_BYTES=" + fs.statSync(path.join(process.argv[3], "src/padding.txt")).size); process.exit(17);\n', { mode: 0o755 });
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "src", "tsconfig.json"], { cwd: root });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Baseline"], { cwd: root });
    const result = spawnSync(process.execPath, [path.join(root, "scripts/benchmark-elements.mjs")], {
      cwd: root, env: { ...process.env, PL_NAVIGATOR_PERF_BASE_REF: "HEAD" }, encoding: "utf8",
    });
    assert.equal(result.status, 1); // The intentional compiler failure.
    assert.match(result.stderr, /EXTRACTED_BYTES=2097152/);
    assert.doesNotMatch(result.stderr, /ENOBUFS/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
