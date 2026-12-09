import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { versionDate } from "../core/plVersion";
import { indexCourseAsync, ReferenceIndex, Use, UsedNames } from "../core/referenceIndex";
import { ConfigProvider } from "../providers/config";
import { CourseCache } from "./courseCache";
import { analysisPolicy } from "../analysisPolicy";
import { currentText } from "../providers/fileEdits";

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
  private indexes = new Map<string, ReferenceIndex>();
  /** Courses being indexed, with the paths that changed meanwhile. */
  private building = new Map<string, { done: Promise<ReferenceIndex | undefined>; changed: Set<string> }>();
  private timers = new Map<string, NodeJS.Timeout>();
  private rebuildTimers = new Map<string, NodeJS.Timeout>();
  /** Removed inputs still need invalidation if a replacement build is superseded. */
  private replacedFiles = new Map<string, Set<string>>();
  private disposed = false;
  private generations = new Map<string, number>();
  private sequence = 0;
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
      ...(analysisPolicy() ? [analysisPolicy()!.onChanged(({ uri }) => {
        if (uri) {
          const root = this.courseCache.getCourseIdFor(uri);
          if (this.indexes.has(root)) { void this.refresh(uri, undefined); }
          else if (this.building.has(root) || this.rebuildTimers.has(root)) { void this.rebuild(root); }
          return;
        }
        const roots = [...this.indexes.keys(), ...this.building.keys(), ...this.rebuildTimers.keys()];
        this.indexes.clear(); this.building.clear();
        for (const root of new Set(roots)) { this.cancelRebuild(root); void this.build(root); }
      })] : []),
      watcher,
      watcher.onDidCreate((uri) => this.onFileEvent(uri)),
      watcher.onDidChange((uri) => this.onFileEvent(uri)),
      watcher.onDidDelete((uri) => { analysisPolicy()?.forgetDeleted(uri.fsPath); this.onFileEvent(uri); }),
      vscode.workspace.onDidChangeTextDocument((e) => this.scheduleUpdate(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.onFileEvent(doc.uri)),
      configs.onChanged(() => {
        this.indexes.clear();
        this.building.clear();
        for (const root of this.rebuildTimers.keys()) { this.cancelRebuild(root); }
      }),
      courseCache.onUpdated((roots) => {
        for (const root of this.indexes.keys()) { if (!roots.includes(root)) { this.indexes.delete(root); } }
        for (const root of this.building.keys()) { if (!roots.includes(root)) { this.building.delete(root); } }
        for (const root of this.rebuildTimers.keys()) { if (!roots.includes(root)) { this.cancelRebuild(root); } }
        for (const root of this.replacedFiles.keys()) { if (!roots.includes(root)) { this.replacedFiles.delete(root); } }
      }),
      { dispose: () => this.timers.forEach((t) => clearTimeout(t)) }
    );
  }

  /**
   * The index for the course containing `uri`, or undefined if it is not in
   * a course or is still being built (which this starts). `onChanged` fires
   * when a build finishes.
   */
  indexFor(uri: vscode.Uri): ReferenceIndex | undefined {
    if (this.disposed) { return; }
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return undefined;
    }
    const index = this.indexes.get(courseRoot);
    if (!index && !this.rebuildTimers.has(courseRoot)) {
      this.build(courseRoot);
    }
    return index;
  }

  /** The index for the course containing `uri`, waiting for it to be built. */
  async whenIndexed(uri: vscode.Uri, full = false): Promise<ReferenceIndex | undefined> {
    if (this.disposed) { return; }
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return undefined;
    }
    if (full) {
      return indexCourseAsync(courseRoot, versionDate(this.configs.configFor(courseRoot).plVersion), 32, {
        readText: async (file) => currentText(file),
      });
    }
    // Explicit waiters flush a scheduled rebuild instead of reading old data.
    if (this.rebuildTimers.has(courseRoot)) { return this.rebuild(courseRoot); }
    return this.building.get(courseRoot)?.done ?? this.indexes.get(courseRoot) ?? this.build(courseRoot);
  }

  private cancelRebuild(courseRoot: string) {
    clearTimeout(this.rebuildTimers.get(courseRoot)); this.rebuildTimers.delete(courseRoot);
  }

  private scheduleRebuild(courseRoot: string) {
    if (!this.indexes.has(courseRoot) && !this.building.has(courseRoot) && !this.rebuildTimers.has(courseRoot)) { return; }
    this.cancelRebuild(courseRoot);
    this.building.delete(courseRoot);
    this.rebuildTimers.set(courseRoot, setTimeout(() => {
      void this.rebuild(courseRoot).catch((error) => console.error(`prairielearn -- error rebuilding references for ${courseRoot}:`, error));
    }, this.debounceMs));
  }

  private rebuild(courseRoot: string): Promise<ReferenceIndex | undefined> {
    this.cancelRebuild(courseRoot);
    const previous = this.replacedFiles.get(courseRoot) ?? new Set<string>();
    for (const file of this.indexes.get(courseRoot)?.files() ?? []) { previous.add(file); }
    this.replacedFiles.set(courseRoot, previous);
    this.indexes.delete(courseRoot); this.building.delete(courseRoot);
    return this.build(courseRoot);
  }

  private build(courseRoot: string): Promise<ReferenceIndex | undefined> {
    if (this.disposed) { return Promise.resolve(undefined); }
    const pending = this.building.get(courseRoot);
    if (pending) {
      return pending.done;
    }
    const changed = new Set<string>();
    const started = Date.now();
    const plDate = versionDate(this.configs.configFor(courseRoot).plVersion);
    const policy = analysisPolicy();
    const done: Promise<ReferenceIndex | undefined> = indexCourseAsync(courseRoot, plDate, 32, {
      elements: policy?.elementsEnabled(vscode.Uri.file(courseRoot)),
      // Excludes suppress diagnostics, not the references needed by other files.
      readText: policy ? (file) => policy.readText(file, false) : undefined,
      isCurrent: () => this.building.get(courseRoot)?.done === done,
    }).then(async (index) => {
      if (this.building.get(courseRoot)?.done !== done) {
        return this.whenIndexed(vscode.Uri.file(path.join(courseRoot, "infoCourse.json")));
      }
      // Unsaved editors win over the disk, then replay changes made meanwhile
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme === "file" && doc.isDirty && doc.uri.fsPath.startsWith(courseRoot) && index.indexes(doc.uri.fsPath)) {
          const version = doc.version;
          if (!policy || policy.allowDocument(doc, false)) {
            await index.updateAsync(doc.uri.fsPath, doc.getText(), () =>
              this.building.get(courseRoot)?.done === done && version === doc.version);
          }
          else { index.remove(doc.uri.fsPath); index.skippedFiles.add(doc.uri.fsPath); }
        }
      }
      if (this.building.get(courseRoot)?.done !== done) {
        return this.whenIndexed(vscode.Uri.file(path.join(courseRoot, "infoCourse.json")));
      }
      this.building.delete(courseRoot);
      this.indexes.set(courseRoot, index);
      changed.forEach((file) => this.refresh(vscode.Uri.file(file), undefined));
      console.info(`prairielearn -- indexed references in ${courseRoot} in ${Date.now() - started}ms`);
      const previousFiles = this.replacedFiles.get(courseRoot) ?? [];
      this.replacedFiles.delete(courseRoot);
      this.onChangedEmitter.fire({ courseRoot, changed: courseRoot, affected: [...new Set([...previousFiles, ...index.files(), path.join(courseRoot, "infoCourse.json")])] });
      return index;
    });
    this.building.set(courseRoot, { done, changed });
    return done;
  }

  /** Uses of `uri`; empty while its course is still being indexed. */
  usesOf(uri: vscode.Uri): Use[] {
    return this.indexFor(uri)?.usesOf(uri.fsPath) ?? [];
  }

  private scheduleUpdate(document: vscode.TextDocument) {
    if (document.uri.scheme !== "file") { return; }
    const key = document.uri.toString();
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        this.refresh(document.uri, document.getText());
      }, this.debounceMs)
    );
  }

  private onFileEvent(uri: vscode.Uri) {
    if (uri.scheme !== "file") {
      return;
    }
    const open = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri.toString() && !d.isClosed && d.isDirty
    );
    // Without unsaved text, refresh reads the disk, and only if needed
    this.refresh(uri, open?.getText());
  }

  private async refresh(uri: vscode.Uri, text: string | undefined) {
    try { await this.refreshIndex(uri, text); }
    catch (error) { console.error(`prairielearn -- error refreshing references for ${uri.fsPath}:`, error); }
  }

  private async refreshIndex(uri: vscode.Uri, text: string | undefined) {
    if (this.disposed) { return; }
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return;
    }
    // Directory create and change events may be the only evidence of a move
    // or replacement. Reuse the full build's input selection and settings.
    if (fs.statSync(uri.fsPath, { throwIfNoEntry: false })?.isDirectory()) {
      this.scheduleRebuild(courseRoot); return;
    }
    // Only maintain indexes that something has asked for
    const index = this.indexes.get(courseRoot);
    if (!index) {
      this.building.get(courseRoot)?.changed.add(uri.fsPath);
      return;
    }
    const file = uri.fsPath;
    const policy = analysisPolicy();
    const revision = policy?.revision;
    const completeBefore = index.complete;
    const usedQuestions = new Set<string>();
    let namesChanged = false;
    const removedFiles: string[] = [];
    const definedChanged: (keyof UsedNames)[] = [];
    if (!fs.existsSync(file)) {
      for (const removed of [...index.filesUnder(file), ...[...index.skippedFiles].filter((source) => source.startsWith(file + path.sep))]) {
        questionsUsedIn(index, removed).forEach((qid) => usedQuestions.add(qid));
        namesChanged ||= !!index.namesIn(removed);
        index.remove(removed); this.generations.delete(removed); removedFiles.push(removed);
      }
    }
    if (index.indexes(file)) {
      const generation = ++this.sequence;
      this.generations.set(file, generation);
      const before = questionsUsedIn(index, file);
      const namesBefore = JSON.stringify(index.namesIn(file));
      const definedBefore = definedNames(index);
      const content = policy ? await policy.readText(file, false) : text ?? await fs.promises.readFile(file, "utf8").catch(() => undefined);
      if (this.indexes.get(courseRoot) !== index || revision !== policy?.revision || generation !== this.generations.get(file)) { return; }
      if (content !== undefined) {
        await index.updateAsync(file, content, () => this.indexes.get(courseRoot) === index && generation === this.generations.get(file) && revision === policy?.revision);
      }
      else {
        index.remove(file);
        if (fs.existsSync(file)) { index.skippedFiles.add(file); }
        else { this.generations.delete(file); }
      }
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
    if (this.indexes.get(courseRoot) !== index || revision !== policy?.revision) { return; }
    const affected = [
      ...new Set([
        ...removedFiles,
        ...(index.complete !== completeBefore ? index.files() : []),
        ...(index.indexes(file) ? [file] : []),
        ...index.filesAffectedBy(file),
        ...[...usedQuestions].map((q) => path.join(q, "info.json")),
        ...(namesChanged ? [path.join(courseRoot, "infoCourse.json")] : []),
        ...definedChanged.flatMap((kind) => index.filesUsing(kind)),
      ]),
    ];
    if (affected.length > 0) {
      this.onChangedEmitter.fire({ courseRoot, changed: file, affected });
    }
  }

  dispose() {
    this.disposed = true;
    for (const root of this.rebuildTimers.keys()) { this.cancelRebuild(root); }
    this.indexes.clear(); this.building.clear(); this.replacedFiles.clear();
    this.disposables.forEach((d) => d.dispose());
    this.onChangedEmitter.dispose();
  }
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
