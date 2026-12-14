/**
 * Verified on-demand data assets for standard Community Plugin installs.
 *
 * Obsidian's installer only guarantees main.js, manifest.json, and styles.css.
 * Large immutable data files therefore download on first explicit feature use,
 * are pinned to the installed plugin version, and are accepted only when both
 * byte length and SHA-256 match the reviewed release asset.
 */

import { requestUrl, type App } from "obsidian";
import { LEGACY_MOLBIO_PLUGIN_ID, MOLBIO_PLUGIN_ID } from "./plugin-id";

const PUBLIC_RELEASE_ORIGIN = "https://github.com/jvogan/obsidian-molbio/releases/download";
const FALLBACK_RELEASE_VERSION = "0.1.0";

export interface VerifiedReleaseAsset {
  relativePath: string;
  releaseFilename: string;
  sizeBytes: number;
  sha256: string;
}

export class ReleaseAssetDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseAssetDownloadError";
  }
}

export async function downloadVerifiedReleaseAsset(
  app: App,
  asset: VerifiedReleaseAsset,
  pluginId: string = MOLBIO_PLUGIN_ID,
): Promise<Uint8Array> {
  validateAssetContract(asset);
  const version = await installedPluginVersion(app, pluginId);
  const url = `${PUBLIC_RELEASE_ORIGIN}/${encodeURIComponent(version)}/${encodeURIComponent(asset.releaseFilename)}`;
  const response = await requestUrl({
    url,
    method: "GET",
    throw: false,
  });
  if (response.status !== 200) {
    throw new ReleaseAssetDownloadError(
      `Release asset ${asset.releaseFilename} returned HTTP ${response.status} for MolBio ${version}.`,
    );
  }

  const bytes = new Uint8Array(response.arrayBuffer);
  if (bytes.byteLength !== asset.sizeBytes) {
    throw new ReleaseAssetDownloadError(
      `Release asset ${asset.releaseFilename} had ${bytes.byteLength} bytes; expected ${asset.sizeBytes}.`,
    );
  }
  const actualSha256 = await sha256Hex(bytes);
  if (actualSha256 !== asset.sha256.toLowerCase()) {
    throw new ReleaseAssetDownloadError(
      `Release asset ${asset.releaseFilename} failed SHA-256 verification.`,
    );
  }

  const targetPath = `${app.vault.configDir}/plugins/${pluginId}/${asset.relativePath}`;
  await ensureParentDirectories(app, targetPath);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  await app.vault.adapter.writeBinary(targetPath, buffer);
  return bytes;
}

function validateAssetContract(asset: VerifiedReleaseAsset): void {
  if (
    !asset.relativePath
    || asset.relativePath.startsWith("/")
    || asset.relativePath.split(/[\\/]/).some((part) => part === ".." || part === "")
  ) {
    throw new ReleaseAssetDownloadError("Release asset path must be a safe plugin-relative path.");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(asset.releaseFilename)) {
    throw new ReleaseAssetDownloadError("Release asset filename contains unsupported characters.");
  }
  if (!Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes <= 0) {
    throw new ReleaseAssetDownloadError("Release asset size must be a positive integer.");
  }
  if (!/^[a-f0-9]{64}$/i.test(asset.sha256)) {
    throw new ReleaseAssetDownloadError("Release asset SHA-256 must contain 64 hexadecimal characters.");
  }
}

async function installedPluginVersion(app: App, pluginId: string): Promise<string> {
  const ids = pluginId === MOLBIO_PLUGIN_ID
    ? [MOLBIO_PLUGIN_ID, LEGACY_MOLBIO_PLUGIN_ID]
    : [pluginId];
  for (const id of ids) {
    const path = `${app.vault.configDir}/plugins/${id}/manifest.json`;
    try {
      const raw = await app.vault.adapter.read(path);
      const version = (JSON.parse(raw) as { version?: unknown }).version;
      if (typeof version === "string" && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) {
        return version;
      }
    } catch {
      // Try the next legacy/canonical manifest path.
    }
  }
  return FALLBACK_RELEASE_VERSION;
}

async function ensureParentDirectories(app: App, filePath: string): Promise<void> {
  const parts = filePath.split("/").filter(Boolean);
  let current = filePath.startsWith("/") ? "/" : "";
  for (const part of parts.slice(0, -1)) {
    current = current === "/" ? `/${part}` : current ? `${current}/${part}` : part;
    if (await app.vault.adapter.exists(current)) continue;
    try {
      await app.vault.adapter.mkdir(current);
    } catch {
      if (!(await app.vault.adapter.exists(current))) throw new ReleaseAssetDownloadError(`Could not create ${current}.`);
    }
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}
