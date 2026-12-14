import type { UniProtEntry } from "./types";
import { missingProteinHttpTransport, type ProteinHttpTransport } from "./http";

const UNIPROT_BASE = "https://rest.uniprot.org/uniprotkb";

/** Ordered, non-empty feature-name queries; exact name wins over fallbacks. */
export function uniProtGeneQueries(name: string): string[] {
  const gene = name.trim();
  return [...new Set([
    gene,
    gene.replace(/[-\s]?(?:[α-ω]|alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega)$/i, ""),
    gene.split(/[\s(]/, 1)[0],
  ])].filter(Boolean);
}

/**
 * Search UniProt for a protein by gene name and optional organism.
 * Returns top 5 matches sorted by relevance.
 *
 * API: GET https://rest.uniprot.org/uniprotkb/search
 *   ?query=gene_exact:{gene}+AND+organism_id:{taxId}
 *   &fields=accession,gene_names,organism_name,organism_id,xref_pdb,protein_name
 *   &format=json&size=5
 */
export async function searchUniProt(
  geneName: string,
  taxId?: number,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<UniProtEntry[]> {
  const gene = (geneName ?? "").trim();
  if (!gene) {
    throw new Error("UniProt search requires a non-empty gene name.");
  }
  if (taxId !== undefined && (!Number.isFinite(taxId) || taxId <= 0)) {
    throw new Error(
      `UniProt search taxId must be a positive NCBI taxon ID, got ${taxId}.`,
    );
  }
  let query = `gene_exact:${encodeURIComponent(gene)}`;
  if (taxId !== undefined) {
    query += `+AND+organism_id:${taxId}`;
  }
  const fields =
    "accession,gene_names,organism_name,organism_id,xref_pdb,protein_name";
  const url = `${UNIPROT_BASE}/search?query=${query}&fields=${fields}&format=json&size=5`;

  const resp = await transport(url, { signal });
  if (!resp.ok) {
    const taxFragment = taxId !== undefined ? ` (taxId=${taxId})` : "";
    throw new Error(
      `UniProt search failed for gene "${gene}"${taxFragment}: ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  const data: unknown = await resp.json();
  const results = (data as { results?: unknown[] }).results;
  if (!Array.isArray(results)) return [];
  return results.map(parseUniProtResult);
}

/**
 * Fetch the raw amino-acid sequence for a UniProt accession.
 * API: GET https://rest.uniprot.org/uniprotkb/{accession}.fasta
 *
 * Returns the bare residue string (FASTA header stripped, whitespace
 * removed) or null when the accession has no sequence record (HTTP 404).
 */
export async function fetchUniProtSequence(
  accession: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<string | null> {
  const acc = (accession ?? "").trim();
  if (!acc) {
    throw new Error("UniProt sequence fetch requires a non-empty accession.");
  }
  const url = `${UNIPROT_BASE}/${encodeURIComponent(acc)}.fasta`;
  const resp = await transport(url, { signal });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(
      `UniProt sequence fetch failed for ${acc}: ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  const fasta = await resp.text();
  const residues = fasta
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.startsWith(">"))
    .join("")
    .replace(/\s+/g, "");
  return residues.length > 0 ? residues : null;
}

/**
 * Fetch a single UniProt entry by known accession.
 * API: GET https://rest.uniprot.org/uniprotkb/{accession}?format=json
 */
export async function fetchUniProtEntry(
  accession: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<UniProtEntry | null> {
  const acc = (accession ?? "").trim();
  if (!acc) {
    throw new Error("UniProt entry fetch requires a non-empty accession.");
  }
  const url = `${UNIPROT_BASE}/${encodeURIComponent(acc)}?format=json`;
  const resp = await transport(url, { signal });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(
      `UniProt entry fetch failed for ${acc}: ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  const data: unknown = await resp.json();
  return parseUniProtResult(data);
}

// Internal: parse the JSON response into UniProtEntry
function parseUniProtResult(data: unknown): UniProtEntry {
  const d = data as Record<string, unknown>;

  const accession =
    typeof d["primaryAccession"] === "string" ? d["primaryAccession"] : "";

  // Parse gene names
  const genesRaw = Array.isArray(d["genes"]) ? d["genes"] : [];
  let geneName = "";
  const geneNames: string[] = [];

  for (const g of genesRaw as Record<string, unknown>[]) {
    const geneNameObj = g["geneName"] as Record<string, unknown> | undefined;
    const primaryName =
      geneNameObj && typeof geneNameObj["value"] === "string"
        ? geneNameObj["value"]
        : "";
    if (primaryName) {
      if (!geneName) geneName = primaryName;
      geneNames.push(primaryName);
    }
    const synonymsRaw = Array.isArray(g["synonyms"]) ? g["synonyms"] : [];
    for (const syn of synonymsRaw as Record<string, unknown>[]) {
      if (typeof syn["value"] === "string") {
        geneNames.push(syn["value"]);
      }
    }
  }

  // Organism
  const organismObj = d["organism"] as Record<string, unknown> | undefined;
  const organism =
    organismObj && typeof organismObj["scientificName"] === "string"
      ? organismObj["scientificName"]
      : "";
  const taxId =
    organismObj && typeof organismObj["taxonId"] === "number"
      ? organismObj["taxonId"]
      : 0;

  // PDB cross-references
  const xrefs = Array.isArray(d["uniProtKBCrossReferences"])
    ? (d["uniProtKBCrossReferences"] as Record<string, unknown>[])
    : [];
  const pdbIds: string[] = xrefs
    .filter((x) => x["database"] === "PDB" && typeof x["id"] === "string")
    .map((x) => x["id"] as string);

  // Description
  const protDesc = d["proteinDescription"] as Record<string, unknown> | undefined;
  let description = "";
  if (protDesc) {
    const recName = protDesc["recommendedName"] as
      | Record<string, unknown>
      | undefined;
    if (recName) {
      const fullName = recName["fullName"] as
        | Record<string, unknown>
        | undefined;
      if (fullName && typeof fullName["value"] === "string") {
        description = fullName["value"];
      }
    }
    // Fall back to submittedName
    if (!description) {
      const submitted = Array.isArray(protDesc["submittedNames"])
        ? (protDesc["submittedNames"] as Record<string, unknown>[])[0]
        : undefined;
      if (submitted) {
        const fullName = submitted["fullName"] as
          | Record<string, unknown>
          | undefined;
        if (fullName && typeof fullName["value"] === "string") {
          description = fullName["value"];
        }
      }
    }
  }

  return { accession, geneName, geneNames, organism, taxId, pdbIds, description };
}
