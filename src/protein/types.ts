export interface UniProtEntry {
  accession: string;
  geneName: string;
  geneNames: string[];
  organism: string;
  taxId: number;
  pdbIds: string[];
  description: string;
}

export interface AlphaFoldPrediction {
  uniprotAccession: string;
  pdbUrl: string;
  cifUrl: string;
  meanPlddt: number;
  modelVersion: string;
}

export interface EsmFoldPrediction {
  pdb: string;
  length: number;
}

export interface PdbEntry {
  entryId: string;
  title: string;
  expMethod: string;
  resolution: number | null;
  releaseDate: string;
}

export interface ProteinLookupResult {
  uniprotEntry: UniProtEntry;
  alphafold: AlphaFoldPrediction | null;
  pdbEntries: PdbEntry[];
  source: "explicit" | "search";
}

export interface ChimeraXStatus {
  available: boolean;
  port: number;
  version?: string;
}

export interface ProteinCacheEntry {
  storedAt: number;
  accession: string;
  alphafold?: AlphaFoldPrediction;
  pdb: PdbEntry[];
}
