#!/usr/bin/env node
/**
 * Shared release package contract for local packaging and GitHub release builds.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const repoRoot = resolve(__dirname, "..");
export const releaseRoot = resolve(repoRoot, "release");
export const releasePackageName = "obsidian-molbio";
export const pluginFolderName = "molbio";
export const mcpFolderName = "mcp-server";

export const RELEASE_UPLOAD_ASSETS = Object.freeze([
  "main.js",
  "manifest.json",
  "styles.css",
  // CRISPR off-target genome indexes, downloaded on first use by
  // src/plasmid/offtarget-wasm.ts.
  "assets/genomes/ecoli-k12.fmi",
  "assets/genomes/scerevisiae-s288c.fmi",
  "assets/genomes/lambda-phage.fmi",
  // Curated E. coli K-12 regulatory features, downloaded on first use by
  // src/plasmid/regulatory.ts.
  "assets/regulondb/ecoli-k12-starter.json",
]);

export const RELEASE_PLUGIN_ENTRIES = Object.freeze([
  { src: "main.js", dest: `${pluginFolderName}/main.js` },
  { src: "manifest.json", dest: `${pluginFolderName}/manifest.json` },
  { src: "styles.css", dest: `${pluginFolderName}/styles.css` },
  { src: "LICENSE", dest: `${pluginFolderName}/LICENSE` },
  // Notice for the Greek letter font embedded in digest gel exports.
  { src: "licenses/digest-gel-greek-font.txt", dest: `${pluginFolderName}/licenses/digest-gel-greek-font.txt` },
  // Bundled CRISPR off-target genome indexes. The engine looks for them at
  // `assets/genomes/<id>.fmi` relative to the install folder.
  { src: "assets/genomes/ecoli-k12.fmi", dest: `${pluginFolderName}/assets/genomes/ecoli-k12.fmi` },
  { src: "assets/genomes/scerevisiae-s288c.fmi", dest: `${pluginFolderName}/assets/genomes/scerevisiae-s288c.fmi` },
  { src: "assets/genomes/lambda-phage.fmi", dest: `${pluginFolderName}/assets/genomes/lambda-phage.fmi` },
  { src: "assets/regulondb/ecoli-k12-starter.json", dest: `${pluginFolderName}/assets/regulondb/ecoli-k12-starter.json` },
]);

export const RELEASE_MCP_ENTRIES = Object.freeze([
  { src: "mcp-server/molbio-mcp.js", dest: `${mcpFolderName}/molbio-mcp.js` },
  { src: "mcp-server/module-run-result.mjs", dest: `${mcpFolderName}/module-run-result.mjs` },
  { src: "mcp-server/package.json", dest: `${mcpFolderName}/package.json` },
  { src: "mcp-server/package-lock.json", dest: `${mcpFolderName}/package-lock.json` },
  { src: "mcp-server/README.md", dest: `${mcpFolderName}/README.md` },
]);

export const RELEASE_PACKAGE_ENTRIES = Object.freeze([
  ...RELEASE_PLUGIN_ENTRIES,
  ...RELEASE_MCP_ENTRIES,
]);

// The optional companion has its own archive. Never include a checkout's
// installed dependencies, local configuration or other unlisted files.
export const GBRAIN_ADDON_ENTRIES = Object.freeze([
  "LICENSE",
  "addons/gbrain/README.md",
  "addons/gbrain/bin/molbio-gbrain.mjs",
  "addons/gbrain/package-lock.json",
  "addons/gbrain/package.json",
  "addons/gbrain/schema-pack/pack.yaml",
  "addons/gbrain/src/artifact-url-privacy.mjs",
  "addons/gbrain/src/fragment-evidence-privacy.mjs",
  "addons/gbrain/src/genbank-archive-privacy.mjs",
  "addons/gbrain/src/genbank-origin.mjs",
  "addons/gbrain/src/html-character-references.json",
  "addons/gbrain/src/html-entity-table.dom.mjs",
  "addons/gbrain/src/html-entity-table.mjs",
  "addons/gbrain/src/html-text-entities.mjs",
  "addons/gbrain/src/markdown-plain-text.mjs",
  "addons/gbrain/src/molbio-identity.mjs",
  "addons/gbrain/src/local-setup.mjs",
  "addons/gbrain/src/native-gbrain.mjs",
  "addons/gbrain/src/note-reference-advice.mjs",
  "addons/gbrain/src/note-reference-fields.mjs",
  "addons/gbrain/src/notebook-privacy.mjs",
  "addons/gbrain/src/private-prose-boilerplate.mjs",
  "addons/gbrain/src/private-prose.mjs",
  "addons/gbrain/src/private-sequence-evidence.mjs",
  "addons/gbrain/src/projection-public-references.mjs",
  "addons/gbrain/src/projection-writer.mjs",
  "addons/gbrain/src/projection.mjs",
  "addons/gbrain/src/public-sequence-corpus.mjs",
  "addons/gbrain/src/public-sequence-policy.mjs",
  "addons/gbrain/src/remote-verification.mjs",
  "addons/gbrain/verification-contract.md",
].sort());

// Published releases through 0.1.6 have a ten-file download list.
export function releaseIncludesGbrain(version = releaseVersion()) {
  return !/^0\.1\.[0-6]$/.test(version);
}

export function gbrainAddonZipName(version = releaseVersion()) {
  return `molbio-gbrain-${version}.zip`;
}

export function gbrainAddonManifest(version = releaseVersion()) {
  if (!releaseIncludesGbrain(version)) return undefined;
  const files = GBRAIN_ADDON_ENTRIES.map((path) => {
    const source = resolve(repoRoot, path);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source) {
      throw new Error(`Missing or unsafe GBrain source file: ${path}`);
    }
    const head = gitBlobInfoAtHead(path);
    if (!head || !sameFileInfo(fileInfo(source), head)) {
      throw new Error(`GBrain source must match HEAD: ${path}`);
    }
    return { path, ...head };
  });
  return { zipPath: `release/${gbrainAddonZipName(version)}`, files };
}

export function readJson(relPath) {
  return JSON.parse(readFileSync(resolve(repoRoot, relPath), "utf8"));
}

export function releaseVersion() {
  const githubRef = process.env.GITHUB_REF ?? "";
  if (githubRef.startsWith("refs/tags/")) {
    return process.env.GITHUB_REF_NAME || githubRef.slice("refs/tags/".length);
  }
  return readJson("package.json").version;
}

export function releasePrimaryUploadAssetPaths(version = releaseVersion()) {
  return [
    ...RELEASE_UPLOAD_ASSETS,
    `release/${releaseZipName(version)}`,
    ...(releaseIncludesGbrain(version) ? [`release/${gbrainAddonZipName(version)}`] : []),
  ];
}

export function releaseZipName(version = releaseVersion()) {
  return `${releasePackageName}-${version}.zip`;
}

export function releaseZipPath(version = releaseVersion()) {
  return resolve(releaseRoot, releaseZipName(version));
}

export function releaseManifestPath(version = releaseVersion()) {
  return resolve(releaseRoot, `${releasePackageName}-${version}-manifest.json`);
}

export function releaseChecksumsPath(version = releaseVersion()) {
  return resolve(releaseRoot, `${releasePackageName}-${version}-checksums.txt`);
}

/** Hash the exact UTF-8 Lua bytes emitted by the plugin, without a second allowlist. */
export async function releaseMathFilterChecksums() {
  const result = await build({
    entryPoints: [resolve(repoRoot, "src/notebook-export-math.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  const scratch = mkdtempSync(join(tmpdir(), "molbio-math-filter-"));
  try {
    const modulePath = join(scratch, "math-filter.mjs");
    writeFileSync(modulePath, result.outputFiles[0].text);
    const { pandocMathFilterLua } = await import(pathToFileURL(modulePath).href);
    return [false, true].map((siunitxLoaded) => ({
      variant: siunitxLoaded ? "with-siunitx" : "without-siunitx",
      sha256: sha256Buffer(Buffer.from(pandocMathFilterLua(siunitxLoaded), "utf8")),
    }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function formatReleaseChecksums(assets, mathFilters) {
  return [
    ...assets.map((asset) => `${asset.sha256}  ${asset.path}  ${asset.sizeBytes}`),
    "",
    "# SHA-256 references for Share-package math-filter.lua (generated, not release assets)",
    ...mathFilters.map((filter) => `# math-filter.lua ${filter.variant} sha256: ${filter.sha256}`),
  ].join("\n") + "\n";
}

export async function releaseMathFilterChecksumErrors(report) {
  const errors = [];
  for (const filter of await releaseMathFilterChecksums()) {
    const hashes = [...report.matchAll(new RegExp(`^# math-filter\\.lua ${filter.variant} sha256: ([a-f0-9]{64})$`, "gm"))];
    if (hashes.length !== 1 || hashes[0][1] !== filter.sha256) {
      errors.push(`math-filter.lua ${filter.variant} hash is missing, duplicated, or differs from the generator`);
    }
  }
  return errors;
}

export function releaseUploadAssetPaths(version = releaseVersion()) {
  return [
    ...releasePrimaryUploadAssetPaths(version),
    `release/${releasePackageName}-${version}-manifest.json`,
    `release/${releasePackageName}-${version}-checksums.txt`,
  ];
}

export function releaseVersionCompatibilityErrors(version = releaseVersion()) {
  const pkg = readJson("package.json");
  const manifest = readJson("manifest.json");
  const versions = readJson("versions.json");
  const errors = [];
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    errors.push(`Release version must be a bare semver tag like 0.1.0, got ${version}`);
  }
  if (version !== pkg.version) {
    errors.push(`Release version ${version} does not match package.json ${pkg.version}`);
  }
  if (version !== manifest.version) {
    errors.push(`Release version ${version} does not match manifest.json ${manifest.version}`);
  }
  if (!Object.prototype.hasOwnProperty.call(versions, version)) {
    errors.push(`versions.json is missing an entry for ${version}`);
  } else if (versions[version] !== manifest.minAppVersion) {
    errors.push(`versions.json ${version} minAppVersion ${versions[version]} does not match manifest.json ${manifest.minAppVersion}`);
  }
  return errors;
}

export function expectedZipEntries() {
  return RELEASE_PACKAGE_ENTRIES.map((entry) => entry.dest).sort();
}

export function expectedPluginInstallEntries() {
  return RELEASE_PLUGIN_ENTRIES.map((entry) => entry.dest.slice(`${pluginFolderName}/`.length)).sort();
}

export function missingSourceFiles() {
  return RELEASE_PACKAGE_ENTRIES
    .map((entry) => entry.src)
    .filter((src) => !existsSync(resolve(repoRoot, src)));
}

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function sha256File(absPath) {
  return sha256Buffer(readFileSync(absPath));
}

export function fileInfo(absPath) {
  const stat = statSync(absPath);
  return {
    sizeBytes: stat.size,
    sha256: sha256File(absPath),
  };
}

export function gitBlobInfoAtHead(relPath, root = repoRoot) {
  const res = spawnSync("git", ["show", `HEAD:${relPath}`], {
    cwd: root,
    maxBuffer: 1024 * 1024 * 100,
  });
  if (res.status !== 0 || res.error) return null;
  return {
    sizeBytes: res.stdout.length,
    sha256: sha256Buffer(res.stdout),
  };
}

export function sameFileInfo(actual, expected) {
  return actual?.sizeBytes === expected?.sizeBytes && actual?.sha256 === expected?.sha256;
}

// Git chooses the display length from the build checkout's object database.
export function releaseShortHeadMatches(shortHead, fullHead) {
  return typeof shortHead === "string" && /^[0-9a-f]{4,}$/.test(shortHead) && fullHead.startsWith(shortHead);
}

export function releaseSourceHeadDrift({ root = repoRoot, entries = RELEASE_PACKAGE_ENTRIES } = {}) {
  const seen = new Set();
  const drift = [];
  for (const entry of entries) {
    if (seen.has(entry.src)) continue;
    seen.add(entry.src);

    const srcPath = resolve(root, entry.src);
    if (!existsSync(srcPath)) continue;

    const headInfo = gitBlobInfoAtHead(entry.src, root);
    // Some release inputs, such as main.js, are ignored build outputs rather
    // than tracked source. They are validated against the current package
    // copy elsewhere; this check is only for tracked package inputs that can
    // be compared to HEAD.
    if (!headInfo) continue;

    const sourceInfo = fileInfo(srcPath);
    if (!sameFileInfo(sourceInfo, headInfo)) {
      drift.push({
        source: entry.src,
        packagePath: entry.dest,
        current: sourceInfo,
        head: headInfo,
      });
    }
  }
  return drift;
}

export function releaseWorkingTreeChanges({ root = repoRoot } = {}) {
  const res = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 20,
  });
  if (res.status !== 0 || res.error) {
    return [{
      status: "??",
      path: "(git status unavailable)",
      detail: res.error?.message || res.stderr?.trim() || "git status failed",
    }];
  }
  return res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => ({
      status: line.slice(0, 2),
      path: line.slice(3),
      detail: "",
    }));
}

export function formatReleaseWorkingTreeChanges(changes) {
  if (!changes.length) return "release source worktree is clean";
  const rows = changes
    .slice(0, 50)
    .map((entry) => `- ${entry.status} ${entry.path}${entry.detail ? `: ${entry.detail}` : ""}`)
    .join("\n");
  const remainder = changes.length > 50 ? `\n- …and ${changes.length - 50} more` : "";
  return [
    "Release source worktree is not clean.",
    "",
    `${rows}${remainder}`,
    "",
    "Public artifacts record a gitHead and must be built from a fully committed source tree.",
    "Commit or revert every tracked and untracked source change before packaging a release.",
  ].join("\n");
}

export function fileInfoLabel(info) {
  return info ? `${info.sha256} ${info.sizeBytes}` : "missing";
}

export function formatReleaseSourceHeadDrift(drift) {
  if (!drift.length) return "tracked release package source files match HEAD";
  const rows = drift
    .map((entry) => `- ${entry.source} -> ${entry.packagePath}: current ${fileInfoLabel(entry.current)} HEAD ${fileInfoLabel(entry.head)}`)
    .join("\n");
  return [
    "Tracked release package source files differ from HEAD.",
    "",
    rows,
    "",
    "This is expected in a dirty worktree, but public release artifacts record gitHead.",
    "Commit or revert these tracked package files before packaging a release.",
  ].join("\n");
}

export function listZipEntries(absZipPath) {
  const res = spawnSync("unzip", ["-Z1", absZipPath], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 10,
  });
  if (res.status !== 0 || res.error) {
    throw new Error(res.error?.message || res.stderr.trim() || `Unable to inspect zip entries for ${absZipPath}`);
  }
  // Keep directories, duplicate entries and leading/trailing spaces visible.
  return res.stdout.replace(/\r?\n$/, "").split(/\r?\n/).sort();
}

export function walkFiles(root) {
  const out = [];
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const stat = statSync(abs);
      if (stat.isDirectory()) walk(abs);
      else out.push(relative(root, abs).split(/\\/g).join("/"));
    }
  }
  walk(root);
  return out.sort();
}

export function exactListDiff(actual, expected) {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  return {
    missing: expected.filter((entry) => !actualSet.has(entry)),
    extra: actual.filter((entry) => !expectedSet.has(entry)),
  };
}
