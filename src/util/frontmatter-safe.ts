/**
 * frontmatter-safe.ts — Mid-air collision detection for processFrontMatter.
 *
 * Background
 * ----------
 * `app.fileManager.processFrontMatter` is atomic with respect to Obsidian's
 * own writes — it serializes inside Obsidian's vault layer. However it does
 * NOT compare against `file.stat.mtime` to detect external rewrites between
 * the moment a caller decided to mutate and the moment processFrontMatter
 * actually writes. If a foreign tool (Obsidian Sync, iCloud, an external
 * editor) rewrites the file in between, our mutator silently overwrites
 * that foreign change with no signal to the caller.
 *
 * This module wraps the source-preserving `Vault.process` API with an
 * optimistic-locking gate. Callers snapshot the mtime at the moment the
 * user's intent crystallized (typically modal open or button click), then
 * pass it as `opts.expectedMtime`. The helper captures a source revision and
 * compares both mtime and source bytes inside the Vault transaction before
 * applying the frontmatter patch. A mismatch throws
 * `SafeProcessConflictError` so the caller can ask the user to retry.
 *
 * The mtime remains part of the public conflict diagnostic and preserves
 * existing call-site snapshots. The source hash closes the interval between
 * the caller's check and the write callback; no metadata-cache projection is
 * used for the mutation.
 */

import type { App, TFile } from "obsidian";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { atomicProcessVaultText, mutateSourceFrontmatter } from "./source-frontmatter";

export interface SafeProcessOptions {
  /**
   * The mtime the caller observed before they decided to modify. Used to
   * detect external rewrites. Pass `file.stat.mtime` you read just before
   * the user's intent crystallized (typically modal open or button click).
   *
   * When omitted, expectedRevision can still protect the reviewed source.
   * Callers without either snapshot retain the existing unguarded behavior.
   */
  expectedMtime?: number;
  /** Exact source reviewed by the caller, captured before any review delay. */
  expectedRevision?: VaultRevision;
  /** Check the caller's reviewed in-memory state inside the source transaction. */
  assertCurrent?: () => void;
  /** An opt-in synchronous check immediately before atomic replacement. */
  beforeCommit?: () => void;
  /**
   * What to do on mtime mismatch:
   * - "throw" (default): throw SafeProcessConflictError so the caller can
   *   surface a UI ("File changed externally — retry?").
   * - "force": proceed anyway (caller knows it's safe — e.g. the foreign
   *   change is one this plugin just made via a sibling write).
   */
  onConflict?: "throw" | "force";
}

/**
 * Thrown by `safeProcessFrontMatter` when the file's mtime or exact source
 * differs from the caller-supplied snapshot. Carries the file and both
 * mtimes so the caller can render a meaningful prompt.
 */
export class SafeProcessConflictError extends Error {
  constructor(
    public readonly file: TFile,
    public readonly expectedMtime: number,
    public readonly actualMtime: number,
  ) {
    super(
      `Frontmatter conflict on ${file.path}: source or mtime changed (expected mtime ${expectedMtime}, found ${actualMtime})`,
    );
    this.name = "SafeProcessConflictError";
  }
}

/**
 * Apply a preservation-aware frontmatter patch through `Vault.process` with
 * optional source conflict detection. When `opts.expectedMtime` is supplied
 * and the file changed since the source snapshot, throws
 * SafeProcessConflictError (default) or proceeds anyway ("force").
 *
 * The mutator receives the same parsed-frontmatter object that
 * processFrontMatter would pass through directly, so existing callers can
 * migrate by swapping `app.fileManager.processFrontMatter(file, fn)` for
 * `safeProcessFrontMatter(app, file, fn, { expectedMtime })`.
 *
 * Resolves to the exact source the atomic writer committed (the unchanged
 * source when the patch changed nothing), or undefined on the legacy
 * processFrontMatter path, which reports no source.
 */
export async function safeProcessFrontMatter(
  app: App,
  file: TFile,
  mutator: (frontmatter: Record<string, unknown>) => void,
  opts?: SafeProcessOptions,
): Promise<string | undefined> {
  const expectedMtime = opts?.expectedMtime;
  const onConflict = opts?.onConflict ?? "throw";
  const currentMtime = file.stat.mtime;
  if (
    expectedMtime != null
    && currentMtime !== expectedMtime
    && onConflict === "throw"
  ) {
    throw new SafeProcessConflictError(file, expectedMtime, currentMtime);
  }

  // Capture one source revision before entering the atomic source replacement
  // so an expected mtime snapshot also protects the interval between the
  // caller's check and the write callback. The callback compares that
  // revision immediately before applying a preservation-aware patch.
  if (typeof app.vault?.process === "function") {
    let expectedSourceRevision = opts?.expectedRevision;
    if (expectedMtime != null && expectedSourceRevision == null) {
      const vault = app.vault as typeof app.vault & {
        read?: (target: TFile) => Promise<string>;
        cachedRead?: (target: TFile) => Promise<string>;
      };
      const source = typeof vault.read === "function"
        ? await vault.read(file)
        : typeof vault.cachedRead === "function"
          ? await vault.cachedRead(file)
          : null;
      if (source == null) {
        throw new Error(`Authoritative source unavailable for ${file.path}; refusing frontmatter write.`);
      }
      expectedSourceRevision = computeVaultRevision(source);
    }

    return atomicProcessVaultText(app, file, (source) => {
      if ((expectedMtime != null || expectedSourceRevision != null) && onConflict === "throw") {
        const liveMtime = file.stat.mtime;
        const liveRevision = computeVaultRevision(source);
        if (
          (expectedMtime != null && liveMtime !== expectedMtime)
          || (expectedSourceRevision != null && liveRevision !== expectedSourceRevision)
        ) {
          throw new SafeProcessConflictError(file, expectedMtime ?? currentMtime, liveMtime);
        }
      }
      opts?.assertCurrent?.();
      return mutateSourceFrontmatter(source, mutator);
    }, opts?.beforeCommit ? { beforeCommit: opts.beforeCommit } : undefined);
  }

  // Compatibility for the minimal adapters used by older integrations.
  // Obsidian's Vault path above is the only path with an exact source CAS.
  if (opts?.expectedRevision != null) {
    throw new Error(`Atomic source revision checks unavailable for ${file.path}; refusing frontmatter write.`);
  }
  opts?.assertCurrent?.();
  await app.fileManager.processFrontMatter(file, mutator);
  return undefined;
}
