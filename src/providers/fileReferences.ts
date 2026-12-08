import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { courseRelativePath } from "../core/courseFiles";
import { versionDate } from "../core/plVersion";
import { Use } from "../core/referenceIndex";
import { FileRef, fileRefAt, findFileRefs, openTarget, sourceOf } from "../core/references/extract";
import { refSpecs } from "../core/references/specs";
import { courseNameAt } from "../core/courseNames";
import { CourseCache, ReferenceIndexCache, useLocation } from "../filewatchers";
import { ConfigProvider } from "./config";
import { analysisPolicy } from "../analysisPolicy";
import { isElementSpec } from "../core/elements";
import { scanHtmlAsync } from "../core/html";

/** Documents that can contain file references (see core/references/specs.ts). */
export const fileReferenceSelector: vscode.DocumentFilter[] = [
  ...new Set(refSpecs.map((s) => s.files)),
].map((glob) => ({ scheme: "file", pattern: `**/${glob}` }));

/** Every file: any of them can be the target of a reference. */
export const anyFileSelector: vscode.DocumentFilter = { scheme: "file" };

/**
 * Jump-to-file and uses for every reference in core/references/specs.ts:
 * go-to-definition and Ctrl/Cmd-click links from a reference to its file,
 * and Find All References / a "uses" CodeLens from a file to its references.
 */
export class FileReferenceProvider
  implements
    vscode.DefinitionProvider,
    vscode.DocumentLinkProvider,
    vscode.ReferenceProvider,
    vscode.CodeLensProvider,
    vscode.Disposable
{
  private cache = new WeakMap<vscode.TextDocument, { version: number; refs: FileRef[] }>();
  private onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private courseCache: CourseCache,
    private configs: ConfigProvider,
    private references: ReferenceIndexCache
  ) {
    this.subscriptions.push(references.onChanged(() => this.onDidChangeCodeLensesEmitter.fire()));
    // Courses or settings changing can change what a document refers to
    const reset = () => {
      this.cache = new WeakMap();
      this.onDidChangeCodeLensesEmitter.fire();
    };
    this.subscriptions.push(courseCache.onUpdated(reset), configs.onChanged(reset));
    const policy = analysisPolicy();
    if (policy) { this.subscriptions.push(policy.onChanged(({ configuration }) => { if (configuration) { reset(); } })); }
  }

  /** References in `document`, extracted once per document version. */
  private async refsIn(document: vscode.TextDocument): Promise<FileRef[]> {
    const cached = this.cache.get(document);
    if (cached?.version === document.version) {
      return cached.refs;
    }
    const courseRoot = this.courseCache.getCourseIdFor(document.uri);
    if (!courseRoot) {
      return []; // not cached: the course may just not be discovered yet
    }
    const { plVersion } = this.configs.configFor(courseRoot);
    const version = document.version;
    const text = document.getText();
    const tags = document.uri.fsPath.endsWith("question.html") && analysisPolicy()?.elementsEnabled(document.uri) !== false
      ? await scanHtmlAsync(text, false, () => document.version === version) : undefined;
    const refs = findFileRefs(
      sourceOf(text, tags),
      courseRelativePath(courseRoot, document.uri.fsPath),
      versionDate(plVersion),
      { courseRoot, fileDir: path.dirname(document.uri.fsPath) },
      (spec) => analysisPolicy()?.elementsEnabled(document.uri) !== false || !isElementSpec(spec),
    );
    if (version !== document.version) { return []; }
    this.cache.set(document, { version, refs });
    return refs;
  }

  private async refAt(document: vscode.TextDocument, position: vscode.Position) {
    return fileRefAt(await this.refsIn(document), document.offsetAt(position));
  }

  private onCourseName(document: vscode.TextDocument, position: vscode.Position): boolean {
    const courseRoot = this.courseCache.getCourseIdFor(document.uri);
    if (!courseRoot) {
      return false;
    }
    const relPath = courseRelativePath(courseRoot, document.uri.fsPath);
    return courseNameAt(relPath, document.getText(), document.offsetAt(position)) !== undefined;
  }

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Definition | undefined> {
    const ref = await this.refAt(document, position);
    const target = ref && openTarget(ref);
    return target && fs.existsSync(target)
      ? new vscode.Location(vscode.Uri.file(target), new vscode.Position(0, 0))
      : undefined;
  }

  async provideDocumentLinks(document: vscode.TextDocument): Promise<vscode.DocumentLink[]> {
    // Missing targets are left to the diagnostics
    return (await this.refsIn(document)).flatMap((ref) => {
      const target = openTarget(ref);
      if (!target || !fs.existsSync(target)) {
        return [];
      }
      const link = new vscode.DocumentLink(
        new vscode.Range(
          document.positionAt(ref.startOffset),
          document.positionAt(ref.endOffset)
        ),
        vscode.Uri.file(target)
      );
      link.tooltip = `Open ${vscode.workspace.asRelativePath(target)}`;
      return [link];
    });
  }

  /**
   * On a reference: every use of its target. On a tag or assessment set:
   * nothing, as CourseNameProvider answers. Elsewhere: every use of this file.
   */
  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Location[]> {
    const ref = await this.refAt(document, position);
    if (!ref && this.onCourseName(document, position)) {
      return [];
    }
    const target = ref ? ref.target : document.uri.fsPath;
    if (!target) { return []; }
    const index = await this.references.whenIndexed(document.uri);
    if (!index) { return []; }
    if (!ref && analysisPolicy()?.elementsEnabled(document.uri) !== false && document.uri.fsPath.endsWith("question.html")) {
      const offset = document.offsetAt(position);
      const tag = (await scanHtmlAsync(document.getText(), true)).find((tag) => tag.nameStart <= offset && offset <= tag.nameEnd);
      if (tag && index.elementDefinition(tag.name)) { return []; }
    }
    return index.usesOf(target).map(useLocation);
  }

  /**
   * "N uses" above any referenced file. Questions are left to the question
   * header lens, which already lists the assessments using them.
   */
  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const index = await this.references.whenIndexed(document.uri);
    if (analysisPolicy()?.elementsEnabled(document.uri) !== false && index?.elementForFile(document.uri.fsPath)) { return []; }
    const uses = (index?.usesOf(document.uri.fsPath) ?? [])
      .filter((use) => use.ref.spec.target !== "question");
    if (uses.length === 0) {
      return [];
    }
    return [
      new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
        title: usesTitle(uses) + (index?.complete === false ? " (incomplete)" : ""),
        command: "prairielearn-navigator.showOccurrences",
        arguments: [uses.map(useLocation)],
      }),
    ];
  }

  dispose() {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.onDidChangeCodeLensesEmitter.dispose();
  }
}

function usesTitle(uses: Use[]): string {
  const files = new Set(uses.map((u) => u.file)).size;
  return `${uses.length} ${uses.length === 1 ? "use" : "uses"}` +
    (files > 1 ? ` in ${files} files` : "");
}

/**
 * Explorer / palette command: show every reference to a file, binary or
 * not. Returns the locations shown.
 */
export function findUsesCommand(references: ReferenceIndexCache) {
  return async (uri?: vscode.Uri): Promise<vscode.Location[]> => {
    uri ??= vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      return [];
    }
    const index = await references.whenIndexed(uri);
    const locations = (index?.usesOf(uri.fsPath) ?? []).map(useLocation);
    if (locations.length === 0) {
      vscode.window.showInformationMessage(
        `No PrairieLearn references to ${path.basename(uri.fsPath)}`
      );
    } else {
      await vscode.commands.executeCommand("prairielearn-navigator.showOccurrences", locations);
    }
    return locations;
  };
}
