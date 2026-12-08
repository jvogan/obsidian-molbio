/**
 * notebook-templates.ts - Standard MolBio research-notebook entry templates.
 */

import {
  buildPlainMolBioNotebookMarkdown,
  createMolBioNotebookDocument,
  MOLBIO_NOTEBOOK_TYPE,
  type MolBioFrontmatterInputValue,
} from "./notebook-schema";
import { declaredKind } from "./notebook-classify";
import { formatFrontmatterNoteReferences, type NoteReferenceFormatOptions } from "./note-references";

export type NotebookTemplateId =
  | "general"
  | "cloning-plan"
  | "part-record"
  | "assembly-level-record"
  | "experiment-record"
  | "project-record"
  | "protocol-record"
  | "material-record"
  | "sample-record"
  | "article-record"
  | "artifact-record"
  | "dataset-record"
  | "result-record"
  | "eln-sync-record"
  | "primer-record"
  | "sequencing-verification"
  | "operation-report";

export interface NotebookTemplateOption {
  id: NotebookTemplateId;
  label: string;
  description: string;
  defaultTitle: string;
}

export interface NotebookTemplateInput {
  template: NotebookTemplateId;
  title?: string;
  createdAt?: string;
  /** Supplied by the final create action; previews and template files omit it. */
  molbioId?: string;
  source?: string;
  frontmatter?: Record<string, MolBioFrontmatterInputValue>;
  destinationFolder?: string;
  destinationPath?: string;
}

export interface NotebookTemplateBuildResult {
  title: string;
  suggestedPath: string;
  markdown: string;
}

const OPTIONS: NotebookTemplateOption[] = [
  {
    id: "general",
    label: "Free-form experiment",
    description: "Blank Notes section with MolBio metadata.",
    defaultTitle: "Experiment note",
  },
  {
    id: "experiment-record",
    label: "Structured experiment",
    description: "Capture purpose, materials, protocol, observations, and results.",
    defaultTitle: "Experiment record",
  },
  {
    id: "cloning-plan",
    label: "Cloning plan",
    description: "Plan parents, enzymes/assembly, expected product, and review checkpoints.",
    defaultTitle: "Cloning plan",
  },
  {
    id: "part-record",
    label: "Part record",
    description: "Define a reusable DNA part with status, curation, level slot, source links, lineage, and verification metadata.",
    defaultTitle: "Part record",
  },
  {
    id: "assembly-level-record",
    label: "Assembly level",
    description: "Define an assembly hierarchy level with grammar/system, slots, source links, and input/output part links.",
    defaultTitle: "Assembly level",
  },
  {
    id: "project-record",
    label: "Project record",
    description: "Coordinate experiments, source articles, materials, outputs, and decisions.",
    defaultTitle: "Project record",
  },
  {
    id: "protocol-record",
    label: "Protocol record",
    description: "Reusable method with inputs, steps, deviations, evidence, and citations.",
    defaultTitle: "Protocol record",
  },
  {
    id: "material-record",
    label: "Material record",
    description: "Track reagents, plasmids, strains, kits, lots, storage, and source evidence.",
    defaultTitle: "Material record",
  },
  {
    id: "sample-record",
    label: "Sample record",
    description: "Track physical samples, lineage, location, status, and verification evidence.",
    defaultTitle: "Sample record",
  },
  {
    id: "article-record",
    label: "Article / citation",
    description: "Create a literature note with DOI, citekey, PDF, and typed usage links.",
    defaultTitle: "Article note",
  },
  {
    id: "artifact-record",
    label: "File / artifact",
    description: "Register PDFs, gels, traces, CSVs, notebooks, manuals, and raw data files.",
    defaultTitle: "Artifact record",
  },
  {
    id: "dataset-record",
    label: "Dataset record",
    description: "Coordinate raw data, processed data, scripts, checksums, and repository targets.",
    defaultTitle: "Dataset record",
  },
  {
    id: "result-record",
    label: "Result record",
    description: "Summarize observations, analysis outputs, figures, and interpretation evidence.",
    defaultTitle: "Result record",
  },
  {
    id: "eln-sync-record",
    label: "ELN sync record",
    // What the record is for, in plain words.
    description: "Track what a note syncs to an ELN, or to an .eln or RO-Crate export.",
    defaultTitle: "ELN sync record",
  },
  {
    id: "primer-record",
    label: "Primer / oligo record",
    description: "Record primer names, sequences, modifications, status, source links, and inventory placeholders.",
    defaultTitle: "Primer record",
  },
  {
    id: "sequencing-verification",
    label: "Sequencing verification",
    description: "Review trace files, reference plasmids, discrepancies, and verification status.",
    defaultTitle: "Sequencing verification",
  },
  {
    id: "operation-report",
    label: "Operation report",
    description: "Human review note for workflow inputs, outputs, artifacts, warnings, and next actions.",
    defaultTitle: "Operation report",
  },
];

export function getNotebookTemplateOptions(): NotebookTemplateOption[] {
  return OPTIONS.filter((option) => option.id !== "sample-record" && option.id !== "material-record")
    .map((option) => ({ ...option }));
}

/** Recognize the declarations written by notebook templates, including their legacy forms. */
export function isNotebookEntryFrontmatter(fm: Record<string, unknown>): boolean {
  const field = (key: string) => typeof fm[key] === "string" ? fm[key].trim().toLowerCase() : "";
  let kind = field("molbio-kind");
  if (!kind || kind === "other") {
    const research = field("molbio-research-kind");
    const type = field("type");
    if (research && research !== "notebook") kind = research;
    else if (type) kind = type;
    else return research === "notebook" || kind === "other";
  }
  if (kind === MOLBIO_NOTEBOOK_TYPE) return true;
  const name = kind.replace(/^molbio-/, "");
  const canonical = declaredKind(kind) ?? name;
  // The Notebook groups oligos with primer libraries for browsing. Only the individual record is an entry.
  if (canonical === "primer-library") return name !== canonical;
  return canonical !== "other" && OPTIONS.some(({ id }) =>
    notebookKindForTemplate(id) === canonical || researchObjectKindForTemplate(id) === canonical);
}

/** Editable starter files keep only their identity and ordinary Markdown body. */
export function buildEditableNotebookTemplate(template: NotebookTemplateId): string {
  const option = OPTIONS.find((candidate) => candidate.id === template) ?? OPTIONS[0];
  const built = buildNotebookTemplateNote({ template: option.id, title: option.defaultTitle });
  const body = built.markdown.replace(/^---\n[\s\S]*?\n---\n\n/, "");
  const identity = [
    "---",
    `molbio-kind: ${JSON.stringify(notebookKindForTemplate(option.id))}`,
    `molbio-research-kind: ${JSON.stringify(researchObjectKindForTemplate(option.id) ?? "notebook")}`,
    `molbio-template-label: ${JSON.stringify(option.label)}`,
    `molbio-template-description: ${JSON.stringify(option.description)}`,
    "---",
    "",
  ].join("\n");
  return identity + body;
}

/** Exact legacy starter text eligible for removal during envelope conversion. */
export function stockNotebookPlaceholderLines(): ReadonlySet<string> {
  const lines = new Set(["Summarize observations, images, sequence results, analysis outputs, and follow-up actions."]);
  for (const option of OPTIONS) {
    for (const cell of cellsForTemplate(option.id, option.defaultTitle)) {
      for (const line of cell.body.split("\n")) {
        if (line.length > 0) lines.add(line);
      }
    }
  }
  return lines;
}

export function isStockNotebookDescription(summary: string): boolean {
  return OPTIONS.some((option) => {
    // Preserve exact legacy starter summaries when their labels change.
    const legacyLabel = option.id === "general" ? "Experiment note"
      : option.id === "experiment-record" ? "Experiment Record"
      : option.label.replace(/\b[a-z]/g, (initial) => initial.toUpperCase());
    const descriptions = option.id === "general"
      ? [option.description, "Free-form experiment entry with MolBio metadata."]
      : [option.description];
    return descriptions.some((description) => summary === `${option.label}. ${description}`
      || summary === `${legacyLabel}. ${description}`);
  });
}

export function buildNotebookTemplateNote(input: NotebookTemplateInput, options: NoteReferenceFormatOptions = {}): NotebookTemplateBuildResult {
  const option = OPTIONS.find((candidate) => candidate.id === input.template) ?? OPTIONS[0];
  const createdAt = input.createdAt ?? new Date().toISOString();
  const title = cleanTitle(input.title) || option.defaultTitle;
  const kind = notebookKindForTemplate(option.id);
  const source = input.source ?? "MolBio notebook template";
  const callerFrontmatter = formatFrontmatterNoteReferences(dropUndefined(input.frontmatter ?? {}), options);
  const entryFrontmatter: Record<string, MolBioFrontmatterInputValue> = {};
  for (const [key, value] of Object.entries(callerFrontmatter)) {
    if (key !== "molbio_id" && key !== "molbio-id") entryFrontmatter[key] = value;
  }
  const requestedId = input.molbioId?.trim();
  const frontmatter: Record<string, MolBioFrontmatterInputValue> = {
    ...templateFrontmatter(option.id, title),
    ...entryFrontmatter,
    "molbio-kind": kind,
    "molbio-research-kind": researchObjectKindForTemplate(option.id) ?? "notebook",
    "molbio-review-status": entryFrontmatter["molbio-review-status"] ?? "needs-review",
    ...(requestedId ? { "molbio_id": requestedId } : {}),
  };

  const notebook = createMolBioNotebookDocument({
    title,
    summary: `${option.label}. ${option.description}`,
    source,
    createdAt,
    frontmatter,
    // Starter tables are written as Markdown tables, which Obsidian edits in
    // place, rather than as tab-separated code blocks.
    cells: cellsForTemplate(option.id, title).map((cell) => cell.kind === "table"
      ? { kind: "markdown" as const, title: cell.title, body: markdownTableFromTsv(plainTemplateBody(cell.body)) }
      : { ...cell, body: plainTemplateBody(cell.body) }),
  });

  const destinationFolder = input.destinationFolder?.trim().replace(/\/+$/, "") || "MolBio Notebook";

  return {
    title,
    suggestedPath: input.destinationPath?.trim() || `${destinationFolder}/${safeFileName(title)}.md`,
    markdown: buildPlainMolBioNotebookMarkdown(notebook, [
      "type",
      "source",
      "created_at",
      "molbio-notebook-schema",
      ...(Object.prototype.hasOwnProperty.call(entryFrontmatter, "tags") ? [] : ["tags"]),
    ]),
  };
}

/**
 * Written where a starter template asks for a citation. An Obsidian comment
 * shows while editing and stays out of Reading view, so a prompt the user
 * leaves in place never reaches the rendered note.
 */
export const NOTEBOOK_CITATION_PROMPT = "%% Link a paper note or add a citekey %%";

function plainTemplateBody(body: string): string {
  const withoutEmptyLinks = body.replace(/\[\[\s*\]\]/g, "");
  const withoutQa = withoutEmptyLinks.split("\n")
    .filter((line) => !/Notebook Home (?:discoverability|row) checked|confirm it appears in Notebook Home/.test(line))
    .map((line) => line.replace(/ *(?:\/ *)?@citekey(?: *\/)? */, ` ${NOTEBOOK_CITATION_PROMPT}`).trimEnd())
    .join("\n");
  return /^[A-Z][^\n]*[.!?]$/.test(withoutQa.trim()) && !withoutQa.includes(":")
    ? ""
    : withoutQa.trim();
}

/** A tab-separated starter table as a Markdown table with at least one empty row. */
function markdownTableFromTsv(tsv: string): string {
  const rows = tsv.split("\n").filter((line) => line.trim().length > 0).map((line) => line.split("\t").map((cell) => cell.trim()));
  const header = (rows[0] ?? []).map((cell) => cell.replace(/_/g, " "));
  const body = rows.length > 1 ? rows.slice(1) : [[]];
  const row = (cells: readonly string[]) => `| ${header.map((_, index) => cells[index] ?? "").join(" | ")} |`;
  return [row(header), `| ${header.map(() => "---").join(" | ")} |`, ...body.map(row)].join("\n");
}

function cellsForTemplate(template: NotebookTemplateId, title = "MolBio notebook entry") {
  switch (template) {
    case "cloning-plan":
      return [
        { kind: "markdown" as const, title: "Goal", body: "Describe the construct, expected sequence, and success criteria." },
        { kind: "markdown" as const, title: "Source Links", body: "- Backbone note: [[ ]]\n- Insert/source note: [[ ]]\n- Related report: [[ ]]" },
        { kind: "markdown" as const, title: "Inputs", body: "- Backbone:\n- Insert:\n- Enzymes or assembly method:\n- Controls:\n- Expected topology:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Parent notes linked\n- [ ] Input sequences verified\n- [ ] Junctions reviewed\n- [ ] Product map generated\n- [ ] Execution plan approved" },
        { kind: "markdown" as const, title: "Next Actions", body: "- Open the source plasmid map.\n- Run digest, PCR, Gibson/Golden Gate, Gateway, or cloning canvas from the active plasmid.\n- Save the generated construct/report and confirm it appears in Notebook Home." },
      ];
    case "part-record":
      return [
        { kind: "markdown" as const, title: "Sequence", body: "- Sequence hash:" },
        { kind: "markdown" as const, title: "Domestication notes", body: "- Internal restriction sites:\n- Planned silent changes:\n- Compatibility notes:" },
        { kind: "markdown" as const, title: "Relationships", body: "- Child notes / assemblies: [[ ]]\n- Assembly level note: [[ ]]" },
        { kind: "markdown" as const, title: "Verification evidence", body: "- Evidence: [[ ]]\n- Reviewer:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Part status and curation status set\n- [ ] Level, slot, and role assigned\n- [ ] Family/module labels reviewed\n- [ ] Assembly grammar/system recorded\n- [ ] Fusion sites recorded\n- [ ] Source links added\n- [ ] Parent/child links added\n- [ ] Inventory placeholders reviewed\n- [ ] Verification evidence linked" },
      ];
    case "assembly-level-record":
      return [
        { kind: "markdown" as const, title: "Purpose", body: "- Purpose:" },
        { kind: "markdown" as const, title: "Relationships", body: "- Child levels / constructs: [[ ]]\n- Example assemblies: [[ ]]" },
        { kind: "markdown" as const, title: "Additional rules", body: "- Enzyme constraints:\n- Validation checks:\n- Naming convention:" },
        { kind: "markdown" as const, title: "Verification evidence", body: "- Evidence: [[ ]]" },
        { kind: "markdown" as const, title: "Parts notes", body: "- Required parts and notes:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Level label, scope, system, and grammar set\n- [ ] Curation status reviewed\n- [ ] Fusion-site compatibility checked\n- [ ] Expected part roles listed\n- [ ] Entry/output links populated\n- [ ] Source links added\n- [ ] Graph relationships reviewed" },
      ];
    case "experiment-record":
      return [
        { kind: "markdown" as const, title: "Purpose", body: "What question or construct does this experiment answer?" },
        { kind: "markdown" as const, title: "Source Links", body: "- Project: [[ ]]\n- Protocol: [[ ]]\n- Plasmids and proteins: [[ ]]\n- Primers: [[ ]]\n- Reports: [[ ]]\n- Articles: [[ ]] / @citekey" },
        { kind: "table" as const, title: "Materials", language: "tsv", body: "Name\tType\tLot_or_ID\tAmount\tLocation\tSource_note" },
        { kind: "markdown" as const, title: "Procedure", body: "Record protocol steps, deviations, timing, equipment, and environmental context." },
        { kind: "markdown" as const, title: "Data and Artifacts", body: "- Raw files:\n- Processed files:\n- Figures/images:\n- Module outputs:\n- Repository/export targets:" },
        { kind: "table" as const, title: "Results", language: "tsv", body: "Sample\tObservation" },
        { kind: "markdown" as const, title: "Conclusion", body: "" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Source notes linked\n- [ ] Materials/samples linked\n- [ ] Raw data/artifacts registered\n- [ ] Outputs/reports linked\n- [ ] Citations support methods/claims\n- [ ] Next action clear" },
      ];
    case "project-record":
      return [
        { kind: "markdown" as const, title: "Aim", body: "Define the biological question, deliverable, and success criteria." },
        { kind: "markdown" as const, title: "Scope", body: "- Constructs:\n- Assays:\n- Included experiments:\n- Excluded work:" },
        { kind: "markdown" as const, title: "Literature", body: "- Key articles: @citekey / [[ ]]\n- Protocol sources:\n- Design rationale:" },
        { kind: "table" as const, title: "Work Queue", language: "tsv", body: "Record\tType\tStatus\tOwner\tNext_action" },
        { kind: "markdown" as const, title: "Outputs", body: "- Plasmids/samples:\n- Datasets:\n- Reports:\n- External ELN/export links:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Active experiments linked\n- [ ] Critical papers linked\n- [ ] Materials and samples discoverable\n- [ ] Data artifacts registered\n- [ ] External export/sync state clear" },
      ];
    case "protocol-record":
      return [
        { kind: "markdown" as const, title: "Purpose", body: "Describe when this protocol should be used and what output it produces." },
        { kind: "markdown" as const, title: "Sources", body: "- Article/protocol source: @citekey / [[ ]]\n- Manual/SDS: [[ ]]\n- Previous experiment: [[ ]]" },
        { kind: "table" as const, title: "Inputs", language: "tsv", body: "Input\tType\tRequired\tDefault\tNotes" },
        { kind: "markdown" as const, title: "Steps", body: "1. \n2. \n3. " },
        { kind: "markdown" as const, title: "Parameters and Calculations", body: "- Volumes:\n- Incubation:\n- Equipment:\n- Acceptance criteria:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Source citation linked\n- [ ] Reagent/material records linked\n- [ ] Safety/handling notes captured\n- [ ] Expected data artifacts listed" },
      ];
    case "material-record":
      return [
        { kind: "markdown" as const, title: "Identity", body: "- Material type:\n- Source/accession:\n- Lot/batch:\n- Concentration:\n- Storage:" },
        { kind: "markdown" as const, title: "Location and Status", body: "- Location:\n- Quantity:\n- Expiration:\n- Status: active / depleted / archived\n- Barcode/QR:" },
        { kind: "markdown" as const, title: "Evidence", body: "- Source article/manual: @citekey / [[ ]]\n- Certificate/SDS/manual: [[ ]]\n- Sequence or plasmid note: [[ ]]" },
        { kind: "markdown" as const, title: "Used In", body: "- Experiments:\n- Protocols:\n- Samples created:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Source evidence linked\n- [ ] Physical location captured\n- [ ] Lot/status reviewed\n- [ ] Downstream usage discoverable" },
      ];
    case "sample-record":
      return [
        { kind: "markdown" as const, title: "Identity", body: "- Sample type:\n- Parent material/sample:\n- Created in: [[ ]]\n- Label/barcode:\n- Status:" },
        { kind: "markdown" as const, title: "Lineage", body: "- Parent notes:\n- Derived from:\n- Child samples:\n- Related plasmid/protein:" },
        { kind: "markdown" as const, title: "Location", body: "- Freezer/room:\n- Box/rack:\n- Position:\n- Quantity/concentration:" },
        { kind: "markdown" as const, title: "Evidence", body: "- Trace/gel/image/data files:\n- Verification report: [[ ]]\n- External ELN/inventory link:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Parent lineage linked\n- [ ] Location captured\n- [ ] Evidence artifacts registered\n- [ ] Status reviewed" },
      ];
    case "article-record":
      return [
        { kind: "markdown" as const, title: "Citation", body: "- Citekey:\n- DOI:\n- PMID/PMCID:\n- Zotero key:\n- PDF: [[ ]]" },
        { kind: "markdown" as const, title: "Why It Matters", body: "Summarize the method, sequence, result, or claim this paper supports." },
        { kind: "table" as const, title: "Usage Links", language: "tsv", body: "Role\tTarget\tNotes\nmethod-source\t[[ ]]\t\nsequence-source\t[[ ]]\t\ndesign-rationale\t[[ ]]\t" },
        { kind: "markdown" as const, title: "Extracted Methods and Materials", body: "- Constructs:\n- Organisms/strains:\n- Reagents:\n- Conditions:\n- Data/figures to revisit:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] DOI/citekey checked\n- [ ] PDF or landing page linked\n- [ ] Usage roles linked\n- [ ] Copyright-safe notes only" },
      ];
    case "artifact-record":
      return [
        { kind: "markdown" as const, title: "File", body: "- Path:\n- Artifact type:\n- MIME/type:\n- SHA-256:\n- Size:\n- Created/modified:" },
        { kind: "markdown" as const, title: "Context", body: "- Project: [[ ]]\n- Experiment: [[ ]]\n- Sample/material: [[ ]]\n- Article/citation: @citekey / [[ ]]" },
        { kind: "markdown" as const, title: "Derived Outputs", body: "- Parsed records:\n- Figures/reports:\n- Module outputs:\n- External repository/ELN links:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] File exists\n- [ ] Checksum captured\n- [ ] Context links added\n- [ ] Raw data retained\n- [ ] Derived outputs separated from raw file" },
      ];
    case "dataset-record":
      return [
        { kind: "markdown" as const, title: "Dataset", body: "- Dataset type:\n- Raw data folder/files:\n- Processed data:\n- Scripts/notebooks:\n- Repository target:" },
        { kind: "markdown" as const, title: "Metadata", body: "- Project/study:\n- Assay:\n- Samples:\n- Instrument/equipment:\n- Parameters:\n- Units:" },
        { kind: "markdown" as const, title: "Provenance", body: "- Created in: [[ ]]\n- Software/module versions:\n- Checksums:\n- External IDs:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Raw files registered\n- [ ] Sample-to-data links complete\n- [ ] Analysis scripts linked\n- [ ] Export/share target recorded" },
      ];
    case "result-record":
      return [
        { kind: "markdown" as const, title: "Question", body: "What decision or claim does this result support?" },
        { kind: "markdown" as const, title: "Evidence", body: "- Experiment: [[ ]]\n- Dataset/artifacts: [[ ]]\n- Samples/materials: [[ ]]\n- Analysis/module report: [[ ]]" },
        { kind: "markdown" as const, title: "Result", body: "Summarize observations, quantitative outputs, figures, and uncertainty." },
        { kind: "markdown" as const, title: "Interpretation", body: "- Conclusion:\n- Caveats:\n- Follow-up:\n- Citation support:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Evidence linked\n- [ ] Raw data discoverable\n- [ ] Analysis output linked\n- [ ] Claim/citation support clear" },
      ];
    case "eln-sync-record":
      return [
        { kind: "markdown" as const, title: "External System", body: "- Provider: eLabFTW / openBIS / RSpace / RO-Crate / .eln\n- Remote URL:\n- Remote ID:\n- Last sync:\n- Sync direction:" },
        { kind: "markdown" as const, title: "Local Scope", body: "- Project: [[ ]]\n- Experiment(s):\n- Materials/samples:\n- Artifacts:\n- Provenance notes:" },
        { kind: "markdown" as const, title: "Export Package", body: "- Format:\n- Manifest/checksum:\n- Included files:\n- Excluded files:\n- Redactions:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Local scope correct\n- [ ] Sensitive files reviewed\n- [ ] Remote ID/URL recorded\n- [ ] Export manifest preserved\n- [ ] Sync is reviewable before overwrite" },
      ];
    case "primer-record":
      return [
        { kind: "markdown" as const, title: "Primer details", body: `- Name: ${title}\n- Purpose:\n- Modification:\n- Status: draft` },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Tm/GC reviewed\n- [ ] Specificity reviewed\n- [ ] Feature links added\n- [ ] Inventory placeholders reviewed\n- [ ] Notebook Home row checked" },
      ];
    case "sequencing-verification":
      return [
        { kind: "markdown" as const, title: "Reference", body: "- Source plasmid: [[ ]]\n- Expected feature/range:\n- Trace file(s):\n- Verification report: [[ ]]" },
        { kind: "markdown" as const, title: "Discrepancy Review", body: "- Identity:\n- Mismatches:\n- Insertions/deletions:\n- Frameshift:\n- Decision:" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Trace linked\n- [ ] Reference linked\n- [ ] Verification report created\n- [ ] Plasmid status updated if evidence supports it" },
        { kind: "markdown" as const, title: "Next Actions", body: "- Link trace files, run verification, create a verification report, and update the plasmid verification status only after review." },
      ];
    case "operation-report":
      return [
        { kind: "markdown" as const, title: "Review", body: "- Source: [[ ]]\n- Operation:\n- Output length/status:\n- Feature/provenance carryover:\n- Warnings/errors:\n- Created/modified files:\n- Next actions:" },
        { kind: "markdown" as const, title: "Inputs", body: "List input notes, selected features/ranges, parameters, and assumptions." },
        { kind: "markdown" as const, title: "Results", body: "Summarize outputs, warnings, created files, and review decisions." },
        { kind: "operation" as const, title: "Structured report", language: "json", body: JSON.stringify({ operation_name: "", status: "warning", artifacts: [] }, null, 2) },
      ];
    case "general":
    default:
      return [
        { kind: "markdown" as const, title: "Notes", body: "" },
        { kind: "markdown" as const, title: "Source Links", body: "- Source note: [[ ]]\n- Related output/report: [[ ]]" },
        { kind: "markdown" as const, title: "Review", body: "- [ ] Source notes linked\n- [ ] Next action clear" },
      ];
  }
}

function notebookKindForTemplate(template: NotebookTemplateId): string {
  if (template === "general") return "experiment";
  if (template === "operation-report") return "operation-report";
  if (template === "part-record") return "part";
  if (template === "assembly-level-record") return "assembly-level";
  if (template === "primer-record") return "primer";
  return "other";
}

function templateFrontmatter(template: NotebookTemplateId, title: string): Record<string, MolBioFrontmatterInputValue> {
  if (template === "article-record") return { authors: [], year: "", doi: "", title: "" };
  if (template === "part-record") return {
    "part-id": `part-${slugForTitle(title)}`,
    "part-status": "draft",
    "curation-status": "needs-review",
    "part-level": "L0",
    "level-slot": "unspecified",
    "part-role": "unspecified",
    "part-family": "",
    "part-module": "",
    "assembly-system": "Golden Gate",
    "assembly-grammar": "GoldenBraid",
    "fusion-sites": [],
    "domestication-status": "unreviewed",
    "source-links": [],
    "molbio-parent-notes": [],
    "inventory-stocks": [],
    "inventory-placeholders": [],
    "molbio-verification-status": "unverified",
  };
  if (template === "assembly-level-record") return {
    "assembly-level": "L1",
    "level-scope": "unspecified",
    "assembly-system": "Golden Gate",
    "assembly-grammar": "GoldenBraid",
    "curation-status": "needs-review",
    "accepted-fusion-sites": [],
    "level-slots": [],
    "part-roles": [],
    "entry-parts": [],
    "output-parts": [],
    "molbio-parent-notes": [],
    "source-links": [],
    "domestication-rules": {},
    "output-molecule-type": "DNA assembly",
    "molbio-verification-status": "unverified",
  };
  if (template === "primer-record") return {
    "sequence": "",
    "target-plasmid": "",
    "source-links": [],
    "inventory-stocks": [],
    "inventory-placeholders": [],
  };
  if (template === "sequencing-verification") return { "molbio-verification-status": "unverified" };
  return {};
}

function slugForTitle(title: string): string {
  return cleanTitle(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "part";
}

function dropUndefined(
  input: Record<string, MolBioFrontmatterInputValue | undefined>,
): Record<string, MolBioFrontmatterInputValue> {
  const out: Record<string, MolBioFrontmatterInputValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return out;
}

function researchObjectKindForTemplate(template: NotebookTemplateId): string | undefined {
  switch (template) {
    case "general":
      return "experiment";
    case "project-record":
      return "project";
    case "experiment-record":
      return "experiment";
    case "protocol-record":
      return "protocol";
    case "material-record":
      return "material";
    case "sample-record":
      return "sample";
    case "article-record":
      return "article";
    case "artifact-record":
      return "artifact";
    case "dataset-record":
      return "dataset";
    case "result-record":
      return "result";
    case "eln-sync-record":
      return "eln-sync";
    default:
      return undefined;
  }
}

function safeFileName(title: string): string {
  return cleanTitle(title).replace(/[\\/:*?"<>|#^[\]]+/g, "_").replace(/\s+/g, " ").trim() || "MolBio notebook entry";
}

function cleanTitle(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}
