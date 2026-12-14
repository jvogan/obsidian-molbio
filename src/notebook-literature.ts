/**
 * notebook-literature.ts - Pure literature metadata helpers.
 *
 * This module intentionally has no Obsidian imports and performs no network
 * access. Callers can fetch Crossref JSON elsewhere, then map it here.
 */

import {
  buildResearchObjectNote,
  deriveCitekey,
  normalizeDoi as normalizeResearchDoi,
  type ResearchArtifact,
  type ResearchCitation,
  type ResearchIdentifier,
  type ResearchObject,
} from "./notebook-research";

export interface CrossrefWorkResponse {
  status?: string;
  message?: CrossrefWorkMessage;
}

export interface CrossrefWorkMessage {
  DOI?: string;
  URL?: string;
  title?: string[];
  subtitle?: string[];
  "container-title"?: string[];
  "short-container-title"?: string[];
  volume?: string;
  issue?: string;
  page?: string;
  ISSN?: string[];
  "issn-type"?: Array<{ type?: string; value?: string }>;
  author?: CrossrefAuthor[];
  issued?: CrossrefDate;
  published?: CrossrefDate;
  "published-print"?: CrossrefDate;
  "published-online"?: CrossrefDate;
  created?: CrossrefDate;
  "article-number"?: string;
  PMID?: string;
  pmid?: string;
  "clinical-trial-number"?: Array<{ "clinical-trial-number"?: string; registry?: string }>;
}

export interface CrossrefAuthor {
  given?: string;
  family?: string;
  name?: string;
  ORCID?: string;
  sequence?: string;
}

export interface CrossrefDate {
  "date-parts"?: number[][];
}

export interface ArticleDraftOptions {
  pdfArtifactPath?: string;
  pdfName?: string;
  createdAt?: string;
  source?: string;
  summary?: string;
  body?: string;
  tags?: string[];
  /** The folder the note goes in; see buildResearchObjectNote. */
  folder?: string;
}

const CROSSREF_WORKS_BASE_URL = "https://api.crossref.org/works";
const DOI_CANDIDATE_RE = /(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)/gi;
const DOI_FILENAME_CANDIDATE_RE = /(?:^|[^A-Z0-9])(10\.\d{4,9}[_-][-._;()A-Z0-9]+)/gi;

export function normalizeDoiInput(value: string | undefined | null): string {
  return normalizeResearchDoi(value);
}

export function extractDoiCandidates(text: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawDoiCandidates(text)) {
    const doi = normalizeDoiInput(trimDoiCandidate(raw));
    if (!doi || seen.has(doi)) continue;
    seen.add(doi);
    candidates.push(doi);
  }
  return candidates;
}

export function firstDoiCandidate(text: string): string | undefined {
  return extractDoiCandidates(text)[0];
}

export function buildCrossrefWorkUrl(doi: string, baseUrl = CROSSREF_WORKS_BASE_URL): string {
  const normalized = normalizeDoiInput(doi);
  if (!normalized) throw new Error("DOI is required to build a Crossref work URL");
  return `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(normalized)}`;
}

export function crossrefWorkToCitation(input: CrossrefWorkResponse | CrossrefWorkMessage): ResearchCitation {
  const work = crossrefWorkMessage(input);
  const title = firstText(work.title) || "Untitled article";
  const citation: ResearchCitation = {
    title,
    doi: normalizeDoiInput(work.DOI) || undefined,
    url: cleanText(work.URL),
    year: crossrefYear(work),
    journal: firstText(work["container-title"]) || firstText(work["short-container-title"]) || undefined,
    volume: cleanText(work.volume),
    issue: cleanText(work.issue),
    pages: cleanText(work.page ?? work["article-number"]),
    authors: (work.author ?? []).map((author) => ({
      given: cleanText(author.given),
      family: cleanText(author.family),
      name: cleanText(author.name ?? [author.given, author.family].filter(Boolean).join(" ")),
      orcid: normalizeOrcid(author.ORCID),
    })).filter((author) => author.name || author.family),
    identifiers: crossrefIdentifiers(work),
  };
  citation.citekey = deriveCitekey(citation);
  return dropUndefined({ ...citation }) as ResearchCitation;
}

export function crossrefWorkToResearchObject(
  input: CrossrefWorkResponse | CrossrefWorkMessage,
  options: ArticleDraftOptions = {},
): ResearchObject {
  const citation = crossrefWorkToCitation(input);
  const identifiers = citation.identifiers ?? [];
  const artifacts = options.pdfArtifactPath ? [pdfArtifact(options.pdfArtifactPath, options.pdfName, identifiers)] : undefined;
  return dropUndefined({
    kind: "article",
    title: citation.title,
    createdAt: options.createdAt,
    summary: options.summary,
    source: options.source ?? "Crossref",
    doi: citation.doi,
    citekey: citation.citekey,
    citation,
    identifiers,
    artifacts,
    tags: options.tags,
    body: options.body,
  }) as ResearchObject;
}

export function buildArticleNoteDraft(
  input: CrossrefWorkResponse | CrossrefWorkMessage,
  options: ArticleDraftOptions = {},
): ReturnType<typeof buildResearchObjectNote> {
  return buildResearchObjectNote(crossrefWorkToResearchObject(input, options), options);
}

function crossrefYear(work: CrossrefWorkMessage): number | undefined {
  for (const date of [work.issued, work.published, work["published-print"], work["published-online"], work.created]) {
    const year = date?.["date-parts"]?.[0]?.[0];
    if (typeof year === "number" && Number.isFinite(year)) return year;
  }
  return undefined;
}

function crossrefWorkMessage(input: CrossrefWorkResponse | CrossrefWorkMessage): CrossrefWorkMessage {
  return isCrossrefWorkResponse(input) ? input.message ?? {} : input;
}

function isCrossrefWorkResponse(input: CrossrefWorkResponse | CrossrefWorkMessage): input is CrossrefWorkResponse {
  return Object.prototype.hasOwnProperty.call(input, "message");
}

function crossrefIdentifiers(work: CrossrefWorkMessage): ResearchIdentifier[] {
  const identifiers: ResearchIdentifier[] = [];
  const doi = normalizeDoiInput(work.DOI);
  if (doi) identifiers.push({ scheme: "doi", value: doi });
  const url = cleanText(work.URL);
  if (url) identifiers.push({ scheme: "url", value: url });
  for (const issn of work.ISSN ?? []) {
    const value = cleanText(issn);
    if (value) identifiers.push({ scheme: "other", value: `issn:${value}` });
  }
  for (const entry of work["issn-type"] ?? []) {
    const value = cleanText(entry.value);
    if (value && !(work.ISSN ?? []).includes(value)) identifiers.push({ scheme: "other", value: `issn:${value}` });
  }
  const pmid = cleanText(work.PMID ?? work.pmid);
  if (pmid) identifiers.push({ scheme: "pmid", value: pmid.replace(/^pmid:\s*/i, "") });
  return dedupeIdentifiers(identifiers);
}

function pdfArtifact(path: string, name: string | undefined, identifiers: ResearchIdentifier[]): ResearchArtifact {
  const filename = path.split(/[\\/]/).pop()?.trim() || "article.pdf";
  return {
    name: cleanText(name) || filename,
    path,
    filename,
    mimeType: "application/pdf",
    kind: "pdf",
    identifiers,
    description: "Local PDF for this article.",
  };
}

function firstText(values: string[] | undefined): string {
  return cleanText(values?.find((value) => (cleanText(value) ?? "").length > 0) ?? "") ?? "";
}

function cleanText(value: string | undefined | null): string | undefined {
  const clean = value?.replace(/\s+/g, " ").trim();
  return clean || undefined;
}

function rawDoiCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (const match of text.matchAll(DOI_CANDIDATE_RE)) candidates.push(match[1]);
  for (const match of text.matchAll(DOI_FILENAME_CANDIDATE_RE)) candidates.push(match[1].replace(/^10\.(\d{4,9})[_-]/i, "10.$1/"));
  return candidates;
}

function trimDoiCandidate(value: string): string {
  return value
    .replace(/[<>"'\]\s]+$/g, "")
    .replace(/[.,;:!?]+$/g, "")
    .replace(/\.(?:pdf|html?|xml|txt|ris|bib)$/i, "")
    .replace(/\)+$/g, (suffix, offset, input) => {
      const open = (input.slice(0, offset).match(/\(/g) ?? []).length;
      const close = (input.slice(0, offset).match(/\)/g) ?? []).length;
      return close < open ? suffix : "";
    });
}

function normalizeOrcid(value: string | undefined): string | undefined {
  return cleanText(value)?.replace(/^https?:\/\/orcid\.org\//i, "");
}

function dedupeIdentifiers(identifiers: ResearchIdentifier[]): ResearchIdentifier[] {
  const seen = new Set<string>();
  const result: ResearchIdentifier[] = [];
  for (const identifier of identifiers) {
    const key = `${identifier.scheme}:${identifier.value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(identifier);
  }
  return result;
}

function dropUndefined<T extends Record<string, unknown>>(input: T): T {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      Object.defineProperty(output, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return output as T;
}
