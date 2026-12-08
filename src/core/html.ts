/**
 * A minimal scanner for PrairieLearn element tags in question.html. It finds
 * opening tags and their attributes with offsets; it is not a full HTML
 * parser, but it skips comments and handles quoted values containing ">".
 */

interface HtmlAttribute {
  value: string;
  /** Offsets of the value, excluding quotes. */
  startOffset: number;
  endOffset: number;
}

export interface HtmlElement {
  name: string;
  nameStart: number;
  nameEnd: number;
  closing: boolean;
  startOffset: number;
  endOffset: number;
  /** Lowercased attribute names. */
  attributes: Map<string, HtmlAttribute>;
}

const attributePattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=>`]+)))?/g;

class Tag implements HtmlElement {
  private parsed?: Map<string, HtmlAttribute>;
  constructor(
    readonly name: string, readonly closing: boolean,
    readonly nameStart: number, readonly nameEnd: number,
    readonly startOffset: number, readonly endOffset: number,
    private readonly source: string,
  ) {}
  get attributes(): Map<string, HtmlAttribute> {
    return this.parsed ??= parseAttributes(this.source.slice(this.nameEnd, this.endOffset - 1), this.nameEnd);
  }
}

/** Opening tags of `tagName` (case-insensitive), in document order. */
export function findElements(text: string, tagName: string): HtmlElement[] {
  return scanHtml(text).filter((tag) => !tag.closing && tag.name === tagName.toLowerCase());
}

/** One forward pass; attributes are parsed only when requested. */
export function scanHtml(source: string, includeClosing = true): HtmlElement[] {
  const tags: HtmlElement[] = [];
  for (const tag of scanTags(source, includeClosing)) { if (tag) { tags.push(tag); } }
  return tags;
}

/** Same tokenizer, cooperatively drained by editor/background callers. */
export async function scanHtmlAsync(source: string, includeClosing = false, isCurrent = () => true): Promise<HtmlElement[]> {
  const tags: HtmlElement[] = [];
  let steps = 0;
  let started = performance.now();
  for (const tag of scanTags(source, includeClosing)) {
    if (tag) { tags.push(tag); }
    if (++steps % 128 === 0) {
      if (!isCurrent()) { return []; }
      // Leave room in the 16ms budget for committing the prepared graph.
      if (performance.now() - started >= 4) {
        await new Promise<void>((resolve) => setImmediate(resolve)); started = performance.now();
      }
    }
  }
  return tags;
}

function* scanTags(source: string, includeClosing: boolean): Generator<HtmlElement | undefined> {
  const names = /<!--|<\/?([a-zA-Z][\w:.-]*)/g;
  let recoverEnd: ((from: number) => number) | undefined;
  for (let match; (match = names.exec(source));) {
    const start = match.index;
    // Comments may contain arbitrary tag-looking text.
    if (match[0] === "<!--") {
      const end = source.indexOf("-->", start);
      if (end === -1) { break; }
      names.lastIndex = end + 3;
      continue;
    }
    const attrsOffset = start + match[0].length;
    if (!/[\s/>]/.test(source[attrsOffset] ?? "")) {
      yield undefined;
      continue; // e.g. <pl-figure-like
    }
    const end = recoverEnd ? recoverEnd(attrsOffset) : tagEnd(source, attrsOffset);
    if (end === -1) {
      // Recover later tags without repeatedly scanning the malformed tail.
      recoverEnd ??= tagEndLookup(source, attrsOffset);
      yield undefined;
      continue;
    }
    const closing = source[start + 1] === "/";
    const name = match[1].toLowerCase();
    if (!closing || includeClosing) {
      yield new Tag(name, closing, start + (closing ? 2 : 1), attrsOffset, start, end + 1, source);
    }
    names.lastIndex = end + 1;
    if (!closing && /^(script|style|textarea|title)$/.test(name)) {
      const close = new RegExp(`</${name}(?=[\\s/>])`, "gi");
      close.lastIndex = end + 1;
      names.lastIndex = close.exec(source)?.index ?? source.length;
    }
  }
}

/**
 * After a failed scan, precompute the attribute-state transitions once.
 * Queries arrive in increasing offset order, so recovery remains linear.
 */
function tagEndLookup(source: string, from: number): (offset: number) => number {
  const positions: number[] = [];
  const special = /[<>'"=\s]|[^\s<>'"=]+/g;
  special.lastIndex = from;
  for (let match; (match = special.exec(source));) { positions.push(match.index); }
  const ends = new Int32Array(positions.length + 1);
  const values = new Int32Array(positions.length + 1);
  const unquoted = new Int32Array(positions.length + 1);
  ends[positions.length] = values[positions.length] = unquoted[positions.length] = -1;
  let single = -1, double = -1;
  for (let i = positions.length - 1; i >= 0; i--) {
    const character = source[positions[i]];
    if (character === "<") {
      ends[i] = -1; // Recover nested openers in the attribute-name state.
      values[i] = unquoted[i] = unquoted[i + 1];
    }
    else if (character === ">") { ends[i] = values[i] = unquoted[i] = positions[i]; }
    else {
      const whitespace = /\s/.test(character);
      ends[i] = character === "=" ? values[i + 1] : ends[i + 1];
      unquoted[i] = whitespace ? ends[i + 1] : unquoted[i + 1];
      if (character === "'" || character === '"') {
        const close = character === "'" ? single : double;
        values[i] = close === -1 ? -1 : ends[close + 1];
      } else { values[i] = whitespace ? values[i + 1] : unquoted[i + 1]; }
    }
    if (character === "'") { single = i; }
    else if (character === '"') { double = i; }
  }
  let cursor = 0;
  return (offset) => {
    while (cursor < positions.length && positions[cursor] < offset) { cursor++; }
    return ends[cursor];
  };
}

/** Index of the ">" closing a tag whose attributes start at `from`, skipping quoted values. */
function tagEnd(source: string, from: number): number {
  for (let i = from; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (c === 62) { return i; }
    if (c === 60) { return -1; } // Nested opener outside a quoted value.
    if (c !== 61) { continue; }
    while (isSpace(source.charCodeAt(i + 1))) { i++; }
    const quote = source[++i];
    if (quote === '"' || quote === "'") {
      // Jump across the complete value in native code, including any fake tags.
      i = source.indexOf(quote, i + 1);
      if (i === -1) { return -1; }
    } else {
      for (; i < source.length && !isSpace(source.charCodeAt(i)); i++) {
        const c = source.charCodeAt(i);
        if (c === 62) { return i; }
        // In an unquoted value, '<' is data rather than a new tag opener.
      }
    }
  }
  return -1;
}

function isSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || (code >= 160 && /\s/.test(String.fromCharCode(code)));
}

function parseAttributes(attrs: string, offset: number): Map<string, HtmlAttribute> {
  const attributes = new Map<string, HtmlAttribute>();
  for (const attr of attrs.matchAll(attributePattern)) {
    const name = attr[1].toLowerCase();
    if (attributes.has(name)) {
      continue; // HTML keeps the first occurrence
    }
    const value = attr[2] ?? attr[3] ?? attr[4] ?? "";
    const quoted = attr[2] !== undefined || attr[3] !== undefined;
    const valueEnd = offset + attr.index + attr[0].length - (quoted ? 1 : 0);
    attributes.set(name, {
      value,
      startOffset: valueEnd - value.length,
      endOffset: valueEnd,
    });
  }
  return attributes;
}
