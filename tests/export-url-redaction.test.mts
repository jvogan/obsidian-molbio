import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { buildGBrainProjection } from "../addons/gbrain/src/projection.mjs";

const scratch = mkdtempSync(join(process.env.MOLBIO_TEST_TMP_DIR ?? tmpdir(), "url-redaction-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const outfile = join(scratch, "api.mjs");
await build({ stdin: { contents: `
export * from "./src/notebook-export-privacy";
export * from "./src/notebook-export-plan";
export * from "./src/notebook-export-package";
export * from "./src/team-memory-projection";
`, loader: "ts", resolveDir: resolve(import.meta.dirname, "..") }, bundle: true, platform: "node", format: "esm", outfile, logLevel: "silent" });
const api = await import(pathToFileURL(outfile).href);
const unsafe = "https://user:secret123@files.example.org/run.csv?download=1&token=canarytoken&API_KEY=canarykey&password=canarypwd&signature=canarysig&X-Amz-Credential=canaryamz&X-Goog-Signature=canarygoog#data";
const safe = "https://files.example.org/run.csv?download=1#data";
const artifacts = ["path", "url", "href", "filename"].flatMap(key => [unsafe, "https://user:secret123@files.example.org/run.csv"].map(value => ({ name: "Data", [key]: value, sensitivity: "public" })));
const fm = { "molbio-kind": "result", artifacts };
const content = `---\nmolbio-kind: result\nartifacts: ${JSON.stringify(artifacts)}\n---\n\n[Data](${unsafe})\n`;
const noSecrets = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /secret123|canary(?:token|key|pwd|sig|amz|goog)|user:/);

test("notebook exports remove entire HTML attribute credentials after browser whitespace normalization", () => {
  const body = `<a href=" https://host/file?token=abc'SECRET">one</a>\n<a href='https://host/file?to\nken=SECRET'>two</a>
<img srcset="https://cdn.example/a.png?width=400 1x, https://cdn.example/b.png?token=SECRET 2x">
<link imagesrcset="https://cdn.example/a.png?width=400 400w, https://cdn.example/b.png?token=SECRET 800w">
<a ping="https://host/a?keep=1 https://host/b?token=SECRET">three</a>
<meta content="https://host/a?keep=1 then https://host/b?token=SECRET">`;
  const projected = api.projectPublicNotebookExportNote({ sourcePath: "Result.md", bytes: new TextEncoder().encode(body) });
  assert.doesNotMatch(projected.content, /SECRET/);
  assert.equal(projected.redacted, true);
  assert.equal(new TextDecoder().decode(projected.bytes), projected.content);
  const plan = api.buildNotebookExportPlan({ root: "Result.md", notes: [{ path: "Result.md", content: body, object: { kind: "result", title: "Result" } }] });
  assert.doesNotMatch(JSON.stringify(api.buildNotebookExportPackagePlan(plan)), /SECRET/);
});

test("GBrain removes artifact URL credentials in both profiles, retaining useful URLs", () => {
  for (const profile of ["coordination", "knowledge"]) {
    const projection = buildGBrainProjection([{ sourcePath: "Result.md", frontmatter: fm, body: `[Data](${unsafe})` }], { profile });
    noSecrets(projection);
    assert.ok(projection.pages[0].markdown.includes(safe));
  }
});

test("team memory synchronous and asynchronous app paths redact artifact URLs", async () => {
  const records = await api.collectTeamMemoryRecords({ markdownPaths: ["Result.md"], allPaths: ["Result.md"], read: async () => content });
  for (const profile of ["coordination", "knowledge"]) {
    const options = { profile, includeExports: false };
    const sync = api.projectTeamMemory(records, options);
    const asyncResult = await api.projectTeamMemoryAsync(records, options);
    assert.equal(sync.projection.pages.length, 1);
    noSecrets(sync);
    assert.deepEqual(asyncResult, sync);
  }
});

test("public notebook note projection sanitizes artifact metadata and body URLs from bytes", () => {
  const projected = api.projectPublicNotebookExportNote({ sourcePath: "Result.md", bytes: new TextEncoder().encode(content) });
  noSecrets(projected.content);
  assert.equal(new TextDecoder().decode(projected.bytes), projected.content);
  assert.equal(projected.redacted, true);
  assert.ok(projected.content.includes(safe));
});

test("notebook plan and emitted package contain no credentials from artifact URL warnings or note copies", () => {
  const plan = api.buildNotebookExportPlan({ root: { kind: "result", title: "Result" }, notes: [{ path: "Result.md", content, object: { kind: "result", title: "Result", artifacts } }] });
  noSecrets(plan);
  const pkg = api.buildNotebookExportPackagePlan(plan);
  noSecrets(pkg);
});

test("explicit relative Markdown links select the containing folder and never fall back to a root alias", () => {
  const result = buildGBrainProjection([
    { sourcePath: "Results.md", frontmatter: { "molbio-kind": "result" } },
    { sourcePath: "Run/Results.md", frontmatter: { "molbio-kind": "result" } },
    { sourcePath: "Run/Sub/Experiment.md", frontmatter: { "molbio-kind": "experiment" }, body: "[up](../Results.md#data)" },
    { sourcePath: "Run/Experiment.md", frontmatter: { "molbio-kind": "experiment" }, body: "[local](./Results.md) [missing](./Missing/../Absent.md) [root](Results.md)" },
  ], { profile: "knowledge" });
  const local = result.pages.find((p: any) => p.sourcePath === "Run/Results.md")!;
  const root = result.pages.find((p: any) => p.sourcePath === "Results.md")!;
  const experiment = result.pages.find((p: any) => p.sourcePath === "Run/Experiment.md")!;
  assert.ok(experiment.markdown.includes(`[[${local.slug}|local]]`));
  assert.ok(experiment.markdown.includes(`[[${root.slug}|root]]`));
  assert.ok(result.pages.find((p: any) => p.sourcePath === "Run/Sub/Experiment.md")!.markdown.includes(`[[${local.slug}#data|up]]`));
  const missing = buildGBrainProjection([
    { sourcePath: "Results.md", frontmatter: { "molbio-kind": "result" } },
    { sourcePath: "Run/Experiment.md", frontmatter: { "molbio-kind": "experiment" }, body: "[missing](./Results.md)" },
  ], { profile: "knowledge" });
  assert.doesNotMatch(missing.pages.find((p: any) => p.sourcePath === "Run/Experiment.md")!.markdown, /\[\[[^\]]+\|missing\]\]/);
});

test("credential parameter variants and userinfo are removed while ordinary URLs are byte-preserved", async () => {
  const { redactCredentialUrls } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  for (const key of ["token", "access_token", "api-key", "SECRET", "password", "passwd", "sig", "signature", "X-Amz-Date", "x-amz-security-token", "X-Goog-Credential", "AWSAccessKeyId", "%74oken"]) {
    assert.equal(redactCredentialUrls(`https://files.example.org/run.csv?${key}=canarytoken&download=1`), "https://files.example.org/run.csv?download=1");
  }
  for (const credentials of ["user:secret123", "user:secret(123)", "user:secret%40123"]) {
    assert.equal(redactCredentialUrls(`https://${credentials}@files.example.org/run.csv`), "https://files.example.org/run.csv");
  }
  assert.equal(redactCredentialUrls("//user:secret123@files.example.org/run.csv?sig=canarysig"), "//files.example.org/run.csv");
  for (const text of ["// ordinary comment", "https://files.example.org/run.csv?a=1%202&b=3#data", "folder/run.csv"]) assert.equal(redactCredentialUrls(text), text);
  assert.equal(redactCredentialUrls("https://user:secret123@files.example.org/run.csv#access_token=canarytoken"), "https://files.example.org/run.csv");
});

test("include-private sync/async plans and direct package copies still remove URL credentials", async () => {
  const input = { root: "Result.md", includePrivate: true, notes: [{ path: "Result.md", content, object: { kind: "result", title: "Result", artifacts } }] };
  const sync = api.buildNotebookExportPlan(input);
  const asyncPlan = await api.buildNotebookExportPlanAsync(input);
  noSecrets(sync);
  noSecrets(asyncPlan);
  const projected = sync.manifestEntries.find((e: any) => e.sourcePath === "Result.md");
  assert.ok(projected.content.includes(safe));
  // Hand-authored plans must not bypass the package serialization boundary.
  const direct = { ...sync, manifestEntries: sync.manifestEntries.map((e: any) => e.sourcePath === "Result.md" ? { ...e, content, bytes: new TextEncoder().encode(content) } : e) };
  const pkg = api.buildNotebookExportPackagePlan(direct, { includePrivate: true });
  noSecrets(pkg);
  const entry = pkg.noteCopies[0];
  assert.ok(entry.content.includes(safe));
  assert.notEqual(entry.sourceChecksum, entry.packageChecksum);
  assert.equal(new TextDecoder().decode(entry.bytes), entry.content);
});

test("encoded and line-wrapped credential URLs redact in both GBrain profiles", async () => {
  const { redactCredentialUrls } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  const url = "https://results.example/result?label=two%20words&token=CANARYSECRET&download=1";
  const cases = [
    url.replace("token", "to\nken"),
    url.replace("token", "to \r\n  ken"),
    encodeURIComponent(url),
    encodeURIComponent(encodeURIComponent(url)),
    encodeURIComponent(encodeURIComponent(encodeURIComponent(url))),
    Array.from(new TextEncoder().encode(url), byte => `%${byte.toString(16).padStart(2, "0")}`).join(""),
  ];
  for (const input of cases) {
    const body = `Source: ${input}`;
    const clean = redactCredentialUrls(body);
    assert.doesNotMatch(clean, /CANARYSECRET/);
    assert.match(clean, /download=1/);
    for (const profile of ["coordination", "knowledge"]) {
      const result = buildGBrainProjection([{ sourcePath: "Result.md", frontmatter: { "molbio-kind": "result" }, body }], { profile });
      assert.doesNotMatch(JSON.stringify(result), /CANARYSECRET/);
    }
  }
  for (const clean of ["name@example.org", encodeURIComponent("https://results.example/result?download=1"), encodeURIComponent(encodeURIComponent("https://results.example/result?label=two%20words"))]) {
    assert.equal(redactCredentialUrls(clean), clean);
  }
});


test("decoding never reveals an encoded tail of a removed credential", async () => {
  const { redactCredentialUrls } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  for (const url of [
    "https://results.example/result?token=prefix%26keep=CANARYSECRET&download=1",
    "https://user%2F:CANARYSECRET@results.example/result?download=1",
    "https://results.example/result?token=prefix%2526keep=CANARYSECRET&download=1",
  ]) {
    assert.equal(redactCredentialUrls(url), "https://results.example/result?download=1");
  }
});


test("adjacent URL lines remain separate links", async () => {
  const { redactCredentialUrls } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  const clean = "https://results.example/result?download=1";
  assert.equal(redactCredentialUrls(`${clean}&token=CANARYSECRET\n${clean}&token=CANARYSECRET`), `${clean}\n${clean}`);
});

for (const [label, url] of [
  ["split scheme", "https:/\n/results.example/result?token=CANARYSECRET"],
  ["apostrophe in credential", "https://results.example/result?token=abc'CANARYSECRET"],
] as const) {
  test(`${label} is removed from Share, Pandoc and GBrain structured URLs`, () => {
    const body = `Citation [@paper].\n\n[safe](https://example.org "Download ${url}")\n\n[result](${url})`;
    for (const pandocFriendly of [false, true]) {
      const plan = api.buildNotebookExportPlan({ root: "Public.md", notes: [
        { path: "Public.md", content: body, object: { kind: "project", id: "public", title: "Public" } },
      ] });
      const pkg = api.buildNotebookExportPackagePlan(plan, {
        pandocFriendly, cslLibrary: { paper: { id: "paper", type: "article", title: "Public study", URL: url } },
      });
      for (const entry of pkg.entries) {
        const bytes = api.getNotebookExportEntryBytes(entry, pandocFriendly);
        assert.doesNotMatch(new TextDecoder().decode(bytes), /CANARYSECRET/, `${pandocFriendly}: ${entry.kind}`);
      }
      if (pandocFriendly) {
        const references = JSON.parse(pkg.entries.find((entry: any) => entry.kind === "csl-references").content);
        assert.equal(references[0].URL, "https://results.example/result");
        assert.ok(pkg.entries.some((entry: any) => entry.packagePath.endsWith("complete-project.md")));
      }
    }
    for (const profile of ["coordination", "knowledge"]) {
      const result = buildGBrainProjection([{ sourcePath: "Public.md", frontmatter: { "molbio-kind": "result" }, body }], { profile });
      assert.equal(result.pages.length, 1);
      assert.doesNotMatch(JSON.stringify(result), /CANARYSECRET/, profile);
    }
  });
}

test("URL discovery preserves raw offsets and respects Markdown enclosing delimiters", async () => {
  const { redactCredentialUrls, redactCredentialUrlValue } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  const split = "https:/\r\n  /results.example/result?token=CANARYSECRET";
  const quoted = "https://results.example/result?token=abc'CANARYSECRET";
  const doubleQuoted = 'https://results.example/result?token=abc"CANARYSECRET';
  for (const body of [
    `Before\n\n[safe](https://example.org "Download ${split}") after.`,
    `[result](<${quoted}>) after.`,
    `[result]: ${quoted} "Title"\nAfter.`,
    `[safe](https://example.org 'Download ${doubleQuoted}') after.`,
    `[safe](https://example.org (Download ${quoted})) after.`,
    `Encoded prefix %61\n${encodeURIComponent(split)} after.`,
    `Before\n${split} after.`,
  ]) {
    const clean = redactCredentialUrls(body);
    assert.doesNotMatch(clean, /CANARYSECRET/);
    assert.match(clean, /after\.|After\./);
    if (body.startsWith("Before")) assert.ok(clean.startsWith("Before\n"));
  }
  for (const value of [
    "// ordinary comment",
    "name@example.org",
    "https:/\n/results.example/result?download=1",
    encodeURIComponent(encodeURIComponent("https://results.example/result?download=1")),
    "https://results.example/result?label=reader's",
  ]) {
    assert.equal(redactCredentialUrls(value), value);
    assert.equal(redactCredentialUrlValue(value), value);
    assert.equal(redactCredentialUrls(`[result](${value})`), `[result](${value})`);
  }
});

function assertRecipientCopies(body: string) {
  for (const pandocFriendly of [false, true]) {
    const plan = api.buildNotebookExportPlan({ root: "Public.md", notes: [
      { path: "Public.md", content: body, object: { kind: "project", id: "public", title: "Public" } },
    ] });
    const pkg = api.buildNotebookExportPackagePlan(plan, { pandocFriendly });
    for (const entry of pkg.entries) {
      const bytes = api.getNotebookExportEntryBytes(entry, pandocFriendly);
      assert.doesNotMatch(new TextDecoder().decode(bytes), /CANARYSECRET/, `${pandocFriendly}: ${entry.packagePath}`);
    }
    if (pandocFriendly) {
      const complete = pkg.entries.find((entry: any) => entry.packagePath.endsWith("complete-project.md"));
      assert.ok(complete, "complete-project.md is emitted");
      assert.doesNotMatch(complete.content, /CANARYSECRET/);
    }
  }
  for (const profile of ["coordination", "knowledge"]) {
    const result = buildGBrainProjection([{ sourcePath: "Public.md", frontmatter: { "molbio-kind": "result" }, body }], { profile });
    assert.equal(result.pages.length, 1);
    assert.doesNotMatch(result.pages[0].markdown, /CANARYSECRET/, profile);
  }
}

test("each URL in a Markdown title is sanitized in Share, Pandoc and GBrain", async () => {
  const { redactCredentialUrls } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  for (const [open, close] of [['"', '"'], ["'", "'"], ["(", ")"]]) {
    for (const prefix of ["[link](https://example.org ", "[link]: https://example.org "]) {
      const body = `${prefix}${open}Compare https://one.example/a?download=1 and https://two.example/b?token=CANARYSECRET${close}${prefix.startsWith("[link](") ? ")" : ""}`;
      assertRecipientCopies(body);
      assert.equal(redactCredentialUrls(body), body.replace("?token=CANARYSECRET", ""));
    }
  }
});

test("internal bare URL apostrophes are sanitized while enclosing quotes end URLs", async () => {
  const { redactCredentialUrls } = await import("../addons/gbrain/src/artifact-url-privacy.mjs");
  const body = "See https://example.org/reader's-guide?token=CANARYSECRET for details.";
  assertRecipientCopies(body);
  assert.equal(redactCredentialUrls(body), body.replace("?token=CANARYSECRET", ""));
  for (const quote of ["'", '"', "`", "<"]) {
    const close = quote === "<" ? ">" : quote;
    const quoted = `See ${quote}https://example.org/guide?token=CANARYSECRET${close} for details.`;
    assertRecipientCopies(quoted);
    assert.equal(redactCredentialUrls(quoted), quoted.replace("?token=CANARYSECRET", ""));
  }
  const clean = "See https://example.org/reader's-guide?download=1 for details.";
  assert.equal(redactCredentialUrls(clean), clean);
});
