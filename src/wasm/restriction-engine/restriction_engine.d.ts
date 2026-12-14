
export class EnzymeSet {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Number of compiled enzyme patterns.
     */
    len(): number;
    constructor(enzyme_patterns_json: string);
    /**
     * Scan a sequence, returning compact binary hits (same format as `scan_sequence_binary`).
     */
    scan_binary(sequence: string, is_circular: boolean): Uint8Array;
    /**
     * Scan a sequence, returning JSON hits (compatible with `scan_sequence`).
     */
    scan_json(sequence: string, is_circular: boolean): string;
}

export function scan_sequence(sequence: string, enzyme_patterns_json: string, is_circular: boolean): string;

/**
 * Same scan as `scan_sequence`, but returns a compact binary buffer instead
 * of JSON. Format:
 *   [0..4)   u32 LE  — number of hits (N)
 *   per hit (6 bytes each):
 *     [0..2)  u16 LE  — enzyme index in the input array (0-based)
 *     [2..6)  u32 LE  — packed position: bits[30:0] = 1-based pos,
 *                       bit[31] = 0 for strand +1, 1 for strand −1
 *
 * In JavaScript, decode with a DataView over the returned Uint8Array:
 *   const n = view.getUint32(0, true);
 *   for (let i = 0; i < n; i++) {
 *     const base = 4 + i * 6;
 *     const enzymeIdx = view.getUint16(base, true);
 *     const packed    = view.getUint32(base + 2, true);
 *     const position  = packed & 0x7FFFFFFF;
 *     const strand    = (packed >>> 31) ? -1 : 1;
 *   }
 */
export function scan_sequence_binary(sequence: string, enzyme_patterns_json: string, is_circular: boolean): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_enzymeset_free: (a: number, b: number) => void;
    readonly enzymeset_len: (a: number) => number;
    readonly enzymeset_new: (a: number, b: number) => number;
    readonly enzymeset_scan_binary: (a: number, b: number, c: number, d: number) => [number, number];
    readonly enzymeset_scan_json: (a: number, b: number, c: number, d: number) => [number, number];
    readonly scan_sequence: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly scan_sequence_binary: (a: number, b: number, c: number, d: number, e: number) => [number, number];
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
