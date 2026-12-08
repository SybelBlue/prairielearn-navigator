import * as fs from "node:fs";
import * as path from "node:path";
import { Node } from "jsonc-parser";
import { matchesGlob } from "../courseFiles";
import { scanHtml, HtmlElement } from "../html.js";
import { JsonDoc, parseJsonDoc } from "../json.js";
import { treeOf } from "../jsonTree";
import { IsoDate, matchesRange } from "../plVersion.js";
import { baseDir, BaseName, inside, RefContext } from "./bases.js";
import { PathSegment, RefSpec, refSpecs } from "./specs.js";

export interface FileRef {
  spec: RefSpec;
  value: string;
  /** Offsets of the value, excluding quotes. */
  startOffset: number;
  endOffset: number;
  /**
   * Canonical absolute path the value names: the file, or for a question
   * its directory. Null for shared questions or invalid references (see `problem`).
   */
  target: string | null;
  /** An assessment's shared question ID, which has no local filesystem target. */
  sharedQuestion?: true;
  /** Why the reference is invalid regardless of the file system. */
  problem?: string;
}

/** The file references are read from; `doc` is only read for JSON files. */
interface SourceFile {
  text: string;
  readonly doc: JsonDoc;
  readonly tags?: HtmlElement[];
}

const htmlSnapshots = new WeakMap<SourceFile, HtmlElement[]>();
const referenceTags = new Set(refSpecs.flatMap((spec) => spec.source === "html" ? [spec.html.tag] : []));
const referenceElements = new WeakMap<SourceFile, Map<string, HtmlElement[]>>();
const noElements: readonly HtmlElement[] = [];

/** Reuse tag groups across rules instead of visiting every tag for every spec. */
function elementsForReference(source: SourceFile, name: string): readonly HtmlElement[] {
  let groups = referenceElements.get(source);
  if (!groups) {
    groups = new Map(); referenceElements.set(source, groups);
    for (const element of htmlOf(source)) {
      if (element.closing || !referenceTags.has(element.name)) { continue; }
      let matches = groups.get(element.name);
      if (!matches) { groups.set(element.name, matches = []); }
      matches.push(element);
    }
  }
  return groups.get(name) ?? noElements;
}

/** Shared across reference rules and element indexing for a source snapshot. */
export function htmlOf(source: SourceFile): HtmlElement[] {
  if (source.tags) { return source.tags; }
  let tags = htmlSnapshots.get(source);
  if (!tags) { htmlSnapshots.set(source, tags = scanHtml(source.text, false)); }
  return tags;
}

/** A SourceFile that parses its JSON on first use. */
export function sourceOf(text: string, tags?: HtmlElement[]): SourceFile {
  let doc: JsonDoc | undefined;
  const source = {
    text,
    get doc() {
      return (doc ??= parseJsonDoc(text));
    },
  };
  if (tags) { htmlSnapshots.set(source, tags); }
  return source;
}

/** Whether any reference spec reads this course-relative path. */
export function holdsReferences(relPath: string): boolean {
  return refSpecs.some((s) => matchesGlob(relPath, s.files));
}

/** All file references in a course file, in document order. */
export function findFileRefs(
  source: SourceFile,
  relPath: string,
  plDate: IsoDate,
  ctx: RefContext,
  filter: (spec: RefSpec) => boolean = () => true
): FileRef[] {
  const refs: FileRef[] = [];
  for (const spec of refSpecs as readonly RefSpec[]) {
    if (!filter(spec) || !matchesGlob(relPath, spec.files) || !matchesRange(spec.range, plDate)) {
      continue;
    }
    if (spec.source === "json") {
      const tree = treeOf(source.doc);
      if (tree) {
        jsonRefs(spec, spec.json.json, spec.json.base, tree, ctx, refs);
      }
    } else {
      for (const element of elementsForReference(source, spec.html.tag)) {
        const ref = htmlRef(spec, element, ctx);
        if (ref) {
          refs.push(ref);
        }
      }
    }
  }
  return refs.sort((a, b) => a.startOffset - b.startOffset);
}

/** The file reference whose value contains `offset`, if any. */
export function fileRefAt(refs: FileRef[], offset: number): FileRef | undefined {
  // Include the quotes, so a click just inside or outside them still counts
  return refs.find((r) => r.startOffset - 1 <= offset && offset <= r.endOffset + 1);
}

/** The file to open for a reference: a question opens its html, else its info.json. */
export function openTarget(ref: FileRef): string | null {
  if (ref.target === null || ref.spec.target !== "question") {
    return ref.target;
  }
  const html = path.join(ref.target, "question.html");
  return fs.existsSync(html) ? html : path.join(ref.target, "info.json");
}

// ── JSON ──

function segmentMatches(segment: PathSegment, key: string | number): boolean {
  if (segment === "*") {
    return true;
  }
  if (segment instanceof RegExp) {
    return typeof key === "string" && segment.test(key);
  }
  return segment === String(key);
}

function jsonRefs(
  spec: RefSpec,
  pattern: readonly PathSegment[],
  base: BaseName,
  node: Node,
  ctx: RefContext,
  out: FileRef[],
  depth = 0
) {
  if (depth === pattern.length) {
    if (node.type === "string") {
      const value = node.value as string;
      out.push({
        spec,
        value,
        startOffset: node.offset + 1,
        endOffset: node.offset + node.length - 1,
        ...resolve(spec, value, baseDir(base, ctx)),
      });
    }
    return;
  }
  const segment = pattern[depth];
  if (node.type === "object") {
    for (const prop of node.children ?? []) {
      const [key, value] = prop.children ?? [];
      if (key && value && segmentMatches(segment, key.value)) {
        jsonRefs(spec, pattern, base, value, ctx, out, depth + 1);
      }
    }
  } else if (node.type === "array") {
    (node.children ?? []).forEach((child, i) => {
      if (segmentMatches(segment, i)) {
        jsonRefs(spec, pattern, base, child, ctx, out, depth + 1);
      }
    });
  }
}

// ── HTML ──

/** Mustache is rendered before elements are, so these values are unknowable. */
const isTemplated = (value: string) => value.includes("{{");

function htmlRef(
  spec: RefSpec & { source: "html" },
  element: HtmlElement,
  ctx: RefContext
): FileRef | undefined {
  const { attr, directory, base, staticOnly } = spec.html;
  const value = element.attributes.get(attr);
  const type = element.attributes.get("type")?.value ?? "static";
  const dirAttr = element.attributes.get("directory");
  const dirName = dirAttr?.value ?? directory?.default ?? "";
  if (
    !value ||
    [value.value, type, dirName].some(isTemplated) ||
    (staticOnly && type.trim().toLowerCase() !== "static")
  ) {
    return undefined;
  }
  const ref = { spec, value: value.value, startOffset: value.startOffset, endOffset: value.endOffset };

  let dir: string | undefined;
  if (!directory) {
    dir = baseDir(base ?? "fileDir", ctx);
  } else if (Object.hasOwn(directory.named, dirName)) {
    dir = baseDir(directory.named[dirName], ctx);
  } else if (directory.relative) {
    dir = inside(ctx.fileDir, dirName, true) ?? undefined;
  }
  if (!dir) {
    const named = Object.keys(directory?.named ?? {}).map((d) => `"${d}"`);
    const allowed = named.length > 2 ? `one of ${named.join(", ")}` : named.join(" or ");
    return {
      ...ref,
      value: dirName,
      startOffset: dirAttr?.startOffset ?? ref.startOffset,
      endOffset: dirAttr?.endOffset ?? ref.endOffset,
      target: null,
      problem: directory?.relative
        ? `${spec.html.tag} directory "${dirName}" must be inside the question directory`
        : `invalid ${spec.html.tag} directory "${dirName}": must be ${allowed}`,
    };
  }
  return { ...ref, ...resolve(spec, value.value, dir, dirName) };
}

// ── Resolution ──

function resolve(
  spec: RefSpec,
  value: string,
  dir: string,
  dirLabel = spec.source === "json" ? spec.json.base : ""
): Pick<FileRef, "target" | "problem" | "sharedQuestion"> {
  if (
    (spec.id === "assessment.question" || spec.id === "assessment.alternative") &&
    value.startsWith("@")
  ) {
    return { target: null, sharedQuestion: true };
  }
  const target = inside(dir, value);
  if (target) {
    return { target };
  }
  const where =
    spec.target === "question" ? "questions/"
    : dirLabel === "fileDir" || dirLabel === "." || dirLabel === "" ? "its directory"
    : `${dirLabel}/`;
  return { target: null, problem: `"${value}" must be a path inside ${where}` };
}
