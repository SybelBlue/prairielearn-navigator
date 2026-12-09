import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

const fixtures = process.env.PL_NAVIGATOR_VSCODE_TEST_FIXTURES ??
  path.resolve(__dirname, "../../src/test-cli/fixtures");
const course = path.join(fixtures, "broken");

async function waitFor<T>(get: () => Thenable<T>, ready: (result: T) => boolean, description: string): Promise<T> {
  const deadline = Date.now() + 4_000;
  do {
    const result = await get();
    if (ready(result)) { return result; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

suite("Course custom elements", () => {
  test("custom-element navigation, references, and counts use the live question", async function () {
    this.timeout(15_000);
    const element = path.join(course, "elements/rollout-widget");
    const question = path.join(course, "questions/rolloutWidget");
    const info = vscode.Uri.file(path.join(element, "info.json"));
    const controller = vscode.Uri.file(path.join(element, "render.py"));
    const html = vscode.Uri.file(path.join(question, "question.html"));
    const asset = path.join(question, "clientFilesQuestion", "figure.png");
    const text = '<rollout-widget></rollout-widget>\n<!-- <rollout-widget/> -->\n<rollout-widget/>\n<pl-figure file-name="figure.png"/>\n';
    const definitions = (position: vscode.Position) =>
      vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", html, position);
    const codeLenses = async (uri: vscode.Uri) => {
      const document = await vscode.workspace.openTextDocument(uri);
      return vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", document.uri);
    };
    try {
      fs.mkdirSync(element, { recursive: true });
      fs.mkdirSync(path.dirname(asset), { recursive: true });
      fs.writeFileSync(asset, "");
      fs.writeFileSync(info.fsPath, '{"controller":"render.py"}');
      fs.writeFileSync(controller.fsPath, "# fixture");
      fs.writeFileSync(path.join(question, "info.json"), "{}");
      fs.writeFileSync(html.fsPath, text);
      const document = await vscode.workspace.openTextDocument(html);
      await vscode.window.showTextDocument(document);
      const opening = document.positionAt(1);
      const closing = document.positionAt(text.indexOf("</") + 2);
      await waitFor(() => definitions(opening),
        (items) => items?.some((item) => item.uri?.fsPath === controller.fsPath), "the controller definition");
      assert.ok((await definitions(closing)).some((item) => item.uri?.fsPath === controller.fsPath));
      const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>("vscode.executeLinkProvider", html);
      assert.deepEqual(links.filter((link) => link.target?.fsPath === controller.fsPath)
        .map((link) => document.getText(link.range)), ["rollout-widget", "rollout-widget", "rollout-widget"]);
      assert.ok(links.some((link) => link.target?.fsPath === asset && document.getText(link.range) === "figure.png"));
      const references = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", html, opening);
      assert.deepEqual(references.map(({ uri, range }) => [uri.fsPath, range.start.line, document.getText(range)]), [
        [html.fsPath, 0, "rollout-widget"], [html.fsPath, 2, "rollout-widget"],
      ]);
      const controllerReferences = await vscode.commands.executeCommand<vscode.Location[]>(
        "vscode.executeReferenceProvider", controller, new vscode.Position(0, 0),
      );
      assert.equal(controllerReferences.filter(({ uri }) => uri.fsPath === html.fsPath).length, 2);
      assert.ok((await codeLenses(controller)).some(({ command }) => command?.title === "2 direct uses in 1 question"));
      assert.ok((await codeLenses(info)).some(({ command }) => command?.title === "2 direct uses in 1 question"));

      const edit = new vscode.WorkspaceEdit();
      edit.insert(html, document.positionAt(text.length), "<rollout-widget/>\n");
      assert.ok(await vscode.workspace.applyEdit(edit));
      await waitFor(() => codeLenses(info),
        (items) => items?.some(({ command }) => command?.title === "3 direct uses in 1 question"), "the unsaved use");
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await waitFor(() => codeLenses(info),
        (items) => items?.some(({ command }) => command?.title === "2 direct uses in 1 question"), "the discarded edit");

      fs.rmSync(controller.fsPath);
      await waitFor(() => definitions(opening),
        (items) => items?.some((item) => item.uri?.fsPath === info.fsPath), "the metadata fallback");
    } finally {
      if (vscode.window.activeTextEditor?.document.uri.fsPath === html.fsPath) {
        await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      }
      fs.rmSync(question, { recursive: true, force: true });
      fs.rmSync(element, { recursive: true, force: true });
    }
  });
});
