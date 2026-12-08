import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { QuestionId } from "../common";
import { parseJsonc } from "../core/json";
import { questionFilePathsFromId } from "../core/questionPaths";
import { CourseCache } from "./courseCache";
import { FileWatcher } from "./filewatcher";
import { analysisPolicy } from "../analysisPolicy";
import { courseFiles, courseRelativePath, matchesGlob } from "../core/courseFiles";

const reTargets = /[\{\}\[\]\|\*\+\\\.\^]/g;
function makeRegexSafe(s: string) {
  return s.replaceAll(reTargets, "\\$&");
}

interface QuestionIndex {
  questionIds: QuestionId[];
  tagMap: Map<string, Set<QuestionId>>;
  indexedUris: Map<string, QuestionId>;
}
function emptyIndex(): QuestionIndex { return { questionIds: [], tagMap: new Map(), indexedUris: new Map() }; }

export class QuestionCache {
  private static regexSafeIds: Map<string, string> = new Map();
  private index = emptyIndex();
  private fileWatcher: FileWatcher;
  private onUpdatedEmitter = new vscode.EventEmitter<QuestionId[]>();
  private updateTimer: NodeJS.Timeout | undefined;
  private rebuildPending = false;
  private notifyPending = false;
  private pendingUris = new Map<string, vscode.Uri>();
  private rebuildGeneration = 0;
  private activeRebuilds = 0;
  private disposables: vscode.Disposable[] = [];

  public readonly onUpdated = this.onUpdatedEmitter.event;

  constructor(private courseCache: CourseCache) {
    // capture all question changes so that missing server.py/html files trigger
    this.fileWatcher = new FileWatcher("**/questions/**");
    const queue = (uri: vscode.Uri) => {
      if (this.isQuestionInfo(uri)) {
        this.pendingUris.set(uri.fsPath, uri); this.notifyPending = true; this.scheduleUpdate();
      }
    };

    this.disposables.push(
      ...(analysisPolicy() ? [analysisPolicy()!.onChanged(({ uri, configuration }) => {
        if (uri) { queue(uri); }
        else if (configuration?.affectsConfiguration("prairielearn-navigator.analysis")) {
          this.rebuildPending = true; this.notifyPending = true; this.scheduleUpdate();
        }
      })] : []),
      this.fileWatcher.onUpdated((event) => {
        if (event.type === "refreshed") { this.rebuildPending = true; }
        else if (path.basename(event.uri.fsPath) === "info.json") { this.pendingUris.set(event.uri.fsPath, event.uri); }
        this.notifyPending = true;
        this.scheduleUpdate();
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        queue(document.uri);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => queue(document.uri)),
      vscode.window.tabGroups.onDidChangeTabs(({ closed }) => {
        for (const tab of closed) {
          if (!(tab.input instanceof vscode.TabInputText)) { continue; }
          const uri = tab.input.uri;
          const open = vscode.window.tabGroups.all.some((group) => group.tabs.some((other) =>
            other.input instanceof vscode.TabInputText && other.input.uri.toString() === uri.toString()));
          if (!open) { queue(uri); }
        }
      }),
      this.courseCache.onUpdated(() => {
        this.rebuildPending = true;
        this.notifyPending = true;
        this.scheduleUpdate();
      }),
    );
  }

  /** Coalesce a file-system burst into one index rebuild and one notification. */
  private scheduleUpdate() {
    if (this.activeRebuilds) {
      // Single-file edits are replayed before publication. Only a new full
      // refresh invalidates the active snapshot.
      if (this.rebuildPending) { this.rebuildGeneration++; }
      return;
    }
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(async () => {
      this.updateTimer = undefined;
      const rebuild = this.rebuildPending;
      this.rebuildPending = false;
      const notify = this.notifyPending;
      this.notifyPending = false;
      let published = true;
      if (rebuild) { published = await this.rebuildIndex(this.fileWatcher.getUris()); }
      else {
        const pending = [...this.pendingUris.values()]; this.pendingUris.clear();
        pending.forEach((uri) => this.addToIndex(uri));
      }
      if (notify && published) {
        this.onUpdatedEmitter.fire(this.getQuestionIds());
      }
      if (notify && !published) { this.notifyPending = true; }
      if (this.rebuildPending || this.pendingUris.size || this.notifyPending) { this.scheduleUpdate(); }
    }, 100);
  }

  private async rebuildIndex(uris: vscode.Uri[]): Promise<boolean> {
    const generation = ++this.rebuildGeneration;
    const next = emptyIndex();
    this.activeRebuilds++;
    if (uris.length * 2 < QuestionCache.regexSafeIds.size) {
      QuestionCache.regexSafeIds.clear();
    }
    try {
      let started = performance.now();
      for (const uri of uris) {
        if (generation !== this.rebuildGeneration) { return false; }
        this.addToIndex(uri, next);
        if (performance.now() - started >= 8) { await new Promise<void>((resolve) => setImmediate(resolve)); started = performance.now(); }
      }
      if (generation !== this.rebuildGeneration) { return false; }
      for (const uri of this.pendingUris.values()) { this.addToIndex(uri, next); }
      this.pendingUris.clear(); this.notifyPending = false;
      this.index = next;
      return true;
    } finally { this.activeRebuilds--; }
  }

  private addToIndex(uri: vscode.Uri, index = this.index) {
    if (!this.isQuestionInfo(uri)) {
      return;
    }
    const previous = index.indexedUris.get(uri.fsPath);
    if (previous) {
      index.questionIds = index.questionIds.filter((id) => id !== previous);
      index.tagMap.forEach((ids, tag) => { ids.delete(previous); if (!ids.size) { index.tagMap.delete(tag); } });
      index.indexedUris.delete(uri.fsPath);
    }
    if (!fs.existsSync(uri.fsPath)) { return; }
    const quid = this.courseCache.getQuestionIdFor(uri);
    let rawData: string | undefined;
    try {
      rawData = analysisPolicy() ? analysisPolicy()!.readTextSync(uri, false) : fs.readFileSync(uri.fsPath, "utf-8");
      if (rawData === undefined && !fs.existsSync(uri.fsPath)) { return; }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return; // deleted while a coalesced rebuild was in progress
      }
      throw error;
    }
    index.indexedUris.set(uri.fsPath, quid);
    index.questionIds.push(quid);
    if (rawData === undefined) { return; }
    if (!QuestionCache.regexSafeIds.has(quid.localId)) {
      QuestionCache.regexSafeIds.set(quid.localId, makeRegexSafe(quid.localId));
    }
    const info = parseJsonc(rawData) as { tags?: unknown } | undefined;
    const tags = Array.isArray(info?.tags) ? info.tags : [];
    for (const t of tags) {
      const s = index.tagMap.get(t) ?? new Set();
      s.add(quid);
      index.tagMap.set(t, s);
    }
  }

  private isQuestionInfo(uri: vscode.Uri): boolean {
    const root = this.courseCache.getCourseIdFor(uri);
    return !!root && matchesGlob(courseRelativePath(root, uri.fsPath), courseFiles.question);
  }

  public getQuestionIds(): QuestionId[] {
    return [...this.index.questionIds];
  }

  public getTags(): string[] {
    return [...this.index.tagMap.keys()];
  }

  getCourseRegexSafeQuestionIds(courseId: string): string[] {
    return this.index.questionIds
      .filter((id) => id.courseId === courseId)
      .map(
        (id) =>
          QuestionCache.regexSafeIds.get(id.localId) ||
          makeRegexSafe(id.localId)
      );
  }

  getAllRegexSafeQuestionIds(): string[] {
    return this.index.questionIds.map(
      (id) =>
        QuestionCache.regexSafeIds.get(id.localId) || makeRegexSafe(id.localId)
    );
  }

  static getUriFrom(questionId: QuestionId): vscode.Uri {
    return vscode.Uri.file(
      path.join(
        questionId.courseId,
        "questions",
        questionId.localId,
        "info.json"
      )
    );
  }

  static questionFilePathsFromId(questionId: QuestionId) {
    return questionFilePathsFromId(questionId);
  }

  public dispose() {
    clearTimeout(this.updateTimer);
    this.disposables.forEach((disposable) => disposable.dispose());
    this.fileWatcher.dispose();
    this.onUpdatedEmitter.dispose();
  }
}
