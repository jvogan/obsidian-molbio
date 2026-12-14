/** Exact source bytes that produced a displayed Sanger alignment. */
import { createHash } from "crypto";
import type { VaultRevision } from "../vault-revision";

export interface SangerSourceRevision {
  path: string;
  kind: "text" | "binary";
  revision: VaultRevision;
  mtime: number;
  size: number;
}

/** Pass the bytes already read for parsing, plus the stat copied before reading. */
export function captureSangerSourceRevision(
  path: string,
  source: string | ArrayBuffer | ArrayBufferView,
  stat: { mtime: number; size: number },
): SangerSourceRevision {
  const binary = typeof source !== "string";
  const bytes = typeof source === "string"
    ? source
    : ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : new Uint8Array(source);
  return {
    path,
    kind: binary ? "binary" : "text",
    revision: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    mtime: stat.mtime,
    size: stat.size,
  };
}
