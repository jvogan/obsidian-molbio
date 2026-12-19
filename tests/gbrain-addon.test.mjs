import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../addons/gbrain/bin/molbio-gbrain.mjs", import.meta.url));

test("the standalone CLI previews a private selection and requires approval before indexing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "team memory "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, "notes");
  const output = join(root, "pages");
  const home = join(root, "local");
  const connection = join(root, "connection.json");
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env: { HOME: root }, encoding: "utf8", timeout: 15_000,
  });
  const check = (...args) => {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(invoke("install-pack", "--apply").status, 1);
  assert.equal(existsSync(join(root, ".gbrain")), false);
  mkdirSync(vault);
  writeFileSync(join(vault, "Atlas.md"), "---\nmolbio-kind: project\nmolbio-id: demo-atlas\ntitle: Atlas project\n---\nNote body");
  writeFileSync(join(vault, "Hidden.md"), "---\nmolbio-kind: project\nmolbio-id: demo-hidden\nprivate: true\n---\nHidden body");
  const project = ["project", "--vault", vault, "--output", output];
  const preview = check(...project);
  assert.equal(preview.projectedPages, 1);
  assert.equal(preview.privacy.privateNotesExcluded, 1);
  assert.equal(existsSync(output), false);
  check(...project, "--apply");
  const local = check("verify", "--output", output);
  assert.equal(local.publishReady, true);
  assert.equal(local.ingestionReady, false);
  const page = join(output, local.manifest.entries[0].relativePath);
  assert.doesNotMatch(readFileSync(page, "utf8"), /Hidden|Note body/);
  const plan = check("plan", "--output", output);
  assert.ok(plan.commands.find(command => command.id === "preview-sync").argv.includes("native-sync"));
  assert.equal(plan.commands.find(command => command.id === "sync").argv.at(-1), "--apply");
  assert.match(invoke("setup-local", "--output", output).stderr, /absolute path/);

  if (existsSync("/usr/bin/git")) {
    const checkout = join(root, "runtime");
    for (const dir of [".git", "node_modules", "src"]) mkdirSync(join(checkout, dir), { recursive: true });
    writeFileSync(join(checkout, "src", "cli.ts"), "");
    const draft = check("setup-local", "--output", output, "--work-dir", home,
      "--runtime-source", checkout, "--bun", process.execPath);
    assert.equal(draft.mode, "dry-run");
    assert.equal(draft.approved, false);
    assert.equal(existsSync(home), false);
  }
  mkdirSync(join(home, ".gbrain"), { recursive: true });
  writeFileSync(join(home, ".gbrain", "config.json"), JSON.stringify({ engine: "pglite", embedding_disabled: true }));
  const config = {
    runtime: { home, cliPath: cli, bunPath: process.execPath }, sourceId: "molbio-team", output,
    snapshot: join(root, "snapshot"), ledgerPath: join(root, "ledger.json"),
    policy: { approved: false, sourceId: "molbio-team", expectedGeneration: local.manifest.generation, profile: "coordination" },
  };
  const args = ["--connection", connection];
  writeFileSync(connection, JSON.stringify(config));
  check("install-pack", ...args, "--apply");
  assert.equal(check("doctor", ...args).configurationReady, true);
  assert.equal(check("native-connect", ...args).pages, 1);
  const sync = check("native-sync", ...args);
  assert.deepEqual(sync.removalPaths, []);
  assert.equal(sync.policyApproved, false);
  assert.equal(sync.policyMatchesPublication, true);
  assert.equal(sync.accessVerified, false);
  assert.equal(existsSync(config.snapshot), false);
  assert.equal(existsSync(config.ledgerPath), false);
  writeFileSync(connection, JSON.stringify({ ...config, snapshot: output }));
  assert.match(invoke("native-sync", ...args).stderr, /separate folders/);
  writeFileSync(connection, '{"invalid":"private-text"');
  const invalid = invoke("native-sync", ...args);
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stderr, /private-text/);
  assert.match(invalid.stderr, /valid JSON/);
});
