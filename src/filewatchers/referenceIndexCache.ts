import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { courseFiles, courseRelativePath, matchesGlob, questionHtml } from "../core/courseFiles";
import { versionDate } from "../core/plVersion";
import { indexCourseAsync, ReferenceIndex, Use, UsedNames } from "../core/referenceIndex";
import { ConfigProvider } from "../providers/config";
import { CourseCache } from "./courseCache";
import { EditorReferenceIndex } from "./editorReferenceIndex";

export interface ReferencesChanged {
  courseRoot: string;
  /** The path that was created, edited, or deleted. */
  changed: string;
  /**
   * Files whose diagnostics may change: those whose references point at or
   * into `changed`, the info.json of questions `changed` started or stopped
   * using, infoCourse.json when the tags or sets `changed` uses change, and
   * every question or assessment using tags or sets when those
   * infoCourse.json defines change.
   */
  affected: string[];
}

/**
 * Keeps a ReferenceIndex per course, built on first use and then updated
 * one file at a time from file system events and open editors.
 */
export class ReferenceIndexCache {
  private indexes = new Map<string, EditorReferenceIndex>();
  /** Courses being indexed, with the paths that changed meanwhile. */
  private building = new Map<string, { done: Promise<EditorReferenceIndex | undefined>; files: Set<string>; directories: Set<string> }>();
  private timers = new Map<string, NodeJS.Timeout>();
  private disposed = false;
  private onChangedEmitter = new vscode.EventEmitter<ReferencesChanged>();
  private disposables: vscode.Disposable[] = [];

  public readonly onChanged = this.onChangedEmitter.event;

  constructor(
    private courseCache: CourseCache,
    private configs: ConfigProvider,
    private readonly debounceMs = 300,
  ) {
    // Targets can be any file (images, css, ...), so watch everything
    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    this.disposables.push(
      watcher,
      watcher.onDidCreate((uri) => this.onFileEvent(uri)),
      watcher.onDidChange((uri) => this.onFileEvent(uri)),
      watcher.onDidDelete((uri) => this.onFileEvent(uri, true)),
      vscode.workspace.onDidChangeTextDocument((e) => this.scheduleUpdate(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        clearTimeout(this.timers.get(doc.uri.fsPath));
        this.timers.delete(doc.uri.fsPath);
        this.onFileEvent(doc.uri);
      }),
      configs.onChanged(() => {
        this.indexes.clear();
        this.building.clear();
      }),
      { dispose: () => this.timers.forEach((t) => clearTimeout(t)) }
    );
  }

  /**
   * The index for the course containing `uri`, or undefined if it is not in
   * a course or is still being built (which this starts). `onChanged` fires
   * when a build finishes.
   */
  indexFor(uri: vscode.Uri): EditorReferenceIndex | undefined {
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return undefined;
    }
    const index = this.indexes.get(courseRoot);
    if (!index) {
      void this.build(courseRoot);
    }
    return index;
  }

  /** The index for the course containing `uri`, waiting for it to be built. */
  whenIndexed(uri: vscode.Uri): Promise<ReferenceIndex | undefined> {
    return this.whenEditorIndexed(uri);
  }

  async whenEditorIndexed(uri: vscode.Uri): Promise<EditorReferenceIndex | undefined> {
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return undefined;
    }
    return this.indexes.get(courseRoot) ?? this.build(courseRoot);
  }

  private build(courseRoot: string): Promise<EditorReferenceIndex | undefined> {
    if (this.disposed) { return Promise.resolve(undefined); }
    const pending = this.building.get(courseRoot);
    if (pending) {
      return pending.done;
    }
    const files = new Set<string>();
    const directories = new Set<string>();
    const started = Date.now();
    const plDate = versionDate(this.configs.configFor(courseRoot).plVersion);
    const done: Promise<EditorReferenceIndex | undefined> = indexCourseAsync(new EditorReferenceIndex(courseRoot, plDate)).then((index) => {
      if (this.building.get(courseRoot)?.done !== done) {
        return this.whenEditorIndexed(vscode.Uri.file(path.join(courseRoot, "infoCourse.json")));
      }
      // Replay filesystem events and live buffers before publishing the index.
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme === "file" && doc.isDirty && this.courseCache.getCourseIdFor(doc.uri) === courseRoot) {
          files.add(doc.uri.fsPath);
        }
      }
      for (const directory of directories) {
        for (const file of elementInputsUnder(index, directory)) { files.add(file); }
      }
      for (const file of files) {
        if (index.indexes(file)) { this.updateSource(index, file); }
      }
      this.building.delete(courseRoot);
      this.indexes.set(courseRoot, index);
      console.info(`prairielearn -- indexed references in ${courseRoot} in ${Date.now() - started}ms`);
      this.onChangedEmitter.fire({ courseRoot, changed: courseRoot, affected: index.files() });
      return index;
    }).catch((error: unknown) => {
      if (this.building.get(courseRoot)?.done === done) { this.building.delete(courseRoot); }
      console.error(`prairielearn -- error indexing references in ${courseRoot}:`, error);
      return undefined;
    });
    this.building.set(courseRoot, { done, files, directories });
    return done;
  }

  /** Uses of `uri`; empty while its course is still being indexed. */
  usesOf(uri: vscode.Uri): Use[] {
    return this.indexFor(uri)?.usesOf(uri.fsPath) ?? [];
  }

  private scheduleUpdate(document: vscode.TextDocument) {
    if (document.uri.scheme === "file") {
      this.schedule(document.uri.fsPath, () => this.onFileEvent(document.uri));
    }
  }

  private schedule(file: string, task: () => void) {
    clearTimeout(this.timers.get(file));
    this.timers.set(file, setTimeout(() => {
      this.timers.delete(file);
      task();
    }, this.debounceMs));
  }

  private onFileEvent(uri: vscode.Uri, deleted = false) {
    if (uri.scheme !== "file") { return; }
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) { return; }
    const index = this.indexes.get(courseRoot);
    const pending = this.building.get(courseRoot);
    if (!index && !pending) { return; }
    const file = uri.fsPath;
    const relative = courseRelativePath(courseRoot, file);
    if (elementDirectoryGlob(relative)) {
      // During a build even a vanished directory may have inputs in the draft.
      const directoryEvent = deleted
        ? !index || index.elementInputsUnder(file).length > 0
        : fs.statSync(file, { throwIfNoEntry: false })?.isDirectory();
      if (directoryEvent) {
        if (pending) { pending.directories.add(file); }
        else { this.schedule(file, () => this.refreshDirectory(courseRoot, file)); }
      }
    }
    if (!index) {
      pending?.files.add(file);
      return;
    }
    this.refresh(index, file);
  }

  private refreshDirectory(courseRoot: string, directory: string) {
    const pending = this.building.get(courseRoot);
    if (pending) { pending.directories.add(directory); return; }
    const index = this.indexes.get(courseRoot);
    if (!index) { return; }
    const files = elementInputsUnder(index, directory);
    const affected = new Set<string>();
    for (const file of files) {
      for (const dependent of this.refresh(index, file, false)) { affected.add(dependent); }
    }
    if (files.size) {
      this.onChangedEmitter.fire({ courseRoot, changed: directory, affected: [...affected] });
    }
  }

  private updateSource(index: EditorReferenceIndex, file: string) {
    if (!fs.existsSync(file)) { index.remove(file); return; }
    const open = vscode.workspace.textDocuments.find((doc) =>
      doc.uri.scheme === "file" && doc.uri.fsPath === file && doc.isDirty && !doc.isClosed);
    try {
      index.update(file, open?.getText() ?? fs.readFileSync(file, "utf-8"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") { throw error; }
      index.remove(file);
    }
  }

  private refresh(index: EditorReferenceIndex, file: string, notify = true): string[] {
    const { courseRoot } = index;
    const usedQuestions = new Set<string>();
    let namesChanged = false;
    const definedChanged: (keyof UsedNames)[] = [];
    if (index.indexes(file)) {
      const before = questionsUsedIn(index, file);
      const namesBefore = JSON.stringify(index.namesIn(file));
      const definedBefore = definedNames(index);
      this.updateSource(index, file);
      const after = questionsUsedIn(index, file);
      before.forEach((q) => after.has(q) || usedQuestions.add(q));
      after.forEach((q) => before.has(q) || usedQuestions.add(q));
      namesChanged = JSON.stringify(index.namesIn(file)) !== namesBefore;
      const definedAfter = definedNames(index);
      for (const kind of usedNameKinds) {
        if (definedAfter[kind] !== definedBefore[kind]) {
          definedChanged.push(kind);
        }
      }
    }
    const affected = [
      ...new Set([
        ...index.filesAffectedBy(file),
        ...[...usedQuestions].map((q) => path.join(q, "info.json")),
        ...(namesChanged ? [path.join(courseRoot, "infoCourse.json")] : []),
        ...definedChanged.flatMap((kind) => index.filesUsing(kind)),
      ]),
    ];
    if (notify && (affected.length > 0 || isElementInput(courseRelativePath(courseRoot, file)))) {
      this.onChangedEmitter.fire({ courseRoot, changed: file, affected });
    }
    return affected;
  }

  dispose() {
    this.disposed = true;
    this.building.clear();
    this.indexes.clear();
    this.disposables.forEach((d) => d.dispose());
    this.onChangedEmitter.dispose();
  }
}

function isElementInput(relative: string): boolean {
  return matchesGlob(relative, questionHtml) || matchesGlob(relative, courseFiles.element);
}

function elementDirectoryGlob(relative: string): string | undefined {
  if (relative === "questions" || relative.startsWith("questions/")) { return "**/question.html"; }
  if (relative === "elements") { return "*/info.json"; }
  if (/^elements\/[^/]+$/.test(relative)) { return "info.json"; }
}

/** Reconcile only the element and question HTML inputs under a folder event. */
function elementInputsUnder(index: EditorReferenceIndex, directory: string): Set<string> {
  const files = new Set(index.elementInputsUnder(directory));
  const glob = elementDirectoryGlob(courseRelativePath(index.courseRoot, directory));
  if (glob && fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    for (const relative of fs.globSync(glob, { cwd: directory })) { files.add(path.join(directory, relative)); }
  }
  return files;
}

const usedNameKinds = ["tags", "assessmentSets"] as const satisfies readonly (keyof UsedNames)[];

/** The names of each kind infoCourse.json defines, comparable as strings. */
function definedNames(index: ReferenceIndex): Record<keyof UsedNames, string> {
  const names = (kind: keyof UsedNames) => [...index.namesDefined(kind)].sort().join("\0");
  return { tags: names("tags"), assessmentSets: names("assessmentSets") };
}

/** Directories of the questions `file` references. */
function questionsUsedIn(index: ReferenceIndex, file: string): Set<string> {
  return new Set(
    index
      .usesIn(file)
      .filter((use) => use.ref.spec.target === "question")
      .map((use) => use.ref.target!)
  );
}
