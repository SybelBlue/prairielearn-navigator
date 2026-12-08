export interface AnalysisLimits { maxFileLines: number; maxFileSizeKB: number }
export const defaultAnalysisLimits: AnalysisLimits = { maxFileLines: 10_000, maxFileSizeKB: 1024 };
export interface AnalysisLimitViolation { kind: "lines" | "size"; actual: number; limit: number }

export function analysisLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** Byte size is UTF-8; an empty file has one line, as in VS Code. */
export function textLimitViolation(text: string, limits: AnalysisLimits): AnalysisLimitViolation | undefined {
  if (limits.maxFileSizeKB) {
    const size = Buffer.byteLength(text, "utf8");
    if (size > limits.maxFileSizeKB * 1024) { return { kind: "size", actual: size, limit: limits.maxFileSizeKB * 1024 }; }
  }
  if (limits.maxFileLines) {
    let lines = 1;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\r") { if (text[i + 1] === "\n") { i++; } lines++; }
      else if (text[i] === "\n") { lines++; }
      if (lines > limits.maxFileLines) { return { kind: "lines", actual: lines, limit: limits.maxFileLines }; }
    }
  }
}
