/**
 * form-draft.ts — TransientFormDraft helper.
 *
 * Persists in-progress wizard / modal form state to `localStorage`
 * (per-vault) and offers a banner on next open to restore it. Survives
 * accidental Esc-close and Cmd-Q, which would otherwise silently drop
 * typed input.
 *
 * Check expiry on read and periodically when another form in this vault
 * opens. No background timer or vault-wide draft history is required.
 *
 * Pattern (per modal):
 *   1. Build a `FormDraftStorage<T>` keyed per logical context (e.g.
 *      per-plasmid for PCR, per-plasmid-or-stable-id for Gibson).
 *   2. Wire `debouncedSave(draft)` to every meaningful input.
 *   3. On `onOpen()`, call `storage.load()` and render a restore banner
 *      if a draft exists. Restore = apply + clear, Discard = clear only.
 *   4. On successful Run / Save / Create, call
 *      `cancelAndClearDraft(storage, writer)` so a pending timer cannot
 *      recreate the completed form.
 *   5. On modal close WITHOUT save, call `writer.flush()` so the latest
 *      pending state is recoverable — that's the whole point.
 *
 * The Strategy Canvas modal implements an equivalent ad-hoc persistence
 * layer in `src/view/strategy-canvas-preview.ts` and
 * `src/view/strategy-canvas-modal.ts`. This helper generalises that pattern
 * for the other wizards (PCR, Gibson, and so on).
 */

import type { App } from "obsidian";
import { vaultLocalStorageKey } from "./vault-namespace";

/** Result of {@link FormDraftStorage.loadWithMeta} — state plus age. */
export interface FormDraftLoadResult<T> {
  /** The persisted state. */
  state: T;
  /** Epoch ms when the draft was last `save()`d. */
  savedAt: number;
  /** Convenience: `Date.now() - savedAt` at read time, in ms. */
  ageMs: number;
  /** The dialog that last saved this draft; absent on legacy payloads. */
  sessionId?: string;
  /** A legacy draft saved by an earlier version may compare equal to an untouched opening form. */
  openingDefault?: boolean;
}

/** Public interface for a draft slot. */
export interface FormDraftStorage<T> {
  /** Write synchronously; optionally compare the draft observed before scheduling. */
  save(state: T, expected?: FormDraftLoadResult<T> | null): boolean;
  /** Read the slot. Returns `null` if absent, expired, or unparseable. */
  load(): T | null;
  /**
   * Read the slot along with `savedAt` + `ageMs` metadata. Returns `null`
   * under the same conditions as {@link load}. Use this when the caller
   * wants to format a "saved N minutes ago" banner — the bare `load()`
   * cannot distinguish a freshly-saved draft from one that's about to
   * expire.
   */
  loadWithMeta(): FormDraftLoadResult<T> | null;
  /** Remove this session's slot, or the exact draft explicitly shown for Discard. */
  clear(expected?: FormDraftLoadResult<T>): boolean;
  /** Remember redundant legacy defaults without changing their recovery bytes. */
  rememberOpeningDefault(expected: FormDraftLoadResult<T>): void;
  /** Convenience: `true` when `load()` would return a non-null record. */
  hasDraft(): boolean;
}

/** Options for {@link createFormDraft}. */
export interface FormDraftOptions {
  /** Base localStorage key. The helper namespaces this per-vault. */
  key: string;
  /** Auto-expire after this many ms (default 7 days). */
  ttlMs?: number;
  /**
   * Expected `state.version` for loaded payloads. When provided, a draft
   * whose persisted `version` does not match is treated as foreign (a
   * stale slot from a previous plugin release) and discarded. Wizards
   * that bump their draft schema therefore won't silently apply a
   * partial old payload — `load()` returns null, the slot is cleared,
   * and the modal opens with defaults.
   *
   * Optional — callers that don't set it
   * get "trust the bytes" behaviour.
   */
  expectedVersion?: number;
  /** Guard cleanup and stale writes against another dialog taking the slot. */
  protectSession?: boolean;
  /** Reuse one dialog identity when rebinding per-template slots. */
  sessionId?: string;
}

/** Default time-to-live for an unsaved draft (7 days). */
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Keep transient dialog ids independent of durable note/provenance UUIDs. */
export function createDraftSessionId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, "0")).join("");
}

/**
 * Persisted payload shape. `savedAt` lets us TTL-expire stale drafts
 * without touching them; `state` is the caller-shaped record.
 */
interface DraftPayload<T> {
  state: T;
  savedAt: number;
  sessionId?: string;
  expiresAt?: number;
}

const lastDraftCleanup = new WeakMap<App, number>();

function pastDeadline(draft: Partial<DraftPayload<unknown>>, now: number): boolean {
  return typeof draft?.expiresAt === "number" && Number.isFinite(draft.expiresAt)
    && typeof draft.savedAt === "number" && draft.savedAt <= draft.expiresAt
    && now > draft.expiresAt;
}

/** Other forms may use a different lifetime. Only clean up records carrying
 * their own expiry. Older records still expire when their own form loads. */
function removeExpiredDrafts(app: App): void {
  const now = Date.now();
  const previous = lastDraftCleanup.get(app);
  if (previous !== undefined && now >= previous && now - previous < 24 * 60 * 60 * 1000) return;
  try {
    const store = localStorage;
    const suffix = vaultLocalStorageKey(app, "");
    const inventory = vaultLocalStorageKey(app, "inventory-bulk-import");
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key && (key === inventory || (key.startsWith("molbio.draft.") && key.endsWith(suffix)))) keys.push(key);
    }
    for (const key of keys) {
      try {
        const raw = store.getItem(key);
        if (!raw) continue;
        const draft = JSON.parse(raw) as Partial<DraftPayload<unknown>>;
        if (!pastDeadline(draft, now) || !Object.hasOwn(draft, "state")) continue;
        if (store.getItem(key) === raw) store.removeItem(key);
      } catch { /* Leave unreadable entries to the owning form. */ }
    }
    lastDraftCleanup.set(app, now);
  } catch { /* Draft storage is optional. */ }
}

/**
 * Build a {@link FormDraftStorage} bound to a per-vault localStorage
 * slot. Failures (quota, private mode, SSR) degrade silently — the
 * helper logs a warning on save but never throws into the modal, so a
 * broken localStorage doesn't break the wizard.
 */
export function createFormDraft<T>(
  app: App,
  opts: FormDraftOptions,
): FormDraftStorage<T> {
  removeExpiredDrafts(app);
  const key = vaultLocalStorageKey(app, opts.key);
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const expectedVersion = opts.expectedVersion;
  const sessionId = opts.sessionId ?? createDraftSessionId();
  const defaultKey = `${key}:opening-default`;
  let written = false;
  const matches = (current: FormDraftLoadResult<T> | null, expected: FormDraftLoadResult<T> | null): boolean =>
    current === null || expected === null ? current === expected
      : current.sessionId === expected.sessionId && current.savedAt === expected.savedAt
        && JSON.stringify(current.state) === JSON.stringify(expected.state);

  const storage: FormDraftStorage<T> = {
    save(state: T, expected?: FormDraftLoadResult<T> | null): boolean {
      try {
        if (opts.protectSession) {
          const current = storage.loadWithMeta();
          // New work may claim the slot, but a writer that has lost it must
          // never revive an older snapshot. Debounced writes also compare the
          // draft observed at input time, before another dialog could save.
          if (expected !== undefined && !matches(current, expected)) return false;
          if (written && current?.sessionId !== sessionId) return false;
        }
        const savedAt = Date.now();
        const payload: DraftPayload<T> = { state, savedAt, sessionId, expiresAt: savedAt + ttlMs };
        localStorage.setItem(key, JSON.stringify(payload));
        written = true;
        try { localStorage.removeItem(defaultKey); } catch { /* ignore */ }
        return true;
      } catch (err) {
        // Quota-exceeded / private-mode write failure. Log only — the
        // modal is still fully usable. Any older recovery copy stays intact.
        console.warn("[molbio.form-draft] save failed", err);
        return false;
      }
    },
    load(): T | null {
      const meta = storage.loadWithMeta();
      return meta === null ? null : meta.state;
    },
    loadWithMeta(): FormDraftLoadResult<T> | null {
      let store: Storage;
      let raw: string | null;
      try {
        store = localStorage;
        raw = store.getItem(key);
      } catch { return null; }
      if (raw === null || raw === "") return null;
      try {
        const parsed = JSON.parse(raw) as DraftPayload<T>;
        if (
          !parsed
          || typeof parsed.savedAt !== "number"
          || Date.now() - parsed.savedAt > ttlMs
          || pastDeadline(parsed, Date.now())
        ) {
          try { store.removeItem(key); } catch { /* ignore */ }
          try { store.removeItem(defaultKey); } catch { /* ignore */ }
          return null;
        }
        // Version-drift guard: if the caller declared an expectedVersion
        // and the persisted payload's `state.version` doesn't match,
        // treat the slot as a stale schema from a previous plugin
        // release. Clear it and return null so the wizard opens with
        // defaults instead of silently applying a partial old payload.
        if (expectedVersion !== undefined) {
          const stateVersion = (parsed.state as { version?: unknown } | null)?.version;
          if (stateVersion !== expectedVersion) {
            try { store.removeItem(key); } catch { /* ignore */ }
            try { store.removeItem(defaultKey); } catch { /* ignore */ }
            return null;
          }
        }
        let openingDefault = false;
        try { openingDefault = store.getItem(defaultKey) === raw; } catch { /* ignore */ }
        return {
          state: parsed.state,
          savedAt: parsed.savedAt,
          ageMs: Date.now() - parsed.savedAt,
          ...(typeof parsed.sessionId === "string" ? { sessionId: parsed.sessionId } : {}),
          ...(openingDefault ? { openingDefault: true } : {}),
        };
      } catch {
        // Corrupt JSON. Treat as "no draft".
        // Best-effort removal keeps one permanently malformed payload from
        // occupying the slot forever (and from being re-parsed on every open).
        try { store.removeItem(key); } catch { /* ignore */ }
        try { store.removeItem(defaultKey); } catch { /* ignore */ }
        return null;
      }
    },
    clear(expected?: FormDraftLoadResult<T>): boolean {
      try {
        if (opts.protectSession) {
          const current = storage.loadWithMeta();
          if (expected ? !matches(current, expected) : current?.sessionId !== sessionId && (written || current !== null)) return false;
        }
        localStorage.removeItem(key);
        written = false;
        try { localStorage.removeItem(defaultKey); } catch { /* ignore */ }
        return true;
      } catch { return false; }
    },
    rememberOpeningDefault(expected: FormDraftLoadResult<T>): void {
      // Only old payloads can be untouched defaults: current dialogs do not
      // save their starting point. A real autosave matching a later opening
      // context must remain eligible when that context changes again.
      if (expected.sessionId !== undefined) return;
      try {
        const raw = localStorage.getItem(key);
        if (raw && matches(storage.loadWithMeta(), expected)) localStorage.setItem(defaultKey, raw);
      } catch { /* keep the original draft even if the marker cannot be saved */ }
    },
    hasDraft(): boolean {
      return storage.load() !== null;
    },
  };

  return storage;
}

/**
 * Format a millisecond age as a human-readable "saved N units ago" string.
 * Used by restore-banner builders to distinguish freshly-saved drafts
 * from nearly-expired ones — without this, a 30-second-old draft and a
 * 6.9-day-old draft look identical to the user.
 *
 * Output examples: `moments ago`, `5 minutes ago`, `3 hours ago`, `2 days ago`.
 */
export function formatDraftAge(ageMs: number): string {
  const m = Math.round(ageMs / 60000);
  if (m < 1) return "moments ago";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(ageMs / 3600000);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(ageMs / 86400000);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/**
 * Wrap a {@link FormDraftStorage} so consecutive `save()` calls inside
 * `delayMs` collapse into a single write. Use this on text inputs where
 * each keystroke fires "input" — without debouncing a 40-char primer
 * paste would write 40 times.
 *
 * Returns a `(state: T) => void` you can call directly from listeners.
 */
export interface DebouncedDraftWriter<T> {
  (state: T): void;
  flush(): void;
  cancel(): void;
}

export function debouncedSave<T>(
  storage: FormDraftStorage<T>,
  delayMs = 400,
): DebouncedDraftWriter<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingState: T | null = null;
  let expected: FormDraftLoadResult<T> | null = null;
  const writer = ((state: T) => {
    pendingState = state;
    expected = storage.loadWithMeta();
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const next = pendingState;
      pendingState = null;
      if (next !== null) storage.save(next, expected);
    }, delayMs);
  }) as DebouncedDraftWriter<T>;
  writer.flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const next = pendingState;
    pendingState = null;
    if (next !== null) storage.save(next, expected);
  };
  writer.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pendingState = null;
  };
  return writer;
}

/**
 * Cancel an outstanding debounced write before clearing its storage slot.
 *
 * Calling `storage.clear()` by itself is racy: an input event scheduled just
 * before a successful commit can still fire after the clear and resurrect the
 * completed form as a stale recovery draft. Keep the ordering centralized so
 * every modal gets the same cancel-then-clear semantics.
 */
export function cancelAndClearDraft<T>(
  storage: FormDraftStorage<T>,
  writer: DebouncedDraftWriter<T>,
  expected?: FormDraftLoadResult<T>,
): boolean {
  writer.cancel();
  return storage.clear(expected);
}
