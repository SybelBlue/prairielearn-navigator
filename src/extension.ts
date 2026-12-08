import * as path from "node:path";
import * as vscode from "vscode";
import { commands } from "./commands";
import {
  AssessmentCache,
  CourseCache,
  CourseInstanceCache,
  QuestionCache,
  ReferenceIndexCache,
} from "./filewatchers";
import {
  addGeneratedUuid,
  AssessmentCompletionItemProvider,
  AssessmentSetCompletionItemProvider,
  AssessmentQuestionIdCodeLensProvider,
  ConfigProvider,
  CourseHeaderCodeLensProvider,
  CourseInstanceHeaderCodeLensProvider,
  defineAssessmentSet,
  defineTag,
  DiagnosticQuickFixProvider,
  anyFileSelector,
  FileReferenceProvider,
  fileReferenceSelector,
  addCommands,
  removeCommands,
  findUsesCommand,
  isEmptyUuidValue,
  ignoreDiagnostic,
  MissingFileQuickFixProvider,
  QuestionCompletionItemProvider,
  QuestionHeaderCodeLensProvider,
  RuleDiagnosticCollection,
  registerQidRenameParticipant,
  registerRemoveParticipant,
  AssessmentSetProvider,
  CourseNameProvider,
  TagProvider,
  UuidCompletionItemProvider,
} from "./providers";
import { DebugView } from "./debugView";
import { QuestionSourceSwitcher } from "./questionSourceSwitcher";
import { debounceMsForExtensionMode } from "./timing";
import { AnalysisPolicy } from "./analysisPolicy";
import { ElementProvider } from "./providers/elements";
import { isExcluded } from "./core/config";
import { courseRelativePath } from "./core/courseFiles";
import { isCheckable } from "./core/rules/run";

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {
  // Use the console to output diagnostic information (console.log) and errors (console.error)
  // This line of code will only be executed once when your extension is activated
  console.log("prairielearn-navigator is now active!");

  // register commands
  for (const [cmdName, cmdImpl] of Object.entries(commands)) {
    context.subscriptions.push(
      vscode.commands.registerCommand(
        `prairielearn-navigator.${cmdName}`,
        cmdImpl,
      ),
    );
  }

  // setup caches
  const debounceMs = debounceMsForExtensionMode(context.extensionMode);
  const courseCache = new CourseCache();
  const policy = new AnalysisPolicy((uri) => {
    const root = courseCache.getCourseIdFor(uri);
    return !!root && isCheckable(courseRelativePath(root, uri.fsPath));
  });
  const guard = <T extends object>(provider: T): T => policy.guard(provider);
  const instanceCache = new CourseInstanceCache(courseCache);
  const questionCache = new QuestionCache(courseCache);
  const questionSourceSwitcher = new QuestionSourceSwitcher(questionCache);
  const configProvider = new ConfigProvider(context);
  policy.setExcludes((uri) => {
    const root = courseCache.getCourseIdFor(uri);
    return !root || isExcluded(configProvider.configFor(root), uri.fsPath);
  });
  const referenceIndex = new ReferenceIndexCache(
    courseCache,
    configProvider,
    debounceMs,
  );
  const assessmentCache = new AssessmentCache(courseCache, referenceIndex);
  const tagProvider = new TagProvider(courseCache);
  const assessmentSetProvider = new AssessmentSetProvider(courseCache);
  const courseNameProvider = new CourseNameProvider(courseCache, referenceIndex);
  const fileReferenceProvider = new FileReferenceProvider(
    courseCache,
    configProvider,
    referenceIndex,
  );
  const elementProvider = new ElementProvider(courseCache, configProvider, referenceIndex);

  if (context.extensionMode === vscode.ExtensionMode.Development) {
    new DebugView(courseCache, instanceCache, assessmentCache, questionCache);
  }
  courseCache.onUpdated((ids) =>
    console.info(`prairielearn -- course cache update: ${ids}`),
  );
  instanceCache.onUpdated((uris) =>
    console.info(
      uris.length > 6
        ? `prairielearn -- course instance cache update: n=${uris.length}`
        : `prairielearn -- course instance cache update: ${uris.map(
            (uris) => uris.fsPath,
          )}`,
    ),
  );
  questionCache.onUpdated((ids) =>
    ids.length > 6
      ? console.info(`prairielearn -- question cache update: n=${ids.length}`)
      : console.info(
          `prairielearn -- question cache update: ${ids.map(
            (qid) => qid.localId,
          )}`,
        ),
  );
  assessmentCache.onUpdated((uris) =>
    console.info(`prairielearn -- assessment cache update: n=${uris.length}`),
  );

  // helpful constants
  const infoQuestionPatterns = [{ pattern: "**/questions/**/info.json" }];
  const infoAssessmentPatterns = [
    { pattern: "**/assessments/**/infoAssessment.json" },
  ];
  const courseNamePatterns = [
    ...infoQuestionPatterns,
    ...infoAssessmentPatterns,
    { pattern: "**/infoCourse.json" },
  ];
  const infoFilePatterns: vscode.DocumentSelector = [
    { pattern: "**/info.json" },
    { pattern: "**/infoAssessment.json" },
    { pattern: "**/infoCourse.json" },
    { pattern: "**/infoCourseInstance.json" },
  ];

  context.subscriptions.push(
    // Shared Utilities
    courseCache,
    policy,
    elementProvider,
    fileReferenceProvider,
    instanceCache,
    questionCache,
    questionSourceSwitcher,
    assessmentCache,
    configProvider,
    referenceIndex,
    registerQidRenameParticipant(courseCache, referenceIndex),
    registerRemoveParticipant(courseCache, referenceIndex),
    ...Object.entries(addCommands(courseCache, referenceIndex)).map(([name, command]) =>
      vscode.commands.registerCommand(`prairielearn-navigator.${name}`, command),
    ),
    ...Object.entries(removeCommands(courseCache, referenceIndex)).map(([name, command]) =>
      vscode.commands.registerCommand(`prairielearn-navigator.${name}`, command),
    ),
    courseCache.onUpdated((courses) => {
      void vscode.commands.executeCommand(
        "setContext",
        "prairielearn-navigator.hasCourse",
        courses.length > 0,
      );
    }),
    vscode.commands.registerCommand(
      "prairielearn-navigator.reloadSchemas",
      () => configProvider.reset(true),
    ),
    vscode.commands.registerCommand(
      "prairielearn-navigator.clearCache",
      async () => {
        try {
          const courseFiles = await vscode.workspace.findFiles(
            "**/infoCourse.json",
          );
          configProvider.clearSchemaCaches(
            courseFiles.map((uri) => path.dirname(uri.fsPath)),
          );
          void vscode.window.showInformationMessage(
            "PrairieLearn Navigator: Schema cache cleared. Schemas will be downloaded again as needed.",
          );
        } catch (error) {
          void vscode.window.showErrorMessage(
            `PrairieLearn Navigator: Could not clear schema cache: ${error}`,
          );
        }
      },
    ),
    vscode.commands.registerCommand(
      "prairielearn-navigator.findUses",
      findUsesCommand(referenceIndex),
    ),
    vscode.commands.registerCommand(
      "prairielearn-navigator.addGeneratedUuid",
      addGeneratedUuid,
    ),
    vscode.commands.registerCommand(
      "prairielearn-navigator.ignoreDiagnostic",
      ignoreDiagnostic,
    ),
    vscode.commands.registerCommand(
      "prairielearn-navigator.defineTag",
      defineTag,
    ),
    vscode.commands.registerCommand(
      "prairielearn-navigator.defineAssessmentSet",
      defineAssessmentSet,
    ),

    // Diagnostics
    ...new RuleDiagnosticCollection(
      courseCache,
      referenceIndex,
      configProvider,
      debounceMs,
    ).subscriptions(),

    // Jump-to-File and Uses Providers
    vscode.languages.registerDefinitionProvider(
      fileReferenceSelector,
      guard(fileReferenceProvider),
    ),
    vscode.languages.registerDocumentLinkProvider(
      fileReferenceSelector,
      guard(fileReferenceProvider),
    ),
    vscode.languages.registerReferenceProvider(
      anyFileSelector,
      guard(fileReferenceProvider),
    ),
    vscode.languages.registerCodeLensProvider(
      anyFileSelector,
      guard(fileReferenceProvider),
    ),

    // Tag hover and jump to infoCourse.json
    vscode.languages.registerHoverProvider(infoQuestionPatterns, guard(tagProvider)),
    vscode.languages.registerDefinitionProvider(infoQuestionPatterns, guard(tagProvider)),
    // Assessment set hover and jump to infoCourse.json
    vscode.languages.registerHoverProvider(infoAssessmentPatterns, guard(assessmentSetProvider)),
    vscode.languages.registerDefinitionProvider(infoAssessmentPatterns, guard(assessmentSetProvider)),
    // Rename and find references of a defined tag or assessment set across the course
    vscode.languages.registerRenameProvider(courseNamePatterns, courseNameProvider),
    vscode.languages.registerReferenceProvider(courseNamePatterns, guard(courseNameProvider)),
    vscode.languages.registerDefinitionProvider({ pattern: "**/questions/**/question.html" }, guard(elementProvider)),
    vscode.languages.registerDocumentLinkProvider({ pattern: "**/questions/**/question.html" }, guard(elementProvider)),
    vscode.languages.registerHoverProvider({ pattern: "**/questions/**/question.html" }, guard(elementProvider)),
    vscode.languages.registerReferenceProvider(anyFileSelector, guard(elementProvider)),
    vscode.languages.registerCodeLensProvider(anyFileSelector, guard(elementProvider)),

    // IntelliSense Completion Providers
    vscode.languages.registerCompletionItemProvider(
      infoAssessmentPatterns,
      guard(new AssessmentCompletionItemProvider(questionCache)),
      `"`,
    ),
    vscode.languages.registerCompletionItemProvider(
      infoAssessmentPatterns,
      guard(new AssessmentSetCompletionItemProvider(courseCache)),
      `"`,
    ),
    vscode.languages.registerCompletionItemProvider(
      infoQuestionPatterns,
      guard(new QuestionCompletionItemProvider(questionCache)),
      `"`,
    ),
    vscode.languages.registerCompletionItemProvider(
      infoFilePatterns,
      guard(new UuidCompletionItemProvider()),
      `"`,
    ),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      const selection = event.selections[0];
      if (
        event.textEditor === vscode.window.activeTextEditor &&
        selection?.isEmpty &&
        vscode.languages.match(infoFilePatterns, event.textEditor.document) >
          0 &&
        policy.allowDocument(event.textEditor.document, false) &&
        isEmptyUuidValue(event.textEditor.document, selection.active)
      ) {
        void vscode.commands.executeCommand("editor.action.triggerSuggest");
      }
    }),

    // CodeLens Providers
    vscode.languages.registerCodeLensProvider(
      infoAssessmentPatterns,
      guard(new AssessmentQuestionIdCodeLensProvider(courseCache, assessmentCache)),
    ),
    vscode.languages.registerCodeLensProvider(
      [
        { pattern: "**/questions/**/info.json" },
        { pattern: "**/questions/**/question.html" },
        { pattern: "**/questions/**/server.py" },
      ],
      guard(new QuestionHeaderCodeLensProvider(courseCache, assessmentCache)),
    ),
    vscode.languages.registerCodeLensProvider(
      { pattern: "**/infoCourse.json" },
      guard(new CourseHeaderCodeLensProvider(courseCache, instanceCache)),
    ),
    vscode.languages.registerCodeLensProvider(
      { pattern: "**/infoCourseInstance.json" },
      guard(new CourseInstanceHeaderCodeLensProvider(
        courseCache,
        instanceCache,
        assessmentCache,
      )),
    ),

    // Code Action Providers
    vscode.languages.registerCodeActionsProvider(
      "json",
      guard(new MissingFileQuickFixProvider()),
      {
        providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
      },
    ),
    vscode.languages.registerCodeActionsProvider(
      anyFileSelector,
      guard(new DiagnosticQuickFixProvider(courseCache)),
      {
        providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
      },
    ),
  );
}

// This method is called when your extension is deactivated
export function deactivate() {}
