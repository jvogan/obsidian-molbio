import type { App, TFile } from "obsidian";
import { localModuleReportAttestation, type LocalModuleConfig, type LocalModuleRunResult } from "../modules/local-modules";
import { completeModuleReportOutput, fenceModuleOutput } from "../modules/module-report-output";
import { buildOperationReportNote, type OperationReportInput } from "../plasmid/operation-report";
import type { ResultSourceRevision } from "../result-source-revision";
import { captureStandaloneExportPrivacy, prepareStandaloneExport, StandaloneExportPrivacy, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { localDateTimeStamp } from "../util/local-date";
import { configuredReportFolder, ensureGeneratedOutputFolder, generatedOutputName } from "../vault-names";
import { vaultPathLockKey, withVaultPathLocks } from "../vault-write-lock";
import { assertVaultPlasmidSourceCurrent, type VaultPlasmidSourceSnapshot } from "./cloning-workflow-safety";

interface CrisprModuleReportInput {
  config: LocalModuleConfig;
  result: LocalModuleRunResult;
  source: VaultPlasmidSourceSnapshot;
  sourceRevision: ResultSourceRevision;
  output: string;
}

export async function saveCrisprModuleReport(app: App, input: CrisprModuleReportInput): Promise<TFile> {
  const { config, result, source, sourceRevision } = input;
  const output = completeModuleReportOutput(input.output);
  const assertSourceCurrent = () => assertVaultPlasmidSourceCurrent(app, source, true);
  await assertSourceCurrent();
  const captured = await captureStandaloneExportPrivacy(app, [source.path], source.isPrivate);
  const attestation = localModuleReportAttestation(result.attestation);
  const report: OperationReportInput = {
    operationName: "local-module-run",
    title: `${config.label} results — ${source.plasmid.name}`,
    status: result.ok ? result.warnings.length ? "warning" : "succeeded" : "failed",
    summary: `${config.label} on ${source.plasmid.name} · ${result.status}`,
    source: `Module: ${config.label} (${config.id})`,
    by: "user",
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    durationMs: result.durationMs,
    sourceRevision,
    subject: { name: source.plasmid.name, type: "plasmid", path: source.path, id: source.id },
    isPrivate: captured.isPrivate,
    inputs: [
      { label: "Adapter", value: config.id },
      { label: "Source revision", value: source.revision },
      { label: "Output format", value: config.outputFormat },
      ...(attestation ? [
        { label: "Configuration digest", value: attestation.configSha256 },
        { label: "Execution manifest digest", value: attestation.executionManifestSha256 },
        { label: "Executable digest", value: attestation.executableSha256 },
      ] : []),
    ],
    outputs: [
      { label: "Run status", value: result.status },
      { label: "Output size", value: Buffer.byteLength(output, "utf8"), unit: "bytes" },
    ],
    warnings: result.warnings,
    errors: result.errors,
    review: { provenance: `module:${config.id}` },
    frontmatter: {
      "molbio-module-id": config.id,
      "molbio-module-tool-class": config.toolClass ?? config.kind,
      "molbio-module-report-kind": config.reportKind ?? config.toolClass ?? config.kind,
    },
    sections: [{ title: "Module output", body: fenceModuleOutput(output) }],
  };
  let content = buildOperationReportNote(report);
  // An exact report must stay intact even when privacy projection would only
  // remove a label. Include it under private ownership with the user's consent.
  const classification = !captured.isPrivate && captured.text(content, ">") !== content
    ? new StandaloneExportPrivacy([], true, captured.assertCurrent, captured.recordWritten)
    : captured;
  const privacy = await prepareStandaloneExport(app, [source.path], false, classification, {
    title: "Save private report",
    body: "This module report contains private data. Save the complete result as a private note?",
    confirm: "Save as private",
  });
  if (privacy.isPrivate && !report.isPrivate) content = buildOperationReportNote({ ...report, isPrivate: true });

  const folder = configuredReportFolder(app);
  return withVaultPathLocks(app.vault, [vaultPathLockKey(source.path), vaultPathLockKey(folder)], async () => {
    await assertSourceCurrent();
    await privacy.assertCurrent();
    await ensureGeneratedOutputFolder(app, folder);
    const stamp = localDateTimeStamp(new Date(result.completedAt));
    const naming = generatedOutputName(app, `Module ${config.id} ${stamp}`, { folder, fallback: "module-result" });
    const file = { path: naming.filePath, content };
    return writeWithPrivateOwnership(app, { privacy, file }, file, {
      beforeContent: async () => { await assertSourceCurrent(); },
    });
  });
}
