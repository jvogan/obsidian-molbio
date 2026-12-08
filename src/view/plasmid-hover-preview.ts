/**
 * plasmid-hover-preview.ts — Inject a small plasmid map preview into
 * Obsidian's native hover popover when the hovered wiki-link resolves
 * to a plasmid note.
 *
 * Wiring:
 *   - `registerHoverLinkSource("molbio-plasmid", { ... })` advertises the
 *     plugin as a hover source so Obsidian's PagePreview cooperates.
 *   - We listen to `app.workspace.on("hover-link", ...)` and, when the
 *     target file is a plasmid note, augment the popover's content.
 *
 * The preview is read-only — no pan/zoom, no click handlers, no live
 * editing. Calm by design: 280×280 px, fades in once, no layout jumps.
 *
 * Falls back gracefully when:
 *   - the link doesn't resolve
 *   - the resolved file has no plasmid code block
 *   - the plasmid block fails to parse
 *   - the popover element disappears before our render completes
 */

import type { App, EventRef, Plugin } from "obsidian";
import { peekCachedVaultPlasmid } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import { computeLayout } from "../plasmid/layout";
import { renderPlasmid } from "../plasmid/render";
import { synthesizePlasmidFromFrontmatter } from "./plasmid-library-bases-view";
import type { Plasmid } from "../plasmid/types";
import { plasmidFeatureCount } from "../plasmid/display-features";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";

const HOVER_SOURCE_ID = "molbio-plasmid";

/** The `hover-link` event is not in Obsidian's published typings. */
interface HoverLinkEvents {
  on(name: "hover-link", callback: (info: HoverLinkInfo) => void): EventRef;
}

interface HoverLinkInfo {
  event?: MouseEvent;
  source?: string;
  hoverParent?: unknown;
  targetEl?: HTMLElement;
  linktext?: string;
  sourcePath?: string;
}

/**
 * Register the hover-preview integration on the given plugin instance.
 * Returns nothing — all cleanup is handled by the plugin's lifecycle via
 * `registerEvent` / `registerHoverLinkSource`.
 */
export function registerPlasmidHoverPreview(plugin: Plugin): void {
  const app = plugin.app;

  // Advertise that this plugin participates in hover-link previews. The
  // `display` shows up in Obsidian's hover-source dropdown in Settings →
  // Page preview, letting users disable us specifically without turning
  // off all hover previews.
  if (typeof plugin.registerHoverLinkSource === "function") {
    plugin.registerHoverLinkSource(HOVER_SOURCE_ID, {
      display: "MolBio plasmid preview",
      defaultMod: true,
    });
  }

  // A generation token so rapid hovers between two plasmid
  // links don't double-paint. Each fired `hover-link` event bumps the
  // generation; an in-flight `handleHoverLink` checks the token before each
  // async step and bails when a newer hover has superseded it. Without the
  // token, an older handler can race the newer one's popover and stamp its
  // content into the wrong target (especially when the user moves off the
  // first link before Obsidian's PagePreview spawned the first popover).
  const gen = { current: 0 };
  plugin.registerEvent(
    (app.workspace as unknown as HoverLinkEvents).on("hover-link", (info: HoverLinkInfo) => {
      const myToken = ++gen.current;
      const isStale = () => myToken !== gen.current;
      void handleHoverLink(app, info, isStale).catch((err) => {
        // Hover-preview failures are non-fatal — the user still gets the
        // native markdown preview underneath. Log for diagnosis.
        console.debug(
          "[molbio] hover-preview: skipped —",
          err instanceof Error ? err.message : String(err),
        );
      });
    }),
  );
}

/** Exported for focused cache-reuse regression tests. */
export async function handleHoverLink(
  app: App,
  info: HoverLinkInfo,
  isStale: () => boolean = () => false,
): Promise<void> {
  if (!info?.linktext || !info?.targetEl) return;

  // Resolve the link to a file. metadataCache.getFirstLinkpathDest handles
  // aliases, header refs, and the "default to current vault root" rule.
  const file = app.metadataCache.getFirstLinkpathDest(
    info.linktext.split("#")[0]?.split("|")[0] ?? "",
    info.sourcePath ?? "",
  );
  if (!file) return;
  if (file.extension !== "md") return;

  // Two paths for finding a plasmid in the file:
  //   1. Fenced ```plasmid block (canonical, full per-feature coordinates).
  //   2. Frontmatter-typed plasmid (`molbio-kind: plasmid` + length/topology
  //      in YAML) — this is the shape most user-created notes use. We
  //      synthesize a stub Plasmid with placeholder features so the
  //      thumbnail still reads.
  let plasmid: Plasmid | null = null;
  // Perf: reuse the plugin's mtime-keyed plasmid parse cache when it already
  // holds a fresh entry for this file, so a hover doesn't re-read + re-parse
  // the note body. No await happens on this path, so the staleness token
  // cannot advance between entry and the popover wait below. Every other
  // case (no cache entry, stale mtime, note whose cached entry has no
  // plasmid block) falls back to the original cachedRead + parse path.
  const cachedPlasmid = peekCachedVaultPlasmid(app, file);
  if (cachedPlasmid) {
    plasmid = cachedPlasmid.plasmid;
  } else {
    const source = await app.vault.cachedRead(file);
    if (isStale()) return;
    let block: string | null = null;
    try { block = extractPlasmidBlockBody(source); } catch { /* frontmatter fallback below */ }
    if (block !== null) {
      const parsed = parsePlasmidBlock(block);
      if (parsed.ok) plasmid = parsed.plasmid;
    }
  }
  if (!plasmid) {
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    if (frontmatter) {
      plasmid = synthesizePlasmidFromFrontmatter(file.basename, frontmatter);
    }
  }
  if (!plasmid) return;

  // Snapshot existing popovers BEFORE waiting so we can identify the new
  // one rather than the first-in-document-order (which might be a stale
  // popover left over from a previous hover on a different link).
  const existingPopovers = new Set(
    Array.from(document.querySelectorAll<HTMLElement>(".popover.hover-popover")),
  );
  const popover = await waitForNewPopover(existingPopovers, isStale);
  if (!popover) return;
  // Final stale check before mutating the DOM. Without this
  // the older handler can still paint into a popover spawned in response to
  // a newer hover (the user moved between two plasmid links faster than the
  // vault-read + popover-wait cycle).
  if (isStale()) return;

  // Render directly into the popover. We replace its content rather than
  // append so users don't see a half-rendered markdown preview first.
  popover.empty?.();
  popover.classList.add("molbio-plasmid-hover-popover");

  const wrap = document.createElement("div");
  wrap.className = "molbio-plasmid-hover-preview";
  // The injected container is semantically a tooltip — it
  // shows transient hover-only metadata for the link target. The Obsidian
  // `.hover-popover` host itself doesn't carry a role, so we set one on our
  // wrapper. SR users that land on the popover via mouse/keyboard now hear
  // "tooltip" framing instead of generic group.
  wrap.setAttribute("role", "tooltip");
  const heading = document.createElement("div");
  heading.className = "molbio-plasmid-hover-preview-title";
  heading.textContent = plasmid.name || file.basename;
  wrap.appendChild(heading);
  const sub = document.createElement("div");
  sub.className = "molbio-plasmid-hover-preview-sub";
  const featureCount = plasmidFeatureCount(plasmid);
  sub.textContent = `${plasmid.length.toLocaleString()} bp · ${plasmid.topology} · ${featureCount} feature${featureCount === 1 ? "" : "s"}`;
  wrap.appendChild(sub);

  const mapHost = document.createElement("div");
  mapHost.className = "molbio-plasmid-hover-preview-map";
  // The plasmid map is decorative inside the tooltip — the heading + sub
  // line already carry the meaningful info. Hide from SR to keep the
  // tooltip announcement tight ("pET28a, 5400 bp · circular · 12 features").
  mapHost.setAttribute("aria-hidden", "true");
  wrap.appendChild(mapHost);
  popover.appendChild(wrap);

  // Render the plasmid map. Reuse the canonical compute + render pipeline
  // so we benefit from any future layout/render upgrades for free.
  try {
    const layout = computeLayout(plasmid);
    // Read-only render — no onViewportChange means no pan/zoom handlers,
    // which keeps the preview calm and lightweight.
    renderPlasmid(mapHost, layout, {});
  } catch (err) {
    // Clear any half-rendered children so the user doesn't see a partial
    // map plus an error line. Use a dedicated class so styling can downplay
    // the row (muted text, no border) rather than overlapping title+stats.
    mapHost.replaceChildren();
    mapHost.classList.add("molbio-plasmid-hover-preview-error");
    mapHost.textContent = `Preview unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Poll for the NEW popover Obsidian's PagePreview spawns in response to
 * this hover-link event. We compare against `existing` to skip stale
 * popovers from earlier hovers — without this, querySelector returns the
 * first-in-document-order which can be a stale element, and we end up
 * injecting plasmid content into the wrong target.
 *
 * Bails after ~600 ms with null to avoid stuck handlers when the user
 * moves away before the popover appears.
 */
async function waitForNewPopover(
  existing: Set<HTMLElement>,
  isStale: () => boolean = () => false,
): Promise<HTMLElement | null> {
  const POLL_INTERVAL_MS = 30;
  const MAX_WAIT_MS = 600;
  const started = performance.now();
  while (performance.now() - started < MAX_WAIT_MS) {
    if (isStale()) return null;
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>(".popover.hover-popover"),
    );
    for (const candidate of candidates) {
      if (existing.has(candidate)) continue;
      // Prefer the inner content slot when it exists so our injection
      // replaces Obsidian's markdown-embed view cleanly.
      return (
        candidate.querySelector<HTMLElement>(
          ".markdown-embed-content, .hover-popover-content",
        ) ?? candidate
      );
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}
