
export class OffTargetIndex {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Comma-separated chromosome names (in index order).
     */
    chromosome_names(): string;
    /**
     * Total genome length in bases.
     */
    genome_size(): number;
    /**
     * Number of chromosomes/contigs in the index.
     */
    n_chromosomes(): number;
    /**
     * Organism display name from the index header.
     */
    name(): string;
    /**
     * Parse a binary `.fmi` file.
     */
    constructor(bytes: Uint8Array);
    /**
     * Run an off-target scan and return a compact binary buffer.
     *
     * Returns the binary format documented at the top of this file.
     * The `protospacer` / `pam_seq` strings are NOT included in the binary
     * format; callers needing them should use `search_json`.
     */
    search(guide_seq: string, pam: string, max_mismatches: number): Uint8Array;
    /**
     * Run an off-target scan and return a JSON string.
     *
     * JSON: `{ "guide": "...", "pam": "...", "max_mismatches": N,
     *          "hits": [{ "chrom": "...", "pos": N, "strand": "+"/"-",
     *                     "mismatches": N, "protospacer": "...", "pam_seq": "..." }] }`
     */
    search_json(guide_seq: string, pam: string, max_mismatches: number): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_offtargetindex_free: (a: number, b: number) => void;
    readonly offtargetindex_chromosome_names: (a: number) => [number, number];
    readonly offtargetindex_genome_size: (a: number) => number;
    readonly offtargetindex_n_chromosomes: (a: number) => number;
    readonly offtargetindex_name: (a: number) => [number, number];
    readonly offtargetindex_new: (a: number, b: number) => [number, number, number];
    readonly offtargetindex_search: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly offtargetindex_search_json: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
