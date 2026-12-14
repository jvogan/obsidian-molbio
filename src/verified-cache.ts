/**
 * Small, runtime-neutral integrity check for immutable cached assets.
 *
 * Download verification is not enough: files can be truncated, replaced, or
 * partially written after a successful first-use download. Callers use this
 * helper before trusting any bytes already present in an Obsidian plugin
 * directory.
 */

export interface VerifiedByteContract {
  sizeBytes: number;
  sha256: string;
}

export interface VerifiedByteResult {
  ok: boolean;
  actualSizeBytes: number;
  actualSha256?: string;
  reason?: "size" | "sha256" | "contract";
}

export async function verifyCachedBytes(
  bytes: Uint8Array,
  contract: VerifiedByteContract,
): Promise<VerifiedByteResult> {
  if (
    !Number.isSafeInteger(contract.sizeBytes)
    || contract.sizeBytes <= 0
    || !/^[a-f0-9]{64}$/i.test(contract.sha256)
  ) {
    return {
      ok: false,
      actualSizeBytes: bytes.byteLength,
      reason: "contract",
    };
  }
  if (bytes.byteLength !== contract.sizeBytes) {
    return {
      ok: false,
      actualSizeBytes: bytes.byteLength,
      reason: "size",
    };
  }

  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  const actualSha256 = [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  const ok = actualSha256 === contract.sha256.toLowerCase();
  return {
    ok,
    actualSizeBytes: bytes.byteLength,
    actualSha256,
    ...(ok ? {} : { reason: "sha256" as const }),
  };
}
