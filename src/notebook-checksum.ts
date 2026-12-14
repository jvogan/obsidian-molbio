/**
 * notebook-checksum.ts - Small checksum helpers for ELN export packages.
 */

import { createHash } from "crypto";

export function sha256HexFromBytes(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return createHash("sha256").update(view).digest("hex");
}

export function checksumLabel(algorithm: "sha256", hex: string): string {
  const clean = hex.trim().toLowerCase();
  return clean ? `${algorithm}:${clean}` : "";
}
