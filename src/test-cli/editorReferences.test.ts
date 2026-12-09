import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { loadConfig } from "../core/config";
import { htmlTagNames } from "../core/html";
import { CourseCache } from "../filewatchers/courseCache";
import { EditorReferenceIndex, elementTarget } from "../filewatchers/editorReferenceIndex";
import { ReferenceIndexCache, ReferencesChanged } from "../filewatchers/referenceIndexCache";
import { ConfigProvider } from "../providers/config";

const mock = vi.hoisted(() => {
  class Emitter<T> {
    private listeners = new Set<(value: T) => void>();
    event = (listener: (value: T) => void) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    fire(value: T) { this.listeners.forEach((listener) => listener(value)); }
    dispose() { this.listeners.clear(); }
  }
  const uri = (fsPath: string) => ({ scheme: "file", fsPath });
  const create = new Emitter<ReturnType<typeof uri>>();
  const change = new Emitter<ReturnType<typeof uri>>();
  const remove = new Emitter<ReturnType<typeof uri>>();
  return {
    create, change, remove,
    vscode: {
      Uri: { file: uri },
      EventEmitter: Emitter,
      workspace: {
        textDocuments: [],
        createFileSystemWatcher: () => ({
          onDidCreate: create.event, onDidChange: change.event, onDidDelete: remove.event, dispose() {},
        }),
        onDidChangeTextDocument: new Emitter<unknown>().event,
        onDidCloseTextDocument: new Emitter<unknown>().event,
      },
    },
  };
});
vi.mock("vscode", () => mock.vscode);

let root: string;
let cache: ReferenceIndexCache | undefined;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-editor-ref-")); });
afterEach(() => {
  cache?.dispose();
  cache = undefined;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function newCache(): ReferenceIndexCache {
  const changes = new mock.vscode.EventEmitter<void>();
  cache = new ReferenceIndexCache(
    { getCourseIdFor: () => root } as unknown as CourseCache,
    { configFor: () => loadConfig(root).config, onChanged: changes.event } as unknown as ConfigProvider,
    0,
  );
  return cache;
}

function fileUri(file: string) {
  return mock.vscode.Uri.file(file) as Parameters<ReferenceIndexCache["whenEditorIndexed"]>[0];
}

test("tag names have exact ranges and skip raw text, comments, and attributes", () => {
  const text = '<!-- <fake/> --><script> <fake/> </script><style><fake/></style>' +
    '<textarea><fake/></textarea><broken <My-El a="<fake/>" b=x<fake></MY-EL><lonely a=';
  const relevant = [...htmlTagNames(text)].filter(({ name }) => name !== "script" && name !== "style" && name !== "textarea");
  assert.deepEqual(relevant.map((tag) => [tag.name, text.slice(tag.start, tag.end), tag.closing]), [
    ["my-el", "My-El", false], ["my-el", "MY-EL", true],
  ]);
  assert.deepEqual([...htmlTagNames('<broken '.repeat(100_000) + '<my-el/>')].map(({ name }) => name), ["my-el"]);
});

test("the editor index tracks repeated uses, definition creation, edits, and removals", () => {
  const index = new EditorReferenceIndex(root, "2026-01-01");
  const first = path.join(root, "questions/first/question.html");
  const second = path.join(root, "questions/group/second/question.html");
  const info = path.join(root, "elements/my-el/info.json");
  index.update(first, "<my-el></my-el>\r\n🙂<my-el/>");
  index.update(second, "<my-el/>");
  assert.equal(index.elementDefinition("my-el"), undefined);
  index.update(info, '{"controller":"code/main.py"}');
  assert.equal(index.elementForFile(path.join(root, "elements/my-el/code/main.py"))?.info, info);
  assert.deepEqual(index.elementUsage("my-el"), { count: 3, questions: 2 });
  assert.deepEqual(index.elementUses("my-el").slice(0, 2), [
    { file: first, range: { line: 0, column: 1, length: 5 } },
    { file: first, range: { line: 1, column: 3, length: 5 } },
  ]);
  index.update(first, "<div/>");
  assert.deepEqual(index.elementUsage("my-el"), { count: 1, questions: 1 });
  assert.deepEqual(index.elementInputsUnder(path.dirname(second)), [second]);
  index.remove(second);
  index.remove(info);
  assert.deepEqual(index.elementInputsUnder(path.dirname(second)), []);
  assert.deepEqual(index.elementUsage("my-el"), { count: 0, questions: 0 });
  assert.equal(index.elementDefinition("my-el"), undefined);
});

test("metadata is the fallback for missing controllers and links outside the element", () => {
  const index = new EditorReferenceIndex(root, "2026-01-01");
  const text = '{"controller":"main.py"}';
  const info = write("elements/my-el/info.json", text);
  index.update(info, text);
  const definition = index.elementDefinition("my-el")!;
  assert.equal(elementTarget(root, definition), info);
  const controller = write("elements/my-el/main.py", "");
  assert.equal(elementTarget(root, definition), controller);
  const outside = write("serverFilesCourse/outside.py", "");
  index.update(info, '{"controller":"../../serverFilesCourse/outside.py"}');
  assert.equal(elementTarget(root, index.elementDefinition("my-el")!), info);
  if (process.platform !== "win32") {
    fs.rmSync(controller);
    fs.symlinkSync(outside, controller, "file");
    assert.equal(elementTarget(root, definition), info);
  }
});

test("changes made after a draft reads a file are replayed before publication", async () => {
  const references = newCache();
  const question = write("questions/q/question.html", "<old-el/>");
  const read = fs.promises.readFile.bind(fs.promises);
  let didRead!: () => void;
  let finishRead!: () => void;
  const readingOldText = new Promise<void>((resolve) => { didRead = resolve; });
  const release = new Promise<void>((resolve) => { finishRead = resolve; });
  vi.spyOn(fs.promises, "readFile").mockImplementation(async (file, options) => {
    const text = await read(file, options);
    if (file === question) {
      didRead();
      await release;
    }
    return text;
  });
  const building = references.whenEditorIndexed(fileUri(question));
  await readingOldText;
  fs.writeFileSync(question, "<new-el/>");
  mock.change.fire(fileUri(question));
  finishRead();
  const index = (await building)!;
  assert.equal(index.elementUsage("old-el").count, 0);
  assert.equal(index.elementUsage("new-el").count, 1);
});

test("folder-only events reconcile definitions and question occurrences", async () => {
  const references = newCache();
  const question = write("questions/q/question.html", "<my-el/>");
  const index = (await references.whenEditorIndexed(fileUri(question)))!;
  const info = write("elements/my-el/info.json", "{}");
  const folder = path.dirname(info);
  let changed = nextChange(references);
  mock.create.fire(fileUri(folder));
  await changed;
  assert.equal(index.elementDefinition("my-el")?.info, info);
  assert.equal(index.elementUsage("my-el").count, 1);

  changed = nextChange(references);
  fs.rmSync(folder, { recursive: true });
  mock.remove.fire(fileUri(folder));
  await changed;
  assert.equal(index.elementDefinition("my-el"), undefined);
  assert.equal(index.elementUsage("my-el").count, 1);

  changed = nextChange(references);
  fs.rmSync(path.dirname(question), { recursive: true });
  mock.remove.fire(fileUri(path.dirname(question)));
  await changed;
  assert.equal(index.elementUsage("my-el").count, 0);
});

test("asset directories keep invalidating existing file references", async () => {
  const references = newCache();
  const question = write("questions/q/question.html", '<pl-code source-file-name="sources"/>');
  await references.whenEditorIndexed(fileUri(question));
  const assets = path.join(path.dirname(question), "sources");
  const changed = nextChange(references);
  fs.mkdirSync(assets);
  mock.create.fire(fileUri(assets));
  assert.deepEqual((await changed).affected, [question]);
});

function nextChange(references: ReferenceIndexCache) {
  return new Promise<ReferencesChanged>((resolve) => {
    const subscription = references.onChanged((event) => { subscription.dispose(); resolve(event); });
  });
}
