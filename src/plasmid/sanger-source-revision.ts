/** Exact source bytes that produced a displayed Sanger alignment. */
import { createHash } from "crypto";
// @ts-expect-error TS5097 -- native tests import TypeScript directly.
import { parseAb1, type Ab1ParseResult } from "./ab1.ts";
import type { VaultRevision } from "../vault-revision";

export type SangerTraceParticipation = "evidence" | "outside-span" | "weak" | "unaligned" | "ambiguous" | "hidden" | "non-evidence" | "duplicate";

export interface SangerSourceRevision {
  signalFingerprint?: string;
  untrusted?: boolean;
  participation?: SangerTraceParticipation;
  placementLabel?: string;
  alignedIdentity?: number;
  coverage?: number;
  path: string;
  kind: "text" | "binary";
  revision: VaultRevision;
  mtime: number;
  size: number;
}

/** Flat fields written by review persistence and checked by export validation. */
export const SANGER_SOURCE_FIELDS = [
  "path", "kind", "revision", "mtime", "size", "participation", "alignedIdentity", "coverage",
  "placementLabel", "signalFingerprint", "untrusted",
] as const satisfies readonly (keyof SangerSourceRevision)[];

/** Pass the bytes already read for parsing, plus the stat copied before reading. */
export function captureSangerSourceRevision(
  path: string,
  source: string | ArrayBuffer | ArrayBufferView,
  stat: { mtime: number; size: number },
  analyzed?: Pick<Ab1ParseResult, "signalFingerprint" | "untrusted" | "synthesized">,
): SangerSourceRevision {
  const binary = typeof source !== "string";
  const bytes = typeof source === "string"
    ? source
    : ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : new Uint8Array(source);
  const trace = typeof bytes === "string" ? undefined : analyzed ?? parseAb1(
    source instanceof ArrayBuffer ? source : Uint8Array.from(bytes).buffer,
  );
  return {
    ...(trace?.signalFingerprint && !trace.synthesized ? { signalFingerprint: trace.signalFingerprint } : {}),
    ...(trace?.untrusted ? { untrusted: true } : {}),
    path,
    kind: binary ? "binary" : "text",
    revision: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    mtime: stat.mtime,
    size: stat.size,
  };
}
