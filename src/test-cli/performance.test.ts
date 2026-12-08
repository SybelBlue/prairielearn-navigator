import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
