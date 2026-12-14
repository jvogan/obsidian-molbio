import { OperationRefusalError } from "./operation-refusal";
import { assertNonInventoryOutputTarget } from "./inventory-stock-constraints";
import { readAgentWrites, routeWroteUnchanged } from "./agent-write-ledger";
import { TFile, type App } from "obsidian";
import { createHash } from "crypto";
import { parseAb1, inspectAb1AllocationClaims } from "./plasmid/ab1";
import { buildTraceNotebookNote, updateTraceNotebookNote } from "./plasmid/trace-note";
import { captureVaultPlasmidSource } from "./view/cloning-workflow-safety";
import { ensureGeneratedOutputFolder, findUnusedVaultPath, sanitizeVaultSegment } from "./vault-names";
import { acquireVaultPathLocks, vaultPathLockKey } from "./vault-write-lock";
import { deleteUnchangedCreatedOutput } from "./vault-created-output";
import { computeVaultRevision } from "./vault-revision";
import { atomicProcessVaultText, parseSourceFrontmatter } from "./util/source-frontmatter";
import { logActivity } from "./view/activity-log";
import { WritePreviewReceiptError, writePreviewReceiptRegistryFor } from "./write-preview-receipt";
import { assertBridgeSangerBinaryBudget, assertBridgeSangerPreflightBudget, assertBridgeSangerResultBudget } from "./bridge-analysis-limits";

export class TraceImportError extends Error {
  constructor(readonly status: number, readonly code: string, message: string,
    readonly partial?: { notePath: string; tracePath: string; traceAction: "created" | "replaced"; revision: string }) { super(message); }
}
function checkBinaryBudget(size: number) {
  try { assertBridgeSangerBinaryBudget(size); }
  catch (error) { throw new TraceImportError(413, "SANGER_INPUT_TOO_LARGE", String(error)); }
}
const invalid = (message: string): never => { throw new TraceImportError(400, "INVALID_FIELD", message); };
const changed = (): never => { throw new TraceImportError(409, "SOURCE_CHANGED", "Trace import inputs or destinations changed; preview again."); };
const hashBytes = (bytes: ArrayBuffer) => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
function vaultPath(value: unknown): string {
  if (typeof value !== "string" || !value || /[\\\0\r\n]/.test(value)
    || value.split("/").some((part) => !part || part === "." || part === "..") || /^[A-Za-z]:/.test(value)) {
    return invalid("Use a vault-relative file path without traversal segments.");
  }
  return value;
}
async function inputBytes(app: App, body: Record<string, unknown>) {
  if ((body.path !== undefined) === (body.ab1Base64 !== undefined)) invalid("Supply either path or ab1Base64 with fileName.");
  if (body.path !== undefined) {
    const path = vaultPath(body.path);
    if (!/\.(ab1|abi)$/i.test(path)) invalid("Choose an .ab1 or .abi file.");
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new TraceImportError(404, "TRACE_NOT_FOUND", "The trace file was not found in this vault.");
    checkBinaryBudget(file.stat.size);
    const bytes = await app.vault.readBinary(file);
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) changed();
    checkBinaryBudget(bytes.byteLength);
    return { bytes, fileName: file.name, sourcePath: path, sourceFile: file };
  }
  if (typeof body.fileName !== "string" || !/^[^/\\\0\r\n]+\.(ab1|abi)$/i.test(body.fileName)) invalid("Provide an .ab1 or .abi fileName.");
  if (typeof body.ab1Base64 !== "string" || !body.ab1Base64 || body.ab1Base64.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.ab1Base64)) invalid("ab1Base64 must contain valid base64 bytes.");
  const buffer = Buffer.from(body.ab1Base64 as string, "base64");
  checkBinaryBudget(buffer.byteLength);
  return { bytes: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
    fileName: body.fileName as string, sourcePath: undefined, sourceFile: undefined };
}
type Plan = Awaited<ReturnType<typeof makePlan>>;
const plans = new WeakMap<object, Map<string, Plan>>();
function registry(app: App) {
  let entries = plans.get(app.vault);
  if (!entries) { entries = new Map(); plans.set(app.vault, entries); }
  for (const [token, plan] of entries) if (plan.expiresAt <= Date.now()) entries.delete(token);
  return entries;
}
function requestBinding(body: Record<string, unknown>) {
  const { write: _write, previewReceipt: _receipt, idempotencyKey: _key, ab1Base64: _bytes, ...rest } = body;
  return rest;
}
async function fileState(app: App, path: string, binary: boolean) {
  const file = app.vault.getAbstractFileByPath(path);
  if (!file) return null;
  if (!(file instanceof TFile)) throw new TraceImportError(409, "PATH_COLLISION", `A folder occupies ${path}; choose another name.`);
  return binary ? hashBytes(await app.vault.readBinary(file)) : computeVaultRevision(await app.vault.read(file));
}
async function makePlan(app: App, body: Record<string, unknown>, input: Awaited<ReturnType<typeof inputBytes>>) {
  const allowed = new Set(["path", "ab1Base64", "fileName", "name", "referencePath", "collision", "write", "previewReceipt", "idempotencyKey"]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) invalid(`Unknown trace import field: ${key}.`);
  const collision = body.collision ?? "cancel";
  if (!["cancel", "rename", "overwrite"].includes(collision as string)) invalid("collision must be cancel, rename or overwrite.");
  if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) invalid("name must be non-empty.");
  assertBridgeSangerPreflightBudget(inspectAb1AllocationClaims(input.bytes));
  const parsed = parseAb1(input.bytes);
  assertBridgeSangerResultBudget({ channelSampleCounts: [...parsed.channels.values()].map((channel) => channel.values.length), baseCallCount: parsed.baseCalls.length, traceLength: parsed.traceLength });
  if (!parsed.ok) throw new TraceImportError(422, "INVALID_AB1", parsed.errors.join("; "));
  const fileBase = input.fileName.replace(/\.(ab1|abi)$/i, "");
  // Match the dialog's vault-file suggestion (plate-well suffix excluded).
  const suggested = input.sourcePath
    ? /^(read|trace|sample)(?:[_-]?\d+)?$/i.test(fileBase) && parsed.sampleName?.trim()
      ? parsed.sampleName.trim() : fileBase.replace(/_[A-H]\d{2}$/i, "")
    : fileBase;
  const raw = (body.name as string | undefined) ?? suggested.replace(/[\s/\\:*?"<>|]+/g, "_");
  const safe = sanitizeVaultSegment(raw.trim(), "imported-ab1");
  let notePath = `Sanger/${safe}.md`;
  let tracePath = input.sourcePath ?? `Sanger/${safe}${input.fileName.match(/\.(ab1|abi)$/i)![0]}`;
  const collisions = [notePath, ...(!input.sourcePath ? [tracePath] : [])].filter((path) => app.vault.getAbstractFileByPath(path));
  if (collision === "rename") {
    notePath = findUnusedVaultPath(app, notePath);
    if (!input.sourcePath) tracePath = findUnusedVaultPath(app, tracePath);
  }
  const noteState = await fileState(app, notePath, false);
  const traceState = await fileState(app, tracePath, true);
  const existingNote = noteState ? await app.vault.read(app.vault.getAbstractFileByPath(notePath) as TFile) : undefined;
  const priorReference = existingNote ? parseSourceFrontmatter(existingNote).frontmatter?.sanger_compared_to : undefined;
  const referencePath = body.referencePath === undefined ? priorReference : body.referencePath;
  const reference = referencePath == null ? undefined : await captureVaultPlasmidSource(app, vaultPath(referencePath));
  if (reference && !reference.plasmid.sequence) invalid("Choose a reference note containing a sequence.");
  const noteInput = {
    title: body.name ? raw.trim() : input.sourcePath ? safe : parsed.sampleName?.trim() || safe,
    tracePath, sourceFilename: input.fileName, sampleName: parsed.sampleName,
    baseCallCount: parsed.baseCalls.length,
    meanQuality: parsed.baseCalls.length ? parsed.baseCalls.reduce((sum, base) => sum + base.quality, 0) / parsed.baseCalls.length : 0,
    channelCount: parsed.channels.size, warnings: parsed.warnings,
    referenceName: reference?.plasmid.name, referencePath: reference?.path, referenceId: reference?.id,
  };
  const cancelled = collision === "cancel" && collisions.length > 0;
  const note = cancelled ? undefined : existingNote
    ? updateTraceNotebookNote(existingNote, noteInput, { clearReference: body.referencePath === null })
    : buildTraceNotebookNote(noteInput);
  return { notePath, tracePath, note, noteState, traceState, reference, cancelled, collisions,
    sourcePath: input.sourcePath, sourceFile: input.sourceFile,
    referenceFile: reference ? app.vault.getAbstractFileByPath(reference.path) : undefined, fileName: input.fileName, bytesHash: hashBytes(input.bytes),
    request: requestBinding(body), expiresAt: Date.now() + 10 * 60 * 1000,
    summary: { sampleName: parsed.sampleName, baseCallCount: noteInput.baseCallCount, meanQuality: noteInput.meanQuality,
      channelCount: noteInput.channelCount, warnings: parsed.warnings },
  };
}
const binding = (plan: Plan) => ({ request: plan.request, bytesHash: plan.bytesHash,
  notePath: plan.notePath, tracePath: plan.tracePath, noteState: plan.noteState, traceState: plan.traceState,
  reference: plan.reference ? { path: plan.reference.path, revision: plan.reference.revision } : null });

// Raised only before a write has run, so retrying cannot duplicate a commit.
class TraceImportGuardInvalidatedError extends Error {}

/** Hash reviewed inputs, then keep a synchronous guard alive through queued writes. */
async function commitIfCurrent<T>(app: App, plan: Plan, traceState: string | null,
  write: (assertCurrent: () => void) => Promise<T>): Promise<T> {
  const targets = [
    { path: plan.notePath, binary: false, expected: plan.noteState },
    { path: plan.tracePath, binary: true, expected: traceState, identity: plan.sourceFile },
    ...(plan.reference ? [{ path: plan.reference.path, binary: false,
      expected: plan.reference.revision, identity: plan.referenceFile }] : []),
  ];
  // A retry may refresh hashes and stats, but must never adopt a replacement
  // file with identical bytes (including a previously absent destination).
  const identities = targets.map(target => app.vault.getAbstractFileByPath(target.path));
  for (let attempt = 0; attempt < 2; attempt++) {
    let invalidated = false;
    const invalidate = (file: { path: string }, oldPath?: string) => {
      if (targets.some((target) => target.path === file.path || target.path === oldPath)) invalidated = true;
    };
    // Events also catch same-stat edits while Vault.process or the desktop text
    // queue waits. Identity/stat checks cover adapters without vault events.
    const events = typeof app.vault.on === "function" && typeof app.vault.offref === "function"
      ? [app.vault.on("modify", invalidate), app.vault.on("delete", invalidate), app.vault.on("rename", invalidate)] : [];
    try {
      const states = await Promise.all(targets.map(async (target, index) => {
        const file = app.vault.getAbstractFileByPath(target.path);
        if (file !== identities[index]) return changed();
        if (!file) return { target, file, hash: null };
        if (!(file instanceof TFile) || (target.identity && target.identity !== file)) return changed();
        const { size, mtime } = file.stat;
        let hash: string;
        try {
          const bytes = target.binary ? await app.vault.readBinary(file) : await app.vault.read(file);
          hash = typeof bytes === "string" ? computeVaultRevision(bytes) : hashBytes(bytes);
        } catch { return changed(); }
        return { target, file, size, mtime, hash };
      }));
      const assertCurrent = () => {
        if (invalidated) throw new TraceImportGuardInvalidatedError();
        for (const { target, file, size, mtime, hash } of states) {
          if (hash !== target.expected || app.vault.getAbstractFileByPath(target.path) !== file
            || (file && (file.path !== target.path || file.stat.size !== size || file.stat.mtime !== mtime))) changed();
        }
      };
      assertCurrent();
      return await write(assertCurrent);
    } catch (error) {
      if (!(error instanceof TraceImportGuardInvalidatedError)) throw error;
      if (attempt === 1) changed();
      // A delayed notification from our binary staging can invalidate the next
      // guard. Re-read every reviewed input under fresh event subscriptions,
      // then retry once; real byte or identity changes still fail closed.
    } finally {
      for (const event of events) app.vault.offref(event);
    }
  }
  return changed();
}

/** The same trace-note builders and safe binary overwrite contract as ImportAb1Modal. */
export async function importBridgeTrace(app: App, body: Record<string, unknown>, actor: string,
  committed: (path: string, revision?: string) => void,
  prepare?: (plan: { notePath: string; tracePath: string; parents: Array<{ path: string; revision: string }>; targets: Array<{ path: string; revision?: string }> }) => Promise<void>) {
  if (body.write !== undefined && typeof body.write !== "boolean") invalid("write must be false for preview or true to import.");
  const input = await inputBytes(app, body);
  const receipts = writePreviewReceiptRegistryFor(app.vault);
  if (body.write !== true) {
    const plan = await makePlan(app, body, input);
    if (plan.cancelled) return { previewOnly: true, cancelled: true, collisions: plan.collisions };
    const receipt = receipts.issue("sanger-import", binding(plan));
    const entries = registry(app);
    while (entries.size >= 256) entries.delete(entries.keys().next().value!);
    entries.set(receipt.token, plan);
    return { previewOnly: true, notePath: plan.notePath, tracePath: plan.tracePath,
      referencePath: plan.reference?.path, summary: plan.summary, note: plan.note, previewReceipt: receipt };
  }
  const token = (body.previewReceipt as { token?: string } | undefined)?.token;
  const plan = token ? registry(app).get(token) : undefined;
  if (!plan) throw new WritePreviewReceiptError(token ? "PREVIEW_RECEIPT_STALE" : "PREVIEW_RECEIPT_REQUIRED", "Preview the trace import and pass its unchanged receipt.");
  const lease = await acquireVaultPathLocks(app.vault,
    ["Sanger", plan.notePath, plan.tracePath, ...(plan.reference ? [plan.reference.path] : [])].map(vaultPathLockKey));
  try {
    receipts.consume(body.previewReceipt, "sanger-import", { ...binding(plan), request: requestBinding(body), bytesHash: hashBytes(input.bytes) }, "Trace import");
    registry(app).delete(token!);
    // Validate every reviewed target before journaling or creating any output folder.
    await commitIfCurrent(app, plan, plan.traceState, async (assertCurrent) => { assertCurrent(); });
    await prepare?.({ notePath: plan.notePath, tracePath: plan.tracePath,
      parents: [...(plan.reference ? [{ path: plan.reference.path, revision: plan.reference.revision }] : []),
        ...(plan.noteState ? [{ path: plan.notePath, revision: plan.noteState }] : []),
        ...(!plan.sourcePath && plan.traceState ? [{ path: plan.tracePath, revision: `sha256:${plan.traceState}` }] : [])],
      targets: [{ path: plan.notePath, revision: computeVaultRevision(plan.note!) },
        ...(!plan.sourcePath ? [{ path: plan.tracePath, revision: `sha256:${plan.bytesHash}` }] : [])] });
    await ensureGeneratedOutputFolder(app, "Sanger");
    const existingTrace = app.vault.getAbstractFileByPath(plan.tracePath);
    const vault = app.vault as typeof app.vault & {
      modifyBinaryIfRevision?: (file: TFile, bytes: ArrayBuffer, revision: string) => Promise<boolean>;
    };
    let created: TFile | undefined;
    let previousBytes: ArrayBuffer | undefined;
    let overwritten = false;
    let companion: TFile;
    try {
      if (!plan.sourcePath) await commitIfCurrent(app, plan, plan.traceState, async (assertCurrent) => {
        if (existingTrace instanceof TFile) {
          if (!vault.modifyBinaryIfRevision) throw new TraceImportError(409, "SAFE_OVERWRITE_UNAVAILABLE", "Safe binary overwrite is unavailable; choose rename.");
          previousBytes = await vault.readBinary(existingTrace);
          if (hashBytes(previousBytes) !== plan.traceState) changed();
          assertNonInventoryOutputTarget(vault, plan.tracePath, new TextDecoder().decode(previousBytes));
          // An agent replaces only a trace this route imported and nobody has changed since.
          if (!routeWroteUnchanged(await readAgentWrites(app), "import", "POST /sanger/import", plan.tracePath, `sha256:${plan.traceState}`)) {
            throw new TraceImportError(409, "OVERWRITE_REFUSED", `"${plan.tracePath}" was not replaced: overwrite replaces only a trace this route imported and nobody has changed since. Use collision "rename" to import beside it.`);
          }
          assertCurrent();
          if (!await vault.modifyBinaryIfRevision(existingTrace, input.bytes, `sha256:${plan.traceState}`)) changed();
          overwritten = true;
        } else created = await vault.createBinary(plan.tracePath, input.bytes);
      });
      companion = await commitIfCurrent(app, plan, plan.sourcePath ? plan.traceState : plan.bytesHash, async (assertCurrent) => {
        const existing = vault.getAbstractFileByPath(plan.notePath);
        if (plan.noteState) {
          if (!(existing instanceof TFile)) return changed();
          await atomicProcessVaultText(app, existing, (source) => {
            assertCurrent();
            if (computeVaultRevision(source) !== plan.noteState) changed();
            assertNonInventoryOutputTarget(vault, plan.notePath, source);
            return plan.note!;
          });
          return existing;
        } else return vault.create(plan.notePath, plan.note!);
      });
    } catch (error) {
      let compensated = true;
      if (created) compensated = await deleteUnchangedCreatedOutput(app, created, plan.tracePath, input.bytes);
      if (overwritten && previousBytes && existingTrace instanceof TFile) {
        try { compensated = await vault.modifyBinaryIfRevision?.(existingTrace, previousBytes, `sha256:${plan.bytesHash}`) === true; }
        catch { compensated = false; }
      }
      if (!compensated) throw new TraceImportError(409, "IMPORT_PARTIAL",
        `Trace ${plan.tracePath} was ${overwritten ? "replaced and could not be restored" : "created and could not be removed"}; note ${plan.notePath} was not written. Inspect the trace before importing again.`,
        { notePath: plan.notePath, tracePath: plan.tracePath, traceAction: overwritten ? "replaced" : "created", revision: `sha256:${plan.bytesHash}` });
      if (error instanceof OperationRefusalError) throw new TraceImportError(error.status, error.code, error.message);
      throw error;
    }
    committed(plan.notePath);
    if (!plan.sourcePath) committed(plan.tracePath, `sha256:${plan.bytesHash}`);
    const warnings = [...plan.summary.warnings];
    let activityRecorded = false;
    try {
      activityRecorded = await logActivity(app, companion, "import-ab1", `${plan.fileName} → ${plan.tracePath}`, actor,
        { operationId: "import-ab1", outputNotePath: plan.notePath, resultStatus: "succeeded" });
    } catch { /* A committed import must still return its output and warning. */ }
    if (!activityRecorded) warnings.push("Trace imported, but the write was not recorded in Activity.");
    return { previewOnly: false, notePath: plan.notePath, tracePath: plan.tracePath,
      revision: computeVaultRevision(await vault.read(companion)), warnings, activityRecorded,
      ...(!activityRecorded ? { outcome: "COMMITTED_WITH_WARNING", retrySafe: false, nonRetryable: true } : {}) };
  } finally { lease.release(); }
}
