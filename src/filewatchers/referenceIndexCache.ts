import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { versionDate } from "../core/plVersion";
import { indexCourseAsync, referenceInputGlobs, ReferenceIndex, Use, UsedNames } from "../core/referenceIndex";
import { isWithinDir } from "../core/courseFiles";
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
  private building = new Map<string, { done: Promise<ReferenceIndex | undefined>; changed: Map<string, boolean> }>();
  private timers = new Map<string, NodeJS.Timeout>();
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
          else if (this.building.has(root)) { this.building.delete(root); void this.build(root); }
          return;
        }
        const roots = [...this.indexes.keys(), ...this.building.keys()];
        this.indexes.clear(); this.building.clear();
        for (const root of new Set(roots)) { void this.build(root); }
      })] : []),
      watcher,
      watcher.onDidCreate((uri) => this.onFileEvent(uri, true)),
      watcher.onDidChange((uri) => this.onFileEvent(uri)),
      watcher.onDidDelete((uri) => { analysisPolicy()?.forgetDeleted(uri.fsPath); this.onFileEvent(uri); }),
      vscode.workspace.onDidChangeTextDocument((e) => this.scheduleUpdate(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.onFileEvent(doc.uri)),
      configs.onChanged(() => {
        this.indexes.clear();
        this.building.clear();
      }),
      courseCache.onUpdated((roots) => {
        for (const root of this.indexes.keys()) { if (!roots.includes(root)) { this.indexes.delete(root); } }
        for (const root of this.building.keys()) { if (!roots.includes(root)) { this.building.delete(root); } }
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
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return undefined;
    }
    const index = this.indexes.get(courseRoot);
    if (!index) {
      this.build(courseRoot);
    }
    return index;
  }

  /** The index for the course containing `uri`, waiting for it to be built. */
  async whenIndexed(uri: vscode.Uri, full = false): Promise<ReferenceIndex | undefined> {
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return undefined;
    }
    if (full) {
      return indexCourseAsync(courseRoot, versionDate(this.configs.configFor(courseRoot).plVersion), 32, {
        readText: async (file) => currentText(file),
      });
    }
    return this.indexes.get(courseRoot) ?? this.build(courseRoot);
  }

  private build(courseRoot: string): Promise<ReferenceIndex | undefined> {
    const pending = this.building.get(courseRoot);
    if (pending) {
      return pending.done;
    }
    const changed = new Map<string, boolean>();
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
      changed.forEach((discover, file) => this.refresh(vscode.Uri.file(file), undefined, discover));
      console.info(`prairielearn -- indexed references in ${courseRoot} in ${Date.now() - started}ms`);
      this.onChangedEmitter.fire({ courseRoot, changed: courseRoot, affected: index.files() });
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

  private onFileEvent(uri: vscode.Uri, discover = false) {
    if (uri.scheme !== "file") {
      return;
    }
    const open = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri.toString() && !d.isClosed && d.isDirty
    );
    // Without unsaved text, refresh reads the disk, and only if needed
    this.refresh(uri, open?.getText(), discover);
  }

  private async refresh(uri: vscode.Uri, text: string | undefined, discover = false, emit = true) {
    try { return await this.refreshIndex(uri, text, discover, emit); }
    catch (error) { console.error(`prairielearn -- error refreshing references for ${uri.fsPath}:`, error); }
  }

  private async refreshIndex(uri: vscode.Uri, text: string | undefined, discover: boolean, emit: boolean): Promise<string[] | undefined> {
    const courseRoot = this.courseCache.getCourseIdFor(uri);
    if (!courseRoot) {
      return;
    }
    // Only maintain indexes that something has asked for
    const index = this.indexes.get(courseRoot);
    if (!index) {
      const changed = this.building.get(courseRoot)?.changed;
      changed?.set(uri.fsPath, discover || changed.get(uri.fsPath) === true);
      return;
    }
    const file = uri.fsPath;
    const policy = analysisPolicy();
    const revision = policy?.revision;
    const completeBefore = index.complete;
    const usedQuestions = new Set<string>();
    let namesChanged = false;
    const removedFiles: string[] = [];
    const discoveredAffected: string[] = [];
    const definedChanged: (keyof UsedNames)[] = [];
    if (discover && fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
      // Folder moves may emit only a directory create event. Discover its
      // inputs without rebuilding or reading unrelated parts of the course.
      let updated = 0;
      for await (const entry of fs.promises.glob(referenceInputGlobs(policy?.elementsEnabled(uri)), {
        cwd: courseRoot, withFileTypes: true,
        exclude: (entry) => {
          const candidate = path.join(entry.parentPath, entry.name);
          return !isWithinDir(file, candidate) && !isWithinDir(candidate, file);
        },
      })) {
        if (this.indexes.get(courseRoot) !== index) { return; }
        const source = path.join(entry.parentPath, entry.name);
        // Literal glob matches (such as infoCourse.json) bypass exclude.
        if (!isWithinDir(file, source)) { continue; }
        if (!index.indexes(source)) { continue; }
        if (!entry.isFile() && (!entry.isSymbolicLink() || !(await fs.promises.stat(source).catch(() => undefined))?.isFile())) { continue; }
        discoveredAffected.push(...await this.refresh(vscode.Uri.file(source), undefined, false, false) ?? []);
        if (++updated % 32 === 0) { await new Promise<void>((resolve) => setImmediate(resolve)); }
      }
    }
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
        ...discoveredAffected,
        ...(index.complete !== completeBefore ? index.files() : []),
        ...(index.indexes(file) ? [file] : []),
        ...index.filesAffectedBy(file),
        ...[...usedQuestions].map((q) => path.join(q, "info.json")),
        ...(namesChanged ? [path.join(courseRoot, "infoCourse.json")] : []),
        ...definedChanged.flatMap((kind) => index.filesUsing(kind)),
      ]),
    ];
    if (emit && affected.length > 0) {
      this.onChangedEmitter.fire({ courseRoot, changed: file, affected });
    }
    return affected;
  }

  dispose() {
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
