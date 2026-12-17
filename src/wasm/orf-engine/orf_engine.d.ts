
/**
 * Find all ORFs in all 6 reading frames and return a compact binary buffer.
 *
 * Parameters:
 *   sequence        — DNA sequence string (case-insensitive; IUPAC-aware)
 *   is_circular     — whether to wrap the sequence for circular topology
 *   min_length_nt   — minimum ORF length in nucleotides (coding region only,
 *                     excluding stop); use 90 for 30 aa default
 *   alt_starts_json — JSON array of alternative start codons, e.g. `["GTG","TTG"]`;
 *                     pass `"[]"` for ATG-only scanning
 *
 * Output (Vec<u8>, binary):
 *   [0..4)    u32 LE  — number of ORFs (N)
 *   per ORF (14 bytes):
 *     [0..4)  u32 LE  — start, 1-based
 *     [4..8)  u32 LE  — end,   1-based (last base of stop codon)
 *     [8]     u8      — strand: 1 = top (+1), 255 = bottom (−1)
 *     [9]     u8      — frame: 0, 1, or 2
 *     [10..14) u32 LE — length in amino acids (excluding stop)
 */
export function find_orfs_binary(sequence: string, is_circular: boolean, min_length_nt: number, alt_starts_json: string): Uint8Array;

/**
 * Use the caller's genetic code registry for nonstandard stop sets.
 */
export function find_orfs_with_stops(sequence: string, is_circular: boolean, min_length_nt: number, alt_starts_json: string, stops_json: string): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly find_orfs_binary: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly find_orfs_with_stops: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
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
