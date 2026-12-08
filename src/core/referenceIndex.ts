import * as fs from "node:fs";
import * as path from "node:path";
import { courseFiles, courseRelativePath, matchesGlob, questionHtml } from "./courseFiles";
import { positionLookup } from "./diagnostic";
import { ElementDefinition, ElementUse, elementDefinition, isElementSpec } from "./elements.js";
import { parseJsonDoc } from "./json";
import { IsoDate } from "./plVersion.js";
import { FileRef, findFileRefs, holdsReferences, htmlOf, sourceOf } from "./references/extract.js";
import { refSpecs } from "./references/specs";
import { courseAssessmentSets } from "./assessmentSets";
import { courseTags } from "./tags";
import { scanHtmlAsync } from "./html.js";

/** One place a course file references a target. */
export interface Use {
  /** The file holding the reference. */
  file: string;
  ref: FileRef;
  /** 1-based, like offsetToPosition. */
  start: { line: number; column: number };
  end: { line: number; column: number };
}

/** Names defined course-wide in infoCourse.json that a file uses. */
export interface UsedNames {
  /** A question's `tags`. */
  tags: string[];
  /** An assessment's `set`. */
  assessmentSets: string[];
}

/**
 * Reverse index of every file reference in one course: which files
 * reference a given target. Also records the tags and assessment sets each
 * file uses, and those infoCourse.json defines. Updated one file at a time.
 */
export class ReferenceIndex {
  private usesByFile = new Map<string, Use[]>();
  private namesByFile = new Map<string, UsedNames>();
  private definedNames: Record<keyof UsedNames, Set<string>> = noNames();
  private filesByTarget = new Map<string, Set<string>>();
  /** How many targets lie under each directory, to answer directory events quickly. */
  private targetsUnder = new Map<string, number>();
  private sourcesUnder = new Map<string, number>();
  private sourcesInDirectory = new Map<string, number>();
  private definitions = new Map<string, ElementDefinition>();
  private elementUsesByFile = new Map<string, { names: string[]; positions: Uint32Array }>();
  private elementUsesByName = new Map<string, { name: string; files: Set<string>; count: number }>();
  readonly skippedFiles = new Set<string>();
  get complete(): boolean { return this.skippedFiles.size === 0; }

  constructor(
    readonly courseRoot: string,
    private plDate: IsoDate,
    private readonly elements = true,
  ) {}

  /** Whether `file` can hold references at all. */
  holdsReferences(file: string): boolean {
    const rel = courseRelativePath(this.courseRoot, file);
    return this.elements ? holdsReferences(rel) : refSpecs.some((spec) => !isElementSpec(spec) && matchesGlob(rel, spec.files));
  }

  /** Whether the index reads `file`: it holds references or is infoCourse.json. */
  indexes(file: string): boolean {
    return this.holdsReferences(file) || this.isCourseInfo(file);
  }

  private isCourseInfo(file: string): boolean {
    return courseRelativePath(this.courseRoot, file) === courseFiles.course;
  }

  /** Re-reads the references in `file` from `text`. */
  update(file: string, text: string) {
    this.updateSource(file, sourceOf(text));
  }

  /** Large HTML tokenization yields; the final graph replacement is atomic. */
  async updateAsync(file: string, text: string, isCurrent = () => true): Promise<void> {
    const tags = this.elements && matchesGlob(courseRelativePath(this.courseRoot, file), questionHtml)
      ? await scanHtmlAsync(text, false, isCurrent) : undefined;
    if (isCurrent()) { this.updateSource(file, sourceOf(text, tags)); }
  }

  private updateSource(file: string, source: ReturnType<typeof sourceOf>) {
    const text = source.text;
    this.remove(file);
    this.skippedFiles.delete(file);
    if (this.isCourseInfo(file)) {
      const doc = parseJsonDoc(text);
      this.definedNames = {
        tags: new Set(courseTags(doc).map((tag) => tag.name)),
        assessmentSets: new Set(courseAssessmentSets(doc).map((set) => set.name)),
      };
      return;
    }
    const relPath = courseRelativePath(this.courseRoot, file);
    const positionAt = positionLookup(text);
    if (this.elements) {
      const definition = elementDefinition(this.courseRoot, file, text, relPath);
      if (definition) { this.definitions.set(file, definition); }
      if (matchesGlob(relPath, questionHtml)) {
        const tags = htmlOf(source);
        const names: string[] = [];
        const positions = new Uint32Array(tags.length * 3);
        for (let i = 0; i < tags.length; i++) {
          const tag = tags[i];
          let entry = this.elementUsesByName.get(tag.name);
          if (!entry) { this.elementUsesByName.set(tag.name, entry = { name: tag.name, files: new Set(), count: 0 }); }
          entry.files.add(file); entry.count++;
          names.push(entry.name); // Intern names across all documents.
          const position = positionAt(tag.nameStart);
          positions[i * 3] = tag.nameStart;
          positions[i * 3 + 1] = position.line;
          positions[i * 3 + 2] = position.column;
        }
        this.elementUsesByFile.set(file, { names, positions });
      }
    }
    const refs = findFileRefs(
      source,
      relPath,
      this.plDate,
      { courseRoot: this.courseRoot, fileDir: path.dirname(file) },
      (spec) => this.elements || !isElementSpec(spec),
    );
    const names = usedNames(relPath, () => source.doc.value);
    if (names) {
      this.namesByFile.set(file, names);
    }
    const uses = refs
      .filter((ref) => ref.target !== null)
      .map((ref) => ({
        file,
        ref,
        start: positionAt(ref.startOffset),
        end: positionAt(ref.endOffset),
      }));
    this.usesByFile.set(file, uses);
    this.countSource(file, 1);
    for (const use of uses) {
      const target = use.ref.target!;
      let files = this.filesByTarget.get(target);
      if (!files) {
        this.filesByTarget.set(target, (files = new Set()));
        this.countUnder(target, 1);
      }
      files.add(file);
    }
  }

  remove(file: string) {
    this.definitions.delete(file);
    this.skippedFiles.delete(file);
    for (const name of this.elementUsesByFile.get(file)?.names ?? []) {
      const entry = this.elementUsesByName.get(name)!;
      entry.count--; entry.files.delete(file);
      if (!entry.count) { this.elementUsesByName.delete(name); }
    }
    this.elementUsesByFile.delete(file);
    if (this.isCourseInfo(file)) {
      this.definedNames = noNames();
      return;
    }
    for (const use of this.usesByFile.get(file) ?? []) {
      const files = this.filesByTarget.get(use.ref.target!);
      files?.delete(file);
      if (files?.size === 0) {
        this.filesByTarget.delete(use.ref.target!);
        this.countUnder(use.ref.target!, -1);
      }
    }
    if (this.usesByFile.delete(file)) { this.countSource(file, -1); }
    this.namesByFile.delete(file);
  }

  /** Every file holding references. */
  files(): string[] {
    return [...this.usesByFile.keys()];
  }

  /** Avoid a course scan for ordinary asset events; directory deletion is rare. */
  filesUnder(directory: string): string[] {
    return this.sourcesUnder.has(directory) ? this.files().filter((file) => file.startsWith(directory + path.sep)) : [];
  }

  private countSource(file: string, delta: number) {
    const parent = path.dirname(file);
    const previous = this.sourcesInDirectory.get(parent) ?? 0;
    const direct = previous + delta;
    if (direct) { this.sourcesInDirectory.set(parent, direct); } else { this.sourcesInDirectory.delete(parent); }
    if (previous > 0 && direct > 0) { return; }
    // Ancestors count source directories, rather than every file in them.
    const change = direct > 0 ? 1 : -1;
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const count = (this.sourcesUnder.get(dir) ?? 0) + change;
      if (count) { this.sourcesUnder.set(dir, count); } else { this.sourcesUnder.delete(dir); }
      if (dir === this.courseRoot || path.dirname(dir) === dir) { break; }
    }
  }

  elementDefinitions(): ElementDefinition[] { return [...this.definitions.values()]; }

  elementDefinition(name: string): ElementDefinition | undefined {
    return this.definitions.get(path.join(this.courseRoot, "elements", name, "info.json"));
  }

  elementForFile(file: string): ElementDefinition | undefined {
    return this.definitions.get(file) ?? [...this.definitions.values()].find((d) => d.controller === file);
  }

  elementUsesIn(file: string): ElementUse[] { return this.elementOccurrences(file); }

  elementUsageCount(name: string): { uses: number; questions: number } {
    const entry = this.elementUsesByName.get(name);
    return { uses: entry?.count ?? 0, questions: entry?.files.size ?? 0 };
  }

  private elementOccurrences(file: string, name?: string): ElementUse[] {
    const snapshot = this.elementUsesByFile.get(file);
    if (!snapshot) { return []; }
    const out: ElementUse[] = [];
    for (let i = 0; i < snapshot.names.length; i++) {
      const key = snapshot.names[i];
      if (name !== undefined && key !== name) { continue; }
      const [offset, line, column] = snapshot.positions.subarray(i * 3, i * 3 + 3);
      out.push({ file, name: key, startOffset: offset, endOffset: offset + key.length,
        start: { line, column }, end: { line, column: column + key.length } });
    }
    return out;
  }

  elementUsesOf(name: string): ElementUse[] {
    return [...(this.elementUsesByName.get(name)?.files ?? [])].flatMap((file) => this.elementOccurrences(file, name))
      .sort((a, b) => a.file.localeCompare(b.file) || a.startOffset - b.startOffset);
  }

  /** Tags and assessment sets `file` uses, if it is a question or assessment. */
  namesIn(file: string): UsedNames | undefined {
    return this.namesByFile.get(file);
  }

  /** Every name of this kind used anywhere in the course. */
  namesUsed(kind: keyof UsedNames): Set<string> {
    const out = new Set<string>();
    for (const names of this.namesByFile.values()) {
      names[kind].forEach((n) => out.add(n));
    }
    return out;
  }

  /** Names of this kind that infoCourse.json defines. */
  namesDefined(kind: keyof UsedNames): ReadonlySet<string> {
    return this.definedNames[kind];
  }

  /** Files that use at least one name of this kind. */
  filesUsing(kind: keyof UsedNames): string[] {
    return [...this.namesByFile].filter(([, names]) => names[kind].length > 0).map(([file]) => file);
  }

  /** Filesystem references made by `file`; excludes shared assessment questions. */
  usesIn(file: string): Use[] {
    return this.usesByFile.get(file) ?? [];
  }

  /**
   * References to `target`. A reference to a directory (a question, or a
   * serverFilesCourse folder) also counts as a use of every file inside it.
   */
  usesOf(target: string): Use[] {
    const out: Use[] = [];
    for (let dir = target; ; dir = path.dirname(dir)) {
      for (const file of this.filesByTarget.get(dir) ?? []) {
        for (const use of this.usesIn(file)) {
          if (use.ref.target === dir && covers(use, dir, target)) {
            out.push(use);
          }
        }
      }
      if (dir === this.courseRoot || path.dirname(dir) === dir) {
        break;
      }
    }
    return out.sort((a, b) => a.file.localeCompare(b.file) || a.ref.startOffset - b.ref.startOffset);
  }

  private countUnder(target: string, delta: number) {
    for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
      const n = (this.targetsUnder.get(dir) ?? 0) + delta;
      if (n === 0) {
        this.targetsUnder.delete(dir);
      } else {
        this.targetsUnder.set(dir, n);
      }
      if (dir === this.courseRoot || path.dirname(dir) === dir) {
        break;
      }
    }
  }

  /**
   * Files whose references can be affected by `changed` (a created, edited,
   * or deleted path): references to it, to a directory containing it, or,
   * when it is a directory, to anything inside it.
   */
  filesAffectedBy(changed: string): string[] {
    const out = new Set<string>();
    const add = (target: string) => this.filesByTarget.get(target)?.forEach((f) => out.add(f));
    for (let dir = changed; ; dir = path.dirname(dir)) {
      add(dir);
      if (dir === this.courseRoot || path.dirname(dir) === dir) {
        break;
      }
    }
    if (this.targetsUnder.has(changed)) {
      for (const target of this.filesByTarget.keys()) {
        if (target.startsWith(changed + path.sep)) {
          add(target);
        }
      }
    }
    return [...out];
  }
}

function noNames(): Record<keyof UsedNames, Set<string>> {
  return { tags: new Set(), assessmentSets: new Set() };
}

/**
 * The names a question or assessment uses; undefined for other files.
 * Question and assessment files both hold references, so they are indexed.
 */
function usedNames(relPath: string, value: () => unknown): UsedNames | undefined {
  const isQuestion = matchesGlob(relPath, courseFiles.question);
  if (!isQuestion && !matchesGlob(relPath, courseFiles.assessment)) {
    return undefined;
  }
  const json = value() as { tags?: unknown; set?: unknown } | undefined;
  const tags = isQuestion && Array.isArray(json?.tags) ? json.tags : [];
  const set = !isQuestion && typeof json?.set === "string" ? [json.set] : [];
  return {
    tags: tags.filter((t): t is string => typeof t === "string"),
    assessmentSets: set,
  };
}

/** Files the index reads: every file that can hold references, and infoCourse.json. */
function indexedFiles(courseRoot: string): string[] {
  const globs = [...new Set([...refSpecs.map((s) => s.files), courseFiles.course])];
  return fs.globSync(globs, { cwd: courseRoot }).map((rel) => path.join(courseRoot, rel));
}

/**
 * Whether a use of `dir` counts as a use of `target` inside it: a file
 * reference only for itself, a question for its own top-level files
 * (info.json, question.html, server.py, ...), a directory for everything.
 */
function covers(use: Use, dir: string, target: string): boolean {
  switch (use.ref.spec.target) {
    case "file":
      return dir === target;
    case "question":
      return dir === target || path.dirname(target) === dir;
    case "fileOrDir":
      return true;
  }
}

/** Indexes every reference-holding file in a course from disk. */
export function indexCourse(courseRoot: string, plDate: IsoDate): ReferenceIndex {
  const index = new ReferenceIndex(courseRoot, plDate);
  for (const file of indexedFiles(courseRoot)) {
    index.update(file, fs.readFileSync(file, "utf-8"));
  }
  return index;
}

/**
 * Like indexCourse, but reads files asynchronously in batches, yielding
 * between them, so a large course does not block an editor.
 */
export async function indexCourseAsync(
  courseRoot: string,
  plDate: IsoDate,
  batchSize = 64,
  options: { elements?: boolean; readText?: (file: string) => Promise<string | undefined>; isCurrent?: () => boolean } = {},
): Promise<ReferenceIndex> {
  const index = new ReferenceIndex(courseRoot, plDate, options.elements);
  const globs = [...new Set([...refSpecs.filter((s) => options.elements !== false || !isElementSpec(s)).map((s) => s.files), courseFiles.course])];
  const files: string[] = [];
  for await (const rel of fs.promises.glob(globs, { cwd: courseRoot })) {
    if (options.isCurrent?.() === false) { return index; }
    files.push(path.join(courseRoot, rel));
  }
  for (let i = 0; i < files.length; i += batchSize) {
    if (options.isCurrent?.() === false) { return index; }
    const batch = files.slice(i, i + batchSize);
    const texts = await Promise.all(
      batch.map((f) => options.readText ? options.readText(f) : fs.promises.readFile(f, "utf-8").catch(() => undefined))
    );
    let sliceStart = performance.now();
    for (let j = 0; j < batch.length; j++) {
      const file = batch[j];
      if (texts[j] !== undefined) {
        await index.updateAsync(file, texts[j]!, options.isCurrent);
      } else if (fs.existsSync(file)) {
        index.skippedFiles.add(file);
      }
      if (performance.now() - sliceStart >= 8) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
  }
  return index;
}
