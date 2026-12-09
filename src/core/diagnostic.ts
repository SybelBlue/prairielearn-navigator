/**
 * Editor-agnostic diagnostic shared by the VS Code extension and the CLI.
 * Ranges are character offsets into the checked text; adapters convert them
 * to their own position types.
 */

type Severity = "error" | "warning" | "info";

interface RelatedInfo {
  path: string;
  message: string;
}

type DiagnosticMetadata =
  | {
      kind: "schema-required-property";
      /** JSON path of the object that requires the property. */
      path: (string | number)[];
      property: string;
    }
  | {
      kind: "schema-pattern";
      /** JSON path of the value that failed the pattern. */
      path: (string | number)[];
      pattern: string;
    };

export interface Diagnostic {
  startOffset: number;
  endOffset: number;
  message: string;
  severity: Severity;
  code?: string;
  /** Stable rule-specific identity used for semantic suppressions when available. */
  identifier?: string;
  related?: RelatedInfo[];
  metadata?: DiagnosticMetadata;
}

/** O(n) construction, O(log lines) lookup; positions are 1-based. */
export function positionLookup(text: string) {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|\r|\n/g)) { starts.push(match.index + match[0].length); }
  return (offset: number) => {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) { lo = mid; } else { hi = mid; }
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

/** 1-based line/column for a character offset. */
export function offsetToPosition(
  text: string,
  offset: number
): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}
