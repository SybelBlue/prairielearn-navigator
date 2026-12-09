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
  startOffset: number;
  endOffset: number;
  /** Lowercased attribute names. */
  attributes: Map<string, HtmlAttribute>;
}

export interface HtmlTagName {
  name: string;
  start: number;
  end: number;
  closing: boolean;
}

const rawTextTag = /^(script|style|textarea|title|xmp|iframe|noembed|noframes)$/;

/** Scan tag names without parsing attributes or revisiting malformed openers. */
export function* htmlTagNames(source: string): Generator<HtmlTagName> {
  const openers = /<!--|<\/?([a-zA-Z][\w:.-]*)/g;
  for (let match; (match = openers.exec(source));) {
    if (match[0] === "<!--") {
      const end = source.indexOf("-->", openers.lastIndex);
      if (end < 0) { return; }
      openers.lastIndex = end + 3;
      continue;
    }

    const nameEnd = openers.lastIndex;
    const next = source.charCodeAt(nameEnd);
    if (next !== 62 && next !== 47 && !htmlSpace(next)) { continue; }
    let cursor = nameEnd;
    for (; cursor < source.length; cursor++) {
      const char = source.charCodeAt(cursor);
      if (char === 62 || char === 60) { break; }
      if (char !== 61) { continue; }

      while (htmlSpace(source.charCodeAt(++cursor))) { /* skip to attribute value */ }
      const quote = source[cursor];
      if (quote === '"' || quote === "'") {
        cursor = source.indexOf(quote, cursor + 1);
        if (cursor < 0) { return; }
      } else {
        // A less-than sign inside an unquoted value is consumed as text.
        while (cursor < source.length && source.charCodeAt(cursor) !== 62 && !htmlSpace(source.charCodeAt(cursor))) { cursor++; }
        if (source.charCodeAt(cursor) === 62) { break; }
      }
    }
    if (cursor >= source.length) { return; }
    if (source.charCodeAt(cursor) === 60) {
      openers.lastIndex = cursor;
      continue;
    }

    const name = match[1].toLowerCase();
    const closing = source.charCodeAt(match.index + 1) === 47;
    yield { name, start: nameEnd - name.length, end: nameEnd, closing };
    openers.lastIndex = cursor + 1;
    if (!closing && rawTextTag.test(name)) {
      const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
      close.lastIndex = openers.lastIndex;
      openers.lastIndex = close.exec(source)?.index ?? source.length;
    }
  }
}

function htmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

const attributePattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Replaces HTML comments with spaces, so offsets are unchanged. */
function blankComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => m.replace(/[^\n]/g, " "));
}

/** Opening tags of `tagName` (case-insensitive), in document order. */
export function findElements(text: string, tagName: string): HtmlElement[] {
  const source = blankComments(text);
  const lower = source.toLowerCase();
  const open = `<${tagName.toLowerCase()}`;
  const elements: HtmlElement[] = [];
  // One forward pass, never rescanning: linear even for unclosed tags
  for (let start = lower.indexOf(open); start !== -1; start = lower.indexOf(open, start + 1)) {
    const attrsOffset = start + open.length;
    if (!/[\s/>]/.test(source[attrsOffset] ?? "")) {
      continue; // e.g. <pl-figure-like
    }
    const end = tagEnd(source, attrsOffset);
    if (end === -1) {
      break; // unterminated: nothing after it can be a complete tag either
    }
    elements.push({
      startOffset: start,
      endOffset: end + 1,
      attributes: parseAttributes(source.slice(attrsOffset, end), attrsOffset),
    });
    start = end;
  }
  return elements;
}

/** Index of the ">" closing a tag whose attributes start at `from`, skipping quoted values. */
function tagEnd(source: string, from: number): number {
  let quote: string | undefined;
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) {
        quote = undefined;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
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
