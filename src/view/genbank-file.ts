import type { TFile, Vault } from "obsidian";

export function decodeSequenceText(bytes: ArrayBuffer): string {
  const header = new Uint8Array(bytes);
  let encoding = "utf-8";
  if (header[0] === 0xff && header[1] === 0xfe) encoding = "utf-16le";
  else if (header[0] === 0xfe && header[1] === 0xff) encoding = "utf-16be";
  // With no byte-order mark, text that starts in ASCII has a zero in every other byte: two characters tell it apart.
  else if (header[0] && !header[1] && header[2] && !header[3]) encoding = "utf-16le";
  else if (!header[0] && header[1] && !header[2] && header[3]) encoding = "utf-16be";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch (error) {
    // Accept legacy Windows text for record names and descriptions. A declared
    // Unicode encoding must be valid so a truncated file cannot be reinterpreted.
    if (encoding !== "utf-8" || (header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf)) throw error;
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export async function readVaultSequenceText(vault: Vault, file: TFile): Promise<string> {
  return decodeSequenceText(await vault.readBinary(file));
}

export async function readDiskSequenceText(file: File): Promise<string> {
  const bytes = typeof file.arrayBuffer === "function" ? await file.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onabort = () => reject(new Error("File read cancelled"));
    reader.onerror = () => reject(reader.error ?? new Error("Unknown file read error"));
    reader.readAsArrayBuffer(file);
  });
  return decodeSequenceText(bytes);
}

export { readDiskSequenceText as readDiskGenBank, readVaultSequenceText as readVaultGenBank };
