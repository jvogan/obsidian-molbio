/** Team canonical stock shares the existing research-note scope policy. */
import { isDefaultScopePath } from "./vault-scope";
import { isInventoryReservedNamespacePath } from "./notebook-inventory";
import { legacyGeneratedFolder, molbioFolder } from "./molbio-folders";

export function isCanonicalInventoryStockPath(path: string, exportRoots?: ReadonlySet<string>): boolean {
  return !isInventoryReservedNamespacePath(path, [legacyGeneratedFolder("Samples"), molbioFolder("Samples")])
    && isDefaultScopePath(path, { exportRoots, excludeShareExports: true });
}
