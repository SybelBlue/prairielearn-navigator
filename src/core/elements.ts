import * as path from "node:path";
import { courseFiles, courseRelativePath, matchesGlob } from "./courseFiles";
import { parseJsonDoc } from "./json";
import { inside } from "./references/bases";
import { RefSpec } from "./references/specs.js";

export interface ElementDefinition {
  name: string;
  /** Extensions have a host name and an extension name. */
  extension?: string;
  directory: string;
  info: string;
  controller?: string;
}

export interface ElementUse {
  file: string;
  name: string;
  startOffset: number;
  endOffset: number;
  start: { line: number; column: number };
  end: { line: number; column: number };
}

export function elementDefinition(courseRoot: string, file: string, text: string, rel = courseRelativePath(courseRoot, file)): ElementDefinition | undefined {
  const custom = matchesGlob(rel, courseFiles.element);
  if (!custom && !matchesGlob(rel, courseFiles.elementExtension)) { return; }
  const parts = rel.split("/");
  const doc = parseJsonDoc(text);
  const controller = (doc.value as { controller?: unknown } | undefined)?.controller;
  const directory = path.dirname(file);
  return {
    name: parts[1], extension: custom ? undefined : parts[2], directory, info: file,
    controller: typeof controller === "string" ? inside(directory, controller) ?? undefined : undefined,
  };
}

/** Existing file checks that are covered by the editor's element switch. */
export function isElementSpec(spec: RefSpec): boolean {
  return spec.source === "html" || spec.files === courseFiles.element || spec.files === courseFiles.elementExtension;
}
