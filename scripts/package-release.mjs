#!/usr/bin/env node
/**
 * Package the built plugin into the release archive. Run `npm run build`
 * first: this script copies main.js as built and never rebuilds it.
 */

import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  RELEASE_PACKAGE_ENTRIES,
  expectedZipEntries,
  fileInfo,
  formatReleaseChecksums,
  formatReleaseSourceHeadDrift,
  formatReleaseWorkingTreeChanges,
  missingSourceFiles,
  mcpFolderName,
  pluginFolderName,
  releaseChecksumsPath,
  releaseManifestPath,
  releaseMathFilterChecksums,
  releasePrimaryUploadAssetPaths,
  releasePackageName,
  releaseRoot,
  releaseUploadAssetPaths,
  releaseVersion,
  releaseVersionCompatibilityErrors,
  releaseSourceHeadDrift,
  releaseWorkingTreeChanges,
  releaseZipName,
  releaseZipPath,
  repoRoot,
} from "./release-package-lib.mjs";

function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    stdio: options.stdio ?? "pipe",
    maxBuffer: 1024 * 1024 * 20,
  });
  if (res.status !== 0 || res.error) {
    throw new Error(res.error?.message || res.stderr?.trim() || res.stdout?.trim() || `${command} ${args.join(" ")} failed`);
  }
  return res.stdout;
}

function gitHead() {
  try {
    return run("git", ["rev-parse", "HEAD"]).trim();
  } catch {
    return null;
  }
}

function gitHeadShort() {
  try {
    return run("git", ["rev-parse", "--short", "HEAD"]).trim();
  } catch {
    return null;
  }
}

function cleanReleaseOutputs() {
  mkdirSync(releaseRoot, { recursive: true });
  for (const name of readdirSync(releaseRoot)) {
    if (name === pluginFolderName || name === mcpFolderName || /^obsidian-molbio-/.test(name)) {
      rmSync(resolve(releaseRoot, name), { recursive: true, force: true });
    }
  }
}

function copyEntry(entry) {
  const src = resolve(repoRoot, entry.src);
  const dest = resolve(releaseRoot, entry.dest);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

async function main() {
  const workingTreeChanges = releaseWorkingTreeChanges();
  if (workingTreeChanges.length) {
    throw new Error(formatReleaseWorkingTreeChanges(workingTreeChanges));
  }

  const version = releaseVersion();
  const versionErrors = releaseVersionCompatibilityErrors(version);
  if (versionErrors.length) {
    throw new Error(`Release version mismatch:\n- ${versionErrors.join("\n- ")}`);
  }

  const preBuildHeadDrift = releaseSourceHeadDrift();
  if (preBuildHeadDrift.length) {
    throw new Error(formatReleaseSourceHeadDrift(preBuildHeadDrift));
  }

  const missing = missingSourceFiles();
  if (missing.length) {
    throw new Error(`Missing release source files. Run npm run build first if main.js is absent:\n- ${missing.join("\n- ")}`);
  }
  const postBuildHeadDrift = releaseSourceHeadDrift();
  if (postBuildHeadDrift.length) {
    throw new Error(formatReleaseSourceHeadDrift(postBuildHeadDrift));
  }

  cleanReleaseOutputs();

  for (const entry of RELEASE_PACKAGE_ENTRIES) copyEntry(entry);

  const zipName = releaseZipName(version);
  run("zip", ["-qr", zipName, pluginFolderName, "mcp-server"], {
    cwd: releaseRoot,
    stdio: "pipe",
  });

  const zipPath = releaseZipPath(version);
  const uploadAssets = releaseUploadAssetPaths(version);
  const packageFiles = RELEASE_PACKAGE_ENTRIES.map((entry) => ({
    source: entry.src,
    packagePath: entry.dest,
    sourceSizeBytes: fileInfo(resolve(repoRoot, entry.src)).sizeBytes,
    sourceSha256: fileInfo(resolve(repoRoot, entry.src)).sha256,
    ...fileInfo(resolve(releaseRoot, entry.dest)),
  }));
  const uploadAssetFiles = releasePrimaryUploadAssetPaths(version).map((path) => ({
    path,
    ...fileInfo(resolve(repoRoot, path)),
  }));
  const evidenceAssets = uploadAssets.filter((asset) => !releasePrimaryUploadAssetPaths(version).includes(asset));

  const manifest = {
    schemaVersion: 1,
    packageName: releasePackageName,
    version,
    generatedAt: new Date().toISOString(),
    gitHead: gitHead(),
    gitHeadShort: gitHeadShort(),
    releaseRoot: relative(repoRoot, releaseRoot),
    zipPath: relative(repoRoot, zipPath),
    expectedZipEntries: expectedZipEntries(),
    uploadAssets,
    evidenceAssets,
    packageFiles,
    uploadAssetFiles,
  };

  writeFileSync(releaseManifestPath(version), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    releaseChecksumsPath(version),
    formatReleaseChecksums([
      ...uploadAssetFiles,
      {
        path: `release/${releasePackageName}-${version}-manifest.json`,
        ...fileInfo(releaseManifestPath(version)),
      },
    ], await releaseMathFilterChecksums()),
  );

  console.log(`Packaged ${zipName}`);
  console.log(`Manifest: ${relative(repoRoot, releaseManifestPath(version))}`);
  console.log(`Checksums: ${relative(repoRoot, releaseChecksumsPath(version))}`);
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
