import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test, vi } from "vitest";
import { defaultAnalysisLimits, LineCounter, textLimitViolation } from "../core/analysisLimits";
import { loadConfig } from "../core/config";
import { positionLookup } from "../core/diagnostic";
import { findElements, scanHtml, scanHtmlAsync } from "../core/html";
import { createQuestionFileResolver } from "../core/questionFileResolver";
import { ReferenceIndex } from "../core/referenceIndex";
import { runRules } from "../core/rules/run";
import { SchemaStore } from "../core/schemas";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })); });
function fixture() { const root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-elements-")); roots.push(root); return root; }
function write(root: string, file: string, text: string) { const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); }

test("limits use UTF-8 sizes, exact boundaries, logical lines, and independent zero switches", () => {
  assert.equal(textLimitViolation("x".repeat(1024), { maxFileSizeKB: 1, maxFileLines: 0 }), undefined);
  assert.equal(textLimitViolation("é".repeat(513), { maxFileSizeKB: 1, maxFileLines: 0 })?.kind, "size");
  for (const newline of ["\n", "\r\n", "\r"]) {
    assert.equal(textLimitViolation(`a${newline}b`, { maxFileSizeKB: 0, maxFileLines: 2 }), undefined);
    assert.equal(textLimitViolation(`a${newline}b${newline}`, { maxFileSizeKB: 0, maxFileLines: 2 })?.kind, "lines");
  }
  assert.equal(textLimitViolation("x\n".repeat(20_000), { maxFileSizeKB: 0, maxFileLines: 0 }), undefined);
  assert.equal(textLimitViolation("x\n".repeat(10_000), defaultAnalysisLimits)?.kind, "lines");
});

test("line counting preserves mixed newline boundaries across every chunk split", () => {
  const text = "a\r\nb\rc\nd";
  for (let split = 0; split <= text.length; split++) {
    const allowed = new LineCounter(4), limited = new LineCounter(3);
    const parts = [text.slice(0, split), "", text.slice(split)];
    assert.ok(parts.every((part) => allowed.add(part) === undefined));
    const violation = parts.map((part) => limited.add(part)).find(Boolean);
    assert.deepEqual(violation, { kind: "lines", actual: 4, limit: 3 });
  }
});

test("scanner ignores comments, raw text, quoted fake tags, and distinguishes closing tags", () => {
  const source = '<!-- <my-el> --><SCRIPT>"<my-el>"</SCRIPT><textarea><my-el></textarea><MY-EL a=\"<my-el>\"/><my-el>\n</my-el>';
  const tags = scanHtml(source).filter((tag) => tag.name === "my-el");
  assert.deepEqual(tags.map((tag) => tag.closing), [false, false, true]);
  assert.deepEqual(tags.map((tag) => source.slice(tag.nameStart, tag.nameEnd)), ["MY-EL", "my-el", "my-el"]);
  const position = positionLookup("a\r\nb\rc\nd");
  assert.deepEqual(position(3), { line: 2, column: 1 });
  assert.deepEqual(position(7), { line: 4, column: 1 });
});

test("stray unterminated tags do not hide later elements, file checks, or dependencies", async () => {
  const root = fixture();
  write(root, "infoCourse.json", "{}");
  write(root, "questions/q/info.json", "{}");
  const html = "<p>Is 3 <x for x's value?</p><pl-figure file-name=\"missing.png\"><my-el/>";
  write(root, "questions/q/question.html", html);
  write(root, "elements/my-el/info.json", '{"controller":"main.py"}');
  write(root, "elements/my-el/main.py", "pass");
  assert.deepEqual(scanHtml(html, false).map((tag) => tag.name), ["p", "pl-figure", "my-el"]);
  assert.deepEqual((await scanHtmlAsync(html)).map((tag) => tag.name), ["p", "pl-figure", "my-el"]);
  const index = new ReferenceIndex(root, "2026-01-01");
  index.update(path.join(root, "questions/q/question.html"), html);
  assert.equal(index.elementUsageCount("my-el").uses, 1);
  assert.equal(index.usesIn(path.join(root, "questions/q/question.html"))[0]?.ref.value, "missing.png");
  const resolver = createQuestionFileResolver({ courseRoot: root, questions: [{ qid: "q", directory: "questions/q" }] });
  assert.ok((await resolver.resolveAll()).get("q")?.files.some((file) => file.path === "elements/my-el/main.py"));
  // Each failed opener must not rescan the same tail (quadratic recovery).
  const start = performance.now();
  assert.equal(scanHtml("<x ".repeat(100_000) + "'\n<my-el/>").at(-1)?.name, "my-el");
  assert.ok(performance.now() - start < 1000);
});

test("tag-like math and apostrophes do not hide later figures or custom dependencies", async () => {
  const root = fixture();
  write(root, "questions/q/info.json", "{}");
  write(root, "elements/my-el/info.json", '{"controller":"main.py"}');
  write(root, "elements/my-el/main.py", "pass");
  const sources = [
    `<p>If $n <k $ it's empty.</p><pl-figure file-name="a.png"></pl-figure><pl-figure file-name="b.png"></pl-figure><p>That's all.</p>`,
    '<p>$0 <x \\le 1$ <pl-figure file-name="g.png"></pl-figure></p>',
  ];
  for (const source of sources) {
    const html = source + '<my-el data-note = \'<pl-figure file-name="hidden.png"/>\' other=unquoted"value/>';
    const expected = source === sources[0] ? ["a.png", "b.png"] : ["g.png"];
    assert.deepEqual(findElements(html, "pl-figure").map((tag) => tag.attributes.get("file-name")?.value), expected);
    assert.deepEqual((await scanHtmlAsync(html)).map((tag) => tag.name), scanHtml(html, false).map((tag) => tag.name));
    const file = path.join(root, "questions/q/question.html");
    write(root, "questions/q/question.html", html);
    const index = new ReferenceIndex(root, "2026-01-01"); index.update(file, html);
    assert.deepEqual(index.usesIn(file).map((use) => use.ref.value), expected);
    assert.equal(index.elementUsageCount("my-el").uses, 1);
    const resolver = createQuestionFileResolver({ courseRoot: root, questions: [{ qid: "q", directory: "questions/q" }] });
    assert.ok((await resolver.resolveAll()).get("q")?.files.some((file) => file.path === "elements/my-el/main.py"));
    const diagnostics = await runRules(file, html, { courseRoot: root, config: { ...loadConfig(root).config, rules: { schema: "off" } }, schemas: new SchemaStore({ cacheDir: path.join(root, "cache") }) });
    assert.equal(diagnostics.filter((d) => d.code === "prairielearn-navigator/pl-figure-file-exist").length, expected.length);
  }
});

test("less-than characters in unquoted values preserve references and element uses", async () => {
  const root = fixture();
  const file = path.join(root, "questions/q/question.html");
  const options = { courseRoot: root, config: { ...loadConfig(root).config, rules: { schema: "off" as const } }, schemas: new SchemaStore({ cacheDir: path.join(root, "cache") }) };
  for (const prefix of ["", "<x stray "]) {
    const html = prefix + "<pl-figure file-name=a<b.png>";
    assert.equal(findElements(html, "pl-figure")[0]?.attributes.get("file-name")?.value, "a<b.png");
    assert.equal((await scanHtmlAsync(html)).filter((tag) => tag.name === "pl-figure").length, 1);
    const index = new ReferenceIndex(root, "2026-01-01"); index.update(file, html);
    assert.equal(index.elementUsageCount("pl-figure").uses, 1);
    assert.deepEqual(index.usesIn(file).map((use) => use.ref.value), ["a<b.png"]);
    assert.equal((await runRules(file, html, options)).filter((d) => d.code === "prairielearn-navigator/pl-figure-file-exist").length, 1);
    const dynamic = findElements(prefix + "<pl-figure file-name={{params.a<b}}>", "pl-figure");
    assert.equal(dynamic[0]?.attributes.get("file-name")?.value, "{{params.a<b}}");
  }
});

test("element occurrences survive definition creation/removal without rescanning HTML", () => {
  const index = new ReferenceIndex("/course", "2026-01-01");
  const file = "/course/questions/q/question.html";
  index.update(file, "<my-el></my-el>\n<my-el/>");
  assert.deepEqual(index.filesUnder("/course/questions/q"), [file]);
  assert.deepEqual(index.filesUnder("/course/questions/other"), []);
  assert.equal(index.elementUsesOf("my-el").length, 2);
  assert.equal(index.elementDefinition("my-el"), undefined);
  index.update("/course/elements/my-el/info.json", '{"controller":"main.py"}');
  assert.equal(index.elementDefinition("my-el")?.controller, "/course/elements/my-el/main.py");
  index.remove("/course/elements/my-el/info.json");
  assert.equal(index.elementUsesIn(file).length, 2);
  index.update(file, "<!-- <my-el> -->");
  assert.equal(index.elementUsesOf("my-el").length, 0);
  index.remove(file);
  assert.deepEqual(index.filesUnder("/course/questions/q"), []);
  const disabled = new ReferenceIndex("/course", "2026-01-01", false);
  disabled.update(file, '<my-el/><pl-figure file-name="x.png"/>');
  assert.equal(disabled.elementUsesIn(file).length, 0);
  assert.equal(disabled.usesIn(file).length, 0);
});

test("partial indexes suppress conclusions requiring omitted files", async () => {
  const root = fixture();
  const index = new ReferenceIndex(root, "2026-01-01");
  index.skippedFiles.add(path.join(root, "courseInstances/x/assessments/a/infoAssessment.json"));
  const { config } = loadConfig(root);
  const diagnostics = await runRules(path.join(root, "questions/q/info.json"), '{"title":"Q"}', {
    courseRoot: root, config: { ...config, rules: { schema: "off" } }, references: index,
    schemas: new SchemaStore({ cacheDir: path.join(root, "cache") }),
  });
  assert.deepEqual(diagnostics, []);
});

test("catalog fetches names and aliases once, persists offline, and shadowing obeys the editor switch", async () => {
  const root = fixture();
  const sha = "a".repeat(40);
  let requests = 0;
  const store = new SchemaStore({ cacheDir: root, fetch: async (url) => {
    requests++;
    const body = url.includes("/contents/docs/elements") ? [{ name: "pl-thing.md", type: "file" }]
      : url.includes("/contents/") ? [{ name: "pl-thing", type: "dir", sha: "b".repeat(40) }]
      : { additionalNames: ["pl-old-thing"] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  } });
  const catalog = await store.getElements(sha);
  assert.equal(catalog?.get("pl_old_thing")?.name, "pl-thing");
  assert.match(catalog!.get("pl-thing")!.docs, new RegExp(`/blob/${sha}/docs/elements/pl-thing.md$`));
  assert.equal(await store.getElements(sha), catalog);
  assert.equal(requests, 3);
  const offline = new SchemaStore({ cacheDir: root, fetch: async () => { throw new Error("offline"); } });
  assert.equal((await offline.getElements(sha))?.size, catalog?.size);
  const { config } = loadConfig(root);
  const options = { courseRoot: root, config: { ...config, plVersion: sha, rules: { schema: "off" as const } }, schemas: offline };
  const diagnostics = await runRules(path.join(root, "elements/pl-old-thing/info.json"), "{}", options);
  assert.equal(diagnostics[0]?.severity, "error");
  assert.match(diagnostics[0]?.message ?? "", /shadows built-in/);
  assert.deepEqual(await runRules(path.join(root, "elements/pl-old-thing/info.json"), "{}", { ...options, elements: false }), []);
});

test("optional docs failures retain the catalog and retry without persisting degraded URLs", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const root = fixture(), version = "a".repeat(40);
  let docsRequests = 0;
  const store = new SchemaStore({ cacheDir: root, fetch: async (url) => {
    const failed = url.includes("/contents/docs/elements") && ++docsRequests === 1;
    const body = url.includes("/contents/docs/elements") ? [{ name: "pl-thing.md", type: "file" }]
      : url.includes("/contents/") ? [{ name: "pl-thing", type: "dir", sha: "b".repeat(40) }]
      : { additionalNames: ["pl-old"] };
    return { ok: !failed, status: failed ? 429 : 200, text: async () => JSON.stringify(body), json: async () => body };
  } });
  const fallback = await store.getElements(version);
  assert.equal(fallback?.get("pl_old")?.name, "pl-thing");
  assert.match(fallback!.get("pl-thing")!.docs, /docs\/elements\/index.md$/);
  assert.equal(fs.existsSync(path.join(root, version, "elements.json")), false);
  assert.equal(await store.getElements(version), fallback);
  assert.equal(docsRequests, 1);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  const restored = await store.getElements(version);
  assert.match(restored!.get("pl-thing")!.docs, /docs\/elements\/pl-thing.md$/);
  assert.equal(docsRequests, 2);
  assert.equal(await store.getElements(version), restored);
});

test("a transient element failure preserves other entries and retries the failed metadata", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const root = fixture(), version = "a".repeat(40);
  let failingRequests = 0, goodRequests = 0;
  const store = new SchemaStore({ cacheDir: root, fetch: async (url) => {
    const failed = url.endsWith("/pl-retry/info.json") && ++failingRequests === 1;
    if (url.endsWith("/pl-good/info.json")) { goodRequests++; }
    const body = url.includes("/contents/docs/elements") ? []
      : url.includes("/contents/") ? [
        { name: "pl-good", type: "dir", sha: "b".repeat(40) },
        { name: "pl-retry", type: "dir", sha: "c".repeat(40) },
      ] : { additionalNames: [url.includes("pl-good") ? "pl-old-good" : "pl-old-retry"] };
    return { ok: !failed, status: failed ? 503 : 200, text: async () => JSON.stringify(body), json: async () => body };
  } });
  const partial = await store.getElements(version);
  assert.equal(partial?.get("pl_old_good")?.name, "pl-good");
  assert.equal(partial?.has("pl-retry"), false);
  assert.equal(fs.existsSync(path.join(root, version, "elements.json")), false);
  assert.equal(await store.getElements(version), partial);
  assert.equal(failingRequests, 1);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  const restored = await store.getElements(version);
  assert.equal(restored?.get("pl_old_retry")?.name, "pl-retry");
  assert.equal(failingRequests, 2); assert.equal(goodRequests, 1);
  assert.equal(await store.getElements(version), restored);
});

test("a failed catalog version lookup can recover in the same store", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const root = fixture(); let lookups = 0;
  const store = new SchemaStore({ cacheDir: root, fetch: async (url) => {
    const failed = url.includes("/commits?") && ++lookups === 1;
    const body = url.includes("/commits?") ? [{ sha: "a".repeat(40) }]
      : url.includes("/contents/docs/elements") ? []
      : url.includes("/contents/") ? [{ name: "pl-thing", type: "dir", sha: "b".repeat(40) }] : {};
    return { ok: !failed, status: failed ? 403 : 200, text: async () => JSON.stringify(body), json: async () => body };
  } });
  assert.equal(await store.getElements("2026-01-01"), undefined);
  assert.equal(await store.getElements("2026-01-01"), undefined);
  assert.equal(lookups, 1);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  assert.equal((await store.getElements("2026-01-01"))?.has("pl-thing"), true);
  assert.equal(lookups, 2);
});

for (const catalogDelay of [0, 5 * 60_000 - 1000]) {
  test(`catalog retry shares a schema lookup deadline after a ${catalogDelay}ms delay`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now(), root = fixture();
    let lookups = 0;
    const store = new SchemaStore({ cacheDir: root, fetch: async (url) => {
      const failed = url.includes("/commits?") && ++lookups === 1;
      const body = url.includes("/commits?") ? [{ sha: "a".repeat(40) }]
        : url.includes("/contents/docs/elements") ? []
        : url.includes("/contents/") ? [{ name: "pl-thing", type: "dir", sha: "b".repeat(40) }] : {};
      return { ok: !failed, status: failed ? 403 : 200, text: async () => JSON.stringify(body), json: async () => body };
    } });
    assert.equal(await store.get("infoQuestion", "2026-01-01"), undefined);
    vi.setSystemTime(start + catalogDelay);
    assert.equal(await store.getElements("2026-01-01"), undefined);
    vi.setSystemTime(start + 5 * 60_000 - 1);
    assert.equal(await store.getElements("2026-01-01"), undefined);
    assert.equal(lookups, 1);
    vi.setSystemTime(start + 5 * 60_000);
    assert.equal((await store.getElements("2026-01-01"))?.has("pl-thing"), true);
    assert.equal(lookups, 2);
  });
}

test("resolver links element bundles, extensions, inherited uses, and targeted invalidation", async () => {
  const root = fixture();
  write(root, "infoCourse.json", "{}");
  for (const qid of ["base", "child", "unrelated"]) {
    write(root, `questions/${qid}/info.json`, qid === "child" ? '{"template":"base"}' : "{}");
    write(root, `questions/${qid}/question.html`, qid === "base" ? "<my-el/><pl-figure/>" : "<div/>");
  }
  write(root, "elements/my-el/info.json", '{"controller":"main.py","dependencies":{"clientFilesCourseScripts":["shared.js"]}}');
  write(root, "elements/my-el/main.py", "pass");
  write(root, "elements/my-el/view.mustache", "hello");
  write(root, "clientFilesCourse/shared.js", "");
  write(root, "elementExtensions/pl-figure/a/info.json", "{}");
  write(root, "elementExtensions/pl-figure/a/extension.py", "pass");
  const resolver = createQuestionFileResolver({ courseRoot: root, questions: ["base", "child", "unrelated"].map((qid) => ({ qid, directory: `questions/${qid}` })) });
  const resolutions = await resolver.resolveAll();
  const child = resolutions.get("child")!;
  assert.equal(child.complete, true);
  for (const file of ["elements/my-el/main.py", "elements/my-el/view.mustache", "clientFilesCourse/shared.js", "elementExtensions/pl-figure/a/extension.py"]) {
    assert.equal(child.files.find((entry) => entry.path === file)?.provenance, "course-level");
  }
  assert.deepEqual((await resolver.update(["clientFilesCourse/shared.js"])).affectedQids, ["base", "child"]);
  write(root, "elementExtensions/pl-figure/b/info.json", "{}");
  assert.deepEqual((await resolver.update(["elementExtensions/pl-figure/b/info.json"])).affectedQids, ["base", "child"]);
  fs.rmSync(path.join(root, "elements/my-el"), { recursive: true });
  const deleted = await resolver.update(["elements/my-el"]);
  assert.deepEqual(deleted.affectedQids, ["base", "child"]);
  assert.equal(deleted.resolutions.get("child")?.complete, true);
  assert.ok(!deleted.resolutions.get("child")?.files.some((file) => file.path.startsWith("elements/my-el/")));
  write(root, "elements/my-el/info.json", '{"controller":"main.py"}');
  write(root, "elements/my-el/main.py", "pass");
  assert.equal((await resolver.update(["elements/my-el/info.json"])).resolutions.get("child")?.complete, true);
  // Previously ordinary tags also become dependencies when a definition appears.
  write(root, "elements/div/info.json", '{"controller":"div.py"}');
  write(root, "elements/div/div.py", "pass");
  assert.deepEqual((await resolver.update(["elements/div/info.json"])).affectedQids, ["child", "unrelated"]);
});

for (const name of ["div", "pl-figure"]) {
  test(`deleting a local ${name} definition restores static HTML/built-in resolution`, async () => {
    const root = fixture();
    write(root, "questions/q/info.json", "{}");
    write(root, "questions/q/question.html", `<${name}/>`);
    write(root, `elements/${name}/info.json`, '{"controller":"main.py"}');
    write(root, `elements/${name}/main.py`, "pass");
    const resolver = createQuestionFileResolver({ courseRoot: root, questions: [{ qid: "q", directory: "questions/q" }] });
    assert.ok((await resolver.resolveAll()).get("q")?.files.some((file) => file.path === `elements/${name}/main.py`));
    fs.rmSync(path.join(root, "elements", name), { recursive: true });
    const removed = (await resolver.update([`elements/${name}`])).resolutions.get("q")!;
    assert.equal(removed.complete, true);
    assert.deepEqual(removed.diagnostics, []);
    assert.ok(!removed.files.some((file) => file.path.startsWith(`elements/${name}/`)));
    write(root, `elements/${name}/info.json`, '{"controller":"main.py"}');
    write(root, `elements/${name}/main.py`, "pass");
    assert.ok((await resolver.update([`elements/${name}`])).resolutions.get("q")?.files.some((file) => file.path === `elements/${name}/main.py`));
  });
}

test("dotted directory deletions invalidate only their descendants", async () => {
  const root = fixture();
  for (const [qid, directory] of [["q", "lib.v2"], ["other", "lib.v20"]]) {
    write(root, `questions/${qid}/info.json`, JSON.stringify({ dependencies: { clientFilesCourseScripts: [`${directory}/x.js`] } }));
    write(root, `questions/${qid}/question.html`, "");
    write(root, `clientFilesCourse/${directory}/x.js`, "");
  }
  const resolver = createQuestionFileResolver({ courseRoot: root, questions: ["q", "other"].map((qid) => ({ qid, directory: `questions/${qid}` })) });
  await resolver.resolveAll();
  fs.rmSync(path.join(root, "clientFilesCourse/lib.v2"), { recursive: true });
  const removed = await resolver.update(["clientFilesCourse/lib.v2"]);
  assert.deepEqual(removed.affectedQids, ["q"]);
  assert.equal(removed.resolutions.get("q")?.complete, false);
  write(root, "clientFilesCourse/lib.v2/x.js", "");
  const restored = await resolver.update(["clientFilesCourse/lib.v2"]);
  assert.deepEqual(restored.affectedQids, ["q"]);
  assert.equal(restored.resolutions.get("q")?.complete, true);
});
