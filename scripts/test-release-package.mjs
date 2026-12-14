#!/usr/bin/env node
/**
 * Validate the release archive produced by npm run package:release.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  RELEASE_PACKAGE_ENTRIES,
  exactListDiff,
  expectedZipEntries,
  formatReleaseSourceHeadDrift,
  formatReleaseWorkingTreeChanges,
  gitBlobInfoAtHead,
  listZipEntries,
  releaseChecksumsPath,
  releaseManifestPath,
  releaseMathFilterChecksumErrors,
  releasePrimaryUploadAssetPaths,
  releaseRoot,
  releaseUploadAssetPaths,
  releaseVersion,
  releaseVersionCompatibilityErrors,
  releaseSourceHeadDrift,
  releaseShortHeadMatches,
  releaseWorkingTreeChanges,
  releaseZipPath,
  repoRoot,
  sameFileInfo,
} from "./release-package-lib.mjs";

let failed = false;

function ok(condition, message) {
  if (condition) console.log(`ok  ${message}`);
  else {
    failed = true;
    console.error(`FAIL ${message}`);
  }
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function fileFingerprint(absPath) {
  const stat = statSync(absPath);
  return {
    sizeBytes: stat.size,
    sha256: sha256Buffer(readFileSync(absPath)),
  };
}

function fingerprintLabel(info) {
  return info ? `${info.sha256} ${info.sizeBytes}` : "missing";
}

function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: options.encoding,
    maxBuffer: 1024 * 1024 * 50,
  });
  if (res.status !== 0 || res.error) {
    throw new Error(res.error?.message || res.stderr?.toString().trim() || `${command} ${args.join(" ")} failed`);
  }
  return res.stdout;
}

function gitText(args) {
  return run("git", args, { encoding: "utf8" }).trim();
}

function zipEntryFingerprint(absZipPath, entry) {
  const buffer = run("unzip", ["-p", absZipPath, entry]);
  return {
    sizeBytes: buffer.length,
    sha256: sha256Buffer(buffer),
  };
}

function parseChecksumLine(line) {
  const match = line.match(/^([a-f0-9]{64})\s+(\S+)\s+(\d+)$/);
  if (!match) return null;
  return {
    sha256: match[1],
    path: match[2],
    sizeBytes: Number(match[3]),
  };
}

const version = releaseVersion();
const zipPath = releaseZipPath(version);
const manifestPath = releaseManifestPath(version);
const checksumsPath = releaseChecksumsPath(version);
const currentHead = gitText(["rev-parse", "HEAD"]);

const versionErrors = releaseVersionCompatibilityErrors(version);
ok(versionErrors.length === 0, `release version matches package, manifest, and versions.json${versionErrors.length ? `: ${versionErrors.join("; ")}` : ""}`);

const workingTreeChanges = releaseWorkingTreeChanges();
ok(workingTreeChanges.length === 0, formatReleaseWorkingTreeChanges(workingTreeChanges));

const sourceHeadDrift = releaseSourceHeadDrift();
ok(sourceHeadDrift.length === 0, formatReleaseSourceHeadDrift(sourceHeadDrift));

ok(existsSync(zipPath), `release zip exists: release/obsidian-molbio-${version}.zip`);
ok(existsSync(manifestPath), `release package manifest exists: release/obsidian-molbio-${version}-manifest.json`);
ok(existsSync(checksumsPath), `release package checksums exist: release/obsidian-molbio-${version}-checksums.txt`);

if (existsSync(zipPath)) {
  const entries = listZipEntries(zipPath);
  const diff = exactListDiff(entries, expectedZipEntries());
  ok(diff.missing.length === 0, `release zip contains all required entries${diff.missing.length ? `: missing ${diff.missing.join(", ")}` : ""}`);
  ok(diff.extra.length === 0, `release zip contains no unexpected files${diff.extra.length ? `: extra ${diff.extra.join(", ")}` : ""}`);
}

if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  ok(manifest.schemaVersion === 1, "release manifest schema version is stable");
  ok(manifest.version === version, `release manifest version matches ${version}`);
  ok(manifest.gitHead === currentHead, `release manifest gitHead matches current HEAD ${currentHead}`);
  ok(releaseShortHeadMatches(manifest.gitHeadShort, currentHead), "release manifest short git head identifies the verified commit");
  ok(Array.isArray(manifest.packageFiles), "release manifest lists package files");
  ok(Array.isArray(manifest.uploadAssetFiles), "release manifest lists upload assets");
  const packagePaths = new Set((manifest.packageFiles ?? []).map((file) => file.packagePath));
  for (const entry of RELEASE_PACKAGE_ENTRIES) {
    ok(packagePaths.has(entry.dest), `release manifest includes ${entry.dest}`);
  }
  const uploadPaths = new Set((manifest.uploadAssetFiles ?? []).map((file) => file.path));
  for (const asset of releasePrimaryUploadAssetPaths(version)) {
    ok(uploadPaths.has(asset), `release manifest includes upload asset ${asset}`);
  }
  for (const asset of releaseUploadAssetPaths(version)) {
    ok((manifest.uploadAssets ?? []).includes(asset), `release manifest declares release upload asset ${asset}`);
  }
  for (const asset of [
    `release/obsidian-molbio-${version}-manifest.json`,
    `release/obsidian-molbio-${version}-checksums.txt`,
  ]) {
    ok((manifest.evidenceAssets ?? []).includes(asset), `release manifest declares evidence asset ${asset}`);
  }
  for (const file of [...(manifest.packageFiles ?? []), ...(manifest.uploadAssetFiles ?? [])]) {
    ok(typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256), `${file.packagePath ?? file.path} has sha256`);
    ok(Number.isInteger(file.sizeBytes) && file.sizeBytes > 0, `${file.packagePath ?? file.path} has nonzero size`);
  }
  const manifestPackageByPath = new Map((manifest.packageFiles ?? []).map((file) => [file.packagePath, file]));
  for (const entry of RELEASE_PACKAGE_ENTRIES) {
    const srcPath = resolve(repoRoot, entry.src);
    const packagedPath = resolve(releaseRoot, entry.dest);
    ok(existsSync(srcPath), `release source exists: ${entry.src}`);
    ok(existsSync(packagedPath), `release copy exists: ${entry.dest}`);
    if (!existsSync(srcPath)) continue;

    const sourceInfo = fileFingerprint(srcPath);
    const packageInfo = existsSync(packagedPath) ? fileFingerprint(packagedPath) : null;
    const headInfo = gitBlobInfoAtHead(entry.src);
    const manifestInfo = manifestPackageByPath.get(entry.dest);

    if (packageInfo) {
      ok(
        sameFileInfo(packageInfo, sourceInfo),
        `release copy matches current source for ${entry.dest}${sameFileInfo(packageInfo, sourceInfo) ? "" : `: package ${fingerprintLabel(packageInfo)} source ${fingerprintLabel(sourceInfo)}`}`,
      );
      if (headInfo) {
        ok(
          sameFileInfo(packageInfo, headInfo),
          `release copy matches HEAD:${entry.src}${sameFileInfo(packageInfo, headInfo) ? "" : `: package ${fingerprintLabel(packageInfo)} HEAD ${fingerprintLabel(headInfo)}`}`,
        );
      }
    }
    if (manifestInfo && packageInfo) {
      ok(
        manifestInfo.sha256 === packageInfo.sha256 && manifestInfo.sizeBytes === packageInfo.sizeBytes,
        `release manifest hash matches package copy for ${entry.dest}`,
      );
      ok(
        manifestInfo.sourceSha256 === sourceInfo.sha256 && manifestInfo.sourceSizeBytes === sourceInfo.sizeBytes,
        `release manifest source hash matches current source for ${entry.src}`,
      );
    }
    if (existsSync(zipPath)) {
      const zipInfo = zipEntryFingerprint(zipPath, entry.dest);
      ok(
        sameFileInfo(zipInfo, sourceInfo),
        `release zip entry matches current source for ${entry.dest}${sameFileInfo(zipInfo, sourceInfo) ? "" : `: zip ${fingerprintLabel(zipInfo)} source ${fingerprintLabel(sourceInfo)}`}`,
      );
      if (headInfo) {
        ok(
          sameFileInfo(zipInfo, headInfo),
          `release zip entry matches HEAD:${entry.src}${sameFileInfo(zipInfo, headInfo) ? "" : `: zip ${fingerprintLabel(zipInfo)} HEAD ${fingerprintLabel(headInfo)}`}`,
        );
      }
    }
  }
  const manifestUploadByPath = new Map((manifest.uploadAssetFiles ?? []).map((file) => [file.path, file]));
  for (const asset of releasePrimaryUploadAssetPaths(version)) {
    const assetPath = resolve(repoRoot, asset);
    if (!existsSync(assetPath)) continue;
    const actualInfo = fileFingerprint(assetPath);
    const manifestInfo = manifestUploadByPath.get(asset);
    if (manifestInfo) {
      ok(
        manifestInfo.sha256 === actualInfo.sha256 && manifestInfo.sizeBytes === actualInfo.sizeBytes,
        `release manifest hash matches upload asset ${asset}`,
      );
    }
  }
}

if (existsSync(checksumsPath)) {
  const report = readFileSync(checksumsPath, "utf8");
  const mathFilterErrors = await releaseMathFilterChecksumErrors(report);
  ok(mathFilterErrors.length === 0, `release checksums match both generated math-filter.lua variants${mathFilterErrors.length ? `: ${mathFilterErrors.join("; ")}` : ""}`);
  const checksums = report
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const checksumPaths = new Set(checksums.map((line) => line.split(/\s+/)[1]));
  for (const asset of [
    ...releasePrimaryUploadAssetPaths(version),
    `release/obsidian-molbio-${version}-manifest.json`,
  ]) {
    ok(checksumPaths.has(asset), `checksums report includes ${asset}`);
  }
  ok(!checksumPaths.has(`release/obsidian-molbio-${version}-checksums.txt`), "checksums report does not self-hash");
  for (const line of checksums) {
    const parsed = parseChecksumLine(line);
    ok(parsed != null, `checksums line is parseable: ${line}`);
    if (!parsed) continue;
    const assetPath = resolve(repoRoot, parsed.path);
    ok(existsSync(assetPath), `checksums path exists: ${parsed.path}`);
    if (!existsSync(assetPath)) continue;
    const actualInfo = fileFingerprint(assetPath);
    ok(
      parsed.sha256 === actualInfo.sha256 && parsed.sizeBytes === actualInfo.sizeBytes,
      `checksums hash matches current artifact ${parsed.path}`,
    );
  }
}

for (const entry of RELEASE_PACKAGE_ENTRIES) {
  ok(existsSync(resolve(repoRoot, entry.src)), `release source exists: ${entry.src}`);
}

if (failed) process.exit(1);
console.log("\nPASS release-package");
