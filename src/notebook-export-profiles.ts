/**
 * notebook-export-profiles.ts - Standards-oriented export profile planning.
 *
 * The core export planner already builds a linked research-object RO-Crate.
 * This layer names the adjacent archive/profile targets a local workshop vault
 * needs: RO-Crate metadata, .eln envelope plan, ISA study/assay summaries, and
 * BioCompute-style computational run provenance.
 */

import type { NotebookExportPlan } from "./notebook-export-plan";
import type { ResearchArtifact, ResearchObject } from "./notebook-research";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";

export type NotebookExportProfile = "ro-crate" | "eln" | "isa-json" | "isa-tab" | "biocompute";

export interface BioComputeRunInput {
  id?: string;
  name?: string;
  description?: string;
  operation?: string;
  software?: string;
  softwareVersion?: string;
  createdAt?: string;
  actor?: string;
  inputs?: string[];
  outputs?: string[];
  parameters?: Record<string, unknown>;
  errors?: string[];
}

export interface NotebookExportProfilePlanInput {
  plan: NotebookExportPlan;
  profiles?: NotebookExportProfile[];
  packageFolder?: string;
  generatedAt?: string;
  biocomputeRuns?: BioComputeRunInput[];
}

export interface NotebookExportProfileEntry {
  profile: NotebookExportProfile;
  path: string;
  mediaType: string;
  role: "metadata" | "archive-plan" | "study-metadata" | "workflow-provenance";
  content: string;
  description: string;
}

export interface NotebookExportProfilePlan {
  generatedAt: string;
  rootTitle: string;
  profiles: NotebookExportProfile[];
  entries: NotebookExportProfileEntry[];
  warnings: string[];
}

const DEFAULT_PROFILES: readonly NotebookExportProfile[] = ["ro-crate", "eln", "isa-json", "biocompute"];

export function buildNotebookExportProfilePlan(input: NotebookExportProfilePlanInput): NotebookExportProfilePlan {
  if (!input || typeof input !== "object") throw new Error("profile plan input is required");
  if (!input.plan || typeof input.plan !== "object") throw new Error("plan is required");
  const profiles = normalizeProfiles(input.profiles);
  const generatedAt = normalizeDate(input.generatedAt) ?? new Date().toISOString();
  const packageFolder = cleanPath(input.packageFolder) || "MolBio Export";
  const entries: NotebookExportProfileEntry[] = [];
  const warnings = [...(input.plan.warnings ?? []).map((warning) => `${warning.code}: ${warning.message}`)];

  for (const profile of profiles) {
    if (profile === "ro-crate") entries.push(roCrateEntry(input.plan));
    else if (profile === "eln") entries.push(elnEntry(input.plan, packageFolder, generatedAt));
    else if (profile === "isa-json") entries.push(isaJsonEntry(input.plan, generatedAt));
    else if (profile === "isa-tab") entries.push(...isaTabEntries(input.plan, generatedAt));
    else if (profile === "biocompute") entries.push(biocomputeEntry(input.plan, input.biocomputeRuns ?? [], generatedAt));
  }

  if (profiles.includes("eln") && !profiles.includes("ro-crate")) {
    warnings.push(".eln is a zipped RO-Crate profile; include ro-crate when materializing the archive.");
  }
  if ((profiles.includes("isa-json") || profiles.includes("isa-tab")) && input.plan.researchObjects.length === 0) {
    warnings.push("ISA export profile has no research objects to map into investigation/study/assay metadata.");
  }

  return {
    generatedAt,
    rootTitle: input.plan.root?.title ?? "MolBio export",
    profiles,
    entries,
    warnings: [...new Set(warnings)].sort(),
  };
}

function roCrateEntry(plan: NotebookExportPlan): NotebookExportProfileEntry {
  return {
    profile: "ro-crate",
    path: plan.roCrateMetadataPath || "ro-crate-metadata.json",
    mediaType: "application/ld+json",
    role: "metadata",
    content: plan.roCrateMetadataJson,
    description: "RO-Crate JSON-LD metadata for the linked MolBio research-object graph.",
  };
}

function elnEntry(plan: NotebookExportPlan, packageFolder: string, generatedAt: string): NotebookExportProfileEntry {
  const safeRoot = safeSegment(plan.root?.title ?? "molbio-export");
  const payload = {
    profile: "eln",
    mediaType: "application/vnd.eln+zip",
    generatedAt,
    archiveName: `${safeRoot}.eln`,
    rootFolder: packageFolder,
    roCrateMetadataPath: plan.roCrateMetadataPath || "ro-crate-metadata.json",
    requiredEntries: [
      plan.roCrateMetadataPath || "ro-crate-metadata.json",
      ...plan.manifestEntries.map((entry) => entry.manifestPath),
    ],
    noteCount: plan.researchObjects.length,
    artifactCount: plan.artifacts.length,
  };
  return {
    profile: "eln",
    path: `${safeRoot}.eln.plan.json`,
    mediaType: "application/json",
    role: "archive-plan",
    content: stableJson(payload),
    description: ".eln archive plan: a ZIP with one root folder containing the RO-Crate package.",
  };
}

function isaJsonEntry(plan: NotebookExportPlan, generatedAt: string): NotebookExportProfileEntry {
  const objects = plan.researchObjects;
  const payload = {
    "@context": "https://isa-tools.org/",
    investigation: {
      identifier: plan.root.id ?? safeSegment(plan.root.title),
      title: plan.root.title,
      description: plan.root.summary ?? "",
      submissionDate: localDate(generatedAt),
      publications: objects.filter((object) => object.kind === "article").map(publicationForIsa),
      studies: [{
        identifier: `${safeSegment(plan.root.title)}-study`,
        title: plan.root.title,
        materials: objects.filter((object) => object.kind === "sample" || object.kind === "material").map(materialForIsa),
        protocols: objects.filter((object) => object.kind === "protocol").map(protocolForIsa),
        assays: objects.filter((object) => object.kind === "experiment" || object.kind === "result" || object.kind === "dataset").map(assayForIsa),
      }],
    },
  };
  return {
    profile: "isa-json",
    path: "isa/investigation.isa.json",
    mediaType: "application/json",
    role: "study-metadata",
    content: stableJson(payload),
    description: "ISA-JSON-style investigation/study/assay summary derived from MolBio research objects.",
  };
}

function isaTabEntries(plan: NotebookExportPlan, generatedAt: string): NotebookExportProfileEntry[] {
  const investigation = [
    "Investigation Identifier\tInvestigation Title\tInvestigation Description\tInvestigation Submission Date",
    [
      plan.root.id ?? safeSegment(plan.root.title),
      plan.root.title,
      plan.root.summary ?? "",
      localDate(generatedAt),
    ].map(tsvCell).join("\t"),
  ].join("\n");
  const studyRows = [
    "Study Identifier\tStudy Title\tStudy Design Type\tStudy File Name",
    [safeSegment(plan.root.title), plan.root.title, "MolBio notebook export", "s_molbio_study.txt"].map(tsvCell).join("\t"),
  ].join("\n");
  const assayRows = [
    "Sample Name\tProtocol REF\tRaw Data File\tProcessed Data File",
    ...plan.researchObjects
      .filter((object) => object.kind === "sample" || object.kind === "experiment" || object.kind === "result" || object.kind === "dataset")
      .map((object) => [
        object.title,
        firstProtocol(plan.researchObjects),
        firstArtifactPath(object.artifacts),
        object.kind === "dataset" || object.kind === "result" ? firstArtifactPath(object.artifacts) : "",
      ].map(tsvCell).join("\t")),
  ].join("\n");
  return [
    {
      profile: "isa-tab",
      path: "isa/i_investigation.txt",
      mediaType: "text/tab-separated-values",
      role: "study-metadata",
      content: investigation,
      description: "ISA-Tab investigation file.",
    },
    {
      profile: "isa-tab",
      path: "isa/s_molbio_study.txt",
      mediaType: "text/tab-separated-values",
      role: "study-metadata",
      content: studyRows,
      description: "ISA-Tab study file.",
    },
    {
      profile: "isa-tab",
      path: "isa/a_molbio_assay.txt",
      mediaType: "text/tab-separated-values",
      role: "study-metadata",
      content: assayRows,
      description: "ISA-Tab assay file.",
    },
  ];
}

function biocomputeEntry(plan: NotebookExportPlan, runs: BioComputeRunInput[], generatedAt: string): NotebookExportProfileEntry {
  const normalizedRuns = runs.length > 0 ? runs : defaultRunsFromPlan(plan);
  const payload = {
    object_id: `urn:molbio:bco:${plan.root.id ?? safeSegment(plan.root.title)}`,
    spec_version: "IEEE-2791-2020-inspired",
    etag: plan.roCrateMetadataPath,
    provenance_domain: {
      name: plan.root.title,
      version: generatedAt,
      created: generatedAt,
      contributors: normalizedRuns.map((run) => run.actor).filter(Boolean),
    },
    usability_domain: [plan.root.summary ?? "MolBio notebook export"],
    description_domain: {
      keywords: [...new Set(plan.researchObjects.flatMap((object) => object.tags ?? []))],
      pipeline_steps: normalizedRuns.map((run, index) => ({
        step_number: index + 1,
        name: run.name ?? run.operation ?? `step-${index + 1}`,
        description: run.description ?? "",
        version: run.softwareVersion,
      })),
    },
    execution_domain: {
      script: normalizedRuns.map((run) => run.software ?? run.operation ?? "molbio-operation"),
    },
    parametric_domain: normalizedRuns.flatMap((run) => Object.entries(run.parameters ?? {}).map(([param, value]) => ({ step: run.name ?? run.operation, param, value }))),
    io_domain: {
      input_subdomain: normalizedRuns.flatMap((run) => run.inputs ?? []).map((uri) => ({ uri })),
      output_subdomain: normalizedRuns.flatMap((run) => run.outputs ?? []).map((uri) => ({ uri })),
    },
    error_domain: normalizedRuns.flatMap((run) => run.errors ?? []),
  };
  return {
    profile: "biocompute",
    path: "biocompute/biocompute-object.json",
    mediaType: "application/json",
    role: "workflow-provenance",
    content: stableJson(payload),
    description: "BioCompute-style workflow provenance record for computational MolBio operations.",
  };
}

function normalizeProfiles(input: NotebookExportProfile[] | undefined): NotebookExportProfile[] {
  const source = input && input.length > 0 ? input : [...DEFAULT_PROFILES];
  const allowed = new Set<NotebookExportProfile>(["ro-crate", "eln", "isa-json", "isa-tab", "biocompute"]);
  return [...new Set(source.filter((profile): profile is NotebookExportProfile => allowed.has(profile)))];
}

function publicationForIsa(object: ResearchObject): Record<string, unknown> {
  return {
    title: object.title,
    doi: object.doi,
    pubMedId: object.identifiers?.find((id) => id.scheme === "pmid")?.value,
  };
}

function materialForIsa(object: ResearchObject): Record<string, unknown> {
  return {
    name: object.title,
    materialType: object.kind,
    characteristics: object.metadata ?? {},
  };
}

function protocolForIsa(object: ResearchObject): Record<string, unknown> {
  return {
    name: object.title,
    uri: object.identifiers?.find((id) => id.scheme === "url")?.value ?? object.source,
    description: object.summary,
  };
}

function assayForIsa(object: ResearchObject): Record<string, unknown> {
  return {
    filename: `${safeSegment(object.title)}.txt`,
    measurementType: object.kind,
    technologyType: "MolBio notebook",
    dataFiles: (object.artifacts ?? []).map((artifact) => artifact.path ?? artifact.filename ?? artifact.name),
  };
}

function defaultRunsFromPlan(plan: NotebookExportPlan): BioComputeRunInput[] {
  return plan.manifestEntries
    .filter((entry) => entry.kind === "operation-report")
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      operation: "molbio-operation-report",
      inputs: [],
      // Written metadata names the projected source, never a withheld name.
      outputs: [entry.emittedSourcePath ?? entry.sourcePath ?? entry.manifestPath],
    }));
}

function firstProtocol(objects: ResearchObject[]): string {
  return objects.find((object) => object.kind === "protocol")?.title ?? "";
}

function firstArtifactPath(artifacts: ResearchArtifact[] | undefined): string {
  const artifact = artifacts?.[0];
  return artifact?.path ?? artifact?.filename ?? artifact?.name ?? "";
}

function normalizeDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (!Number.isFinite(Date.parse(value))) throw new Error(`generatedAt is not a valid date/time: ${value}`);
  return new Date(value).toISOString();
}

function cleanPath(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^\/+|\/+$/g, "") : "";
}

function safeSegment(value: string): string {
  return (value || "molbio-export").replace(/[^A-Za-z0-9._ -]+/g, "-").replace(/\s+/g, " ").trim().replace(/\s/g, "-") || "molbio-export";
}

function tsvCell(value: unknown): string {
  return String(value ?? "").replace(/\t/g, " ").replace(/\r?\n/g, " ");
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value), null, 2) + "\n";
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) Object.defineProperty(out, key, { value: sortJson(child), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return value;
}
