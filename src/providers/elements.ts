import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { analysisPolicy } from "../analysisPolicy";
import { ElementDefinition, ElementUse, elementDefinition } from "../core/elements";
import { HtmlElement, scanHtmlAsync } from "../core/html";
import { CourseCache, ReferenceIndexCache } from "../filewatchers";
import { ConfigProvider } from "./config";

function useLocation(use: ElementUse): vscode.Location {
  return new vscode.Location(vscode.Uri.file(use.file), new vscode.Range(use.start.line - 1, use.start.column - 1, use.end.line - 1, use.end.column - 1));
}

export class ElementProvider implements vscode.DefinitionProvider, vscode.DocumentLinkProvider, vscode.HoverProvider, vscode.ReferenceProvider, vscode.CodeLensProvider, vscode.Disposable {
  private readonly snapshots = new WeakMap<vscode.TextDocument, { version: number; revision: number | undefined; tags: HtmlElement[] }>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private courses: CourseCache, private configs: ConfigProvider, private references: ReferenceIndexCache) {
    this.subscriptions = [references.onChanged(() => this.changed.fire()), configs.onChanged(() => this.changed.fire()),
      vscode.commands.registerCommand("prairielearn-navigator.showElementUses", async (uri: vscode.Uri, name: string) => {
        if (analysisPolicy()?.elementsEnabled(uri) === false) { return; }
        const index = await references.whenIndexed(uri);
        await vscode.commands.executeCommand("prairielearn-navigator.showOccurrences", index?.elementUsesOf(name).map(useLocation) ?? []);
      }),
    ];
    const policy = analysisPolicy();
    if (policy) { this.subscriptions.push(policy.onChanged(() => this.changed.fire())); }
  }

  private async tags(document: vscode.TextDocument): Promise<HtmlElement[]> {
    const policy = analysisPolicy();
    if (policy?.elementsEnabled(document.uri) === false || !document.uri.fsPath.endsWith(`${path.sep}question.html`)) { return []; }
    const revision = policy?.revision;
    let snapshot = this.snapshots.get(document);
    if (snapshot?.version !== document.version || snapshot.revision !== revision) {
      const version = document.version;
      const isCurrent = () => version === document.version && revision === policy?.revision && policy?.elementsEnabled(document.uri) !== false;
      const tags = await scanHtmlAsync(document.getText(), true, isCurrent);
      if (!isCurrent()) { return []; }
      this.snapshots.set(document, snapshot = { version, revision, tags });
    }
    return snapshot.tags;
  }

  private async tagAt(document: vscode.TextDocument, position: vscode.Position) {
    const offset = document.offsetAt(position);
    return (await this.tags(document)).find((tag) => tag.nameStart <= offset && offset <= tag.nameEnd);
  }

  private async custom(document: vscode.TextDocument, name: string): Promise<ElementDefinition | undefined> {
    const root = this.courses.getCourseIdFor(document.uri);
    if (!root) { return; }
    const file = path.join(root, "elements", name, "info.json");
    const policy = analysisPolicy();
    const text = policy ? await policy.readText(file, false) : await fs.promises.readFile(file, "utf8").catch(() => undefined);
    if (text !== undefined) { return elementDefinition(root, file, text); }
    // Recognizing a local definition needs no content analysis. Preserve its
    // precedence when file limits prevent reading the controller field.
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return { name, info: file, directory: path.dirname(file) };
    }
  }

  private target(definition: ElementDefinition): vscode.Uri {
    return vscode.Uri.file(definition.controller && fs.statSync(definition.controller, { throwIfNoEntry: false })?.isFile() ? definition.controller : definition.info);
  }

  private async builtins(document: vscode.TextDocument) {
    const root = this.courses.getCourseIdFor(document.uri);
    if (!root || analysisPolicy()?.elementsEnabled(document.uri) === false) { return; }
    const config = this.configs.configFor(root);
    const store = this.configs.schemasFor(config);
    const catalog = await store.getElements(config.plVersion);
    this.configs.reportSchemaProblems(store);
    return catalog;
  }

  async provideDefinition(document: vscode.TextDocument, position: vscode.Position) {
    const tag = await this.tagAt(document, position);
    const definition = tag && await this.custom(document, tag.name);
    return definition ? new vscode.Location(this.target(definition), new vscode.Position(0, 0)) : undefined;
  }

  async provideDocumentLinks(document: vscode.TextDocument): Promise<vscode.DocumentLink[]> {
    const tags = await this.tags(document);
    if (!tags.length || !this.courses.getCourseIdFor(document.uri)) { return []; }
    const targets = new Map<string, vscode.Uri | undefined>();
    let catalog: Awaited<ReturnType<ElementProvider["builtins"]>>;
    let loaded = false;
    for (const name of new Set(tags.map((tag) => tag.name))) {
      const custom = await this.custom(document, name);
      if (custom) { targets.set(name, this.target(custom)); }
      else {
        if (!loaded) { catalog = await this.builtins(document); loaded = true; }
        const builtin = catalog?.get(name);
        targets.set(name, builtin ? vscode.Uri.parse(builtin.docs) : undefined);
      }
    }
    return tags.flatMap((tag) => {
      const target = targets.get(tag.name);
      if (!target) { return []; }
      const link = new vscode.DocumentLink(new vscode.Range(document.positionAt(tag.nameStart), document.positionAt(tag.nameEnd)), target);
      link.tooltip = target.scheme === "file" ? `Open ${tag.name} source` : `Open ${tag.name} documentation`;
      return [link];
    });
  }

  async provideHover(document: vscode.TextDocument, position: vscode.Position) {
    const tag = await this.tagAt(document, position);
    if (!tag) { return; }
    const custom = await this.custom(document, tag.name);
    const content = new vscode.MarkdownString();
    if (custom) { content.appendMarkdown(`[Open source](${this.target(custom).toString()})`); }
    else {
      const builtin = (await this.builtins(document))?.get(tag.name);
      if (builtin) { content.appendMarkdown(`[Open documentation](${builtin.docs})`); }
    }
    const index = this.references.indexFor(document.uri);
    for (const extension of index?.elementDefinitions().filter((d) => d.name === tag.name && d.extension) ?? []) {
      content.appendMarkdown(`\n\n[Extension: ${extension.extension!.replace(/[\[\]\\]/g, "")}](${this.target(extension).toString()})`);
    }
    return content.value ? new vscode.Hover(content, new vscode.Range(document.positionAt(tag.nameStart), document.positionAt(tag.nameEnd))) : undefined;
  }

  async provideReferences(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Location[]> {
    if (analysisPolicy()?.elementsEnabled(document.uri) === false) { return []; }
    const tag = await this.tagAt(document, position);
    if (!tag && !/[\\/](elements|elementExtensions)[\\/]/.test(document.uri.fsPath)) { return []; }
    const index = await this.references.whenIndexed(document.uri);
    const definition = tag ? index?.elementDefinition(tag.name) : index?.elementForFile(document.uri.fsPath);
    return definition ? index!.elementUsesOf(definition.name).map(useLocation) : [];
  }

  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (analysisPolicy()?.elementsEnabled(document.uri) === false || !/[\\/](elements|elementExtensions)[\\/]/.test(document.uri.fsPath)) { return []; }
    const index = await this.references.whenIndexed(document.uri);
    const definition = index?.elementForFile(document.uri.fsPath);
    if (!definition) { return []; }
    const { uses, questions } = index!.elementUsageCount(definition.name);
    const incomplete = !index!.complete || analysisPolicy()?.completeFor(index!.courseRoot) === false;
    return [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
      title: incomplete && !uses ? "Usage count incomplete" : `${uses} ${definition.extension ? "host " : ""}${uses === 1 ? "use" : "uses"} in ${questions} ${questions === 1 ? "question" : "questions"}${incomplete ? " (incomplete)" : ""}`,
      command: "prairielearn-navigator.showElementUses", arguments: [document.uri, definition.name],
    })];
  }

  dispose() { this.subscriptions.forEach((d) => d.dispose()); this.changed.dispose(); }
}
