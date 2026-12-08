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

export class QuestionCache {
  private static regexSafeIds: Map<string, string> = new Map();
  private questionIds: QuestionId[] = [];
  private fileWatcher: FileWatcher;
  private tagMap: Map<string, Set<QuestionId>> = new Map();
  private onUpdatedEmitter = new vscode.EventEmitter<QuestionId[]>();
  private updateTimer: NodeJS.Timeout | undefined;
  private rebuildPending = false;
  private notifyPending = false;
  private pendingUris = new Map<string, vscode.Uri>();
  private indexedUris = new Map<string, QuestionId>();
  private rebuildGeneration = 0;
  private disposables: vscode.Disposable[] = [];

  public readonly onUpdated = this.onUpdatedEmitter.event;

  constructor(private courseCache: CourseCache) {
    // capture all question changes so that missing server.py/html files trigger
    this.fileWatcher = new FileWatcher("**/questions/**");

    this.disposables.push(
      ...(analysisPolicy() ? [analysisPolicy()!.onChanged(() => { this.rebuildPending = true; this.notifyPending = true; this.scheduleUpdate(); })] : []),
      this.fileWatcher.onUpdated((event) => {
        if (event.type === "refreshed") { this.rebuildPending = true; }
        else if (path.basename(event.uri.fsPath) === "info.json") { this.pendingUris.set(event.uri.fsPath, event.uri); }
        this.notifyPending = true;
        this.scheduleUpdate();
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (this.isQuestionInfo(document.uri)) {
          this.pendingUris.set(document.uri.fsPath, document.uri); this.notifyPending = true; this.scheduleUpdate();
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
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(async () => {
      this.updateTimer = undefined;
      const rebuild = this.rebuildPending;
      this.rebuildPending = false;
      const notify = this.notifyPending;
      this.notifyPending = false;
      const pending = [...this.pendingUris.values()]; this.pendingUris.clear();
      if (rebuild) { await this.rebuildIndex(this.fileWatcher.getUris()); }
      else { pending.forEach((uri) => this.addToIndex(uri)); }
      if (notify) {
        this.onUpdatedEmitter.fire(this.getQuestionIds());
      }
    }, 100);
  }

  private async rebuildIndex(uris: vscode.Uri[]) {
    const generation = ++this.rebuildGeneration;
    this.questionIds = [];
    this.indexedUris.clear();
    this.tagMap.clear();
    if (uris.length * 2 < QuestionCache.regexSafeIds.size) {
      QuestionCache.regexSafeIds.clear();
    }
    let started = performance.now();
    for (const uri of uris) {
      if (generation !== this.rebuildGeneration) { return; }
      this.addToIndex(uri);
      if (performance.now() - started >= 8) { await new Promise<void>((resolve) => setImmediate(resolve)); started = performance.now(); }
    }
  }

  private addToIndex(uri: vscode.Uri) {
    if (!this.isQuestionInfo(uri)) {
      return;
    }
    const previous = this.indexedUris.get(uri.fsPath);
    if (previous) {
      this.questionIds = this.questionIds.filter((id) => id !== previous);
      this.tagMap.forEach((ids, tag) => { ids.delete(previous); if (!ids.size) { this.tagMap.delete(tag); } });
      this.indexedUris.delete(uri.fsPath);
    }
    if (!fs.existsSync(uri.fsPath)) { return; }
    const quid = this.courseCache.getQuestionIdFor(uri);
    this.indexedUris.set(uri.fsPath, quid);
    let rawData: string;
    try {
      const text = analysisPolicy() ? analysisPolicy()!.readTextSync(uri, false) : fs.readFileSync(uri.fsPath, "utf-8");
      if (text === undefined) { this.questionIds.push(quid); return; }
      rawData = text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return; // deleted while a coalesced rebuild was in progress
      }
      throw error;
    }
    this.questionIds.push(quid);
    if (!QuestionCache.regexSafeIds.has(quid.localId)) {
      QuestionCache.regexSafeIds.set(quid.localId, makeRegexSafe(quid.localId));
    }
    const info = parseJsonc(rawData) as { tags?: unknown } | undefined;
    const tags = Array.isArray(info?.tags) ? info.tags : [];
    for (const t of tags) {
      const s = this.tagMap.get(t) ?? new Set();
      s.add(quid);
      this.tagMap.set(t, s);
    }
  }

  private isQuestionInfo(uri: vscode.Uri): boolean {
    const root = this.courseCache.getCourseIdFor(uri);
    return !!root && matchesGlob(courseRelativePath(root, uri.fsPath), courseFiles.question);
  }

  public getQuestionIds(): QuestionId[] {
    return [...this.questionIds];
  }

  public getTags(): string[] {
    return [...this.tagMap.keys()];
  }

  getCourseRegexSafeQuestionIds(courseId: string): string[] {
    return this.questionIds
      .filter((id) => id.courseId === courseId)
      .map(
        (id) =>
          QuestionCache.regexSafeIds.get(id.localId) ||
          makeRegexSafe(id.localId)
      );
  }

  getAllRegexSafeQuestionIds(): string[] {
    return this.questionIds.map(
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
