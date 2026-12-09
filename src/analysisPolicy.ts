import * as fs from "node:fs";
import * as vscode from "vscode";
import { isWithinDir } from "./core/courseFiles";
import { AnalysisLimits, AnalysisLimitViolation, analysisLimit, defaultAnalysisLimits, LineCounter, textLimitViolation } from "./core/analysisLimits";

let current: AnalysisPolicy | undefined;
export function analysisPolicy(): AnalysisPolicy | undefined { return current; }
export interface AnalysisPolicyChange { uri?: vscode.Uri; configuration?: vscode.ConfigurationChangeEvent }

/** Editor-only gate. Explicit CLI/library operations never use this service. */
export class AnalysisPolicy implements vscode.Disposable {
  private readonly overrides = new Set<string>();
  private readonly warned = new Set<string>();
  private readonly skipped = new Map<string, AnalysisLimitViolation>();
  private readonly documents = new WeakMap<vscode.TextDocument, { version: number; revision: number; violation: AnalysisLimitViolation | undefined }>();
  private readonly changed = new vscode.EventEmitter<AnalysisPolicyChange>();
  readonly onChanged = this.changed.event;
  revision = 0;
  private excluded: (uri: vscode.Uri) => boolean = () => false;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10);
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly isInput: (uri: vscode.Uri) => boolean) {
    current = this;
    this.status.command = "prairielearn-navigator.reviewSkippedFiles";
    this.disposables = [
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (["elementAnalysis.enabled", "analysis.maxFileLines", "analysis.maxFileSizeKB"].some((key) => e.affectsConfiguration(`prairielearn-navigator.${key}`))) {
          this.revision++; this.skipped.clear(); this.updateStatus(); this.changed.fire({ configuration: e });
        }
      }),
      vscode.window.tabGroups.onDidChangeTabs(({ closed }) => {
        for (const tab of closed) {
          const uris = tab.input instanceof vscode.TabInputText ? [tab.input.uri]
            : tab.input instanceof vscode.TabInputTextDiff ? [tab.input.original, tab.input.modified] : [];
          for (const uri of uris) {
            const remainsOpen = vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) =>
              (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString()) ||
              (tab.input instanceof vscode.TabInputTextDiff && [tab.input.original, tab.input.modified].some((input) => input.toString() === uri.toString()))));
            if (!remainsOpen) { this.closed(uri); }
          }
        }
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => { if (editor) { this.notify(editor.document.uri); } }),
      vscode.commands.registerCommand("prairielearn-navigator.analyseFileAnyway", async (uri?: vscode.Uri) => {
        uri ??= vscode.window.activeTextEditor?.document.uri;
        if (!uri || uri.scheme !== "file") { return; }
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
        this.overrides.add(uri.toString()); this.skipped.delete(uri.fsPath);
        this.updateStatus(); this.changed.fire({ uri });
      }),
      vscode.commands.registerCommand("prairielearn-navigator.reviewSkippedFiles", async () => {
        const file = await vscode.window.showQuickPick([...this.skipped.keys()].map((file) => ({ label: vscode.workspace.asRelativePath(file), file })), { placeHolder: "Files with paused automatic analysis" });
        if (file) {
          const uri = vscode.Uri.file(file.file);
          this.warned.delete(uri.toString());
          await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
          this.notify(uri);
        }
      }),
    ];
  }

  elementsEnabled(uri: vscode.Uri): boolean {
    return vscode.workspace.getConfiguration("prairielearn-navigator", uri).get("elementAnalysis.enabled", true);
  }

  private closed(uri: vscode.Uri) {
    this.warned.delete(uri.toString());
    if (this.overrides.delete(uri.toString())) { this.changed.fire({ uri }); }
  }

  setExcludes(predicate: (uri: vscode.Uri) => boolean) { this.excluded = predicate; }

  private limits(uri: vscode.Uri): AnalysisLimits {
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator", uri);
    return {
      maxFileLines: analysisLimit(settings.get("analysis.maxFileLines"), defaultAnalysisLimits.maxFileLines),
      maxFileSizeKB: analysisLimit(settings.get("analysis.maxFileSizeKB"), defaultAnalysisLimits.maxFileSizeKB),
    };
  }

  completeFor(root: string): boolean { return ![...this.skipped.keys()].some((file) => isWithinDir(root, file)); }

  forgetDeleted(directory: string) {
    for (const file of this.skipped.keys()) { if (isWithinDir(directory, file)) { this.skipped.delete(file); } }
    this.updateStatus();
  }

  allowDocument(doc: vscode.TextDocument, respectExcludes = true): boolean {
    if (doc.uri.scheme !== "file" || !this.isInput(doc.uri)) { return true; }
    if (respectExcludes && this.excluded(doc.uri)) { return false; }
    if (this.overrides.has(doc.uri.toString())) { return true; }
    const cached = this.documents.get(doc);
    if (cached?.version === doc.version && cached.revision === this.revision) {
      this.record(doc.uri, cached.violation);
      return !cached.violation;
    }
    const limits = this.limits(doc.uri);
    let violation: AnalysisLimitViolation | undefined;
    if (limits.maxFileLines && doc.lineCount > limits.maxFileLines) {
      violation = { kind: "lines", actual: doc.lineCount, limit: limits.maxFileLines };
    } else if (limits.maxFileSizeKB) {
      // Bounded ranges avoid materializing an arbitrarily large open document.
      const end = doc.offsetAt(doc.positionAt(Number.MAX_SAFE_INTEGER));
      let bytes = 0;
      for (let offset = 0; offset < end;) {
        let next = Math.min(end, offset + 16_384);
        let text = doc.getText(new vscode.Range(doc.positionAt(offset), doc.positionAt(next)));
        // Keep surrogate pairs together across bounded range boundaries.
        if (next < end && /[\uD800-\uDBFF]/.test(text.at(-1) ?? "")) {
          text += doc.getText(new vscode.Range(doc.positionAt(next), doc.positionAt(next + 1))); next++;
        }
        bytes += Buffer.byteLength(text); offset = next;
        if (bytes > limits.maxFileSizeKB * 1024) { violation = { kind: "size", actual: bytes, limit: limits.maxFileSizeKB * 1024 }; break; }
      }
    }
    this.documents.set(doc, { version: doc.version, revision: this.revision, violation });
    this.record(doc.uri, violation);
    return !violation;
  }

  /** Small synchronous consumers are bounded by stat before reading contents. */
  readTextSync(uri: vscode.Uri, respectExcludes = true): string | undefined {
    if (uri.scheme !== "file") { return; }
    if (respectExcludes && this.excluded(uri)) { return; }
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString() && !doc.isClosed && (doc.isDirty || fs.existsSync(uri.fsPath)));
    if (open) { return this.allowDocument(open, respectExcludes) ? open.getText() : undefined; }
    try {
      const limits = this.limits(uri);
      const size = fs.statSync(uri.fsPath).size;
      if (!this.overrides.has(uri.toString()) && limits.maxFileSizeKB && size > limits.maxFileSizeKB * 1024) {
        this.record(uri, { kind: "size", actual: size, limit: limits.maxFileSizeKB * 1024 }); return;
      }
      // Read at most one chunk past the line limit, even when size limits are disabled.
      const fd = fs.openSync(uri.fsPath, "r");
      const chunks: Buffer[] = [];
      const buffer = Buffer.alloc(16_384);
      const lines = new LineCounter(limits.maxFileLines);
      let bytes = 0;
      try {
        for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
          bytes += n;
          if (!this.overrides.has(uri.toString()) && limits.maxFileSizeKB && bytes > limits.maxFileSizeKB * 1024) {
            this.record(uri, { kind: "size", actual: bytes, limit: limits.maxFileSizeKB * 1024 }); return;
          }
          const chunk = Buffer.from(buffer.subarray(0, n)); chunks.push(chunk);
          if (!this.overrides.has(uri.toString()) && limits.maxFileLines) {
            const violation = lines.add(chunk.toString("utf8"));
            if (violation) { this.record(uri, violation); return; }
          }
        }
      } finally { fs.closeSync(fd); }
      this.record(uri, undefined);
      return Buffer.concat(chunks).toString("utf8");
    } catch { return; }
  }

  async readText(file: string, respectExcludes = true): Promise<string | undefined> {
    const uri = vscode.Uri.file(file);
    if (respectExcludes && this.excluded(uri)) { return; }
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString() && !doc.isClosed && (doc.isDirty || fs.existsSync(file)));
    if (open) { return this.allowDocument(open, respectExcludes) ? open.getText() : undefined; }
    try {
      const limits = this.limits(uri);
      const override = this.overrides.has(uri.toString());
      const size = (await fs.promises.stat(file)).size;
      if (!override && limits.maxFileSizeKB && size > limits.maxFileSizeKB * 1024) {
        this.record(uri, { kind: "size", actual: size, limit: limits.maxFileSizeKB * 1024 }); return;
      }
      if (!override && (limits.maxFileLines || limits.maxFileSizeKB)) {
        const { text, violation } = await readBounded(file, limits);
        this.record(uri, violation); return text;
      }
      const text = await fs.promises.readFile(file, "utf8");
      const violation = override ? undefined : textLimitViolation(text, limits);
      this.record(uri, violation);
      return violation ? undefined : text;
    } catch { this.record(uri, undefined); return; }
  }

  private record(uri: vscode.Uri, violation: AnalysisLimitViolation | undefined) {
    if (uri.scheme !== "file" || !this.isInput(uri)) { return; }
    const wasSkipped = this.skipped.has(uri.fsPath);
    if (violation) { this.skipped.set(uri.fsPath, violation); this.notify(uri); }
    else { this.skipped.delete(uri.fsPath); }
    if (wasSkipped !== !!violation) { this.updateStatus(); }
  }

  private notify(uri: vscode.Uri) {
    const violation = this.skipped.get(uri.fsPath);
    if (!violation || vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString() || this.warned.has(uri.toString())) { return; }
    this.warned.add(uri.toString());
    const reason = violation.kind === "lines" ? `at least ${violation.actual.toLocaleString()} lines (limit ${violation.limit.toLocaleString()})`
      : `at least ${(violation.actual / 1024).toLocaleString()} KiB (limit ${(violation.limit / 1024).toLocaleString()} KiB)`;
    void vscode.window.showWarningMessage(`PrairieLearn Navigator stopped automatic analysis of ${vscode.workspace.asRelativePath(uri)}: ${reason}.`, "Analyse Anyway", "Open Settings").then((choice) => {
      if (choice === "Analyse Anyway") { return vscode.commands.executeCommand("prairielearn-navigator.analyseFileAnyway", uri); }
      if (choice === "Open Settings") { return vscode.commands.executeCommand("workbench.action.openSettings", "prairielearn-navigator.analysis"); }
    });
  }

  private updateStatus() {
    this.status.text = `$(warning) PrairieLearn: analysis incomplete (${this.skipped.size})`;
    this.status.tooltip = "Review files whose automatic analysis is paused";
    if (this.skipped.size) { this.status.show(); } else { this.status.hide(); }
  }

  /** Preserve provider events and this binding while gating every document entry point. */
  guard<T extends object>(provider: T): T {
    return new Proxy(provider, { get: (target, key) => {
      const value = Reflect.get(target, key);
      if (typeof value !== "function" || !String(key).startsWith("provide")) { return typeof value === "function" ? value.bind(target) : value; }
      return async (document: vscode.TextDocument, ...args: unknown[]) => {
        if (!this.allowDocument(document, false)) { return; }
        const revision = this.revision, version = document.version;
        const result = await value.call(target, document, ...args);
        return revision === this.revision && version === document.version && this.allowDocument(document, false) ? result : undefined;
      };
    } });
  }

  dispose() { if (current === this) { current = undefined; } this.disposables.forEach((d) => d.dispose()); this.status.dispose(); this.changed.dispose(); }
}

/** One promise per file keeps bounded reads cheap for courses with many small inputs. */
function readBounded(file: string, limits: AnalysisLimits): Promise<{ text?: string; violation?: AnalysisLimitViolation }> {
  return new Promise((resolve, reject) => fs.open(file, "r", (error, fd) => {
    if (error) { reject(error); return; }
    const lines = new LineCounter(limits.maxFileLines);
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(16_384);
    const byteLimit = limits.maxFileSizeKB * 1024;
    let bytes = 0;
    const finish = (result: { text?: string; violation?: AnalysisLimitViolation }, error?: NodeJS.ErrnoException | null) => {
      fs.close(fd, (closeError) => {
        if (closeError && result.violation) {
          console.error(`prairielearn -- error closing analysis input ${file}:`, closeError);
          resolve(result);
        } else if (error || closeError) { reject(error || closeError); }
        else { resolve(result); }
      });
    };
    const read = () => {
      // Probe at most one byte beyond the size limit, even after a stale stat.
      const length = byteLimit ? Math.min(buffer.length, byteLimit - bytes + 1) : buffer.length;
      fs.read(fd, buffer, 0, length, null, (error, n) => {
        if (error) { finish({}, error); return; }
        if (!n) { finish({ text: Buffer.concat(chunks).toString("utf8") }); return; }
        bytes += n;
        if (byteLimit && bytes > byteLimit) {
          finish({ violation: { kind: "size", actual: bytes, limit: byteLimit } }); return;
        }
        const chunk = buffer.subarray(0, n);
        const violation = lines.add(chunk.toString("utf8"));
        if (violation) { finish({ violation }); return; }
        chunks.push(Buffer.from(chunk)); read();
      });
    };
    read();
  }));
}
