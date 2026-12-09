import * as path from "node:path";
import { isExcluded, NavigatorConfig } from "../config";
import { courseRelativePath, matchesGlob, questionHtml } from "../courseFiles";
import { scanHtmlAsync } from "../html";
import { Diagnostic } from "../diagnostic";
import { JsonDoc, parseJsonDoc } from "../json";
import { IsoDate, matchesRange, versionDate } from "../plVersion";
import { questionDirsWithoutInfo } from "../questionDirs";
import { ReferenceIndex } from "../referenceIndex";
import { SchemaStore } from "../schemas";
import { indexedRules, isRuleId, ruleDiagnosticCode, RuleId, rules } from "./registry";
import { isElementSpec } from "../elements";
import { refSpecs } from "../references/specs";
import { RuleEntry, RuleImpl, RuleTable } from "./types";

/** The implementation of each rule that applies to `relPath` at `plDate`. */
export function selectRules<Id extends string = RuleId>(
  relPath: string,
  plDate: IsoDate,
  table: RuleTable = rules
): [Id, RuleImpl][] {
  const selected: [Id, RuleImpl][] = [];
  for (const [id, entries] of Object.entries(table) as [Id, readonly RuleEntry[]][]) {
    const entry = entries.find(
      ([range, files]) => matchesGlob(relPath, files) && matchesRange(range, plDate)
    );
    if (entry) {
      selected.push([id, entry[2]]);
    }
  }
  return selected;
}

/** Globs, relative to a course root, of every file some rule applies to. */
export function checkableGlobs(): string[] {
  return [...new Set(Object.values(rules).flatMap((entries) => entries.map(([, files]) => files)))];
}

/** Whether any rule applies to this course-relative path, at any version. */
export function isCheckable(relPath: string): boolean {
  return Object.values(rules).some((entries: readonly RuleEntry[]) =>
    entries.some(([, files]) => matchesGlob(relPath, files))
  );
}

/** Runs every applicable, enabled rule on one file of a course. */
export async function runRules(
  filePath: string,
  text: string,
  options: {
    courseRoot: string;
    config: NavigatorConfig;
    schemas: SchemaStore;
    references?: ReferenceIndex;
    /** Editor-only policy; headless callers retain full analysis. */
    elements?: boolean;
    readText?: (file: string) => string | undefined;
    isCurrent?: () => boolean;
  }
): Promise<Diagnostic[]> {
  const { courseRoot, config, schemas, references } = options;
  const relPath = courseRelativePath(courseRoot, filePath);
  const plDate = versionDate(config.plVersion);
  let doc: JsonDoc | undefined;
  const tags = options.elements !== false && matchesGlob(relPath, questionHtml)
    ? await scanHtmlAsync(text, false, options.isCurrent) : undefined;
  const ctx = {
    courseRoot,
    filePath,
    relPath,
    text,
    tags,
    // Parsed on first use: not every rule reads JSON
    get doc() {
      return (doc ??= parseJsonDoc(text));
    },
    plVersion: config.plVersion,
    plDate,
    schemas,
    references,
    readText: options.readText,
  };

  const results = await Promise.all(
    selectRules<RuleId>(relPath, plDate)
      .filter(([id]) => config.rules[id] !== "off")
      .filter(([id]) => references?.complete !== false || !indexedRules.includes(id))
      .filter(([id]) => options.elements !== false || (id !== "element-shadows-builtin" &&
        !refSpecs.some((spec) => spec.rule === id && isElementSpec(spec) && matchesGlob(relPath, spec.files))))
      .map(async ([id, impl]) => {
        const setting = config.rules[id];
        let diagnostics: Diagnostic[];
        try {
          diagnostics = await impl(ctx);
        } catch (e) {
          // One broken rule must not stop the others
          diagnostics = [{ startOffset: 0, endOffset: 0, message: `internal error in rule: ${e}`, severity: "warning" }];
        }
        return diagnostics.map((d) => withRuleSetting(d, id, config));
      })
  );
  return withoutIgnoredDiagnostics(
    filePath,
    results.flat().sort((a, b) => a.startOffset - b.startOffset),
    config
  );
}

/** Removes exact per-file diagnostic occurrences suppressed in the config. */
function withoutIgnoredDiagnostics(
  filePath: string,
  diagnostics: Diagnostic[],
  config: NavigatorConfig
): Diagnostic[] {
  const ignores = config.ignoredDiagnostics.filter((ignore) => ignore.file === filePath);
  if (ignores.length === 0) {
    return diagnostics;
  }
  const occurrences = new Map<string, number>();
  return diagnostics.filter((diagnostic) => {
    const prefix = "prairielearn-navigator/";
    const id = diagnostic.code?.startsWith(prefix)
      ? diagnostic.code.slice(prefix.length).split("/")[0]
      : undefined;
    if (id === undefined || !isRuleId(id)) {
      return true;
    }
    const key = `${id}\0${diagnostic.message}`;
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    return !ignores.some(
      (ignore) =>
        ignore.rule === id &&
        (ignore.identifier !== undefined
          ? ignore.identifier === diagnostic.identifier
          : ignore.message === diagnostic.message && ignore.occurrence === occurrence)
    );
  });
}

/** Tags a rule's diagnostic with its code and the configured severity. */
function withRuleSetting(d: Diagnostic, id: RuleId, config: NavigatorConfig): Diagnostic {
  const setting = config.rules[id];
  return {
    ...d,
    code: ruleDiagnosticCode(id),
    severity: setting !== undefined && setting !== "off" ? setting : d.severity,
  };
}

/**
 * Runs the rules that look at a course as a whole rather than one file.
 * Returns diagnostics by the absolute path of the file each is shown on.
 */
export function runCourseRules(
  courseRoot: string,
  config: NavigatorConfig
): Map<string, Diagnostic[]> {
  const out = new Map<string, Diagnostic[]>();
  if (config.rules["question-info-missing"] === "off") {
    return out;
  }
  for (const { dir, anchor } of questionDirsWithoutInfo(courseRoot)) {
    if (isExcluded(config, anchor)) {
      continue;
    }
    const infoJson = path.join(dir, "info.json");
    const localId = courseRelativePath(path.join(courseRoot, "questions"), dir);
    const diagnostic: Diagnostic = {
      startOffset: 0,
      endOffset: 0,
      message:
        `directory "${localId}" in questions/ has files but no info.json: ` +
        `PrairieLearn will fail to load it from disk ` +
        `(Missing JSON file: ${courseRelativePath(courseRoot, infoJson)})`,
      severity: "error",
      related: [{ path: infoJson, message: "Expected location of info.json" }],
    };
    const diagnostics = withoutIgnoredDiagnostics(
      anchor,
      [withRuleSetting(diagnostic, "question-info-missing", config)],
      config
    );
    if (diagnostics.length > 0) {
      out.set(anchor, diagnostics);
    }
  }
  return out;
}
