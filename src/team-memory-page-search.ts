import type { TeamMemoryRow } from "./team-memory-projection";

const searchText = new WeakMap<TeamMemoryRow, readonly string[]>();

function fieldsFor(row: TeamMemoryRow): readonly string[] {
  let fields = searchText.get(row);
  if (!fields) {
    fields = [row.title, row.sourcePath, row.type, row.page?.markdown ?? ""].map((field) => field.toLowerCase());
    searchText.set(row, fields);
  }
  return fields;
}

/** Index the projected text before the list accepts input. New previews replace the rows. */
export function indexTeamMemoryPages(rows: readonly TeamMemoryRow[]): void {
  for (const row of rows) fieldsFor(row);
}

export function searchTeamMemoryPages(rows: TeamMemoryRow[], query: string): TeamMemoryRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((row) => fieldsFor(row).some((field) => field.includes(needle)));
}
