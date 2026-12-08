import * as fs from "node:fs";
import * as path from "node:path";
import { implicitAssessmentSetColor } from "../assessmentSets";
import { assessmentSetKind, tagKind } from "../courseNames";
import { Diagnostic } from "../diagnostic";
import { parseJsonc, pointerToPath, rangeOf, strictJsonErrors } from "../json";
import { questionFilePathsFromId } from "../questionPaths";
import { UsedNames } from "../referenceIndex";
import { FileRef, findFileRefs } from "../references/extract";
import { RefSpec, TargetKind } from "../references/specs";
import { SchemaName } from "../schemas";
import { implicitTagColor } from "../tags";
import { RuleContext, RuleImpl } from "./types";

/**
 * Reports JSON syntax errors. PrairieLearn reads course JSON with JSON.parse,
 * so comments and trailing commas fail its sync. (Other rules still read
 * such files tolerantly.)
 */
export const jsonSyntax: RuleImpl = ({ text }) => {
  const seen = new Set<number>();
  const diagnostics: Diagnostic[] = [];
  for (const e of strictJsonErrors(text)) {
    if (seen.has(e.offset)) {
      continue; // one error per position is enough
    }
    seen.add(e.offset);
    const comma = /,\s*$/.exec(text.slice(0, e.offset));
    const range = comma && e.message !== "InvalidCommentToken"
      ? { startOffset: comma.index, endOffset: comma.index + 1 }
      : { startOffset: e.offset, endOffset: e.offset + Math.max(1, e.length) };
    diagnostics.push({
      ...range,
      message:
        e.message === "InvalidCommentToken"
          ? "comments are not allowed: PrairieLearn reads course JSON with JSON.parse"
          : comma
            ? "trailing commas are not allowed: PrairieLearn reads course JSON with JSON.parse"
            : `invalid JSON: ${e.message}`,
      severity: "error",
    });
  }
  return diagnostics;
};

/** Validates the file against PrairieLearn's JSON schema for the PL version. */
export function schemaRule(name: SchemaName): RuleImpl {
  return async ({ doc, schemas, plVersion }) => {
    if (doc.errors.length > 0 || doc.value === undefined) {
      return []; // jsonSyntax reports these
    }
    const schema = await schemas.get(name, plVersion);
    if (!schema || schema.validate(doc.value)) {
      return [];
    }

    const seen = new Set<string>();
    const diagnostics: Diagnostic[] = [];
    for (const err of schema.validate.errors ?? []) {
      let jsonPath = pointerToPath(err.instancePath);
      let message = `${err.instancePath || "root"} ${err.message}`;
      let severity: Diagnostic["severity"] = "error";
      let metadata: Diagnostic["metadata"];
      if (err.keyword === "additionalProperties") {
        // Newer PL versions may accept properties an older pinned schema lacks
        const prop = String(err.params.additionalProperty);
        jsonPath = [...jsonPath, prop];
        message = `unknown property "${prop}"`;
        severity = "warning";
      } else if (err.keyword === "enum") {
        message += `: ${(err.params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`;
      } else if (err.keyword === "required") {
        metadata = {
          kind: "schema-required-property",
          path: jsonPath,
          property: String(err.params.missingProperty),
        };
      } else if (err.keyword === "pattern") {
        metadata = {
          kind: "schema-pattern",
          path: jsonPath,
          pattern: String(err.params.pattern),
        };
      }
      const key = `${jsonPath.join("/")}\0${message}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      let range = rangeOf(doc, jsonPath);
      if (err.keyword === "required") {
        // Point at the opening brace rather than the whole object
        range = { startOffset: range.startOffset, endOffset: range.startOffset + 1 };
      }
      diagnostics.push({
        ...range,
        message: `${message} (PL schema ${schema.label})`,
        severity,
        metadata,
      });
    }
    return diagnostics;
  };
}

function refsOf(ctx: RuleContext, filter: (spec: RefSpec) => boolean): FileRef[] {
  const { relPath, plDate, courseRoot, filePath } = ctx;
  return findFileRefs(ctx, relPath, plDate, { courseRoot, fileDir: path.dirname(filePath) }, filter);
}

function existsAs(target: string, kind: Exclude<TargetKind, "question">): boolean {
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  return kind === "file" ? !!stat?.isFile() : !!stat;
}

/** A missing or incomplete question directory, or undefined if it is fine. */
function questionProblem(
  ref: FileRef & { target: string },
  courseRoot: string,
  readText?: (file: string) => string | undefined,
): Omit<Diagnostic, "startOffset" | "endOffset" | "severity"> | undefined {
  const paths = questionFilePathsFromId({ courseId: courseRoot, localId: ref.value });
  const existing = paths.strict();
  if (!existing.dir) {
    return {
      message: `missing question: expected question directory ${paths.dir}`,
      related: [{ path: paths.infoJson, message: "Expected location of info.json" }],
    };
  }
  if (!existing.infoJson) {
    return {
      message: "incomplete question: missing required JSON file",
      related: [{ path: paths.infoJson, message: "Expected location of info.json" }],
    };
  }
  if (!existing.questionHtml) {
    const text = readText ? readText(existing.infoJson) : fs.readFileSync(existing.infoJson, "utf8");
    if (text === undefined) { return; }
    const info = parseJsonc(text) as
      | { options?: { text?: unknown } }
      | undefined;
    if (typeof info?.options?.text !== "string") {
      return {
        message: "incomplete question: missing required html file",
        related: [{ path: paths.questionHtml, message: "Expected location of question.html" }],
      };
    }
  }
  return undefined;
}

/** Reports every reference governed by `rule` whose target is missing or invalid. */
export function referencesExist(rule: string): RuleImpl {
  return (ctx) => {
    const diagnostics: Diagnostic[] = [];
    for (const ref of refsOf(ctx, (s) => s.rule === rule)) {
      if (ref.sharedQuestion) {
        continue;
      }
      const range = { startOffset: ref.startOffset, endOffset: ref.endOffset };
      const severity = ref.spec.severity ?? "error";
      if (ref.target === null) {
        diagnostics.push({ ...range, message: ref.problem ?? `invalid path "${ref.value}"`, severity: "error" });
      } else if (ref.spec.target === "question") {
        const problem = questionProblem(ref as FileRef & { target: string }, ctx.courseRoot, ctx.readText);
        if (problem) {
          diagnostics.push({ ...range, ...problem, severity });
        }
      } else if (!existsAs(ref.target, ref.spec.target)) {
        diagnostics.push({
          ...range,
          message: `${ref.spec.target === "file" ? "file" : "file or directory"} not found: ${path.relative(ctx.courseRoot, ref.target)}`,
          severity,
          related: [{ path: ref.target, message: "Expected location of file" }],
        });
      }
    }
    return diagnostics;
  };
}

/** Warns on every occurrence of a question used more than once in a file. */
export const duplicateQuestionIds: RuleImpl = (ctx) => {
  const byId = new Map<string, FileRef[]>();
  for (const ref of refsOf(ctx, (s) => s.target === "question")) {
    byId.set(ref.value, [...(byId.get(ref.value) ?? []), ref]);
  }
  return [...byId.values()]
    .filter((refs) => refs.length > 1)
    .flatMap((refs) =>
      refs.map((ref): Diagnostic => ({
        startOffset: ref.startOffset,
        endOffset: ref.endOffset,
        message: `Duplicate question ID: "${ref.value}" appears ${refs.length} times`,
        severity: "warning",
      }))
    );
};

/** Notes a question that no assessment uses, on its title. */
export const unusedQuestion: RuleImpl = ({ references, filePath, courseRoot, doc }) => {
  if (!references || doc.errors.length > 0) {
    return []; // jsonSyntax reports syntax errors
  }
  const dir = path.dirname(filePath);
  const used = references
    .usesOf(dir)
    .some((use) => use.ref.spec.target === "question" && use.ref.target === dir);
  if (used) {
    return [];
  }
  const localId = path.relative(path.join(courseRoot, "questions"), dir).split(path.sep).join("/");
  return [{
    ...rangeOf(doc, ["title"]),
    message: `question "${localId}" is not used by any assessment`,
    severity: "info",
    identifier: localId,
  }];
};

/** Navigator policy: PL permits course elements to override built-ins. */
export const elementShadowsBuiltin: RuleImpl = async ({ filePath, schemas, plVersion }) => {
  const name = path.basename(path.dirname(filePath));
  const builtin = (await schemas.getElements(plVersion))?.get(name);
  return builtin ? [{
    startOffset: 0, endOffset: 1, severity: "error",
    identifier: name,
    message: `course element "${name}" shadows built-in element "${builtin.name}"`,
  }] : [];
};

/**
 * Flags each entry of infoCourse.json's `kind` array (tags or assessment
 * sets) whose name no file in the course uses, on that name.
 */
function unusedCourseNames(kind: keyof UsedNames, describe: (name: string) => string): RuleImpl {
  return ({ references, doc }) => {
    const defined = (doc.value as Record<string, unknown> | undefined)?.[kind];
    if (!references || doc.errors.length > 0 || !Array.isArray(defined)) {
      return [];
    }
    const used = references.namesUsed(kind);
    return defined.flatMap((entry: { name?: unknown } | null, i): Diagnostic[] =>
      typeof entry?.name === "string" && !used.has(entry.name)
        ? [{
            ...rangeOf(doc, [kind, i, "name"]),
            message: describe(entry.name),
            severity: "warning",
            identifier: entry.name,
          }]
        : []
    );
  };
}

export const unusedTags = unusedCourseNames(
  "tags",
  (name) => `tag "${name}" is not used by any question`
);

/**
 * Notes each tag a question uses that infoCourse.json does not define and
 * PrairieLearn has no default for. PrairieLearn accepts these, creating
 * them in gray.
 */
export const undefinedTags: RuleImpl = ({ references, doc }) => {
  const tags = (doc.value as { tags?: unknown } | undefined)?.tags;
  if (!references || doc.errors.length > 0 || !Array.isArray(tags)) {
    return [];
  }
  const defined = references.namesDefined("tags");
  return tags.flatMap((name: unknown, i): Diagnostic[] =>
    typeof name === "string" && !defined.has(name) && !tagKind.plDefault(name)
      ? [{
          ...rangeOf(doc, ["tags", i]),
          message: `tag "${name}" is not defined in infoCourse.json (PrairieLearn will create it as ${implicitTagColor})`,
          severity: "info",
          identifier: name,
        }]
      : []
  );
};

export const unusedAssessmentSets = unusedCourseNames(
  "assessmentSets",
  (name) => `assessment set "${name}" is not used by any assessment`
);

/**
 * Notes an assessment's `set` when infoCourse.json does not define it and
 * PrairieLearn has no default for it. PrairieLearn accepts it, creating a
 * gray set whose abbreviation and heading are its name.
 */
export const undefinedAssessmentSets: RuleImpl = ({ references, doc }) => {
  const set = (doc.value as { set?: unknown } | undefined)?.set;
  if (
    !references ||
    doc.errors.length > 0 ||
    typeof set !== "string" ||
    references.namesDefined("assessmentSets").has(set) ||
    assessmentSetKind.plDefault(set)
  ) {
    return [];
  }
  return [{
    ...rangeOf(doc, ["set"]),
    message: `assessment set "${set}" is not defined in infoCourse.json (PrairieLearn will create it as ${implicitAssessmentSetColor})`,
    severity: "info",
    identifier: set,
  }];
};
