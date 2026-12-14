// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { parseDocument } from "./plasmid/yaml-browser.ts";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { markdownBodyLines } from "./util/markdown-body-lines.ts";

// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isPrimerRecord, primerTableRecords } from "./plasmid/primer-record.ts";

export type ClassifiedKind = "plasmid" | "protein" | "primer-library" | "operation-report" | "msa" | "cloning-canvas" | "provenance" | "trace" | "inventory" | "project" | "experiment" | "protocol" | "article" | "artifact" | "dataset" | "eln-sync" | "material" | "result" | "sample" | "other";

export const NOTEBOOK_KIND_ORDER: readonly ClassifiedKind[] = [
  "plasmid",
  "protein",
  "primer-library",
  "operation-report",
  "msa",
  "cloning-canvas",
  "provenance",
  "trace",
  "inventory",
  "project",
  "experiment",
  "protocol",
  "article",
  "artifact",
  "dataset",
  "eln-sync",
  "material",
  "result",
  "sample",
  "other",
];

const KIND_ALIASES: Record<string, ClassifiedKind> = {
  plasmid: "plasmid", protein: "protein", primer: "primer-library", oligo: "primer-library",
  "primer-library": "primer-library", "operation-report": "operation-report", report: "operation-report", msa: "msa", alignment: "msa",
  "cloning-canvas": "cloning-canvas", provenance: "provenance", trace: "trace", inventory: "inventory",
  project: "project", experiment: "experiment", protocol: "protocol",
  article: "article", artifact: "artifact", dataset: "dataset", "eln-sync": "eln-sync",
  material: "material", result: "result", sample: "sample",
  "inventory-operation": "provenance", "inventory-transaction": "provenance",
};

export function declaredKind(value: unknown): ClassifiedKind | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().toLowerCase();
  return KIND_ALIASES[raw] ?? KIND_ALIASES[raw.replace(/^molbio-/, "")] ?? null;
}

export function researchKindForNote(fm: Record<string, unknown> | null | undefined): string | null {
  const raw = fm?.["molbio-research-kind"];
  if (typeof raw === "string" && raw.trim()) return raw.trim().toLowerCase();
  const type = fm?.type;
  if (typeof type !== "string") return null;
  return type.trim().toLowerCase().match(/^molbio-(article|artifact|material|sample|protocol|experiment|project|dataset|result|eln-sync)$/)?.[1] ?? null;
}

export function countNotebookKinds<T extends { kind: ClassifiedKind }>(rows: readonly T[]): Record<ClassifiedKind, number> {
  const counts = Object.fromEntries(NOTEBOOK_KIND_ORDER.map((kind) => [kind, 0])) as Record<ClassifiedKind, number>;
  for (const row of rows) counts[row.kind]++;
  return counts;
}

export function notebookKindFilterOptions(
  counts: Partial<Record<ClassifiedKind, number>>,
): Array<{ kind: ClassifiedKind; count: number }> {
  return NOTEBOOK_KIND_ORDER
    .filter((kind) => (counts[kind] ?? 0) > 0 || kind === "experiment" || kind === "protocol")
    .map((kind) => ({ kind, count: counts[kind] ?? 0 }));
}

export function noteDisplayName(input: {
  path: string;
  frontmatter?: Record<string, unknown> | null;
  constructName?: string | null;
  preferBasename?: boolean;
}): { title: string; secondary: string | null } {
  const explicitTitle = displayText(input.frontmatter?.title);
  const aliasValue = input.frontmatter?.aliases ?? input.frontmatter?.alias;
  const alias = (Array.isArray(aliasValue) ? aliasValue : [aliasValue])
    .map(displayText)
    .find((value): value is string => value != null) ?? null;
  const pathName = input.path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? input.path;
  const filename = pathName.replace(/\.[^.]+$/, "") || pathName;
  // A plasmid's file is its identity in Obsidian. GenBank accessions may be
  // aliases for search, but must not replace the name shown in every surface.
  const isPlasmid = input.frontmatter?.["molbio-kind"] === "plasmid"
    || input.frontmatter?.type === "plasmid"
    || input.preferBasename === true;
  const title = isPlasmid ? filename : explicitTitle ?? alias ?? filename;
  const constructName = displayText(input.constructName);
  return { title, secondary: !isPlasmid && constructName && constructName !== title ? constructName : null };
}

function displayText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Shared ATX/Setext headings, using the same active/container rules as tables. */
function primerMarkdownHeading(lines: ReturnType<typeof markdownBodyLines>, index: number): { level: number; title: string } | null {
  const line = lines[index];
  if (!line.active) return null;
  const atx = line.content.match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
  if (atx) return { level: atx[1].length, title: atx[2] };
  const next = lines[index + 1];
  const underline = next?.active && next.content.match(/^ {0,3}(=+|-+)[ \t]*$/);
  if (!underline || !line.content.trim() || /[|]/.test(line.content)
    || next.containers.length !== line.containers.length
    || !line.containers.every((parent, i) => next.containers[i] === parent)) return null;
  return { level: underline[1][0] === "=" ? 1 : 2, title: line.content.trim() };
}

/** Exact library headings identify a note; only level-one titles scope the whole body. */
export function hasPrimerLibraryHeading(content: string, topLevelOnly = false): boolean {
  const lines = markdownBodyLines(content);
  return lines.some((line, index) => {
    const heading = !line.contained && primerMarkdownHeading(lines, index);
    return !!heading && (!topLevelOnly || heading.level === 1)
      && (/^Primer library$/i.test(heading.title) || heading.level === 1 && /^Primers$/i.test(heading.title));
  });
}

/** A descriptive primer heading applies only until its next sibling/ancestor. */
export function primerSectionLines(content: string): ReturnType<typeof markdownBodyLines> {
  let scopes: Array<{ level: number; containers: ReturnType<typeof markdownBodyLines>[number]["containers"] }> = [];
  const lines = markdownBodyLines(content);
  return lines.filter((line, index) => {
    // A heading inside a callout/list cannot borrow rows after that container closes.
    scopes = scopes.filter(scope => scope.containers.every((parent, i) => line.containers[i] === parent));
    if (line.active) {
      const heading = primerMarkdownHeading(lines, index);
      if (heading) {
        scopes = scopes.filter(scope => scope.containers.length < line.containers.length || heading.level > scope.level);
        if (/^(?:(?:[^\r\n]*[ \t])?primers|Primer library):?[ \t]*$/i.test(heading.title)) {
          scopes.push({ level: heading.level, containers: line.containers });
        }
      } else if (/^[ \t]*primers:[ \t]*$/i.test(line.content)) scopes.push({ level: 7, containers: line.containers });
    }
    return scopes.length > 0;
  });
}

export function classifyNotebookKind(input: {
  frontmatter?: Record<string, unknown> | null;
  content?: string;
  path?: string;
  hasPlasmid?: boolean;
}): ClassifiedKind {
  const fm = input.frontmatter;
  const rawContent = input.content ?? "";
  const frontmatter = rawContent.match(/^\uFEFF?---[ \t]*\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/);
  const content = frontmatter ? rawContent.slice(frontmatter[0].length)
    : /^\uFEFF?---[ \t]*\r?\n/.test(rawContent) ? "" : rawContent;
  if (/(?:`{3,}|~{3,})molbio-msa\b/i.test(content)) return "msa";
  const explicit = declaredKind(fm?.["molbio-kind"]);
  if (explicit && explicit !== "other") return explicit;
  const byType = declaredKind(fm?.type);
  if (byType) return byType;
  const researchKind = researchKindForNote(fm);
  if (researchKind && researchKind in KIND_ALIASES) return KIND_ALIASES[researchKind];
  if (researchKind === "project" || researchKind === "experiment" || researchKind === "protocol") return researchKind;
  if (researchKind) return "other";
  const path = input.path ?? "";
  // Operation provenance is structured YAML evidence, not Markdown prose.
  if (/```molbio-report\b|molbio-operation|Operation Summary/i.test(content)
    || /^(?:type:[ \t]*molbio-operation\b|molbio-operation[ \t]*:)/im.test(frontmatter?.[1] ?? "")) return "operation-report";
  if (input.hasPlasmid || /```plasmid\b/i.test(content)) return "plasmid";
  if (/\.canvas$/i.test(path)) return "cloning-canvas";
  if (/\.(ab1|abi|scf)$/i.test(path)) return "trace";
  if (/```protein\b/.test(content) || fm?.source === "MolBio translation") return "protein";
  // Both Markdown rules require this literal in the body. An ordinary note
  // need not build two complete line trees; YAML records below are independent.
  const mayHavePrimerSection = /primer/i.test(content);
  if (mayHavePrimerSection && hasPrimerLibraryHeading(content)) return "primer-library";
  let records = fm?.primers;
  if (records === undefined) {
    const yaml = frontmatter?.[1];
    if (yaml && /^[ \t]*primers:/m.test(yaml)) {
      try {
        const document = parseDocument(yaml, { logLevel: "silent" });
        if (!document.errors.length) records = document.toJS({ maxAliasCount: 50 })?.primers;
      } catch { /* Malformed metadata cannot identify a primer list. */ }
    }
  }
  if (Array.isArray(records) && (records.length === 0 || records.some(isPrimerRecord))) return "primer-library";
  // A real YAML record outweighs incidental prose headings. A primer section
  // alone still does not change what an experiment or protocol is.
  if (/^#{1,3}\s*(?:Experiment(?: record)?|Experiment overview|Hypothesis|Observations)\b/im.test(content)) return "experiment";
  if (/^#{1,3}\s*(?:Protocol(?: record)?|Protocol overview|Procedure|Steps)\b/im.test(content)) return "protocol";
  if (mayHavePrimerSection && primerTableRecords(primerSectionLines(content)).length > 0) return "primer-library";
  return "other";
}

/** Registration records shared by the Notebook and the artifact inbox. */
export function registeredNotebookArtifacts(fm: Record<string, unknown> | null | undefined): Array<{
  name: string; path?: string; filename?: string; checksum?: string;
}> {
  const records = [fm?.artifacts, fm?.["molbio-artifacts"]].flatMap((value) => Array.isArray(value) ? value : []);
  const directPath = displayText(fm?.artifact_path) ?? displayText(fm?.file_path)
    ?? (researchKindForNote(fm) === "artifact" ? displayText(fm?.path) : null);
  if (directPath) records.push({ path: directPath, checksum: fm?.checksum ?? fm?.sha256 });
  return records.flatMap((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const path = displayText(raw.path) ?? undefined;
    const filename = displayText(raw.filename) ?? undefined;
    const name = displayText(raw.name) ?? filename ?? path;
    if (!name) return [];
    return [{ name, path, filename, checksum: displayText(raw.checksum) ?? displayText(raw.sha256) ?? undefined }];
  });
}

/** One short about line; type and workflow status already have columns. */
export function notebookAboutLine(row: {
  kind: string; summary: string; frontmatter?: Record<string, unknown>; content?: string; parents: string[];
}): string {
  const fm = row.frontmatter;
  const links = [...new Set([
    ...[fm?.project, fm?.plasmid, fm?.protocol, fm?.source_note].flatMap((value) => Array.isArray(value) ? value : [value]),
    ...row.parents,
    ...Array.from((row.content ?? "").matchAll(/\[\[[^\]]+\]\]/g), (match) => match[0]),
  ].filter((value): value is string => typeof value === "string" && !!value.trim())
    // Table cells escape the pipe before a link alias.
    .map((value) => value.replace(/^\[\[|\]\]$/g, "").split(/\\?\|/, 1)[0].trim().replace(/\.md$/i, "").split("/").pop()!)
    .filter(Boolean))];
  const description = displayText(fm?.description) ?? displayText(fm?.summary);
  if (links.length) return links.slice(0, 3).join(" · ");
  if (description) return description.slice(0, 160);
  const summary = row.summary.replace(/^(?:Experiment|Protocol|Operation report|Project|Article|Artifact|Dataset|Result|Sample|Material)(?: note)?(?: · .*)?$/i, "");
  return summary || "—";
}
