/**
 * Maximum complete module output that can be embedded in a durable Markdown
 * report. Larger results need an artifact workflow so report saves stay fast
 * and never silently discard bytes.
 */
export const MAX_COMPLETE_MODULE_REPORT_BYTES = 1024 * 1024;

/** Preserve the complete output or refuse before the caller writes anything. */
export function completeModuleReportOutput(output: string): string {
  if (Buffer.byteLength(output, "utf8") > MAX_COMPLETE_MODULE_REPORT_BYTES) {
    throw new Error("This result exceeds the 1 MiB complete-report output cap. Nothing was saved. Use an artifact export workflow for larger results.");
  }
  return output;
}

/** A longer Markdown fence preserves literal backticks in output unchanged. */
export function fenceModuleOutput(output: string): string {
  let fenceLength = 3;
  for (const match of output.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
  const fence = "`".repeat(fenceLength);
  return `${fence}text\n${output}\n${fence}`;
}
