/** Team canonical stock shares the existing research-note scope policy. */
import { isDefaultScopePath } from "./vault-scope";
import { isInventoryReservedNamespacePath } from "./notebook-inventory";

export function isCanonicalInventoryStockPath(path: string, exportRoots?: ReadonlySet<string>): boolean {
  return !isInventoryReservedNamespacePath(path, ["MolBio Samples"])
    && isDefaultScopePath(path, { exportRoots, excludeShareExports: true });
}
