import * as assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";

const mock = vi.hoisted(() => {
  class Emitter<T> {
    listeners = new Set<(value: T) => void>();
    event = (listener: (value: T) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
    fire(value: T) { this.listeners.forEach((listener) => listener(value)); }
    dispose() { this.listeners.clear(); }
  }
  class Uri {
    scheme = "file";
    authority = "";
    query = "";
    fragment = "";
    constructor(readonly fsPath: string) {}
    get path() { return this.fsPath; }
    static file(file: string) { return new Uri(file); }
    with(change: { path?: string }) { return new Uri(change.path ?? this.fsPath); }
    toString() { return `${this.scheme}://${this.fsPath}`; }
    toJSON() { return { scheme: this.scheme, path: this.fsPath }; }
  }
  class Position { constructor(readonly line: number, readonly character: number) {} }
  class Range { constructor(readonly start: Position, readonly end: Position) {} }
  class Location { constructor(readonly uri: Uri, readonly range: Range) {} }
  const changes = new Emitter<{ affectsConfiguration: (section: string) => boolean }>();
  const textChanges = new Emitter<{ document: unknown }>();
  const closes = new Emitter<unknown>();
  const tabs = new Emitter<{ closed: unknown[] }>();
  const settings = new Map<string, unknown>();
  const documents: unknown[] = [];
  const files: Uri[] = [];
  const commands = new Map<string, (...args: never[]) => unknown>();
  const groups: { tabs: { input: unknown }[] }[] = [];
  const watchers: { create: Emitter<Uri>; change: Emitter<Uri>; remove: Emitter<Uri> }[] = [];
  const vscode = {
    EventEmitter: Emitter, Uri, Position, Range, Location,
    StatusBarAlignment: { Right: 1 }, TabInputText: class {}, TabInputTextDiff: class {},
    workspace: {
      textDocuments: documents,
      getConfiguration: () => ({ get: (name: string, fallback?: unknown) => settings.get(name) ?? fallback }),
      onDidChangeConfiguration: changes.event, onDidChangeTextDocument: textChanges.event, onDidCloseTextDocument: closes.event,
      onDidOpenTextDocument: new Emitter<unknown>().event,
      findFiles: async () => [...files],
      createFileSystemWatcher: () => {
        const watcher = { create: new Emitter<Uri>(), change: new Emitter<Uri>(), remove: new Emitter<Uri>() }; watchers.push(watcher);
        return { onDidCreate: watcher.create.event, onDidChange: watcher.change.event, onDidDelete: watcher.remove.event, dispose() {} };
      },
      asRelativePath: (uri: Uri) => uri.fsPath,
      openTextDocument: async (uri: Uri) => ({ uri }),
    },
    window: {
      activeTextEditor: undefined as { document: { uri: Uri } } | undefined,
      createStatusBarItem: () => ({ text: "", tooltip: "", command: "", show() {}, hide() {}, dispose() {} }),
      tabGroups: { all: groups, onDidChangeTabs: tabs.event },
      onDidChangeActiveTextEditor: new Emitter<unknown>().event,
      showWarningMessage: async () => undefined,
      showQuickPick: async (items: { label: string; file: string }[]) => items[0],
      showTextDocument: async () => ({}),
    },
    commands: { registerCommand: (name: string, command: (...args: never[]) => unknown) => {
      commands.set(name, command); return { dispose: () => commands.delete(name) };
    } },
    languages: { createDiagnosticCollection: () => ({ dispose() {} }) },
  };
  return { vscode, settings, documents, files, changes, textChanges, closes, tabs, commands, groups, watchers, Emitter };
});
vi.mock("vscode", () => mock.vscode);

import { AnalysisPolicy } from "../analysisPolicy";
import { loadConfig } from "../core/config";
import { ReferenceIndexCache } from "../filewatchers/referenceIndexCache";
import { CourseCache } from "../filewatchers/courseCache";
import { ConfigProvider } from "../providers/config";
import { QuestionCache } from "../filewatchers/questionCache";
import { automaticText } from "../providers/fileEdits";
import { ElementProvider } from "../providers/elements";
import * as html from "../core/html";
import { courseRelativePath } from "../core/courseFiles";
import { isCheckable, runRules } from "../core/rules/run";
import { SchemaStore } from "../core/schemas";
import { FileReferenceProvider } from "../providers/fileReferences";
import { RuleDiagnosticCollection } from "../providers/diagnostics";
import { AssessmentCache } from "../filewatchers/assessmentCache";

let root: string;
let policy: AnalysisPolicy;
const disposables: { dispose(): void }[] = [];
function write(file: string, text: string) { const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text); return target; }
function referenceCache(getRoot: (uri: { fsPath: string }) => string = () => root, debounceMs = 0) {
  const courseChanges = new mock.Emitter<string[]>();
  const configChanges = new mock.Emitter<void>();
  const cache = new ReferenceIndexCache({ getCourseIdFor: getRoot, onUpdated: courseChanges.event } as unknown as CourseCache,
    { configFor: () => loadConfig(root).config, onChanged: configChanges.event } as unknown as ConfigProvider, debounceMs);
  disposables.push(cache);
  return { cache, configChanges, courseChanges };
}

async function questionCache() {
  const courses = new mock.Emitter<string[]>();
  const cache = new QuestionCache({ getCourseIdFor: () => root, onUpdated: courses.event,
    getQuestionIdFor: (uri: { fsPath: string }) => ({ courseId: root, localId: path.relative(path.join(root, "questions"), path.dirname(uri.fsPath)) }),
  } as unknown as CourseCache);
  disposables.push(cache);
  await (cache as unknown as { fileWatcher: { refreshPromise: Promise<void> } }).fileWatcher.refreshPromise;
  return cache;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-editor-cache-"));
  mock.settings.clear(); mock.documents.length = 0; mock.files.length = 0; mock.watchers.length = 0; mock.groups.length = 0;
  mock.vscode.window.activeTextEditor = undefined;
  policy = new AnalysisPolicy((uri) => isCheckable(courseRelativePath(root, uri.fsPath))); disposables.push(policy);
});
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); disposables.splice(0).reverse().forEach((d) => d.dispose()); vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });

test("large files outside analysis inputs neither get measured nor make the course incomplete", async () => {
  mock.settings.set("analysis.maxFileLines", 1);
  mock.settings.set("analysis.maxFileSizeKB", 1);
  const guarded = policy.guard({ provideCodeLenses: (_document: unknown) => ["lens"] });
  for (const file of ["clientFilesCourse/data.csv", "clientFilesCourse/min.js", "questions/q/server.py"]) {
    const uri = mock.vscode.Uri.file(write(file, "x".repeat(2048)));
    const getText = vi.fn(() => { throw new Error("Non-input was measured"); });
    const document = { uri, version: 1, lineCount: 20_000, getText };
    assert.deepEqual(await guarded.provideCodeLenses(document), ["lens"]);
    assert.equal(getText.mock.calls.length, 0);
    assert.equal(await policy.readText(uri.fsPath), undefined);
    mock.closes.fire(document);
    assert.equal(policy.completeFor(root), true);
  }
  const uri = mock.vscode.Uri.file(write("questions/q/question.html", "x\nx"));
  assert.equal(policy.allowDocument({ uri, version: 1, lineCount: 2 } as never), false);
  assert.equal(policy.completeFor(root), false);
});

test("post-read limits use the violation directly when URI paths are normalized", async () => {
  mock.settings.set("analysis.maxFileLines", 0);
  mock.settings.set("analysis.maxFileSizeKB", 1);
  const file = write("questions/Case/info.json", "{}");
  const normalized = new mock.vscode.Uri(file.replace("/Case/", "/case/"));
  vi.spyOn(mock.vscode.Uri, "file").mockReturnValueOnce(normalized);
  // Model a file growing after stat; the caller and recorded URI spellings differ.
  const stat = fs.promises.stat.bind(fs.promises);
  vi.spyOn(fs.promises, "stat").mockImplementationOnce(async (...args) => {
    const before = await stat(...args); fs.writeFileSync(file, "x".repeat(8 * 1024 * 1024)); return before;
  });
  const read = vi.spyOn(fs, "read"), close = vi.spyOn(fs, "close");
  syncBuiltinESMExports();
  assert.equal(await policy.readText(file), undefined);
  assert.equal(policy.completeFor(root), false);
  assert.equal(read.mock.calls.length, 1);
  assert.equal((read.mock.calls[0] as unknown[])[3], 1025);
  assert.equal(close.mock.calls.length, 1);
});

test("disk reads stop on the first chunk exceeding the line limit when both limits are set", async () => {
  mock.settings.set("analysis.maxFileSizeKB", 128);
  mock.settings.set("analysis.maxFileLines", 3);
  const file = write("questions/q/question.html", "x\n".repeat(32_768));
  const read = vi.spyOn(fs, "read"), close = vi.spyOn(fs, "close");
  syncBuiltinESMExports();
  assert.equal(await policy.readText(file), undefined);
  assert.equal(read.mock.calls.length, 1);
  assert.equal((read.mock.calls[0] as unknown[])[3], 16_384);
  assert.equal(close.mock.calls.length, 1);
  assert.equal(policy.completeFor(root), false);
});

for (const kind of ["size", "lines"]) {
  test(`a close error preserves a known ${kind} violation and its warning`, async () => {
    mock.settings.set("analysis.maxFileSizeKB", 1);
    mock.settings.set("analysis.maxFileLines", 1);
    const file = write("questions/q/question.html", "{}");
    const uri = mock.vscode.Uri.file(file);
    mock.vscode.window.activeTextEditor = { document: { uri } };
    const stat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, "stat").mockImplementationOnce(async (...args) => {
      const before = await stat(...args); fs.writeFileSync(file, kind === "size" ? "x".repeat(2048) : "x\nx"); return before;
    });
    const failure = Object.assign(new Error("Close failed"), { code: "EIO" });
    const close = fs.close.bind(fs);
    vi.spyOn(fs, "close").mockImplementation((fd, callback) => close(fd, () => callback?.(failure)));
    syncBuiltinESMExports();
    const warning = vi.spyOn(mock.vscode.window, "showWarningMessage");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    assert.equal(await policy.readText(file), undefined);
    assert.equal(policy.completeFor(root), false);
    assert.equal(warning.mock.calls.length, 1);
    assert.deepEqual(errors.mock.calls, [[`prairielearn -- error closing analysis input ${file}:`, failure]]);
  });
}

test("bounded disk reads preserve UTF-8 characters split across chunks", async () => {
  const text = "x".repeat(16_383) + "😀\r\ny";
  const uri = mock.vscode.Uri.file(write("questions/q/question.html", text));
  mock.settings.set("analysis.maxFileLines", 2);
  assert.equal(await policy.readText(uri.fsPath), text);
  assert.equal(policy.readTextSync(uri), text);
});

test("line-only disk reads preserve CRLF split across the bounded read chunks", async () => {
  const text = "x".repeat(16_383) + "\r\ny";
  const uri = mock.vscode.Uri.file(write("questions/q/question.html", text));
  mock.settings.set("analysis.maxFileSizeKB", 0);
  mock.settings.set("analysis.maxFileLines", 2);
  assert.equal(await policy.readText(uri.fsPath), text);
  assert.equal(policy.readTextSync(uri), text);
  mock.settings.set("analysis.maxFileLines", 1);
  assert.equal(await policy.readText(uri.fsPath), undefined);
  assert.equal(policy.readTextSync(uri), undefined);
});

test("Analyse Anyway survives model disposal and lasts until the last text or diff tab closes", async () => {
  mock.settings.set("analysis.maxFileLines", 1);
  const uri = mock.vscode.Uri.file(write("questions/q/question.html", "x\nx"));
  const document = { uri, version: 1, lineCount: 2 };
  assert.equal(policy.allowDocument(document as never), false);
  const textTab = { input: Object.assign(new mock.vscode.TabInputText(), { uri }) };
  const diffTab = { input: Object.assign(new mock.vscode.TabInputTextDiff(), { original: Object.assign(mock.vscode.Uri.file(uri.fsPath), { scheme: "git" }), modified: uri }) };
  mock.groups.push({ tabs: [textTab, diffTab] });
  await mock.commands.get("prairielearn-navigator.analyseFileAnyway")!(uri as never);
  let changes = 0; policy.onChanged(() => changes++);
  mock.closes.fire(document);
  assert.equal(policy.allowDocument(document as never), true);
  mock.groups[0].tabs = [diffTab]; mock.tabs.fire({ closed: [textTab] });
  assert.equal(policy.allowDocument(document as never), true);
  assert.equal(changes, 0);
  mock.groups[0].tabs = []; mock.tabs.fire({ closed: [diffTab] });
  assert.equal(policy.allowDocument(document as never), false);
  assert.equal(changes, 1);
});

test("a reused document restores its warning and incomplete status after an override closes", async () => {
  mock.settings.set("analysis.maxFileLines", 1);
  const uri = mock.vscode.Uri.file(write("questions/q/question.html", "x\nx"));
  const document = { uri, version: 1, lineCount: 2 };
  mock.vscode.window.activeTextEditor = { document };
  const warnings = vi.spyOn(mock.vscode.window, "showWarningMessage");
  assert.equal(policy.allowDocument(document as never), false);
  assert.equal(warnings.mock.calls.length, 1);
  await mock.commands.get("prairielearn-navigator.analyseFileAnyway")!(uri as never);
  assert.equal(policy.allowDocument(document as never), true);
  assert.equal(policy.completeFor(root), true);
  mock.tabs.fire({ closed: [{ input: Object.assign(new mock.vscode.TabInputText(), { uri }) }] });
  assert.equal(policy.allowDocument(document as never), false);
  assert.equal(policy.completeFor(root), false);
  assert.match((policy as unknown as { status: { text: string } }).status.text, /incomplete \(1\)/);
  assert.equal(warnings.mock.calls.length, 2);
  policy.allowDocument(document as never);
  assert.equal(warnings.mock.calls.length, 2);
});

test("selecting an already warned file from the status list offers Analyse Anyway again", async () => {
  mock.settings.set("analysis.maxFileLines", 1);
  const uri = mock.vscode.Uri.file(write("questions/q/question.html", "x\nx"));
  const document = { uri, version: 1, lineCount: 2 };
  mock.vscode.window.activeTextEditor = { document };
  const warnings = vi.spyOn(mock.vscode.window, "showWarningMessage");
  policy.allowDocument(document as never);
  assert.equal(warnings.mock.calls.length, 1);
  await mock.commands.get("prairielearn-navigator.reviewSkippedFiles")!();
  assert.equal(warnings.mock.calls.length, 2);
  policy.allowDocument(document as never);
  assert.equal(warnings.mock.calls.length, 2);
  await mock.commands.get("prairielearn-navigator.reviewSkippedFiles")!();
  assert.equal(warnings.mock.calls.length, 3);
  assert.equal(policy.completeFor(root), false);
});

test("virtual documents neither measure nor change working-file skip state", async () => {
  mock.settings.set("analysis.maxFileLines", 1);
  mock.settings.set("analysis.maxFileSizeKB", 1);
  const file = write("questions/q/question.html", "x\nx");
  assert.equal(await policy.readText(file), undefined);
  for (const scheme of ["git", "untitled"]) {
    const uri = Object.assign(mock.vscode.Uri.file(file), { scheme });
    const getText = vi.fn(() => { throw new Error("Virtual document was measured"); });
    for (const lineCount of [20_000, 1]) {
      assert.equal(policy.allowDocument({ uri, version: 1, lineCount, getText } as never), true);
    }
    assert.equal(policy.readTextSync(uri), undefined);
    assert.equal(policy.completeFor(root), false);
    write("questions/q/question.html", "<live-el/>");
    await policy.readText(file);
    assert.equal(policy.allowDocument({ uri, version: 1, lineCount: 20_000, getText } as never), true);
    assert.equal(policy.completeFor(root), true);
    assert.equal(getText.mock.calls.length, 0);
    write("questions/q/question.html", "x\nx"); await policy.readText(file);
  }
});

test("dirty virtual versions never overlay or refresh the working-file reference index", async () => {
  vi.useFakeTimers();
  const file = write("questions/q/question.html", "<live-el/>");
  const uri = Object.assign(mock.vscode.Uri.file(file), { scheme: "git" });
  const model = { uri, isDirty: true, version: 1, getText: () => "<historical-el/>" };
  mock.documents.push(model);
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(file)))!;
  assert.equal(index.elementUsageCount("live-el").uses, 1);
  assert.equal(index.elementUsageCount("historical-el").uses, 0);
  const read = vi.spyOn(policy, "readText");
  mock.textChanges.fire({ document: model });
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(read.mock.calls.length, 0);
});

test("excluded assessments and course definitions remain indexed without limit skips", async () => {
  write("infoCourse.json", '{"tags":[{"name":"defined"}]}');
  const info = write("questions/q/info.json", '{"tags":["defined"]}');
  const assessment = write("courseInstances/Archive/assessments/a/infoAssessment.json", '{"zones":[{"questions":[{"id":"q"}]}]}');
  policy.setExcludes((uri) => uri.fsPath === path.join(root, "infoCourse.json") || uri.fsPath === assessment);
  assert.equal(await policy.readText(assessment), undefined);
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.equal(index.complete, true);
  assert.equal(index.usesOf(path.join(root, "questions/q")).length, 1);
  assert.equal(index.namesDefined("tags").has("defined"), true);
});

test("excluded dirty documents still obey limits while contributing their live references", async () => {
  const info = write("infoCourse.json", "{}");
  const file = write("courseInstances/Archive/assessments/a/infoAssessment.json", "{}");
  const text = '{"zones":[{"questions":[{"id":"dirty"}]}]}';
  mock.documents.push({ uri: mock.vscode.Uri.file(file), isDirty: true, isClosed: false, version: 1, lineCount: 1, getText: () => text });
  policy.setExcludes((uri) => uri.fsPath === file);
  mock.settings.set("analysis.maxFileSizeKB", 0);
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.equal(index.complete, true);
  assert.equal(index.usesOf(path.join(root, "questions/dirty")).length, 1);
});

test("actual oversized excluded files still make reference coverage incomplete", async () => {
  const info = write("infoCourse.json", "{}");
  const file = write("questions/q/info.json", "{\n\"title\":\"Q\"\n}");
  policy.setExcludes((uri) => uri.fsPath === file);
  mock.settings.set("analysis.maxFileLines", 1);
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.equal(index.complete, false);
  assert.equal(index.skippedFiles.has(file), true);
});

test("an oversized excluded assessment cannot produce false unused-question reports", async () => {
  write("infoCourse.json", "{}");
  const info = write("questions/q/info.json", '{"title":"Q"}');
  const assessment = write("courseInstances/Archive/assessments/a/infoAssessment.json", '{\n"zones":[{"questions":[{"id":"q"}]}]\n}');
  policy.setExcludes((uri) => uri.fsPath === assessment);
  mock.settings.set("analysis.maxFileLines", 1);
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  const options = { courseRoot: root, config: { ...loadConfig(root).config, rules: { schema: "off" as const } }, schemas: new SchemaStore({ cacheDir: path.join(root, "cache") }) };
  assert.equal(policy.completeFor(root), false);
  assert.equal(index.skippedFiles.has(assessment), true);
  assert.deepEqual(await runRules(info, '{"title":"Q"}', { ...options, references: index }), []);
  // Pretending the omitted input is complete would produce this false positive.
  index.skippedFiles.delete(assessment);
  assert.ok((await runRules(info, '{"title":"Q"}', { ...options, references: index })).some((d) => d.code === "prairielearn-navigator/unused-question"));
  mock.settings.set("analysis.maxFileLines", 0);
  mock.changes.fire({ affectsConfiguration: (section) => section === "prairielearn-navigator.analysis.maxFileLines" || section === "prairielearn-navigator.analysis" });
  const restored = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.equal(restored.complete, true);
  assert.equal(policy.completeFor(root), true);
  assert.equal(restored.usesOf(path.dirname(info)).length, 1);
  assert.deepEqual(await runRules(info, '{"title":"Q"}', { ...options, references: restored }), []);
});

for (const change of ["config", "policy"]) {
  test(`awaiters follow the replacement reference build after a ${change} change`, async () => {
    const info = write("infoCourse.json", "{}");
    write("questions/first/question.html", "<my-el/>");
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const read = policy.readText.bind(policy);
    vi.spyOn(policy, "readText").mockImplementationOnce(async (...args) => { started(); await gate; return read(...args); });
    const { cache, configChanges } = referenceCache();
    const pending = cache.whenIndexed(mock.vscode.Uri.file(info));
    await reading;
    write("questions/second/question.html", "<my-el/><my-el/>");
    if (change === "config") { configChanges.fire(); }
    else { mock.changes.fire({ affectsConfiguration: () => true }); }
    release();
    const index = (await pending)!;
    assert.equal(index.elementUsesOf("my-el").length, 3);
    assert.equal(index.complete, true);
    assert.equal(await cache.whenIndexed(mock.vscode.Uri.file(info)), index);
  });
}

test("editing element metadata never creates question IDs or tags", async () => {
  vi.useFakeTimers();
  const question = write("questions/q/info.json", '{"tags":["valid"]}');
  const element = write("elements/my-el/info.json", '{"tags":["wrong"]}');
  const extension = write("elementExtensions/pl-figure/ext/info.json", '{"tags":["wrong"]}');
  mock.files.push(mock.vscode.Uri.file(question));
  const cache = await questionCache();
  await vi.advanceTimersByTimeAsync(100);
  for (const file of [element, extension]) { mock.textChanges.fire({ document: { uri: mock.vscode.Uri.file(file) } }); }
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(cache.getQuestionIds().map((q) => q.localId), ["q"]);
  assert.deepEqual(cache.getTags(), ["valid"]);
});

test("question metadata deleted during a read is removed while limited files retain their IDs", async () => {
  vi.useFakeTimers();
  const file = write("questions/q/info.json", '{"tags":["saved"]}');
  const uri = mock.vscode.Uri.file(file); mock.files.push(uri);
  const cache = await questionCache();
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(cache.getQuestionIds().map((q) => q.localId), ["q"]);
  assert.deepEqual(cache.getTags(), ["saved"]);
  const read = policy.readTextSync.bind(policy);
  vi.spyOn(policy, "readTextSync").mockImplementationOnce((...args) => { fs.unlinkSync(file); return read(...args); });
  mock.textChanges.fire({ document: { uri } });
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(cache.getQuestionIds(), []);
  assert.deepEqual(cache.getTags(), []);
  const internals = cache as unknown as { index: { indexedUris: Map<string, unknown> } };
  assert.equal(internals.index.indexedUris.size, 0);
  mock.settings.set("analysis.maxFileSizeKB", 1);
  write("questions/q/info.json", JSON.stringify({ tags: ["limited"], comment: "x".repeat(2048) }));
  mock.textChanges.fire({ document: { uri } });
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(cache.getQuestionIds().map((q) => q.localId), ["q"]);
  assert.deepEqual(cache.getTags(), []);
  assert.equal(internals.index.indexedUris.size, 1);
});

test("events queued during a question rebuild retain their own notification", async () => {
  vi.useFakeTimers();
  mock.files.push(mock.vscode.Uri.file(write("questions/q/info.json", "{}")));
  const cache = await questionCache();
  const notifications: string[][] = [];
  cache.onUpdated((ids) => notifications.push(ids.map((id) => id.localId).sort()));
  const internals = cache as unknown as { rebuildIndex: (uris: typeof mock.files) => Promise<unknown> };
  const rebuild = internals.rebuildIndex.bind(cache);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(internals, "rebuildIndex").mockImplementationOnce(async (uris) => { await gate; return rebuild(uris); });
  vi.advanceTimersByTime(100);
  const added = mock.vscode.Uri.file(write("questions/new/info.json", "{}"));
  mock.watchers[0].create.fire(added);
  release();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(100);
  assert.deepEqual(notifications, [["new", "q"]]);
});

test("continuous edits are replayed without starving the initial question rebuild", async () => {
  vi.useFakeTimers();
  const first = write("questions/q0/info.json", '{"tags":["initial"]}');
  for (let i = 0; i < 4; i++) { mock.files.push(mock.vscode.Uri.file(write(`questions/q${i}/info.json`, "{}"))); }
  const cache = await questionCache();
  const internals = cache as unknown as { addToIndex: (...args: unknown[]) => void; rebuildIndex: (uris: typeof mock.files) => Promise<boolean> };
  const rebuild = vi.spyOn(internals, "rebuildIndex");
  const add = internals.addToIndex.bind(cache);
  let edits = 0, clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock += 10);
  vi.spyOn(internals, "addToIndex").mockImplementation((...args) => {
    add(...args);
    if (edits < 4) {
      fs.writeFileSync(first, JSON.stringify({ tags: [`edit${++edits}`] }));
      mock.textChanges.fire({ document: { uri: mock.vscode.Uri.file(first) } });
    }
  });
  const notifications: string[][] = [];
  cache.onUpdated((ids) => notifications.push(ids.map((q) => q.localId).sort()));
  assert.deepEqual(cache.getQuestionIds(), []);
  await vi.runAllTimersAsync();
  assert.equal(rebuild.mock.calls.length, 1);
  assert.deepEqual(notifications, [["q0", "q1", "q2", "q3"]]);
  assert.deepEqual(cache.getTags(), ["edit4"]);
});

test("question IDs and tags publish together after a complete rebuild", async () => {
  vi.useFakeTimers();
  const first = mock.vscode.Uri.file(write("questions/q/info.json", '{"tags":["before"]}'));
  mock.files.push(first);
  const cache = await questionCache();
  await vi.advanceTimersByTimeAsync(100);
  const second = mock.vscode.Uri.file(write("questions/new/info.json", "{}"));
  write("questions/q/info.json", '{"tags":["after"]}');
  const internals = cache as unknown as { addToIndex: (...args: unknown[]) => void; rebuildIndex: (uris: typeof mock.files) => Promise<boolean> };
  const add = internals.addToIndex.bind(cache);
  vi.spyOn(internals, "addToIndex").mockImplementation((...args) => {
    add(...args);
    assert.deepEqual(cache.getQuestionIds().map((q) => q.localId), ["q"]);
    assert.deepEqual(cache.getTags(), ["before"]);
    assert.deepEqual(cache.getCourseRegexSafeQuestionIds(root), ["q"]);
  });
  assert.equal(await internals.rebuildIndex([first, second]), true);
  assert.deepEqual(cache.getQuestionIds().map((q) => q.localId).sort(), ["new", "q"]);
  assert.deepEqual(cache.getTags(), ["after"]);
});

test("a superseded question rebuild never publishes or announces partial state", async () => {
  vi.useFakeTimers();
  mock.files.push(mock.vscode.Uri.file(write("questions/q/info.json", "{}")));
  const cache = await questionCache();
  await vi.advanceTimersByTimeAsync(100);
  const notifications: string[][] = [];
  cache.onUpdated((ids) => notifications.push(ids.map((q) => q.localId).sort()));
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock += 10);
  mock.changes.fire({ affectsConfiguration: () => true });
  vi.advanceTimersByTime(100); // The real rebuild yields after its first file.
  mock.watchers[0].create.fire(mock.vscode.Uri.file(write("questions/new/info.json", "{}")));
  mock.changes.fire({ affectsConfiguration: () => true }); // A full refresh still supersedes it.
  assert.deepEqual(cache.getQuestionIds().map((q) => q.localId), ["q"]);
  assert.deepEqual(notifications, []);
  await vi.runAllTimersAsync();
  assert.deepEqual(notifications, [["new", "q"]]);
});

for (const close of ["document", "tab"]) {
  test(`discarded question tags revert to disk after ${close} close`, async () => {
    vi.useFakeTimers();
    mock.settings.set("analysis.maxFileSizeKB", 0);
    const file = write("questions/q/info.json", '{"tags":["saved"]}');
    const uri = mock.vscode.Uri.file(file);
    const model = { uri, isDirty: true, isClosed: false, version: 1, lineCount: 1, getText: () => '{"tags":["discarded"]}' };
    mock.documents.push(model); mock.files.push(uri);
    const cache = await questionCache();
    await vi.advanceTimersByTimeAsync(100);
    assert.deepEqual(cache.getTags(), ["discarded"]);
    model.isDirty = false; model.isClosed = close === "document";
    model.getText = () => fs.readFileSync(file, "utf8");
    if (close === "document") { mock.closes.fire(model); }
    else { mock.tabs.fire({ closed: [{ input: Object.assign(new mock.vscode.TabInputText(), { uri }) }] }); }
    await vi.advanceTimersByTimeAsync(100);
    assert.deepEqual(cache.getTags(), ["saved"]);
  });
}

test("interactive providers and their metadata reads ignore diagnostic exclusions but retain limits", async () => {
  mock.settings.set("analysis.maxFileSizeKB", 0);
  const file = write("infoCourse.json", "{}");
  policy.setExcludes(() => true);
  const model = { uri: mock.vscode.Uri.file(file), version: 1, lineCount: 1, getText: () => "{}" };
  const provideHover = vi.fn((_document: unknown) => "hover");
  const guarded = policy.guard({ provideHover });
  assert.equal(await guarded.provideHover(model as never), "hover");
  assert.equal(automaticText(file), "{}");
  mock.settings.set("analysis.maxFileLines", 1);
  model.version++; model.lineCount = 2;
  assert.equal(await guarded.provideHover(model as never), undefined);
  assert.equal(provideHover.mock.calls.length, 1);
});

test("a file override preserves existing course indexes and reads only that file", async () => {
  const first = write("infoCourse.json", "{}");
  const target = write("questions/q/question.html", "<my-el/>");
  write("other/infoCourse.json", "{}");
  write("other/questions/other/question.html", "<other-el/>");
  const otherRoot = path.join(root, "other");
  const other = mock.vscode.Uri.file(path.join(otherRoot, "infoCourse.json"));
  const { cache } = referenceCache((uri) => uri.fsPath.startsWith(otherRoot + path.sep) ? otherRoot : root);
  const initial = await cache.whenIndexed(mock.vscode.Uri.file(first));
  const unrelated = await cache.whenIndexed(other);
  const read = vi.spyOn(policy, "readText");
  const updated = new Promise<void>((resolve) => cache.onChanged(() => resolve()));
  await mock.commands.get("prairielearn-navigator.analyseFileAnyway")!(mock.vscode.Uri.file(target) as never);
  await updated;
  assert.equal(await cache.whenIndexed(mock.vscode.Uri.file(first)), initial);
  assert.equal(await cache.whenIndexed(other), unrelated);
  assert.deepEqual(read.mock.calls.map(([file]) => file), [target]);
});

test("reference refresh reports async read and update failures and accepts later updates", async () => {
  const file = write("questions/q/question.html", "<before-el/>");
  const uri = mock.vscode.Uri.file(file);
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(uri))!;
  const internals = cache as unknown as { refresh(target: typeof uri, text: string | undefined): Promise<void> };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const readError = new Error("Read failed"), updateError = new Error("Update failed");
  vi.spyOn(policy, "readText").mockRejectedValueOnce(readError);
  await assert.doesNotReject(internals.refresh(uri, undefined));
  vi.spyOn(index, "updateAsync").mockRejectedValueOnce(updateError);
  await assert.doesNotReject(internals.refresh(uri, undefined));
  assert.deepEqual(errors.mock.calls, [readError, updateError].map((error) => [`prairielearn -- error refreshing references for ${file}:`, error]));
  fs.writeFileSync(file, "<after-el/>");
  await internals.refresh(uri, undefined);
  assert.equal(index.elementUsageCount("before-el").uses, 0);
  assert.equal(index.elementUsageCount("after-el").uses, 1);
});

test("assessment views refresh membership and question uses after folder moves and full rebuilds", async () => {
  const info = write("questions/q/info.json", "{}");
  const oldFile = write("courseInstances/Fall/assessments/hw1/infoAssessment.json", '{"zones":[{"questions":[{"id":"q"}]}]}');
  const oldDirectory = path.dirname(oldFile), newDirectory = path.join(path.dirname(oldDirectory), "hw2");
  const newFile = path.join(newDirectory, "infoAssessment.json");
  mock.files.push(mock.vscode.Uri.file(oldFile));
  const { cache, configChanges } = referenceCache();
  const assessments = new AssessmentCache({} as CourseCache, cache); disposables.push(assessments);
  const watcher = (assessments as unknown as { fileWatcher: { refreshPromise?: Promise<void> } }).fileWatcher;
  await cache.whenIndexed(mock.vscode.Uri.file(info));
  await watcher.refreshPromise;
  const question = { courseId: root, localId: "q" };
  assert.deepEqual((await assessments.getQuestionUseLocations(question)).map((loc) => loc.uri.fsPath), [oldFile]);
  fs.renameSync(oldDirectory, newDirectory);
  mock.files.splice(0, mock.files.length, mock.vscode.Uri.file(newFile));
  const moved = new Promise<void>((resolve) => assessments.onUpdated((uris) => {
    if (uris.some((uri) => uri.fsPath === newFile) && cache.indexFor(mock.vscode.Uri.file(info))?.usesOf(path.dirname(info)).some((use) => use.file === newFile)) { resolve(); }
  }));
  mock.watchers[0].remove.fire(mock.vscode.Uri.file(oldDirectory));
  mock.watchers[0].create.fire(mock.vscode.Uri.file(newDirectory));
  await moved;
  assert.deepEqual(assessments.getAssessmentJsons().map((uri) => uri.fsPath), [newFile]);
  assert.deepEqual((await assessments.getQuestionUseLocations(question)).map((loc) => loc.uri.fsPath), [newFile]);
  fs.rmSync(newDirectory, { recursive: true }); mock.files.length = 0;
  const removed = new Promise<void>((resolve) => assessments.onUpdated((uris) => { if (!uris.length) { resolve(); } }));
  configChanges.fire(); await cache.whenIndexed(mock.vscode.Uri.file(info));
  await removed;
  assert.deepEqual(await assessments.getQuestionUseLocations(question), []);
});

test("folder-only move events restore assessment references at their new paths", async () => {
  const info = write("questions/q/info.json", "{}");
  const oldFile = write("courseInstances/Fall/assessments/hw1/infoAssessment.json", '{"zones":[{"questions":[{"id":"q"}]}]}');
  const oldDirectory = path.dirname(oldFile), newDirectory = path.join(path.dirname(oldDirectory), "hw2");
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.equal(index.usesOf(path.dirname(info)).length, 1);
  fs.renameSync(oldDirectory, newDirectory);
  const settled = new Promise<void>((resolve) => cache.onChanged(({ changed }) => { if (changed === root) { resolve(); } }));
  mock.watchers[0].remove.fire(mock.vscode.Uri.file(oldDirectory));
  mock.watchers[0].create.fire(mock.vscode.Uri.file(newDirectory));
  await settled;
  const rebuilt = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.notEqual(rebuilt, index);
  assert.deepEqual(rebuilt.usesOf(path.dirname(info)).map((use) => use.file), [path.join(newDirectory, "infoAssessment.json")]);
  assert.ok(!rebuilt.files().includes(oldFile));
});

test("a folder rebuild emits one course event with all input and dependent files", async () => {
  const info = write("infoCourse.json", '{}');
  const question = write("questions/q/info.json", '{}');
  const { cache } = referenceCache();
  await cache.whenIndexed(mock.vscode.Uri.file(info));
  const first = write("courseInstances/Fall/assessments/hw1/infoAssessment.json", '{"set":"HW","zones":[{"questions":[{"id":"q"}]}]}');
  const second = write("courseInstances/Fall/assessments/hw2/infoAssessment.json", '{"set":"HW","zones":[{"questions":[{"id":"q"}]}]}');
  const directory = path.join(root, "courseInstances/Fall/assessments");
  const events: { changed: string; affected: string[] }[] = [];
  const settled = new Promise<void>((resolve) => cache.onChanged((event) => {
    events.push(event); if (event.changed === root) { resolve(); }
  }));
  mock.watchers[0].create.fire(mock.vscode.Uri.file(directory));
  await settled;
  assert.equal(events.length, 1);
  assert.equal(events[0].changed, root);
  assert.deepEqual(events[0].affected.sort(), [first, second, question, info].sort());
});

test("directory create and change bursts debounce into one rebuild of the affected course", async () => {
  vi.useFakeTimers();
  const info = write("infoCourse.json", "{}");
  write("questions/other/question.html", "<other-el/>");
  const otherRoot = path.join(root, "other");
  const other = write("other/infoCourse.json", "{}");
  const { cache } = referenceCache((uri) => uri.fsPath.startsWith(otherRoot + path.sep) ? otherRoot : root, 100);
  await cache.whenIndexed(mock.vscode.Uri.file(info));
  const otherIndex = await cache.whenIndexed(mock.vscode.Uri.file(other));
  const html = write("questions/unit/q/question.html", "<my-el/>");
  const metadata = write("questions/unit/q/info.json", "{}");
  write("questions/unit/q/clientFilesQuestion/large.js", "large data");
  write("node_modules/pkg/questions/q/question.html", "<ignored-el/>");
  const read = vi.spyOn(policy, "readText"), glob = vi.spyOn(fs.promises, "glob");
  mock.watchers[0].change.fire(mock.vscode.Uri.file(path.join(root, "questions")));
  await vi.advanceTimersByTimeAsync(99);
  assert.equal(glob.mock.calls.length, 0);
  assert.equal(read.mock.calls.length, 0);
  const directory = path.join(root, "questions/unit");
  const settled = new Promise<void>((resolve) => cache.onChanged(({ changed }) => { if (changed === root) { resolve(); } }));
  mock.watchers[0].create.fire(mock.vscode.Uri.file(directory));
  await vi.advanceTimersByTimeAsync(99);
  assert.equal(glob.mock.calls.length, 0);
  await vi.advanceTimersByTimeAsync(1);
  await settled;
  assert.equal(glob.mock.calls.length, 1);
  assert.deepEqual(read.mock.calls.map(([file]) => file).sort(), [info, html, metadata, path.join(root, "questions/other/question.html")].sort());
  assert.equal(await cache.whenIndexed(mock.vscode.Uri.file(other)), otherIndex);
});

test("a folder replacement during an initial build redirects its awaiters to a complete replacement", async () => {
  const info = write("infoCourse.json", "{}");
  const { cache } = referenceCache();
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const original = policy.readText.bind(policy);
  vi.spyOn(policy, "readText").mockImplementationOnce(async (...args) => { started(); await gate; return original(...args); });
  const pending = cache.whenIndexed(mock.vscode.Uri.file(info));
  await reading;
  const html = write("questions/new/question.html", "<new-el/>");
  const directory = path.dirname(html);
  mock.watchers[0].create.fire(mock.vscode.Uri.file(directory));
  mock.watchers[0].change.fire(mock.vscode.Uri.file(directory));
  release();
  const index = (await pending)!;
  assert.equal(index.elementUsageCount("new-el").uses, 1);
});

test("folder-only moves retain references from symlinked question inputs", async () => {
  const sharedHtml = write("shared/question.html", '<my-el/><pl-figure file-name="figure.png"/>');
  const sharedInfo = write("shared/info.json", '{"tags":["shared"]}');
  const oldDirectory = path.join(root, "questions/a"), newDirectory = path.join(root, "questions/b");
  fs.mkdirSync(oldDirectory, { recursive: true });
  fs.symlinkSync(sharedHtml, path.join(oldDirectory, "question.html"));
  fs.symlinkSync(sharedInfo, path.join(oldDirectory, "info.json"));
  const { cache } = referenceCache();
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(sharedHtml)))!;
  assert.equal(index.elementUsageCount("my-el").uses, 1);
  fs.renameSync(oldDirectory, newDirectory);
  const settled = new Promise<void>((resolve) => cache.onChanged(({ changed }) => { if (changed === root) { resolve(); } }));
  mock.watchers[0].remove.fire(mock.vscode.Uri.file(oldDirectory));
  mock.watchers[0].create.fire(mock.vscode.Uri.file(newDirectory));
  await settled;
  const rebuilt = (await cache.whenIndexed(mock.vscode.Uri.file(newDirectory)))!;
  assert.deepEqual(rebuilt.elementUsesOf("my-el").map((use) => use.file), [path.join(newDirectory, "question.html")]);
  assert.equal(rebuilt.usesOf(path.join(newDirectory, "clientFilesQuestion/figure.png")).length, 1);
  assert.deepEqual(rebuilt.filesUsing("tags"), [path.join(newDirectory, "info.json")]);
  assert.ok(!rebuilt.files().some((file) => file.startsWith(oldDirectory + path.sep)));
});

test("a folder-only creation indexes nested question HTML and element metadata", async () => {
  const info = write("infoCourse.json", "{}");
  const { cache } = referenceCache();
  await cache.whenIndexed(mock.vscode.Uri.file(info));
  const html = write("questions/unit/q/question.html", "<my-el/>");
  write("questions/unit/q/info.json", "{}");
  write("elements/my-el/info.json", '{"controller":"main.py"}');
  for (const directory of [path.join(root, "questions/unit"), path.join(root, "elements")]) {
    const settled = new Promise<void>((resolve) => cache.onChanged(({ changed }) => { if (changed === root) { resolve(); } }));
    mock.watchers[0].create.fire(mock.vscode.Uri.file(directory));
    await settled;
  }
  const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
  assert.deepEqual(index.elementUsesOf("my-el").map((use) => use.file), [html]);
  assert.equal(index.elementDefinition("my-el")?.controller, path.join(root, "elements/my-el/main.py"));
});

for (const interrupt of [false, true]) {
  test(`a change-only folder replacement reports removed inputs${interrupt ? " after interrupting a rebuild" : ""}`, async () => {
    const oldInfo = write("questions/q/info.json", '{"tags":["old"]}');
    write("questions/q/question.html", "<old-el/>");
    const { cache } = referenceCache(undefined, 100);
    const before = (await cache.whenIndexed(mock.vscode.Uri.file(oldInfo)))!;
    fs.rmSync(path.dirname(oldInfo), { recursive: true });
    const html = write("questions/q/question.html", '<new-el/><pl-figure file-name="new.png"/>');
    const notifications: { changed: string; affected: string[] }[] = [];
    cache.onChanged((event) => notifications.push(event));
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reading = new Promise<void>((resolve) => { started = resolve; });
    if (interrupt) {
      const read = policy.readText.bind(policy);
      vi.spyOn(policy, "readText").mockImplementationOnce(async (...args) => { started(); await gate; return read(...args); });
    }
    // VS Code coalesces DELETED then ADDED on the same path into UPDATED:
    // src/vs/platform/files/test/common/watcher.test.ts, "flatten DELETE ...".
    mock.watchers[0].change.fire(mock.vscode.Uri.file(path.dirname(html)));
    const pending = cache.whenIndexed(mock.vscode.Uri.file(html));
    if (interrupt) { await reading; mock.watchers[0].change.fire(mock.vscode.Uri.file(path.dirname(html))); release(); }
    const after = (await pending)!;
    assert.notEqual(after, before);
    assert.equal(after.elementUsageCount("old-el").uses, 0);
    assert.equal(after.elementUsageCount("new-el").uses, 1);
    assert.equal(after.usesOf(path.join(path.dirname(html), "clientFilesQuestion/new.png")).length, 1);
    assert.ok(!after.files().includes(oldInfo));
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].changed, root);
    assert.ok(notifications[0].affected.includes(oldInfo));
  });
}

for (const enabled of [true, false]) {
  test(`folder rebuilds use the course-root element setting (${enabled}) despite a differing nested setting`, async () => {
    const info = write("infoCourse.json", "{}");
    vi.spyOn(policy, "elementsEnabled").mockImplementation((uri) => uri.fsPath === root ? enabled : !enabled);
    const { cache } = referenceCache();
    await cache.whenIndexed(mock.vscode.Uri.file(info));
    write("elements/my-el/info.json", '{"controller":"main.py"}');
    write("questions/q/question.html", "<my-el/>");
    mock.watchers[0].create.fire(mock.vscode.Uri.file(path.join(root, "elements/my-el")));
    const index = (await cache.whenIndexed(mock.vscode.Uri.file(info)))!;
    assert.equal(!!index.elementDefinition("my-el"), enabled);
    assert.equal(index.elementUsageCount("my-el").uses, enabled ? 1 : 0);
  });
}

for (const end of ["dispose", "remove course"]) {
  test(`queued folder rebuilds are cancelled on ${end}`, async () => {
    vi.useFakeTimers();
    const info = write("infoCourse.json", "{}");
    const { cache, courseChanges } = referenceCache(undefined, 100);
    await cache.whenIndexed(mock.vscode.Uri.file(info));
    const read = vi.spyOn(policy, "readText");
    mock.watchers[0].change.fire(mock.vscode.Uri.file(root));
    if (end === "dispose") { cache.dispose(); }
    else { courseChanges.fire([]); }
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(read.mock.calls.length, 0);
  });
}

test("directory events do not build courses whose references were never requested", async () => {
  vi.useFakeTimers();
  write("infoCourse.json", "{}");
  referenceCache(undefined, 100);
  const read = vi.spyOn(policy, "readText");
  mock.watchers[0].create.fire(mock.vscode.Uri.file(root));
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(read.mock.calls.length, 0);
});

test("unrelated editor settings do not invalidate analysis or course configuration", () => {
  const config = new ConfigProvider({} as never); disposables.push(config);
  let analysisChanges = 0, configChanges = 0;
  policy.onChanged(() => analysisChanges++); config.onChanged(() => configChanges++);
  const change = (key: string) => mock.changes.fire({ affectsConfiguration: (section) => key === section || key.startsWith(section + ".") });
  change("prairielearn-navigator.uuidCommand");
  assert.equal(analysisChanges, 0); assert.equal(configChanges, 0);
  change("prairielearn-navigator.analysis.maxFileLines");
  assert.equal(analysisChanges, 1); assert.equal(configChanges, 0);
  change("prairielearn-navigator.diagnostics.schema");
  assert.equal(analysisChanges, 1); assert.equal(configChanges, 1);
});

for (const reenableDuringScan of [false, true]) {
  test(`an aborted element scan is retried after enabling analysis ${reenableDuringScan ? "during" : "after"} the scan`, async () => {
    const { cache } = referenceCache();
    const provider = new ElementProvider({} as CourseCache, { onChanged: new mock.Emitter<void>().event } as ConfigProvider, cache);
    disposables.push(provider);
    const model = { uri: mock.vscode.Uri.file(write("questions/q/question.html", "<my-el/>")), version: 1, getText: () => "<my-el/>" };
    const internals = provider as unknown as { tags(document: typeof model): Promise<html.HtmlElement[]> };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const scan = vi.spyOn(html, "scanHtmlAsync").mockImplementationOnce(async (_text, _closing, isCurrent) => {
      await gate;
      assert.equal(isCurrent?.(), false);
      return [];
    });
    const setEnabled = (enabled: boolean) => {
      mock.settings.set("elementAnalysis.enabled", enabled);
      mock.changes.fire({ affectsConfiguration: (section) => section === "prairielearn-navigator.elementAnalysis.enabled" });
    };
    const pending = internals.tags(model);
    setEnabled(false);
    if (reenableDuringScan) { setEnabled(true); }
    release();
    assert.deepEqual(await pending, []);
    if (!reenableDuringScan) { setEnabled(true); }
    assert.deepEqual((await internals.tags(model)).map((tag) => tag.name), ["my-el"]);
    assert.equal(scan.mock.calls.length, 2);
    await internals.tags(model);
    assert.equal(scan.mock.calls.length, 2);
  });
}

test("document links attempt an unavailable built-in catalog once per request", async () => {
  const { cache } = referenceCache();
  const getElements = vi.fn(async () => undefined);
  const provider = new ElementProvider({ getCourseIdFor: () => root } as unknown as CourseCache, {
    onChanged: new mock.Emitter<void>().event, configFor: () => loadConfig(root).config,
    schemasFor: () => ({ getElements }), reportSchemaProblems() {},
  } as unknown as ConfigProvider, cache);
  disposables.push(provider);
  const model = { uri: mock.vscode.Uri.file(write("questions/q/question.html", "")), version: 1,
    getText: () => Array.from({ length: 20 }, (_, i) => `<tag-${i}/>`).join("") };
  assert.deepEqual(await provider.provideDocumentLinks(model as never), []);
  assert.equal(getElements.mock.calls.length, 1);
  await provider.provideDocumentLinks(model as never);
  assert.equal(getElements.mock.calls.length, 2);
});

test("disposed diagnostic and reference providers detach policy, course, and index listeners", () => {
  vi.useFakeTimers();
  const courses = new mock.Emitter<string[]>(), configs = new mock.Emitter<void>();
  const references = new mock.Emitter<{ affected: string[] }>();
  const course = { onUpdated: courses.event } as unknown as CourseCache;
  const config = { onChanged: configs.event } as unknown as ConfigProvider;
  const index = { onChanged: references.event } as unknown as ReferenceIndexCache;
  const provider = new FileReferenceProvider(course, config, index);
  const diagnostics = new RuleDiagnosticCollection(course, index, config);
  const subscriptions = diagnostics.subscriptions();
  const cleanup = { dispose: () => { subscriptions.forEach((s) => s.dispose()); provider.dispose(); } }; disposables.push(cleanup);
  const internals = provider as unknown as { cache: WeakMap<object, unknown> };
  const before = internals.cache;
  const schedules = vi.spyOn(diagnostics as unknown as { scheduleCheckAll(): void }, "scheduleCheckAll").mockImplementation(() => {});
  mock.changes.fire({ affectsConfiguration: () => true });
  assert.notEqual(internals.cache, before);
  assert.equal(schedules.mock.calls.length, 1);
  cleanup.dispose();
  const after = internals.cache;
  mock.changes.fire({ affectsConfiguration: () => true }); configs.fire(); courses.fire([]); references.fire({ affected: [] });
  assert.equal(internals.cache, after);
  assert.equal(schedules.mock.calls.length, 1);
  assert.deepEqual([courses.listeners.size, configs.listeners.size, references.listeners.size], [0, 0, 0]);
  assert.equal((policy as unknown as { changed: { listeners: Set<unknown> } }).changed.listeners.size, 0);
});
