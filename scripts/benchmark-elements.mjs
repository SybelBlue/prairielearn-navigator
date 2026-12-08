import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

// Compare the feature against the pre-change implementation, in an isolated
// checkout. No tracked files are written. Requires `npm run compile-tests`.
const baseRef = process.env.PL_NAVIGATOR_PERF_BASE_REF?.trim();
if (!baseRef) {
  throw new Error("Set PL_NAVIGATOR_PERF_BASE_REF to the pre-change Git revision before running test:perf.");
}
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "pl-element-perf-"));
try {
  const archive = execFileSync("git", ["archive", baseRef, "src", "tsconfig.json"], { cwd: root, maxBuffer: Infinity });
  execFileSync("tar", ["-x", "-C", temporary], { input: archive });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(temporary, "node_modules"), "dir");
  execFileSync(path.join(root, "node_modules/.bin/tsc"), ["-p", temporary, "--outDir", path.join(temporary, "out")]);
  const baselineIndex = require(path.join(temporary, "out/core/referenceIndex.js")).indexCourse;
  const currentIndex = require(path.join(root, "out/core/referenceIndex.js")).indexCourse;
  const course = path.join(temporary, "course");
  const qids = Array.from({ length: 10_000 }, (_, i) => `q${i}`);
  const html = Array.from({ length: 30 }, (_, i) => `<el-${i % 100} a="x"></el-${i % 100}>`).join("\n");
  const sources = qids.flatMap((qid) => [
    [`/course/questions/${qid}/info.json`, JSON.stringify({ title: qid, tags: ["test"] })],
    [`/course/questions/${qid}/question.html`, html],
  ]);
  for (let i = 0; i < 100; i++) {
    sources.push([`/course/elements/el-${i}/info.json`, '{"controller":"main.py"}']);
    sources.push([`/course/elementExtensions/el-${i}/ext/info.json`, "{}"]);
  }
  for (const [file, text] of sources) {
    const target = path.join(course, file.slice("/course/".length));
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text);
  }
  function measure(indexCourse) {
    global.gc?.();
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    const index = indexCourse(course, "2026-12-08");
    const coldMs = performance.now() - start;
    global.gc?.();
    const heapBytes = process.memoryUsage().heapUsed - before;
    const edits = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      index.update(path.join(course, `questions/q${i}/question.html`), html);
      edits.push(performance.now() - start);
    }
    edits.sort((a, b) => a - b);
    return { index, coldMs, heapBytes, editP95Ms: edits[Math.floor(edits.length * .95)] };
  }
  // Warm JIT and measure multiple times to reduce startup skew.
  measure(baselineIndex); measure(currentIndex);
  const samples = [];
  let after;
  for (let i = 0; i < 3; i++) {
    const before = measure(baselineIndex);
    after = measure(currentIndex);
    samples.push({ baselineColdMs: before.coldMs, currentColdMs: after.coldMs,
      coldOverheadPercent: 100 * (after.coldMs / before.coldMs - 1),
      additionalHeapMiB: (after.heapBytes - before.heapBytes) / 1048576,
      editP95Ms: after.editP95Ms });
  }
  const median = (key) => samples.map((sample) => sample[key]).sort((a, b) => a - b)[1];
  const dense = '<el-0 data-value="xxxxxxxxxxxxxxxx"></el-0>'.repeat(24_000);
  let active = true, last = performance.now(), maximumGap = 0;
  const heartbeat = () => {
    const now = performance.now(); maximumGap = Math.max(maximumGap, now - last); last = now;
    if (active) { setImmediate(heartbeat); }
  };
  setImmediate(heartbeat);
  await after.index.updateAsync(path.join(course, "questions/q0/question.html"), dense);
  maximumGap = Math.max(maximumGap, performance.now() - last); active = false;
  const result = {
    baselineRef: baseRef,
    questions: qids.length, occurrences: 300_000,
    baselineColdMs: median("baselineColdMs"), currentColdMs: median("currentColdMs"),
    coldOverheadPercent: median("coldOverheadPercent"),
    additionalHeapMiB: median("additionalHeapMiB"),
    editP95Ms: median("editP95Ms"),
    denseDocumentKiB: dense.length / 1024,
    denseDocumentMaxTaskMs: maximumGap,
    samples,
  };
  console.log(JSON.stringify(result, null, 2));
  if (result.coldOverheadPercent > 20 || result.additionalHeapMiB > 64 || result.editP95Ms >= 16) {
    process.exitCode = 1;
  }
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
