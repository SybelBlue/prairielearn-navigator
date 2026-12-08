export interface AnalysisLimits { maxFileLines: number; maxFileSizeKB: number }
export const defaultAnalysisLimits: AnalysisLimits = { maxFileLines: 10_000, maxFileSizeKB: 1024 };
export interface AnalysisLimitViolation { kind: "lines" | "size"; actual: number; limit: number }

export function analysisLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** Counts logical line breaks in native regex scans, including across chunks. */
export class LineCounter {
  private lines = 1;
  private previousCR = false;
  constructor(private readonly limit: number) {}

  add(text: string): AnalysisLimitViolation | undefined {
    if (!this.limit || !text.length) { return; }
    const breaks = /\r\n|\r|\n/g;
    if (this.previousCR && text[0] === "\n") { breaks.lastIndex = 1; }
    while (breaks.exec(text)) {
      if (++this.lines > this.limit) { return { kind: "lines", actual: this.lines, limit: this.limit }; }
    }
    this.previousCR = text.endsWith("\r");
  }
}

/** Byte size is UTF-8; an empty file has one line, as in VS Code. */
export function textLimitViolation(text: string, limits: AnalysisLimits): AnalysisLimitViolation | undefined {
  if (limits.maxFileSizeKB) {
    const size = Buffer.byteLength(text, "utf8");
    if (size > limits.maxFileSizeKB * 1024) { return { kind: "size", actual: size, limit: limits.maxFileSizeKB * 1024 }; }
  }
  if (limits.maxFileLines) { return new LineCounter(limits.maxFileLines).add(text); }
}
