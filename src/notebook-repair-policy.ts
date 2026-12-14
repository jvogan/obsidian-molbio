/** Shared policy for records created by graph/database repair tooling. */

/**
 * Repair-created notes are deliberately incomplete.  They must remain out
 * of active indexes until a user supplies the missing managed fields and
 * explicitly removes the marker.
 */
export function isRepairStubFrontmatter(
  frontmatter: Record<string, unknown> | null | undefined,
): boolean {
  if (!frontmatter) return false;
  for (const [rawKey, value] of Object.entries(frontmatter)) {
    const key = rawKey.trim().toLowerCase().replace(/[\s_]+/g, "-");
    if (key !== "repair-stub" && key !== "repairstub") continue;
    if (value === true || (typeof value === "string" && value.trim().toLowerCase() === "true")) {
      return true;
    }
  }
  return false;
}
