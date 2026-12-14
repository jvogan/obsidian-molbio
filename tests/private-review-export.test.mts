import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(join(process.env.MOLBIO_TEST_TMP_DIR ?? tmpdir(), "molbio-review-export-privacy-"));
const shim = join(tempRoot, "shim.ts");
const bundle = join(tempRoot, "bundle.mjs");
const obsidianStub = join(tempRoot, "obsidian.mjs");
const absolute = (path: string) => resolve(repoRoot, path).replace(/\\/g, "/");

writeFileSync(obsidianStub, "export class TFile {}\n");
writeFileSync(shim, `
  export { writeVerificationRecord, writeMsaBuiltAgainst } from "${absolute("src/vault-metadata.ts")}";
  export { projectPublicNotebookExportNote, NotebookExportPrivacyError } from "${absolute("src/notebook-export-privacy.ts")}";
`);
await build({
  entryPoints: [shim],
  bundle: true,
  format: "esm",
  outfile: bundle,
  platform: "node",
  alias: { obsidian: obsidianStub },
  packages: "external",
  logLevel: "silent",
});
const mod = await import(pathToFileURL(bundle).href);
after(() => rmSync(tempRoot, { recursive: true, force: true }));

function makeFile(path: string) {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    stat: { mtime: 1 },
    content: "# Public review\n",
  };
}

function makeApp() {
  return {
    vault: {
      process: async (file: ReturnType<typeof makeFile>, transform: (source: string) => string) => {
        file.content = transform(file.content);
        return file.content;
      },
    },
  };
}

test("public export blocks the actual flat plasmid and MSA review records", async () => {
  const source = {
    path: "Private/trace.ab1",
    kind: "binary" as const,
    revision: `sha256:${"d".repeat(64)}`,
    mtime: 17,
    size: 29,
  };
  const plasmid = makeFile("Plasmids/public.md");
  const msa = makeFile("Alignments/public.md");
  const app = makeApp();

  await mod.writeVerificationRecord(app, plasmid, {
    status: "verified",
    reviewedSources: [source],
  });
  await mod.writeMsaBuiltAgainst(app, msa, "Plasmids/reference.md", {
    snapshot: {
      totalReads: 1,
      totalBp: 100,
      meanQualityPerRead: [31],
      readsAboveQ20: 1,
      anchorTemplate: "reference",
      acceptedReads: 1,
      weakReads: 0,
      unalignedReads: 0,
      hiddenReads: 0,
      alignmentSummary: "1 accepted, 0 weak, 0 unaligned",
      reviewedSources: [source],
    },
  });

  for (const file of [plasmid, msa]) {
    assert.match(file.content, /Private\/trace\.ab1/);
    assert.match(file.content, new RegExp(source.revision));
    const bytes = new TextEncoder().encode(file.content);
    assert.throws(
      () => mod.projectPublicNotebookExportNote({
        sourcePath: file.path,
        bytes,
        excludedPrivateReferences: [{ path: source.path }],
      }),
      (error: any) => error instanceof mod.NotebookExportPrivacyError
        && error.code === "private-reference" && error.target === source.path,
    );
  }
});
