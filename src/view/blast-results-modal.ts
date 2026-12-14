import { readDevicePreference, writeDevicePreference } from "../device-preferences";
/**
 * blast-results-modal.ts — In-plugin modal for running and displaying NCBI
 * BLAST results against a selected sequence.
 *
 * Phase flow:
 *   "consent" → "submitting" → "waiting" → "results"
 *                                       ↳ "error"  (any phase can error)
 *
 * Transport: uses Obsidian's `requestUrl` (CORS-bypass) wrapped into the
 * `BlastHttpTransport` interface.  Both GET (poll / fetch results) and POST
 * (submit job) are supported.
 *
 * NCBI usage note: requests are spaced 10s apart, status checks 60s per RID.
 * After a WAITING reply at or after 120s of
 * waiting we surface a "still queued" soft-warn banner in the waiting phase
 * with the RID and two buttons — "Keep waiting" (extends another 120s, up to
 * 5 extensions / 600s total) and "Cancel" (cancels polling, exposes the RID
 * for later resumption via the `molbio:blast-resume-rid` palette command).
 * Users are expected to submit one job at a time from the UI.
 *
 * A hard timeout would drop the RID on the floor — users would have to
 * re-submit and pay NCBI queue time again. The soft-warn + Keep-waiting path
 * lets them ride out long jobs without losing work; the palette command lets
 * them close the modal and resume later.
 */

import { App, Setting } from "obsidian";
import { notify } from "../util/notify";
import {
  submitBlast,
  pollBlastStatus,
  fetchBlastXml2,
  chunkAlignment,
  DEFAULT_BLAST_DB_FOR_PROGRAM,
  QUERY_TYPE_FOR_PROGRAM,
  defaultBlastProgramForSequenceType,
  type BlastHit,
  type BlastAlignment,
  type BlastHttpTransport,
  type BlastHttpResponse,
  type BlastProgram,
} from "../plasmid/blast";
import { obsidianProteinHttp } from "../protein/obsidian-transport";
import { MolBioModal } from "./molbio-modal";
import { ImportAccessionModal } from "./import-accession-modal";
import { setButtonDisabledReason } from "./ui-utils";
import { getMolBioPlugin } from "../plugin-id";
import type { ParsedSequence } from "../plasmid/msa-builder-parse";

const DNA_MSA_ONLY = "MSA Builder accepts DNA hits only.";
const PROTEIN_IMPORT_REFUSAL = "Protein hits cannot be imported as plasmids.";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// Public options
// ────────────────────────────────────────────────────────────────────────────

export interface BlastResultsModalOptions {
  app: App;
  sequence: string;
  /** e.g. "pUC19_100-200" — shown in the modal title. */
  queryName?: string;
  /**
   * The full {@link BlastProgram} union, so callers can request protein
   * (blastp), translated (blastx/tblastn/tblastx), or megablast searches
   * directly. The consent screen surfaces a program/DB select pair the user
   * can override; this option seeds the initial selection.
   */
  program?: BlastProgram;
  database?: string;
  /**
   * When true and `sequence` is empty, the consent screen renders a textarea
   * so the user can paste a sequence. We also try `navigator.clipboard.readText()`
   * once and pre-fill the textarea if the clipboard looks like a nucleotide or
   * protein sequence. Used by the "Analyze: BLAST (paste a sequence)" palette
   * command.
   */
  seedFromClipboard?: boolean;
  /**
   * when supplied, the modal opens directly
   * in the "waiting" phase against this RID — skipping consent/submit and
   * resuming a previously-queued NCBI job. Used by the
   * `molbio:blast-resume-rid` palette command after the user has cancelled out
   * of a long-running BLAST modal but wants to come back later when NCBI
   * finishes. The modal polls `pollBlastStatus(rid)` directly, transitions to
   * "results" on READY, or surfaces the standard error path on UNKNOWN /
   * expired RID. Mutually exclusive with `seedFromClipboard` (resume always
   * wins — the user explicitly asked for a known RID).
   */
  initialRid?: string;
  /**
   * Optional transport override for deterministic local callers and live UI
   * evidence. Production command paths omit this and use Obsidian requestUrl.
   */
  transport?: BlastHttpTransport;
}

interface BlastPreferencePlugin {
  settings?: {
    blastSkipPrivacyPrompt?: boolean;
  };
  saveSettings?: () => Promise<void>;
}

// ────────────────────────────────────────────────────────────────────────────
// Transport — wraps Obsidian requestUrl
// ────────────────────────────────────────────────────────────────────────────

const REQUEST_TIMEOUT_MS = 30_000;

function signalWithTimeout(parentSignal: AbortSignal, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  let didTimeout = false;
  const onAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
  } else {
    parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = window.setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timer);
      parentSignal.removeEventListener("abort", onAbort);
    },
    timedOut: () => didTimeout,
  };
}

async function withBlastRequestTimeout<T>(
  parentSignal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const guard = signalWithTimeout(parentSignal, REQUEST_TIMEOUT_MS);
  try {
    return await run(guard.signal);
  } catch (err) {
    if (guard.timedOut()) {
      throw new Error(`BLAST request timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1000)} seconds.`);
    }
    throw err;
  } finally {
    guard.cleanup();
  }
}

function makeObsidianTransport(signal: AbortSignal): BlastHttpTransport {
  return {
    get: async (url: string): Promise<BlastHttpResponse> => {
      return await withBlastRequestTimeout(signal, async (requestSignal) => {
        const res = await obsidianProteinHttp(url, { method: "GET", signal: requestSignal });
        return { ok: res.ok, status: res.status, body: await res.text() };
      });
    },
    post: async (url: string, body: string): Promise<string> => {
      return await withBlastRequestTimeout(signal, async (requestSignal) => {
        const res = await obsidianProteinHttp(url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
          signal: requestSignal,
        });
        return await res.text();
      });
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Phase type
// ────────────────────────────────────────────────────────────────────────────

type Phase = "consent" | "submitting" | "waiting" | "results" | "error";

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/** Poll at most once a minute per RID, across dialogs in this session. */
const POLL_INTERVAL_MS = 60_000;
let lastBlastRequest = -Infinity;
const lastBlastStatus = new Map<string, number>();
function blastRequestDelay(rid = ""): number {
  return Math.max(0, lastBlastRequest + 10_000 - Date.now(),
    (lastBlastStatus.get(rid) ?? -Infinity) + POLL_INTERVAL_MS - Date.now());
}
/**
 * Soft timeout window. After this many seconds the poll loop pauses,
 * surfaces a "still queued at NCBI" banner with the RID, and waits for the
 * user to click "Keep waiting" (extends another window) or "Cancel" (exposes
 * the RID for resume).
 */
export const SOFT_TIMEOUT_MS = 120_000;
/**
 * Hard ceiling — even with repeated Keep-waiting clicks, polling
 * stops at 10 minutes wall-clock to avoid runaway background loops. Reaching
 * the ceiling shows a "BLAST taking unusually long" warning + offers cancel
 * (with the RID copy-button so the user can resume manually later).
 */
export const HARD_CEILING_MS = 600_000;
/**
 * How many times the user can click "Keep waiting" before we treat
 * the job as unusually long. 5 × 120s = 600s = HARD_CEILING_MS.
 */
export const MAX_KEEP_WAITING_EXTENSIONS = 5;
/**
 * Legacy alias: earlier code referenced TIMEOUT_MS as the hard
 * deadline. Re-exported with `SOFT_TIMEOUT_MS` semantics + ceiling above. Kept
 * for any out-of-tree imports; new code should use the named constants above.
 */
export const TIMEOUT_MS = SOFT_TIMEOUT_MS;

/**
 * pure helper that classifies the elapsed-time state of a BLAST
 * poll loop. Used by the modal's `doPoll()` to decide which branch to take,
 * and exposed for direct unit testing so the timeout/extension semantics are
 * verifiable without needing a real DOM or NCBI transport. Returns one of:
 *   - "poll":            keep polling normally
 *   - "soft-warn":       pause and surface the Keep-waiting / Cancel banner
 *   - "hard-ceiling":    end polling, surface the RID-recovery screen
 *
 * @param elapsedMs            time since poll loop started, in ms
 * @param extensionsUsed       how many times the user has clicked Keep-waiting
 * @param softTimeoutMs        soft-warn window length (default SOFT_TIMEOUT_MS)
 * @param hardCeilingMs        absolute ceiling (default HARD_CEILING_MS)
 * @param maxExtensions        max Keep-waiting clicks (default MAX_KEEP_WAITING_EXTENSIONS)
 */
export function classifyBlastPollState(
  elapsedMs: number,
  extensionsUsed: number,
  softTimeoutMs: number = SOFT_TIMEOUT_MS,
  hardCeilingMs: number = HARD_CEILING_MS,
  maxExtensions: number = MAX_KEEP_WAITING_EXTENSIONS,
): "poll" | "soft-warn" | "hard-ceiling" {
  // Defensive normalisation so callers passing negatives or NaN don't escape
  // the deadline checks (NaN >= NaN is false → would silently fall through
  // to "poll" forever).
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const used = Number.isFinite(extensionsUsed) && extensionsUsed >= 0
    ? Math.floor(extensionsUsed)
    : 0;

  if (elapsed >= hardCeilingMs) {
    return "hard-ceiling";
  }
  // The next soft-warn boundary fires at (used + 1) * softTimeoutMs unless
  // the user has already burned all their extensions (in which case the
  // hard ceiling check above is the only barrier left).
  const cappedExtensions = Math.min(used, maxExtensions);
  const softDeadlineMs = (cappedExtensions + 1) * softTimeoutMs;
  if (elapsed >= softDeadlineMs) {
    return used >= maxExtensions ? "hard-ceiling" : "soft-warn";
  }
  return "poll";
}

/**
 * pure helper describing what the soft-warn banner should display
 * at a given (elapsed, extensions used) state. Returns the heading, body
 * text, RID line, the number of remaining Keep-waiting clicks, and a flag
 * for whether the Keep-waiting button should be rendered (false once the
 * extension budget is exhausted). Used by the modal's renderSoftWarnBanner
 * AND directly by tests so the banner copy is locked without needing DOM.
 *
 * Returning the data shape (rather than mutating DOM) means tests assert
 * the contract once, in plain text. The modal's render method is a thin
 * wrapper that maps this shape → createDiv/createEl calls.
 */
export interface BlastSoftWarnBannerData {
  /** Heading text shown at the top of the banner. */
  heading: string;
  /** Body paragraph describing what's happening + options. */
  description: string;
  /** RID display row text — "RID:" label paired with the rid code. null if no RID yet. */
  ridLabel: string | null;
  /** The RID itself (or null when ridLabel is null). */
  rid: string | null;
  /** Tail line showing how many Keep-waiting clicks remain (or ceiling-reached message). */
  extensionsMeta: string;
  /** True when the Keep-waiting button should be rendered (budget remaining). */
  keepWaitingAvailable: boolean;
  /** Always true — the Cancel/save-RID button is always shown when the banner is up. */
  cancelAvailable: true;
}

export function buildBlastSoftWarnBannerData(
  rid: string | null,
  elapsedSec: number,
  keepWaitingExtensions: number,
  softTimeoutMs: number = SOFT_TIMEOUT_MS,
  hardCeilingMs: number = HARD_CEILING_MS,
  maxExtensions: number = MAX_KEEP_WAITING_EXTENSIONS,
): BlastSoftWarnBannerData {
  const used = Math.max(0, Math.floor(keepWaitingExtensions));
  const extensionsRemaining = Math.max(0, maxExtensions - used);
  const softTimeoutSec = Math.max(1, Math.round(softTimeoutMs / 1000));
  const ceilingMinutes = Math.max(1, Math.round(hardCeilingMs / 60_000));

  return {
    heading: "BLAST still queued at NCBI",
    description:
      `Polled for ${elapsedSec} seconds without a result — NCBI is still ` +
      `processing your job. You can keep waiting (the next check window is ` +
      `another ${softTimeoutSec} seconds) or cancel and resume ` +
      `later via the palette: "MolBio: Analyze: Resume a BLAST search…".`,
    ridLabel: rid ? "RID:" : null,
    rid: rid ?? null,
    extensionsMeta:
      extensionsRemaining > 0
        ? `You can keep waiting up to ${extensionsRemaining} more time` +
          (extensionsRemaining === 1 ? "" : "s") +
          ` before the hard ${ceilingMinutes}-minute ceiling.`
        : "Hard ceiling reached — please cancel and resume later via the palette.",
    keepWaitingAvailable: extensionsRemaining > 0,
    cancelAvailable: true,
  };
}
// The BLAST "Skip privacy prompt" preference is stored exclusively on
// the plugin settings object (durable, vault-scoped via Obsidian's
// per-plugin data.json). It is deliberately not kept in localStorage,
// which would leak across vaults.

// ────────────────────────────────────────────────────────────────────────────
// BLAST result cache.
//
// Module-level session cache keyed by `(sequenceHash, program, database)` so
// re-submitting an identical job inside the same Obsidian session short-
// circuits the NCBI round-trip entirely (re-running BLAST on the same sequence
// would otherwise re-submit to NCBI, against NCBI's 'do not submit duplicate
// jobs without consent' guidance, and waste compute). TTL is 24h to align with
// NCBI's own RID lifetime (results live 24-36h on their servers anyway). The
// cache is intentionally in-memory only — restarting Obsidian clears it, which
// is acceptable because the cache is an optimisation, not a durable record.
// Persisting it across sessions would risk leaking sequences (which are PII for
// some users) into plugin settings on disk.
// ────────────────────────────────────────────────────────────────────────────

/** 24 hours in milliseconds — TTL for the BLAST result cache. */
export const BLAST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** One entry in the BLAST result cache. */
export interface BlastCacheEntry {
  /** The cached BLAST hits. */
  hits: BlastHit[];
  /** Wall-clock ms when the result was cached (Date.now() at insertion). */
  cachedAt: number;
  /** RID NCBI returned — surfaced in the banner so users know provenance. */
  rid: string;
  /** Trimmed length of the original query — used in the cache banner copy. */
  queryLength: number;
  /** Program + database the cached job was submitted against. */
  program: BlastProgram;
  database: string;
}

/**
 * Module-level cache. Bounded only by memory; in practice users won't
 * accumulate more than a handful of BLAST jobs per session. We expose a
 * resetter so tests can start from a clean slate between cases.
 */
const BLAST_RESULT_CACHE = new Map<string, BlastCacheEntry>();

/**
 * Build the cache key for a BLAST submission. The trim +
 * uppercase + program + database tuple is intentional — whitespace and case
 * shouldn't fragment cache entries (they don't change the underlying NCBI
 * job), but program / database swaps do (different programs yield different
 * hits). Exported so tests can lock the canonical hashing rules.
 */
export function computeBlastCacheKey(
  sequence: string,
  program: BlastProgram,
  database: string,
): string {
  // Sanitize the sequence the same way we'd sanitize before NCBI submit —
  // strip FASTA headers + whitespace — so cosmetic differences in input
  // don't cause cache misses. Uppercase so case-insensitive nucleotide
  // inputs (acgt vs ACGT) share the same entry.
  const sanitized = sanitizeSequenceForBlast(sequence).toUpperCase();
  return `${program}::${database}::${sanitized}`;
}

/**
 * get a non-expired cache entry for the key, or null if
 * absent / expired. Expired entries are evicted lazily on access.
 */
export function getBlastCacheEntry(
  key: string,
  now: number = Date.now(),
): BlastCacheEntry | null {
  const entry = BLAST_RESULT_CACHE.get(key);
  if (!entry) return null;
  if (now - entry.cachedAt > BLAST_CACHE_TTL_MS) {
    // TTL exceeded — evict and report a miss. Lazy eviction keeps the
    // bookkeeping simple (no background timer needed).
    BLAST_RESULT_CACHE.delete(key);
    return null;
  }
  return entry;
}

/**
 * store a cache entry. Replaces any prior entry for the same
 * key (re-submitting overwrites the result; the timestamp is refreshed). The
 * caller supplies the program/database/queryLength metadata so the banner
 * shown on cache-hit can describe the original submission accurately.
 */
export function setBlastCacheEntry(
  key: string,
  hits: BlastHit[],
  rid: string,
  queryLength: number,
  program: BlastProgram,
  database: string,
  now: number = Date.now(),
): void {
  BLAST_RESULT_CACHE.set(key, {
    hits,
    cachedAt: now,
    rid,
    queryLength,
    program,
    database,
  });
}

/**
 * reset the cache. Exported for unit tests; not used in
 * production code.
 */
export function _resetBlastCacheForTesting(): void {
  BLAST_RESULT_CACHE.clear();
  lastBlastRequest = -Infinity;
  lastBlastStatus.clear();
}

/**
 * describe how long ago an entry was cached. Returns a
 * human-friendly phrase like "just now", "5 minutes", "3 hours" suitable for
 * the cache-hit banner. Pure function so tests can lock the contract.
 */
export function describeBlastCacheAge(
  cachedAt: number,
  now: number = Date.now(),
): string {
  const deltaMs = Math.max(0, now - cachedAt);
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 30) return "just now";
  if (seconds < 60) return "less than a minute ago";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// ────────────────────────────────────────────────────────────────────────────
// Smooth elapsed-time counter for the waiting
// phase. Decoupled from the poll loop — driven by a 1-second setInterval
// that updates only the elapsed text node. Pure formatter below so the
// `mm:ss` / `H h M m` switch at 1 hour is testable.
// ────────────────────────────────────────────────────────────────────────────

/** The one line that says what Submit sends and to whom, kept beside the length it counts. */
function blastSendHint(bp: number): string {
  return `${bp.toLocaleString()} bp will be sent to NCBI, a third-party service.`;
}

/**
 * Format an elapsed-seconds count as the display string used
 * by the waiting phase. Under 1 hour: `M:SS` (zero-padded seconds). At or
 * above 1 hour: `Hh Mm` (drops seconds because at that scale users care
 * about the minute, not the second).
 *
 * This gives the elapsed counter a stable, monotonic format that updates
 * every second regardless of poll latency.
 *
 * Pure function so tests can lock the boundary conditions
 * (59s → "0:59", 60s → "1:00", 3599s → "59:59", 3600s → "1h 0m", etc.).
 */
export function formatBlastElapsedDisplay(elapsedSec: number): string {
  // Defensive normalisation — negative or NaN inputs (shouldn't happen, but
  // guard against off-by-one in the setInterval) clamp to 0.
  const safe = Number.isFinite(elapsedSec) && elapsedSec > 0
    ? Math.floor(elapsedSec)
    : 0;
  if (safe < 3600) {
    // Under 1 hour: M:SS format.
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  }
  // 1 hour+: Hh Mm format. Drop seconds entirely — at this scale users care
  // about the minute, not the second.
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  return `${h}h ${m}m`;
}

// ────────────────────────────────────────────────────────────────────────────
// results-header label that surfaces the
// program + DB + query length + hit count so the user has full context
// post-submission and through any import handoff.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the results-header label. Format:
 * `BLAST results — {program} vs {db} · {queryLen} bp query · {hitCount} hits`
 *
 * The "bp" suffix is consistent regardless of whether the input was
 * nucleotide or protein — users in molecular biology read "bp" as a general
 * "base pair / residue position" indicator. Singular/plural is normalised
 * (`1 hit` vs `2 hits`).
 *
 * The label keeps the DB/program visible in the results table header, so
 * after import-handoffs the user still has a record of which DB they hit.
 * Pure function so tests can lock the format.
 */
export function buildBlastResultsHeaderLabel(
  program: BlastProgram,
  database: string,
  queryLength: number,
  hitCount: number,
): string {
  const safeLen = Number.isFinite(queryLength) && queryLength > 0
    ? Math.floor(queryLength)
    : 0;
  const safeHits = Number.isFinite(hitCount) && hitCount >= 0
    ? Math.floor(hitCount)
    : 0;
  return (
    `BLAST results — ${program} vs ${database} · ` +
    `${safeLen.toLocaleString()} bp query · ` +
    `${safeHits.toLocaleString()} hit${safeHits === 1 ? "" : "s"}`
  );
}

// ────────────────────────────────────────────────────────────────────────────
// empty-state copy that surfaces specific
// "try a different program/database" suggestions based on the input type +
// what was actually submitted.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Pick the empty-state body copy based on the input sequence
 * type and the program/database that NCBI got. Pure function so
 * tests can verify the per-input messaging.
 *
 * The copy names the most-likely cause of an empty result: the user
 * submitted a protein against the nucleotide DB. When 0 hits AND the
 * inferred query type doesn't match the submitted program's expected type,
 * we point the user at the specific other program (blastp for protein,
 * blastn for nucleotide).
 */
export function buildBlastEmptyStateCopy(
  inputType: "nucleotide" | "protein" | null,
  submittedProgram: BlastProgram,
  submittedDatabase: string,
): { body: string; suggestion: string | null } {
  const expectedType = QUERY_TYPE_FOR_PROGRAM[submittedProgram];
  const isMismatch = inputType != null && inputType !== expectedType;

  // Per-input-type targeted suggestions when there's a mismatch.
  if (isMismatch && inputType === "protein") {
    // User pasted a protein but the search was against a nucleotide DB
    // (typically blastn against nt). Suggest the protein-protein path.
    return {
      body: `Your input looks like a protein but the search ran ${submittedProgram} against ${submittedDatabase} (a nucleotide DB). NCBI returned 0 hits because the residues couldn't be matched to nucleotide records.`,
      suggestion: "Try blastp against nr if your input is actually protein.",
    };
  }
  if (isMismatch && inputType === "nucleotide") {
    // User pasted nucleotide but the search was protein-against-protein
    // (e.g. blastp against nr). Suggest the nucleotide path.
    return {
      body: `Your input looks like a nucleotide sequence but the search ran ${submittedProgram} against ${submittedDatabase} (a protein DB). NCBI returned 0 hits because the bases couldn't be matched to protein records.`,
      suggestion: "Try blastn against nt if your input is actually DNA.",
    };
  }

  // No detectable mismatch — generic body + a calmer "try another DB" CTA.
  return {
    body: `Your sequence didn't match any records in ${submittedDatabase} using ${submittedProgram}. NCBI's databases vary in scope (nt is broad nucleotide, nr is broad protein, refseq_* is curated, swissprot is high-quality). The query may also be too short or contain too many ambiguous residues.`,
    suggestion: "Try a different database (e.g. refseq_protein, swissprot, or pdb).",
  };
}

export class BlastResultsModal extends MolBioModal {
  private readonly blastOpts: BlastResultsModalOptions;
  // Transport + controller are swapped when the
  // user clicks Cancel during submit/wait so a fresh Submit isn't born with
  // an already-aborted signal. `readonly` would block that reassignment.
  private transport: BlastHttpTransport;

  private phase: Phase = "consent";
  private hits: BlastHit[] = [];
  private elapsed = 0;
  private rtoe = 30;
  /** When NCBI's reply gave the estimate; 0 when it gave none (a resumed search). */
  private estimateFrom = 0;
  private errorMessage = "";
  private rid = "";

  private cancelled = false;
  private pollTimer: number | null = null;
  private pollInFlight = false;
  private startTime = 0;
  // Not readonly so Cancel can swap in a fresh controller.
  private abortController = new AbortController();
  /** Element to focus on next render — keyboard users land on the primary
   *  action when phases transition (Submit → Cancel → Close). */
  private pendingFocus: HTMLElement | null = null;
  /** SR-only live region inside the modal frame, used by Copy success.
   *  Lives on containerEl (not contentEl) so it survives render() wipes. */
  private srStatusEl: HTMLElement | null = null;
  /**
   * When the consent screen renders a paste textarea
   * (no-selection variant), we mirror its value here so re-renders of the
   * consent phase don't wipe the user's pasted text. Empty string when the
   * modal was opened with a real selection.
   */
  private pastedSequence = "";
  /**
   * Has the consent-phase textarea already attempted to read the clipboard?
   * Stops us from re-probing on every re-render of the consent phase.
   */
  private clipboardProbeDone = false;
  /**
   * Text label rendered above the textarea — populated by the clipboard probe
   * to give calm feedback ("Clipboard looks like a sequence — Paste?" vs.
   * "The clipboard has no sequence."). null = no note yet.
   */
  private clipboardNote: string | null = null;
  /**
   * Privacy gate: when true, the clipboard probe found content that
   * looks sequence-like and the "Paste from clipboard" button is visible
   * until the user clicks it (or types something themselves).
   */
  private clipboardOfferAvailable = false;
  /**
   * Sanitized clipboard sample that the "Paste from clipboard" button would
   * consume if the user clicks it. Set by `probeClipboard`, cleared once
   * consumed or once the user starts typing.
   */
  private clipboardCandidate: string | null = null;
  /**
   * Privacy gate: true when the textarea content was filled via the
   * "Paste from clipboard" button and the user has NOT yet typed, cleared,
   * or confirmed via the "I've reviewed the input" checkbox. While true:
   *   - the textarea wears the caution-amber quarantine treatment
   *   - the Submit button stays disabled
   * Cleared by: any `input` event, "Clear" button click, or the
   * review-confirmed checkbox.
   */
  private clipboardQuarantined = false;
  /**
   * Privacy gate: tracks the "I've reviewed the input" confirm checkbox.
   * Submit only enables when (length > 0 AND quarantine cleared) OR
   * (length > 0 AND this flag is true). Tracked per-modal-session.
   */
  private reviewConfirmed = false;
  /**
   * the user's currently-selected BLAST program. Seeded
   * from `opts.program` (caller override) or `blastn` (legacy default), then
   * updated either by the clipboard probe (when it classifies pasted text as
   * protein → bumps to `blastp`) or by the consent-screen Program <select>.
   *
   * Once the user manually changes the dropdown, the clipboard-probe-driven
   * auto-route is suppressed for the rest of the modal session — see
   * {@link programManuallyChanged}.
   */
  private selectedProgram: BlastProgram;
  private unknownProgram = false;
  /**
   * Currently-selected BLAST database. Seeded from `opts.database` (caller
   * override) or `DEFAULT_BLAST_DB_FOR_PROGRAM[selectedProgram]`. When the
   * user changes Program in the consent screen we re-derive this from the
   * default table — unless they've also manually edited the Database select,
   * in which case we leave their choice alone ({@link databaseManuallyChanged}).
   */
  private selectedDatabase: string;
  /** True once the user has manually picked a program from the dropdown. */
  private programManuallyChanged = false;
  /** True once the user has manually edited the database field. */
  private databaseManuallyChanged = false;
  /**
   * Set of subject accessions the user has checked in
   * the results table. Drives the footer "Add N hits to MSA" CTA — count and
   * enabled state derive from this set. Cleared on phase transitions away
   * from "results" so a fresh search starts with no selections.
   *
   * Use a Set keyed by `subjectAccession` (the same stable id used in the
   * row's anchor link + Copy/Import buttons + aria-controls id for the
   * alignment row). Hits with no accession (defensive) get skipped.
   */
  private selectedHits = new Set<string>();
  /**
   * how many times the user has clicked
   * "Keep waiting" in the current job. Each click extends the soft-warn
   * deadline by another `SOFT_TIMEOUT_MS`. Hard ceiling at
   * `MAX_KEEP_WAITING_EXTENSIONS` to avoid runaway background polling. Reset
   * to 0 whenever a new submit/resume starts.
   */
  private keepWaitingExtensions = 0;
  /**
   * True once the soft-warn banner is showing in the waiting phase.
   * Polling is paused while this flag is set; clicking "Keep waiting" clears
   * it (and re-arms the poll timer), clicking "Cancel" exposes the RID in a
   * dedicated phase via {@link enterTimeoutRecovery}.
   */
  private softWarnActive = false;
  /**
   * When true, the post-cancel/ceiling "here's your RID" screen is
   * shown — a dedicated terminal phase that lets the user copy the RID and
   * resume later. Lives separately from the error phase because it's not an
   * error (the BLAST job is fine, it's just still queued on NCBI's side).
   */
  private ridRecoveryActive = false;
  /**
   * When true, the user has been resumed from a previously-saved
   * RID via the palette command. We skip consent/submit and jump straight to
   * the waiting phase; submitBlast is never called.
   */
  private resumeFromRid = false;
  /**
   * True when the error phase is rendering the
   * server-side FAILED status (distinct from the generic error message). The
   * renderError() branch surfaces the RID + copy button + specific
   * server-side guidance ("BLAST job failed server-side (RID=X) — try
   * simplifying your query or contact NCBI").
   */
  private failedStatusActive = false;
  /**
   * Set when results were served from the in-memory cache
   * instead of a fresh NCBI round-trip. Wall-clock ms timestamp of the
   * original submission; the results banner renders "Loaded from cache
   * (submitted N hours ago)" using {@link describeBlastCacheAge}. Cleared
   * on every fresh runSubmit() so re-runs don't bleed the banner.
   */
  private cachedAt: number | null = null;
  /**
   * Handle for the elapsed-counter setInterval. The interval
   * fires every 1000ms during the waiting phase and updates ONLY the elapsed
   * text node — no full re-render — so the counter ticks smoothly even when
   * the poll cycle is mid-network. Cleared on phase transitions away from
   * "waiting" and on modal close. Decoupling the counter from the poll loop
   * keeps it from stalling between poll ticks.
   */
  private elapsedTimer: number | null = null;
  /**
   * Live reference to the elapsed text node so the interval
   * can update it without rebuilding the whole waiting phase. Null when the
   * waiting phase is not currently rendered.
   */
  private elapsedTextEl: HTMLElement | null = null;

  constructor(opts: BlastResultsModalOptions) {
    // Title pattern: sentence case + em-dash + context, mirroring
    // "Design primers — pUC19" / "Restriction digest — pUC19".
    const titleContext = opts.queryName?.trim();
    super(opts.app, {
      title: titleContext && titleContext.length > 0
        ? `BLAST search — ${titleContext}`
        : "BLAST search",
    });
    this.blastOpts = opts;
    this.transport = this.makeTransport();
    // seed selectedProgram/selectedDatabase. Priority:
    //   1. Explicit caller-supplied opts.program → use as-is (caller knows
    //      what they want — e.g. a "BLAST as protein" action).
    //   2. Selection-mode flow with a real sequence → classify it now and
    //      auto-pick (blastp, nr) for protein, (blastn, nt) for nucleotide.
    //   3. Paste flow with empty sequence → fall back to (blastn, nt). The
    //      clipboard probe will revise this if it finds a protein candidate.
    if (opts.program) {
      this.selectedProgram = opts.program;
      this.selectedDatabase =
        opts.database ?? DEFAULT_BLAST_DB_FOR_PROGRAM[opts.program] ?? "nt";
    } else if (opts.sequence && opts.sequence.length > 0) {
      const sanitized = sanitizeSequenceForBlast(opts.sequence);
      const verdict = looksLikeSequence(sanitized);
      const derived = defaultBlastProgramForSequenceType(verdict);
      this.selectedProgram = derived.program;
      this.selectedDatabase = opts.database ?? derived.database;
    } else {
      this.selectedProgram = "blastn";
      this.selectedDatabase = opts.database ?? "nt";
    }

    // Resume-from-RID short-circuit. If a non-empty RID is supplied,
    // skip consent/submit and jump straight to the waiting phase against that
    // RID. The phase is flipped here so the first render in onOpen() lands in
    // "waiting" instead of consent.
    const initialRid = opts.initialRid?.trim();
    if (initialRid && initialRid.length > 0) {
      this.rid = initialRid;
      this.resumeFromRid = true;
      this.phase = "waiting";
    }
  }

  private makeTransport(): BlastHttpTransport {
    return this.blastOpts.transport ?? makeObsidianTransport(this.abortController.signal);
  }

  private syncShellPhaseClass(): void {
    const shell = this.modalEl as HTMLElement | undefined;
    if (!shell?.classList) return;
    shell.classList.add("molbio-blast-modal-shell");
    shell.classList.toggle("molbio-blast-modal-shell--results", this.phase === "results");
    shell.classList.toggle("molbio-blast-modal-shell--waiting", this.phase === "waiting");
    shell.dataset.molbioBlastPhase = this.phase;
    shell.style.width = this.phase === "results"
      ? "min(1180px, calc(100vw - 48px))"
      : "min(560px, calc(100vw - 48px))";
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.addClass("molbio-blast-modal");
    this.syncShellPhaseClass();
    // SR-only status region on the modal frame (containerEl, not
    // contentEl) so it survives the render()→empty() cycle and can announce
    // Copy success without relying on Notice (which the user may suppress).
    this.srStatusEl = this.containerEl.createDiv({
      cls: "molbio-sr-only",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });
    // Resume-from-RID short-circuit. If the constructor seeded an
    // initialRid, the phase is already "waiting" — render immediately and
    // start polling the existing RID. No submit, no consent, no NCBI POST.
    if (this.resumeFromRid && this.rid) {
      this.startTime = Date.now();
      this.elapsed = 0;
      this.render();
      this.startPollLoop();
      return;
    }
    // In the paste flow we have no sequence yet, so we
    // can never auto-submit — always render the consent screen with its
    // textarea so the user has somewhere to type before Submit becomes valid.
    const isPasteFlow =
      this.blastOpts.seedFromClipboard === true && this.blastOpts.sequence.length === 0;
    if (!isPasteFlow && this.shouldSkipPrivacyPrompt()) {
      void this.runSubmit();
    } else {
      this.render();
    }
  }

  onClose(): void {
    this.cancelled = true;
    this.clearPollTimer();
    // also stop the elapsed-counter interval. Without this
    // the setInterval would keep firing for the lifetime of the host page
    // (until next reload) which leaks both CPU and a captured `this` ref.
    this.stopElapsedTicker();
    this.elapsedTextEl = null;
    this.abortController.abort();
    const shell = this.modalEl as HTMLElement | undefined;
    shell?.classList?.remove(
      "molbio-blast-modal-shell",
      "molbio-blast-modal-shell--results",
      "molbio-blast-modal-shell--waiting",
    );
    if (shell?.dataset) delete shell.dataset.molbioBlastPhase;
    this.contentEl.empty();
    this.srStatusEl?.remove();
    this.srStatusEl = null;
    super.onClose();
  }

  // ── Orchestration ─────────────────────────────────────────────────────────

  private async runSubmit(): Promise<void> {
    if (this.phase === "submitting" || this.phase === "waiting") return;
    // In the paste flow we may have grabbed a sanitized sequence from
    // the textarea; fall back to the constructor-supplied selection otherwise.
    const sequence = this.effectiveSequence();
    if (sequence.length < 1) {
      notify.warn("Paste a sequence before submitting.");
      return;
    }
    this.startTime = Date.now();
    this.estimateFrom = 0;
    this.phase = "submitting";
    // a fresh submit invalidates any prior selection —
    // accessions from the previous result set don't match the new hits.
    this.selectedHits.clear();
    // a fresh submit also resets the Keep-waiting extension counter
    // and clears any lingering soft-warn / RID-recovery flags from a previous
    // run (e.g. user clicks Retry from the recovery screen).
    this.keepWaitingExtensions = 0;
    this.softWarnActive = false;
    this.ridRecoveryActive = false;
    this.resumeFromRid = false;
    this.unknownProgram = false;
    // wipe prior failed-status flag so a Retry from a failed
    // job doesn't carry the FAILED branch into the new render.
    this.failedStatusActive = false;
    // wipe any prior cache-hit metadata so the banner doesn't
    // bleed into a fresh submit. The cache is consulted below; if we miss
    // and need to go to NCBI, the banner must NOT show.
    this.cachedAt = null;

    // consult the result cache before touching the network.
    // Cache hit → skip submit + poll + fetch entirely, go straight to results
    // with a "loaded from cache" banner.
    const cacheKey = computeBlastCacheKey(
      sequence,
      this.selectedProgram,
      this.selectedDatabase,
    );
    const cached = getBlastCacheEntry(cacheKey);
    if (cached) {
      this.rid = cached.rid;
      this.hits = cached.hits;
      this.cachedAt = cached.cachedAt;
      this.phase = "results";
      this.render();
      return;
    }
    this.render();

    const signal = this.abortController.signal;
    try {
      // Closing fences the session at once; onClose aborts 150 ms later.
      let delay: number, session: number | undefined;
      while ((delay = blastRequestDelay()) > 0) {
        session ??= this.captureModalSession();
        await new Promise<void>(resolve => window.setTimeout(resolve, delay));
        if (signal.aborted || !this.isModalSessionCurrent(session)) return;
      }
      // Pass the UI-selected program + database
      // (or the heuristic-derived defaults), NOT the constructor-supplied
      // values. Threading `this.blastOpts.program` /
      // `this.blastOpts.database` straight through would discard both the
      // clipboard probe's protein verdict and any user override from the
      // consent-screen select: paste a protein, see "Clipboard looks like a
      // protein sequence", then watch it submit as blastn against nt for 0 hits.
      lastBlastRequest = Date.now();
      const result = await submitBlast({
        sequence,
        program: this.selectedProgram,
        database: this.selectedDatabase,
        transport: this.transport,
      });

      if (signal.aborted) return;

      this.rid = result.rid;
      this.rtoe = result.rtoe;
      const replyTime = Date.now();
      this.estimateFrom = result.estimated !== false ? replyTime : 0;
      this.phase = "waiting";
      // The counter runs from the click, so its first value already holds the submit's own seconds.
      this.elapsed = Math.round((replyTime - this.startTime) / 1000);
      this.render();

      this.startPollLoop(this.rtoe * 1000);
    } catch (err) {
      if (signal.aborted) return;
      this.enterError(formatBlastError(err));
    }
  }

  private startPollLoop(delayMs = 0): void {
    this.clearPollTimer();
    this.scheduleNextPoll(delayMs);
  }

  private scheduleNextPoll(delayMs = POLL_INTERVAL_MS): void {
    if (this.cancelled) return;
    this.clearPollTimer();
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null;
      void this.doPoll();
    }, Math.max(delayMs, blastRequestDelay(this.rid)));
  }

  private async doPoll(): Promise<void> {
    if (this.cancelled || this.pollInFlight) {
      this.clearPollTimer();
      return;
    }
    if (blastRequestDelay(this.rid) > 0) {
      this.scheduleNextPoll(0);
      return;
    }

    this.pollInFlight = true;
    try {
      // Do not call this.render() per poll tick — the
      // elapsed counter is driven by a 1-second setInterval and the rest
      // of the waiting phase is static. Calling render() per tick would
      // wipe contentEl and re-create buttons (which steals focus and
      // causes layout jumps). The elapsed ticker updates only the text
      // node in place.

      lastBlastRequest = Date.now();
      lastBlastStatus.set(this.rid, lastBlastRequest);
      const status = await pollBlastStatus(this.rid, this.transport);

      if (this.cancelled) return;

      if (status === "READY") {
        this.clearPollTimer();
        await this.runFetchResults();
      } else if (status === "FAILED") {
        // NCBI's server-side FAILED status is
        // distinguished from UNKNOWN and routed to a specific error message
        // rather than the vague "may have expired" copy. We pass the RID
        // through to the error phase so the renderError() flow can surface a
        // copy-button for it (users can quote the RID when contacting NCBI).
        this.clearPollTimer();
        this.enterFailedStatusError();
      } else if (status === "UNKNOWN") {
        this.clearPollTimer();
        // even on UNKNOWN, preserve the RID via the recovery screen
        // rather than firing a generic error — NCBI sometimes returns UNKNOWN
        // for transient hiccups and the user can resume via the palette.
        this.enterTimeoutRecovery(
          `BLAST job status is UNKNOWN at NCBI. ` +
            "The job may have expired, encountered a server error, or be transiently unreachable. " +
            "Your RID is preserved below; resume any time via the palette.",
        );
      }
      if (status === "WAITING") {
        // Decide deadlines only after NCBI confirms the job is still waiting.
        this.elapsed = Math.round((Date.now() - this.startTime) / 1000);
        const state = classifyBlastPollState(Date.now() - this.startTime, this.keepWaitingExtensions);
        if (state === "hard-ceiling") {
          const hardCeilingSec = HARD_CEILING_MS / 1000;
          this.enterTimeoutRecovery(
            `BLAST taking unusually long — paused after ${Math.round(hardCeilingSec / 60)} minutes. ` +
              "Your RID is preserved below; resume any time via the palette: " +
              '"MolBio: Analyze: Resume a BLAST search…".',
          );
        } else if (state === "soft-warn") {
          this.softWarnActive = true;
          this.render();
        } else {
          this.scheduleNextPoll();
        }
      }
    } catch (err) {
      if (this.cancelled) return;
      this.clearPollTimer();
      this.enterError(formatBlastError(err));
    } finally {
      this.pollInFlight = false;
    }
  }

  /**
   * Dedicated terminal phase for "BLAST is still queued, here's your
   * RID so you can resume later". Distinct from `enterError()` because the job
   * is not in a failure state — it's healthy and still processing on NCBI.
   * The recovery screen renders inside the existing "error" phase but
   * branches its content based on `this.ridRecoveryActive`.
   */
  private enterTimeoutRecovery(msg: string): void {
    this.errorMessage = msg;
    this.ridRecoveryActive = true;
    this.softWarnActive = false;
    this.phase = "error";
    this.render();
  }

  /**
   * Dedicated FAILED-status terminal phase.
   * NCBI returned `Status=FAILED` server-side (typically malformed query,
   * refused database, or internal job error). Distinct from
   * enterTimeoutRecovery (which is for transient UNKNOWN / soft-timeout)
   * because FAILED is a hard server-side rejection — the user can't just
   * keep waiting, they need to revise the query or contact NCBI. We still
   * preserve + surface the RID with a copy-button so the user has it to
   * quote when reporting the problem to NCBI.
   */
  private enterFailedStatusError(): void {
    this.failedStatusActive = true;
    this.softWarnActive = false;
    this.ridRecoveryActive = false;
    this.phase = "error";
    this.errorMessage =
      "BLAST job failed server-side. NCBI rejected this submission — " +
      "the query may have been malformed, the database refused it, or NCBI hit an internal error. " +
      "Try simplifying your query or contact NCBI with the RID below.";
    this.render();
  }

  /**
   * user clicked "Keep waiting" in the soft-warn banner. Bump the
   * extension counter, clear the soft-warn flag, and re-arm the poll timer.
   * The next soft-warn boundary will fire at
   * `(extensions + 1) * SOFT_TIMEOUT_MS` seconds elapsed.
   */
  private extendKeepWaiting(): void {
    if (this.keepWaitingExtensions >= MAX_KEEP_WAITING_EXTENSIONS) {
      // Defensive — the banner button is hidden at the ceiling, but if
      // something racy double-fires we route to recovery instead of an
      // unbounded extension.
      const hardCeilingSec = HARD_CEILING_MS / 1000;
      this.enterTimeoutRecovery(
        `BLAST taking unusually long — paused after ${Math.round(hardCeilingSec / 60)} minutes. ` +
          "Your RID is preserved below; resume any time via the palette: " +
          '"MolBio: Analyze: Resume a BLAST search…".',
      );
      return;
    }
    this.keepWaitingExtensions += 1;
    this.softWarnActive = false;
    this.render();
    this.scheduleNextPoll(0);
  }

  private async runFetchResults(): Promise<void> {
    try {
      lastBlastRequest = Date.now();
      const { hits, program } = await fetchBlastXml2(this.rid, this.transport);
      if (this.cancelled) return;
      if (this.resumeFromRid && !this.blastOpts.program) {
        this.unknownProgram = !program;
        if (program) this.selectedProgram = program;
      }
      this.hits = hits;
      this.phase = "results";
      // On successful fetch, write to the cache so re-running
      // BLAST on the same (sequence, program, database) inside the next 24h
      // skips the NCBI round-trip. We only cache when we actually have a
      // sequence — resume-from-RID jobs land here too and have no original
      // sequence to key on, so they're skipped.
      const sequenceForCache = this.effectiveSequence();
      if (sequenceForCache.length > 0 && this.rid) {
        const key = computeBlastCacheKey(
          sequenceForCache,
          this.selectedProgram,
          this.selectedDatabase,
        );
        setBlastCacheEntry(
          key,
          hits,
          this.rid,
          sequenceForCache.length,
          this.selectedProgram,
          this.selectedDatabase,
        );
      }
      this.render();
    } catch (err) {
      if (this.cancelled) return;
      this.enterError(formatBlastError(err));
    }
  }

  private enterError(msg: string): void {
    this.errorMessage = msg;
    this.phase = "error";
    this.render();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // ── Rendering ─────────────────────────────────────────────────────────────

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.syncShellPhaseClass();
    this.pendingFocus = null;
    // The elapsed text node is destroyed by empty() above
    // along with the rest of the waiting-phase DOM. Drop the cached ref +
    // stop the ticker until the next render() lands in the waiting phase
    // and re-arms it via renderWaiting().
    this.elapsedTextEl = null;
    if (this.phase !== "waiting") {
      this.stopElapsedTicker();
    }
    // The error phase has role="alert" plus a focus shift. If
    // focus moves on the same frame as the alert insertion, screen readers
    // interrupt themselves — the alert text gets cut off as focus lands on
    // the Retry button. Delay focus by ~300ms in the error phase so the
    // alert announcement completes first.
    let focusDelayMs = 0;

    switch (this.phase) {
      case "consent":
        this.renderConsent();
        break;
      case "submitting":
        this.renderSubmitting();
        break;
      case "waiting":
        this.renderWaiting();
        break;
      case "results":
        this.renderResults();
        break;
      case "error":
        this.renderError();
        focusDelayMs = 300;
        break;
    }

    // Move keyboard focus onto the phase's primary action so screen-reader +
    // keyboard users don't get stranded on a stale button after a transition.
    // Wait one frame (or longer in error phase) so the element is actually
    // attached + focusable and any aria-live announcement gets airtime first.
    this.scheduleFocus(this.pendingFocus, focusDelayMs);
  }

  private scheduleFocus(target: HTMLElement | null, delayMs = 0): void {
    if (!target) return;
    const doFocus = () => {
      if (this.cancelled) return;
      if (!target.isConnected) return;
      target.focus({ preventScroll: true });
    };
    if (delayMs > 0) {
      window.setTimeout(doFocus, delayMs);
    } else {
      window.requestAnimationFrame(doFocus);
    }
  }

  private renderConsent(): void {
    const { contentEl } = this;
    // In the "paste a sequence" flow the modal opens
    // with no pre-filled sequence — render a textarea on the consent screen so
    // the user doesn't have to dismiss and re-trigger from a selection. We
    // mirror its value into `pastedSequence` so re-renders preserve typing.
    //
    // Clipboard privacy gate: in the paste flow we NEVER auto-fill
    // the textarea from clipboard on open. Instead we probe quietly and, when
    // the clipboard looks sequence-like, surface a "Paste from clipboard"
    // button the user must explicitly click. Consumed content is then visually
    // quarantined (caution-amber border + banner) and Submit stays disabled
    // until the user types, clears, or confirms via checkbox.
    const isPasteFlow =
      this.blastOpts.seedFromClipboard === true && this.blastOpts.sequence.length === 0;
    const effectiveLen = this.effectiveSequence().length;

    // Action modals get a single italic "WHY" sentence describing what the
    // modal does for the user. Italic + lede class lets the eye land on the
    // value statement first, before the privacy disclosure, and keeps it
    // distinct from the body-text hints below it.
    const ledeEl = contentEl.createEl("p", {
      cls: "molbio-blast-lede molbio-blast-lede-italic",
    });
    ledeEl.createEl("em", {
      text: "Search NCBI for matching sequence records.",
    });

    let textarea: HTMLTextAreaElement | null = null;
    let submitBtnEl: HTMLButtonElement | null = null;
    let lengthHintEl: HTMLElement | null = null;
    let clipboardNoteEl: HTMLElement | null = null;
    let pasteFromClipboardBtnEl: HTMLButtonElement | null = null;
    let clearBtnEl: HTMLButtonElement | null = null;
    let quarantineBannerEl: HTMLElement | null = null;
    let textareaWrapperEl: HTMLDivElement | null = null;
    let reviewConfirmRow: HTMLElement | null = null;

    // Helper to recompute Submit's enabled state given the current flags.
    const updateSubmitEnabled = (): void => {
      if (!submitBtnEl) return;
      if (!isPasteFlow) {
        // Selection-mode flow: Submit enabled iff we have a sequence already.
        submitBtnEl.toggleAttribute("disabled", this.effectiveSequence().length < 1);
        return;
      }
      const len = sanitizeSequenceForBlast(this.pastedSequence).length;
      // With quarantined clipboard content, only the explicit
      // review-confirm checkbox unlocks Submit; otherwise the user must
      // either edit the textarea (which clears quarantine) or clear it.
      const allowed =
        len > 0 && (!this.clipboardQuarantined || this.reviewConfirmed);
      submitBtnEl.toggleAttribute("disabled", !allowed);
    };

    const updateQuarantineUI = (): void => {
      if (!isPasteFlow) return;
      if (textareaWrapperEl) {
        textareaWrapperEl.toggleClass(
          "molbio-blast-clipboard-warning",
          this.clipboardQuarantined,
        );
      }
      if (quarantineBannerEl) {
        quarantineBannerEl.style.display = this.clipboardQuarantined ? "" : "none";
      }
      if (reviewConfirmRow) {
        reviewConfirmRow.style.display = this.clipboardQuarantined ? "" : "none";
      }
    };

    if (isPasteFlow) {
      const wrapper = contentEl.createDiv({ cls: "molbio-blast-paste-wrapper" });
      textareaWrapperEl = wrapper;
      // On re-renders after a Cancel, restore the quarantine class if the
      // pasted content was previously sourced from the clipboard.
      if (this.clipboardQuarantined) {
        wrapper.addClass("molbio-blast-clipboard-warning");
      }
      wrapper.createEl("label", {
        cls: "molbio-blast-paste-label",
        text: "Paste a nucleotide or protein sequence",
        attr: { for: "molbio-blast-paste-textarea" },
      });

      // Caution banner sits ABOVE the textarea so users see it before
      // looking at the sequence box itself. Hidden until clipboard content
      // is consumed via the "Paste from clipboard" button.
      quarantineBannerEl = wrapper.createDiv({
        cls: "molbio-blast-clipboard-banner",
        attr: { role: "note", "aria-live": "polite" },
      });
      quarantineBannerEl.createSpan({
        cls: "molbio-blast-clipboard-banner-icon",
        text: "!",
        attr: { "aria-hidden": "true" },
      });
      quarantineBannerEl.createSpan({
        text: "Auto-filled from clipboard — review before submitting.",
      });
      quarantineBannerEl.style.display = this.clipboardQuarantined ? "" : "none";

      textarea = wrapper.createEl("textarea", {
        cls: "molbio-blast-paste-textarea",
        attr: {
          id: "molbio-blast-paste-textarea",
          rows: "6",
          placeholder:
            "ATCGATCG… (FASTA headers are stripped; whitespace ignored)",
          spellcheck: "false",
          autocapitalize: "off",
          autocomplete: "off",
          "aria-describedby": "molbio-blast-paste-hint",
        },
      });
      textarea.value = this.pastedSequence;
      textarea.addEventListener("input", () => {
        if (!textarea) return;
        this.pastedSequence = textarea.value;
        // Any direct user typing exits the quarantine state — they've now
        // touched the field and any consent we drew from the auto-paste
        // banner is moot, since the content is no longer purely clipboard.
        if (this.clipboardQuarantined) {
          this.clipboardQuarantined = false;
          this.reviewConfirmed = false;
          updateQuarantineUI();
        }
        const sanitizedLive = sanitizeSequenceForBlast(this.pastedSequence);
        const len = sanitizedLive.length;
        if (lengthHintEl) {
          lengthHintEl.setText(blastSendHint(len));
        }
        // live-re-route as the user types. We only
        // auto-bump program/DB when the user hasn't manually picked either
        // dropdown yet — once they touch the select, their choice is sticky
        // and we never silently flip it from under them. This handles the
        // case where the user pastes/types a protein directly into the
        // textarea (skipping the clipboard probe path entirely).
        if (
          !this.programManuallyChanged &&
          !this.databaseManuallyChanged &&
          sanitizedLive.length >= 16
        ) {
          const verdict = looksLikeSequence(sanitizedLive);
          if (verdict) {
            const derived = defaultBlastProgramForSequenceType(verdict);
            const changed =
              this.selectedProgram !== derived.program ||
              this.selectedDatabase !== derived.database;
            if (changed) {
              this.selectedProgram = derived.program;
              this.selectedDatabase = derived.database;
              // Re-render so the visible dropdowns reflect the bump. Focus
              // will jump back to the textarea via pendingFocus → submitBtnEl,
              // but since the textarea was the focused element we re-focus
              // it here after the render to keep typing uninterrupted.
              this.render();
              const newTextarea = this.contentEl.querySelector<HTMLTextAreaElement>(
                "#molbio-blast-paste-textarea",
              );
              if (newTextarea) {
                newTextarea.focus({ preventScroll: true });
                // Restore caret to end of value so subsequent characters
                // append where the user left off — without this, the caret
                // jumps to position 0 after the re-render.
                const end = newTextarea.value.length;
                newTextarea.setSelectionRange(end, end);
              }
              return;
            }
          }
        }
        updateSubmitEnabled();
      });

      // Paste-from-clipboard row — only visible after probe finds a
      // sequence-like candidate. Sits between textarea and the calm
      // feedback line so the action is visually grouped with the textarea.
      const pasteRow = wrapper.createDiv({ cls: "molbio-blast-paste-actions" });
      pasteFromClipboardBtnEl = pasteRow.createEl("button", {
        cls: "molbio-action-btn molbio-blast-paste-from-clipboard-btn",
        text: "Paste from clipboard",
        attr: { type: "button" },
      });
      pasteFromClipboardBtnEl.style.display = this.clipboardOfferAvailable
        ? ""
        : "none";
      pasteFromClipboardBtnEl.addEventListener("click", () => {
        const candidate = this.clipboardCandidate;
        if (!candidate || !textarea) return;
        // Consume the candidate — fill the textarea, raise quarantine flag.
        this.pastedSequence = candidate;
        textarea.value = candidate;
        this.clipboardQuarantined = true;
        this.reviewConfirmed = false;
        this.clipboardOfferAvailable = false;
        this.clipboardCandidate = null;
        if (pasteFromClipboardBtnEl) pasteFromClipboardBtnEl.hide();
        if (clearBtnEl) clearBtnEl.style.removeProperty("display");
        const len = sanitizeSequenceForBlast(candidate).length;
        if (lengthHintEl) {
          lengthHintEl.setText(blastSendHint(len));
        }
        updateQuarantineUI();
        updateSubmitEnabled();
        // Move focus into the textarea so review happens immediately, and
        // typing there will clear quarantine.
        if (textarea) textarea.focus({ preventScroll: true });
      });

      clearBtnEl = pasteRow.createEl("button", {
        cls: "molbio-action-btn molbio-blast-paste-clear-btn",
        text: "Clear",
        attr: { type: "button", "aria-label": "Clear textarea contents" },
      });
      // Visible whenever the textarea has content (so the user can wipe it
      // whether they pasted, typed, or it survived a re-render).
      clearBtnEl.style.display = this.pastedSequence.length > 0 ? "" : "none";
      clearBtnEl.addEventListener("click", () => {
        if (!textarea) return;
        this.pastedSequence = "";
        textarea.value = "";
        this.clipboardQuarantined = false;
        this.reviewConfirmed = false;
        if (clearBtnEl) clearBtnEl.hide();
        // If the clipboard candidate is still available, re-offer it.
        if (this.clipboardCandidate && pasteFromClipboardBtnEl) {
          this.clipboardOfferAvailable = true;
          pasteFromClipboardBtnEl.style.removeProperty("display");
        }
        if (lengthHintEl) {
          lengthHintEl.setText(blastSendHint(0));
        }
        updateQuarantineUI();
        updateSubmitEnabled();
        if (textarea) textarea.focus({ preventScroll: true });
      });

      // Review-confirm row — only visible while textarea content came
      // from clipboard and the user has not typed. Checking it unlocks
      // Submit even though the user hasn't edited a character. This is the
      // explicit "I read this and it's mine to send" gate.
      const reviewSetting = new Setting(wrapper)
        .setName("I've reviewed the input")
        .setDesc("Confirms you mean to send the auto-filled text.")
        .addToggle((toggle) => {
          toggle.setValue(this.reviewConfirmed).onChange((value) => {
            this.reviewConfirmed = value;
            updateSubmitEnabled();
          });
        });
      reviewConfirmRow = reviewSetting.settingEl;
      reviewConfirmRow.addClass("molbio-blast-clipboard-review-row");
      reviewConfirmRow.style.display = this.clipboardQuarantined ? "" : "none";

      // Calm feedback line — reflects the most-recent clipboard probe result.
      // We keep the element even when empty so the layout doesn't jump after
      // the async probe resolves.
      clipboardNoteEl = wrapper.createEl("p", {
        cls: "molbio-blast-hint molbio-blast-paste-note",
        text: this.clipboardNote ?? "",
        attr: { id: "molbio-blast-paste-hint", "aria-live": "polite" },
      });
    }

    lengthHintEl = contentEl.createEl("p", {
      cls: "molbio-blast-hint",
      text: blastSendHint(effectiveLen),
    });

    // Program + Database select pair. Defaults
    // are pre-bumped by the constructor (selection mode) or the clipboard
    // probe (paste mode) based on the heuristic verdict on the sequence type,
    // but the user can override at any time. Once the user touches either
    // dropdown, the auto-route is disabled for the rest of the modal
    // session — see programManuallyChanged / databaseManuallyChanged.
    //
    // The mismatch-warning helper text below the database select fires when
    // the chosen program expects a different input type than the pasted
    // sequence (e.g. blastn picked but textarea contains a protein), giving
    // the user a calm hint before they submit-and-get-0-hits.
    let mismatchHintEl: HTMLElement | null = null;
    const renderMismatchHint = (): void => {
      if (!mismatchHintEl) return;
      const verdict = looksLikeSequence(this.effectiveSequence());
      const programExpects = QUERY_TYPE_FOR_PROGRAM[this.selectedProgram];
      if (verdict && verdict !== programExpects) {
        mismatchHintEl.style.removeProperty("display");
        mismatchHintEl.setText(
          `Looks like ${verdict}, but ${this.selectedProgram} expects ${programExpects}. ` +
            `Try ${verdict === "protein" ? "blastp" : "blastn"}, or NCBI will likely return no hits.`,
        );
      } else {
        mismatchHintEl.hide();
        mismatchHintEl.setText("");
      }
    };

    new Setting(contentEl)
      .setName("Program")
      .addDropdown((dd) => {
        dd.addOption("blastn", "blastn");
        dd.addOption("megablast", "megablast");
        dd.addOption("blastp", "blastp");
        dd.addOption("blastx", "blastx");
        dd.addOption("tblastn", "tblastn");
        dd.addOption("tblastx", "tblastx");
        dd.setValue(this.selectedProgram);
        dd.selectEl.setAttribute("aria-label", "BLAST program");
        dd.onChange((value) => {
          const next = value as BlastProgram;
          this.selectedProgram = next;
          this.programManuallyChanged = true;
          // Re-derive the database from the new program — unless the user
          // has independently picked a custom DB, in which case keep their
          // choice (they might be aiming refseq_protein at blastp, etc.).
          if (!this.databaseManuallyChanged) {
            this.selectedDatabase =
              DEFAULT_BLAST_DB_FOR_PROGRAM[next] ?? this.selectedDatabase;
            const dbSelect = this.contentEl.querySelector<HTMLSelectElement>(
              "[data-molbio-blast-db-select]",
            );
            if (dbSelect) dbSelect.value = this.selectedDatabase;
          }
          renderMismatchHint();
        });
      });

    new Setting(contentEl)
      .setName("Database")
      .addDropdown((dd) => {
        // The two most common DBs are first; everything else is a known NCBI
        // db name a power user can type / select. We keep the list short to
        // avoid overwhelming the consent screen — the heavy lifting is the
        // (program, database) pair already being pre-bumped to a sane default.
        const options: Array<[string, string]> = [
          ["nt", "nt"],
          ["nr", "nr"],
          ["refseq_protein", "refseq_protein"],
          ["refseq_rna", "refseq_rna"],
          ["swissprot", "swissprot"],
          ["pdb", "pdb"],
        ];
        for (const [value, label] of options) dd.addOption(value, label);
        // If the current DB isn't in the canonical list (e.g. a programmatic
        // caller passed a custom DB), inject it so it's a valid select value.
        if (!options.some(([v]) => v === this.selectedDatabase)) {
          dd.addOption(this.selectedDatabase, this.selectedDatabase);
        }
        dd.setValue(this.selectedDatabase);
        dd.selectEl.setAttribute("aria-label", "BLAST database");
        dd.selectEl.setAttribute("data-molbio-blast-db-select", "true");
        dd.onChange((value) => {
          this.selectedDatabase = value;
          this.databaseManuallyChanged = true;
          renderMismatchHint();
        });
      });

    mismatchHintEl = contentEl.createEl("p", {
      cls: "molbio-blast-hint molbio-blast-program-mismatch",
      attr: { "aria-live": "polite", role: "note" },
    });
    mismatchHintEl.hide();
    renderMismatchHint();

    new Setting(contentEl)
      .setName("Do not ask again")
      .setDesc("Skip this prompt on this device.")
      .addToggle((toggle) => {
        toggle
          .setValue(this.shouldSkipPrivacyPrompt())
          .onChange((value) => {
            void this.setSkipPrivacyPrompt(value);
          });
      });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        btn
          .setButtonText("Submit to NCBI")
          .setCta()
          .onClick(() => {
            // Double-submit guard: disable the button synchronously
            // inside the click handler before any async work begins, so a
            // second click between this frame and renderSubmitting() can't
            // fire a duplicate NCBI submission. The async runSubmit() also
            // self-guards via the phase check, but disabling here is the
            // visible signal that the click registered.
            if (!submitBtnEl) return;
            if (submitBtnEl.disabled || submitBtnEl.hasAttribute("disabled")) return;
            submitBtnEl.disabled = true;
            submitBtnEl.setAttribute("disabled", "");
            btn.setButtonText("Submitting…");
            void this.runSubmit();
          });
        submitBtnEl = btn.buttonEl;
        // Submit starts disabled in paste flow regardless of textarea
        // content until the user has typed or confirmed via checkbox.
        updateSubmitEnabled();
      });
    // In paste flow, focus the textarea first; otherwise focus Submit so the
    // user can press Enter to continue without mousing.
    this.pendingFocus = isPasteFlow && textarea ? textarea : submitBtnEl;

    // Kick off the async clipboard probe exactly once per modal session.
    if (isPasteFlow && !this.clipboardProbeDone) {
      this.clipboardProbeDone = true;
      void this.probeClipboard(
        clipboardNoteEl,
        pasteFromClipboardBtnEl,
      );
    }
  }

  /**
   * Clipboard privacy gate: quietly probe the clipboard. If the
   * content looks sequence-like, set up a "Paste from clipboard" offer (the
   * user must click to consume). If it doesn't, show a one-line note saying
   * so and leave the textarea empty. We DO NOT auto-fill the textarea at any
   * point during this probe.
   *
   * Heuristic for "looks like a sequence": after stripping whitespace and any
   * FASTA header lines (starting with `>`), the text is ≥16 chars and ≥85%
   * IUPAC nucleotide/protein letters. Additionally the raw clipboard must
   * not contain prose-style punctuation (sentence commas, double-quotes,
   * apostrophes, periods sandwiched between letters, etc.) — see
   * {@link looksLikeSequence} and {@link rawClipboardLooksProse}.
   */
  private async probeClipboard(
    noteEl: HTMLElement | null,
    pasteBtnEl: HTMLButtonElement | null,
  ): Promise<void> {
    let raw = "";
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        return;
      }
      raw = await navigator.clipboard.readText();
    } catch {
      // Permission denied, focus issue, or unsupported context — silent.
      return;
    }
    if (this.cancelled) return;
    if (!raw || raw.length === 0) return;

    const sanitized = sanitizeSequenceForBlast(raw);
    const verdict = looksLikeSequence(sanitized);
    // Reject prose-like content even if the residue ratio passes — sentence
    // punctuation (commas, periods between letters, quotes) is a strong
    // signal we have human text, not a sequence.
    const prose = rawClipboardLooksProse(raw);
    if (verdict && !prose) {
      this.clipboardCandidate = raw.trim();
      this.clipboardOfferAvailable = true;
      this.clipboardNote = `Clipboard looks like a ${verdict === "nucleotide" ? "nucleotide" : "protein"} sequence (${sanitized.length.toLocaleString()} ${verdict === "nucleotide" ? "bp" : "residues"}). Click "Paste from clipboard" if you'd like to use it.`;
      if (noteEl) noteEl.setText(this.clipboardNote);
      if (pasteBtnEl) pasteBtnEl.style.removeProperty("display");
      // When the probe classifies the clipboard as protein, bump the consent
      // screen's program/DB select to (blastp, nr) — unless the user has
      // already touched the dropdown themselves. The clipboard
      // candidate is consumed via the "Paste from clipboard" button, so
      // even though we haven't filled the textarea yet, pre-staging the
      // routing means the moment they click Paste they see the correct
      // pair already chosen.
      if (!this.programManuallyChanged && !this.databaseManuallyChanged) {
        const derived = defaultBlastProgramForSequenceType(verdict);
        this.selectedProgram = derived.program;
        this.selectedDatabase = derived.database;
        // Re-render to surface the bumped defaults in the visible select.
        // This is cheap (consent phase is a static form) and the only
        // way to keep the UI in sync with the auto-routed state.
        if (this.phase === "consent") this.render();
      }
    } else {
      this.clipboardCandidate = null;
      this.clipboardOfferAvailable = false;
      this.clipboardNote = "The clipboard has no sequence. Paste one in the box above.";
      if (noteEl) noteEl.setText(this.clipboardNote);
      if (pasteBtnEl) pasteBtnEl.hide();
    }
  }

  /**
   * The sequence we will ultimately submit to NCBI — either the constructor-
   * supplied selection (paste flow disabled) or the textarea contents (paste
   * flow active), with whitespace and FASTA headers stripped.
   */
  private effectiveSequence(): string {
    if (this.blastOpts.seedFromClipboard === true && this.blastOpts.sequence.length === 0) {
      return sanitizeSequenceForBlast(this.pastedSequence);
    }
    return this.blastOpts.sequence;
  }

  private renderSubmitting(): void {
    const { contentEl } = this;
    // aria-live on the status line so screen readers hear phase transitions
    // ("Submitting…" → "Waiting for results…") without a refresh.
    const p = contentEl.createEl("p", {
      cls: "molbio-blast-status",
      attr: { "aria-live": "polite", "aria-atomic": "true", role: "status" },
    });
    p.setText("Submitting BLAST query to NCBI…");

    const seqLen = this.effectiveSequence().length;
    contentEl.createEl("p", {
      cls: "molbio-blast-hint",
      text: `Sequence: ${seqLen.toLocaleString()} bp`,
    });

    this.renderCancelButton();
  }

  private renderWaiting(): void {
    const { contentEl } = this;

    // if the soft-warn banner is active, the poll loop is paused
    // and we render the "still queued at NCBI" panel with Keep waiting /
    // Cancel buttons. Otherwise render the standard waiting line + RID hint.
    if (this.softWarnActive) {
      // The soft-warn banner has its own copy and doesn't need the elapsed
      // counter; ensure the elapsed-interval timer is paused so we don't
      // tick a no-op every second while the panel is up.
      this.stopElapsedTicker();
      this.renderSoftWarnBanner();
      return;
    }

    const p = contentEl.createEl("p", {
      cls: "molbio-blast-status",
      attr: { "aria-live": "polite", "aria-atomic": "true", role: "status" },
    });
    // Two spans inside the status line — the leading prose
    // ("Waiting for BLAST results…") + a live elapsed-counter that the
    // 1-second ticker updates in place. Splitting them lets the ticker
    // mutate a text node WITHOUT rebuilding the whole phase (which would
    // shift focus + cause layout jumps every second).
    const leadingText = this.resumeFromRid
      ? "Resuming BLAST job from saved RID… "
      : "Waiting for BLAST results… ";
    p.createSpan({ text: leadingText });
    // The elapsed-counter span is the only thing the ticker touches.
    this.elapsedTextEl = p.createSpan({
      cls: "molbio-blast-elapsed-counter",
      text: this.buildElapsedDisplayLine(),
      attr: { "aria-label": "Elapsed time" },
    });

    if (this.rid) {
      contentEl.createEl("p", {
        cls: "molbio-blast-hint",
        text: `RID: ${this.rid}`,
      });
    }

    this.renderCancelButton();
    // Kick off the 1-second elapsed-tick. Re-entrant — if a previous timer
    // was still live, startElapsedTicker clears it before scheduling.
    this.startElapsedTicker();
  }

  /**
   * build the elapsed-display line. Uses
   * {@link formatBlastElapsedDisplay} for the mm:ss / H h M m formatting,
   * with the RTOE estimate appended in parens when it's still in the future.
   * Pure (no DOM) so the elapsed ticker just calls `.setText(this.buildElapsedDisplayLine())`
   * once a second.
   */
  private buildElapsedDisplayLine(): string {
    const elapsed = formatBlastElapsedDisplay(this.elapsed);
    // NCBI's estimate counts from its reply, the counter from the click; a resumed search has no estimate.
    const estimated = this.estimateFrom > 0 ? Math.max(this.rtoe - Math.round((Date.now() - this.estimateFrom) / 1000), 0) : 0;
    if (estimated > 0) {
      return `(${elapsed} elapsed, ~${estimated}s estimated)`;
    }
    return `(${elapsed} elapsed)`;
  }

  /**
   * start the 1-second elapsed-counter interval. Idempotent:
   * if a timer is already running, it's cleared first. The interval ONLY
   * updates the elapsed text node — no full re-render — so the counter
   * ticks smoothly even when the poll cycle is mid-network.
   */
  private startElapsedTicker(): void {
    this.stopElapsedTicker();
    if (this.cancelled) return;
    this.elapsedTimer = window.setInterval(() => {
      // Defensive: if the modal was closed between interval ticks, the
      // text element may be detached. Stop the timer and bail.
      if (this.cancelled || !this.elapsedTextEl || !this.elapsedTextEl.isConnected) {
        this.stopElapsedTicker();
        return;
      }
      // Re-derive elapsed from startTime — this is the source-of-truth
      // (poll-driven `this.elapsed` only updates per poll tick). Update both
      // the field (so other consumers see the latest) and the text node.
      this.elapsed = Math.round((Date.now() - this.startTime) / 1000);
      this.elapsedTextEl.setText(this.buildElapsedDisplayLine());
    }, 1000);
  }

  /**
   * Cancel the elapsed-counter interval. Called on phase
   * transitions away from "waiting" and on modal close.
   */
  private stopElapsedTicker(): void {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  /**
   * "Still queued at NCBI" soft-warn panel. Shown inside the
   * waiting phase whenever `softWarnActive` is true. Surfaces:
   *   - the RID (with a Copy button so the user can save it even before
   *     deciding to Keep waiting or Cancel),
   *   - the elapsed time + how many Keep-waiting extensions remain,
   *   - "Keep waiting" CTA → extendKeepWaiting() bumps the deadline,
   *   - "Cancel" button → enterTimeoutRecovery() exposes the RID for resume.
   * `aria-live="polite" role="status"` so the announcement doesn't interrupt
   * the SR queue mid-sentence (the user hit a soft pause, not an error).
   *
   * Copy/string contents come from {@link buildBlastSoftWarnBannerData} so
   * tests can lock the banner contract without needing a DOM.
   */
  private renderSoftWarnBanner(): void {
    const { contentEl } = this;
    const data = buildBlastSoftWarnBannerData(
      this.rid || null,
      this.elapsed,
      this.keepWaitingExtensions,
    );

    const banner = contentEl.createDiv({
      cls: "molbio-blast-soft-warn",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });

    banner.createEl("h3", {
      cls: "molbio-blast-soft-warn-heading",
      text: data.heading,
    });
    banner.createEl("p", {
      cls: "molbio-blast-soft-warn-desc",
      text: data.description,
    });

    if (data.rid && data.ridLabel) {
      const ridRow = banner.createDiv({ cls: "molbio-blast-soft-warn-rid" });
      ridRow.createSpan({
        cls: "molbio-blast-soft-warn-rid-label",
        text: data.ridLabel,
      });
      ridRow.createEl("code", {
        cls: "molbio-blast-soft-warn-rid-code",
        text: data.rid,
      });
      const copyBtn = ridRow.createEl("button", {
        cls: "molbio-action-btn molbio-blast-soft-warn-copy",
        text: "Copy RID",
        attr: { type: "button", "aria-label": `Copy BLAST RID ${data.rid}` },
      });
      copyBtn.addEventListener("click", () => {
        if (!this.rid) return;
        const rid = this.rid;
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            void navigator.clipboard.writeText(rid).then(() => {
              if (this.srStatusEl) {
                this.srStatusEl.setText(`RID ${rid} copied.`);
              }
              notify.ok(`RID ${rid} copied.`);
            });
            return;
          }
        } catch {
          // fall through to manual notice
        }
        notify.ok(`RID: ${rid}`);
      });
    }

    banner.createEl("p", {
      cls: "molbio-blast-soft-warn-meta",
      text: data.extensionsMeta,
    });

    let keepWaitingBtnEl: HTMLButtonElement | null = null;
    const actionRow = new Setting(contentEl);
    if (data.keepWaitingAvailable) {
      actionRow.addButton((btn) => {
        btn
          .setButtonText("Keep waiting")
          .setCta()
          .onClick(() => {
            this.extendKeepWaiting();
          });
        keepWaitingBtnEl = btn.buttonEl;
      });
    }
    actionRow.addButton((btn) => {
      btn.setButtonText("Cancel and save RID").onClick(() => {
        const rid = this.rid;
        this.clearPollTimer();
        this.stopElapsedTicker();
        // Same race fix as renderCancelButton — flip
        // cancelled=true synchronously, re-arm the controller, but defer
        // the cancelled=false flip + recovery-screen transition until any
        // in-flight pollBlastStatus() has resolved.
        this.cancelled = true;
        this.abortController.abort();
        this.abortController = new AbortController();
        this.transport = this.makeTransport();
        this.afterPollInFlightSettled(() => {
          this.cancelled = false;
          this.enterTimeoutRecovery(
            rid
              ? `Polling cancelled. Your RID is preserved below — resume any ` +
                `time via the palette: "MolBio: Analyze: Resume a BLAST search…".`
              : `Polling cancelled.`,
          );
        });
      });
    });

    // Keep keyboard users on the primary action when the banner appears.
    this.pendingFocus = keepWaitingBtnEl;
  }

  private renderResults(): void {
    const { contentEl, hits } = this;

    // Cache-hit banner. When the results were served from
    // the in-memory cache instead of a fresh NCBI round-trip, surface a
    // calm note so the user knows where the data came from. Lives ABOVE
    // both the empty-state and the results table so it's the first thing
    // a user sees on the results phase.
    if (this.cachedAt !== null) {
      const cacheBanner = contentEl.createDiv({
        cls: "molbio-blast-cache-banner",
        attr: { role: "status", "aria-live": "polite" },
      });
      cacheBanner.createSpan({
        cls: "molbio-blast-cache-banner-icon",
        text: "↻",
        attr: { "aria-hidden": "true" },
      });
      cacheBanner.createSpan({
        cls: "molbio-blast-cache-banner-text",
        text: `Loaded from cache (submitted ${describeBlastCacheAge(this.cachedAt)}). Re-running the same sequence skips the NCBI round-trip for 24 hours.`,
      });
    }

    if (hits.length === 0) {
      // The empty-state body picks a per-input-type
      // suggestion ("try blastn against nt if your input is actually DNA"
      // / "try blastp against nr if your input is actually protein")
      // based on the input sequence type vs the submitted program, since
      // a wrong program/DB pair is the most-likely cause of an empty result.
      const inputType = looksLikeSequence(this.effectiveSequence());
      const emptyCopy = buildBlastEmptyStateCopy(
        inputType,
        this.selectedProgram,
        this.selectedDatabase,
      );

      // Empty-state pattern: icon →
      // heading → muted description → CTA, with the description carrying
      // the troubleshooting suggestions inline so the layout reads as one
      // coherent "no results" block rather than a paragraph + bare list.
      const emptyState = contentEl.createDiv({
        cls: "molbio-blast-no-hits",
        attr: { "aria-live": "polite", role: "status" },
      });
      emptyState.createSpan({
        cls: "molbio-blast-no-hits-icon",
        text: "∅",
        attr: { "aria-hidden": "true" },
      });
      emptyState.createEl("h3", {
        cls: "molbio-blast-no-hits-heading",
        text: "No hits.",
      });
      emptyState.createEl("p", {
        cls: "molbio-blast-no-hits-desc",
        text: emptyCopy.body,
      });
      if (emptyCopy.suggestion) {
        emptyState.createEl("p", {
          cls: "molbio-blast-no-hits-suggestion",
          text: emptyCopy.suggestion,
        });
      }
      // Single primary action, footer-right. The
      // top-right X handles dismiss, so no redundant Close.
      let retryBtnEl: HTMLButtonElement | null = null;
      new Setting(contentEl).addButton((btn) => {
        btn
          .setButtonText("Retry with new settings")
          .setCta()
          .onClick(() => {
            this.cancelled = false;
            this.clearPollTimer();
            this.hits = [];
            this.rid = "";
            this.elapsed = 0;
            this.cachedAt = null;
            this.phase = "consent";
            // A fresh search wipes the previous
            // selection — old accessions no longer match the new result set.
            this.selectedHits.clear();
            this.render();
          });
        retryBtnEl = btn.buttonEl;
      });
      this.pendingFocus = retryBtnEl;
      return;
    }

    // Results header label includes program, database,
    // query length, and hit count so post-handoff users still see what
    // they searched. Format:
    //   "BLAST results — blastn vs nt · 1,234 bp query · 50 hits"
    const queryLen = this.effectiveSequence().length;
    const headerLabel = buildBlastResultsHeaderLabel(
      this.selectedProgram,
      this.selectedDatabase,
      queryLen,
      hits.length,
    );
    contentEl.createEl("h3", {
      cls: "molbio-blast-results-header",
      text: headerLabel,
    });

    const header = contentEl.createEl("p", {
      cls: "molbio-blast-summary",
      attr: { "aria-live": "polite", role: "status" },
    });
    header.setText(`${hits.length} hit${hits.length === 1 ? "" : "s"} found. Click a row to expand alignment.`);

    // Build results table.
    const tableWrapper = contentEl.createDiv({ cls: "molbio-blast-table-wrapper" });
    const table = tableWrapper.createEl("table", { cls: "molbio-blast-table" });

    // Header row.
    //
    // A leading "Expand" column hosts a real <button> per row so
    // the <tr> itself needs no role="button"/tabindex/aria-expanded
    // (the row contains an <a>, a Copy <button>, and an expandable
    // description cell, so an interactive <tr> would violate
    // nested-interactive rules).
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    // Each column header carries a plain-English tooltip explaining
    // what the metric means and how to interpret it. Cryptic Q-/S- prefixes
    // are spelled out ("Query start" / "Subject start") so first-time BLAST
    // users don't have to look up the abbreviations.
    // The leading "Select" column hosts a per-row checkbox
    // so users can multi-select hits and ship them to MSA Builder via the
    // footer "Add N hits to MSA" CTA. The label is empty (the column header
    // hosts a select-all checkbox, not a text label) and SR-hidden — the
    // checkbox's aria-label carries the semantics.
    const cols: Array<{ label: string; title?: string }> = [
      { label: "" },
      { label: "" },
      { label: "Accession", title: "NCBI accession number — click to view the record on NCBI." },
      { label: "Description", title: "Subject sequence title from the NCBI record." },
      { label: "% Identity", title: "Percentage of identical residues over the aligned region." },
      { label: "Length", title: "Length of the alignment in residues." },
      {
        label: "E-value",
        title:
          "Probability this match could occur by chance — smaller is better. " +
          "E < 1e-5 is typically significant.",
      },
      {
        label: "Bit score",
        title:
          "Statistical score normalized across databases — larger is better. " +
          "Score > 50 is typically significant.",
      },
      { label: "Query start", title: "Start position of the alignment in your query sequence." },
      { label: "Query end", title: "End position of the alignment in your query sequence." },
      {
        label: "Subject start",
        title: "Start position of the alignment in the subject (database hit) sequence.",
      },
      {
        label: "Subject end",
        title: "End position of the alignment in the subject (database hit) sequence.",
      },
      { label: "" },
    ];
    // select-all header checkbox lives in col 0 (Select).
    // Checking it selects every hit; unchecking it clears the selection. The
    // indeterminate state is shown when 0 < selected < total. We keep a
    // reference so per-row checkbox toggles can sync this header indicator.
    let selectAllCheckbox: HTMLInputElement | null = null;
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      const th = headerRow.createEl("th", { text: col.label });
      // Empty-label columns (Select / Expand / Copy) carry no visible label —
      // SR-hide them so AT doesn't read "blank, blank, blank".
      if (col.label === "") {
        th.setAttribute("aria-hidden", "true");
      }
      if (col.title && col.label) {
        th.dataset.columnHelp = col.title;
      }
      // Col 0: Select column with a select-all checkbox.
      if (i === 0) {
        th.addClass("molbio-blast-select-col");
        selectAllCheckbox = th.createEl("input", {
          type: "checkbox",
          cls: "molbio-blast-select-all",
          attr: {
            "aria-label": "Select all hits for MSA Builder",
          },
        });
        // SR doesn't need the column header at all once the checkbox is in it;
        // the checkbox carries its own aria-label.
        th.removeAttribute("aria-hidden");
      }
      // Col 1: Expand toggle column (retains historical class for CSS targeting).
      if (i === 1) th.addClass("molbio-blast-expand-col");
    }
    const colSpan = cols.length;

    // track every per-row checkbox so the header
    // select-all checkbox can mass-toggle and the indeterminate visual state
    // stays in sync with `this.selectedHits` after individual toggles.
    const rowCheckboxes: HTMLInputElement[] = [];

    // Data rows.
    const tbody = table.createEl("tbody");
    for (const hit of hits) {
      // Main data row. The <tr> is not interactive — a dedicated
      // <button> in the first cell owns the expand/collapse semantics so the
      // nested <a>, Copy button, and description toggle don't sit inside an
      // outer role="button" / tabindex="0" element (invalid nesting + ambiguous
      // SR announcements).
      const tr = tbody.createEl("tr", { cls: "molbio-blast-results-row" });

      // leading "Select" cell with a checkbox so users
      // can multi-select hits and ship them to MSA Builder via the footer
      // "Add N hits to MSA" CTA. The checkbox tracks `this.selectedHits` keyed
      // by subjectAccession (the same id used in the row's link / Copy / Import
      // buttons). Click does NOT toggle the row's alignment expander — events
      // are stopped from bubbling, mirroring the Copy/Import button pattern.
      const selectCell = tr.createEl("td", { cls: "molbio-blast-select-cell" });
      const selectCheckbox = selectCell.createEl("input", {
        type: "checkbox",
        cls: "molbio-blast-row-select",
        attr: {
          "aria-label": `Select ${hit.subjectAccession} for MSA Builder`,
        },
      });
      // Reflect any pre-existing selection (e.g. user toggled select-all then
      // the table re-rendered) so the checkbox isn't out of sync with state.
      selectCheckbox.checked = this.selectedHits.has(hit.subjectAccession);
      rowCheckboxes.push(selectCheckbox);
      selectCheckbox.addEventListener("change", (ev) => {
        ev.stopPropagation();
        this.toggleHitSelection(hit.subjectAccession, selectCheckbox.checked);
        this.syncSelectAllCheckbox(selectAllCheckbox, rowCheckboxes);
        this.updateAddToMsaButton();
      });
      selectCheckbox.addEventListener("click", (ev) => {
        // Suppress row-toggle propagation — same pattern as Copy/Import.
        ev.stopPropagation();
      });
      selectCheckbox.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.stopPropagation();
        }
      });

      // Leading "Expand" cell with a real button. aria-expanded + aria-controls
      // live on the button so AT users can identify the relationship between
      // the toggle and the alignment row below.
      const expandCell = tr.createEl("td", { cls: "molbio-blast-expand-cell" });
      const expandBtn = expandCell.createEl("button", {
        cls: "molbio-action-btn molbio-blast-expand-btn",
        attr: {
          type: "button",
          "aria-expanded": "false",
          "aria-label": `Show alignment for ${hit.subjectAccession}`,
        },
      });
      // Visual chevron; SR-hidden because the label/state carry the meaning.
      const expandIcon = expandBtn.createSpan({
        cls: "molbio-blast-expand-icon",
        text: "▶",
        attr: { "aria-hidden": "true" },
      });

      // Accession — clickable link to NCBI.
      const accCell = tr.createEl("td");
      const link = accCell.createEl("a", {
        text: hit.subjectAccession,
        href: `https://www.ncbi.nlm.nih.gov/${this.proteinHits ? "protein" : "nuccore"}/${hit.subjectAccession}`,
      });
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener");

      // Description (truncated, click-to-expand for long titles).
      const descCell = tr.createEl("td", { cls: "molbio-blast-desc-cell" });
      const fullTitle = hit.subjectTitle ?? "";
      const isLong = fullTitle.length > 60;
      const truncated = truncateDescription(fullTitle);

      if (!isLong) {
        descCell.setText(truncated);
      } else {
        // The triangle is a purely visual affordance \u2014 SR users get the
        // aria-expanded state on the cell itself, which is more informative
        // than reading "BLACK RIGHT-POINTING TRIANGLE".
        const toggle = descCell.createSpan({
          cls: "molbio-blast-desc-toggle",
          text: "\u25B6 ",
          attr: { "aria-hidden": "true" },
        });
        const textSpan = descCell.createSpan({ text: truncated });
        let expanded = false;
        descCell.addClass("molbio-blast-desc-expandable");
        descCell.setAttribute("role", "button");
        descCell.setAttribute("tabindex", "0");
        descCell.setAttribute("aria-expanded", "false");
        const toggleDesc = (ev: Event): void => {
          ev.stopPropagation();
          expanded = !expanded;
          toggle.setText(expanded ? "\u25BC " : "\u25B6 ");
          textSpan.setText(expanded ? fullTitle : truncated);
          descCell.setAttribute("aria-expanded", String(expanded));
        };
        descCell.addEventListener("click", toggleDesc);
        // Keyboard parity with click so SR/keyboard users can expand long
        // descriptions without a mouse — Enter/Space, like a button.
        descCell.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            toggleDesc(ev);
          }
        });
      }

      tr.createEl("td", { text: hit.percentIdentity.toFixed(2) + "%" });
      tr.createEl("td", { text: hit.alignmentLength.toLocaleString() });

      // E-value: render in scientific notation when very small.
      const evalStr = hit.evalue === 0
        ? "0.0"
        : hit.evalue < 0.001
          ? hit.evalue.toExponential(1)
          : hit.evalue.toFixed(4);
      tr.createEl("td", { text: evalStr });
      // Append the "bits" unit so the value is self-describing in
      // exports/screenshots even when the column header is out of view.
      tr.createEl("td", { text: `${hit.bitScore.toFixed(0)} bits` });
      tr.createEl("td", { text: String(hit.queryStart) });
      tr.createEl("td", { text: String(hit.queryEnd) });
      tr.createEl("td", { text: String(hit.subjectStart) });
      tr.createEl("td", { text: String(hit.subjectEnd) });

      // Per-row actions: Copy accession so power users don't have to open
      // NCBI for a one-token copy. Button stops propagation so clicking it
      // doesn't toggle the alignment row.
      const actionsCell = tr.createEl("td", { cls: "molbio-blast-action-cell" });
      const copyBtn = actionsCell.createEl("button", {
        text: "Copy",
        cls: "molbio-action-btn molbio-blast-row-copy-btn",
        attr: { "aria-label": `Copy accession ${hit.subjectAccession}` },
      });
      copyBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.copyAccession(hit.subjectAccession);
      });
      copyBtn.addEventListener("keydown", (ev: KeyboardEvent) => {
        // Don't let Space/Enter on the copy button bubble up and toggle
        // the parent row's alignment expander.
        if (ev.key === "Enter" || ev.key === " ") {
          ev.stopPropagation();
        }
      });

      // "Import to vault" handoff so users can pivot
      // from a BLAST hit straight to creating a plasmid note from that
      // accession without leaving the modal stack to retype the ID. Opens
      // ImportAccessionModal with initialAccession pre-filled, and threads
      // the BLAST metrics (E-value, % identity, bit score) into the
      // resulting plasmid note's frontmatter as `molbio-blast-*` provenance.
      // The shared `molbio-blast-import-handoff-btn` class lets this control
      // pick up the canonical handoff button styling alongside the digest
      // and PCR handoff buttons.
      const importBtn = actionsCell.createEl("button", {
        text: "Import",
        cls: "molbio-action-btn molbio-blast-row-import-btn molbio-blast-import-handoff-btn",
        attr: {
          "aria-label": `Import accession ${hit.subjectAccession} to vault`,
        },
      });
      setButtonDisabledReason(importBtn, this.proteinHits, PROTEIN_IMPORT_REFUSAL);
      importBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.openImportForAccession(hit);
      });
      importBtn.addEventListener("keydown", (ev: KeyboardEvent) => {
        // Same row-toggle-suppression rationale as the Copy button: keep
        // Space/Enter local to this control.
        if (ev.key === "Enter" || ev.key === " ") {
          ev.stopPropagation();
        }
      });

      // Alignment row — hidden by default.
      const alignRow = tbody.createEl("tr", { cls: "molbio-blast-alignment-row" });
      alignRow.hide();
      const alignCell = alignRow.createEl("td");
      alignCell.setAttribute("colspan", String(colSpan));
      const alignContainer = alignCell.createDiv("molbio-blast-alignment");

      if (hit.alignment) {
        renderAlignmentBlock(hit.alignment, alignContainer);
      } else {
        const emptyAlign = alignContainer.createDiv({ cls: "molbio-modal-empty-state" });
        emptyAlign.createEl("div", { cls: "molbio-modal-empty-state-title", text: "No alignment data available." });
        emptyAlign.createEl("div", { cls: "molbio-modal-empty-state-desc", text: "Check the BLAST parameters or try a different query." });
      }

      // Toggle handler — owned by the dedicated expand button.
      // The button gets a stable id so aria-controls points somewhere real.
      const alignRowId = `molbio-blast-align-${hit.subjectAccession.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      alignRow.id = alignRowId;
      expandBtn.setAttribute("aria-controls", alignRowId);

      const toggleAlignment = (): void => {
        const hidden = alignRow.style.display === "none";
        alignRow.style.display = hidden ? "" : "none";
        expandBtn.setAttribute("aria-expanded", hidden ? "true" : "false");
        expandBtn.setAttribute(
          "aria-label",
          `${hidden ? "Hide" : "Show"} alignment for ${hit.subjectAccession}`,
        );
        expandIcon.setText(hidden ? "▼" : "▶");
      };
      expandBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleAlignment();
      });
      // Browsers already give <button> native Enter/Space support — no manual
      // keydown handler needed. The row itself has no interactive role.
    }

    // wire the header select-all checkbox to toggle
    // every row checkbox + the selection set in one click. Doing this after
    // the data-row loop means we have the full `rowCheckboxes` array to
    // operate on, and the indeterminate-state initializer below also gets the
    // accurate count.
    if (selectAllCheckbox) {
      this.syncSelectAllCheckbox(selectAllCheckbox, rowCheckboxes);
      selectAllCheckbox.addEventListener("change", () => {
        const shouldSelect = (selectAllCheckbox as HTMLInputElement).checked;
        for (let i = 0; i < rowCheckboxes.length; i++) {
          const cb = rowCheckboxes[i];
          if (cb.checked !== shouldSelect) {
            cb.checked = shouldSelect;
            this.toggleHitSelection(hits[i].subjectAccession, shouldSelect);
          }
        }
        // After mass-toggle, indeterminate is impossible — either all or none.
        (selectAllCheckbox as HTMLInputElement).indeterminate = false;
        this.updateAddToMsaButton();
      });
    }

    this.renderResultsFooter();
  }

  /**
   * The hits-found footer offers a primary "Import top hit" handoff, so
   * users have a one-click pivot from the canonical best hit straight to the
   * Import-Accession workflow. We re-use {@link openImportForAccession} so
   * the BLAST provenance frontmatter (E-value, % identity, bit score,
   * query name) threads through identically to the per-row Import buttons.
   *
   * "Top hit" = the hit with the lowest E-value. BLAST already returns
   * hits sorted by E-value, but we re-derive defensively in case the
   * upstream sort is ever weakened (e.g. a future filter step).
   *
   * The primary CTA sits bottom-right anchored, with no redundant Close
   * footer button (the top-right X already covers dismiss).
   */
  /**
   * the "Add N hits to MSA" button reference is stashed
   * on the modal so `updateAddToMsaButton()` can refresh text + disabled state
   * after each per-row checkbox toggle without re-rendering the whole footer
   * (which would lose focus / cause layout jumps).
   */
  private addToMsaBtnEl: HTMLButtonElement | null = null;

  private get proteinHits(): boolean {
    return !this.unknownProgram && (this.selectedProgram === "blastp" || this.selectedProgram === "blastx");
  }

  private get dnaHits(): boolean {
    return !this.unknownProgram && (this.selectedProgram === "blastn" || this.selectedProgram === "megablast");
  }

  private renderResultsFooter(): void {
    const topHit = this.findTopHit();
    let primaryBtnEl: HTMLButtonElement | null = null;
    const footerSetting = new Setting(this.contentEl);
    // "Add N hits to MSA" CTA sits to the LEFT of the
    // existing "Import top hit" CTA so it's the secondary action when the
    // user hasn't checked anything (disabled, "Add to MSA") and the primary
    // action when ≥1 row is checked (enabled, "Add N hits to MSA"). Sending
    // several hits to the MSA Builder is a single click.
    footerSetting.addButton((btn) => {
      btn
        .setButtonText("Add to MSA")
        .onClick(() => {
          void this.openMsaBuilderFromSelection();
        });
      this.addToMsaBtnEl = btn.buttonEl;
      btn.buttonEl.addClass("molbio-blast-add-to-msa-btn");
      btn.buttonEl.setAttribute(
        "aria-label",
        "Add selected hits to MSA Builder",
      );
    });
    // Initial state: 0 selected → button disabled, label is "Add to MSA".
    this.updateAddToMsaButton();

    footerSetting.addButton((btn) => {
      btn
        .setButtonText("Import top hit")
        .setCta()
        .onClick(() => {
          if (!topHit) return;
          this.openImportForAccession(topHit);
        });
      primaryBtnEl = btn.buttonEl;
      if (topHit) {
        primaryBtnEl.setAttribute(
          "aria-label",
          `Import top hit ${topHit.subjectAccession} to vault`,
        );
      } else {
        primaryBtnEl.disabled = true;
        primaryBtnEl.setAttribute("aria-label", "No BLAST hits available to import");
        primaryBtnEl.setAttribute("aria-disabled", "true");
      }
      if (this.proteinHits) setButtonDisabledReason(primaryBtnEl, true, PROTEIN_IMPORT_REFUSAL);
    });
    // Pre-focus the primary CTA. When no top hit exists the button is
    // disabled but still the correct focus target — the top-right X is
    // available for dismiss.
    this.pendingFocus = primaryBtnEl ?? null;
  }

  /**
   * refresh the "Add N hits to MSA" button text + enabled
   * state to reflect the current selection count. Called on every per-row
   * checkbox toggle and on the select-all checkbox toggle.
   */
  private updateAddToMsaButton(): void {
    const btn = this.addToMsaBtnEl;
    if (!btn) return;
    if (!this.dnaHits) {
      setButtonDisabledReason(btn, true, DNA_MSA_ONLY);
      return;
    }
    const count = this.selectedHits.size;
    if (count === 0) {
      btn.setText("Add to MSA");
      btn.disabled = true;
      btn.setAttribute("aria-disabled", "true");
      btn.dataset.disabledReason = "Check one or more hits to enable Add to MSA";
      btn.setAttribute(
        "aria-label",
        "Add selected hits to MSA Builder. Check one or more hits to enable.",
      );
    } else {
      btn.setText(`Add ${count} hit${count === 1 ? "" : "s"} to MSA`);
      btn.disabled = false;
      btn.removeAttribute("aria-disabled");
      delete btn.dataset.disabledReason;
      btn.setAttribute(
        "aria-label",
        `Send ${count} selected hit${count === 1 ? "" : "s"} to MSA Builder`,
      );
    }
  }

  /**
   * Mutate `this.selectedHits` for one accession. Pure
   * state-keeping — re-render side effects are owned by the caller so we can
   * batch them (e.g. select-all toggles N rows but only updates the footer
   * + select-all-indeterminate once at the end).
   */
  private toggleHitSelection(accession: string, selected: boolean): void {
    if (selected) {
      this.selectedHits.add(accession);
    } else {
      this.selectedHits.delete(accession);
    }
  }

  /**
   * keep the header select-all checkbox in lockstep with
   * the per-row state — checked when ALL rows checked, indeterminate when
   * SOME (but not all) rows checked, unchecked when NO rows checked.
   */
  private syncSelectAllCheckbox(
    selectAll: HTMLInputElement | null,
    rowCheckboxes: HTMLInputElement[],
  ): void {
    if (!selectAll) return;
    const total = rowCheckboxes.length;
    if (total === 0) {
      selectAll.checked = false;
      selectAll.indeterminate = false;
      return;
    }
    let checkedCount = 0;
    for (const cb of rowCheckboxes) {
      if (cb.checked) checkedCount++;
    }
    selectAll.checked = checkedCount === total;
    selectAll.indeterminate = checkedCount > 0 && checkedCount < total;
  }

  /**
   * convert the currently-selected BLAST hits into
   * ParsedSequence rows and hand them off to MSA Builder via the existing
   * `openMsaBuilderModal` factory. Mirrors {@link openImportForAccession}'s
   * pattern of closing the BLAST modal before opening the target — the user
   * doesn't end up with two stacked modals.
   *
   * Dynamic import of `msa-builder-modal` matches the pattern in
   * `msa-selection-mode.ts` — keeps the BLAST modal bundle from pulling
   * in the entire MSA Builder dependency graph (vault picker, inventory
   * picker, MolBioModal frame) up front.
   */
  private async openMsaBuilderFromSelection(): Promise<void> {
    if (!this.dnaHits) {
      notify.warn(DNA_MSA_ONLY);
      return;
    }
    if (this.selectedHits.size === 0) {
      notify.warn("Check one or more hits to add to MSA.");
      return;
    }
    const selectedHits = this.hits.filter((h) =>
      this.selectedHits.has(h.subjectAccession),
    );
    if (selectedHits.length === 0) {
      notify.warn("No matching hits found for the current selection.");
      return;
    }
    const items = blastHitsToMsaBuilderItems(selectedHits);
    // Defensive: if every selected hit had a zero-length stripped sequence
    // (alignment data was missing for all of them), abort before opening MSA
    // Builder with an empty payload. This is theoretically unreachable today
    // because BLAST results from NCBI XML2 always include hseq, but the
    // guard makes the bridge robust to future result-shape regressions.
    if (items.length === 0) {
      notify.warn("Selected hits have no alignment data to send to MSA.");
      return;
    }
    this.close();
    try {
      const mod = await import("./msa-builder-modal");
      mod.openMsaBuilderModal(this.app, items);
    } catch (err) {
      notify.error("Open MSA Builder", err);
    }
  }

  /** Lowest-E-value hit, or null when the modal has no hits. */
  private findTopHit(): BlastHit | null {
    if (this.hits.length === 0) return null;
    return this.hits.reduce((best, hit) =>
      hit.evalue < best.evalue ? hit : best,
    );
  }

  private renderError(): void {
    const { contentEl } = this;

    // RID-recovery flow — surfaces the RID with a copy button so the
    // user can save it for later resume. This is NOT a failure (the BLAST job
    // is still queued at NCBI), so we use role="status" + aria-live="polite"
    // instead of role="alert" which would interrupt the SR queue.
    if (this.ridRecoveryActive && this.rid) {
      const panel = contentEl.createDiv({
        cls: "molbio-blast-rid-recovery",
        attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
      });
      panel.createEl("h3", {
        cls: "molbio-blast-rid-recovery-heading",
        text: "BLAST paused — RID saved",
      });
      panel.createEl("p", {
        cls: "molbio-blast-rid-recovery-desc",
        text: this.errorMessage,
      });

      const ridRow = panel.createDiv({ cls: "molbio-blast-rid-recovery-row" });
      ridRow.createSpan({
        cls: "molbio-blast-rid-recovery-label",
        text: "RID:",
      });
      ridRow.createEl("code", {
        cls: "molbio-blast-rid-recovery-code",
        text: this.rid,
      });
      const copyBtn = ridRow.createEl("button", {
        cls: "molbio-action-btn molbio-blast-rid-recovery-copy",
        text: "Copy RID",
        attr: { type: "button", "aria-label": `Copy BLAST RID ${this.rid}` },
      });
      copyBtn.addEventListener("click", () => {
        if (!this.rid) return;
        const rid = this.rid;
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            void navigator.clipboard.writeText(rid).then(() => {
              if (this.srStatusEl) {
                this.srStatusEl.setText(`RID ${rid} copied.`);
              }
              notify.ok(`RID ${rid} copied.`);
            });
            return;
          }
        } catch {
          // fall through to manual notice
        }
        notify.ok(`RID: ${rid}`);
      });

      panel.createEl("p", {
        cls: "molbio-blast-rid-recovery-hint",
        text:
          'To resume later, run the palette command "MolBio: Analyze: Resume a BLAST search…" ' +
          "and paste your RID. NCBI keeps results available for 24-36 hours after submission.",
      });

      let resumeBtnEl: HTMLButtonElement | null = null;
      new Setting(contentEl)
        .addButton((btn) => {
          btn.setButtonText("Close").onClick(() => {
            this.close();
          });
        })
        .addButton((btn) => {
          btn
            .setButtonText("Resume now")
            .setCta()
            .onClick(() => {
              // Resume polling against the same RID immediately without
              // closing. Re-prime cancelled + restart timer + jump back to
              // the waiting phase. The user reads the recovery screen,
              // realizes NCBI might just need a moment, and tries again.
              this.cancelled = false;
              this.ridRecoveryActive = false;
              this.softWarnActive = false;
              this.errorMessage = "";
              this.startTime = Date.now();
              this.estimateFrom = 0;
              this.elapsed = 0;
              this.keepWaitingExtensions = 0;
              this.phase = "waiting";
              this.render();
              this.startPollLoop();
            });
          resumeBtnEl = btn.buttonEl;
        });
      this.pendingFocus = resumeBtnEl;
      return;
    }

    // server-side FAILED branch. NCBI rejected
    // the job (malformed query, refused database, internal error). Surface
    // the RID with a copy button so the user can quote it when contacting
    // NCBI. role="alert" + aria-live="assertive" because this IS a failure
    // requiring user action — distinct from the polite RID-recovery panel
    // which fires on transient UNKNOWN.
    if (this.failedStatusActive) {
      const panel = contentEl.createDiv({
        cls: "molbio-blast-error molbio-blast-failed-status",
        attr: { role: "alert", "aria-live": "assertive", "aria-atomic": "true" },
      });
      panel.createEl("h3", {
        cls: "molbio-blast-failed-heading",
        text: "BLAST job failed at NCBI",
      });
      panel.createEl("p", {
        cls: "molbio-blast-failed-desc",
        text: this.errorMessage,
      });

      // Surface the RID with a copy button so the user can quote it when
      // contacting NCBI support. The RID is always present at this point
      // because FAILED can only be returned in response to a poll, which
      // requires a valid RID to have been issued by submitBlast first.
      if (this.rid) {
        const ridRow = panel.createDiv({ cls: "molbio-blast-failed-rid-row" });
        ridRow.createSpan({
          cls: "molbio-blast-failed-rid-label",
          text: "RID:",
        });
        ridRow.createEl("code", {
          cls: "molbio-blast-failed-rid-code",
          text: this.rid,
        });
        const copyBtn = ridRow.createEl("button", {
          cls: "molbio-action-btn molbio-blast-failed-rid-copy",
          text: "Copy RID",
          attr: { type: "button", "aria-label": `Copy BLAST RID ${this.rid}` },
        });
        copyBtn.addEventListener("click", () => {
          if (!this.rid) return;
          const rid = this.rid;
          try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
              void navigator.clipboard.writeText(rid).then(() => {
                if (this.srStatusEl) {
                  this.srStatusEl.setText(`RID ${rid} copied.`);
                }
                notify.ok(`RID ${rid} copied.`);
              });
              return;
            }
          } catch {
            // fall through to manual notice
          }
          notify.ok(`RID: ${rid}`);
        });
      }

      let retryBtnEl: HTMLButtonElement | null = null;
      new Setting(contentEl).addButton((btn) => {
        btn
          .setButtonText("Retry with new settings")
          .setCta()
          .onClick(() => {
            this.cancelled = false;
            this.clearPollTimer();
            this.failedStatusActive = false;
            this.errorMessage = "";
            this.phase = "consent";
            this.render();
          });
        retryBtnEl = btn.buttonEl;
      });
      this.pendingFocus = retryBtnEl;
      return;
    }

    // role="alert" so the failure interrupts the SR queue immediately — it
    // requires user action (Retry / Close), unlike the polite status during
    // submit / waiting which is just informational.
    contentEl.createEl("p", {
      cls: "molbio-blast-error",
      text: `BLAST failed: ${this.errorMessage}`,
      attr: { role: "alert", "aria-live": "assertive" },
    });

    // Single primary "Retry" CTA, no redundant footer Close
    // (top-right X handles dismiss).
    let retryBtnEl: HTMLButtonElement | null = null;
    new Setting(contentEl).addButton((btn) => {
      btn
        .setButtonText("Retry")
        .setCta()
        .onClick(() => {
          this.cancelled = false;
          this.clearPollTimer();
          this.startTime = Date.now();
          void this.runSubmit();
        });
      retryBtnEl = btn.buttonEl;
    });
    this.pendingFocus = retryBtnEl;
  }

  private renderCancelButton(): void {
    // Cancel aborts the in-flight BLAST request (submit poll, or
    // results fetch) and returns to the consent phase so the user can
    // re-submit without re-opening the modal. The pattern mirrors the MSA
    // modal: abort without closing so re-runs don't lose the BLAST modal stack.
    //
    // The handler must not reset `this.cancelled = false` synchronously: the
    // in-flight `await pollBlastStatus(...)` / `await fetchBlastXml2(...)`
    // promise might not have resolved yet. When it did, its
    // `if (this.cancelled) return` guard would be false and the callback
    // would write to state (set phase, update hits, etc.) on a cancelled
    // modal. Instead keep `this.cancelled = true` for the duration of any
    // in-flight request — `runCancelAndReset` re-arms the AbortController +
    // transport synchronously but waits for `pollInFlight` to fall to false
    // before flipping `this.cancelled` back to false. If nothing is in
    // flight we re-arm immediately on the next microtask. The RID is
    // preserved when NCBI returned one during a cancelled submit so we
    // can route through to RID-recovery instead of dropping it on the
    // floor.
    //
    // No redundant footer Close: the top-right X is the universal dismiss
    // affordance and a paired footer Close duplicates it. Cancel here is
    // a workflow action (abort in-flight job, return to consent), not a
    // dismiss.
    let cancelBtnEl: HTMLButtonElement | null = null;
    new Setting(this.contentEl)
      .addButton((btn) => {
        btn.setButtonText("Cancel").onClick(() => {
          this.runCancelAndReset();
        });
        cancelBtnEl = btn.buttonEl;
      });
    this.pendingFocus = cancelBtnEl;
  }

  /**
   * Cancel + reset orchestration that closes the
   * race window between the click handler and any in-flight
   * `pollBlastStatus()` / `fetchBlastXml2()` resolve.
   *
   * The race: if the click handler set `this.cancelled = true`, aborted,
   * then *immediately* set `this.cancelled = false` and re-rendered, a
   * poll's `await transport.get(...)` that had already passed its abort
   * point (or a fetch that had cached the response) would resume, observe
   * `cancelled === false`, and mutate state on a cancelled modal — setting
   * phase, hits, or routing to error inappropriately.
   *
   * The approach:
   *   1. Set `cancelled = true` synchronously so the next in-flight
   *      guard check returns immediately.
   *   2. Abort the controller + swap in a fresh one so the next Submit
   *      isn't born already-aborted.
   *   3. If polling was already mid-flight AND NCBI gave us an RID,
   *      preserve it via the RID-recovery panel (the user can resume
   *      later via the palette command) rather than dropping it.
   *   4. Schedule the `cancelled = false` flip to a microtask AFTER
   *      pollInFlight is false. If nothing's in flight, this is just
   *      the next microtask. Otherwise we wait one tick per check until
   *      the in-flight resolves.
   */
  private runCancelAndReset(): void {
    const hadRid = !!this.rid;
    const wasWaitingPhase = this.phase === "waiting";
    this.cancelled = true;
    this.clearPollTimer();
    this.stopElapsedTicker();
    this.abortController.abort();
    // Re-prime the controller + transport synchronously so the next
    // Submit isn't born already-aborted. The transport binds the signal
    // at creation time (constructor) so we have to swap both.
    this.abortController = new AbortController();
    this.transport = this.makeTransport();
    // If we already had an RID (cancel during waiting
    // phase) preserve it via the RID-recovery panel. The user can resume
    // later via the palette command rather than re-submitting and burning
    // NCBI queue time, as in the soft-warn → recovery path.
    if (hadRid && wasWaitingPhase) {
      // Defer the cancelled-reset until pollInFlight clears, then route
      // to the recovery screen.
      this.afterPollInFlightSettled(() => {
        if (!this.rid) return; // RID was cleared by something else; bail.
        this.cancelled = false;
        this.enterTimeoutRecovery(
          `Polling cancelled. Your RID is preserved below — resume any ` +
            `time via the palette: "MolBio: Analyze: Resume a BLAST search…".`,
        );
      });
      return;
    }
    // Otherwise (cancel during submit, or no RID yet) reset to the
    // consent phase. Same wait-for-in-flight pattern so we don't race a
    // submit response that's already past its abort point.
    this.afterPollInFlightSettled(() => {
      this.cancelled = false;
      this.phase = "consent";
      this.rid = "";
      this.hits = [];
      this.elapsed = 0;
      this.cachedAt = null;
      this.errorMessage = "";
      this.failedStatusActive = false;
      // Cancel-then-re-submit wipes the previous
      // selection — old accessions no longer match the new result set.
      this.selectedHits.clear();
      this.render();
    });
  }

  /**
   * defer `fn` until `this.pollInFlight` is false. Used by
   * `runCancelAndReset` to ensure the cancelled=false flip + state reset
   * happens AFTER any in-flight `pollBlastStatus()` / `fetchBlastXml2()`
   * has resolved and its `if (this.cancelled) return` guard has fired.
   *
   * Implementation: if nothing's in flight, run on the next microtask.
   * Otherwise poll every 25ms for up to ~3s (12 ticks). That's a generous
   * upper bound — the in-flight request will either resolve or its abort
   * will fire, in both cases the `finally` block flips
   * `this.pollInFlight = false` and we proceed.
   */
  private afterPollInFlightSettled(fn: () => void): void {
    if (!this.pollInFlight) {
      // No in-flight request — flip + reset on the next microtask. We
      // still defer (rather than call inline) so any micro-tasks queued
      // by the cancel-click handler have a chance to settle first.
      queueMicrotask(fn);
      return;
    }
    let attempts = 0;
    const MAX_ATTEMPTS = 12; // ~300ms total — well under user-perception threshold
    const tick = (): void => {
      if (!this.pollInFlight || attempts >= MAX_ATTEMPTS) {
        fn();
        return;
      }
      attempts += 1;
      window.setTimeout(tick, 25);
    };
    window.setTimeout(tick, 25);
  }

  /**
   * Open ImportAccessionModal pre-filled with the hit's accession. The user
   * can still review/correct the accession before fetching — we pre-fill
   * rather than auto-fetch on purpose so accidental clicks don't fire off
   * an NCBI request and create a vault note.
   *
   * Also thread the BLAST query context (queryName, E-value, %
   * identity, bit score) into the import modal so the created plasmid note
   * carries `molbio-blast-*` provenance frontmatter. The BLAST modal closes
   * after handoff so the user doesn't end up with two stacked modals — this
   * mirrors the digest/ligation/Golden-Gate handoff pattern
   * where the source modal closes before the target opens.
   */
  private openImportForAccession(hit: BlastHit): void {
    if (this.proteinHits) {
      notify.warn(PROTEIN_IMPORT_REFUSAL);
      return;
    }
    const queryName = this.blastOpts.queryName ?? "sequence";
    this.close();
    new ImportAccessionModal({
      app: this.app,
      initialAccession: hit.subjectAccession,
      sourceContext: {
        kind: "blast-hit",
        queryName,
        sourceAccession: hit.subjectAccession,
        sourceTitle: hit.subjectTitle,
        eValue: hit.evalue,
        percentIdentity: hit.percentIdentity,
        bitScore: hit.bitScore,
      },
    }).open();
  }

  private pluginSettings(): BlastPreferencePlugin | undefined {
    return getMolBioPlugin<BlastPreferencePlugin>(
      (this.app as App & { plugins?: { plugins?: Record<string, BlastPreferencePlugin> } }).plugins?.plugins,
    );
  }

  private shouldSkipPrivacyPrompt(): boolean {
    return readDevicePreference(this.app, "blast-skip-privacy") === "1";
  }

  private async setSkipPrivacyPrompt(value: boolean): Promise<void> {
    if (!writeDevicePreference(this.app, "blast-skip-privacy", value ? "1" : "0")) return;
    const plugin = this.pluginSettings();
    if (!plugin?.settings) return;
    plugin.settings.blastSkipPrivacyPrompt = value;
    try {
      await plugin.saveSettings?.();
    } catch {
      notify.warn("Could not save BLAST privacy preference.");
    }
  }

  private copyAccession(accession: string): void {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(accession)
        .then(() => {
          notify.copied(accession);
          // Also announce inside the modal's SR region so users who
          // suppress Notices still hear the confirmation.
          this.announceSr(`Copied accession ${accession}`);
        })
        .catch(() => {
          notify.copyFailed("manual");
          this.announceSr("Copy failed");
        });
    } else {
      notify.copyFailed("no-api");
      this.announceSr("Clipboard API not available");
    }
  }

  /**
   * Update the modal-local SR-only status region. Clearing + re-setting on a
   * microtask is what makes screen readers re-announce identical text — without
   * the clear, "Copied accession NM_001234" twice in a row goes silent.
   */
  private announceSr(text: string): void {
    const el = this.srStatusEl;
    if (!el) return;
    el.setText("");
    window.setTimeout(() => {
      if (!el.isConnected) return;
      el.setText(text);
    }, 50);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function truncateDescription(s: string, maxLen = 60): string {
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "\u2026" : s;
}

/**
 * Strip whitespace, line breaks, and FASTA header
 * lines (starting with ">") from a pasted sequence. Returns the bare residue
 * string the way NCBI expects on the `QUERY` parameter — without the leading
 * `>` definition line and without internal whitespace.
 *
 * If the clipboard contains a multi-FASTA blob we keep only the first record's
 * sequence (header → next header / EOF). The user can dismiss and retry with
 * a single-record paste if that's not what they wanted.
 */
// Exported for tests.
export function sanitizeSequenceForBlast(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  // FASTA path: keep only the first record body.
  if (trimmed.startsWith(">")) {
    const lines = trimmed.split(/\r?\n/);
    const body: string[] = [];
    let inFirstRecord = false;
    let sawHeader = false;
    for (const line of lines) {
      if (line.startsWith(">")) {
        if (sawHeader) break; // second record \u2014 stop.
        sawHeader = true;
        inFirstRecord = true;
        continue;
      }
      if (inFirstRecord) body.push(line);
    }
    return body.join("").replace(/\s+/g, "");
  }
  return trimmed.replace(/\s+/g, "");
}

// Exported for tests.
export function rawClipboardLooksProse(raw: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  // Inline commas, double-quotes, apostrophes used as quotes, ellipses, or
  // a period sandwiched between letters are all prose tells. We're
  // intentionally conservative — even one such marker is enough to suppress
  // the auto-paste offer.
  if (/[,"]/.test(trimmed)) return true;
  if (/[A-Za-z]'[A-Za-z]/.test(trimmed)) return true;
  if (/[A-Za-z]\.[A-Za-z]/.test(trimmed)) return true;
  if (/\?/.test(trimmed)) return true;
  return false;
}

/**
 * Convert BLAST hits to MSA Builder input rows. Pure function (no Obsidian
 * deps, no DOM) so it can be tested directly against canned `BlastHit`
 * fixtures.
 *
 *   - `name`        = `subjectAccession` (always present) — keeps row labels
 *                     short and parseable. Description goes into `sourceLabel`
 *                     so it survives the MSA Builder's read-list UI without
 *                     truncating the badge.
 *   - `sequence`    = `alignment.hseq` with gaps (`-`) stripped, uppercased.
 *                     This is the hit's aligned residue string from BLAST —
 *                     using it directly avoids a round-trip through GenBank
 *                     fetch. If the alignment is missing (defensive),
 *                     the hit is skipped (zero-length sequences would never
 *                     participate in an alignment anyway).
 *   - `quality`     = empty — BLAST results have no Phred quality.
 *   - `type`        = "FASTA" — closest fit; the alignment block reads as a
 *                     FASTA-shaped string. (`AB1` would suggest chromatogram
 *                     data which we don't have; `inventory` would suggest a
 *                     vault picker source which is misleading.)
 *   - `sourceLabel` = `BLAST hit: <accession>` plus the description when
 *                     present, so the row reads "BLAST hit: NM_001234.5 —
 *                     Homo sapiens beta actin (ACTB), mRNA" in the read list.
 *
 * The helper is exported so tests can verify the transformation contract
 * without needing a full modal stack. It also documents the initialItems
 * contract for openMsaBuilderModal.
 */
export function blastHitsToMsaBuilderItems(
  hits: ReadonlyArray<BlastHit>,
): ParsedSequence[] {
  const items: ParsedSequence[] = [];
  for (const hit of hits) {
    const alignment = hit.alignment;
    if (!alignment) continue;
    // Strip alignment gaps (`-`) and any incidental whitespace, then uppercase
    // to match the convention enforced by inventoryPickToMsaRead + parseFasta.
    const sequence = alignment.hseq.replace(/-/g, "").replace(/\s+/g, "").toUpperCase();
    if (sequence.length === 0) continue;
    const accession = hit.subjectAccession || "BLAST hit";
    const description = (hit.subjectTitle ?? "").trim();
    const sourceLabel = description.length > 0
      ? `BLAST hit: ${accession} — ${description}`
      : `BLAST hit: ${accession}`;
    items.push({
      name: accession,
      sequence,
      quality: [],
      type: "FASTA",
      sourceLabel,
    });
  }
  return items;
}

// Exported for tests.
export function looksLikeSequence(sanitized: string): "nucleotide" | "protein" | null {
  if (sanitized.length < 16) return null;
  const NT_RE = /^[acgtunACGTUN]+$/;
  if (NT_RE.test(sanitized)) return "nucleotide";
  // Protein heuristic: \u226585% IUPAC amino acid letters (20 canonical + B/J/Z/X/U/O).
  const AA_RE = /[ACDEFGHIKLMNPQRSTVWYBJZXUO]/gi;
  const matches = sanitized.match(AA_RE);
  const ratio = matches ? matches.length / sanitized.length : 0;
  if (ratio >= 0.85) {
    // Check that it's not just nucleotide letters in disguise \u2014 if every char
    // is in ACGT/U/N we still classify as nucleotide above. Here we know there
    // was at least one non-NT letter so this is a protein candidate.
    return "protein";
  }
  return null;
}

function formatBlastError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (
    lower.includes("failed to fetch") ||
    lower.includes("network") ||
    lower.includes("econnrefused") ||
    lower.includes("timed out")
  ) {
    return `Could not reach NCBI BLAST. Check your internet connection or retry later. (${msg})`;
  }
  if (lower.includes("rid")) {
    return `NCBI BLAST did not accept the submission: ${msg}`;
  }
  return `NCBI BLAST error: ${msg}`;
}

/**
 * tiny RID-input prompt for the
 * `molbio:blast-resume-rid` palette command. The user pastes an NCBI RID
 * (alphanumeric ~10-12 chars) and clicks Resume; we open BlastResultsModal
 * with `initialRid` set so the modal skips consent/submit and polls the
 * existing job directly.
 *
 * Kept inside this module so the palette command's lazy import only has to
 * pull in one file and the RID validation regex lives next to the BLAST
 * submit/poll code it mirrors.
 */
export interface BlastResumeRidPromptOptions {
  app: App;
  /**
   * Optional initial value (e.g. when the user copied an RID earlier in the
   * session and the palette command pre-fills from clipboard).
   */
  initialRid?: string;
  /**
   * Callback fired when the user clicks Resume on a valid RID. The caller
   * (main.ts palette command) opens the real BlastResultsModal with
   * initialRid: rid.
   */
  onResume: (rid: string) => void;
}

/**
 * NCBI RIDs are uppercase-alphanumeric, typically 10-12 chars.
 * Accept 6-32 chars to give a bit of slack for any future format changes
 * (we don't want to lock users out of resuming a real job because the regex
 * is too tight). Lowercase is normalised to uppercase before validation.
 */
export function looksLikeBlastRid(input: string): boolean {
  const trimmed = (input ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{6,32}$/.test(trimmed);
}

export class BlastResumeRidPrompt extends MolBioModal {
  private readonly promptOpts: BlastResumeRidPromptOptions;
  private inputValue: string;
  private inputEl: HTMLInputElement | null = null;
  private resumeBtnEl: HTMLButtonElement | null = null;
  private errorEl: HTMLElement | null = null;

  constructor(opts: BlastResumeRidPromptOptions) {
    super(opts.app, { title: "Resume BLAST by RID" });
    this.promptOpts = opts;
    this.inputValue = (opts.initialRid ?? "").trim().toUpperCase();
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-blast-resume-rid-modal");

    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text:
        "Paste the NCBI BLAST Request ID (RID) you saved earlier. We'll poll " +
        "NCBI for the result and open the BLAST modal directly into the " +
        "waiting/results view — no new job is submitted.",
    });

    this.inputEl = contentEl.createEl("input", {
      cls: "molbio-blast-resume-rid-input",
      attr: {
        type: "text",
        placeholder: "e.g. A1B2C3D4567",
        "aria-label": "BLAST RID",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
      },
    }) as HTMLInputElement;
    if (this.inputValue) {
      this.inputEl.value = this.inputValue;
    }
    this.inputEl.addEventListener("input", () => {
      this.inputValue = (this.inputEl?.value ?? "").trim().toUpperCase();
      this.updateButtonState();
      this.clearError();
    });
    this.inputEl.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        this.handleResume();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.handleResume();
      }
    });

    this.errorEl = contentEl.createDiv({
      cls: "molbio-blast-resume-rid-error",
      attr: { role: "alert", "aria-live": "polite" },
    });
    this.errorEl.hide();

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText("Close").onClick(() => this.close());
      })
      .addButton((btn) => {
        this.resumeBtnEl = btn
          .setButtonText("Resume")
          .setCta()
          .onClick(() => this.handleResume()).buttonEl;
        this.updateButtonState();
      });

    // Focus the input on open so the user can paste immediately.
    window.requestAnimationFrame(() => {
      if (this.inputEl && this.inputEl.isConnected) {
        this.inputEl.focus({ preventScroll: true });
        this.inputEl.select();
      }
    });
  }

  private updateButtonState(): void {
    if (!this.resumeBtnEl) return;
    const valid = looksLikeBlastRid(this.inputValue);
    this.resumeBtnEl.toggleAttribute("disabled", !valid);
  }

  private clearError(): void {
    if (!this.errorEl) return;
    this.errorEl.hide();
    this.errorEl.setText("");
  }

  private showError(msg: string): void {
    if (!this.errorEl) return;
    this.errorEl.style.removeProperty("display");
    this.errorEl.setText(msg);
  }

  private handleResume(): void {
    const rid = this.inputValue.trim().toUpperCase();
    if (!looksLikeBlastRid(rid)) {
      this.showError(
        "RID format looks invalid. NCBI RIDs are typically 10-12 uppercase " +
          "letters and digits (e.g. A1B2C3D4567). Check your saved RID and try again.",
      );
      return;
    }
    // Fire the callback BEFORE closing — the caller opens the BLAST modal
    // immediately so the user goes straight from this prompt into the
    // polling view without a flicker of empty workspace.
    try {
      this.promptOpts.onResume(rid);
    } finally {
      this.close();
    }
  }
}

function renderAlignmentBlock(alignment: BlastAlignment, container: HTMLElement): void {
  const blocks = chunkAlignment(alignment.qseq, alignment.hseq, alignment.midline, 60);
  for (const block of blocks) {
    const blockEl = container.createDiv("molbio-blast-alignment-block");
    blockEl.createDiv({ cls: "molbio-blast-q", text: "Query: " + block.q });
    blockEl.createDiv({ cls: "molbio-blast-m", text: "       " + block.m });
    blockEl.createDiv({ cls: "molbio-blast-h", text: "Sbjct: " + block.h });
  }
  if (alignment.hspLength > 0) {
    container.createDiv({
      cls: "molbio-blast-stats",
      text: `Identities: ${alignment.hspIdentities}/${alignment.hspLength} (${((alignment.hspIdentities / alignment.hspLength) * 100).toFixed(1)}%)`,
    });
  }
}
