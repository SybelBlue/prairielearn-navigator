import * as fs from "node:fs";
import * as path from "node:path";
import { courseFiles, courseRelativePath } from "../core/courseFiles";
import { htmlTagNames } from "../core/html";
import { ReferenceIndex } from "../core/referenceIndex";
import { inside } from "../core/references/bases";

interface ElementDefinition {
  name: string;
  info: string;
  controller?: string;
}

/** Zero-based positions compatible with VS Code locations. */
interface TagRange {
  line: number;
  column: number;
  length: number;
}

interface ElementOccurrences {
  name: string;
  count: number;
  files: Set<string>;
}

interface TagSnapshot {
  names: string[];
  /** Zero-based line and column for each entry in names. */
  positions: Uint32Array;
}

/** The element facet of the editor cache shares the regular index's inputs and lifetime. */
export class EditorReferenceIndex extends ReferenceIndex {
  private readonly questions = path.join(this.courseRoot, "questions") + path.sep;
  private readonly elements = path.join(this.courseRoot, "elements");
  private definitions = new Map<string, ElementDefinition>();
  private tagsByFile = new Map<string, TagSnapshot>();
  private occurrences = new Map<string, ElementOccurrences>();
  private inputsByDirectory = new Map<string, Set<string>>();

  override update(file: string, text: string) {
    super.update(file, text);
    if (file.startsWith(this.questions) && file.endsWith(path.sep + "question.html")) {
      this.indexTags(file, text);
    } else if (file.startsWith(this.elements + path.sep) && file.endsWith(path.sep + "info.json") &&
      path.dirname(path.dirname(file)) === this.elements) {
      const controller = this.usesIn(file).find(({ ref }) => ref.spec.id === `${courseFiles.element}.controller`);
      this.definitions.set(file, { name: path.basename(path.dirname(file)), info: file, controller: controller?.ref.target ?? undefined });
    } else {
      return;
    }
    this.trackInput(file, true);
  }

  override remove(file: string) {
    super.remove(file);
    const snapshot = this.tagsByFile.get(file);
    if (this.definitions.delete(file) || snapshot) { this.trackInput(file, false); }
    if (!snapshot) { return; }
    for (const name of snapshot.names) {
      const uses = this.occurrences.get(name)!;
      uses.count--;
      uses.files.delete(file);
      if (!uses.count) { this.occurrences.delete(name); }
    }
    this.tagsByFile.delete(file);
  }

  private indexTags(file: string, text: string) {
    const names: string[] = [];
    const positions: number[] = [];
    const breaks = /\r\n?|\n/g;
    let nextBreak = breaks.exec(text);
    let line = 0, lineStart = 0;
    for (const tag of htmlTagNames(text)) {
      if (tag.closing) { continue; }
      while (nextBreak && nextBreak.index < tag.start) {
        line++;
        lineStart = breaks.lastIndex;
        nextBreak = breaks.exec(text);
      }
      let uses = this.occurrences.get(tag.name);
      if (!uses) { this.occurrences.set(tag.name, uses = { name: tag.name, count: 0, files: new Set() }); }
      uses.files.add(file);
      uses.count++;
      names.push(uses.name);
      positions.push(line, tag.start - lineStart);
    }
    this.tagsByFile.set(file, { names, positions: new Uint32Array(positions) });
  }

  private trackInput(file: string, add: boolean) {
    for (let dir = path.dirname(file); dir !== this.courseRoot; dir = path.dirname(dir)) {
      let files = this.inputsByDirectory.get(dir);
      if (add) {
        if (!files) { this.inputsByDirectory.set(dir, files = new Set()); }
        files.add(file);
      } else {
        files?.delete(file);
        if (files?.size === 0) { this.inputsByDirectory.delete(dir); }
      }
    }
  }

  elementInputsUnder(dir: string): string[] {
    return [...(this.inputsByDirectory.get(dir) ?? [])];
  }

  elementDefinition(name: string): ElementDefinition | undefined {
    return this.definitions.get(path.join(this.courseRoot, "elements", name, "info.json"));
  }

  elementForFile(file: string): ElementDefinition | undefined {
    const [directory, name] = courseRelativePath(this.courseRoot, file).split("/");
    if (directory !== "elements" || !name) { return; }
    const definition = this.elementDefinition(name);
    if (definition?.info === file || definition?.controller === file) { return definition; }
  }

  elementUsage(name: string): { count: number; questions: number } {
    const uses = this.occurrences.get(name);
    return { count: uses?.count ?? 0, questions: uses?.files.size ?? 0 };
  }

  elementUses(name: string): { file: string; range: TagRange }[] {
    const files = this.occurrences.get(name)?.files;
    if (!files) { return []; }
    const locations: { file: string; range: TagRange }[] = [];
    for (const file of [...files].sort()) {
      const { names, positions } = this.tagsByFile.get(file)!;
      for (let i = 0; i < names.length; i++) {
        if (names[i] === name) {
          locations.push({ file, range: { line: positions[i * 2], column: positions[i * 2 + 1], length: name.length } });
        }
      }
    }
    return locations;
  }
}

/** Check physical containment as well as the index's lexical controller path. */
export function elementTarget(courseRoot: string, definition: ElementDefinition): string | undefined {
  try {
    const course = fs.realpathSync(courseRoot);
    const directory = fs.realpathSync(path.dirname(definition.info));
    if (!inside(course, directory) || !isFileInside(directory, definition.info)) { return; }
    if (definition.controller && isFileInside(directory, definition.controller)) { return definition.controller; }
    return definition.info;
  } catch {
    return undefined;
  }
}

function isFileInside(directory: string, file: string): boolean {
  try {
    return !!inside(directory, fs.realpathSync(file)) && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
