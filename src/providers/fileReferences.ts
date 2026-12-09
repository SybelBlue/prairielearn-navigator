import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { courseRelativePath, matchesGlob, questionHtml } from "../core/courseFiles";
import { htmlTagNames, HtmlTagName } from "../core/html";
import { versionDate } from "../core/plVersion";
import { Use } from "../core/referenceIndex";
import { FileRef, fileRefAt, findFileRefs, openTarget, sourceOf } from "../core/references/extract";
import { refSpecs } from "../core/references/specs";
import { courseNameAt } from "../core/courseNames";
import { CourseCache, ReferenceIndexCache, useLocation } from "../filewatchers";
import { EditorReferenceIndex, elementTarget } from "../filewatchers/editorReferenceIndex";
import { ConfigProvider } from "./config";

const showElementUses = "prairielearn-navigator.showElementUses";

interface DocumentReferences {
  version: number;
  refs: FileRef[];
  tags: HtmlTagName[];
}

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
  private cache = new WeakMap<vscode.TextDocument, DocumentReferences>();
  private readonly subscriptions: vscode.Disposable[];
  private onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

  constructor(
    private courseCache: CourseCache,
    private configs: ConfigProvider,
    private references: ReferenceIndexCache
  ) {
    // Courses or settings changing can change what a document refers to
    const reset = () => {
      this.cache = new WeakMap();
      this.onDidChangeCodeLensesEmitter.fire();
    };
    this.subscriptions = [
      references.onChanged(() => this.onDidChangeCodeLensesEmitter.fire()),
      courseCache.onUpdated(reset),
      configs.onChanged(reset),
      vscode.commands.registerCommand(showElementUses, async (uri: vscode.Uri, name: string) => {
        const index = await references.whenEditorIndexed(uri);
        if (index?.elementDefinition(name)) {
          await vscode.commands.executeCommand("prairielearn-navigator.showOccurrences", elementLocations(index, name));
        }
      }),
    ];
  }

  /** References in `document`, extracted once per document version. */
  private refsIn(document: vscode.TextDocument): DocumentReferences | undefined {
    const cached = this.cache.get(document);
    if (cached?.version === document.version) {
      return cached;
    }
    const courseRoot = this.courseCache.getCourseIdFor(document.uri);
    if (!courseRoot) {
      return; // The course may still be undiscovered.
    }
    const { plVersion } = this.configs.configFor(courseRoot);
    const text = document.getText();
    const relative = courseRelativePath(courseRoot, document.uri.fsPath);
    const refs = findFileRefs(
      sourceOf(text),
      relative,
      versionDate(plVersion),
      { courseRoot, fileDir: path.dirname(document.uri.fsPath) }
    );
    const tags = matchesGlob(relative, questionHtml) ? [...htmlTagNames(text)] : [];
    const snapshot = { version: document.version, refs, tags };
    this.cache.set(document, snapshot);
    return snapshot;
  }

  private refAt(document: vscode.TextDocument, position: vscode.Position) {
    return fileRefAt(this.refsIn(document)?.refs ?? [], document.offsetAt(position));
  }

  private tagAt(document: vscode.TextDocument, position: vscode.Position) {
    const offset = document.offsetAt(position);
    return this.refsIn(document)?.tags.find((tag) => tag.start <= offset && offset <= tag.end);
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
    const ref = this.refAt(document, position);
    let target = ref && openTarget(ref);
    if (!ref) {
      const tag = this.tagAt(document, position);
      if (!tag) { return; }
      const version = document.version;
      const index = await this.references.whenEditorIndexed(document.uri);
      if (!index || document.version !== version) { return; }
      const definition = index.elementDefinition(tag.name);
      target = definition && elementTarget(index.courseRoot, definition);
    }
    return target && fs.existsSync(target)
      ? new vscode.Location(vscode.Uri.file(target), new vscode.Position(0, 0))
      : undefined;
  }

  async provideDocumentLinks(document: vscode.TextDocument): Promise<vscode.DocumentLink[]> {
    const snapshot = this.refsIn(document);
    if (!snapshot) { return []; }
    // Missing targets are left to the diagnostics
    const links = snapshot.refs.flatMap((ref) => {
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
    if (!snapshot.tags.length) { return links; }
    const index = await this.references.whenEditorIndexed(document.uri);
    if (snapshot.version !== document.version) { return []; }
    if (!index) { return links; }
    const targets = new Map<string, vscode.Uri | undefined>();
    for (const tag of snapshot.tags) {
      if (!targets.has(tag.name)) {
        const definition = index.elementDefinition(tag.name);
        const target = definition && elementTarget(index.courseRoot, definition);
        targets.set(tag.name, target ? vscode.Uri.file(target) : undefined);
      }
      const target = targets.get(tag.name);
      if (target) {
        const link = new vscode.DocumentLink(
          new vscode.Range(document.positionAt(tag.start), document.positionAt(tag.end)), target,
        );
        link.tooltip = `Open ${tag.name} source`;
        links.push(link);
      }
    }
    return links;
  }

  /**
   * On a reference: every use of its target. On a tag or assessment set:
   * nothing, as CourseNameProvider answers. Elsewhere: every use of this file.
   */
  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Location[]> {
    const ref = this.refAt(document, position);
    if (!ref && this.onCourseName(document, position)) {
      return [];
    }
    const target = ref ? ref.target : document.uri.fsPath;
    const tag = !ref && this.tagAt(document, position);
    const version = document.version;
    const index = target && (await this.references.whenEditorIndexed(document.uri));
    if (!index || document.version !== version) { return []; }
    const tagged = tag && index.elementDefinition(tag.name);
    if (tagged && elementTarget(index.courseRoot, tagged)) { return elementLocations(index, tagged.name); }
    const locations = index.usesOf(target).map(useLocation);
    const definition = elementAtFile(index, target);
    if (definition) { locations.push(...elementLocations(index, definition.name)); }
    return locations;
  }

  /**
   * "N uses" above any referenced file. Questions are left to the question
   * header lens, which already lists the assessments using them.
   */
  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const index = await this.references.whenEditorIndexed(document.uri);
    if (!index) { return []; }
    const lenses: vscode.CodeLens[] = [];
    const start = new vscode.Range(0, 0, 0, 0);
    const definition = elementAtFile(index, document.uri.fsPath);
    if (definition) {
      const { count, questions } = index.elementUsage(definition.name);
      lenses.push(new vscode.CodeLens(start, {
        title: `${count} direct ${count === 1 ? "use" : "uses"} in ${questions} ${questions === 1 ? "question" : "questions"}`,
        command: showElementUses,
        arguments: [document.uri, definition.name],
      }));
    }
    const uses = index.usesOf(document.uri.fsPath)
      .filter((use) => use.ref.spec.target !== "question");
    if (uses.length) {
      lenses.push(new vscode.CodeLens(start, {
        title: usesTitle(uses),
        command: "prairielearn-navigator.showOccurrences",
        arguments: [uses.map(useLocation)],
      }));
    }
    return lenses;
  }

  dispose() {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.onDidChangeCodeLensesEmitter.dispose();
  }
}

function elementAtFile(index: EditorReferenceIndex, file: string) {
  const definition = index.elementForFile(file);
  const target = definition && elementTarget(index.courseRoot, definition);
  if (definition && target && (definition.info === file || target === file)) { return definition; }
}

function elementLocations(index: EditorReferenceIndex, name: string): vscode.Location[] {
  return index.elementUses(name).map(({ file, range }) => new vscode.Location(
    vscode.Uri.file(file),
    new vscode.Range(range.line, range.column, range.line, range.column + range.length),
  ));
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
