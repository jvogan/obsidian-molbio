import { Notice } from "obsidian";
import type { Plasmid } from "../plasmid/types";

// Duration tiers (ms)
const OK_MS = 4000;
const WARN_MS = 2500;
const ERR_MS = 4500;
const ERR_ACTION_MS = 6000;
const replacing = new Map<string, Notice>();
const baselines = new Map<string, number>();

/**
 * House-standard Notice helpers.
 *
 * - ok / warn / error follow a single duration policy.
 * - error always prefixes the action context so users see WHAT failed,
 *   not just the raw error message.
 * - createdNote standardizes file-creation confirmations to the
 *   `Created "<displayName>" → <path>` shape.
 * - openFailed standardizes the "could not open X. Try command palette"
 *   boilerplate that's duplicated 10x across the codebase.
 *
 * Every message ends with a period. Punctuation invariant.
 */
export const notify = {
  edits(notices: string[] = [], path: string, plasmid?: Plasmid, resetBaselines = false) {
    const keys = notices.map(msg => msg.replace(/ changes by -?\d+ bp;.*$/, "")), shifts = new Map<string, number>();
    const inFrame = (key: string) => plasmid && key.startsWith("Frameshift warning: ") && !plasmid.features.some(f => {
      if (f.type?.toLowerCase() !== "cds" || key !== `Frameshift warning: ${f.name}`) return false;
      const id = path + key, span = f.end >= f.start ? f.end - f.start + 1 : plasmid.length - f.start + f.end + 1;
      const baseline = baselines.get(id) ?? span - Number(notices[keys.indexOf(key)]?.match(/changes by (-?\d+) bp/)?.[1] ?? 0);
      baselines.set(id, baseline); shifts.set(id, span - baseline);
      notices = notices.map((msg, i) => keys[i] === key ? msg.replace(/changes by -?\d+ bp/, `changes by ${span - baseline} bp`) : msg);
      return (span - baseline) % 3;
    });
    for (const key of new Set(keys)) if (!inFrame(key)) notify.ok(notices.filter((_, i) => keys[i] === key).join(" "), path + key);
    for (const key of new Set([...baselines.keys(), ...replacing.keys()])) if (key.startsWith(path + "Frameshift warning: ")) {
      const clear = inFrame(key.slice(path.length));
      if (clear) replacing.get(key)?.hide();
      // After an undo that leaves the feature shifted, the Notice gives the new number, and the baseline stays
      // so that the next edits are still judged against the in-frame length.
      else if (resetBaselines && replacing.has(key)) notify.ok(`${key.slice(path.length)} changes by ${shifts.get(key)} bp; its coding length is no longer in the same frame.`, key);
      if (clear) baselines.delete(key);
    }
  },
  ok(msg: string, key?: string): Notice {
    if (key) replacing.get(key)?.hide();
    const notice = new Notice(ensurePeriod(msg), OK_MS);
    if (key) {
      replacing.set(key, notice);
      setTimeout(() => replacing.get(key) === notice && replacing.delete(key), OK_MS);
    }
    return notice;
  },
  warn(msg: string): Notice {
    return new Notice(ensurePeriod(msg), WARN_MS);
  },
  error(action: string, err: unknown): Notice {
    if (err instanceof Error && "notice" in err && err.notice instanceof Notice) return err.notice;
    const reason = err instanceof Error ? err.message : String(err);
    const trimmed = reason.length > 220 ? reason.slice(0, 217) + "..." : reason;
    return new Notice(`${action} failed: ${trimmed}`, ERR_MS);
  },
  errorAction(action: string, err: unknown, suggestion?: string): Notice {
    if (err instanceof Error && "notice" in err && err.notice instanceof Notice) return err.notice;
    const reason = err instanceof Error ? err.message : String(err);
    const trimmed = reason.length > 200 ? reason.slice(0, 197) + "..." : reason;
    const tail = suggestion ? ` ${ensurePeriod(suggestion)}` : "";
    return new Notice(`${action} failed: ${ensurePeriod(trimmed)}${tail}`, ERR_ACTION_MS);
  },
  /**
   * Standard "Created note" toast.
   *
   * Call sites can pass the user's requested name (the toast would lie after
   * a `findUnusedVaultPath` / collision-prompt renamed the file) or the
   * suffixed filename (no lie, but the user loses the trail back to the name
   * they typed). The optional `requestedName` lets callers surface "(renamed from X)" when the
   * landed name differs from what the user asked for, so users learn that the
   * vault auto-suffixed their input instead of silently swallowing it.
   *
   * Behaviour:
   * - When `requestedName` is omitted or already matches `displayName`,
   *   the toast is unchanged: `Created "<displayName>" → <path>.`
   * - When `requestedName` differs, the toast surfaces the rename:
   *   `Created "<displayName>" (renamed from "<requestedName>") → <path>.`
   *   This way the user sees BOTH the name they typed AND the name the file
   *   actually ended up with.
   */
  createdNote(displayName: string, path: string, requestedName?: string): Notice {
    if (requestedName && requestedName !== displayName) {
      return new Notice(
        `Created "${displayName}" (renamed from "${requestedName}") → ${path}.`,
        OK_MS,
      );
    }
    return new Notice(`Created "${displayName}" → ${path}.`, OK_MS);
  },
  openFailed(label: string): Notice {
    return new Notice(`Could not open ${label}. Try the command palette.`, WARN_MS);
  },
  copied(label: string): Notice {
    return new Notice(`Copied ${label}.`, OK_MS);
  },
  /**
   * Standard message for "the active note has no ```plasmid block".
   * Keeps copy product-friendly and uniform, with no raw backticks rendered
   * in the Notice.
   */
  noPlasmidBlock(): Notice {
    return new Notice(
      "This note has no plasmid block. Use the New: Start with a sequence… command to create a sequence note.",
      WARN_MS,
    );
  },
  /**
   * Standard message for "the plasmid block parsed but failed validation".
   * The optional `err` slot lets callers surface the parser's first error message
   * (trimmed to keep the Notice readable) without exposing internal jargon.
   */
  invalidPlasmidBlock(err?: unknown): Notice {
    const detail = err
      ? ` (${String(err).replace(/^Error:\s*/, "").slice(0, 120)})`
      : "";
    return new Notice(
      `This note's plasmid block could not be parsed${detail}. Open the note and check the syntax.`,
      WARN_MS,
    );
  },
  /**
   * Standard message for "this tool needs a sequence on the plasmid".
   * One uniform wording for every tool. Caller passes the human-readable
   * tool name (e.g. "Codon optimization").
   */
  sequenceRequired(action: string): Notice {
    return new Notice(
      `${action} requires a sequence. Add a sequence to this plasmid first.`,
      WARN_MS,
    );
  },
  copyFailed(reason: "manual" | "no-api" = "manual"): Notice {
    const msg =
      reason === "no-api"
        ? "Clipboard is not available. Select the text and press Cmd/Ctrl+C."
        : "Copy failed. Select the text and press Cmd/Ctrl+C.";
    return new Notice(msg, WARN_MS);
  },
  actionable(frag: DocumentFragment, ms = 8000): Notice {
    return new Notice(frag, ms);
  },
  noMsaBlock(): Notice {
    return new Notice(
      "This note has no molbio-msa codeblock. Use MSA: Align sequences… to create one.",
      WARN_MS,
    );
  },
  invalidMsaBlock(reason?: string): Notice {
    const detail = reason ? ` (${reason.slice(0, 120)})` : "";
    return new Notice(
      `This note's molbio-msa codeblock could not be parsed${detail}. Open the note and check the syntax.`,
      WARN_MS,
    );
  },
};

function ensurePeriod(s: string): string {
  if (!s) return s;
  return /[.!?…]$/.test(s.trim()) ? s : s + ".";
}

/**
 * Safely extract a human-readable string from an unknown thrown value.
 *
 * The `notify.error` / `notify.errorAction` helpers already apply this pattern
 * internally for the Notice path. This export is for inline-DOM error display
 * sites (e.g. `errorEl.setText(...)`, status banners) where a Notice isn't
 * appropriate but we still need to avoid emitting `undefined` into the UI
 * when something throws a non-Error value.
 */
export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
