#!/usr/bin/env node
/**
 * Package the plugin and its companions. Run `npm run build`
 * first: this script copies main.js as built and never rebuilds it.
 */

import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  RELEASE_PACKAGE_ENTRIES,
  expectedZipEntries,
  fileInfo,
  formatReleaseChecksums,
  formatReleaseSourceHeadDrift,
  formatReleaseWorkingTreeChanges,
  gbrainAddonManifest,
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
  sameFileInfo,
} from "./release-package-lib.mjs";

function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env,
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

function cleanReleaseOutputs() {
  mkdirSync(releaseRoot, { recursive: true });
  for (const name of readdirSync(releaseRoot)) {
    if (name === pluginFolderName || name === mcpFolderName || /^obsidian-molbio-/.test(name) || /^molbio-gbrain-\d+\.\d+\.\d+\.zip$/.test(name)) {
      rmSync(resolve(releaseRoot, name), { recursive: true, force: true });
    }
  }
}

function copyEntry(entry, timestamp, root = releaseRoot) {
  const src = resolve(repoRoot, entry.src);
  const dest = resolve(root, entry.dest);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  chmodSync(dest, 0o644);
  utimesSync(dest, timestamp, timestamp);
  return dest;
}

function writeArchive(zipPath, cwd, entries) {
  // Store only the listed files. Omit extra fields such as local user and group IDs.
  run("zip", ["-qX", zipPath, ...entries], {
    env: { ...process.env, TZ: "UTC", ZIPOPT: "", COPYFILE_DISABLE: "1" },
    cwd,
  });
}

function packageGbrain(addon, timestamp) {
  const stage = mkdtempSync(resolve(tmpdir(), "molbio-gbrain-"));
  try {
    for (const file of addon.files) {
      const dest = copyEntry({ src: file.path, dest: file.path }, timestamp, stage);
      if (!sameFileInfo(fileInfo(dest), file)) throw new Error(`GBrain source changed while packaging: ${file.path}`);
    }
    writeArchive(resolve(repoRoot, addon.zipPath), stage, addon.files.map(file => file.path));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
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

  const gbrainAddon = gbrainAddonManifest(version);
  cleanReleaseOutputs();

  // Use the commit time for every entry, independent of the build machine.
  const timestamp = Number(run("git", ["show", "-s", "--format=%ct", "HEAD"]).trim());
  for (const entry of RELEASE_PACKAGE_ENTRIES) copyEntry(entry, timestamp);

  const zipPath = releaseZipPath(version);
  writeArchive(zipPath, releaseRoot, expectedZipEntries());
  if (gbrainAddon) packageGbrain(gbrainAddon, timestamp);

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

  const head = gitHead();
  const manifest = {
    schemaVersion: 1,
    packageName: releasePackageName,
    version,
    // Use the same timestamp as the archive so independent builds match.
    generatedAt: new Date(timestamp * 1000).toISOString(),
    gitHead: head,
    gitHeadShort: head?.slice(0, 12) ?? null,
    releaseRoot: relative(repoRoot, releaseRoot),
    zipPath: relative(repoRoot, zipPath),
    expectedZipEntries: expectedZipEntries(),
    gbrainAddon,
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

  console.log(`Packaged ${releaseZipName(version)}`);
  if (gbrainAddon) console.log(`Packaged ${gbrainAddon.zipPath}`);
  console.log(`Manifest: ${relative(repoRoot, releaseManifestPath(version))}`);
  console.log(`Checksums: ${relative(repoRoot, releaseChecksumsPath(version))}`);
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
