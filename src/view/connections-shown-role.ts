/**
 * The role the Connections dialog draws, lists and keys a node by. The
 * lineage and similarity engines default notes to plasmid or construct, which
 * can outrank the notebook's own role; stock notes (including construct-deps
 * stock entries) and notebook-typed reports, projects or proteins keep their
 * role in the UI while the model remains unchanged.
 */
function isStockRole(role: string | undefined): boolean {
  const normalized = role?.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return normalized === "stock" || normalized === "inventory" || normalized === "plasmid-stock";
}

export function shownConnectionsRole(
  role: string,
  notebookRole: string | undefined,
  depsRole?: string,
): string {
  if (isStockRole(role) || isStockRole(notebookRole) || isStockRole(depsRole)) return "stock";
  if (role !== "plasmid") return role;
  return notebookRole && notebookRole !== "note" && notebookRole !== "plasmid" ? notebookRole : role;
}
