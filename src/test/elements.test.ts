import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

const fixtures = process.env.PL_NAVIGATOR_VSCODE_TEST_FIXTURES ?? path.resolve(__dirname, "../../src/test-cli/fixtures");
const course = path.join(fixtures, "broken");
async function waitFor<T>(read: () => PromiseLike<T> | T, done: (value: T) => boolean): Promise<T> {
  const until = Date.now() + 5000;
  do {
    const value = await read();
    if (done(value)) { return value; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < until);
  throw new Error("Element analysis did not settle");
}
function write(file: string, text: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
const diagnostics = (uri: vscode.Uri) => vscode.languages.getDiagnostics(uri).filter((d) => d.source === "prairielearn-navigator");

suite("Element analysis controls", () => {
  suiteSetup(async () => { await vscode.extensions.getExtension("sybelblue.prairielearn-navigator")!.activate(); });

  test("Analyse Anyway survives a language-mode change while the tab remains open", async function () {
    this.timeout(15_000);
    const question = path.join(course, "questions/reviewLanguageOverride");
    const element = path.join(course, "elements/review-language-override");
    const uri = vscode.Uri.file(path.join(question, "question.html"));
    const controller = path.join(element, "main.py");
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    try {
      write(path.join(question, "info.json"), "{}");
      write(uri.fsPath, '<review-language-override/>\n<pl-figure file-name="missing.png"/>\ntext');
      write(path.join(element, "info.json"), '{"controller":"main.py"}'); write(controller, "pass");
      await settings.update("analysis.maxFileLines", 2, vscode.ConfigurationTarget.Workspace);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand("prairielearn-navigator.analyseFileAnyway", uri);
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.code === "prairielearn-navigator/pl-figure-file-exist"));
      await vscode.languages.setTextDocumentLanguage(document, "plaintext");
      const definitions = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", uri, new vscode.Position(0, 3));
      assert.ok(definitions.some((location) => location.uri.fsPath === controller));
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.code === "prairielearn-navigator/pl-figure-file-exist"));
    } finally {
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await settings.update("analysis.maxFileLines", undefined, vscode.ConfigurationTarget.Workspace);
      for (const directory of [question, element]) { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });

  test("limits stop analysis, warn once, and allow edits until the overridden document closes", async function () {
    this.timeout(15_000);
    const directory = path.join(course, "questions/analysisLimitsTest");
    const file = path.join(directory, "question.html");
    const uri = vscode.Uri.file(file);
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    const window = vscode.window as unknown as { showWarningMessage: (...args: unknown[]) => Promise<unknown> };
    const real = window.showWarningMessage;
    const warnings: unknown[][] = [];
    window.showWarningMessage = async (...args) => { warnings.push(args); return undefined; };
    try {
      write(path.join(directory, "info.json"), '{"uuid":"00000000-0000-0000-0000-000000000999","title":"Limit test","type":"v3","topic":"T"}');
      write(file, '<pl-figure file-name="missing.png"/>\na\nb');
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.code === "prairielearn-navigator/pl-figure-file-exist"));
      await settings.update("analysis.maxFileLines", 2, vscode.ConfigurationTarget.Workspace);
      await waitFor(() => diagnostics(uri), (items) => items.length === 0);
      assert.deepEqual(await vscode.commands.executeCommand("vscode.executeLinkProvider", uri), []);
      await waitFor(() => warnings.length, (count) => count > 0);
      assert.ok(warnings.some((args) => args.includes("Analyse Anyway") && args.includes("Open Settings")));
      const count = warnings.length;
      await vscode.commands.executeCommand("vscode.executeLinkProvider", uri);
      assert.equal(warnings.length, count);
      await vscode.commands.executeCommand("prairielearn-navigator.analyseFileAnyway", uri);
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.code === "prairielearn-navigator/pl-figure-file-exist"));
      const edit = new vscode.WorkspaceEdit();
      edit.insert(uri, new vscode.Position(0, 0), "another line\n");
      await vscode.workspace.applyEdit(edit);
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.code === "prairielearn-navigator/pl-figure-file-exist"));
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      const reopened = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(reopened);
      await waitFor(() => diagnostics(uri), (items) => items.length === 0);
      assert.deepEqual(await vscode.commands.executeCommand("vscode.executeLinkProvider", uri), []);
    } finally {
      window.showWarningMessage = real;
      await settings.update("analysis.maxFileLines", undefined, vscode.ConfigurationTarget.Workspace);
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("custom tags jump to declared controllers, count opening tags, and disable with existing checks", async function () {
    this.timeout(15_000);
    const question = path.join(course, "questions/elementSupportTest");
    const element = path.join(course, "elements/test-navigator-element");
    const html = vscode.Uri.file(path.join(question, "question.html"));
    const controller = vscode.Uri.file(path.join(element, "main.py"));
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    try {
      write(path.join(question, "info.json"), '{"uuid":"00000000-0000-0000-0000-000000000998","title":"Element test","type":"v3","topic":"T"}');
      write(html.fsPath, '<test-navigator-element></test-navigator-element>\n<test-navigator-element/>\n<pl-figure file-name="missing.png"/>');
      write(path.join(element, "info.json"), '{"controller":"main.py"}');
      write(controller.fsPath, "pass\n");
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(html));
      const definitions = await waitFor(
        () => vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", html, new vscode.Position(0, 3)),
        (items) => !!items?.some((item) => item.uri?.fsPath === controller.fsPath),
      );
      assert.ok(definitions);
      await vscode.workspace.openTextDocument(controller);
      await waitFor(
        () => vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", controller),
        (items) => !!items?.some((item) => item.command?.title === "2 uses in 1 question"),
      );
      const references = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", html, new vscode.Position(0, 3));
      assert.equal(references?.filter((item) => item.uri.fsPath === html.fsPath).length, 2);
      const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>("vscode.executeLinkProvider", html);
      assert.ok(links?.some((link) => link.target?.toString().includes("docs.prairielearn.com/elements/pl-figure")));
      fs.unlinkSync(controller.fsPath);
      const fallback = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", html, new vscode.Position(0, 3));
      assert.ok(fallback?.some((item) => item.uri.fsPath === path.join(element, "info.json")));
      write(path.join(element, "info.json"), JSON.stringify({ controller: "main.py", comment: "x".repeat(2048) }));
      await settings.update("analysis.maxFileSizeKB", 1, vscode.ConfigurationTarget.Workspace);
      const limitedMetadata = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", html, new vscode.Position(0, 3));
      assert.ok(limitedMetadata?.some((item) => item.uri.fsPath === path.join(element, "info.json")));
      await settings.update("analysis.maxFileSizeKB", undefined, vscode.ConfigurationTarget.Workspace);
      await settings.update("elementAnalysis.enabled", false, vscode.ConfigurationTarget.Workspace);
      await waitFor(() => diagnostics(html), (items) => items.length === 0);
      assert.deepEqual(await vscode.commands.executeCommand("vscode.executeDefinitionProvider", html, new vscode.Position(0, 3)), []);
      assert.deepEqual(await vscode.commands.executeCommand("vscode.executeLinkProvider", html), []);
    } finally {
      await settings.update("analysis.maxFileSizeKB", undefined, vscode.ConfigurationTarget.Workspace);
      await settings.update("elementAnalysis.enabled", undefined, vscode.ConfigurationTarget.Workspace);
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      fs.rmSync(question, { recursive: true, force: true }); fs.rmSync(element, { recursive: true, force: true });
    }
  });

  test("size limits use live UTF-8 bytes and allow an exact boundary across a surrogate pair", async function () {
    this.timeout(15_000);
    const directory = path.join(course, "questions/analysisSizeTest");
    const uri = vscode.Uri.file(path.join(directory, "question.html"));
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    try {
      const prefix = '<pl-figure file-name="missing.png"/>';
      const text = prefix + "a".repeat(16_383 - prefix.length) + "😀" + "a".repeat(32_768 - 16_383 - 4);
      assert.equal(Buffer.byteLength(text), 32_768);
      write(path.join(directory, "info.json"), '{"uuid":"00000000-0000-0000-0000-000000000997","title":"Size test","type":"v3","topic":"T"}');
      write(uri.fsPath, text);
      await settings.update("analysis.maxFileSizeKB", 32, vscode.ConfigurationTarget.Workspace);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.code === "prairielearn-navigator/pl-figure-file-exist"));
      const edit = new vscode.WorkspaceEdit();
      edit.insert(uri, document.positionAt(text.length), "x");
      await vscode.workspace.applyEdit(edit);
      await waitFor(() => diagnostics(uri), (items) => items.length === 0);
      assert.deepEqual(await vscode.commands.executeCommand("vscode.executeLinkProvider", uri), []);
    } finally {
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await settings.update("analysis.maxFileSizeKB", undefined, vscode.ConfigurationTarget.Workspace);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("explicit tag rename ignores automatic limits and excluded course metadata", async function () {
    this.timeout(15_000);
    const directory = path.join(course, "questions/reviewRenameTest");
    const infoCourse = vscode.Uri.file(path.join(course, "infoCourse.json"));
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    await waitFor(() => diagnostics(vscode.Uri.file(path.join(course, "questions/deps/info.json"))), (items) => items.length > 0);
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(infoCourse));
    try {
      const end = editor.document.positionAt(editor.document.getText().lastIndexOf("}"));
      await editor.edit((edit) => edit.insert(end, `,"tags":[{"name":"reviewRename","color":"red1"}],"comment":"${"x".repeat(2048)}"`));
      const file = vscode.Uri.file(path.join(directory, "info.json"));
      write(file.fsPath, JSON.stringify({ tags: ["reviewRename"], comment: "x".repeat(2048) }));
      await settings.update("analysis.maxFileSizeKB", 1, vscode.ConfigurationTarget.Workspace);
      await settings.update("excludes", ["infoCourse.json"], vscode.ConfigurationTarget.Workspace);
      const document = await vscode.workspace.openTextDocument(file);
      const position = document.positionAt(document.getText().indexOf("reviewRename") + 1);
      const prepared = await vscode.commands.executeCommand<{ range: vscode.Range }>("vscode.prepareRename", file, position);
      assert.equal(document.getText(prepared.range), "reviewRename");
      const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>("vscode.executeDocumentRenameProvider", file, position, "reviewRenamed");
      assert.deepEqual(edit.entries().map(([uri]) => uri.fsPath).sort(), [file.fsPath, infoCourse.fsPath].sort());
      assert.ok(edit.entries().every(([, edits]) => edits.some((edit) => edit.newText.includes("reviewRenamed"))));
    } finally {
      await settings.update("analysis.maxFileSizeKB", undefined, vscode.ConfigurationTarget.Workspace);
      await settings.update("excludes", undefined, vscode.ConfigurationTarget.Workspace);
      await vscode.window.showTextDocument(editor.document);
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("excluded assessments retain navigation while diagnostics remain excluded", async function () {
    this.timeout(15_000);
    const directory = path.join(course, "courseInstances/Archive/assessments/reviewExcluded");
    const uri = vscode.Uri.file(path.join(directory, "infoAssessment.json"));
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    try {
      write(uri.fsPath, '{"zones":[{"questions":[{"id":"good"},{"id":"missingQuestion"}]}]}');
      await settings.update("excludes", ["courseInstances/Archive/**"], vscode.ConfigurationTarget.Workspace);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
      const position = document.positionAt(document.getText().indexOf('"good"') + 1);
      await waitFor(() => vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", uri, position),
        (items) => !!items?.some((item) => item.uri?.fsPath === path.join(course, "questions/good/question.html")));
      const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>("vscode.executeLinkProvider", uri);
      assert.ok(links.some((link) => link.target?.fsPath === path.join(course, "questions/good/question.html")));
      await vscode.commands.executeCommand("vscode.executeReferenceProvider", uri, position);
      assert.deepEqual(diagnostics(uri), []);
    } finally {
      await settings.update("excludes", undefined, vscode.ConfigurationTarget.Workspace);
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("Analyse Anyway leaves unrelated Problems entries visible", async function () {
    this.timeout(15_000);
    const directory = path.join(course, "questions/reviewScopedOverride");
    const uri = vscode.Uri.file(path.join(directory, "question.html"));
    const stable = vscode.Uri.file(path.join(course, "questions/deps/info.json"));
    await waitFor(() => diagnostics(stable), (items) => items.length > 0);
    try {
      write(path.join(directory, "info.json"), '{"uuid":"00000000-0000-0000-0000-000000000996","title":"Scoped override","type":"v3","topic":"T"}');
      write(uri.fsPath, "x\n".repeat(10_001) + '<pl-figure file-name="missing.png"/>');
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
      assert.deepEqual(await vscode.commands.executeCommand("vscode.executeLinkProvider", uri), []);
      await vscode.commands.executeCommand("prairielearn-navigator.analyseFileAnyway", uri);
      assert.ok(diagnostics(stable).length > 0);
      await waitFor(() => diagnostics(uri), (items) => items.some((item) => item.code === "prairielearn-navigator/pl-figure-file-exist"));
      assert.ok(diagnostics(stable).length > 0);
    } finally {
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("assessment diagnostics inspect excluded target questions using their live text", async function () {
    this.timeout(15_000);
    const target = path.join(course, "questions/Archive/reviewReferencedQuestion");
    const assessment = path.join(course, "courseInstances/Archive/assessments/reviewReferencedQuestion");
    const uri = vscode.Uri.file(path.join(assessment, "infoAssessment.json"));
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    try {
      write(path.join(target, "info.json"), "{}");
      write(uri.fsPath, '{"zones":[{"questions":[{"id":"Archive/reviewReferencedQuestion"}]}]}');
      await settings.update("excludes", ["questions/Archive/**"], vscode.ConfigurationTarget.Workspace);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
      await waitFor(() => diagnostics(uri), (items) => items.some((d) => d.message === "incomplete question: missing required html file"));
      const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(target, "info.json")));
      await editor.edit((edit) => edit.replace(new vscode.Range(new vscode.Position(0, 0), editor.document.positionAt(editor.document.getText().length)), '{"options":{"text":"inline"}}'));
      await waitFor(() => diagnostics(uri), (items) => !items.some((d) => d.message === "incomplete question: missing required html file"));
      assert.deepEqual(diagnostics(editor.document.uri), []);
    } finally {
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await settings.update("excludes", undefined, vscode.ConfigurationTarget.Workspace);
      fs.rmSync(target, { recursive: true, force: true }); fs.rmSync(assessment, { recursive: true, force: true });
    }
  });

  test("selecting an empty UUID in an excluded file triggers suggestions", async function () {
    this.timeout(15_000);
    const directory = path.join(course, "questions/reviewUuidSelection");
    const settings = vscode.workspace.getConfiguration("prairielearn-navigator");
    const commands = vscode.commands as unknown as { executeCommand: (name: string, ...args: unknown[]) => PromiseLike<unknown> };
    const execute = commands.executeCommand;
    let suggestions = 0;
    commands.executeCommand = (name, ...args) => {
      if (name === "editor.action.triggerSuggest") { suggestions++; return Promise.resolve(); }
      return execute(name, ...args);
    };
    try {
      write(path.join(directory, "info.json"), '{"uuid":""}');
      await settings.update("excludes", ["questions/reviewUuidSelection/**"], vscode.ConfigurationTarget.Workspace);
      const document = await vscode.workspace.openTextDocument(path.join(directory, "info.json"));
      const editor = await vscode.window.showTextDocument(document);
      const position = document.positionAt(document.getText().indexOf('""') + 1);
      editor.selection = new vscode.Selection(position, position);
      await waitFor(() => suggestions, (count) => count > 0);
      assert.deepEqual(diagnostics(document.uri), []);
    } finally {
      commands.executeCommand = execute;
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await settings.update("excludes", undefined, vscode.ConfigurationTarget.Workspace);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("references on plain and built-in HTML tags retain the question-file fallback", async function () {
    this.timeout(15_000);
    const question = path.join(course, "questions/reviewHtmlReferences");
    const assessment = path.join(course, "courseInstances/Archive/assessments/reviewHtmlReferences");
    const element = path.join(course, "elements/review-html-ref");
    const uri = vscode.Uri.file(path.join(question, "question.html"));
    const assessmentFile = path.join(assessment, "infoAssessment.json");
    try {
      write(path.join(question, "info.json"), "{}");
      write(uri.fsPath, "<div><p><pl-figure/><review-html-ref/></p></div>");
      write(assessmentFile, '{"zones":[{"questions":[{"id":"reviewHtmlReferences"}]}]}');
      write(path.join(element, "info.json"), "{}");
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
      for (const name of ["div", "p", "pl-figure"]) {
        const position = document.positionAt(document.getText().indexOf(`<${name}`) + 1);
        await waitFor(() => vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", uri, position),
          (items) => !!items?.some((item) => item.uri.fsPath === assessmentFile));
      }
      const position = document.positionAt(document.getText().indexOf("<review-html-ref") + 1);
      const custom = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", uri, position);
      assert.deepEqual(custom.map((location) => location.uri.fsPath), [uri.fsPath]);
    } finally {
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      for (const directory of [question, assessment, element]) { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });
});
