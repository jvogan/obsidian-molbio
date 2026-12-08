/**
 * regulatory.ts — curated regulatory-feature loader for E. coli K-12.
 *
 * NCBI's feature-table response for prokaryotic genomes does not include
 * promoter / terminator / regulatory / RBS feature types (RefSeq curation
 * omits them by editorial choice). RegulonDB v14 holds the canonical
 * dataset, but at the time of writing their public site serves data only
 * through a React-driven download flow that resists direct fetch.
 *
 * This module provides a literature-sourced starter set bundled as JSON
 * under `assets/regulondb/ecoli-k12-starter.json`. The loader is keyed
 * by accession so consumers can call `loadRegulatoryFeatures(app, accession)`
 * and receive a filtered view scoped to NC_000913.3 (returns an empty
 * array for any other accession). Coordinates are absolute on NC_000913.3,
 * compatible with the OperonGene shape in `operon-context.ts`.
 *
 * The starter dataset is intentionally small (~15 features) — enough to
 * demonstrate the SBOL Visual 3.0 glyph pipeline end-to-end on common
 * teaching examples (lac, trp, ara, gal, rrnB). Expansion path is
 * documented in `assets/regulondb/ecoli-k12-starter.json`.
 */

import type { App } from "obsidian";
import { MOLBIO_PLUGIN_ID, LEGACY_MOLBIO_PLUGIN_ID } from "../plugin-id";
import { downloadVerifiedReleaseAsset } from "../runtime-release-assets";
import type { OperonGene } from "../operon-context";
import { verifyCachedBytes } from "../verified-cache";

// ── Public types ─────────────────────────────────────────────────────────────

/** Feature types our starter set carries. Keep aligned with operon-modal dispatch. */
export type RegulatoryFeatureType =
  | "promoter"
  | "terminator"
  | "regulatory"
  | "ribosome_binding_site";

/** Raw JSON shape for a single feature in `ecoli-k12-starter.json`. */
export interface RegulatoryFeatureRecord {
  id: string;
  name: string;
  type: RegulatoryFeatureType;
  subtype?: string;
  start: number;
  end: number;
  strand: 1 | -1;
  evidence?: string;
  regulates?: string;
  reference?: string;
}

/** Top-level JSON envelope. */
export interface RegulatoryDataset {
  schema_version: string;
  accession: string;
  organism: string;
  source: string;
  features: RegulatoryFeatureRecord[];
}

// ── Plugin asset resolution (mirrors offtarget-wasm pattern) ────────────────

const ASSET_PATH = "assets/regulondb/ecoli-k12-starter.json";
const ASSET_SIZE_BYTES = 5_598;
const ASSET_SHA256 = "5164906488a1527b7cf75d2ba5386384809ff36f1473bc23a472b6898862ad92";

let runtimePluginId = MOLBIO_PLUGIN_ID;

/** Plugin-load hook so the loader knows which install dir to search. */
export function setRegulatoryPluginId(pluginId: string): void {
  runtimePluginId = pluginId || MOLBIO_PLUGIN_ID;
}

function candidateAssetPaths(app: App): string[] {
  const cfg = app.vault.configDir;
  const ids = [runtimePluginId];
  if (runtimePluginId === MOLBIO_PLUGIN_ID) {
    ids.push(LEGACY_MOLBIO_PLUGIN_ID);
  }
  return ids.map((id) => `${cfg}/plugins/${id}/${ASSET_PATH}`);
}

// ── Dataset cache (one-shot per session) ────────────────────────────────────

let datasetPromise: Promise<RegulatoryDataset | null> | null = null;

async function loadDataset(app: App): Promise<RegulatoryDataset | null> {
  if (datasetPromise) return datasetPromise;
  datasetPromise = (async () => {
    const paths = candidateAssetPaths(app);
    for (const path of paths) {
      try {
        const bytes = new Uint8Array(await app.vault.adapter.readBinary(path));
        const verification = await verifyCachedBytes(bytes, {
          sizeBytes: ASSET_SIZE_BYTES,
          sha256: ASSET_SHA256,
        });
        if (!verification.ok) {
          console.warn(
            `[molbio] regulatory: cached starter data failed ${
              verification.reason ?? "integrity"
            } verification (${path}); fetching a verified copy`,
          );
          continue;
        }
        return parseDataset(bytes, path);
      } catch {
        // Try next candidate path silently.
      }
    }
    try {
      const bytes = await downloadVerifiedReleaseAsset(
        app,
        {
          relativePath: ASSET_PATH,
          releaseFilename: "ecoli-k12-starter.json",
          sizeBytes: ASSET_SIZE_BYTES,
          sha256: ASSET_SHA256,
        },
        runtimePluginId,
      );
      return parseDataset(bytes, "verified public release");
    } catch (err) {
      console.warn(
        `[molbio] regulatory: local starter data unavailable and verified release download failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return null;
  })().catch((err) => {
    datasetPromise = null;
    throw err;
  });
  return datasetPromise;
}

function parseDataset(bytes: Uint8Array, source: string): RegulatoryDataset | null {
  const text = new TextDecoder().decode(bytes);
  const parsed = JSON.parse(text) as RegulatoryDataset;
  if (!parsed?.features || !Array.isArray(parsed.features)) {
    console.warn(`[molbio] regulatory: bundled dataset has no features array (${source})`);
    return null;
  }
  return parsed;
}

/** Drop the cached dataset — used by tests and by the integration test runner. */
export function _resetRegulatoryCacheForTests(): void {
  datasetPromise = null;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Load curated regulatory features for the given accession + window.
 *
 * Returns features mapped to the `OperonGene` shape so the operon-modal
 * merge layer can splice them into the gene list without case-on-shape.
 * For accessions outside the curated set (currently only NC_000913.3),
 * returns an empty array — callers don't need to check the accession.
 *
 * @param app           Obsidian App handle, needed to read the bundled asset.
 * @param accession     NCBI accession (e.g. `NC_000913.3`).
 * @param seqStart      Absolute window lower bound (1-based, inclusive).
 * @param seqStop       Absolute window upper bound (1-based, inclusive).
 */
export async function loadRegulatoryFeatures(
  app: App,
  accession: string,
  seqStart: number,
  seqStop: number,
): Promise<OperonGene[]> {
  const cleaned = String(accession ?? "").trim();
  if (!cleaned) return [];
  // Future: extend to other curated accessions by switching on dataset.accession.
  const dataset = await loadDataset(app);
  if (!dataset) return [];
  if (dataset.accession !== cleaned) return [];

  const lo = Math.min(seqStart, seqStop);
  const hi = Math.max(seqStart, seqStop);

  return dataset.features
    .filter((f) => f.end >= lo && f.start <= hi)
    .map(featureRecordToOperonGene);
}

/**
 * Pure mapper from the JSON record to the OperonGene shape used by the
 * operon renderer. Exposed for unit tests; not part of the modal contract.
 */
export function featureRecordToOperonGene(
  f: RegulatoryFeatureRecord,
): OperonGene {
  const out: OperonGene = {
    start: f.start,
    end: f.end,
    strand: f.strand,
    featureType: f.type,
  };
  if (f.name) out.name = f.name;
  if (f.id) out.locusTag = f.id;
  if (f.regulates) out.product = formatProduct(f);
  return out;
}

function formatProduct(f: RegulatoryFeatureRecord): string {
  const parts: string[] = [];
  if (f.subtype) parts.push(f.subtype);
  if (f.regulates) parts.push(`regulates ${f.regulates}`);
  if (f.evidence) parts.push(`evidence: ${f.evidence}`);
  return parts.join(" · ");
}

/**
 * Pure window-filter helper. Useful for tests that don't want to go through
 * the async loader.
 */
export function filterRegulatoryByWindow(
  features: RegulatoryFeatureRecord[],
  seqStart: number,
  seqStop: number,
): RegulatoryFeatureRecord[] {
  const lo = Math.min(seqStart, seqStop);
  const hi = Math.max(seqStart, seqStop);
  return features.filter((f) => f.end >= lo && f.start <= hi);
}
