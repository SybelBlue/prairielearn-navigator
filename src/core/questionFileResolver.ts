import * as fs from "node:fs";
import * as path from "node:path";
import { isExcluded, loadConfig, NavigatorConfig } from "./config";
import { courseRelativePath, matchesGlob } from "./courseFiles";
import { parseJsonDoc } from "./json";
import { versionDate } from "./plVersion";
import { FileRef, findFileRefs, htmlOf, sourceOf } from "./references/extract";
import { RefSpec, refSpecs } from "./references/specs";

export type QuestionFileProvenance =
  "question-local" | "template-local" | "course-level";

export interface ResolvedQuestionFile {
  /** Course-relative path with forward slashes. */
  path: string;
  provenance: QuestionFileProvenance;
}

export interface QuestionFileResolution {
  files: ResolvedQuestionFile[];
  /** False when at least one dependency could not be resolved statically. */
  complete: boolean;
  diagnostics: string[];
}

export interface QuestionFileDescriptor {
  qid: string;
  /** Course-relative question directory with forward slashes. */
  directory: string;
}

export interface QuestionFileResolverOptions {
  courseRoot: string;
  questions: readonly QuestionFileDescriptor[];
}

export interface QuestionFileResolutionUpdate {
  affectedQids: string[];
  resolutions: Map<string, QuestionFileResolution>;
}

export interface QuestionFileResolver {
  resolveAll(): Promise<Map<string, QuestionFileResolution>>;
  update(
    changedPaths: readonly string[],
    questions?: readonly QuestionFileDescriptor[],
  ): Promise<QuestionFileResolutionUpdate>;
}

type DependencyTarget =
  { kind: "file"; path: string } | { kind: "directory"; path: string };

interface InternalResolution extends QuestionFileResolution {
  dependencies: DependencyTarget[];
  templates: string[];
  elementNames: string[];
}

const ignoredSegments = new Set([".git", "__pycache__", "node_modules"]);
const ignoredBasename =
  /^(?:\.DS_Store|\.#.*|.*~|.*\.swp|.*\.swx|.*\.tmp|.*\.py[co])$/;

class Resolver implements QuestionFileResolver {
  private readonly courseRoot: string;
  private questions = new Map<string, QuestionFileDescriptor>();
  private resolutions = new Map<string, InternalResolution>();
  private config: NavigatorConfig;
  private configDiagnostics: string[];
  private reads = new Map<string, Promise<string | undefined>>();
  private listings = new Map<string, Promise<fs.Dirent[]>>();
  private bundles = new Map<string, Promise<InternalResolution>>();
  private questionsByElement = new Map<string, Set<string>>();
  private dependents = new Map<string, Set<string>>();

  constructor(options: QuestionFileResolverOptions) {
    this.courseRoot = path.resolve(options.courseRoot);
    this.setQuestions(options.questions);
    const loaded = loadConfig(this.courseRoot);
    this.config = loaded.config;
    this.configDiagnostics = loaded.problems.map((problem) =>
      problem.file
        ? `${this.relative(problem.file)}: ${problem.message}`
        : problem.message,
    );
  }

  async resolveAll(): Promise<Map<string, QuestionFileResolution>> {
    const qids = [...this.questions.keys()].sort();
    await this.resolveQids(qids);
    return this.publicResolutions(qids);
  }

  async update(
    changedPaths: readonly string[],
    questions?: readonly QuestionFileDescriptor[],
  ): Promise<QuestionFileResolutionUpdate> {
    const oldQuestions = new Map(this.questions);
    const oldDescendants = this.templateDescendants();
    const affected = new Set<string>();

    if (questions) {
      this.setQuestions(questions);
      for (const [qid, previous] of oldQuestions) {
        const current = this.questions.get(qid);
        if (!current || current.directory !== previous.directory) {
          affected.add(qid);
          for (const descendant of oldDescendants.get(qid) ?? []) {
            affected.add(descendant);
          }
        }
      }
      for (const qid of this.questions.keys()) {
        if (!oldQuestions.has(qid)) {
          affected.add(qid);
          for (const descendant of oldDescendants.get(qid) ?? []) {
            affected.add(descendant);
          }
        }
      }
    }

    const normalizedChanges = changedPaths.map((changed) => {
      const normalized = normalizeRelative(changed);
      if (!normalized) {
        throw new Error(`Invalid changed path: ${changed}`);
      }
      return normalized;
    });
    if (normalizedChanges.includes(".pl-navigator.jsonc")) {
      const loaded = loadConfig(this.courseRoot);
      this.config = loaded.config;
      this.configDiagnostics = loaded.problems.map((problem) =>
        problem.file
          ? `${this.relative(problem.file)}: ${problem.message}`
          : problem.message,
      );
      for (const qid of this.questions.keys()) {
        affected.add(qid);
      }
    } else {
      for (const changed of normalizedChanges) {
        for (const [qid, question] of this.questions) {
          if (insideRelative(question.directory, changed)) {
            affected.add(qid);
            for (const descendant of oldDescendants.get(qid) ?? []) {
              affected.add(descendant);
            }
          }
        }
        for (let target = changed; target !== "."; target = path.posix.dirname(target)) {
          this.dependents.get(target)?.forEach((qid) => affected.add(qid));
        }
        const parts = changed.split("/");
        if (parts[0] === "elements" || parts[0] === "elementExtensions") {
          if (parts[1]) { this.questionsByElement.get(parts[1])?.forEach((qid) => affected.add(qid)); }
          else { for (const qids of this.questionsByElement.values()) { qids.forEach((qid) => affected.add(qid)); } }
        }
        // Deleted paths cannot be statted, and dots do not distinguish files
        // from directories. Check registered descendants for every path.
        for (const [target, qids] of this.dependents) {
          if (insideRelative(changed, target)) { qids.forEach((qid) => affected.add(qid)); }
        }
      }
    }

    for (const qid of [...this.resolutions.keys()]) {
      if (!this.questions.has(qid)) {
        this.unindexResolution(qid);
        this.resolutions.delete(qid);
      }
    }
    const currentQids = [...affected]
      .filter((qid) => this.questions.has(qid))
      .sort();
    await this.resolveQids(currentQids);
    return {
      affectedQids: currentQids,
      resolutions: this.publicResolutions(currentQids),
    };
  }

  private async resolveQids(qids: readonly string[]): Promise<void> {
    this.reads.clear(); this.listings.clear(); this.bundles.clear();
    let next = 0;
    try {
      await Promise.all(Array.from({ length: Math.min(8, qids.length) }, async () => {
        while (next < qids.length) {
          const qid = qids[next++];
          this.unindexResolution(qid);
          try {
            this.resolutions.set(qid, await this.resolveQuestion(qid));
          } catch (error) {
            this.resolutions.set(qid, {
              files: [],
              complete: false,
              diagnostics: [`Resolver failure: ${this.errorMessage(error)}`],
              dependencies: [],
              templates: [],
              elementNames: [],
            });
          }
          const resolution = this.resolutions.get(qid)!;
          for (const name of resolution.elementNames) { this.addDependent(this.questionsByElement, name, qid); }
          for (const target of resolution.dependencies) { this.addDependent(this.dependents, target.path, qid); }
        }
      }));
    } finally {
      this.reads.clear(); this.listings.clear(); this.bundles.clear();
    }
  }

  private addDependent(map: Map<string, Set<string>>, key: string, qid: string) {
    let qids = map.get(key);
    if (!qids) { map.set(key, qids = new Set()); }
    qids.add(qid);
  }

  private unindexResolution(qid: string) {
    const previous = this.resolutions.get(qid);
    const remove = (map: Map<string, Set<string>>, key: string) => {
      const qids = map.get(key); qids?.delete(qid); if (!qids?.size) { map.delete(key); }
    };
    previous?.elementNames.forEach((name) => remove(this.questionsByElement, name));
    previous?.dependencies.forEach((target) => remove(this.dependents, target.path));
  }

  private read(file: string, shared = true): Promise<string | undefined> {
    let pending = this.reads.get(file);
    if (!pending) {
      pending = fs.promises.readFile(file, "utf8").catch(() => undefined);
      if (shared) { this.reads.set(file, pending); }
    }
    return pending;
  }

  private list(directory: string, shared = true): Promise<fs.Dirent[]> {
    let pending = this.listings.get(directory);
    if (!pending) {
      pending = fs.promises.readdir(directory, { withFileTypes: true });
      if (shared) { this.listings.set(directory, pending); }
    }
    return pending;
  }

  private async resolveQuestion(qid: string): Promise<InternalResolution> {
    const files = new Map<string, QuestionFileProvenance>();
    const diagnostics = [...this.configDiagnostics];
    const dependencies: DependencyTarget[] = [];
    const templates = new Set<string>();
    const visited = new Set<string>();
    const elementNames = new Set<string>();

    const resolveLayer = async (
      layerQid: string,
      provenance: "question-local" | "template-local",
    ): Promise<void> => {
      if (visited.has(layerQid)) {
        diagnostics.push(
          `Template cycle: ${[...visited, layerQid].join(" -> ")}`,
        );
        return;
      }
      visited.add(layerQid);
      const question = this.questions.get(layerQid);
      if (!question) {
        diagnostics.push(`Missing template question: ${layerQid}`);
        return;
      }
      const directory = this.absolute(question.directory);
      dependencies.push({ kind: "directory", path: question.directory });
      await this.collectDirectory(directory, provenance, files, diagnostics);

      for (const basename of ["info.json", "question.html"]) {
        const sourcePath = path.join(directory, basename);
        const sourceRelative = this.relative(sourcePath);
        if (!fs.existsSync(sourcePath)) {
          continue;
        }
        dependencies.push({ kind: "file", path: sourceRelative });
        const text = await this.read(sourcePath, provenance === "template-local");
        if (text === undefined) { diagnostics.push(`${sourceRelative}: could not read file`); continue; }
        if (basename === "info.json") {
          const parsed = parseJsonDoc(text);
          if (parsed.errors.length > 0) {
            diagnostics.push(
              `${sourceRelative}: invalid JSON; dependency resolution is partial`,
            );
          }
        }
        const source = sourceOf(text);
        const refs = findFileRefs(
          source,
          sourceRelative,
          versionDate(this.config.plVersion),
          { courseRoot: this.courseRoot, fileDir: directory },
          (spec) => spec.files === `questions/**/${basename}`,
        );
        this.dynamicHtmlDiagnostics(sourceRelative, source, diagnostics);
        if (basename === "question.html") {
          for (const tag of htmlOf(source)) {
            if (tag.closing || elementNames.has(tag.name)) { continue; }
            elementNames.add(tag.name);
            const bundle = await this.elementBundle(tag.name);
            for (const file of bundle.files) { files.set(file.path, this.provenanceFor(file.path, files.get(file.path))); }
            diagnostics.push(...bundle.diagnostics);
            dependencies.push(...bundle.dependencies);
          }
        }
        for (const ref of refs) {
          if (ref.value.includes("{{")) {
            diagnostics.push(
              `${sourceRelative}: dynamic reference cannot be resolved (${ref.spec.id})`,
            );
            continue;
          }
          if (ref.spec.target === "question") {
            if (!ref.target) {
              diagnostics.push(
                `${sourceRelative}: ${ref.problem ?? `invalid template ${ref.value}`} (${ref.spec.id})`,
              );
              continue;
            }
            const targetRelative = this.relativeOrNull(ref.target);
            const template = targetRelative
              ? ([...this.questions.values()].find(
                  (question) => question.directory === targetRelative,
                )?.qid ?? ref.value)
              : ref.value;
            templates.add(template);
            if (visited.has(template)) {
              diagnostics.push(
                `Template cycle: ${[...visited, template].join(" -> ")}`,
              );
              continue;
            }
            await resolveLayer(template, "template-local");
            continue;
          }
          await this.resolveReference(
            ref,
            sourceRelative,
            files,
            diagnostics,
            dependencies,
          );
        }
      }
    };

    await resolveLayer(qid, "question-local");
    const sortedFiles = [...files]
      .map(([filePath, provenance]) => ({ path: filePath, provenance }))
      .sort(
        (a, b) =>
          a.path.localeCompare(b.path) ||
          a.provenance.localeCompare(b.provenance),
      );
    const sortedDiagnostics = [...new Set(diagnostics)].sort();
    return {
      files: sortedFiles,
      complete: sortedDiagnostics.length === 0,
      diagnostics: sortedDiagnostics,
      dependencies: uniqueTargets(dependencies),
      templates: [...templates].sort(),
      elementNames: [...elementNames],
    };
  }

  private elementBundle(name: string): Promise<InternalResolution> {
    let pending = this.bundles.get(name);
    if (!pending) { this.bundles.set(name, pending = this.loadElementBundle(name)); }
    return pending;
  }

  private async loadElementBundle(name: string): Promise<InternalResolution> {
    const files = new Map<string, QuestionFileProvenance>();
    const diagnostics: string[] = [];
    const dependencies: DependencyTarget[] = [];
    const custom = `elements/${name}`;
    const host = `elementExtensions/${name}`;
    const roots: string[] = [];
    const metadata = await this.read(this.absolute(`${custom}/info.json`));
    if (metadata !== undefined || fs.existsSync(this.absolute(custom))) {
      roots.push(custom);
    }
    // Watch the host directory even when it has no extensions yet.
    dependencies.push({ kind: "directory", path: host });
    for (const entry of await this.list(this.absolute(host)).catch(() => [])) {
      if (entry.isDirectory() && await this.read(this.absolute(`${host}/${entry.name}/info.json`)) !== undefined) { roots.push(`${host}/${entry.name}`); }
    }
    for (const root of roots) {
      if (this.ignored(root)) { continue; }
      dependencies.push({ kind: "directory", path: root });
      await this.collectDirectory(this.absolute(root), "course-level", files, diagnostics);
      const infoPath = `${root}/info.json`;
      const text = await this.read(this.absolute(infoPath));
      if (text === undefined) { diagnostics.push(`${infoPath}: missing element metadata`); continue; }
      const source = sourceOf(text);
      if (source.doc.errors.length) { diagnostics.push(`${infoPath}: invalid JSON; dependency resolution is partial`); }
      for (const ref of findFileRefs(source, infoPath, versionDate(this.config.plVersion), { courseRoot: this.courseRoot, fileDir: this.absolute(root) })) {
        if (ref.value.includes("{{")) { diagnostics.push(`${infoPath}: dynamic reference cannot be resolved (${ref.spec.id})`); continue; }
        await this.resolveReference(ref, infoPath, files, diagnostics, dependencies);
      }
    }
    return { files: [...files].map(([path, provenance]) => ({ path, provenance })), diagnostics, complete: !diagnostics.length, dependencies, templates: [], elementNames: [] };
  }

  private async resolveReference(
    ref: FileRef,
    sourceRelative: string,
    files: Map<string, QuestionFileProvenance>,
    diagnostics: string[],
    dependencies: DependencyTarget[],
  ): Promise<void> {
    if (!ref.target) {
      diagnostics.push(
        `${sourceRelative}: ${ref.problem ?? `invalid reference ${ref.value}`} (${ref.spec.id})`,
      );
      return;
    }
    const targetRelative = this.relativeOrNull(ref.target);
    if (!targetRelative) {
      diagnostics.push(
        `${sourceRelative}: reference escapes the course (${ref.spec.id})`,
      );
      return;
    }
    if (this.ignored(targetRelative)) {
      return;
    }
    dependencies.push({
      kind: ref.spec.target === "fileOrDir" ? "directory" : "file",
      path: targetRelative,
    });
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(ref.target);
    } catch {
      diagnostics.push(
        `${sourceRelative}: file not found: ${targetRelative} (${ref.spec.id})`,
      );
      return;
    }
    if (stat.isSymbolicLink()) {
      await this.collectSymlink(ref.target, "course-level", files, diagnostics);
      return;
    }
    if (stat.isDirectory()) {
      if (ref.spec.target !== "fileOrDir") {
        diagnostics.push(
          `${sourceRelative}: expected a file: ${targetRelative} (${ref.spec.id})`,
        );
        return;
      }
      await this.collectDirectory(
        ref.target,
        "course-level",
        files,
        diagnostics,
      );
      return;
    }
    if (!stat.isFile()) {
      diagnostics.push(
        `${sourceRelative}: unsupported file type: ${targetRelative} (${ref.spec.id})`,
      );
      return;
    }
    files.set(
      targetRelative,
      this.provenanceFor(targetRelative, files.get(targetRelative)),
    );
  }

  private async collectDirectory(
    directory: string,
    provenance: QuestionFileProvenance,
    files: Map<string, QuestionFileProvenance>,
    diagnostics: string[],
  ): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await this.list(directory, provenance !== "question-local");
    } catch (error) {
      const relative = this.relativeOrNull(directory) ?? "outside course";
      diagnostics.push(
        `${relative}: could not read directory: ${this.errorMessage(error)}`,
      );
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = this.relativeOrNull(absolute);
      if (!relative || this.ignored(relative)) {
        continue;
      }
      if (entry.isDirectory()) {
        await this.collectDirectory(absolute, provenance, files, diagnostics);
      } else if (entry.isFile()) {
        files.set(
          relative,
          this.provenanceFor(relative, files.get(relative), provenance),
        );
      } else if (entry.isSymbolicLink()) {
        await this.collectSymlink(absolute, provenance, files, diagnostics);
      }
    }
  }

  private async collectSymlink(
    absolute: string,
    provenance: QuestionFileProvenance,
    files: Map<string, QuestionFileProvenance>,
    diagnostics: string[],
  ): Promise<void> {
    const relative = this.relative(absolute);
    let real: string;
    try {
      real = await fs.promises.realpath(absolute);
    } catch (error) {
      diagnostics.push(
        `${relative}: broken symbolic link: ${this.errorMessage(error)}`,
      );
      return;
    }
    if (!this.relativeOrNull(real)) {
      diagnostics.push(`${relative}: symbolic link escapes the course`);
      return;
    }
    const stat = await fs.promises.stat(real);
    if (stat.isDirectory()) {
      diagnostics.push(
        `${relative}: symbolic-link directories are not followed`,
      );
      return;
    }
    if (!stat.isFile()) {
      diagnostics.push(`${relative}: symbolic link has an unsupported target`);
      return;
    }
    files.set(
      relative,
      this.provenanceFor(relative, files.get(relative), provenance),
    );
  }

  private dynamicHtmlDiagnostics(
    sourceRelative: string,
    source: ReturnType<typeof sourceOf>,
    diagnostics: string[],
  ) {
    for (const spec of refSpecs as readonly RefSpec[]) {
      if (spec.source !== "html" || !matchesGlob(sourceRelative, spec.files)) {
        continue;
      }
      for (const element of htmlOf(source)) {
        if (element.closing || element.name !== spec.html.tag) { continue; }
        const value = element.attributes.get(spec.html.attr)?.value;
        const directory = element.attributes.get("directory")?.value;
        const type = element.attributes.get("type")?.value;
        if (
          [value, directory, type].some((candidate) =>
            candidate?.includes("{{"),
          )
        ) {
          diagnostics.push(
            `${sourceRelative}: dynamic reference cannot be resolved (${spec.id})`,
          );
        }
      }
    }
  }

  private templateDescendants(): Map<string, Set<string>> {
    const direct = new Map<string, Set<string>>();
    for (const [qid, resolution] of this.resolutions) {
      for (const template of resolution.templates) {
        const children = direct.get(template) ?? new Set<string>();
        children.add(qid);
        direct.set(template, children);
      }
    }
    const result = new Map<string, Set<string>>();
    const roots = new Set([...this.questions.keys(), ...direct.keys()]);
    for (const qid of roots) {
      const descendants = new Set<string>();
      const pending = [...(direct.get(qid) ?? [])];
      while (pending.length > 0) {
        const child = pending.pop()!;
        if (descendants.has(child)) {
          continue;
        }
        descendants.add(child);
        pending.push(...(direct.get(child) ?? []));
      }
      result.set(qid, descendants);
    }
    return result;
  }

  private setQuestions(questions: readonly QuestionFileDescriptor[]) {
    const next = new Map<string, QuestionFileDescriptor>();
    for (const question of questions) {
      const directory = normalizeRelative(question.directory);
      if (!question.qid || !directory || !directory.startsWith("questions/")) {
        throw new Error(
          `Invalid question descriptor: ${question.qid || "<empty>"}`,
        );
      }
      if (next.has(question.qid)) {
        throw new Error(`Duplicate QID: ${question.qid}`);
      }
      next.set(question.qid, { qid: question.qid, directory });
    }
    this.questions = next;
  }

  private publicResolutions(
    qids: readonly string[],
  ): Map<string, QuestionFileResolution> {
    const result = new Map<string, QuestionFileResolution>();
    for (const qid of qids) {
      const resolution = this.resolutions.get(qid);
      if (!resolution) {
        continue;
      }
      result.set(qid, {
        files: resolution.files.map((file) => ({ ...file })),
        complete: resolution.complete,
        diagnostics: [...resolution.diagnostics],
      });
    }
    return result;
  }

  private ignored(relative: string): boolean {
    const segments = relative.split("/");
    return (
      segments.some((segment) => ignoredSegments.has(segment)) ||
      ignoredBasename.test(segments.at(-1) ?? "") ||
      isExcluded(this.config, this.absolute(relative))
    );
  }

  private provenanceFor(
    _relative: string,
    previous?: QuestionFileProvenance,
    fallback: QuestionFileProvenance = "course-level",
  ): QuestionFileProvenance {
    if (previous === "question-local" || fallback === "question-local") {
      return "question-local";
    }
    if (previous === "template-local" || fallback === "template-local") {
      return "template-local";
    }
    return fallback;
  }

  private absolute(relative: string): string {
    return path.join(this.courseRoot, ...relative.split("/"));
  }

  private relative(absolute: string): string {
    return courseRelativePath(this.courseRoot, absolute);
  }

  private relativeOrNull(absolute: string): string | null {
    const relative = this.relative(path.resolve(absolute));
    return normalizeRelative(relative);
  }

  private errorMessage(error: unknown): string {
    return message(error).split(this.courseRoot).join(".");
  }
}

export function createQuestionFileResolver(
  options: QuestionFileResolverOptions,
): QuestionFileResolver {
  return new Resolver(options);
}

function normalizeRelative(value: string): string | null {
  if (value.includes("\\")) {
    return null;
  }
  const normalized = path.posix.normalize(value);
  if (
    !normalized ||
    normalized !== value ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    return null;
  }
  return normalized;
}

function insideRelative(directory: string, candidate: string): boolean {
  return candidate === directory || candidate.startsWith(`${directory}/`);
}

function uniqueTargets(
  targets: readonly DependencyTarget[],
): DependencyTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.kind}:${target.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
