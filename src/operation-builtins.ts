/** Built-in operation descriptors. Implementation code loads on first execution. */
import { NATIVE_WORKFLOW_OPERATION_NAMES, registerOperation, type RegisterableOperation } from "./operation-registry";

const [
  OP_NOTEBOOK_RELATIONSHIP_CANVAS,
  OP_LINEAGE_CANVAS,
  OP_BASES_CREATE_OR_UPDATE,
  OP_ARTIFACT_REGISTER,
  OP_OPERATION_REPORT_CREATE,
  OP_EXPORT_PACKAGE_MATERIALIZE,
  OP_PPI_NETWORK,
  OP_GO_DAG_SLICE,
  OP_TAXONOMY_TREE,
  OP_CONSTRUCT_DEPS_GRAPH,
  OP_SIMILARITY_GRAPH,
  OP_CODON_CLUSTER_BUILD,
  OP_RESTRICTION_HEATMAP_BUILD,
  OP_PROVENANCE_TIMELINE_BUILD,
  OP_FEATURE_INVENTORY_BUILD,
  OP_NOTEBOOK_CONNECTIONS_BUILD,
  OP_CONNECTIONS_CENTER_BUILD,
  OP_GRAPH_NEIGHBORS,
  OP_SHORTEST_PATH,
  OP_CONTEXT_PACK,
  OP_FIND_CONFLICTS,
  OP_INVENTORY_INDEX_BUILD,
  OP_INVENTORY_ITEM_REGISTER,
  OP_INVENTORY_ITEM_UPDATE,
  OP_INVENTORY_ITEM_LOOKUP,
  OP_INVENTORY_PLASMID_LINKS_BUILD,
  OP_INVENTORY_DRIFT_REPORT_BUILD,
  OP_INVENTORY_BULK_IMPORT,
  OP_INVENTORY_BULK_IMPORT_DRY_RUN,
  OP_SCHEMA_REGISTRY_LIST,
  OP_SCHEMA_PROJECTION_BUILD,
  OP_SCHEMA_REPAIR_REPORT,
  OP_AUDIT_EVENT_BUILD,
  OP_AUDIT_LEDGER_APPEND_PLAN,
  OP_INVENTORY_TRANSACTION_BUILD,
  OP_PROTOCOL_RUN_RECORD_BUILD,
  OP_NOTEBOOK_CELL_BUILD,
  OP_NOTEBOOK_EXPORT_PROFILE_PLAN,
  OP_ELN_CONNECTOR_DRY_RUN,
  OP_GRAPH_REPAIR_PLAN,
  OP_EXCALIDRAW_EMIT_PLASMID,
  OP_EXCALIDRAW_EMIT_GRAPH,
  OP_EXCALIDRAW_EMIT_CONNECTIONS,
  OP_EXCALIDRAW_EMIT_INVENTORY,
  OP_SANKEY_OPERATIONS_BUILD,
  OP_CANVAS_STRATEGY_EMIT,
  OP_GRAPH_RAG_LITE,
  OP_GOLDEN_GATE_CATALOG,
  OP_GOLDEN_GATE_VALIDATE,
  OP_GOLDEN_GATE_ASSEMBLE,
  OP_GOLDEN_GATE_PLAN_OVERVIEW,
  OP_GOLDEN_GATE_CREATE_CONSTRUCT,
  OP_GOLDEN_GATE_DESIGN,
  OP_GOLDEN_GATE_DOMESTICATE,
  OP_GOLDEN_GATE_SPLITSET,
  OP_INVENTORY_QUERY,
  OP_INVENTORY_PROPERTIES_DISCOVER,
  OP_INVENTORY_VIEWS_LIST,
  OP_INVENTORY_VIEW_SAVE,
  OP_INVENTORY_VIEW_DELETE,
] = NATIVE_WORKFLOW_OPERATION_NAMES;

/**
 * Registered write operations use collision-safe output semantics: an
 * omitted/false legacy `overwrite` flag creates an auto-suffixed sibling
 * rather than silently dropping the requested output. Keep this wording in
 * the live schemas so HTTP/MCP callers see the same contract as the writer.
 */
function outputCollisionDescription(noun: string): string {
  return `Overwrite an existing ${noun} in place. Defaults to false; when false or omitted, a collision writes to an auto-suffixed path and returns action="renamed" with the requested path.`;
}

const MAX_OPERATION_CRISPR_GUIDE_RESULTS = 1_000;
const MAX_GOLDEN_GATE_OPERATION_PARTS = 100;
const MAX_GOLDEN_GATE_OPERATION_PART_BASES = 50_000;
const MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES = 200_000;
const MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES = 16;
const MAX_GOLDEN_GATE_OPERATION_FEATURES = 1_000;

const INVENTORY_ITEM_KINDS = [
  "tube",
  "strain",
  "oligo",
  "plasmid-stock",
  "cell-line",
  "antibody",
  "chemical",
  "enzyme",
  "kit",
  "other",
];

const INVENTORY_SCOPE_KINDS = ["all", ...INVENTORY_ITEM_KINDS];

const INVENTORY_STATUSES = [
  "in-stock",
  "low",
  "depleted",
  "archived",
  "lost",
  "needs-review",
];

const INVENTORY_SCOPE_STATUSES = ["all", ...INVENTORY_STATUSES];

const INVENTORY_FILTER_OPERATORS = [
  "contains",
  "equals",
  "is-empty",
  "is-populated",
  "gt",
  "lt",
  "before",
  "after",
];

const INVENTORY_CUSTOM_PROPERTY_VALUE_SCHEMA = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "array", items: { type: "string" } },
  ],
};

const INVENTORY_CUSTOM_PROPERTY_PATCH_VALUE_SCHEMA = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "array", items: { type: "string" } },
    { type: "null" },
  ],
};

const INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA = {
  type: "object",
  properties: {
    header: { type: "string", minLength: 1, description: "Spreadsheet column header name." },
    propertyKey: { type: "string", minLength: 1, description: "Target custom frontmatter property key." },
    type: {
      type: "string",
      enum: ["text", "number", "boolean", "date", "list"],
      description: "Cell coercion type. Defaults to text.",
    },
  },
  required: ["header", "propertyKey"],
};

const INVENTORY_FILTER_PILL_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "Optional filter pill identifier." },
    field: { type: "string", minLength: 1, description: "Built-in field id (such as amount, expiry, freezer) or custom property id prop:<key>." },
    operator: { type: "string", enum: INVENTORY_FILTER_OPERATORS, description: "Structured comparison operator." },
    value: { type: "string", description: "Target value (omitted for is-empty and is-populated)." },
  },
  required: ["field", "operator"],
};

const INVENTORY_COLUMN_CONFIG_SCHEMA = {
  type: "object",
  properties: {
    hiddenBuiltIns: { type: "array", items: { type: "string" } },
    visibleOptionalBuiltIns: { type: "array", items: { type: "string" } },
    visibleCustomKeys: { type: "array", items: { type: "string" } },
    customLabels: { type: "object", additionalProperties: { type: "string" } },
    columnOrder: { type: "array", items: { type: "string" } },
    columnWidths: { type: "object", additionalProperties: { type: "number" } },
    pinnedColumns: { type: "array", items: { type: "string" } },
  },
};

const GOLDEN_GATE_PART_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "Stable part identifier." },
    partId: { type: "string", description: "Alias for id." },
    name: { type: "string", description: "Part label." },
    sequence: { type: "string", maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: "Core part sequence without engineered Golden Gate recognition/spacer flanks. Full DNA IUPAC is accepted; unresolved possible Type IIS sites fail closed." },
    coreSequence: { type: "string", maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: "Alias for sequence; the same full-IUPAC safety rules apply." },
    sourcePath: { type: "string", description: "Optional vault path for the source part note or plasmid note." },
    sourceNoteName: { type: "string", description: "Optional source note display name for graph lineage." },
    sourceRange: {
      type: "object",
      properties: {
        start: { type: "integer", minimum: 1 },
        end: { type: "integer", minimum: 1 },
        strand: { type: "integer", enum: [1, -1], description: "Source orientation. -1 means the supplied core is the reverse complement of this coordinate range." },
      },
      description: "Optional 1-based source range used for this part. start > end records an origin-wrapping circular range.",
    },
    fivePrime: { type: "string", description: "User-facing 5prime overhang, 5' to 3'." },
    fivePrimeOverhang: { type: "string", description: "Alias for fivePrime." },
    threePrime: { type: "string", description: "User-facing 3prime overhang, 5' to 3'." },
    threePrimeOverhang: { type: "string", description: "Alias for threePrime." },
    fusionSiteOwnership: {
      type: "string",
      enum: ["junction", "embedded"],
      description: "Whether the incoming fusion site is wholly junction-owned or overlaps the beginning of this part sequence. A canonical GoldenBraid AATG/ATG CDS repair uses embedded plus fusionSiteOverlapLength=3.",
    },
    fusionSiteOverlapLength: {
      type: "number",
      description: "Explicit count of leading source-core bases already supplied by the incoming fusion site (3 for canonical AATG/ATG). No prefix is inferred or silently trimmed.",
    },
    fusionSiteRepair: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["trim-core-prefix"], description: "Explicit overlap-review action kind." },
        fusionSite: { type: "string", description: "Incoming fusion site; AATG for the canonical GoldenBraid CDS boundary." },
        corePrefix: { type: "string", description: "Reviewed overlapping source prefix; ATG for canonical CDS." },
        trimCorePrefixBases: { type: "number", description: "Number of prefix bases omitted from primer annealing; 3 for canonical CDS." },
        sourceSequenceHash: { type: "string", description: "fnv1a64:<16 lowercase hex> over the complete core after whitespace removal and uppercase normalization. This binds the review to the exact unmodified source sequence." },
      },
      required: ["kind", "fusionSite", "corePrefix", "trimCorePrefixBases", "sourceSequenceHash"],
      description: "Required explicit provenance when a GoldenBraid role core already starts with its incoming fusion-site suffix. Example for AATG + ATG: set ownership=embedded, overlapLength=3, then submit kind=trim-core-prefix, fusionSite=AATG, corePrefix=ATG, trimCorePrefixBases=3, and the normalized-core fnv1a64 hash.",
    },
    preparedDigest: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["type-iis-retained-fragment"] },
        enzyme: { type: "string", description: "Type IIS enzyme that produced the retained backbone fragment." },
        fivePrimeOverhang: { type: "string", description: "Observed incoming sticky end, 5' to 3'." },
        threePrimeOverhang: { type: "string", description: "Observed outgoing sticky end, 5' to 3'." },
        sourceSequenceHash: { type: "string", description: "fnv1a64:<16 lowercase hex> over the exact prepared backbone core." },
      },
      required: ["kind", "enzyme", "fivePrimeOverhang", "threePrimeOverhang", "sourceSequenceHash"],
      description: "Required for role=backbone together with fusionSiteOwnership=embedded and a full incoming-overhang overlap. Binds an already-prepared digest fragment and both physical sticky ends to the exact supplied sequence; omitted or stale proof fails closed.",
    },
    role: { type: "string", description: "Optional GoldenBraid role key: backbone, promoter, 5utr, cds, 3utr, or terminator." },
    level: { type: "string", description: "Optional Golden Gate or GoldenBraid level label for this part." },
    features: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_FEATURES, items: { type: "object" }, description: "Optional feature array relative to the core sequence." },
  },
};

const GOLDEN_GATE_FRAGMENT_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "Fragment label." },
    sequence: { type: "string", maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: "Preview-ready fragment sequence. Provide user-facing overhangs as fivePrimeOverhang/threePrimeOverhang or fivePrime/threePrime." },
    fivePrime: { type: "string", description: "User-facing 5prime overhang, 5' to 3'." },
    fivePrimeOverhang: { type: "string", description: "Alias for fivePrime." },
    threePrime: { type: "string", description: "User-facing 3prime overhang, 5' to 3'." },
    threePrimeOverhang: { type: "string", description: "Alias for threePrime." },
    fusionSiteOwnership: {
      type: "string",
      enum: ["junction", "embedded"],
      description: "Fusion-site ownership returned by the source planner.",
    },
    fusionSiteOverlapLength: { type: "number", description: "Explicit incoming fusion-site/core overlap length." },
    fusionSiteRepair: { type: "object", description: "Explicit sequence-bound overlap repair provenance." },
    preparedDigest: { type: "object", description: "Sequence-bound prepared-digest proof required when this preview fragment has role=backbone." },
    role: { type: "string", description: "Optional role label used in graph and organization metadata." },
    level: { type: "string", description: "Optional level label for this preview fragment. Overrides the shared operation level." },
    features: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_FEATURES, items: { type: "object" }, description: "Optional feature array relative to the fragment sequence." },
  },
  required: ["sequence"],
};

const GOLDEN_GATE_COMMON_SCHEMA = {
  enzyme: { type: "string", description: "Type IIS enzyme name. Defaults to BsaI." },
  overhangLength: { type: "number", description: "Optional overhang length assertion. Must match the selected enzyme metadata." },
  circular: { type: "boolean", description: "Validate the final part back to the first. Defaults to true." },
};


type Implementation = Pick<RegisterableOperation<unknown, unknown>, "execute" | "summarize">;
const implementations = new Map<string, Implementation>();
let implementationModule: Promise<typeof import("./operations")> | undefined;
async function loadImplementation(name: string): Promise<Implementation> {
  const existing = implementations.get(name);
  if (existing) return existing;
  // Retry a failed import instead of permanently poisoning the operation.
  const module = await (implementationModule ??= import("./operations").catch((error) => { implementationModule = undefined; throw error; }));
  const implementation = module.getBuiltInOperationImplementation(name);
  implementations.set(name, implementation);
  return implementation;
}

registerOperation({
  name: "reverse-complement",
  description:
    "Return the reverse complement of a DNA sequence. " +
    "Accepts A, C, G, T, N (case-insensitive).",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      sequence: { type: "string", description: "DNA sequence" },
    },
    required: ["sequence"],
  },
  execute: async (input, app, context) => (await loadImplementation("reverse-complement")).execute(input, app, context),
});

registerOperation({
  name: "translate-sequence",
  description:
    "Translate a DNA sequence to protein using the standard genetic code. " +
    "Optional frame parameter (1, 2, or 3; default 1).",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      sequence: { type: "string", description: "DNA coding sequence" },
      frame: {
        type: "integer",
        enum: [1, 2, 3],
        description: "Reading frame (1, 2, or 3). Default: 1.",
      },
    },
    required: ["sequence"],
  },
  execute: async (input, app, context) => (await loadImplementation("translate-sequence")).execute(input, app, context),
});

registerOperation({
  name: "gc-content",
  description:
    "Calculate the GC content of a raw DNA sequence. Returns `gc` as a " +
    "percentage (0-100) and `length`. Note: GET /plasmids/:name/gc and the " +
    "MCP tool molbio_gc_content return a fraction (0-1) instead.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      sequence: { type: "string", description: "DNA sequence" },
    },
    required: ["sequence"],
  },
  execute: async (input, app, context) => (await loadImplementation("gc-content")).execute(input, app, context),
});

registerOperation({
  name: "restriction-scan",
  description:
    "Scan a raw DNA sequence for restriction enzyme sites. " +
    "Returns all sites from the built-in common Type II enzymes.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      sequence: { type: "string", description: "DNA sequence" },
      topology: {
        type: "string",
        enum: ["circular", "linear"],
        description: "Sequence topology. Default: linear.",
      },
    },
    required: ["sequence"],
  },
  execute: async (input, app, context) => (await loadImplementation("restriction-scan")).execute(input, app, context),
});

registerOperation({
  name: "crispr-guide-scan",
  description:
    "Scan a raw DNA/RNA sequence for ranked local CRISPR guide candidates. " +
    "Supports SpCas9 NGG, Cas13a H-PFS, Cas13d/CasRx no-PFS, and custom Cas9 PAM motifs. " +
    "Supports the local heuristic or the optional CRISPRater (crisprScore-compatible) on-target score. " +
    "Reports input topology, guide strand, sense/antisense label, guide sequence, PAM/PFS coordinates, GC, local seed hits, and warnings.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      sequence: { type: "string", minLength: 1, pattern: "\\S", description: "DNA or RNA sequence to scan" },
      topology: {
        type: "string",
        enum: ["circular", "linear"],
        description: "Sequence topology. Default: linear.",
      },
      profileId: {
        type: "string",
        enum: ["spcas9-ngg", "cas13a-h-pfs", "cas13d-casrx"],
        description: "Built-in CRISPR profile. Default: spcas9-ngg.",
      },
      customPam: {
        type: "string",
        minLength: 1,
        pattern: "\\S",
        description: "Optional custom Cas9 PAM IUPAC motif. Overrides profileId when present.",
      },
      guideLength: {
        type: "integer",
        minimum: 10,
        maximum: 40,
        description: "Custom Cas9 guide length when customPam is present. Default: 20.",
      },
      maxResults: {
        type: "integer",
        minimum: 1,
        maximum: MAX_OPERATION_CRISPR_GUIDE_RESULTS,
        description: "Maximum ranked candidates to return. Default: 50; hard max: 1000.",
      },
      scoringMethod: {
        type: "string",
        enum: ["local", "crisprater"],
        description: "Guide ranking method. Default: local. CRISPRater is available only with the built-in SpCas9 NGG profile.",
      },
    },
    required: ["sequence"],
  },
  execute: async (input, app, context) => (await loadImplementation("crispr-guide-scan")).execute(input, app, context),
});

registerOperation({
  name: "quick-align",
  description:
    "Run a fast Needleman-Wunsch global alignment on two DNA sequences. " +
    "Returns aligned sequences, identity fraction, and alignment score.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      seqA: { type: "string", description: "First DNA sequence" },
      seqB: { type: "string", description: "Second DNA sequence" },
    },
    required: ["seqA", "seqB"],
  },
  execute: async (input, app, context) => (await loadImplementation("quick-align")).execute(input, app, context),
});

registerOperation({
  name: "normalize-doi",
  description:
    "Normalize a DOI string or doi.org URL for citation metadata and literature notes.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      doi: { type: "string", description: "DOI string, DOI URL, or doi: prefixed identifier." },
    },
    required: ["doi"],
  },
  execute: async (input, app, context) => (await loadImplementation("normalize-doi")).execute(input, app, context),
});

registerOperation({
  name: "classify-artifact",
  description:
    "Classify a downloaded file, paper, image, trace, sequence file, notebook, or raw data artifact from filename and MIME type.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      filename: { type: "string", description: "Filename or vault-relative path." },
      mimeType: { type: "string", description: "Optional MIME type." },
    },
    required: ["filename"],
  },
  execute: async (input, app, context) => (await loadImplementation("classify-artifact")).execute(input, app, context),
});

registerOperation({
  name: "build-artifact-inbox",
  description:
    "Classify vault/downloaded files into an artifact inbox and mark items as new, registered, or ignored. Does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      files: { type: "array", items: { type: "object" }, description: "Lightweight file facts with path/name/size/checksum." },
      existingArtifacts: { type: "array", items: { type: "object" }, description: "Existing artifact records to de-duplicate against." },
      existingPaths: { type: "array", items: { type: "string" }, description: "Known artifact paths." },
      existingChecksums: { type: "array", items: { type: "string" }, description: "Known artifact checksums." },
      includeIgnored: { type: "boolean", description: "Include generated/temporary files in the result." },
    },
    required: ["files"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-artifact-inbox")).execute(input, app, context),
});

registerOperation({
  name: "build-crossref-work-url",
  description:
    "Build the Crossref REST API works/{doi} URL for a DOI. Does not fetch network data.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      doi: { type: "string", description: "DOI string or doi.org URL." },
    },
    required: ["doi"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-crossref-work-url")).execute(input, app, context),
});

registerOperation({
  name: "extract-doi-candidates",
  description:
    "Extract DOI candidates from article filenames, downloaded PDF names, URLs, or pasted citation text. Does not fetch network data.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "Filename, path, URL, or citation text to scan." },
    },
    required: ["text"],
  },
  execute: async (input, app, context) => (await loadImplementation("extract-doi-candidates")).execute(input, app, context),
});

registerOperation({
  name: "crossref-work-to-article-note",
  description:
    "Convert a Crossref works/{doi} JSON response into a MolBio article research object and Markdown note. Does not fetch or write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      work: { type: "object", description: "Crossref works/{doi} JSON response or message payload." },
      pdfArtifactPath: { type: "string", description: "Optional local PDF artifact path." },
      pdfName: { type: "string", description: "Optional local PDF display name." },
      createdAt: { type: "string", description: "Optional ISO creation timestamp." },
    },
    required: ["work"],
  },
  execute: async (input, app, context) => (await loadImplementation("crossref-work-to-article-note")).execute(input, app, context),
});

registerOperation({
  name: "build-research-object-note",
  description:
    "Build a plain-Markdown MolBio research-object note for articles, artifacts, materials, samples, protocols, experiments, projects, datasets, results, or ELN sync records. Does not write to the vault.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      object: {
        type: "object",
        description: "Research object payload. Includes kind, title, optional summary, citation, artifacts, links, tags, and body.",
      },
    },
    required: ["object"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-research-object-note")).execute(input, app, context),
});

registerOperation({
  name: "build-ro-crate-metadata",
  description:
    "Build RO-Crate JSON-LD metadata for a project/experiment bundle from MolBio research objects and artifacts. Does not create a zip or write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      root: { type: "object", description: "Root research object for the exported crate." },
      objects: { type: "array", items: { type: "object" }, description: "Optional linked research objects." },
      artifacts: { type: "array", items: { type: "object" }, description: "Optional linked files/artifacts." },
      baseId: { type: "string", description: "Optional base path/id for generated crate entity IDs." },
      datePublished: { type: "string", description: "Optional ISO timestamp for crate publication metadata." },
      pluginVersion: { type: "string", description: "Optional plugin version stamped on the SoftwareApplication provenance entity. Defaults to 'unknown'." },
      includePrivate: { type: "boolean", description: "Include private research objects and artifacts. Defaults to false." },
    },
    required: ["root"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-ro-crate-metadata")).execute(input, app, context),
});

registerOperation({
  name: "build-elabftw-csv",
  description:
    "Build an eLabFTW-compatible CSV import table from MolBio research objects. Does not call eLabFTW or write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      objects: { type: "array", items: { type: "object" }, description: "Research objects to export as CSV rows." },
    },
    required: ["objects"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-elabftw-csv")).execute(input, app, context),
});

registerOperation({
  name: "build-notebook-export-plan",
  description:
    "Plan an RO-Crate-style export from linked MolBio research-object notes and artifact files, including manifest entries and warnings. Does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      root: { description: "Root research object or note path/title/id." },
      notes: { type: "array", items: { type: "object" }, description: "Research-object note facts. Snapshot-backed notes may include complete content, checksum, and strong sha256 revision; materializers verify the revision before copying." },
      files: { type: "array", items: { type: "object" }, description: "Artifact file facts. Snapshot-backed files may include checksum, strong sha256 revision, and captured bytes for exact materialization." },
      baseId: { type: "string", description: "Optional base path/id for generated crate entity IDs." },
      datePublished: { type: "string", description: "Optional ISO timestamp for crate publication metadata." },
      metadataPath: { type: "string", description: "Optional RO-Crate metadata path." },
      includePrivate: { type: "boolean", description: "Include note/file facts marked private." },
    },
    required: ["root", "notes"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-notebook-export-plan")).execute(input, app, context),
});

registerOperation({
  name: "build-notebook-export-package-plan",
  description:
    "Plan a materialized notebook export package with RO-Crate metadata, manifest TSV, research-object note copies, and artifact file copies. Set pandocFriendly to additionally emit references.json (CSL JSON) and a pandoc.yaml defaults file. Does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      root: { description: "Root research object or note path/title/id." },
      notes: { type: "array", items: { type: "object" }, description: "Research-object note facts. Include complete captured content plus checksum/revision when planning a consistent export snapshot." },
      files: { type: "array", items: { type: "object" }, description: "Artifact file facts. Include captured checksum/revision (and bytes for in-process callers) to prevent mixed-revision copies." },
      baseId: { type: "string", description: "Optional base path/id for generated crate entity IDs." },
      datePublished: { type: "string", description: "Optional ISO timestamp for crate publication metadata." },
      metadataPath: { type: "string", description: "Optional RO-Crate metadata path." },
      includePrivate: { type: "boolean", description: "Include note/file facts marked private." },
      packageFolder: { type: "string", description: "Optional package folder for generated output paths." },
      pandocFriendly: { type: "boolean", description: "Emit Pandoc/Zotero passthrough sidecars and post-process note copies. Defaults to false." },
      cslLibrary: { type: "object", description: "Optional citekey -> CSL JSON entry map seeded into references.json." },
      pandocDefaults: { type: "object", description: "Optional allowlisted Pandoc defaults overrides. Unknown/unsafe keys are ignored; bibliography paths must remain package-relative." },
      noteContents: { type: "object", description: "Optional note path -> markdown body map used by the Pandoc post-processor and citation scanner." },
    },
    required: ["root", "notes"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-notebook-export-package-plan")).execute(input, app, context),
});

registerOperation({
  name: OP_NOTEBOOK_RELATIONSHIP_CANVAS,
  description:
    "Build an Obsidian JSON Canvas relationship map for Notebook rows, including sources, reports, traces, artifacts, proteins, evidence, materials, and selected-row connected components. Does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      notes: { type: "array", items: { type: "object" }, description: "Notebook note facts with path, role/state, and relationship arrays." },
      selectedPath: { type: "string", description: "Optional selected note path for focused component export." },
      scope: { type: "string", enum: ["all", "connected-component"], description: "Canvas scope. Defaults to all." },
      includeGroupHeaders: { type: "boolean", description: "Include role group header text nodes." },
    },
    required: ["notes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_NOTEBOOK_RELATIONSHIP_CANVAS)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_NOTEBOOK_RELATIONSHIP_CANVAS)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_LINEAGE_CANVAS,
  description:
    "Build an Obsidian JSON Canvas plasmid lineage map from canonical note paths, parent metadata, and markdown-derived links. Does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      notes: { type: "array", items: { type: "object" }, description: "Lineage note facts with path, name, parents, frontmatter, or content." },
      includeOrphans: { type: "boolean", description: "Include notes without parents or children. Defaults to true." },
    },
    required: ["notes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_LINEAGE_CANVAS)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_LINEAGE_CANVAS)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_BASES_CREATE_OR_UPDATE,
  description:
    "Create or plan starter Obsidian .base files for constructs, review queues, imports/exports, evidence/materials, sequence repair, verification, and lineage repair. Collisions auto-suffix by default; pass overwrite=true to refresh files in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output" },
  inputSchema: {
    type: "object",
    properties: {
      folder: { type: "string", description: "Vault-relative folder for .base files. Defaults to MolBio Bases." },
      write: { type: "boolean", description: "Write files to the vault. Bridge and MCP calls preview unless write is true." },
      overwrite: { type: "boolean", description: outputCollisionDescription(".base file") },
      expectedRevisions: { type: "object", additionalProperties: { type: "string" }, description: "Optional path → sha256 revision map required when overwriting generated Base files." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_BASES_CREATE_OR_UPDATE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_BASES_CREATE_OR_UPDATE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_ARTIFACT_REGISTER,
  description:
    "Build or write a MolBio artifact research-object note for a raw/import/export artifact with path, kind, MIME type, checksum, and source provenance. Note collisions auto-suffix by default; pass overwrite=true to replace in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["notePath"] },
  inputSchema: {
    type: "object",
    properties: {
      artifact: { type: "object", description: "Artifact metadata with name/path/kind/mimeType/checksum." },
      notePath: { type: "string", description: "Optional vault path for the artifact note." },
      write: { type: "boolean", description: "Write the note to the vault. Bridge and MCP calls preview unless write is true." },
      overwrite: { type: "boolean", description: outputCollisionDescription("note") },
      expectedOutputRevision: { type: "string", description: "Strong sha256 revision of notePath required when overwrite=true and the note exists." },
      createdAt: { type: "string", description: "Optional ISO timestamp for the note." },
      source: { type: "string", description: "Optional provenance source label." },
      summary: { type: "string", description: "Optional artifact summary." },
    },
    required: ["artifact"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_ARTIFACT_REGISTER)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_ARTIFACT_REGISTER)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_OPERATION_REPORT_CREATE,
  description:
    "Build or write a durable MolBio operation report note with structured artifact provenance and review metadata. Collisions auto-suffix by default; pass overwrite=true to replace a report in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["path"] },
  inputSchema: {
    type: "object",
    properties: {
      report: { type: "object", description: "Operation report payload. You may also pass report fields at top level." },
      path: { type: "string", description: "Optional vault path to write the report note." },
      write: { type: "boolean", description: "Write the report to the vault. Bridge and MCP calls preview unless write is true." },
      overwrite: { type: "boolean", description: outputCollisionDescription("report") },
      expectedOutputRevision: { type: "string", description: "Strong sha256 revision of path required when overwrite=true and the report exists." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_OPERATION_REPORT_CREATE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_OPERATION_REPORT_CREATE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_EXPORT_PACKAGE_MATERIALIZE,
  description:
    "Preview or write a complete RO-Crate package, including metadata, manifest, note copies, and artifact copies. A write changes the vault by creating the package files and returns the package plan, verified materialized paths, and an empty pendingCopyEntries list. Commit with the previewReceipt from write:false; the receipt binds source revisions, private paths, package options, and warnings, works once, and expires 10 minutes after preview. Generated-file collisions auto-suffix by default; pass overwrite=true to replace in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output" },
  inputSchema: {
    type: "object",
    properties: {
      root: { description: "Root research object or note path/title/id." },
      notes: { type: "array", items: { type: "object" }, description: "Research-object and operation-report note facts, preferably with captured content, checksum, and strong sha256 revision." },
      files: { type: "array", items: { type: "object" }, description: "Artifact file facts with captured checksum/revision; in-process callers may include captured bytes." },
      baseId: { type: "string", description: "Optional base path/id for generated crate entity IDs." },
      datePublished: { type: "string", description: "Optional ISO timestamp for crate publication metadata." },
      metadataPath: { type: "string", description: "Optional RO-Crate metadata path." },
      includePrivate: { type: "boolean", description: "Include note/file facts marked private." },
      packageFolder: { type: "string", description: "Optional package folder for generated output paths." },
      write: { type: "boolean", description: "Write generated metadata and manifest files. Bridge and MCP calls preview unless write is true." },
      previewReceipt: {
        type: "object",
        additionalProperties: false,
        properties: {
          version: { type: "integer", const: 1 },
          kind: { type: "string" },
          token: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Single-use token issued by the preview." },
          fingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
          expiresAt: { type: "string", description: "ISO time when the receipt expires." },
          details: { type: "object", additionalProperties: true },
        },
        required: ["version", "kind", "fingerprint"],
        description: "Receipt returned by the matching write:false preview; required for bridge/MCP writes. Pass it unchanged; it works once and expires 10 minutes after preview.",
      },
      overwrite: { type: "boolean", description: outputCollisionDescription("generated file") },
      expectedRevisions: { type: "object", additionalProperties: { type: "string" }, description: "Optional path → sha256 revision map required for existing generated files when overwrite=true." },
      pandocFriendly: { type: "boolean", description: "Emit Pandoc/Zotero passthrough sidecars (references.json + pandoc.yaml) and post-process note copies. Defaults to false." },
      cslLibrary: { type: "object", description: "Optional citekey → CSL JSON entry map seeded into references.json." },
      pandocDefaults: { type: "object", description: "Optional allowlisted Pandoc defaults overrides. Unknown/unsafe keys are ignored; bibliography paths must remain package-relative." },
      noteContents: { type: "object", description: "Optional note path → markdown body map used by the Pandoc post-processor and citation scanner." },
    },
    required: ["root", "notes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_EXPORT_PACKAGE_MATERIALIZE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_EXPORT_PACKAGE_MATERIALIZE)?.summarize?.({ input, result }),
});

registerOperation({
  name: "build-notebook-evidence-matrix",
  description:
    "Build an ELN evidence matrix summarizing citation, artifact, inventory, link, and sync gaps across research objects. Does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      objects: { type: "array", items: { type: "object" }, description: "Research objects to review." },
    },
    required: ["objects"],
  },
  execute: async (input, app, context) => (await loadImplementation("build-notebook-evidence-matrix")).execute(input, app, context),
});

registerOperation({
  name: OP_PPI_NETWORK,
  description:
    'STRING-DB protein-protein interaction network. Pure: no network calls. ' +
    'mode="url" builds the canonical /api/json/network URL for the supplied query. ' +
    'mode="parse" (default when json is provided) accepts a pre-fetched STRING JSON ' +
    'payload and returns a typed PpiNetwork with nodes, edges, score breakdowns, and warnings.',
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["url", "parse"], description: "Operation mode. Defaults to 'parse' when json is supplied, otherwise 'url'." },
      query: {
        type: "object",
        description: "STRING query: identifier, optional species (NCBI taxon), requiredScore (0-1000), limit, networkType ('functional'|'physical').",
        properties: {
          identifier: { type: "string", minLength: 1, description: "UniProt accession or gene symbol." },
          species: { type: "integer", minimum: 1, description: "Positive NCBI taxon id. Defaults to 9606 (human)." },
          requiredScore: { type: "integer", minimum: 0, maximum: 1_000, description: "Integer confidence cutoff on STRING's 0..1000 scale." },
          limit: { type: "integer", minimum: 0, description: "Maximum number of partners." },
          networkType: { type: "string", enum: ["functional", "physical"], description: "STRING network type." },
        },
        required: ["identifier"],
      },
      json: { description: "Pre-fetched STRING /network JSON payload. Required for mode='parse'." },
    },
    required: ["query"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_PPI_NETWORK)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_PPI_NETWORK)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GO_DAG_SLICE,
  description:
    'Gene Ontology DAG slice helper. Pure: no network calls. ' +
    'mode="terms-url" / "ancestors-url" build QuickGO endpoints for a list of GO IDs. ' +
    'mode="parse-terms" parses a /ontology/go/terms response into typed GoTerm[]. ' +
    'mode="parse-ancestors" parses a /terms/{ids}/ancestors response into a map of ' +
    'id → ancestor list. Agents fetch externally and pipe payloads through "parse-*".',
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["terms-url", "ancestors-url", "parse-terms", "parse-ancestors"],
        description: "Operation mode.",
      },
      ids: {
        type: "array",
        items: { type: "string", pattern: "^(?:[Gg][Oo]:)?[0-9]{7}$" },
        description: "GO term IDs (e.g. ['GO:0006468']). Required for mode='terms-url' or 'ancestors-url'.",
      },
      json: { description: "Pre-fetched QuickGO JSON payload. Required for parse modes." },
    },
    required: ["mode"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GO_DAG_SLICE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GO_DAG_SLICE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_TAXONOMY_TREE,
  description:
    'NCBI taxonomy tree helper. Pure: no network calls. ' +
    'mode="esearch-url" / "efetch-url" build NCBI E-utility URLs for a name lookup or tax-id batch. ' +
    'mode="parse-esearch" parses esearch XML into a tax-id list. ' +
    'mode="parse-efetch" parses efetch XML into TaxonRecord[]. ' +
    'mode="build-tree" assembles TaxonRecord[] into a merged TaxonomyTree, with optional ' +
    'compaction (compact=true) that collapses linear chains while preserving input taxa, the root, and major ranks.',
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["esearch-url", "efetch-url", "parse-esearch", "parse-efetch", "build-tree"],
        description: "Operation mode.",
      },
      name: { type: "string", description: "Organism name. Required for mode='esearch-url'." },
      ids: { type: "array", items: { type: "integer", minimum: 1 }, description: "Positive integer Tax IDs. Required for mode='efetch-url'." },
      xml: { type: "string", description: "Pre-fetched E-utility XML. Required for parse modes." },
      records: { type: "array", items: { type: "object" }, description: "Parsed TaxonRecord[]. Required for mode='build-tree'." },
      compact: { type: "boolean", description: "When mode='build-tree', collapse linear chains. Defaults to false." },
      compactOptions: {
        type: "object",
        description: "Optional compaction options (preserveInputTaxa, preserveRoot, preserveRanks).",
      },
    },
    required: ["mode"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_TAXONOMY_TREE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_TAXONOMY_TREE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_CONSTRUCT_DEPS_GRAPH,
  description:
    "Build a typed construct dependency DAG rooted at a target note. Pure (no network, no vault writes). " +
    "Walks backwards through parent plasmids, cloning operation reports, primers, parts, and external sources " +
    "with cycle detection and a configurable depth cap.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      targetPath: { type: "string", description: "Vault path of the construct note to root the graph at." },
      notes: {
        type: "array",
        items: { type: "object" },
        description: "ConstructDepNote facts (path, title, kind, parents, primersUsed, operationKind, operationInputs, operationOutput, sources).",
      },
      maxDepth: { type: "number", description: "Maximum BFS depth (clamped to 0..100). Defaults to 10." },
    },
    required: ["targetPath", "notes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_CONSTRUCT_DEPS_GRAPH)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_CONSTRUCT_DEPS_GRAPH)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_SIMILARITY_GRAPH,
  description:
    "Build a k-mer Jaccard similarity graph for a list of DNA or protein sequences. Pure (no network). " +
    "Returns nodes (one per input), edges where Jaccard ≥ threshold, and validation warnings. " +
    "Defaults: k=6 for DNA, k=4 for protein; threshold is unitless 0..1.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      sequences: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            sequence: { type: "string" },
          },
          required: ["id", "name", "sequence"],
        },
        description: "Sequences to compare. Each entry contributes one node.",
      },
      type: { type: "string", enum: ["dna", "protein"], description: "Alphabet hint." },
      threshold: { type: "number", description: "Minimum Jaccard similarity to emit an edge (0..1)." },
      kmerSize: { type: "number", description: "Override k-mer size. Default: 6 for DNA, 4 for protein. Clamped to 2..12." },
    },
    required: ["sequences", "type", "threshold"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_SIMILARITY_GRAPH)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_SIMILARITY_GRAPH)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_CODON_CLUSTER_BUILD,
  description:
    "Cluster a set of coding sequences by codon-bias cosine distance using UPGMA. Pure (no network). " +
    "Returns a dendrogram (root + nested children), pairwise distance matrix, per-sequence codon frequency vectors, and warnings. " +
    "Stop codons and ambiguous codons are excluded; pseudocount stabilises near-zero vectors.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      sequences: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            cds: { type: "string" },
          },
          required: ["id", "name", "cds"],
        },
        description: "Coding sequences to cluster. Each entry contributes one leaf in the dendrogram.",
      },
      pseudocount: {
        type: "number",
        description: "Per-codon pseudocount applied before cosine similarity. Defaults to 0.001. Must be >= 0.",
      },
    },
    required: ["sequences"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_CODON_CLUSTER_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_CODON_CLUSTER_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_RESTRICTION_HEATMAP_BUILD,
  description:
    "Build a restriction-enzyme x plasmid cut-count heatmap for a set of plasmids. Pure (no network). " +
    "Returns the count matrix, resolved enzyme/plasmid lists, summary statistics (max counts, unique cutters), and warnings. " +
    "Unknown enzyme names are skipped with a warning; plasmids without sequences are dropped.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      plasmids: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            sequence: { type: "string" },
            circular: { type: "boolean" },
          },
          required: ["name", "sequence"],
        },
        description: "Plasmids to scan. circular defaults to true when omitted.",
      },
      enzymes: {
        type: "array",
        items: { type: "string" },
        description: "Restriction enzyme names. Matched case-insensitively against the bundled enzyme catalog.",
      },
    },
    required: ["plasmids", "enzymes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_RESTRICTION_HEATMAP_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_RESTRICTION_HEATMAP_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_PROVENANCE_TIMELINE_BUILD,
  description:
    "Build a temporal provenance DAG from a list of ProvenanceEvent records, optionally filtered to a target note path. " +
    "Pure (no network, no vault writes). Returns lane-assigned nodes, kind histogram, and warnings (orphan parentChecksums, " +
    "malformed timestamps, etc.).",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      events: {
        type: "array",
        items: { type: "object" },
        description: "ProvenanceEvent records (id, timestamp, kind, notePath, optional checksum/parentChecksum/actor/summary/artifacts/dateOnly/source).",
      },
      targetPath: {
        type: "string",
        description: "Optional vault path of the target note. When set, the result is restricted to ancestors and descendants of events on that path.",
      },
    },
    required: ["events"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_PROVENANCE_TIMELINE_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_PROVENANCE_TIMELINE_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_FEATURE_INVENTORY_BUILD,
  description:
    "Build a flat queryable feature inventory across plasmid notes. Pure (no network, no vault writes). " +
    "Returns one entry per feature (plasmidPath, plasmidName, featureIndex, name, type, start, end, strand, length, color, label) " +
    "plus aggregate counts (countsByPlasmid, countsByType, countsByName) and warnings " +
    "(plasmids with no annotated features, malformed entries, etc.).",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      plasmids: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Vault-relative plasmid note path." },
            plasmid: {
              type: "object",
              description: "Parsed plasmid block (name, length, optional features array).",
              properties: {
                name: { type: "string" },
                length: { type: "number" },
                features: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      type: { type: "string" },
                      start: { type: "number" },
                      end: { type: "number" },
                      strand: { type: "number", enum: [-1, 0, 1] },
                      color: { type: "string" },
                      label: { type: "string" },
                    },
                    required: ["start", "end"],
                  },
                },
              },
              required: ["name", "length"],
            },
          },
          required: ["path", "plasmid"],
        },
        description: "Plasmid notes to scan. Each entry contributes zero or more inventory rows.",
      },
    },
    required: ["plasmids"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_FEATURE_INVENTORY_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_FEATURE_INVENTORY_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_NOTEBOOK_CONNECTIONS_BUILD,
  description:
    "Build a unified connections graph for a target construct, combining lineage, construct deps, " +
    "notebook relationships, similarity, and provenance into one view with per-lens slices. " +
    "Pure (no network, no vault writes). Each input sub-graph is optional; populated lenses contribute " +
    "deduplicated nodes (path-keyed) and faithfully-preserved edges, with BFS depth computed from the target.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      targetPath: {
        type: "string",
        description: "Vault path of the construct note that anchors the connections neighborhood.",
      },
      notebookGraph: {
        type: "object",
        description: "Optional pre-built NotebookGraph (notes, relations, warnings).",
      },
      lineageNotes: {
        type: "array",
        items: { type: "object" },
        description: "Optional pre-built LineageCanvasNote[] (plasmid genealogy facts).",
      },
      constructDeps: {
        type: "object",
        description: "Optional pre-built ConstructDepGraph rooted at targetPath.",
      },
      similarity: {
        type: "object",
        description: "Optional pre-built SimilarityGraph (sequence-level Jaccard).",
      },
      provenance: {
        type: "object",
        description: "Optional pre-built ProvenanceTimeline.",
      },
      maxDepth: {
        type: "number",
        description: "Maximum BFS depth across the combined edge set. Defaults to 3.",
      },
    },
    required: ["targetPath"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_NOTEBOOK_CONNECTIONS_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_NOTEBOOK_CONNECTIONS_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_CONNECTIONS_CENTER_BUILD,
  description:
    "Build a unified connections graph for a target construct by scanning the live vault for " +
    "lineage, construct deps, notebook relationships, and provenance facts. Reads only — no vault " +
    "writes, no network. Returns a deduplicated NotebookConnectionsView with per-lens slices and " +
    "BFS depth from the target. Companion to notebook_connections_build, which is pure (caller " +
    "supplies every sub-graph); use connections_center_build when you only have a target path.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      targetPath: {
        type: "string",
        description: "Vault path of the construct note that anchors the connections neighborhood.",
      },
      maxDepth: {
        type: "number",
        description: "Maximum BFS depth across the combined edge set. Defaults to 3.",
      },
      includeSimilarity: {
        type: "boolean",
        description:
          "Whether to thread the structural-similarity slice into the Similarity lens. "
          + "Defaults to true so MCP/HTTP responses match "
          + "the Connections Center modal output. Set to false as a latency escape hatch "
          + "when only structural edges (lineage/deps/notebook/provenance) are needed.",
      },
    },
    required: ["targetPath"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_CONNECTIONS_CENTER_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_CONNECTIONS_CENTER_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GRAPH_NEIGHBORS,
  description:
    "Return the local neighborhood around a vault note as a JSON graph plus a citations array. " +
    "Built on connections_center_build. Each citation carries the source file and frontmatter key " +
    "that produced the edge, so an LLM can ground answers in concrete references.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Vault path of the focal note." },
      depth: { type: "number", description: "Max BFS hops from the focal note. Defaults to 2." },
      includeSimilarity: {
        type: "boolean",
        description:
          "Whether to thread the structural-similarity slice into the Similarity lens. "
          + "Defaults to true so MCP/HTTP responses match "
          + "the Connections Center modal output. Set to false as a latency escape hatch.",
      },
    },
    required: ["path"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GRAPH_NEIGHBORS)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GRAPH_NEIGHBORS)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_SHORTEST_PATH,
  description:
    "Unweighted BFS over the unified MolBio connections graph. Returns the shortest path between two " +
    "vault notes plus the edges (and their evidence) connecting them. Useful for agent queries like " +
    "'how is plasmid X linked to plasmid Y?' Empty result when no path exists.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "Vault path of the start note." },
      to: { type: "string", description: "Vault path of the end note." },
      includeSimilarity: {
        type: "boolean",
        description:
          "Whether to thread the structural-similarity slice into the unified graph. "
          + "Defaults to true so similarity-only routes "
          + "can surface. Set to false to restrict the search to structural edges only.",
      },
    },
    required: ["from", "to"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_SHORTEST_PATH)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_SHORTEST_PATH)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_CONTEXT_PACK,
  description:
    "Build a consolidated context pack for a vault note: depth-N neighbors, frontmatter projection, " +
    "every evidence citation, inventory linkages, primer binding coordinates, graph paths to neighbors, " +
    "and conflicts adjacent to the target. Designed for agents that want to ground LLM answers in " +
    "concrete vault data without re-querying.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Vault path of the focal note." },
      depth: { type: "number", description: "BFS depth for neighbor inclusion. Defaults to 2." },
      includeSimilarity: {
        type: "boolean",
        description:
          "Whether to thread the structural-similarity slice into the neighbors graph. "
          + "Defaults to true so the context pack matches the "
          + "Connections Center view. Set to false as a latency escape hatch.",
      },
    },
    required: ["path"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_CONTEXT_PACK)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_CONTEXT_PACK)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_FIND_CONFLICTS,
  description:
    "Vault-wide conflict scan. Detects: (a) parent references in molbio-parent-notes that don't " +
    "resolve to a vault file, (b) inventory-stocks ids on plasmid notes that reference missing inventory, " +
    "(c) primer notes whose sequence does not bind on the linked plasmid (forward or reverse complement), " +
    "(d) features whose start/end falls outside the plasmid's declared length (surfaces stale features after " +
    "sequence edits). JSON-only output for agent triage.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {},
  },
  execute: async (input, app, context) => (await loadImplementation(OP_FIND_CONFLICTS)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_FIND_CONFLICTS)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GRAPH_RAG_LITE,
  description:
    "Retrieve structured graph facts in one of five modes — local | lineage | workflow | global | conflicts. " +
    "Returns mode-specific `facts` + `citations` an agent can ground answers on. No LLM bundled; pure retrieval. " +
    "Repeat calls reuse cached graph and conflict indexes.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["local", "lineage", "workflow", "global", "conflicts"],
        description:
          "Retrieval mode. " +
          "'local' = focal note frontmatter + depth-1 typed edges; " +
          "'lineage' = ancestor chain via molbio-parent-notes / molbio-derived-from / body 'Derived from' links (depth-bounded); " +
          "'workflow' = provenance events on the note; " +
          "'global' = vault-wide kinds/recent ops/conflict counts; " +
          "'conflicts' = find_conflicts result sliced by `path`.",
      },
      path: {
        type: "string",
        description: "Vault path of the focal note. Required for local/lineage/workflow/conflicts; optional for global.",
      },
      depth: {
        type: "number",
        description: "Max ancestor hops (lineage mode). Defaults to 5; clamped to [1, 20].",
      },
      limit: {
        type: "number",
        description: "Max items per facet (events, conflicts, neighbors). Defaults to 20; clamped to [1, 200].",
      },
    },
    required: ["mode"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GRAPH_RAG_LITE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GRAPH_RAG_LITE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_CATALOG,
  description:
    "List the in-app Golden Gate Type IIS enzyme catalog, Golden Braid template, and default overhang pool. Read-only.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: { type: "object", properties: {} },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_CATALOG)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_CATALOG)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_VALIDATE,
  description:
    "Validate Golden Gate part overhangs using the same in-app rules: shape, uniqueness, junction compatibility, palindromes, and internal Type IIS sites. Read-only.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_SCHEMA, description: "Ordered Golden Gate parts." },
      ...GOLDEN_GATE_COMMON_SCHEMA,
    },
    required: ["parts"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_VALIDATE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_VALIDATE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_ASSEMBLE,
  description:
    "Assemble a Golden Gate construct preview from ordered parts or preview-ready fragments. Returns the assembled plasmid and junction diagnostics without writing files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_SCHEMA, description: "Ordered Golden Gate parts with core sequence and overhangs." },
      fragments: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_FRAGMENT_SCHEMA, description: "Preview-ready Golden Gate fragments." },
      level: { type: "string", description: "Optional shared level label for parts or preview fragments that do not carry their own level. Custom labels are preserved." },
      ...GOLDEN_GATE_COMMON_SCHEMA,
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_ASSEMBLE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_ASSEMBLE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_PLAN_OVERVIEW,
  description:
    "Build a read-only Golden Gate assembly plan overview with part, junction, primer, domestication, and graph summaries. No vault writes. " +
    "Note: each primer pair's quality.gc is a fraction (0-1), not a percentage.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_SCHEMA, description: "Ordered parts to plan. Missing overhangs are assigned with the in-app design rules." },
      enzyme: GOLDEN_GATE_COMMON_SCHEMA.enzyme,
      mode: { type: "string", enum: ["default", "golden-braid"], description: "Overhang assignment mode. Defaults to default." },
      circular: GOLDEN_GATE_COMMON_SCHEMA.circular,
      preserveExisting: { type: "boolean", description: "Keep caller-provided overhangs when present. Defaults to true." },
      constructName: { type: "string", description: "Predicted construct display name." },
      level: { type: "string", description: "Assembly level label for graph/part metadata. Defaults to custom or alpha for Golden Braid mode." },
      topology: { type: "string", enum: ["circular", "linear"], description: "Predicted construct topology override. Defaults from circular." },
      detectDomestication: { type: "boolean", description: "Has no effect: construct previews always scan parts and fusion junctions for Type IIS sites." },
      primerAnnealLength: { type: "number", description: "Primer annealing length override for generated primer summaries." },
      primerSpacer: { type: "string", description: "Spacer bases to include before Type IIS recognition sequence in primer summaries." },
    },
    required: ["parts"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_PLAN_OVERVIEW)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_PLAN_OVERVIEW)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_CREATE_CONSTRUCT,
  description:
    "Preview or create a plasmid workbench note from a Golden Gate assembly. A write creates one note and returns its path, plasmid summary, junctions, order, enzyme, and validation. First call with write:false, then commit with its previewReceipt within 10 minutes (it works once); acknowledge any returned warnings with acknowledgedWarnings:true.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "previewable",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["outputPath"] },
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", minItems: 1, maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_SCHEMA, description: "Ordered Golden Gate parts with core sequence and overhangs." },
      outputName: { type: "string", description: "Output plasmid display name." },
      outputPath: { type: "string", description: "Explicit vault path for the output note." },
      folder: { type: "string", description: "Output folder when outputPath is omitted." },
      overwrite: { type: "boolean", description: "Set true to replace an existing note at the output path when collision is omitted; an explicit collision policy takes precedence over overwrite." },
      collision: { type: "string", enum: ["skip", "overwrite", "auto-suffix"], description: "Collision behavior; takes precedence over overwrite when set. Defaults to auto-suffix (or overwrite when omitted and overwrite is true)." },
      expectedOutputRevision: { type: "string", description: "Strong sha256 revision of outputPath required when replacing an existing note (collision='overwrite', or overwrite=true with collision omitted)." },
      write: { type: "boolean", description: "Set false to preview without writing. Defaults to true." },
      previewReceipt: {
        type: "object",
        additionalProperties: false,
        properties: {
          version: { type: "integer", const: 1 },
          kind: { type: "string" },
          token: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Single-use token issued by the preview." },
          fingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
          expiresAt: { type: "string", description: "ISO time when the receipt expires." },
          details: { type: "object", additionalProperties: true },
        },
        required: ["version", "kind", "fingerprint"],
        description: "Receipt returned by the matching write:false preview; required for bridge/MCP writes. Pass it unchanged; it works once and expires 10 minutes after preview.",
      },
      acknowledgedWarnings: { type: "boolean", description: "Set true after reviewing all warnings returned by the same preview receipt." },
      returnNote: { type: "boolean", description: "Include generated markdown in the response. Defaults to false." },
      level: { type: "string", description: "Optional shared level label to record on parts that do not carry their own level. Custom labels are preserved." },
      ...GOLDEN_GATE_COMMON_SCHEMA,
    },
    required: ["parts"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_CREATE_CONSTRUCT)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_CREATE_CONSTRUCT)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_DESIGN,
  description:
    "Assign or preserve Golden Gate overhangs for ordered parts and optionally return preview-ready assembly fragments. Read-only.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_SCHEMA, description: "Ordered parts to design." },
      enzyme: GOLDEN_GATE_COMMON_SCHEMA.enzyme,
      mode: { type: "string", enum: ["default", "golden-braid"], description: "Overhang assignment mode. Defaults to default." },
      level: { type: "string", description: "Optional shared level label to apply to parts that do not carry their own level. Custom labels are preserved." },
      circular: GOLDEN_GATE_COMMON_SCHEMA.circular,
      preserveExisting: { type: "boolean", description: "Keep caller-provided overhangs when present. Defaults to true." },
      includeAssemblyFragments: { type: "boolean", description: "Return preview-ready fragments for the in-app assembly engine." },
    },
    required: ["parts"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_DESIGN)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_DESIGN)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_DOMESTICATE,
  description:
    "Scan sequences for internal Type IIS sites that must be domesticated before Golden Gate assembly. Read-only.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      enzyme: { type: "string", description: "Single Type IIS enzyme. Defaults to BsaI." },
      enzymes: { type: "array", maxItems: MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES, items: { type: "string" }, description: `Optional list of Type IIS enzymes to scan. Max ${MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES}.` },
      sequence: { type: "string", maxLength: MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES, description: `Single full-IUPAC DNA sequence to scan. Possible sites involving ambiguity are returned separately and block readiness. Max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp.` },
      features: GOLDEN_GATE_PART_SCHEMA.properties.features,
      includeMutatedSequences: {
        type: "boolean",
        description: "Return full mutatedSequence strings in proposals. Defaults to false so large scans return compact summaries.",
      },
      sequences: {
        type: "array",
        maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS,
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            features: GOLDEN_GATE_PART_SCHEMA.properties.features,
            sequence: { type: "string", maxLength: MAX_GOLDEN_GATE_OPERATION_PART_BASES, description: "Full-IUPAC DNA; possible ambiguity-resolved sites are reported without mutation proposals." },
          },
          required: ["sequence"],
        },
        description: `Named DNA sequences to scan. Max ${MAX_GOLDEN_GATE_OPERATION_PARTS} sequences, ${MAX_GOLDEN_GATE_OPERATION_PART_BASES} bp each, ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp total.`,
      },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_DOMESTICATE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_DOMESTICATE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_GOLDEN_GATE_SPLITSET,
  description:
    "Build an ordered Golden Gate split set by assigning compatible overhangs, including optional Golden Braid labels. Read-only.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", maxItems: MAX_GOLDEN_GATE_OPERATION_PARTS, items: GOLDEN_GATE_PART_SCHEMA, description: "Ordered parts to assign." },
      sequence: { type: "string", maxLength: MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES, description: `Sequence to split into a Golden Gate-compatible SplitSet. Max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp.` },
      fragmentCount: { type: "number", minimum: 1, maximum: MAX_GOLDEN_GATE_OPERATION_PARTS, description: "Number of fragments to design when sequence is provided." },
      maxFragments: { type: "number", minimum: 1, maximum: MAX_GOLDEN_GATE_OPERATION_PARTS, description: "Maximum allowed SplitSet fragment count. Engine default is 20; operation ceiling is 100." },
      enzyme: GOLDEN_GATE_COMMON_SCHEMA.enzyme,
      mode: { type: "string", enum: ["default", "golden-braid"], description: "Overhang assignment mode. Defaults to default." },
      level: { type: "string", description: "Optional shared level label to apply to designed parts or sequence-derived SplitSet fragments. Custom labels are preserved." },
      circular: GOLDEN_GATE_COMMON_SCHEMA.circular,
      preserveExisting: { type: "boolean", description: "Keep caller-provided overhangs when present. Defaults to true." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GOLDEN_GATE_SPLITSET)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_GOLDEN_GATE_SPLITSET)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_INDEX_BUILD,
  description:
    "Build a queryable inventory index from molbio-kind: inventory note candidates. Pure (no network, no vault writes). " +
    "Returns parsed InventoryItem[] (id, name, kind, status, location, concentration/amount/expiry, derivativeOf, plasmidPath, tags) " +
    "plus countsByKind, countsByStatus, needsRestock (low/depleted), expired (past today), and warnings.",
  httpMethod: "POST",
  requiresWrites: false,
  validationMaxNodes: 500_000,
  inputSchema: {
    type: "object",
    properties: {
      candidates: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Vault-relative inventory note path." },
            frontmatter: {
              type: "object",
              description: "Parsed frontmatter (loose typing — id/name/kind/status/location/etc).",
            },
          },
          required: ["path"],
        },
        description: "Inventory note candidates filtered to molbio-kind: inventory.",
      },
      now: {
        type: "number",
        description: "Optional reference epoch (ms) used to determine expiry. Defaults to Date.now().",
      },
    },
    required: ["candidates"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_INDEX_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_INDEX_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_ITEM_REGISTER,
  description:
    "Build the markdown body for a new inventory item note (does NOT write to the vault — caller writes via Obsidian APIs). " +
    "Checks current vault barcode and well claims. Returns the parsed InventoryItem, suggested vault path, validation result " +
    "(errors / warnings), and markdown. Save through inventory_bulk_import to check claims again at commit.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Stable identifier (typically the basename without .md)." },
      name: { type: "string", description: "Human-readable display name." },
      kind: {
        type: "string",
        enum: [
          "tube",
          "strain",
          "oligo",
          "plasmid-stock",
          "cell-line",
          "antibody",
          "chemical",
          "enzyme",
          "kit",
          "other",
        ],
        description: "Inventory item kind. Defaults to other.",
      },
      status: {
        type: "string",
        enum: ["in-stock", "low", "depleted", "archived", "lost", "needs-review"],
        description: "Inventory status. Defaults to in-stock.",
      },
      location: {
        type: "object",
        description: "Structured location (freezer/shelf/box/well/notes).",
      },
      concentration: { type: "string", description: "e.g., \"100 ng/uL\"." },
      sequence: { type: "string", description: "Oligo or stored material sequence." },
      barcode: { type: "string", description: "Barcode printed on this tube; checked against current stock." },
      amount: { type: "string", description: "Volume or amount remaining." },
      expiry: { type: "string", description: "Expiry date (YYYY-MM-DD)." },
      vendor: { type: "string", description: "Supplier or vendor name." },
      catalog: { type: "string", description: "Vendor catalog or SKU number." },
      lot: { type: "string", description: "Manufacturer or in-house lot number." },
      owner: { type: "string", description: "Responsible person or custodian." },
      biosafety: { type: "string", description: "Biosafety level or hazard classification." },
      storageTemp: { type: "string", description: "Storage temperature (e.g., \"-80°C\")." },
      receivedAt: { type: "string", description: "Date received (YYYY-MM-DD)." },
      openedAt: { type: "string", description: "Date opened (YYYY-MM-DD)." },
      freezeThawCount: { type: "integer", minimum: 0, description: "Recorded freeze-thaw cycle count." },
      initialAmount: { type: "string", description: "Baseline initial amount for low-stock policy checks." },
      reorderThresholdAmount: { type: "string", description: "Absolute amount threshold for low-stock status." },
      reorderThresholdPercent: { type: "number", minimum: 0, maximum: 1, description: "Fraction (0..1) of initialAmount for low-stock threshold." },
      reorderTargetAmount: { type: "string", description: "Target restock amount." },
      notes: { type: "string", description: "Free-form notes / source / lot / supplier." },
      tags: { type: "array", items: { type: "string" }, description: "Tags for search." },
      plasmidPath: { type: "string", description: "Vault path of the linked plasmid (kind plasmid-stock only)." },
      derivativeOf: { type: "string", description: "Parent item id or path." },
      customProperties: {
        type: "object",
        additionalProperties: INVENTORY_CUSTOM_PROPERTY_VALUE_SCHEMA,
        description: "Optional user-defined frontmatter properties (string, number, boolean, or string list). Reserved, managed, prototype, and privacy keys are rejected.",
      },
      path: { type: "string", description: "Optional vault path; defaults to Inventory/{id}.md, with a stable digest suffix when the id requires filename sanitization." },
      createdAt: { type: "integer", minimum: 0, description: "Optional non-negative createdAt epoch ms; defaults to now." },
    },
    required: ["id", "name"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_ITEM_REGISTER)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_ITEM_REGISTER)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_ITEM_UPDATE,
  description:
    "Build a preservation-aware update for an existing inventory source note. Requires complete source markdown and a " +
    "strong expectedRevision, then edits only managed fields while preserving unknown frontmatter/comments/body. " +
    "Checks current vault barcode and well claims; save through inventory_bulk_import to check again at commit. Use inventory_item_register for a new draft. " +
    "createdAt is always preserved.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      existing: { type: "object", description: "Existing parsed InventoryItem." },
      patch: { type: "object", description: "Partial InventoryItem patch (any fields, plus optional customProperties)." },
      customProperties: {
        type: "object",
        additionalProperties: INVENTORY_CUSTOM_PROPERTY_PATCH_VALUE_SCHEMA,
        description: "Optional custom frontmatter property updates (set a key to null to remove it). Reserved, managed, prototype, and privacy keys are rejected.",
      },
      now: { type: "integer", minimum: 0, description: "Optional override epoch (ms) for updatedAt. Defaults to Date.now()." },
      source: { type: "string", description: "Required complete current markdown source; unknown frontmatter/comments/body are preserved." },
      expectedRevision: { type: "string", description: "Required strong sha256 revision for the complete source note." },
    },
    required: ["existing", "patch", "source", "expectedRevision"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_ITEM_UPDATE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_ITEM_UPDATE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_ITEM_LOOKUP,
  description:
    "Filter a list of InventoryItem records by id, name (case-insensitive substring), kind, status, location substring, or tag. " +
    "Pure (no network, no vault writes). Returns the matched subset and matchCount.",
  httpMethod: "POST",
  requiresWrites: false,
  validationMaxNodes: 500_000,
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object" },
        description: "Inventory items previously produced by inventory_index_build.",
      },
      query: {
        type: "object",
        description: "Lookup query (id / nameContains / kind / locationContains / tag / status).",
      },
    },
    required: ["items", "query"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_ITEM_LOOKUP)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_ITEM_LOOKUP)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_PLASMID_LINKS_BUILD,
  description:
    "Group inventory items by plasmidPath to surface which plasmid notes have which physical stocks. " +
    "Pure (no network, no vault writes). Returns PlasmidStockLink[] (one per linked plasmid path) plus " +
    "linkCount and stockCount aggregates. Items without plasmidPath are skipped.",
  httpMethod: "POST",
  requiresWrites: false,
  validationMaxNodes: 500_000,
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object" },
        description: "Inventory items previously produced by inventory_index_build.",
      },
    },
    required: ["items"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_PLASMID_LINKS_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_PLASMID_LINKS_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_DRIFT_REPORT_BUILD,
  description:
    "Build a three-way drift report between inventory items and plasmid notes. Pure (no network, no vault writes). " +
    "Returns brokenPlasmidLinks (items pointing at unknown plasmid paths), orphanedPlasmidStocks (kind=plasmid-stock " +
    "items missing plasmidPath), unmatchedFrontmatterStocks (plasmid notes whose inventory-stocks frontmatter " +
    "references unknown item ids), and missingReverseLinks (valid forward links absent from the target backlink list), " +
    "plus per-bucket counts.",
  httpMethod: "POST",
  requiresWrites: false,
  validationMaxNodes: 500_000,
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object" },
        description: "Inventory items previously produced by inventory_index_build.",
      },
      plasmidNotes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Vault-relative plasmid note path." },
            frontmatter: {
              type: "object",
              description: "Parsed frontmatter (loose typing — engine reads inventory-stocks / inventoryStocks / inventory_stocks).",
            },
          },
          required: ["path"],
        },
        description: "Plasmid note candidates (path + parsed frontmatter).",
      },
    },
    required: ["items", "plasmidNotes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_DRIFT_REPORT_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_DRIFT_REPORT_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_BULK_IMPORT,
  description:
    "Preview or bulk-import inventory items from CSV or TSV text. Auto-detects the delimiter and column mapping " +
    "(name/kind/status/freezer/etc; tolerant of common Excel header naming). When dryRun is true, no writes " +
    "occur and the report's created[] describes the planned writes. A commit writes one InventoryItem note per " +
    "accepted row to the configured folder (default: \"Inventory\") and returns a BulkImportReport with total, " +
    "created[], skipped[], errors[], dryRun, commitStatus, and (when rollback runs) recoveryManifest. Commit with the previewReceipt from dryRun:true; it binds the input, options, generated time, and inventory source revisions, works once, and expires 10 minutes after preview.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "dry-run-previewable",
  outputRevisionPolicy: { mode: "output" },
  validationMaxNodes: 500_000,
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "CSV or TSV text. Header row required." },
      mapping: {
        type: "object",
        description:
          "Optional explicit column mapping (header names) overriding auto-detection. Keys: kind, name, id, status, amount, unit, concentration, sequence, freezer, shelf, box, well, locationNotes, expiry, notes, tags, links, vendor, catalog, lot, barcode, receivedAt, openedAt, owner, biosafety, storageTemp, freezeThawCount, plasmidPath, derivativeOf, initialAmount, reorderThresholdAmount, reorderThresholdPercent, reorderTargetAmount.",
      },
      customColumns: {
        type: "array",
        maxItems: 100,
        items: INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA,
        description: "Optional spreadsheet columns mapped to custom frontmatter properties. Explicit type defaults to text. Bound to the preview receipt.",
      },
      savedMappingId: {
        type: "string",
        minLength: 1,
        description: "Optional saved import mapping preset ID from plugin settings; applied as defaults before explicit mapping and customColumns overrides.",
      },
      dryRun: { type: "boolean", description: "Preview without writing. Defaults to false." },
      overwrite: { type: "boolean", description: "Overwrite existing notes at the target paths. Defaults to false (collisions skipped)." },
      folder: { type: "string", description: "Folder for new inventory notes. Defaults to \"Inventory\"." },
      now: { type: "integer", minimum: 0, description: "Optional reference epoch (ms) for createdAt. Defaults to Date.now()." },
      csvLoadedAt: { type: "integer", minimum: 0, description: "Epoch-ms timestamp captured when the CSV was loaded; used to detect external edits before overwrite." },
      onConflict: { type: "string", enum: ["skip", "overwrite", "merge"], description: "Policy when an existing target changed after csvLoadedAt: skip (default), overwrite, or merge. merge behaves the same as skip." },
      clearFieldsByRow: { type: "object", additionalProperties: { type: "array", items: { type: "string" } }, description: "Explicit clears for blank mapped cells, keyed by CSV row number starting at 2; pass the transaction draft value for a single-row save. Bound to the preview receipt." },
      transactionsByRow: { type: "object", additionalProperties: { type: "object" }, description: "Transaction drafts keyed by CSV row number starting at 2; pass the transaction builder value unchanged in preview and commit to save its exact kind, actor and time in lot history." },
      expectedRevisions: { type: "object", additionalProperties: { type: "string" }, description: "Optional path → sha256 revision map required when overwrite=true targets existing inventory notes." },
      expectedRevision: { type: "string", description: "Optional strong sha256 revision applied to an existing target when no path-specific revision is supplied." },
      approvedInputSha256: { type: "string", description: "Strong SHA-256 revision returned by dry-run; commit is refused if input bytes differ." },
      previewReceipt: {
        type: "object",
        additionalProperties: false,
        properties: {
          version: { type: "integer", const: 1 },
          kind: { type: "string" },
          token: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Single-use token issued by the preview." },
          fingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
          expiresAt: { type: "string", description: "ISO time when the receipt expires." },
          details: { type: "object", additionalProperties: true, properties: { now: { type: "integer", minimum: 0 } } },
        },
        required: ["version", "kind", "fingerprint"],
        description: "Receipt returned by dryRun:true; required before bridge/MCP import commits. Pass it unchanged; it works once and expires 10 minutes after preview.",
      },
      commitMode: { type: "string", enum: ["atomic", "best-effort"], description: "Atomic requires every row and conflict to pass preflight checks, then commits the batch and attempts rollback on failure (returning commitStatus 'rolled-back' or 'partially-rolled-back' if recovery cannot safely undo a newly created or externally modified file); inspect commitStatus and recoveryManifest before retrying. Best-effort commits each valid row independently." },
    },
    required: ["text"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_BULK_IMPORT)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_BULK_IMPORT)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_BULK_IMPORT_DRY_RUN,
  description:
    "Preview a CSV/TSV inventory import without writing. Returns the same BulkImportReport as " +
    "inventory_bulk_import (total/created/skipped/errors/dryRun) but never touches the vault.",
  httpMethod: "POST",
  requiresWrites: false,
  validationMaxNodes: 500_000,
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "CSV or TSV text. Header row required." },
      mapping: {
        type: "object",
        description:
          "Optional explicit column mapping (header names) overriding auto-detection. Keys: kind, name, id, status, amount, unit, concentration, sequence, freezer, shelf, box, well, locationNotes, expiry, notes, tags, links, vendor, catalog, lot, barcode, receivedAt, openedAt, owner, biosafety, storageTemp, freezeThawCount, plasmidPath, derivativeOf, initialAmount, reorderThresholdAmount, reorderThresholdPercent, reorderTargetAmount.",
      },
      customColumns: {
        type: "array",
        maxItems: 100,
        items: INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA,
        description: "Optional spreadsheet columns mapped to custom frontmatter properties. Explicit type defaults to text.",
      },
      savedMappingId: {
        type: "string",
        minLength: 1,
        description: "Optional saved import mapping preset ID from plugin settings; applied as defaults before explicit mapping and customColumns overrides.",
      },
      folder: { type: "string", description: "Folder used for the preview path. Defaults to \"Inventory\"." },
      now: { type: "integer", minimum: 0, description: "Optional reference epoch (ms) for createdAt. Defaults to Date.now()." },
    },
    required: ["text"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_BULK_IMPORT_DRY_RUN)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_BULK_IMPORT_DRY_RUN)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_SCHEMA_REGISTRY_LIST,
  description: "List the versioned MolBio metadata schema registry used for Obsidian Properties/Bases, graph extraction, ELN records, and agent repair suggestions.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: { type: "object", properties: {} },
  execute: async (input, app, context) => (await loadImplementation(OP_SCHEMA_REGISTRY_LIST)).execute(input, app, context),
});

registerOperation({
  name: OP_SCHEMA_PROJECTION_BUILD,
  description: "Build canonical MolBio schema/Bases projection fields for a note frontmatter object. Pure and read-only.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      frontmatter: { type: "object" },
      profile: { type: "string", enum: ["minimal", "bases", "eln", "agent"] },
    },
    required: ["frontmatter"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_SCHEMA_PROJECTION_BUILD)).execute(input, app, context),
});

registerOperation({
  name: OP_SCHEMA_REPAIR_REPORT,
  description: "Inspect note frontmatter against the MolBio schema registry and return missing fields, alias canonicalization suggestions, stale schema versions, and deterministic patches.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: { type: "object", properties: { notes: { type: "array", items: { type: "object" } } }, required: ["notes"] },
  execute: async (input, app, context) => (await loadImplementation(OP_SCHEMA_REPAIR_REPORT)).execute(input, app, context),
});

registerOperation({
  name: OP_AUDIT_EVENT_BUILD,
  description: "Build an append-only MolBio audit ledger JSONL event with actor/client/tool envelope, input/output IDs, hashes, and provenance-timeline projection.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string" },
      timestamp: { type: "string" },
      targetPath: { type: "string" },
      actor: { type: "object" },
      summary: { type: "string" },
      inputIds: { type: "array", items: { type: "string" } },
      outputIds: { type: "array", items: { type: "string" } },
      artifacts: { type: "array", items: { type: "string" } },
      parameters: { type: "object" },
      before: { type: "object" },
      after: { type: "object" },
      requestId: { type: "string" },
      approvalState: { type: "string", enum: ["not-required", "proposed", "approved", "rejected", "applied"] },
    },
    required: ["action"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_AUDIT_EVENT_BUILD)).execute(input, app, context),
});

registerOperation({
  name: OP_AUDIT_LEDGER_APPEND_PLAN,
  description: "Append-plan a MolBio audit event onto JSONL ledger text, adding ledgerSequence and previousEventHash for tamper-evident local audit chains. Pure; caller writes the returned ledgerText if desired.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      ledgerText: { type: "string", description: "Existing audit JSONL text. Empty string starts a new ledger." },
      event: { type: "object", description: "Audit event input accepted by audit_event_build." },
      strict: { type: "boolean", description: "Has no effect: append is always rejected when the existing ledger has parse or hash warnings." },
    },
    required: ["event"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_AUDIT_LEDGER_APPEND_PLAN)).execute(input, app, context),
});

registerOperation({
  name: OP_INVENTORY_TRANSACTION_BUILD,
  description: "Draft an inventory transaction and return the updated item plus transaction-note markdown after checking current vault barcode and well claims. Read the source stock first and supply expectedRevision. Save through inventory_bulk_import with the returned expectedRevisions, clearFieldsByRow and transactionsByRow to refuse stale drafts, preserve explicit clears and record the exact lot history at commit.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      item: { type: "object" },
      expectedRevision: { type: "string", description: "Full-note revision from reading the source stock; stale or missing revisions refuse. Pass returned expectedRevisions unchanged when saving through inventory_bulk_import." },
      transaction: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["created", "restocked", "adjusted", "reconciled", "merged", "freeze-cycle", "transferred", "moved", "reserved", "released", "aliquoted", "used", "depleted", "disposed", "thawed", "status-change", "note"] },
          timestamp: { type: "string" },
          actor: { type: "string" },
          amountDelta: { type: "string" },
          remainingAmount: { type: "string" },
          fromLocation: { type: "object" },
          toLocation: { type: "object" },
          status: { type: "string", enum: ["in-stock", "low", "depleted", "archived", "lost", "needs-review"] },
          sourceItemIds: { type: "array", items: { type: "string" }, description: "Stable ids of every source consumed by a merge, including the current item id." },
          sourcePaths: { type: "array", items: { type: "string" }, description: "Vault-relative paths of every source consumed by a merge." },
          outputItemId: { type: "string" },
          outputPath: { type: "string" },
          reason: { type: "string" },
          note: { type: "string" },
          protocolRun: { type: "string" },
          lot: { type: "string" },
          barcode: { type: "string" },
        },
        required: ["kind"],
      },
      now: { type: "string" },
    },
    required: ["item", "transaction", "expectedRevision"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_TRANSACTION_BUILD)).execute(input, app, context),
});

registerOperation({
  name: OP_PROTOCOL_RUN_RECORD_BUILD,
  description: "Build version-pinned protocol and optional protocol-run notebook records with protocol hash, materials, inputs, outputs, parameters, observations, and result sections. Pure; does not write files.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      protocol: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          version: { type: "string" },
          body: { type: "string" },
          source: { type: "string" },
          authors: { type: "array", items: { type: "string" } },
          materials: { type: "array", items: { type: "string" } },
          parameters: { type: "object" },
          createdAt: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["id", "title", "version", "body"],
      },
      run: {
        type: "object",
        properties: {
          runId: { type: "string" },
          title: { type: "string" },
          status: { type: "string", enum: ["planned", "running", "complete", "failed", "review"] },
          date: { type: "string" },
          actor: { type: "string" },
          materials: { type: "array", items: { type: "string" } },
          inputs: { type: "array", items: { type: "string" } },
          outputs: { type: "array", items: { type: "string" } },
          parameters: { type: "object" },
          observations: { type: "string" },
          result: { type: "string" },
          deviations: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    },
    required: ["protocol"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_PROTOCOL_RUN_RECORD_BUILD)).execute(input, app, context),
});

registerOperation({
  name: OP_NOTEBOOK_CELL_BUILD,
  description: "Build a typed MolBio notebook cell: markdown, plasmid, sequence, operation, table, warning, or code, or an ELN record cell: sample, material, inventory-transaction, protocol-step, citation, artifact, verification, dataset, or result.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["markdown", "plasmid", "sequence", "operation", "table", "warning", "code", "sample", "material", "inventory-transaction", "protocol-step", "citation", "artifact", "verification", "dataset", "result"],
      },
      title: { type: "string" },
      payload: { description: "String body or JSON payload for the cell." },
      language: { type: "string", description: "Optional code-fence language override." },
      metadata: { type: "object", description: "Optional cell metadata object." },
    },
    required: ["kind", "payload"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_NOTEBOOK_CELL_BUILD)).execute(input, app, context),
});

registerOperation({
  name: OP_NOTEBOOK_EXPORT_PROFILE_PLAN,
  description: "Build explicit RO-Crate/.eln/ISA/BioCompute export profile artifacts from an existing notebook export plan. Pure; returns profile entries and warnings without writing or zipping.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      plan: { type: "object", description: "NotebookExportPlan returned by build-notebook-export-plan." },
      profiles: { type: "array", items: { type: "string", enum: ["ro-crate", "eln", "isa-json", "isa-tab", "biocompute"] } },
      packageFolder: { type: "string" },
      generatedAt: { type: "string" },
      biocomputeRuns: { type: "array", items: { type: "object" } },
    },
    required: ["plan"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_NOTEBOOK_EXPORT_PROFILE_PLAN)).execute(input, app, context),
});

registerOperation({
  name: OP_ELN_CONNECTOR_DRY_RUN,
  description: "Build a dry-run plan for handing MolBio objects/export profiles to eLabFTW, openBIS, protocols.io, Notion, or RSpace. Pure; no network calls.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      provider: { type: "string", enum: ["elabftw", "openbis", "protocols.io", "notion", "rspace"] },
      mode: { type: "string", enum: ["export", "import", "sync"] },
      objects: { type: "array", items: { type: "object" } },
      exportProfilePlan: { type: "object" },
      remoteBaseUrl: { type: "string" },
      actor: { type: "string" },
      requestedAt: { type: "string" },
    },
    required: ["provider"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_ELN_CONNECTOR_DRY_RUN)).execute(input, app, context),
});

registerOperation({
  name: OP_GRAPH_REPAIR_PLAN,
  description: "Build a reviewable graph/schema repair plan from schema repair issues, missing graph links, and non-canonical relation keys. Pure; returns note changes and draft notes without writing.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      notes: { type: "array", items: { type: "object" }, description: "Optional note facts used to compute a schema repair report." },
      schemaReport: { type: "object", description: "Optional precomputed schema_repair_report output." },
      missingLinks: { type: "array", items: { type: "object" }, description: "Missing graph links to convert into repair actions." },
      relationDrifts: { type: "array", items: { type: "object" }, description: "Non-canonical relation-key entries to normalize." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_GRAPH_REPAIR_PLAN)).execute(input, app, context),
});

function sceneWriteProperties() {
  return {
    folder: { type: "string", description: "Optional folder for the default-path emission (ignored when outputPath is set)." },
    write: { type: "boolean", description: "Write the scene to the vault. Bridge and MCP calls preview unless write is true." },
    overwrite: { type: "boolean", description: outputCollisionDescription("scene file") },
    expectedOutputRevision: { type: "string", description: "Strong sha256 revision of outputPath required when overwrite=true and the scene exists." },
  };
}

registerOperation({
  name: OP_EXCALIDRAW_EMIT_PLASMID,
  description:
    "Emit an Excalidraw scene for a plasmid construct as either an Obsidian-Excalidraw " +
    ".excalidraw.md note (default; participates in graph view + search) or a vanilla " +
    ".excalidraw JSON file. Caller supplies the parsed plasmid (name/length/topology/features); " +
    "the engine renders the backbone + each feature with biology-aware colouring. " +
    "Collisions auto-suffix by default; pass overwrite=true to replace in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["outputPath"] },
  inputSchema: {
    type: "object",
    properties: {
      plasmid: {
        type: "object",
        description: "Parsed plasmid: { name, length, topology?: 'circular'|'linear', features?: [{name, type, start, end, strand?}] }.",
        properties: {
          name: { type: "string" },
          length: { type: "number" },
          topology: { type: "string", enum: ["circular", "linear"] },
          features: { type: "array", items: { type: "object" } },
        },
        required: ["name", "length"],
      },
      output: {
        type: "string",
        enum: ["obsidian", "raw"],
        description: "'obsidian' (default) writes a .excalidraw.md note; 'raw' writes a vanilla .excalidraw JSON file.",
      },
      outputPath: { type: "string", description: "Optional explicit vault path. Defaults to '<safe-name>.excalidraw.md' (or .excalidraw)." },
      ...sceneWriteProperties(),
    },
    required: ["plasmid"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_EXCALIDRAW_EMIT_PLASMID)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_EXCALIDRAW_EMIT_PLASMID)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_EXCALIDRAW_EMIT_GRAPH,
  description:
    "Emit a node-link graph as an Excalidraw scene. Pure layout (circular layout when nodes lack x/y; " +
    "honours explicit coordinates when present). Edges become bound arrows with optional labels. " +
    "Use this for agent-built ad-hoc scenes where the four shape-specific emitters do not fit. " +
    "Collisions auto-suffix by default; pass overwrite=true to replace in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["outputPath"] },
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Optional title rendered above the graph." },
      nodes: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, label: { type: "string" } }, required: ["id"] },
        description: "Graph nodes: [{ id, label?, kind?, x?, y? }].",
      },
      edges: {
        type: "array",
        items: { type: "object", properties: { source: { type: "string" }, target: { type: "string" } }, required: ["source", "target"] },
        description: "Graph edges: [{ source, target, label?, weight? }]. Defaults to [].",
      },
      output: { type: "string", enum: ["obsidian", "raw"], description: "Output format: 'obsidian' (default, .excalidraw.md) or 'raw' (.excalidraw JSON)." },
      outputPath: { type: "string", description: "Optional vault path for the emitted scene. Defaults to '<title>.excalidraw.md' (or 'graph.excalidraw.md' when no title), or '.excalidraw' when output is 'raw'." },
      ...sceneWriteProperties(),
    },
    required: ["nodes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_EXCALIDRAW_EMIT_GRAPH)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_EXCALIDRAW_EMIT_GRAPH)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_EXCALIDRAW_EMIT_CONNECTIONS,
  description:
    "Emit a Connections-Center-shaped scene as Excalidraw. Caller supplies a center note name plus a " +
    "set of nodes tagged with their originating lens (lineage/construction/notebook/similarity/provenance) " +
    "and lens-tagged edges. Engine paints lens sectors around the center node using the same palette as " +
    "the in-app Connections Center modal so exported scenes are visually consistent. Collisions auto-suffix " +
    "by default; pass overwrite=true to replace in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["outputPath"] },
  inputSchema: {
    type: "object",
    properties: {
      centerNoteName: { type: "string", description: "Display label for the center node (typically the active note's basename)." },
      lenses: {
        type: "array",
        items: { type: "string", enum: ["lineage", "construction", "notebook", "similarity", "provenance"] },
        description: "Optional ordered list of lenses to render. Defaults to the standard 5-lens layout.",
      },
      nodes: {
        type: "array",
        items: {
          type: "object",
          properties: { id: { type: "string" }, label: { type: "string" }, lens: { type: "string" }, isCenter: { type: "boolean" } },
          required: ["id", "lens"],
        },
        description: "Nodes tagged with their originating lens. Mark exactly one with isCenter=true to anchor the layout.",
      },
      edges: {
        type: "array",
        items: { type: "object", properties: { source: { type: "string" }, target: { type: "string" }, lens: { type: "string" } }, required: ["source", "target", "lens"] },
        description: "Edges tagged with their originating lens. Used for stroke colouring + arrow direction.",
      },
      output: { type: "string", enum: ["obsidian", "raw"], description: "Output format: 'obsidian' (default, .excalidraw.md) or 'raw' (.excalidraw JSON)." },
      outputPath: { type: "string", description: "Optional vault path. Defaults to 'Connections — <centerNoteName>.excalidraw.md', or '.excalidraw' when output is 'raw'." },
      ...sceneWriteProperties(),
    },
    required: ["centerNoteName", "nodes"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_EXCALIDRAW_EMIT_CONNECTIONS)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_EXCALIDRAW_EMIT_CONNECTIONS)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_EXCALIDRAW_EMIT_INVENTORY,
  description:
    "Emit an Excalidraw scene showing inventory items on the left, plasmids on the right, and arrows " +
    "between each item and its linked plasmid(s). Mirrors the shape used by inventory_plasmid_links_build " +
    "so a paired call can render the linkage as a sketchable diagram. Collisions auto-suffix by default; " +
    "pass overwrite=true to replace in place.",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "preview-default",
  outputRevisionPolicy: { mode: "output", outputPathKeys: ["outputPath"] },
  inputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" }, linkedPlasmids: { type: "array", items: { type: "string" } } }, required: ["id"] },
        description: "Inventory items. Each may carry a linkedPlasmids[] list referencing plasmid ids in the same payload.",
      },
      plasmids: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"] },
        description: "Plasmids referenced by the inventory items.",
      },
      title: { type: "string", description: "Optional title used for the default file name (defaults to 'Inventory — Plasmids')." },
      output: { type: "string", enum: ["obsidian", "raw"], description: "Output format: 'obsidian' (default, .excalidraw.md) or 'raw' (.excalidraw JSON)." },
      outputPath: { type: "string", description: "Optional vault path. Defaults to '<title>.excalidraw.md', or '.excalidraw' when output is 'raw'." },
      ...sceneWriteProperties(),
    },
    required: ["items", "plasmids"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_EXCALIDRAW_EMIT_INVENTORY)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_EXCALIDRAW_EMIT_INVENTORY)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_SANKEY_OPERATIONS_BUILD,
  description:
    "Build an operation-flow Sankey diagram from a list of operation events. Each event " +
    "contributes input → operation → output edges; the engine layers the resulting DAG by " +
    "BFS column assignment and aggregates link weights by frequency. Optional filters cover " +
    "ISO date range, operation-kind allowlist, minimum link weight, and a root artifact id " +
    "(restricts to that artifact's lineage — both ancestors and descendants). " +
    "Pure (no network, no vault writes).",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      events: {
        type: "array",
        items: {
          type: "object",
          properties: {
            timestamp: { type: "string", description: "ISO-8601 timestamp." },
            operation: { type: "string", description: "Operation name (e.g., 'ligation', 'digest')." },
            kind: { type: "string", description: "Optional operation kind (cloning / analyze / annotate / …)." },
            inputs: { type: "array", items: { type: "string" }, description: "Input artifact ids." },
            outputs: { type: "array", items: { type: "string" }, description: "Output artifact ids." },
            notePath: { type: "string", description: "Optional note path (informational)." },
          },
          required: ["timestamp", "operation", "inputs", "outputs"],
        },
        description: "SankeyEvent records harvested from the operation registry feed or activity logs.",
      },
      fromDate: {
        type: "string",
        description: "Optional ISO date — events earlier than this are filtered out (inclusive).",
      },
      toDate: {
        type: "string",
        description: "Optional ISO date — events later than this are filtered out (inclusive).",
      },
      kinds: {
        type: "array",
        items: { type: "string" },
        description: "Optional operation-kind allowlist. Empty array = no filter.",
      },
      minWeight: {
        type: "number",
        description: "Optional min link weight. Links with value < minWeight are dropped (nodes preserved).",
      },
      rootArtifactId: {
        type: "string",
        description: "Optional artifact id. When set, restricts the result to that artifact's lineage (ancestors + descendants).",
      },
    },
    required: ["events"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_SANKEY_OPERATIONS_BUILD)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_SANKEY_OPERATIONS_BUILD)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_CANVAS_STRATEGY_EMIT,
  description:
    "Emit an Obsidian JSON Canvas (.canvas) representing a cloning workflow. " +
    "Resolves the target plasmid note (parses its ```plasmid block) and any primer " +
    "notes you list, then lays out backbone + insert + primers + digest/PCR + " +
    "assembly + QC + final plasmid cards on a left-to-right grid. Output is a " +
    "valid Obsidian Canvas file you can open inline. Collisions auto-suffix by " +
    "default; pass overwrite=true to replace the requested canvas in place.",
  httpMethod: "POST",
  requiresWrites: true,
  revisionPolicy: { mode: "source", sourcePathKeys: ["targetPlasmidPath"] },
  inputSchema: {
    type: "object",
    properties: {
      targetPlasmidPath: {
        type: "string",
        description: "Vault path to the plasmid markdown note containing a ```plasmid``` block.",
      },
      insertName: {
        type: "string",
        description: "Display name of the insert payload. Defaults to 'Insert'.",
      },
      primerPaths: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional list of primer-note vault paths. Each becomes a file-card in column 0. " +
          "When this property is absent / empty, the engine falls back to the target plasmid's " +
          "frontmatter `primers` (or `oligos`) array, resolving wikilink / basename / .md entries " +
          "against the vault. Explicit primerPaths beats implicit frontmatter.",
      },
      digestEnzymes: {
        type: "array",
        items: { type: "string" },
        description: "Restriction enzymes used for the digest step (drives the Digest card).",
      },
      assemblyMethod: {
        type: "string",
        enum: ["Gibson", "Ligation", "PCR", "Golden Gate"],
        description: "Assembly chemistry. Defaults to 'Gibson'. 'Golden Gate' renders the Type IIS one-pot card and diagnostic-digest QC card.",
      },
      outputPath: {
        type: "string",
        description:
          "Optional explicit vault path for the emitted .canvas file. " +
          "Defaults to '<plasmid-folder>/<plasmid-name>-strategy.canvas'.",
      },
      overwrite: {
        type: "boolean",
        description: outputCollisionDescription("canvas file"),
      },
      expectedOutputRevision: {
        type: "string",
        description: "Strong sha256 revision of outputPath required when overwrite=true and the canvas exists (If-Match remains the source-plasmid revision).",
      },
    },
    required: ["targetPlasmidPath"],
  },
  execute: async (input, app, context) => (await loadImplementation(OP_CANVAS_STRATEGY_EMIT)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_CANVAS_STRATEGY_EMIT)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_QUERY,
  description:
    "Query live vault inventory items with optional Saved View resolution, full-text search, scoped kind/status/location/restock filters, " +
    "typed multi-pill filters, custom-column sorting, pagination, and JSON or CSV output. Private and unreadable stock notes are excluded before filtering or counting.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      viewId: { type: "string", minLength: 1, description: "Saved inventory view ID to apply as query defaults." },
      viewName: { type: "string", minLength: 1, description: "Saved inventory view name (case-insensitive) to apply as query defaults." },
      search: { type: "string", description: "Free-text search across name, id, location, tags, notes, and active custom keys." },
      kind: { type: "string", enum: INVENTORY_SCOPE_KINDS, description: "Kind scope (or 'all')." },
      status: { type: "string", enum: INVENTORY_SCOPE_STATUSES, description: "Status filter (or 'all')." },
      location: { type: "string", description: "Location substring filter across freezer, shelf, box, well, and location notes." },
      restockOnly: { type: "boolean", description: "When true, restrict results to low, depleted, or lost items." },
      filters: {
        type: "array",
        maxItems: 32,
        items: INVENTORY_FILTER_PILL_SCHEMA,
        description: "Structured filter pills combined with logical AND.",
      },
      sortKey: { type: "string", description: "Sort column id (such as name, amount, expiry, or prop:<key>)." },
      sortDirection: { type: "string", enum: ["asc", "desc"], description: "Sort direction. Defaults to asc." },
      includeCustomProperties: {
        anyOf: [
          { type: "boolean" },
          { type: "array", items: { type: "string", minLength: 1 } },
        ],
        description: "Include readable custom frontmatter properties on each returned item (true by default, false to omit, or an explicit list of keys).",
      },
      includeRevision: { type: "boolean", description: "When true, include each returned item's sha256 note revision. Defaults to false." },
      page: { type: "integer", minimum: 1, description: "1-based page number. Defaults to 1." },
      pageSize: { type: "integer", minimum: 1, maximum: 1000, description: "Page size (1..1000). Defaults to 200." },
      format: { type: "string", enum: ["json", "csv"], description: "Output format. Defaults to json." },
      csvMode: { type: "string", enum: ["current-view", "round-trip"], description: "CSV column mode when format='csv'. Defaults to current-view." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_QUERY)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_QUERY)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_PROPERTIES_DISCOVER,
  description:
    "Profile built-in and custom frontmatter properties across live vault inventory items, returning completeness coverage, detected types, " +
    "sample values, and top values for low-cardinality fields. Private and unreadable stock notes are excluded before counting or profiling.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: INVENTORY_SCOPE_KINDS, description: "Optional kind scope (or 'all')." },
      status: { type: "string", enum: INVENTORY_SCOPE_STATUSES, description: "Optional status filter (or 'all')." },
      location: { type: "string", description: "Optional location substring filter." },
      search: { type: "string", description: "Optional free-text search filter." },
      filters: {
        type: "array",
        maxItems: 32,
        items: INVENTORY_FILTER_PILL_SCHEMA,
        description: "Optional structured filter pills to scope property discovery.",
      },
      includeBuiltIns: { type: "boolean", description: "Include built-in inventory fields in the response. Defaults to true." },
      topValuesLimit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum top distinct values per low-cardinality field (1..50). Defaults to 10." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_PROPERTIES_DISCOVER)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_PROPERTIES_DISCOVER)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_VIEWS_LIST,
  description:
    "List local saved inventory views and saved bulk-import mapping presets from MolBio plugin settings, returning views, importMappings, " +
    "and the current settingsRevision required by inventory_view_save and inventory_view_delete.",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: {
    type: "object",
    properties: {},
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_VIEWS_LIST)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_VIEWS_LIST)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_VIEW_SAVE,
  description:
    "Create, update, or rename a saved inventory view (or a saved bulk-import mapping preset when target='import-mapping') in MolBio plugin settings. " +
    "Returns the saved entry, updated collection, created flag, and new settingsRevision. There is no separate preview receipt; " +
    "pass expectedSettingsRevision from inventory_views_list (missing returns 428, stale returns 409).",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "always",
  inputSchema: {
    type: "object",
    properties: {
      expectedSettingsRevision: { type: "string", minLength: 1, description: "Strong sha256 settingsRevision returned by inventory_views_list." },
      target: { type: "string", enum: ["view", "import-mapping"], description: "Collection to update: 'view' (default) or 'import-mapping'." },
      view: {
        type: "object",
        properties: {
          id: { type: "string", description: "Existing view id to update or rename, or an optional custom id for a new view." },
          name: { type: "string", minLength: 1, description: "Display name for the saved view (1..80 characters)." },
          search: { type: "string" },
          kind: { type: "string", enum: INVENTORY_SCOPE_KINDS },
          status: { type: "string", enum: INVENTORY_SCOPE_STATUSES },
          location: { type: "string" },
          restockOnly: { type: "boolean" },
          filters: { type: "array", maxItems: 32, items: INVENTORY_FILTER_PILL_SCHEMA },
          sortKey: { type: "string" },
          sortDirection: { type: "string", enum: ["asc", "desc"] },
          columnConfig: INVENTORY_COLUMN_CONFIG_SCHEMA,
        },
        required: ["name"],
        description: "Saved view definition when target is 'view' (default).",
      },
      renameOnly: { type: "boolean", description: "When true with target='view' and view.id, rename the view without changing its filters or columns." },
      importMapping: {
        type: "object",
        properties: {
          id: { type: "string", description: "Existing mapping preset id to update, or an optional custom id for a new preset." },
          name: { type: "string", minLength: 1, description: "Display name for the mapping preset (1..80 characters)." },
          mapping: { type: "object", additionalProperties: { type: "string" }, description: "Built-in field-to-header mapping overrides." },
          customColumns: { type: "array", maxItems: 100, items: INVENTORY_CUSTOM_IMPORT_COLUMN_SCHEMA },
          unknownKindsAsOther: { type: "boolean" },
        },
        required: ["name"],
        description: "Saved import mapping preset definition when target is 'import-mapping'.",
      },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_VIEW_SAVE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_VIEW_SAVE)?.summarize?.({ input, result }),
});

registerOperation({
  name: OP_INVENTORY_VIEW_DELETE,
  description:
    "Delete a saved inventory view (or a saved bulk-import mapping preset when target='import-mapping') by id or name, or clear all visible entries with resetAll:true. " +
    "Returns deletedId, deletedName, remainingCount, and new settingsRevision. There is no separate preview receipt; " +
    "pass expectedSettingsRevision from inventory_views_list (missing returns 428, stale returns 409).",
  httpMethod: "POST",
  requiresWrites: true,
  writeIntentPolicy: "always",
  inputSchema: {
    type: "object",
    properties: {
      expectedSettingsRevision: { type: "string", minLength: 1, description: "Strong sha256 settingsRevision returned by inventory_views_list." },
      target: { type: "string", enum: ["view", "import-mapping"], description: "Collection to update: 'view' (default) or 'import-mapping'." },
      id: { type: "string", minLength: 1, description: "Saved view or import mapping id to delete." },
      name: { type: "string", minLength: 1, description: "Saved view or import mapping name (case-insensitive) to delete." },
      resetAll: { type: "boolean", description: "When true, remove all visible entries in the selected collection." },
    },
  },
  execute: async (input, app, context) => (await loadImplementation(OP_INVENTORY_VIEW_DELETE)).execute(input, app, context),
  summarize: ({ input, result }) => implementations.get(OP_INVENTORY_VIEW_DELETE)?.summarize?.({ input, result }),
});
