import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Ajv from "ajv";
import { findNodeAtLocation } from "jsonc-parser";
import { test } from "vitest";
import {
  assessmentSetAt,
  assessmentSetNameAt,
  courseAssessmentSets,
  implicitAssessmentSet,
  plDefaultAssessmentSet,
} from "../core/assessmentSets";
import {
  assessmentId,
  assessmentPrefixFor,
  assessmentTarget,
  courseAssessments,
  courseInstances,
  nextAssessmentNumber,
  planAssessmentRename,
} from "../core/assessments";
import { configKeys, isExcluded, loadConfig, ruleSetting, severitySetting } from "../core/config";
import { isWithinDir } from "../core/courseFiles";
import {
  AddContext,
  addNouns,
  AddPrompt,
  collectAddValues,
  resolveAddValues,
  stepBack,
} from "../core/additions";
import { appendJsonEdits, jsonValueRange, removeJsonValues } from "../core/jsonEdits";
import { parentsEmptiedBy, removeEmptyParents } from "../core/emptyDirs";
import { findElements } from "../core/html";
import { parseJsonc, parseJsonDoc, rangeOf } from "../core/json";
import { matchesRange, validatePlVersion } from "../core/plVersion";
import { questionDirsWithoutInfo } from "../core/questionDirs";
import { prepareFileChanges } from "../core/fileEdits";
import { planQidReferenceRemovals, planQidReferenceRenames } from "../core/qidRenames";
import { indexCourse } from "../core/referenceIndex";
import { fileRefAt, findFileRefs, openTarget, sourceOf } from "../core/references/extract";
import { RefSpec, refSpecs } from "../core/references/specs";
import { isRuleId, rules } from "../core/rules/registry";
import { isCheckable, runCourseRules, runRules, selectRules } from "../core/rules/run";
import { RuleImpl } from "../core/rules/types";
import { clearSchemaCache, SchemaStore } from "../core/schemas";
import { findCourseNameReferences, planCourseNameRename } from "../core/courseNameRenames";
import { assessmentSetKind, courseNameAt, tagKind } from "../core/courseNames";
import { courseTags, plBadgeColors, plDefaultTag, tagAt, tagNameAt } from "../core/tags";
import { vscodeRuleSettings } from "../providers/ruleSettings";
import { treeOf } from "../core/jsonTree";

const fixtures = path.join(__dirname, "fixtures");
const brokenCourse = path.join(fixtures, "broken");
const schemaCache = path.join(fixtures, "schema-cache");
const pinnedSha = "151aabd1167dbdc170c50f71295a74de9f31db05";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pl-navigator-test-"));
}

// ── Versions ──

test("PL versions are latest, dates, or commit shas", () => {
  assert.equal(validatePlVersion("latest"), undefined);
  assert.equal(validatePlVersion("2025-06-01"), undefined);
  assert.equal(validatePlVersion(pinnedSha), undefined);
  assert.match(validatePlVersion("2025-13-45") ?? "", /invalid plVersion/);
  assert.match(validatePlVersion("1.2.3") ?? "", /invalid plVersion/);
  assert.match(validatePlVersion(3) ?? "", /must be a string/);
});

test("version ranges are conjunctions of date comparisons", () => {
  assert.ok(matchesRange("*", "2020-01-01"));
  assert.ok(matchesRange(">=2023-05-01 <2025-04-17", "2024-01-01"));
  assert.ok(!matchesRange(">=2023-05-01 <2025-04-17", "2025-04-17"));
  assert.ok(matchesRange("<=2025-04-17", "2025-04-17"));
  assert.ok(matchesRange("2025-04-17", "2025-04-17"));
  assert.throws(() => matchesRange(">=v2", "2025-01-01"), /invalid version range/);
});

// ── JSON ──

test("parsed values are plain objects (ajv's deep equality needs valueOf)", () => {
  const { value } = parseJsonDoc('{ "a": { "b": 1 } }');
  assert.equal(Object.getPrototypeOf((value as { a: object }).a), Object.prototype);
});

test("rangeOf locates values and keys, falling back to ancestors", () => {
  const text = '{\n  // comment\n  "a": { "b": [1, "x"] }\n}';
  const doc = parseJsonDoc(text);
  assert.deepEqual(doc.errors, []);
  const slice = (r: { startOffset: number; endOffset: number }) =>
    text.slice(r.startOffset, r.endOffset);
  assert.equal(slice(rangeOf(doc, ["a", "b", 1])), '"x"');
  assert.equal(slice(rangeOf(doc, ["a", "b"], { key: true })), '"b"');
  assert.equal(slice(rangeOf(doc, ["a", "missing"])), '{ "b": [1, "x"] }');
});

// ── Config ──

test("config file values are resolved relative to the file", () => {
  const { config, file, problems } = loadConfig(brokenCourse);
  assert.deepEqual(problems, []);
  assert.equal(file, path.join(brokenCourse, ".pl-navigator.jsonc"));
  assert.equal(config.plVersion, pinnedSha);
  assert.equal(config.schemaCacheDir, schemaCache);
});

test("overrides take precedence over the config file", () => {
  const { config } = loadConfig(brokenCourse, {
    overrides: { plVersion: "2025-01-01", rules: { schema: "off" } },
  });
  assert.equal(config.plVersion, "2025-01-01");
  assert.equal(config.schemaCacheDir, schemaCache);
  assert.deepEqual(config.rules, { schema: "off" });
});

test("without a config file, defaults apply", () => {
  const dir = tmpDir();
  const { config, file, problems } = loadConfig(dir);
  assert.equal(file, undefined);
  assert.deepEqual(problems, []);
  assert.equal(config.plVersion, "latest");
  assert.match(config.schemaCacheDir, /prairielearn-navigator/);
});

test("excludes add up across sources and match relative to where they are declared", () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, ".pl-navigator.jsonc"),
    '{ "excludes": ["questions/archive/**"] }'
  );
  // Declared relative to the parent directory, as a workspace setting would be
  const { config, problems } = loadConfig(dir, {
    overrides: { excludes: [`${path.basename(dir)}/**/*.html`] },
    overridesBaseDir: path.dirname(dir),
  });
  assert.deepEqual(problems, []);
  const at = (rel: string) => path.join(dir, rel);
  assert.ok(isExcluded(config, at("questions/archive/old/info.json")));
  assert.ok(!isExcluded(config, at("questions/current/info.json")));
  assert.ok(isExcluded(config, at("questions/current/question.html")));
  assert.ok(!isExcluded(config, "/elsewhere/questions/archive/q/info.json"));

  const bad = loadConfig(null, { overrides: { excludes: "questions/**" } });
  assert.match(bad.problems[0].message, /excludes must be an array/);
});

test("ignored diagnostics resolve files relative to their config source", () => {
  const { config, problems } = loadConfig(null, {
    overridesBaseDir: brokenCourse,
    overrides: {
      ignoredDiagnostics: [{
        file: "questions/deps/info.json",
        rule: "client-files-course-exist",
        message: "file not found",
        occurrence: 1,
      }, {
        file: "questions/draft/info.json",
        rule: "unused-question",
        identifier: "draft",
      }],
    },
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(config.ignoredDiagnostics, [{
    file: path.join(brokenCourse, "questions/deps/info.json"),
    rule: "client-files-course-exist",
    message: "file not found",
    occurrence: 1,
  }, {
    file: path.join(brokenCourse, "questions/draft/info.json"),
    rule: "unused-question",
    identifier: "draft",
  }]);
});

test("invalid config values are reported and replaced by defaults", () => {
  const { config, problems } = loadConfig(null, {
    configPath: path.join(fixtures, "configs/invalid.jsonc"),
  });
  assert.equal(config.plVersion, "latest");
  assert.deepEqual(
    problems.map((p) => [p.severity, p.message.split(":")[0]]),
    [
      ["error", 'invalid plVersion "v1.2.3"'],
      ["warning", 'unknown config key "colour"'],
      ["warning", 'unknown rule "nope"'],
    ]
  );
});

// ── Rule registry ──

test("the first entry matching both version and glob wins", () => {
  const impl = (name: string): RuleImpl => () => [
    { startOffset: 0, endOffset: 0, message: name, severity: "error" },
  ];
  const table = {
    r: [
      [">=2025-01-01", "questions/**/info.json", impl("new")],
      ["*", "questions/**/info.json", impl("old")],
      ["*", "infoCourse.json", impl("course")],
    ],
    other: [["<2020-01-01", "questions/**/info.json", impl("ancient")]],
  } as const;
  const names = (relPath: string, date: string) =>
    selectRules(relPath, date, table).map(([id, f]) => `${id}:${(f({} as never) as { message: string }[])[0].message}`);

  assert.deepEqual(names("questions/a/b/info.json", "2026-01-01"), ["r:new"]);
  assert.deepEqual(names("questions/a/info.json", "2024-06-01"), ["r:old"]);
  assert.deepEqual(names("questions/a/info.json", "2019-06-01"), ["r:old", "other:ancient"]);
  assert.deepEqual(names("infoCourse.json", "2026-01-01"), ["r:course"]);
  assert.deepEqual(names("elsewhere.json", "2026-01-01"), []);
});

test("the config file's JSON schema matches the config keys, rule ids, and settings", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../schemas/pl-navigator.schema.json"), "utf-8")
  );
  assert.deepEqual(Object.keys(schema.properties).sort(), ["$schema", ...configKeys].sort());
  assert.deepEqual(
    [...schema.properties.rules.propertyNames.enum].sort(),
    Object.keys(rules).sort()
  );
  assert.deepEqual(schema.properties.rules.additionalProperties.enum, ruleSetting.options);
  assert.deepEqual(
    [...schema.properties.ignoredDiagnostics.items.properties.rule.enum].sort(),
    Object.keys(rules).sort()
  );
  // The unused* shorthands are the only top-level enums
  const shorthands = Object.values(schema.properties).filter((p) => (p as { enum?: unknown }).enum);
  assert.ok(shorthands.length > 0);
  for (const p of shorthands) {
    assert.deepEqual((p as { enum: unknown }).enum, severitySetting.options);
  }
});

test("runtime config and editor schema require one diagnostic suppression selector", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../schemas/pl-navigator.schema.json"), "utf-8")
  );
  const validate = new Ajv().compile(schema);
  const base = { file: "infoCourse.json", rule: "unused-tag" };
  const cases = [
    [{ identifier: "draft-*" }, true],
    [{ identifierGlob: "draft-*" }, true],
    [{ message: "unused", occurrence: 1 }, true],
    [{ identifierGlob: "" }, false],
    [{ identifier: "draft", identifierGlob: "draft-*" }, false],
    [{ identifierGlob: "draft-*", message: "unused", occurrence: 1 }, false],
    [{ identifierGlob: "draft-*", message: "unused" }, false],
    [{ identifierGlob: "draft-*", occurrence: 1 }, false],
  ] as const;
  for (const [selector, valid] of cases) {
    const entry = { ...base, ...selector };
    const overrides = { ignoredDiagnostics: [entry] };
    assert.equal(validate(overrides), valid, JSON.stringify(selector));
    const { config, problems } = loadConfig(null, { overrides });
    assert.equal(problems.length, valid ? 0 : 1, JSON.stringify(selector));
    assert.deepEqual(config.ignoredDiagnostics, valid ? [{
      ...entry,
      file: path.resolve(base.file),
    }] : []);
  }

  const { config, problems } = loadConfig(null, {
    overrides: { ignoredDiagnostics: [{ ...base, identifierGlob: "x".repeat(65537) }] },
  });
  assert.deepEqual(config.ignoredDiagnostics, []);
  assert.match(problems[0].message, /identifierGlob must be a valid non-empty glob pattern/);
});

test("every rule has a dedicated VS Code severity dropdown", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../package.json"), "utf-8")
  );
  const properties = manifest.contributes.configuration.properties;
  assert.deepEqual(Object.keys(vscodeRuleSettings).sort(), Object.keys(rules).sort());
  for (const [id, key] of Object.entries(vscodeRuleSettings)) {
    const setting = properties[`prairielearn-navigator.${key}`];
    assert.ok(setting, `${id} is missing its VS Code setting`);
    assert.deepEqual(setting.enum, ["default", "off", "info", "warning", "error"]);
    assert.equal(setting.default, "default");
  }
});

test("isCheckable covers every PL course JSON file", () => {
  for (const p of [
    "infoCourse.json",
    "courseInstances/Fa26/infoCourseInstance.json",
    "courseInstances/Fa26/assessments/hw1/infoAssessment.json",
    "questions/topic/q1/info.json",
    "elements/my-element/info.json",
    "elementExtensions/pl-thing/ext/info.json",
    "questions/topic/q1/question.html",
  ]) {
    assert.ok(isCheckable(p), p);
  }
  assert.ok(!isCheckable("clientFilesCourse/data.json"));
});

test("runRules stamps rule codes and applies severity overrides", async () => {
  const file = path.join(brokenCourse, "questions/deps/info.json");
  const text = fs.readFileSync(file, "utf-8");
  const { config } = loadConfig(brokenCourse);
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });

  const ds = await runRules(file, text, { courseRoot: brokenCourse, config, schemas });
  assert.deepEqual(
    ds.map((d) => [text.slice(d.startOffset, d.endOffset), d.severity, d.code]),
    [
      ["missing.css", "error", "prairielearn-navigator/client-files-course-exist"],
      ["../escape.js", "error", "prairielearn-navigator/client-files-course-exist"],
    ]
  );

  const relaxed = { ...config, rules: { "client-files-course-exist": "warning" as const } };
  const warned = await runRules(file, text, { courseRoot: brokenCourse, config: relaxed, schemas });
  assert.ok(warned.every((d) => d.severity === "warning"));

  const off = { ...config, rules: { "client-files-course-exist": "off" as const } };
  assert.deepEqual(await runRules(file, text, { courseRoot: brokenCourse, config: off, schemas }), []);
});

test("an ignored diagnostic suppresses only the selected occurrence in its file", async () => {
  const file = path.join(
    brokenCourse,
    "courseInstances/Fa26/assessments/hw1/infoAssessment.json"
  );
  const text = fs.readFileSync(file, "utf-8");
  const message = 'Duplicate question ID: "good" appears 2 times';
  const { config } = loadConfig(brokenCourse, {
    overridesBaseDir: brokenCourse,
    overrides: {
      ignoredDiagnostics: [
        { file: path.relative(brokenCourse, file), rule: "duplicate-question-id", identifierGlob: "**" },
        { file: path.relative(brokenCourse, file), rule: "duplicate-question-id", message, occurrence: 2 },
      ],
    },
  });
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const diagnostics = await runRules(file, text, {
    courseRoot: brokenCourse,
    config: { ...config, rules: { schema: "off", "question-exists": "off" } },
    schemas,
  });
  assert.deepEqual(
    diagnostics.map((diagnostic) => [
      text.slice(diagnostic.startOffset, diagnostic.endOffset),
      diagnostic.message,
    ]),
    [["good", message]]
  );
  assert.equal(text.slice(0, diagnostics[0].startOffset).split("\n").length, 10);
});

test("ignored diagnostic globs match full identifiers for one file and rule", async () => {
  const courseRoot = path.join(fixtures, "names");
  const file = "questions/draft/topic/example/info.json";
  const other = "questions/draft/topic/other/info.json";
  const tags = [
    "draft-first", "draft-second", "Draft-third", "pre-draft-fourth",
    "literal-*", "literal-name", "draft/topic/example",
  ];
  const text = JSON.stringify({ title: "Q", tags });
  const { config, problems } = loadConfig(courseRoot, {
    overridesBaseDir: courseRoot,
    overrides: {
      rules: { schema: "off" },
      ignoredDiagnostics: [
        { file, rule: "undefined-tag", identifierGlob: "draft-*" },
        { file, rule: "undefined-tag", identifier: "literal-*" },
        { file, rule: "unused-question", identifierGlob: "draft/**" },
      ],
    },
  });
  assert.deepEqual(problems, []);

  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const references = indexCourse(courseRoot, "2026-01-01");
  const identifiers = async (relativeFile: string) => {
    const diagnostics = await runRules(path.join(courseRoot, relativeFile), text, {
      courseRoot, config, schemas, references,
    });
    return diagnostics.map((diagnostic) => diagnostic.identifier);
  };
  assert.deepEqual(await identifiers(file), [
    "Draft-third", "pre-draft-fourth", "literal-name", "draft/topic/example",
  ]);
  assert.deepEqual(await identifiers(other), ["draft/topic/other", ...tags]);
});

test("unused questions are noted on their title, given the reference index", async () => {
  const { config } = loadConfig(brokenCourse);
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const references = indexCourse(brokenCourse, "2026-01-01");
  const check = async (question: string, withIndex = true) => {
    const file = path.join(brokenCourse, "questions", question, "info.json");
    const text = fs.readFileSync(file, "utf-8");
    const ds = await runRules(file, text, {
      courseRoot: brokenCourse,
      config,
      schemas,
      references: withIndex ? references : undefined,
    });
    return ds
      .filter((d) => d.code === "prairielearn-navigator/unused-question")
      .map((d) => [text.slice(d.startOffset, d.endOffset), d.severity, d.message]);
  };

  assert.deepEqual(await check("deps"), [
    ['"Q"', "info", 'question "deps" is not used by any assessment'],
  ]);
  assert.deepEqual(await check("good"), []);
  assert.deepEqual(await check("topic/nested"), []);
  assert.deepEqual(await check("deps", false), []);
});

test("unused tags and assessment sets are flagged on their infoCourse.json name", async () => {
  const course = path.join(fixtures, "names");
  const file = path.join(course, "infoCourse.json");
  const text = fs.readFileSync(file, "utf-8");
  const { config } = loadConfig(course);
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const references = indexCourse(course, "2026-01-01");
  const ds = await runRules(file, text, { courseRoot: course, config, schemas, references });
  assert.deepEqual(
    ds.map((d) => [text.slice(d.startOffset, d.endOffset), d.severity, d.code, d.message]),
    [
      ['"unused"', "warning", "prairielearn-navigator/unused-tag", 'tag "unused" is not used by any question'],
      ['"Quiz"', "warning", "prairielearn-navigator/unused-assessment-set", 'assessment set "Quiz" is not used by any assessment'],
    ]
  );
  assert.deepEqual(await runRules(file, text, { courseRoot: course, config, schemas }), []);

  const suppressed = {
    ...config,
    ignoredDiagnostics: [{
      file,
      rule: "unused-tag" as const,
      identifier: "unused",
    }],
  };
  const remaining = await runRules(file, text, {
    courseRoot: course,
    config: suppressed,
    schemas,
    references,
  });
  assert.deepEqual(
    remaining.map((diagnostic) => diagnostic.code),
    ["prairielearn-navigator/unused-assessment-set"]
  );
});

test("undefined tags are noted on the question, except PrairieLearn defaults", async () => {
  const course = tmpDir();
  const infoCourse = path.join(course, "infoCourse.json");
  fs.writeFileSync(infoCourse, '{ "tags": [{ "name": "used", "color": "blue1" }] }');
  const file = path.join(course, "questions", "q", "info.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = '{ "title": "Q", "tags": ["used", "numeric", "nope", 3] }';
  fs.writeFileSync(file, text);
  const { config } = loadConfig(course);
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const references = indexCourse(course, "2026-01-01");
  assert.deepEqual([...references.namesDefined("tags")], ["used"]);
  assert.deepEqual(references.filesUsing("tags"), [file]);
  const undefinedTags = async (withIndex = true) =>
    (await runRules(file, text, {
      courseRoot: course,
      config,
      schemas,
      references: withIndex ? references : undefined,
    }))
      .filter((d) => d.code === "prairielearn-navigator/undefined-tag")
      .map((d) => [text.slice(d.startOffset, d.endOffset), d.severity, d.identifier, d.message]);

  assert.deepEqual(await undefinedTags(), [
    ['"nope"', "info", "nope", 'tag "nope" is not defined in infoCourse.json (PrairieLearn will create it as gray1)'],
  ]);
  assert.deepEqual(await undefinedTags(false), []);

  references.update(infoCourse, '{ "tags": [{ "name": "used" }, { "name": "nope" }] }');
  assert.deepEqual(await undefinedTags(), []);
  references.remove(infoCourse);
  assert.deepEqual([...references.namesDefined("tags")], []);
});

test("undefined assessment sets are noted on the assessment, except PrairieLearn defaults", async () => {
  const course = tmpDir();
  const infoCourse = path.join(course, "infoCourse.json");
  fs.writeFileSync(infoCourse, '{ "assessmentSets": [{ "abbreviation": "L", "name": "Lab", "heading": "Labs", "color": "blue1" }] }');
  const file = path.join(course, "courseInstances", "Fa26", "assessments", "a", "infoAssessment.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { config } = loadConfig(course);
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const references = indexCourse(course, "2026-01-01");
  assert.deepEqual([...references.namesDefined("assessmentSets")], ["Lab"]);
  const undefinedSets = async (set: unknown, withIndex = true) => {
    const text = JSON.stringify({ title: "A", set, number: "1" });
    return (await runRules(file, text, {
      courseRoot: course,
      config,
      schemas,
      references: withIndex ? references : undefined,
    }))
      .filter((d) => d.code === "prairielearn-navigator/undefined-assessment-set")
      .map((d) => [text.slice(d.startOffset, d.endOffset), d.severity, d.identifier, d.message]);
  };

  assert.deepEqual(await undefinedSets("Lab"), []);
  assert.deepEqual(await undefinedSets("Practice Quiz"), []);
  assert.deepEqual(await undefinedSets(3), []);
  assert.deepEqual(await undefinedSets("Recitation"), [
    [
      '"Recitation"',
      "info",
      "Recitation",
      'assessment set "Recitation" is not defined in infoCourse.json (PrairieLearn will create it as gray1)',
    ],
  ]);
  assert.deepEqual(await undefinedSets("Recitation", false), []);

  references.update(infoCourse, '{ "assessmentSets": [{ "name": "Recitation" }] }');
  assert.deepEqual(await undefinedSets("Recitation"), []);
  assert.deepEqual(await undefinedSets("Lab"), [
    ['"Lab"', "info", "Lab", 'assessment set "Lab" is not defined in infoCourse.json (PrairieLearn will create it as gray1)'],
  ]);
  references.remove(infoCourse);
  assert.deepEqual([...references.namesDefined("assessmentSets")], []);
});

test("assessment set helpers find definitions, defaults, and the set under the cursor", () => {
  const info = '{\n  "assessmentSets": [\n    { "abbreviation": "L", "name": "Lab", "heading": "Labs", "color": "blue1" },\n    { "color": "red2" }\n  ]\n}';
  const sets = courseAssessmentSets(parseJsonDoc(info));
  assert.deepEqual(
    sets.map(({ name, abbreviation, heading, color, index }) => ({ name, abbreviation, heading, color, index })),
    [{ name: "Lab", abbreviation: "L", heading: "Labs", color: "blue1", index: 0 }]
  );
  assert.equal(info.slice(sets[0].nameStart, sets[0].nameEnd), '"Lab"');
  assert.deepEqual(plDefaultAssessmentSet("Practice Quiz"), {
    abbreviation: "PQ", name: "Practice Quiz", heading: "Practice Quizzes", color: "pink1",
  });
  assert.equal(plDefaultAssessmentSet("Lab"), undefined);
  assert.deepEqual(implicitAssessmentSet("Lab"), { name: "Lab", abbreviation: "Lab", heading: "Lab", color: "gray1" });

  const assessmentText = '{ "set": "Lab", "number": "3", "title": "Lab" }';
  const at = (text: string, needle: string, rel: string) =>
    assessmentSetNameAt(rel, text, text.indexOf(needle) + 1);
  assert.deepEqual(
    assessmentSetAt(assessmentText, parseJsonDoc(assessmentText), assessmentText.indexOf('"Lab"') + 1),
    { name: "Lab", number: "3", start: 9, end: 14 }
  );
  assert.equal(assessmentSetAt(assessmentText, parseJsonDoc(assessmentText), assessmentText.lastIndexOf('"Lab"') + 1), undefined);
  assert.deepEqual(at(info, '"Lab"', "infoCourse.json"), {
    name: "Lab", start: sets[0].nameStart, end: sets[0].nameEnd, definition: true,
  });
  assert.equal(at(info, '"Labs"', "infoCourse.json"), undefined);
  assert.deepEqual(at(assessmentText, '"Lab"', "courseInstances/Fa26/assessments/a/infoAssessment.json"), {
    name: "Lab", start: 9, end: 14, definition: false,
  });
  assert.equal(at(assessmentText, '"Lab"', "questions/q/info.json"), undefined);
});

test("tag helpers find definitions and the tag under the cursor", () => {
  const info = '{\n  "tags": [\n    { "name": "hw", "color": "red1", "description": "Homework" },\n    { "color": "red2" }\n  ]\n}';
  const tags = courseTags(parseJsonDoc(info));
  assert.equal(tags.length, 1);
  assert.deepEqual(
    { ...tags[0], text: info.slice(tags[0].nameStart, tags[0].nameEnd) },
    { name: "hw", color: "red1", description: "Homework", index: 0, nameStart: tags[0].nameStart, nameEnd: tags[0].nameEnd, text: '"hw"' }
  );
  assert.deepEqual(courseTags(parseJsonDoc('{ "tags": {} }')), []);

  const question = '{ "title": "hw", "tags": ["a", "hw"] }';
  const doc = parseJsonDoc(question);
  const at = question.lastIndexOf("hw");
  assert.deepEqual(tagAt(question, doc, at), { name: "hw", index: 1, start: at - 1, end: at + 3 });
  assert.equal(tagAt(question, doc, question.indexOf("hw")), undefined); // the title
  assert.equal(tagAt(question, doc, question.indexOf("[")), undefined);

  assert.equal(plDefaultTag("MC")?.color, "green1");
  assert.equal(plDefaultTag("Fa21")?.color, "gray1");
  assert.equal(plDefaultTag("Fa22"), undefined);
  assert.equal(Object.keys(plBadgeColors).length, 30);
});

test("tag renames update the definition, questions, and suppressions", () => {
  const course = tmpDir();
  const write = (rel: string, text: string) => {
    const file = path.join(course, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const read = (file: string) => fs.readFileSync(file, "utf-8");
  const readText = (file: string) => fs.existsSync(file) ? read(file) : undefined;
  try {
    const infoCourse = write(
      "infoCourse.json",
      '{ "tags": [{ "name": "old", "color": "red1" }, { "name": "other" }] }'
    );
    const plain = write("questions/plain/info.json", '{ "tags": ["other", "old"] }');
    const both = write("questions/both/info.json", '{ "tags": ["old", "new", "other"] }');
    const twice = write("questions/twice/info.json", '{ "tags": ["other", "old", "old"] }');
    const untouched = write("questions/untouched/info.json", '{ "tags": ["other"] }');
    const config = write(
      ".pl-navigator.jsonc",
      '{ "ignoredDiagnostics": [\n' +
        '  { "file": "infoCourse.json", "rule": "unused-tag", "identifier": "old" },\n' +
        '  { "file": "infoCourse.json", "rule": "unused-assessment-set", "identifier": "old" }\n] }'
    );
    const index = indexCourse(course, "2026-01-01");

    assert.throws(() => planCourseNameRename(tagKind, index, "old", " ", readText), /must not be empty/);
    assert.throws(() => planCourseNameRename(tagKind, index, "old", "old", readText), /to itself/);
    assert.throws(() => planCourseNameRename(tagKind, index, "numeric", "x", readText), /not defined in infoCourse.json/);
    assert.throws(() => planCourseNameRename(tagKind, index, "old", "other", readText), /already defined/);

    const edits = planCourseNameRename(tagKind, index, "old", "new", readText);
    assert.deepEqual(
      [...new Set(edits.map((e) => e.file))].sort(),
      [config, infoCourse, both, plain, twice].sort()
    );
    for (const change of prepareFileChanges(edits)) {
      fs.writeFileSync(change.file, change.updated);
    }
    assert.deepEqual(courseTags(parseJsonDoc(read(infoCourse))).map((t) => t.name), ["new", "other"]);
    assert.deepEqual(JSON.parse(read(plain)).tags, ["other", "new"]);
    assert.deepEqual(JSON.parse(read(both)).tags, ["new", "other"]);
    assert.deepEqual(JSON.parse(read(twice)).tags, ["other", "new"]);
    assert.deepEqual(JSON.parse(read(untouched)).tags, ["other"]);
    assert.deepEqual(
      (parseJsonc(read(config)) as { ignoredDiagnostics: { identifier: string }[] })
        .ignoredDiagnostics.map((d) => d.identifier),
      ["new", "old"]
    );

    // Names needing escapes round-trip, and unsaved questions can be added
    const unsaved = path.join(course, "questions", "unsaved", "info.json");
    const unsavedText = '{ "tags": ["new"] }';
    const escaped = planCourseNameRename(
      tagKind,
      indexCourse(course, "2026-01-01"),
      "new",
      'a"b',
      (file) => file === unsaved ? unsavedText : readText(file),
      [unsaved, config]
    );
    assert.ok(escaped.some((e) => e.file === unsaved && e.replacement === '"a\\"b"'));
    for (const change of prepareFileChanges(escaped.filter((e) => e.file !== unsaved))) {
      fs.writeFileSync(change.file, change.updated);
    }
    assert.deepEqual(courseTags(parseJsonDoc(read(infoCourse))).map((t) => t.name), ['a"b', "other"]);
    assert.deepEqual(JSON.parse(read(plain)).tags, ["other", 'a"b']);
  } finally {
    fs.rmSync(course, { recursive: true, force: true });
  }
});

test("tag references list the definition and every question entry", () => {
  const course = tmpDir();
  const write = (rel: string, text: string) => {
    const file = path.join(course, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const readText = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined;
  try {
    const infoCourseText = '{\n  "tags": [{ "name": "old" }, { "name": "other" }]\n}';
    const infoCourse = write("infoCourse.json", infoCourseText);
    const plainText = '{ "tags": ["other", "old"] }';
    const plain = write("questions/plain/info.json", plainText);
    const twice = write("questions/twice/info.json", '{ "tags": ["old", "other", "old"] }');
    write("questions/untouched/info.json", '{ "tags": ["other", "numeric"] }');
    const index = indexCourse(course, "2026-01-01");
    const show = (o: { file: string; start: { line: number; column: number } }) =>
      `${path.relative(course, o.file)}:${o.start.line}:${o.start.column}`;

    const refs = findCourseNameReferences(tagKind, index, "old", readText);
    assert.deepEqual(refs.definitions.map(show), ["infoCourse.json:2:22"]);
    assert.deepEqual(refs.uses.map(show), [
      "questions/plain/info.json:1:21",
      "questions/twice/info.json:1:12",
      "questions/twice/info.json:1:28",
    ]);
    assert.deepEqual(findCourseNameReferences(tagKind, index, "numeric", readText), { definitions: [], uses: [] });

    // Unsaved questions are read through readText
    const unsaved = path.join(course, "questions", "unsaved", "info.json");
    const withUnsaved = findCourseNameReferences(
      tagKind,
      index,
      "old",
      (file) => file === unsaved ? '{ "tags": ["old"] }' : readText(file),
      [unsaved, infoCourse]
    );
    assert.ok(withUnsaved.uses.some((o) => o.file === unsaved));
    assert.equal(withUnsaved.definitions.length, 1);

    const nameAt = (rel: string, text: string, needle: string) =>
      tagNameAt(rel, text, text.indexOf(needle) + 1);
    assert.deepEqual(nameAt("infoCourse.json", infoCourseText, '"old"'), {
      name: "old", start: infoCourseText.indexOf('"old"'), end: infoCourseText.indexOf('"old"') + 5, definition: true,
    });
    assert.equal(nameAt("questions/plain/info.json", plainText, '"old"')?.definition, false);
    assert.equal(nameAt(path.relative(course, plain), plainText, '"tags"'), undefined);
    assert.equal(nameAt("courseInstances/x/infoCourseInstance.json", plainText, '"old"'), undefined);
  } finally {
    fs.rmSync(course, { recursive: true, force: true });
  }
});

test("assessment set renames update the definition, assessments, and suppressions", () => {
  const course = tmpDir();
  const write = (rel: string, text: string) => {
    const file = path.join(course, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const read = (file: string) => fs.readFileSync(file, "utf-8");
  const readText = (file: string) => fs.existsSync(file) ? read(file) : undefined;
  const rename = (oldName: string, newName: string) =>
    planCourseNameRename(assessmentSetKind, indexCourse(course, "2026-01-01"), oldName, newName, readText);
  try {
    const infoCourse = write(
      "infoCourse.json",
      '{ "tags": [{ "name": "HW" }], "assessmentSets": [{ "abbreviation": "HW", "name": "HW", "heading": "HW" }, { "name": "Quiz" }] }'
    );
    const hw1 = write("courseInstances/Fa26/assessments/hw1/infoAssessment.json", '{ "set": "HW", "number": "1" }');
    const hw2 = write("courseInstances/Sp27/assessments/hw2/infoAssessment.json", '{ "number": "2", "set": "HW" }');
    const quiz = write("courseInstances/Fa26/assessments/q1/infoAssessment.json", '{ "set": "Quiz" }');
    const question = write("questions/q/info.json", '{ "tags": ["HW"] }');
    const config = write(
      ".pl-navigator.jsonc",
      '{ "ignoredDiagnostics": [\n' +
        '  { "file": "infoCourse.json", "rule": "unused-assessment-set", "identifier": "HW" },\n' +
        '  { "file": "a/infoAssessment.json", "rule": "undefined-assessment-set", "identifier": "HW" },\n' +
        '  { "file": "infoCourse.json", "rule": "unused-tag", "identifier": "HW" }\n] }'
    );

    assert.throws(() => rename("HW", ""), /^Error: Assessment set names must not be empty$/);
    assert.throws(() => rename("HW", "HW"), /Assessment set "HW" cannot be renamed to itself/);
    assert.throws(() => rename("Exam", "x"), /Assessment set "Exam" is not defined in infoCourse.json/);
    assert.throws(() => rename("HW", "Quiz"), /Assessment set "Quiz" is already defined/);

    const edits = rename("HW", "Homework");
    assert.deepEqual([...new Set(edits.map((e) => e.file))].sort(), [config, infoCourse, hw1, hw2].sort());
    for (const change of prepareFileChanges(edits)) {
      fs.writeFileSync(change.file, change.updated);
    }
    assert.deepEqual(
      courseAssessmentSets(parseJsonDoc(read(infoCourse))).map(({ name, abbreviation }) => [name, abbreviation]),
      [["Homework", "HW"], ["Quiz", undefined]]
    );
    assert.deepEqual(courseTags(parseJsonDoc(read(infoCourse))).map((t) => t.name), ["HW"]);
    assert.equal(JSON.parse(read(hw1)).set, "Homework");
    assert.equal(JSON.parse(read(hw2)).set, "Homework");
    assert.equal(JSON.parse(read(quiz)).set, "Quiz");
    assert.deepEqual(JSON.parse(read(question)).tags, ["HW"]);
    assert.deepEqual(
      (parseJsonc(read(config)) as { ignoredDiagnostics: { identifier: string }[] })
        .ignoredDiagnostics.map((d) => d.identifier),
      ["Homework", "Homework", "HW"]
    );
  } finally {
    fs.rmSync(course, { recursive: true, force: true });
  }
});

test("assessment set references list the definition and every assessment's set", () => {
  const course = tmpDir();
  const write = (rel: string, text: string) => {
    const file = path.join(course, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const readText = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined;
  try {
    const infoCourseText = '{\n  "assessmentSets": [{ "name": "Lab" }, { "name": "Quiz" }]\n}';
    const infoCourse = write("infoCourse.json", infoCourseText);
    const labText = '{ "set": "Lab", "number": "1" }';
    const lab = write("courseInstances/Fa26/assessments/lab1/infoAssessment.json", labText);
    write("courseInstances/Sp27/assessments/lab2/infoAssessment.json", '{\n  "set": "Lab"\n}');
    write("courseInstances/Fa26/assessments/q1/infoAssessment.json", '{ "set": "Quiz" }');
    write("questions/q/info.json", '{ "tags": ["Lab"] }');
    const index = indexCourse(course, "2026-01-01");
    const show = (o: { file: string; start: { line: number; column: number } }) =>
      `${path.relative(course, o.file)}:${o.start.line}:${o.start.column}`;

    const refs = findCourseNameReferences(assessmentSetKind, index, "Lab", readText);
    assert.deepEqual(refs.definitions.map(show), ["infoCourse.json:2:32"]);
    assert.deepEqual(refs.uses.map(show), [
      "courseInstances/Fa26/assessments/lab1/infoAssessment.json:1:10",
      "courseInstances/Sp27/assessments/lab2/infoAssessment.json:2:10",
    ]);
    assert.deepEqual(
      findCourseNameReferences(assessmentSetKind, index, "Homework", readText),
      { definitions: [], uses: [] }
    );

    // Unsaved assessments are read through readText; other files are not uses
    const unsaved = path.join(course, "courseInstances", "Fa26", "assessments", "new", "infoAssessment.json");
    const withUnsaved = findCourseNameReferences(
      assessmentSetKind,
      index,
      "Lab",
      (file) => file === unsaved ? '{ "set": "Lab" }' : readText(file),
      [unsaved, infoCourse, path.join(course, "questions/q/info.json")]
    );
    assert.deepEqual(withUnsaved.uses.map((o) => o.file).filter((f) => !f.includes("lab")), [unsaved]);

    const nameAt = (rel: string, text: string, needle: string) => {
      const found = courseNameAt(rel, text, text.indexOf(needle) + 1);
      return found && [found.kind.noun, found.name, found.definition];
    };
    assert.deepEqual(nameAt("infoCourse.json", infoCourseText, '"Lab"'), ["assessment set", "Lab", true]);
    assert.deepEqual(nameAt(path.relative(course, lab), labText, '"Lab"'), ["assessment set", "Lab", false]);
    assert.deepEqual(nameAt("questions/q/info.json", '{ "tags": ["Lab"] }', '"Lab"'), ["tag", "Lab", false]);
    assert.equal(nameAt(path.relative(course, lab), labText, '"1"'), undefined);
  } finally {
    fs.rmSync(course, { recursive: true, force: true });
  }
});

test("severity keys are shorthand for their rule's setting", () => {
  const shorthands = [
    ["unusedQuestions", "unused-question"],
    ["unusedTags", "unused-tag"],
    ["unusedAssessmentSets", "unused-assessment-set"],
    ["missingQuestionInfo", "question-info-missing"],
  ] as const;
  for (const [key, rule] of shorthands) {
    const ruleFor = (value: string) =>
      loadConfig(null, { overrides: { [key]: value } }).config.rules[rule];
    assert.equal(ruleFor("ignored"), "off");
    assert.equal(ruleFor("info"), "info");
    assert.equal(ruleFor("warning"), "warning");
    assert.equal(ruleFor("error"), "error");
  }

  const { config, problems } = loadConfig(null, { overrides: { unusedQuestions: "off" } });
  assert.equal(config.rules["unused-question"], undefined);
  assert.deepEqual(problems.map((p) => p.message), [
    'unusedQuestions must be "ignored", "info", "warning", or "error"',
  ]);
});

test("question directories without info.json or any question below them are found, as PrairieLearn walks them", () => {
  const course = tmpDir();
  const write = (rel: string) => {
    fs.mkdirSync(path.dirname(path.join(course, rel)), { recursive: true });
    fs.writeFileSync(path.join(course, rel), "");
  };
  write("infoCourse.json");
  write("questions/q/info.json");
  write("questions/q/clientFilesQuestion/fig.png"); // inside a question: never walked
  write("questions/withHtml/server.py");
  write("questions/withHtml/question.html");
  write("questions/onlyFiles/b.py");
  write("questions/onlyFiles/a.txt");
  write("questions/topic/README.md"); // has a question below it
  write("questions/topic/nested/info.json");
  write("questions/empty/deeper/x.py");
  write("questions/.hidden/x.txt");
  write("questions/dotfiles/.DS_Store");

  const q = (rel: string) => path.join(course, "questions", rel);
  assert.deepEqual(questionDirsWithoutInfo(course), [
    { dir: q("empty/deeper"), anchor: q("empty/deeper/x.py") },
    { dir: q("onlyFiles"), anchor: q("onlyFiles/a.txt") },
    { dir: q("withHtml"), anchor: q("withHtml/question.html") },
  ]);
  assert.deepEqual(questionDirsWithoutInfo(tmpDir()), []);
});

test("runCourseRules reports question directories without info.json on their anchor", () => {
  const anchor = path.join(brokenCourse, "questions/onlyServer/server.py");
  const run = (overrides = {}) =>
    runCourseRules(brokenCourse, loadConfig(null, { overrides, overridesBaseDir: brokenCourse }).config);

  const [d] = run().get(anchor) ?? [];
  assert.equal(d.severity, "error");
  assert.equal(d.code, "prairielearn-navigator/question-info-missing");
  assert.equal(d.startOffset, 0);
  assert.match(d.message, /PrairieLearn will fail to load it from disk \(Missing JSON file: questions\/onlyServer\/info\.json\)/);
  assert.deepEqual(d.related?.map((r) => r.path), [path.join(brokenCourse, "questions/onlyServer/info.json")]);
  assert.deepEqual([...run().keys()].map((f) => path.relative(brokenCourse, f)), [
    "questions/noInfo/question.html",
    "questions/onlyServer/server.py",
  ]);

  assert.equal(run({ missingQuestionInfo: "warning" }).get(anchor)?.[0].severity, "warning");
  assert.equal(run({ missingQuestionInfo: "ignored" }).size, 0);
  assert.equal(run({ excludes: ["questions/onlyServer/**"] }).has(anchor), false);
});

test("schema diagnostics retain structured missing-property metadata", async () => {
  const file = path.join(brokenCourse, "questions/good/info.json");
  const { config } = loadConfig(brokenCourse);
  const schemas = new SchemaStore({ cacheDir: config.schemaCacheDir });
  const diagnostics = await runRules(
    file,
    JSON.stringify({ type: "v3", title: "Q", topic: "T" }),
    { courseRoot: brokenCourse, config, schemas },
  );

  assert.deepEqual(
    diagnostics.find(
      (diagnostic) =>
        diagnostic.metadata?.kind === "schema-required-property" &&
        diagnostic.metadata.property === "uuid",
    )?.metadata,
    { kind: "schema-required-property", path: [], property: "uuid" },
  );

  const invalid = await runRules(
    file,
    JSON.stringify({ uuid: "a", type: "v3", title: "Q", topic: "T" }),
    { courseRoot: brokenCourse, config, schemas },
  );
  const patternMetadata = invalid.find(
    (diagnostic) =>
      diagnostic.metadata?.kind === "schema-pattern" &&
      diagnostic.metadata.path[0] === "uuid",
  )?.metadata;
  assert.equal(patternMetadata?.kind, "schema-pattern");
  assert.deepEqual(patternMetadata.path, ["uuid"]);
});

// ── File references ──

test("findFileRefs resolves every file-valued field", () => {
  const text = JSON.stringify({
    controller: "el.py",
    dependencies: {
      clientFilesCourseScripts: ["lib/a.js"],
      elementStyles: ["el.css"],
      nodeModulesScripts: ["ignored.js"],
    },
    dynamicDependencies: { clientFilesCourseScripts: { lib: "lib/b.js" } },
  });
  const refs = findFileRefs(sourceOf(text), "elements/el/info.json", "2026-01-01", {
    courseRoot: "/course",
    fileDir: "/course/elements/el",
  });
  assert.deepEqual(
    refs.map((r) => [r.spec.rule, r.value, r.target]),
    [
      ["element-files-exist", "el.py", "/course/elements/el/el.py"],
      ["client-files-course-exist", "lib/a.js", "/course/clientFilesCourse/lib/a.js"],
      ["element-files-exist", "el.css", "/course/elements/el/el.css"],
      ["client-files-course-exist", "lib/b.js", "/course/clientFilesCourse/lib/b.js"],
    ]
  );
});

test("question references target the question directory and open its html", () => {
  const rel = "courseInstances/Fa26/assessments/hw1/infoAssessment.json";
  const file = path.join(brokenCourse, rel);
  const text = fs.readFileSync(file, "utf-8");
  const refs = findFileRefs(sourceOf(text), rel, "2026-01-01", {
    courseRoot: brokenCourse,
    fileDir: path.dirname(file),
  });

  const ref = fileRefAt(refs, text.indexOf("topic/nested") + 3);
  assert.equal(ref?.value, "topic/nested");
  assert.equal(ref?.target, path.join(brokenCourse, "questions/topic/nested"));
  assert.equal(openTarget(ref!), path.join(brokenCourse, "questions/topic/nested/question.html"));

  const infoOnly = fileRefAt(refs, text.indexOf("noHtml"));
  assert.equal(openTarget(infoOnly!), path.join(brokenCourse, "questions/noHtml/info.json"));

  assert.equal(fileRefAt(refs, text.indexOf("Homework")), undefined);
});

function htmlRefs(question: string) {
  const file = path.join(brokenCourse, "questions", question, "question.html");
  const text = fs.readFileSync(file, "utf-8");
  const refs = findFileRefs(sourceOf(text), `questions/${question}/question.html`, "2026-01-01", {
    courseRoot: brokenCourse,
    fileDir: path.dirname(file),
  });
  const rel = (p: string | null) => p && path.relative(brokenCourse, p);
  return refs.map((r) => [r.spec.id, text.slice(r.startOffset, r.endOffset), rel(r.target), r.problem]);
}

test("findElements is linear on unclosed and pathological tags", () => {
  const started = Date.now();
  findElements("<pl-figure ".repeat(100_000), "pl-figure");
  findElements('<pl-figure a="' + "x".repeat(1_000_000), "pl-figure");
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
  // A tag inside another tag's quoted value is not a tag
  assert.equal(findElements('<pl-figure alt="<pl-figure file-name=x>" file-name="y">', "pl-figure").length, 1);
  assert.equal(findElements("<pl-figure-like file-name=x>", "pl-figure").length, 0);
});

test("pl-figure references resolve by directory and skip what cannot be known", () => {
  assert.deepEqual(htmlRefs("figures"), [
    ["pl-figure", "img/here.png", "questions/figures/clientFilesQuestion/img/here.png", undefined],
    ["pl-figure", "missing.png", "questions/figures/clientFilesQuestion/missing.png", undefined],
    ["pl-figure", "exists.css", "clientFilesCourse/exists.css", undefined],
    ["pl-figure", "gone.png", "clientFilesCourse/gone.png", undefined],
    ["pl-figure", "serverFilesCourse", null, 'invalid pl-figure directory "serverFilesCourse": must be "clientFilesQuestion" or "clientFilesCourse"'],
    ["pl-figure", "../../escape.png", null, '"../../escape.png" must be a path inside clientFilesQuestion/'],
  ]);
});

test("every element with a source file resolves its directory like PrairieLearn", () => {
  const q = "questions/allElements";
  assert.deepEqual(htmlRefs("allElements"), [
    ["pl-file-download", "data.csv", `${q}/clientFilesQuestion/data.csv`, undefined],
    ["pl-file-download", "gone.csv", "clientFilesCourse/gone.csv", undefined],
    ["pl-code", "code.py", `${q}/code.py`, undefined],
    ["pl-code", "lib.py", "serverFilesCourse/lib.py", undefined],
    ["pl-code", "../..", null, 'pl-code directory "../.." must be inside the question directory'],
    ["pl-file-editor", "starter.py", `${q}/clientFilesQuestion/starter.py`, undefined],
    ["pl-graph", "graph.dot", `${q}/graph.dot`, undefined],
    ["pl-rich-text-editor", "code.py", `${q}/code.py`, undefined],
    ["pl-excalidraw", "drawing.excalidraw", "clientFilesCourse/drawing.excalidraw", undefined],
    ["pl-excalidraw", "somewhere", null, 'invalid pl-excalidraw directory "somewhere": must be one of ".", "clientFilesQuestion", "clientFilesCourse", "serverFilesCourse"'],
    ["pl-xss-safe", "code.py", `${q}/code.py`, undefined],
    ["pl-template", "tmpl.mustache", "serverFilesCourse/tmpl.mustache", undefined],
    ["pl-template", "other.mustache", `${q}/other.mustache`, undefined],
  ]);
});

test("references that escape their directory have no target", () => {
  const text = '{ "dependencies": { "clientFilesCourseStyles": ["../x.css", "/etc/passwd", "ok.css"] } }';
  const refs = findFileRefs(sourceOf(text), "questions/q/info.json", "2026-01-01", {
    courseRoot: "/course",
    fileDir: "/course/questions/q",
  });
  assert.deepEqual(
    refs.map((r) => r.target),
    [null, null, "/course/clientFilesCourse/ok.css"]
  );
});

test("only assessment question and alternative ids beginning with @ are shared", () => {
  const shared = "@lv-calc1/ch3-derivatives/3.16";
  const text = JSON.stringify({
    id: "@metadata/not-a-question",
    zones: [{ questions: [
      { id: shared, autoPoints: 1 },
      { alternatives: [{ id: "@another-course/q" }, { id: "local" }] },
    ] }],
  }).replace("@lv-calc1", "\\u0040lv-calc1");
  const refs = findFileRefs(
    sourceOf(text), "courseInstances/Fa26/assessments/hw1/infoAssessment.json", "2026-01-01",
    { courseRoot: "/course", fileDir: "/course/courseInstances/Fa26/assessments/hw1" },
  );
  assert.deepEqual(refs.map((ref) => [ref.value, ref.target, ref.sharedQuestion, ref.problem]), [
    [shared, null, true, undefined],
    ["@another-course/q", null, true, undefined],
    ["local", "/course/questions/local", undefined, undefined],
  ]);
  assert.equal(openTarget(refs[0]), null);

  const [template, asset] = findFileRefs(
    sourceOf('{"template":"@course/q","clientFiles":["@asset.txt"]}'),
    "questions/q/info.json", "2026-01-01",
    { courseRoot: "/course", fileDir: "/course/questions/q" },
  );
  assert.equal(template.sharedQuestion, undefined);
  assert.equal(template.target, "/course/questions/@course/q");
  assert.equal(asset.sharedQuestion, undefined);
  assert.equal(asset.target, "/course/questions/q/@asset.txt");
});

test("shared questions are excluded from filesystem uses and local QID edits", () => {
  const root = tmpDir();
  const file = path.join(root, "courseInstances/Fa26/assessments/hw1/infoAssessment.json");
  const shared = ["@course/q", "@course/../q"];
  const text = JSON.stringify({ zones: [{ questions: [
    { id: "q" },
    { id: shared[0] },
    { alternatives: [{ id: shared[1] }] },
  ] }] });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  try {
    const index = indexCourse(root, "2026-01-01");
    assert.deepEqual(index.usesIn(file).map((use) => use.ref.value), ["q"]);
    assert.deepEqual(index.usesOf(path.join(root, "questions/q")).map((use) => use.ref.value), ["q"]);
    assert.deepEqual(index.usesOf(path.join(root, "questions", shared[0])), []);

    const renames = planQidReferenceRenames(index, [{ oldQid: "q", newQid: "renamed" }]);
    const renamed = JSON.parse(prepareFileChanges(renames)[0].updated);
    assert.deepEqual(renamed.zones[0].questions, [
      { id: "renamed" }, { id: shared[0] }, { alternatives: [{ id: shared[1] }] },
    ]);

    const removals = planQidReferenceRemovals(index, ["q"], () => text);
    const removed = JSON.parse(prepareFileChanges(removals)[0].updated);
    assert.deepEqual(removed.zones[0].questions, [
      { id: shared[0] }, { alternatives: [{ id: shared[1] }] },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── Reference table invariants ──

test("every reference spec has a registered rule, schema entry, and fixture", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../schemas/pl-navigator.schema.json"), "utf-8")
  );
  const fixtureText = fs
    .globSync("**/{info.json,question.html,infoAssessment.json}", { cwd: brokenCourse })
    .map((f) => fs.readFileSync(path.join(brokenCourse, f), "utf-8"))
    .join("\n");
  for (const spec of refSpecs as readonly RefSpec[]) {
    assert.ok(isRuleId(spec.rule), `${spec.id}: unregistered rule ${spec.rule}`);
    assert.ok(schema.properties.rules.propertyNames.enum.includes(spec.rule), `${spec.id}: ${spec.rule} missing from schema`);
    if (spec.source === "html") {
      assert.equal(spec.rule, `${spec.html.tag}-file-exist`);
      assert.ok(fixtureText.includes(`<${spec.html.tag} `), `${spec.id}: no fixture`);
    } else {
      // The last literal key in the path, e.g. "clientFilesCourseScripts"
      const key = [...spec.json.json].reverse().find((k) => typeof k === "string" && k !== "*") ??
        String([...spec.json.json].reverse().find((k) => k instanceof RegExp)).replace(/^\/\^|\$\/$/g, "").replace(/\(.*$/, "");
      assert.ok(fixtureText.includes(`"${key}"`), `${spec.id}: no fixture for "${key}"`);
    }
  }
});

// ── Reverse index ──

test("the reference index answers uses of files and of directory targets", () => {
  const index = indexCourse(brokenCourse, "2026-01-01");
  const at = (rel: string) => path.join(brokenCourse, rel);
  const usesOf = (rel: string) =>
    index.usesOf(at(rel)).map((u) => `${path.relative(brokenCourse, u.file)}:${u.start.line}`);

  assert.deepEqual(usesOf("clientFilesCourse/exists.css"), [
    "elements/my-el/info.json:1",
    "questions/deps/info.json:7",
    "questions/figures/question.html:4",
  ]);
  // A question is used by everything referencing its directory
  assert.deepEqual(usesOf("questions/good/question.html"), [
    "courseInstances/Fa26/assessments/hw1/infoAssessment.json:10",
    "courseInstances/Fa26/assessments/hw1/infoAssessment.json:16",
    "questions/jsonRefs/info.json:6",
  ]);
  // A file reference does not make sibling files "used", and a question
  // only covers its own top-level files
  assert.deepEqual(usesOf("clientFilesCourse/other.css"), []);
  assert.deepEqual(usesOf("questions/figures/clientFilesQuestion/img/here.png"), [
    "questions/figures/question.html:2",
  ]);

  const deps = at("questions/deps/info.json");
  assert.deepEqual(index.filesAffectedBy(at("clientFilesCourse/missing.css")), [deps]);
  // A file inside a referenced question, and a directory holding targets
  assert.ok(index.filesAffectedBy(at("questions/good/info.json")).includes(
    at("courseInstances/Fa26/assessments/hw1/infoAssessment.json")
  ));
  assert.deepEqual(
    index.filesAffectedBy(at("questions/figures/clientFilesQuestion")),
    [at("questions/figures/question.html")]
  );
  assert.deepEqual(index.filesAffectedBy(at("questions/nothing/here.txt")), []);
  index.update(deps, "{}");
  assert.deepEqual(usesOf("clientFilesCourse/exists.css"), [
    "elements/my-el/info.json:1",
    "questions/figures/question.html:4",
  ]);
  index.remove(at("questions/figures/question.html"));
  assert.deepEqual(usesOf("clientFilesCourse/exists.css"), ["elements/my-el/info.json:1"]);
});

// ── QID renames ──

test("QID rename planning covers repeated, alternative, and template references", () => {
  const root = tmpDir();
  const write = (relative: string, contents: string) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  try {
    write("infoCourse.json", "{}");
    const assessment = write(
      "courseInstances/Fa26/assessments/hw/infoAssessment.json",
      JSON.stringify({
        title: "old is incidental text",
        zones: [{
          questions: [
            { id: "old" },
            { id: "old", alternatives: [{ id: "topic/one" }] },
          ],
        }],
      }, undefined, 2)
    );
    const template = write(
      "questions/template/info.json",
      JSON.stringify({ title: "old", template: "old" }, undefined, 2)
    );

    const index = indexCourse(root, "2026-01-01");
    const edits = planQidReferenceRenames(index, [
      { oldQid: "old", newQid: "new" },
      { oldQid: "topic/one", newQid: "unit/one" },
      { oldQid: "old", newQid: "new" },
    ]);
    assert.deepEqual(
      edits.map((edit) => [
        path.relative(root, edit.file),
        edit.expected,
        edit.replacement,
      ]),
      [
        [
          "courseInstances/Fa26/assessments/hw/infoAssessment.json",
          "old",
          "new",
        ],
        [
          "courseInstances/Fa26/assessments/hw/infoAssessment.json",
          "old",
          "new",
        ],
        [
          "courseInstances/Fa26/assessments/hw/infoAssessment.json",
          "topic/one",
          "unit/one",
        ],
        ["questions/template/info.json", "old", "new"],
      ]
    );

    const changes = prepareFileChanges(edits);
    const changedAssessment = changes.find((change) => change.file === assessment);
    const changedTemplate = changes.find((change) => change.file === template);
    assert.ok(changedAssessment);
    assert.ok(changedTemplate);
    const assessmentValue = JSON.parse(changedAssessment.updated);
    assert.equal(assessmentValue.title, "old is incidental text");
    assert.deepEqual(
      assessmentValue.zones[0].questions,
      [
        { id: "new" },
        { id: "new", alternatives: [{ id: "unit/one" }] },
      ]
    );
    assert.deepEqual(JSON.parse(changedTemplate.updated), {
      title: "old",
      template: "new",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("QID rename planning rejects conflicts and stale source ranges", () => {
  const root = tmpDir();
  const assessment = path.join(
    root,
    "courseInstances/Fa26/assessments/hw/infoAssessment.json"
  );
  fs.mkdirSync(path.dirname(assessment), { recursive: true });
  fs.writeFileSync(assessment, '{ "zones": [{ "questions": [{ "id": "old" }] }] }');
  try {
    const index = indexCourse(root, "2026-01-01");
    assert.throws(
      () =>
        planQidReferenceRenames(index, [
          { oldQid: "old", newQid: "one" },
          { oldQid: "old", newQid: "two" },
        ]),
      /Conflicting QID renames/
    );
    assert.throws(
      () => planQidReferenceRenames(index, [{ oldQid: "../old", newQid: "new" }]),
      /must not contain/
    );

    const edits = planQidReferenceRenames(index, [
      { oldQid: "old", newQid: "new" },
    ]);
    fs.writeFileSync(assessment, fs.readFileSync(assessment, "utf-8").replace("old", "other"));
    assert.throws(
      () => prepareFileChanges(edits),
      /changed before it could be updated/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── Schemas ──

type FakeResponse = { ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> };
function respond(status: number, body: unknown = ""): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    json: async () => body,
  };
}

test("a pinned sha is served from the cache without fetching", async () => {
  const store = new SchemaStore({
    cacheDir: schemaCache,
    fetch: async () => assert.fail("unexpected fetch"),
  });
  const schema = await store.get("infoQuestion", pinnedSha);
  assert.equal(schema?.label, "151aabd");
  assert.equal(schema?.validate({ uuid: "00000000-0000-0000-0000-000000000002", type: "v3", title: "Q", topic: "T" }), true);
  assert.equal(schema?.validate({ type: "v3" }), false);
});

test("clearing the schema cache preserves files Navigator does not own", () => {
  const cacheDir = tmpDir();
  const sha = "a".repeat(40);
  fs.mkdirSync(path.join(cacheDir, sha));
  fs.mkdirSync(path.join(cacheDir, "master-2026-11-06"));
  fs.mkdirSync(path.join(cacheDir, "other"));
  fs.writeFileSync(path.join(cacheDir, "refs.json"), "{}");
  fs.writeFileSync(path.join(cacheDir, "notes.txt"), "keep me");

  clearSchemaCache(cacheDir);

  assert.deepEqual(fs.readdirSync(cacheDir).sort(), ["notes.txt", "other"]);
});

test("clearing a schema cache that does not exist is a no-op", () => {
  const parent = tmpDir();
  assert.doesNotThrow(() => clearSchemaCache(path.join(parent, "missing")));
});

test("dates resolve via the GitHub API and old shas fall back to the old schema path", async () => {
  const cacheDir = tmpDir();
  const urls: string[] = [];
  const store = new SchemaStore({
    cacheDir,
    githubToken: "tok",
    fetch: async (url, init) => {
      urls.push(url);
      if (url.startsWith("https://api.github.com/")) {
        assert.equal(init?.headers?.authorization, "Bearer tok");
        return respond(200, [{ sha: "a".repeat(40) }]);
      }
      return url.includes("/apps/prairielearn/")
        ? respond(404)
        : respond(200, { type: "object", required: ["title"] });
    },
  });
  const schema = await store.get("infoQuestion", "2022-01-01");
  assert.equal(schema?.label, "2022-01-01 (aaaaaaa)");
  assert.equal(schema?.validate({}), false);
  assert.deepEqual(urls, [
    "https://api.github.com/repos/PrairieLearn/PrairieLearn/commits?sha=master&until=2022-01-01T23:59:59Z&per_page=1",
    `https://raw.githubusercontent.com/PrairieLearn/PrairieLearn/${"a".repeat(40)}/apps/prairielearn/src/schemas/schemas/infoQuestion.json`,
    `https://raw.githubusercontent.com/PrairieLearn/PrairieLearn/${"a".repeat(40)}/schemas/schemas/infoQuestion.json`,
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cacheDir, "refs.json"), "utf-8")), {
    "2022-01-01": "a".repeat(40),
  });
  assert.ok(fs.existsSync(path.join(cacheDir, "a".repeat(40), "infoQuestion.json")));

  // A second store reuses refs.json and the cached file
  const offline = new SchemaStore({ cacheDir, fetch: async () => assert.fail("unexpected fetch") });
  assert.equal((await offline.get("infoQuestion", "2022-01-01"))?.label, "2022-01-01 (aaaaaaa)");
});

test("latest fetches master and prunes older daily snapshots", async () => {
  const cacheDir = tmpDir();
  fs.mkdirSync(path.join(cacheDir, "master-2000-01-01"));
  const store = new SchemaStore({
    cacheDir,
    fetch: async (url) => {
      assert.match(url, /\/PrairieLearn\/master\/apps\//);
      return respond(200, { type: "object" });
    },
  });
  assert.match((await store.get("infoCourse", "latest"))?.label ?? "", /^latest \(\d{4}-\d{2}-\d{2}\)$/);
  assert.deepEqual(
    fs.readdirSync(cacheDir).map((d) => d.replace(/\d{4}-\d{2}-\d{2}$/, "DATE")),
    ["master-DATE"]
  );
});

test("unavailable schemas are recorded once, not thrown", async () => {
  const offline = new SchemaStore({
    cacheDir: tmpDir(),
    fetch: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(await offline.get("infoQuestion", "latest"), undefined);
  assert.equal(await offline.get("infoQuestion", "latest"), undefined);
  assert.equal(offline.problems.size, 1);
  assert.match([...offline.problems][0], /offline\?/);

  const limited = new SchemaStore({ cacheDir: tmpDir(), fetch: async () => respond(403) });
  assert.equal(await limited.get("infoQuestion", "2024-01-01"), undefined);
  assert.match([...limited.problems][0], /rate limited; set GITHUB_TOKEN/);
});

test("courseAssessments splits nested instances and assessments", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-navigator-assessments-"));
  try {
    fs.writeFileSync(path.join(root, "infoCourse.json"), "{}");
    const add = (dir: string) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, "infoAssessment.json"), "{}");
    };
    add("courseInstances/2026/Fa/assessments/unit/hw1");
    add("courseInstances/Sp27/assessments/hw1");
    add("courseInstances/2026/assessments/Fa/unit/hw1");

    const index = indexCourse(root, "2026-01-01");
    const found = courseAssessments(index)
      .map(({ instance, assessment }) => [instance, assessment])
      .sort();
    assert.deepEqual(found, [
      ["2026", "Fa/unit/hw1"],
      ["2026/Fa", "unit/hw1"],
      ["Sp27", "hw1"],
    ]);
    assert.deepEqual(
      courseAssessments(index).map(assessmentId).sort(),
      ["2026/Fa/unit/hw1", "2026/Fa/unit/hw1", "Sp27/hw1"]
    );

    const readText = () => undefined;
    assert.throws(
      () => planAssessmentRename(index, "2026/Fa/unit/hw1", "2026/Fa/unit/hw2", readText),
      /is ambiguous: courseInstances\/2026\/Fa\/assessments\/unit\/hw1\/infoAssessment\.json, /
    );
    const { oldDir, newDir, edits } = planAssessmentRename(index, "Sp27/hw1", "Sp27/hw2", readText);
    assert.equal(oldDir, path.join(root, "courseInstances/Sp27/assessments/hw1"));
    assert.equal(newDir, path.join(root, "courseInstances/Sp27/assessments/hw2"));
    assert.deepEqual(edits, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("planAssessmentRename only edits suppressions for files in the assessment", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-navigator-assessments-"));
  try {
    fs.writeFileSync(path.join(root, "infoCourse.json"), "{}");
    for (const name of ["hw1", "hw10"]) {
      const dir = path.join(root, "courseInstances/Fa26/assessments", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "infoAssessment.json"), "{}");
    }
    const config = path.join(root, ".pl-navigator.jsonc");
    const text = JSON.stringify({
      ignoredDiagnostics: [
        { file: "./courseInstances/Fa26/assessments/hw1/infoAssessment.json" },
        { file: "courseInstances/Fa26/assessments/hw10/infoAssessment.json" },
      ],
    });
    const { edits } = planAssessmentRename(
      indexCourse(root, "2026-01-01"),
      "Fa26/hw1",
      "Fa26/hw2",
      (file) => (file === config ? text : undefined)
    );
    assert.deepEqual(edits.map((e) => [e.expected, e.replacement]), [[
      '"./courseInstances/Fa26/assessments/hw1/infoAssessment.json"',
      '"courseInstances/Fa26/assessments/hw2/infoAssessment.json"',
    ]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("empty parents stop at content and never reach the root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pl-navigator-empty-dirs-"));
  try {
    const dir = path.join(root, "kept/a/b/q");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(root, "kept/info.json"), "{}");
    fs.writeFileSync(path.join(dir, "info.json"), "{}");

    assert.deepEqual(parentsEmptiedBy(dir, root), [
      path.join(root, "kept/a/b"),
      path.join(root, "kept/a"),
    ]);

    fs.rmSync(dir, { recursive: true });
    removeEmptyParents(dir, root);
    assert.deepEqual(fs.readdirSync(path.join(root, "kept")), ["info.json"]);

    // Everything below the root is emptied, but the root stays
    const lone = path.join(root, "lone/q");
    fs.mkdirSync(lone, { recursive: true });
    fs.rmSync(lone, { recursive: true });
    removeEmptyParents(lone, root);
    assert.ok(!fs.existsSync(path.join(root, "lone")));
    assert.ok(fs.existsSync(root));

    // A dir outside the root, or a parent that is already gone, is a no-op
    removeEmptyParents(path.join(root, "missing/deeper/q"), root);
    removeEmptyParents(path.join(os.tmpdir(), "elsewhere/q"), root);
    assert.deepEqual(parentsEmptiedBy(path.join(os.tmpdir(), "elsewhere/q"), root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isWithinDir matches whole path segments", () => {
  assert.ok(isWithinDir("/x/course", "/x/course"));
  assert.ok(isWithinDir("/x/course", "/x/course/questions/q"));
  assert.equal(isWithinDir("/x/course", "/x/course2/questions/q"), false);
});

/** `text` as appendJsonEdits leaves it, after appending `value` to `tags`. */
function appended(text: string, value: object = { name: "new", color: "red1" }): string {
  const root = tmpDir();
  const file = path.join(root, "infoCourse.json");
  fs.writeFileSync(file, text);
  return prepareFileChanges(appendJsonEdits(file, text, "tags", value))[0].updated;
}

test("appendJsonEdits copies the style of the last entry", () => {
  assert.equal(
    appended('{\n  "tags": [\n    { "name": "a", "color": "blue1" }\n  ]\n}\n'),
    '{\n  "tags": [\n    { "name": "a", "color": "blue1" },\n    { "name": "new", "color": "red1" }\n  ]\n}\n'
  );
  assert.equal(
    appended('{\n  "tags": [\n    {\n      "name": "a"\n    }\n  ]\n}\n'),
    '{\n  "tags": [\n    {\n      "name": "a"\n    },\n    {\n      "name": "new",\n      "color": "red1"\n    }\n  ]\n}\n'
  );
  assert.equal(
    appended('{ "tags": [{ "name": "a" }] }\n'),
    '{ "tags": [{ "name": "a" }, { "name": "new", "color": "red1" }] }\n'
  );
});

test("appendJsonEdits keeps comments with their entry and tolerates trailing commas", () => {
  assert.equal(
    appended('{\n  "tags": [\n    { "name": "a" } // keep\n  ]\n}\n'),
    '{\n  "tags": [\n    { "name": "a" }, // keep\n    { "name": "new", "color": "red1" }\n  ]\n}\n'
  );
  assert.equal(
    appended('{\n  "tags": [\n    { "name": "a" }, // keep\n  ]\n}\n'),
    '{\n  "tags": [\n    { "name": "a" }, // keep\n    { "name": "new", "color": "red1" }\n  ]\n}\n'
  );
});

test("appendJsonEdits keeps CRLF line endings", () => {
  assert.equal(
    appended('{\r\n  "tags": [\r\n    { "name": "a" }\r\n  ]\r\n}\r\n'),
    '{\r\n  "tags": [\r\n    { "name": "a" },\r\n    { "name": "new", "color": "red1" }\r\n  ]\r\n}\r\n'
  );
});

test("appendJsonEdits creates a missing or empty array", () => {
  for (const text of ['{\n  "title": "T"\n}\n', '{\n  "title": "T",\n  "tags": []\n}\n']) {
    assert.deepEqual(JSON.parse(appended(text)), {
      title: "T",
      tags: [{ name: "new", color: "red1" }],
    });
  }
});

test("appendJsonEdits refuses files it can't safely change", () => {
  for (const text of ["{ bad", "[]", ""]) {
    assert.throws(() => appended(text), /^Error: Fix infoCourse\.json before adding to its "tags"/);
  }
  assert.throws(() => appended('{ "tags": "oops" }'), /^Error: "tags" in infoCourse\.json must be an array/);
});

test("jsonValueRange finds a value, inside the quotes of a string", () => {
  const text = '{ "tags": [{ "color": "red1" }, { "color": "blue1" }], "n": 3 }';
  const range = jsonValueRange(text, ["tags", -1, "color"]);
  assert.ok(range);
  assert.equal(text.slice(range.start, range.end), "blue1");
  const number = jsonValueRange(text, ["n"]);
  assert.ok(number);
  assert.equal(text.slice(number.start, number.end), "3");
  assert.equal(jsonValueRange(text, ["nope"]), undefined);
});

test("removeJsonValues preserves kept comments and produces valid empty containers", () => {
  const root = tmpDir();
  const file = path.join(root, "info.json");
  const text = '{\r\n' +
    '  "tags": [\r\n' +
    '    "keep", // keep this comment\r\n' +
    '    "remove" // remove this comment\r\n' +
    '  ],\r\n' +
    '  "template": "old" // remove this property\r\n' +
    '}\r\n';
  fs.writeFileSync(file, text);
  const tree = treeOf(parseJsonDoc(text));
  assert.ok(tree);
  const tag = findNodeAtLocation(tree, ["tags", 1]);
  const template = findNodeAtLocation(tree, ["template"]);
  assert.ok(tag && template);
  const [change] = prepareFileChanges(removeJsonValues(file, text, [tag, template]));
  assert.deepEqual(parseJsonc(change.updated), { tags: ["keep"] });
  assert.match(change.updated, /"keep" \/\/ keep this comment\r\n/);
  assert.doesNotMatch(change.updated, /remove this/);
  assert.ok(change.updated.includes("\r\n"));
});

test("removeJsonValues does not leave a blank line after removing the last entry", () => {
  const root = tmpDir();
  const cases: [string, (string | number)[], string][] = [
    [
      '{\n  "tags": [\n    "keep",\n    "remove"\n  ]\n}\n',
      ["tags", 1],
      '{\n  "tags": [\n    "keep"\n  ]\n}\n',
    ],
    [
      '{\n  "keep": true,\n  "remove": false\n}\n',
      ["remove"],
      '{\n  "keep": true\n}\n',
    ],
  ];
  for (const [i, [text, jsonPath, expected]] of cases.entries()) {
    const file = path.join(root, `${i}.json`);
    fs.writeFileSync(file, text);
    const tree = treeOf(parseJsonDoc(text));
    assert.ok(tree);
    const value = findNodeAtLocation(tree, jsonPath);
    assert.ok(value);
    const [change] = prepareFileChanges(removeJsonValues(file, text, [value]));
    assert.equal(change.updated, expected);
  }
});

test("removeJsonValues keeps leading comments with the entries they describe", () => {
  const root = tmpDir();
  const cases: [number, string][] = [
    [
      0,
      '{\n  "ignoredDiagnostics": [\n    // keep rationale\n    { "id": "keep" }\n  ]\n}\n',
    ],
    [
      1,
      '{\n  "ignoredDiagnostics": [\n    // remove rationale\n    { "id": "remove" }\n  ]\n}\n',
    ],
  ];
  const text = '{\n  "ignoredDiagnostics": [\n' +
    '    // remove rationale\n' +
    '    { "id": "remove" },\n' +
    '    // keep rationale\n' +
    '    { "id": "keep" }\n' +
    '  ]\n}\n';
  for (const [index, expected] of cases) {
    const file = path.join(root, `${index}.jsonc`);
    fs.writeFileSync(file, text);
    const tree = treeOf(parseJsonDoc(text));
    assert.ok(tree);
    const value = findNodeAtLocation(tree, ["ignoredDiagnostics", index]);
    assert.ok(value);
    const [change] = prepareFileChanges(removeJsonValues(file, text, [value]));
    assert.equal(change.updated, expected);
  }
});

/** A course with an instance, a set, a topic and one homework, for add tests. */
function addCourse(infoCourse: object = {}): { root: string; ctx: () => AddContext } {
  const root = tmpDir();
  const write = (rel: string, value: object) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, undefined, 2));
  };
  write("infoCourse.json", {
    name: "C",
    title: "Course",
    topics: [{ name: "Algebra", color: "red1" }, { name: "Calculus", color: "blue1" }],
    assessmentSets: [{ abbreviation: "L", name: "Lab", heading: "Labs", color: "blue1" }],
    ...infoCourse,
  });
  write("courseInstances/Fa26/infoCourseInstance.json", { uuid: "x", longName: "Fall" });
  write("courseInstances/Fa26/assessments/lab2/infoAssessment.json", { set: "Lab", number: "2R" });
  write("questions/unit1/q1/info.json", { title: "Q" });
  const ctx = () => ({
    index: indexCourse(root, "2026-01-01"),
    courseInstances: courseInstances(root),
    readText: (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined),
  });
  return { root, ctx };
}

test("add fills placeholders for everything but the id", () => {
  const { ctx } = addCourse();
  assert.deepEqual(resolveAddValues(addNouns.qid, ctx(), { qid: "unit1/q2" }), {
    qid: "unit1/q2",
    title: "New Question",
    topic: "Algebra",
  });
  assert.deepEqual(resolveAddValues(addNouns.assessment, ctx(), { assessment: "Fa26/lab3" }), {
    assessment: "Fa26/lab3",
    title: "New Assessment",
    set: "Lab",
    number: "3",
    type: "Homework",
  });
  assert.deepEqual(resolveAddValues(addNouns.tag, ctx(), { name: "mine" }), {
    name: "mine",
    color: "gray1",
    description: "mine",
  });
  assert.deepEqual(resolveAddValues(addNouns["assessment-set"], ctx(), { name: "Project" }), {
    name: "Project",
    abbreviation: "Project",
    heading: "Project",
    color: "gray1",
  });
});

test("add seeds names PrairieLearn knows from its defaults", () => {
  const { ctx } = addCourse();
  assert.deepEqual(resolveAddValues(addNouns["assessment-set"], ctx(), { name: "Homework" }), {
    name: "Homework",
    abbreviation: "HW",
    heading: "Homeworks",
    color: "green1",
  });
  assert.equal(resolveAddValues(addNouns.tag, ctx(), { name: "concept" }).color, "pink1");
});

test("add falls back when the course defines no topics or sets", () => {
  const { ctx } = addCourse({ topics: [], assessmentSets: [] });
  const question = addNouns.qid.plan(ctx(), resolveAddValues(addNouns.qid, ctx(), { qid: "q" }), "u");
  assert.deepEqual(question.warnings, [
    'Topic "Unknown" is not defined in infoCourse.json; PrairieLearn will create it',
  ]);
  assert.equal(resolveAddValues(addNouns.assessment, ctx(), { assessment: "Fa26/a" }).set, "Homework");
});

test("add rejects bad ids and values", () => {
  const { ctx } = addCourse();
  const cases: [keyof typeof addNouns, Record<string, string>, RegExp][] = [
    ["qid", { qid: "unit1/q1" }, /^QID "unit1\/q1" already exists$/],
    ["qid", { qid: "unit1" }, /^QID "unit1" already exists$/],
    ["qid", { qid: "unit1/q1/sub" }, /^QID "unit1\/q1\/sub" must not be inside "unit1\/q1"$/],
    ["qid", { qid: "a/../b" }, /must not contain empty, "\.", or "\.\." path segments/],
    ["qid", { qid: "/abs" }, /must be a relative path/],
    ["qid", { qid: "a/.hidden" }, /must not have path segments starting with "\."/],
    ["qid", { qid: "q", title: " " }, /^Title must not be empty$/],
    ["tag", { name: "  " }, /^Tag names must not be empty$/],
    ["tag", { name: "t", color: "plaid" }, /^Color must be one of: red1, /],
    ["assessment-set", { name: "Lab" }, /^Assessment set "Lab" is already defined in infoCourse\.json$/],
    ["assessment", { assessment: "Fa26" }, /"Fa26" is a course instance/],
    ["assessment", { assessment: "Sp27/hw" }, /must start with a course instance: Fa26$/],
    ["assessment", { assessment: "Fa26/lab2" }, /^Assessment "Fa26\/lab2" already exists$/],
    ["assessment", { assessment: "Fa26/lab2/x" }, /must not be inside "Fa26\/lab2"$/],
    ["assessment", { assessment: "Fa26/a", set: "Nope" }, /add it first with "assessment-set add"$/],
    ["assessment", { assessment: "Fa26/a", type: "Quiz" }, /^Type must be one of: Homework, Exam$/],
  ];
  for (const [noun, given, message] of cases) {
    assert.throws(() => resolveAddValues(addNouns[noun], ctx(), given), (error: Error) => {
      assert.match(error.message, message);
      return true;
    });
  }
});

test("add warns about an undefined topic but accepts a PrairieLearn default set", () => {
  const { ctx } = addCourse();
  const values = resolveAddValues(addNouns.qid, ctx(), { qid: "q", topic: "Geometry" });
  assert.deepEqual(addNouns.qid.plan(ctx(), values, "u").warnings, [
    'Topic "Geometry" is not defined in infoCourse.json; PrairieLearn will create it',
  ]);
  assert.equal(resolveAddValues(addNouns.assessment, ctx(), { assessment: "Fa26/a", set: "Exam" }).set, "Exam");
});

test("courseInstances keeps outermost instances, and targets resolve against them", () => {
  const root = tmpDir();
  for (const dir of ["Fa26", "Fa26/nested", "2027/Sp", ".hidden"]) {
    fs.mkdirSync(path.join(root, "courseInstances", dir), { recursive: true });
    fs.writeFileSync(path.join(root, "courseInstances", dir, "infoCourseInstance.json"), "{}");
  }
  fs.writeFileSync(path.join(root, "courseInstances", "infoCourseInstance.json"), "{}");
  assert.deepEqual(courseInstances(root), ["2027/Sp", "Fa26"]);

  const target = assessmentTarget(root, "2027/Sp/unit1/hw");
  assert.ok(typeof target !== "string");
  assert.equal(target.instance, "2027/Sp");
  assert.equal(target.dir, path.join(root, "courseInstances/2027/Sp/assessments/unit1/hw"));
});

test("nextAssessmentNumber follows the set within its instance", () => {
  const { ctx } = addCourse();
  const { index, readText } = ctx();
  assert.equal(nextAssessmentNumber(index, readText, "Fa26", "Lab"), "3");
  assert.equal(nextAssessmentNumber(index, readText, "Fa26", "Exam"), "1");
  assert.equal(nextAssessmentNumber(index, readText, "Sp27", "Lab"), "1");
});

test("id prefixes come from the folder an add starts in", () => {
  const { root, ctx } = addCourse();
  const prefix = addNouns.qid.idPrefix!;
  assert.equal(prefix(ctx(), root), "");
  assert.equal(prefix(ctx(), path.join(root, "questions")), "");
  assert.equal(prefix(ctx(), path.join(root, "questions/unit1")), "unit1/");
  assert.equal(prefix(ctx(), path.join(root, "questions/unit1/q1")), "unit1/");
  assert.equal(prefix(ctx(), path.join(root, "questions/unit1/q1/tests")), "unit1/");

  assert.equal(assessmentPrefixFor(root, root), "Fa26/");
  assert.equal(assessmentPrefixFor(root, path.join(root, "courseInstances/Fa26/assessments")), "Fa26/");
  assert.equal(assessmentPrefixFor(root, path.join(root, "courseInstances/Fa26/assessments/lab2")), "Fa26/");
  fs.mkdirSync(path.join(root, "courseInstances/Sp27"));
  fs.writeFileSync(path.join(root, "courseInstances/Sp27/infoCourseInstance.json"), "{}");
  assert.equal(assessmentPrefixFor(root, root), "");
  assert.equal(assessmentPrefixFor(root, path.join(root, "courseInstances/Sp27")), "Sp27/");
});

/** Answers steps from a script, recording what each step offered. */
function scripted(answers: (string | typeof stepBack | undefined)[]) {
  const offered: (string | undefined)[] = [];
  const prompt: AddPrompt = async (step) => {
    offered.push(step.value);
    return answers.shift();
  };
  return { prompt, offered };
}

test("collectAddValues walks the fields in order", async () => {
  const { ctx } = addCourse();
  const { prompt, offered } = scripted(["Fa26/lab3", "Lab Three", "Lab", "3", "Exam"]);
  assert.deepEqual(await collectAddValues(addNouns.assessment, ctx(), prompt, { assessment: "Fa26/" }), {
    assessment: "Fa26/lab3",
    title: "Lab Three",
    set: "Lab",
    number: "3",
    type: "Exam",
  });
  assert.deepEqual(offered, ["Fa26/", "New Assessment", "Lab", "3", "Homework"]);
});

test("assessment add validation reuses the context's course instances", async () => {
  const { root, ctx } = addCourse();
  const cached = ctx();
  fs.rmSync(path.join(root, "courseInstances"), { recursive: true });
  const problems: (string | undefined)[] = [];
  const prompt: AddPrompt = async (step) => {
    if (step.field.key === "assessment") {
      problems.push(step.problem("Fa26/new"), step.problem("Fa26/new"), step.problem("Fa26/new"));
      return "Fa26/new";
    }
    return step.value;
  };

  const values = await collectAddValues(addNouns.assessment, cached, prompt);
  assert.equal(values?.assessment, "Fa26/new");
  assert.deepEqual(problems, [undefined, undefined, undefined]);
});

test("collectAddValues going back recomputes defaults but keeps changed answers", async () => {
  const { ctx } = addCourse();
  const { prompt, offered } = scripted([
    "Fa26/lab3",
    "Mine",
    "Lab",
    "3",
    stepBack, // from type to number
    stepBack, // from number to set
    "Exam",
    "1",
    "Homework",
  ]);
  const values = await collectAddValues(addNouns.assessment, ctx(), prompt);
  assert.equal(values?.number, "1");
  assert.equal(values?.set, "Exam");
  assert.equal(values?.title, "Mine");
  // Number's default followed the set, because the user had left it alone
  assert.deepEqual(offered, [undefined, "New Assessment", "Lab", "3", "Homework", "3", "Lab", "1", "Homework"]);
});

test("collectAddValues keeps a changed answer when returning to a step", async () => {
  const { ctx } = addCourse();
  const { prompt, offered } = scripted(["q", "Mine", stepBack, stepBack, "q2", "Mine", "Algebra"]);
  await collectAddValues(addNouns.qid, ctx(), prompt);
  assert.deepEqual(offered, [undefined, "New Question", "Algebra", "Mine", "q", "Mine", "Algebra"]);
});

test("collectAddValues stops on cancel, and back from the first step stays there", async () => {
  const { ctx } = addCourse();
  assert.equal(await collectAddValues(addNouns.tag, ctx(), scripted([undefined]).prompt), undefined);
  const { prompt, offered } = scripted([stepBack, undefined]);
  assert.equal(await collectAddValues(addNouns.tag, ctx(), prompt, { name: "x" }), undefined);
  assert.deepEqual(offered, ["x", "x"]);
});

test("add steps validate with what came before them", async () => {
  const { ctx } = addCourse();
  const problems: (string | undefined)[] = [];
  const prompt: AddPrompt = async (step) => {
    problems.push(step.problem("plaid"));
    return step.field.key === "name" ? "t" : step.value;
  };
  await collectAddValues(addNouns.tag, ctx(), prompt);
  assert.equal(problems[0], undefined);
  assert.match(problems[1] ?? "", /^Color must be one of/);
});

test("planned additions pass PrairieLearn's schemas", () => {
  const { root, ctx } = addCourse();
  const schemas = path.join(fixtures, "schema-cache/151aabd1167dbdc170c50f71295a74de9f31db05");
  const validate = (name: string, text: string) => {
    const check = new Ajv({ strict: false, allErrors: true }).compile(
      JSON.parse(fs.readFileSync(path.join(schemas, `${name}.json`), "utf-8"))
    );
    assert.ok(check(JSON.parse(text)), JSON.stringify(check.errors));
  };
  const uuid = "9f1f3f4e-2b1c-4a57-9d0e-8c3e7a1b2c3d";

  const question = addNouns.qid.plan(ctx(), resolveAddValues(addNouns.qid, ctx(), { qid: "q" }), uuid);
  assert.ok(question.kind === "files");
  assert.deepEqual(
    question.created.map(({ file }) => path.relative(root, file)),
    [path.join("questions/q/info.json"), path.join("questions/q/question.html")]
  );
  validate("infoQuestion", question.created[0].contents);

  const assessment = addNouns.assessment.plan(
    ctx(),
    resolveAddValues(addNouns.assessment, ctx(), { assessment: "Fa26/a" }),
    uuid
  );
  assert.ok(assessment.kind === "files");
  validate("infoAssessment", assessment.created[0].contents);

  for (const [noun, name] of [["tag", "t"], ["assessment-set", "S"]] as const) {
    const plan = addNouns[noun].plan(ctx(), resolveAddValues(addNouns[noun], ctx(), { name }), uuid);
    assert.ok(plan.kind === "edits");
    validate("infoCourse", prepareFileChanges(plan.edits)[0].updated);
  }
});
