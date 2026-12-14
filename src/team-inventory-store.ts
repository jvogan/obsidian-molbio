/** Machine-local coordinator persistence. Never put this directory in a synced vault. */
import { promises as fs } from "fs";
import { isAbsolute, join } from "path";
import { hostname } from "os";
import { randomUUID } from "crypto";
import { computeVaultRevision, computeVaultBinaryRevision, type VaultRevision } from "./vault-revision";

/** Windows cannot reliably open or flush directory handles; file flushes remain mandatory. */
export async function syncTeamInventoryDirectory(path: string): Promise<void> {
  try {
    const directory = await fs.open(path, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) { if (process.platform !== "win32") throw error; }
}

export interface TeamInventoryStore {
  /** All coordinator instances using this store must share this process-local identity. */
  readonly identity: object;
  readEvents(): Promise<unknown[]>;
  append(event: unknown): Promise<void>;
  putEvidence(source: string): Promise<VaultRevision>;
  getEvidence(revision: VaultRevision): Promise<string>;
}

export function teamInventoryCanonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error("Coordinator data must be JSON values.");
    return text;
  }
  if (Array.isArray(value)) return `[${value.map(teamInventoryCanonical).join(",")}]`;
  return `{${Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${teamInventoryCanonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

interface Envelope { sequence: number; previous: VaultRevision | null; event: unknown; hash: VaultRevision }
/** past: complete entries after the saved head; null when the head names no entry. refusal: why repairPersistence refuses. */
export interface TeamInventoryPersistenceReview { ledgerRevision: VaultRevision; head: string | null; incompleteTail: boolean; events: number; past?: number | null; refusal?: string }
export type TeamInventoryPersistencePoint = "log-write" | "log-sync" | "head-write" | "head-sync" | "head-rename" | "evidence-open" | "evidence-write" | "evidence-sync";
export interface TeamInventoryEvidenceReview { revision: VaultRevision; actualRevision: VaultRevision; source: string; valid: boolean }
const identities = new Map<string, object>();

function decodeEnvelopes(raw: string): Envelope[] {
  const records: Envelope[] = [];
  for (const line of raw.split("\n").filter(Boolean)) {
    const record = JSON.parse(line) as Envelope, previous = records.at(-1)?.hash ?? null;
    if (record.sequence !== records.length + 1 || record.previous !== previous
      || record.hash !== computeVaultRevision(teamInventoryCanonical({ sequence: record.sequence, previous, event: record.event }))) {
      throw new Error("The team record failed its integrity check, so nothing was changed. On the Review tab, open Recovery and select Review local records.");
    }
    records.push(record);
  }
  return records;
}

function pastHead(records: Envelope[], head: string | null) {
  const pinned = head === null ? -1 : records.findIndex(record => record.hash === head), past = head !== null && pinned < 0 ? null : records.length - pinned - 1;
  return { past, refusal: past === null ? "The team record is missing entries this computer saved, so it cannot be repaired here. Compare it with a backup; do not restore an older copy."
    : past > 1 ? "The team record has more than one entry past this computer's last save, so it cannot be repaired here. Compare it with a backup." : undefined };
}

function processDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (failure) {
    return (failure as NodeJS.ErrnoException).code === "ESRCH";
  }
}
/** The recovery lock records its pid. One left by a dead process, or an empty one (written before the pid was
 * recorded) older than a minute, is stale and removed once (see staleLockFile). */
async function openRecoveryLock(directory: string): Promise<import("fs/promises").FileHandle> {
  const path = join(directory, "lease-recovery.lock");
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await fs.open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid }));
      return handle;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0 || !await staleLockFile(path)) throw error;
      await fs.unlink(path);
    }
  }
}
/** A lock file that records `{ pid }` is stale when that pid is not alive on this device; an empty one is stale once
 * it is older than a minute. A missing or unreadable lock is not stale. */
export async function staleLockFile(path: string): Promise<boolean> {
  try {
    const source = await fs.readFile(path, "utf8");
    if (!source) return Date.now() - (await fs.stat(path)).mtimeMs > 60_000;
    const pid = (JSON.parse(source) as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && processDead(pid);
  } catch {
    return false;
  }
}

/** Hash chaining detects changed/truncated tails when the external head survives. It is not a signature. */
export class FileTeamInventoryStore implements TeamInventoryStore {
  readonly identity: object;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private constructor(readonly directory: string, private readonly lease: import("fs/promises").FileHandle, private readonly owner: string,
    private readonly checkpoint?: (point: TeamInventoryPersistencePoint) => Promise<void> | void) {
    this.identity = identities.get(directory) ?? {};
    identities.set(directory, this.identity);
  }

  /** recoverStaleOwner takes over a lease whose pid is dead when the lease names this deviceId, or, for a lease
   * without one, this host name. ownerConfirmed (the Recover command) also accepts a lease without a device ID
   * from another host name, which macOS can change between networks. */
  static async open(directory: string, options: { recoverStaleOwner?: boolean; ownerConfirmed?: boolean; deviceId?: string;
    checkpoint?: (point: TeamInventoryPersistencePoint) => Promise<void> | void } = {}): Promise<FileTeamInventoryStore> {
    if (!isAbsolute(directory)) throw new Error("Coordinator store needs an absolute machine-local directory.");
    await fs.mkdir(join(directory, "evidence"), { recursive: true, mode: 0o700 });
    // This is only a local-process exclusion lease. A copied lock is no device proof.
    const lockPath = join(directory, "authority.lock");
    let lease: import("fs/promises").FileHandle;
    try { lease = await fs.open(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !options.recoverStaleOwner) throw error;
      const recovery = await openRecoveryLock(directory);
      try {
        const source = await fs.readFile(lockPath, "utf8");
        const owner = JSON.parse(source) as { pid: number; hostname: string; nonce: string; deviceId?: unknown };
        // Two computers that share a home folder share device.json, so a device ID alone does not prove the same computer.
        const sameHost = owner.hostname === hostname() || options.ownerConfirmed === true;
        const sameDevice = owner.deviceId !== undefined
          ? typeof owner.deviceId === "string" && owner.deviceId === options.deviceId && sameHost
          : sameHost;
        if (!sameDevice || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !/^[A-Za-z0-9-]{1,80}$/.test(owner.nonce)) {
          throw new Error("The team hub's lock was left by another computer or cannot be read. If no other Obsidian window has this vault open, choose Reconnect the team hub.");
        }
        if (owner.pid === process.pid && owner.hostname === hostname()) {
          throw new Error("The team hub stopped when the plugin reloaded. Quit and reopen Obsidian to start it again.");
        }
        if (!processDead(owner.pid)) throw new Error("Another Obsidian window on this computer may have the team hub open. Close it, then choose Reconnect the team hub.");
        if (await fs.readFile(lockPath, "utf8") !== source) throw new Error("The team hub's lock changed while it was being checked. Choose Reconnect the team hub again.");
        await fs.rename(lockPath, join(directory, `stale-authority-${owner.nonce}.json`));
        lease = await fs.open(lockPath, "wx", 0o600);
      } finally { await recovery.close(); await fs.unlink(join(directory, "lease-recovery.lock")); }
    }
    const owner = JSON.stringify({
      pid: process.pid, hostname: hostname(), deviceId: options.deviceId, nonce: randomUUID(), startedAt: new Date().toISOString(),
    });
    await lease.writeFile(owner);
    await lease.sync();
    return new FileTeamInventoryStore(directory, lease, owner, options.checkpoint);
  }

  async close(): Promise<void> {
    return this.work(async () => {
      if (this.closed) return;
      this.closed = true;
      await this.lease.close();
      if (await fs.readFile(join(this.directory, "authority.lock"), "utf8") !== this.owner) throw new Error("Another Obsidian window took over the team hub's lock, so this one left it in place.");
      await fs.unlink(join(this.directory, "authority.lock"));
    });
  }

  private work<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.catch(() => {}).then(run);
    this.tail = result;
    return result;
  }
  private held<T>(run: () => Promise<T>): Promise<T> {
    return this.work(async () => {
      if (this.closed) throw new Error("The team hub stopped on this computer. Open Team inventory and choose Reconnect the team hub.");
      if (await fs.readFile(join(this.directory, "authority.lock"), "utf8") !== this.owner) throw new Error("Another Obsidian window took over the team hub on this computer, so nothing was changed here. Close it, then choose Reconnect the team hub.");
      return run();
    });
  }

  private async envelopes(): Promise<Envelope[]> {
    let raw: string;
    try { raw = await fs.readFile(join(this.directory, "receipts.jsonl"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") raw = ""; else throw error; }
    if (raw && !raw.endsWith("\n")) throw new Error("The team record ends in an unfinished entry, for example after Obsidian stopped while saving. On the Review tab, open Recovery and select Review local records.");
    const records = decodeEnvelopes(raw);
    let head: string | null = null;
    try { head = (await fs.readFile(join(this.directory, "ledger-head"), "utf8")).trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (head !== (records.at(-1)?.hash ?? null)) throw new Error("The team record does not end where this computer last saved it. On the Review tab, open Recovery and select Review local records.");
    return records;
  }

  async readEvents(): Promise<unknown[]> { return this.held(async () => (await this.envelopes()).map(record => record.event)); }

  private async persistenceBytes() {
    const optional = async (path: string) => {
      try { return await fs.readFile(path, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
    };
    const bytes = await fs.readFile(join(this.directory, "receipts.jsonl")).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return Buffer.alloc(0);
    });
    return { raw: bytes.toString("utf8"), bytes, head: (await optional(join(this.directory, "ledger-head"))).trim() || null };
  }

  async inspectPersistence(): Promise<TeamInventoryPersistenceReview> {
    return this.held(async () => {
      const { raw, bytes, head } = await this.persistenceBytes();
      const complete = raw && !raw.endsWith("\n") ? raw.slice(0, raw.lastIndexOf("\n") + 1) : raw;
      const records = decodeEnvelopes(complete);
      return { ledgerRevision: computeVaultBinaryRevision(bytes), head, incompleteTail: complete !== raw, events: records.length, ...pastHead(records, head) };
    });
  }

  /** Explicit CAS-reviewed repair of an interrupted append, never a stock replay. */
  async repairPersistence(review: TeamInventoryPersistenceReview): Promise<void> {
    return this.held(async () => {
      const { raw, bytes, head } = await this.persistenceBytes();
      if (computeVaultBinaryRevision(bytes) !== review.ledgerRevision || head !== review.head) throw new Error("The team record changed since you reviewed it. Review local records again.");
      const complete = raw && !raw.endsWith("\n") ? raw.slice(0, raw.lastIndexOf("\n") + 1) : raw;
      const records = decodeEnvelopes(complete);
      const { refusal } = pastHead(records, head);
      if (refusal) throw new Error(refusal);
      // Preserve the complete reviewed raw bytes before removing an incomplete tail.
      const backup = join(this.directory, `ledger-recovery-${review.ledgerRevision.slice(7)}.jsonl`);
      // The copy's name is the revision of these bytes, so a copy with other bytes is one a crash cut short: write it again.
      const file = await fs.open(backup, "wx", 0o600).catch(async error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return bytes.equals(await fs.readFile(backup)) ? null : fs.open(backup, "w", 0o600);
      });
      if (file) { try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); } }
      if (complete !== raw) {
        const log = await fs.open(join(this.directory, "receipts.jsonl"), "r+");
        try { await log.truncate(Buffer.byteLength(complete)); await log.sync(); } finally { await log.close(); }
      }
      const nextHead = records.at(-1)?.hash ?? null;
      if (nextHead === null) {
        await fs.unlink(join(this.directory, "ledger-head")).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
      } else {
        const next = await fs.open(join(this.directory, "ledger-head.next"), "w", 0o600);
        try { await next.writeFile(nextHead + "\n"); await next.sync(); } finally { await next.close(); }
        await fs.rename(join(this.directory, "ledger-head.next"), join(this.directory, "ledger-head"));
      }
      await syncTeamInventoryDirectory(this.directory);
    });
  }

  async append(event: unknown): Promise<void> {
    return this.held(async () => {
    const records = await this.envelopes();
    const body = { sequence: records.length + 1, previous: records.at(-1)?.hash ?? null, event };
    const hash = computeVaultRevision(teamInventoryCanonical(body));
    const log = await fs.open(join(this.directory, "receipts.jsonl"), "a", 0o600);
    try {
      await log.writeFile(JSON.stringify({ ...body, hash }) + "\n"); await this.checkpoint?.("log-write");
      await log.sync(); await this.checkpoint?.("log-sync");
    }
    finally { await log.close(); }
    // Separate local head makes an incomplete append fail closed, rather than replaying effects.
    const path = join(this.directory, "ledger-head.next");
    const next = await fs.open(path, "w", 0o600);
    try { await next.writeFile(hash + "\n"); await this.checkpoint?.("head-write"); await next.sync(); await this.checkpoint?.("head-sync"); } finally { await next.close(); }
    await fs.rename(path, join(this.directory, "ledger-head"));
    await this.checkpoint?.("head-rename");
    await syncTeamInventoryDirectory(this.directory);
    });
  }

  async putEvidence(source: string): Promise<VaultRevision> {
    return this.held(async () => {
    const revision = computeVaultRevision(source), path = join(this.directory, "evidence", revision.slice(7) + ".md");
    try {
      const file = await fs.open(path, "wx", 0o600);
      try {
        await this.checkpoint?.("evidence-open");
        await file.writeFile(source); await this.checkpoint?.("evidence-write");
        await file.sync(); await this.checkpoint?.("evidence-sync");
      } finally { await file.close(); }
      await syncTeamInventoryDirectory(join(this.directory, "evidence"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await fs.readFile(path, "utf8") !== source) throw new Error("A saved copy of a recorded version changed on disk. Repair it from the Review tab.");
    }
    return revision;
    });
  }

  async getEvidence(revision: VaultRevision): Promise<string> {
    return this.held(async () => {
    if (!/^sha256:[0-9a-f]{64}$/.test(revision)) throw new Error("Invalid evidence revision.");
    const source = await fs.readFile(join(this.directory, "evidence", revision.slice(7) + ".md"), "utf8");
    if (computeVaultRevision(source) !== revision) throw new Error("A saved copy of a recorded version changed on disk. Repair it from the Review tab.");
    return source;
    });
  }

  async inspectEvidence(revision: VaultRevision): Promise<TeamInventoryEvidenceReview> {
    return this.held(async () => {
      if (!/^sha256:[0-9a-f]{64}$/.test(revision)) throw new Error("Invalid evidence revision.");
      const bytes = await fs.readFile(join(this.directory, "evidence", revision.slice(7) + ".md"));
      const actualRevision = computeVaultBinaryRevision(bytes);
      return { revision, actualRevision, source: bytes.toString("utf8"), valid: actualRevision === revision };
    });
  }

  /** Preserve corrupt/partial bytes and restore only content matching the original expected digest. */
  async repairEvidence(review: TeamInventoryEvidenceReview, source: string): Promise<void> {
    return this.held(async () => {
      if (!/^sha256:[0-9a-f]{64}$/.test(review.revision) || computeVaultRevision(source) !== review.revision) throw new Error("This text does not match the saved copy. Paste the exact text of that recorded version.");
      const path = join(this.directory, "evidence", review.revision.slice(7) + ".md"), bytes = await fs.readFile(path);
      if (computeVaultBinaryRevision(bytes) !== review.actualRevision) throw new Error("The saved copy changed since you reviewed it. Review it again.");
      if (review.actualRevision === review.revision) return;
      const backup = join(this.directory, `evidence-recovery-${review.actualRevision.slice(7)}.bin`);
      const saved = await fs.open(backup, "wx", 0o600).catch(async error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !bytes.equals(await fs.readFile(backup))) throw error;
        return null;
      });
      if (saved) { try { await saved.writeFile(bytes); await saved.sync(); } finally { await saved.close(); } }
      const next = await fs.open(path + ".repair", "w", 0o600);
      try { await next.writeFile(source); await next.sync(); } finally { await next.close(); }
      await fs.rename(path + ".repair", path);
      for (const directoryPath of [this.directory, join(this.directory, "evidence")]) {
        const directory = await fs.open(directoryPath, "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
    });
  }
}
