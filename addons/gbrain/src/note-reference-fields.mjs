// Properties that can carry note references. Values still need vault
// resolution or explicit caller semantics; IDs and descriptions stay literal.
// "Update note references to links" rewrites only these keys (and links[].target),
// and the GBrain projection uses the same list to word its plain-path advice.
export const NOTE_REFERENCE_FIELDS = new Set([
  "molbio-parent-notes", "parents", "parent", "molbio-parent-plasmid",
  "molbio-derived-from", "derivedFrom", "derived",
  "molbio-operation-inputs", "molbio-operation-output", "molbio-output-note", "output",
  "entry-parts", "entryParts", "input-parts", "inputParts",
  "output-parts", "outputParts", "child-levels", "childLevels", "child-level", "childLevel",
  "project", "projects", "protocol", "protocols", "plasmid", "target-plasmid",
  "targetPlasmid", "source_path", "source-note", "sourceNote", "sourceLinks",
  "molbio-source-note", "source_note", "source-notes", "molbio-source-notes", "source-links",
  "molbio-child-notes", "children", "child-parts", "output-assemblies", "parent-parts", "parent-levels",
  "inputs", "outputs", "materials", "samples", "evidence", "molbio-evidence",
  "molbio-protein-note", "inventory-stock-notes",
  "molbio-verification-report", "molbio-verification-trace", "built_against", "verifications",
]);
