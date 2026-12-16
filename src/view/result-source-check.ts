import { viewAction } from "./view-action";
import { safeErrorMessage } from "../util/safe-error";
import { TFile, type App, type Command, type MarkdownView } from "obsidian";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { readActivitySourceRevisions } from "./activity-log";
import { extractFirstPlasmidBlock, getVaultDuplicatePlasmidIdPaths, invalidatePlasmidCache } from "../vault-utils";
import { readMolBioFrontmatterFromSource } from "../vault-metadata";
import { parsePlasmidBlock } from "../plasmid/parse";
import { computeTemplateBasesRevision, computeSourceRevisionForScope, nextResultSourceEventStamp, normalizeResultSourceRevision, resultSourceFromNote, resultSourceObservationKey, type ResultSourceEventStamp, type ResultSourceObservation, type ResultSourceRevision } from "../result-source-revision";
import { NOTE_SIZE_LIMIT } from "../plasmid/vault-sequence-index";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import { focusedView } from "../util/focused-view";

interface CachedObservation {
  file: TFile;
  size: number;
  mtime: number;
  observation: ResultSourceObservation;
  basesRevision?: import("../vault-revision").VaultRevision;
  id?: string;
}
interface SourcePathChange { path: string; nextPath?: string; occurredAt: ResultSourceEventStamp }
interface SourceCache {
  startedAt: ResultSourceEventStamp;
  stop: () => void;
  entries: Map<string, CachedObservation>;
  tokens: Map<string, object>;
  renames: SourcePathChange[];
  discardedThrough?: ResultSourceEventStamp;
  statuses: Set<WeakRef<HTMLElement>>;
  timer?: ReturnType<typeof setTimeout>;
}
const sourceCaches = new WeakMap<object, SourceCache>();
const statusChecks = new WeakMap<HTMLElement, () => Promise<void>>();
const MAX_CACHED_SOURCES = 64;
const MAX_TRACKED_RENAMES = 512;

function sourceCache(
  app: App,
  options?: { skipPlasmidCacheInvalidation?: boolean },
): SourceCache | undefined {
  let cache = sourceCaches.get(app.vault);
  if (cache) return cache;
  // Lightweight hosts without vault events cannot guarantee invalidation.
  if (typeof app.vault.on !== "function") return undefined;
  cache = { startedAt: nextResultSourceEventStamp(), stop: () => {}, entries: new Map(), tokens: new Map(), renames: [], statuses: new Set() };
  sourceCaches.set(app.vault, cache);
  const state = cache;
  const release = (ref: WeakRef<HTMLElement>) => {
    const el = ref.deref();
    if (el) statusChecks.delete(el);
    state.statuses.delete(ref);
  };
  const invalidate = (path: string, invalidatePlasmid = false) => {
    if (invalidatePlasmid) invalidatePlasmidCache(path, app);
    for (const ref of state.statuses) if (!ref.deref()?.isConnected) release(ref);
    if (state.statuses.size) {
      clearTimeout(state.timer);
      state.timer = setTimeout(viewAction("Refresh source notices", async () => {
        for (const ref of state.statuses) {
          const el = ref.deref();
          if (!el?.isConnected) { release(ref); continue; }
          try {
            await statusChecks.get(el)?.();
          } catch (error) {
            // One unreadable source should not prevent other cards from refreshing.
            console.warn("[molbio] Could not refresh a source notice", safeErrorMessage(error));
          }
        }
      }), 100);
    }
    for (const tracked of state.tokens.keys()) {
      if (tracked === path || tracked.startsWith(`${path}/`)) {
        state.entries.delete(tracked);
        state.tokens.delete(tracked);
      }
    }
  };
  const skipPlasmidCacheInvalidation = Boolean(options?.skipPlasmidCacheInvalidation);
  const events = [
    app.vault.on("modify", (file) => invalidate(file.path, !skipPlasmidCacheInvalidation)),
    app.vault.on("create", (file) => invalidate(file.path, true)),
  ];
  const track = (path: string, nextPath?: string) => {
    state.renames.push({ path, nextPath, occurredAt: nextResultSourceEventStamp() });
    if (state.renames.length > MAX_TRACKED_RENAMES) state.discardedThrough = state.renames.shift()!.occurredAt;
  };
  // Include folder descendants and the old name, without invalidating unrelated reads.
  events.push(app.vault.on("rename", (file, oldPath) => {
    invalidate(oldPath, !skipPlasmidCacheInvalidation);
    invalidate(file.path, !skipPlasmidCacheInvalidation);
    track(oldPath, file.path);
  }));
  events.push(app.vault.on("delete", (file) => {
    invalidate(file.path, !skipPlasmidCacheInvalidation);
    track(file.path);
  }));
  state.stop = () => {
    if (sourceCaches.get(app.vault) !== state) return;
    for (const event of events) app.vault.offref(event);
    clearTimeout(state.timer);
    state.statuses.forEach(release);
    state.entries.clear(); state.tokens.clear(); state.renames.length = 0;
    sourceCaches.delete(app.vault);
  };
  return cache;
}

/** Start before any input capture so unchecked Activity cards can follow path
 * events too. The plugin owns the listeners and resets coverage on unload. */
export function startResultSourceTracking(
  app: App,
  options?: { skipPlasmidCacheInvalidation?: boolean },
): () => void {
  return sourceCache(app, options)?.stop ?? (() => {});
}

/** Share the event-invalidated identity index instead of walking the vault
 * for every Activity render. It includes frontmatter and legacy block IDs. */
async function identityPaths(app: App, sources: readonly ResultSourceRevision[]): Promise<Map<string, string[]>> {
  const wanted = new Set(sources.flatMap((source) => source.id ? [source.id] : []));
  const paths = new Map<string, string[]>();
  for (const id of wanted) paths.set(id, [...await getVaultDuplicatePlasmidIdPaths(app, id)]);
  return paths;
}

/** Older cloning events saved only IDs. These unique current matches are
 * unverified candidates: a copied ID cannot establish historical ownership.
 * Callers must label each link unverified; this does not verify a revision. */
export async function readResultParentIdPaths(app: App, ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
  sourceCache(app);
  const paths = new Map<string, string>();
  for (const id of new Set(ids)) {
    try {
      const matches = await getVaultDuplicatePlasmidIdPaths(app, id);
      if (matches.length === 1) paths.set(id, matches[0]);
    } catch { /* An unavailable or ambiguous identity remains plain text. */ }
  }
  return paths;
}

function renamedPath(source: ResultSourceRevision, cache?: SourceCache): string | undefined | null {
  const capture = source.capturedAt;
  const started = cache?.startedAt;
  const discarded = cache?.discardedThrough;
  // A missing part of the event history may contain a rename or deletion of
  // this parent. Do not guess ownership from a possibly reused path.
  if (!capture || !started || capture.session !== started.session || capture.generation < started.generation
    || discarded && capture.generation <= discarded.generation) return null;
  // Folder renames apply to every descendant, including unchecked cards.
  let current = source.path;
  for (const change of cache?.renames ?? []) {
    if (capture?.session === change.occurredAt.session && capture.generation >= change.occurredAt.generation) continue;
    if (current !== change.path && !current.startsWith(`${change.path}/`)) continue;
    if (!capture || capture.session !== change.occurredAt.session) return null;
    if (!change.nextPath) return undefined;
    current = change.nextPath + current.slice(change.path.length);
  }
  return current;
}

/** Check only displayed sources, keyed by resultSourceObservationKey(); vault
 * events invalidate even same-stat edits. Historical paths alone are unsafe. */
export async function readResultSourceObservations(
  app: App,
  sources: readonly ResultSourceRevision[],
  direct?: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, ResultSourceObservation>> {
  const cache = sourceCache(app);
  const observations = new Map<string, ResultSourceObservation>();
  const normalized = sources.map(normalizeResultSourceRevision).filter((source): source is ResultSourceRevision => !!source);
  let identities: Map<string, string[]>;
  try { identities = direct ? new Map() : await identityPaths(app, normalized); }
  catch {
    for (const source of normalized) observations.set(resultSourceObservationKey(source), { state: "unknown" });
    return observations;
  }
  // The caller supplies only displayed cards. Each can have several cloning
  // parents; check every captured identity/path pair, sequentially to bound parsing memory.
  for (const captured of new Map(normalized.map((source) => [resultSourceObservationKey(source), source])).values()) {
    const key = resultSourceObservationKey(captured);
    const candidates = captured.id ? identities.get(captured.id) ?? [] : [];
    if (candidates.length > 1) { observations.set(key, { state: "unknown" }); continue; }
    const resolvedPath = direct ? direct.get(key) : captured.id ? candidates[0] : renamedPath(captured, cache);
    const needsRevisionMatch = resolvedPath === null;
    // With incomplete history, only an exact scientific match at the recorded
    // path can justify a link. A different molecule may be a replacement.
    const path = needsRevisionMatch ? captured.path : resolvedPath;
    if (!path) { observations.set(key, { state: "missing" }); continue; }
    const file = app.vault.getAbstractFileByPath(path);
    const observe = (observation: ResultSourceObservation) => observations.set(key,
      needsRevisionMatch && (observation.state !== "available" || observation.revision !== captured.revision)
        ? { state: "unknown", reason: observation.state === "available"
          ? "Source changed; no stable ID"
          : observation.state === "missing" ? "Note moved or missing; no stable ID"
            : "Source unreadable; no stable ID" }
        : { ...observation, ...(file instanceof TFile ? { currentPath: path } : {}) });
    if (!(file instanceof TFile)) {
      cache?.entries.delete(path); cache?.tokens.delete(path);
      observe({ state: "missing" }); continue;
    }
    const size = file.stat?.size;
    const mtime = file.stat?.mtime;
    if (!Number.isSafeInteger(size) || size < 0 || (!direct && size > NOTE_SIZE_LIMIT) || !Number.isFinite(mtime)) {
      cache?.entries.delete(path); cache?.tokens.delete(path);
      observe({ state: "unknown" }); continue;
    }
    const cached = cache?.entries.get(path);
    if (cached && cached.file === file && cached.size === size && cached.mtime === mtime) {
      // Refresh insertion order for the bounded LRU.
      cache!.entries.delete(path);
      cache!.entries.set(path, cached);
      if (captured.id && captured.id !== cached.id) observations.set(key, { state: "missing" });
      else observe(captured.scope === "template-bases-v1" && cached.basesRevision ? { state: "available", revision: cached.basesRevision } : cached.observation);
      continue;
    }
    cache?.entries.delete(path);
    let token = cache?.tokens.get(path);
    if (cache && !token) { token = {}; cache.tokens.set(path, token); }
    try {
      const source = await app.vault.read(file);
      if (token !== cache?.tokens.get(path) || file.path !== path || app.vault.getAbstractFileByPath(path) !== file
        || file.stat.size !== size || file.stat.mtime !== mtime
        || !direct && (source.length > NOTE_SIZE_LIMIT || new TextEncoder().encode(source).byteLength > NOTE_SIZE_LIMIT)) {
        observe({ state: "unknown" }); continue;
      }
      const block = extractFirstPlasmidBlock(source);
      const parsed = block ? parsePlasmidBlock(block) : null;
      const id = readMolBioFrontmatterFromSource(source).molbioId ?? (parsed?.ok ? parsed.plasmid.id : undefined);
      const observation: ResultSourceObservation = parsed?.ok
        ? { state: "available", revision: computeSourceRevisionForScope(parsed.plasmid, "plasmid-input-v1") }
        : { state: "unknown" };
      if (captured.id && captured.id !== id) {
        observations.set(key, { state: "missing" }); continue;
      }
      const basesRevision = parsed?.ok ? computeTemplateBasesRevision(parsed.plasmid) : undefined;
      observe(captured.scope === "template-bases-v1" && basesRevision ? { state: "available", revision: basesRevision } : observation);
      if (cache) {
        cache.entries.delete(path);
        cache.entries.set(path, { file, size, mtime, id, basesRevision, observation: { ...observation } });
        if (cache.entries.size > MAX_CACHED_SOURCES) {
          const oldest = cache.entries.keys().next().value!;
          cache.entries.delete(oldest);
          cache.tokens.delete(oldest);
        }
      }
    } catch { observe({ state: "unknown" }); }
    finally {
      if (cache && cache.tokens.get(path) === token && !cache.entries.has(path)) cache.tokens.delete(path);
    }
  }
  return observations;
}

/** Compare only the parent links already recorded on the displayed note. */
async function changedParentPath(
  app: App, notePath: string, source: string, findParent?: (path: string) => Promise<TFile | null>,
): Promise<string | undefined> {
  const fm = parseSourceFrontmatter(source).frontmatter ?? {};
  const metadata = readCloningNoteMetadata(source, fm);
  const stored = metadata["molbio-source-revisions"];
  const records = Array.isArray(stored) ? stored : [];
  const paths = [...new Set(records.map((record) => record?.path))];
  // Whole-note hashes are CAS tokens, not scientific revisions. Older products
  // also captured scoped inputs in Activity; use those without hashing Activity.
  // A lone CAS token cannot prove a biological change: leave it unchecked.
  const activitySources = readActivitySourceRevisions(source);
  let revisions = records.map((record) => normalizeResultSourceRevision({ version: 1, ...record })
    ?? activitySources.find((item) => item.path === record?.path && (!record.id || item.id === record.id)))
    .filter((item): item is ResultSourceRevision => !!item);
  if (!revisions.length) {
    const revision = resultSourceFromNote(source);
    if (revision) { revisions = [revision]; if (!paths.length) paths.push(revision.path); }
  }
  const links = fm["molbio-parent-notes"] ?? fm["molbio-derived-from"] ?? fm.source_note;
  const parents = Array.isArray(links) ? links : [links];
  const sources: ResultSourceRevision[] = [];
  const direct = new Map<string, string>();
  for (const captured of revisions) {
    const link = parents[paths.indexOf(captured.path)];
    const target = typeof link === "string" ? link.replace(/^\[\[|\]\]$/g, "").split("|")[0] : captured.path;
    const file = app.metadataCache.getFirstLinkpathDest(target, notePath)
      ?? (target === captured.path ? app.vault.getAbstractFileByPath(captured.path) : null);
    if (!(file instanceof TFile) || (findParent && await findParent(file.path) !== file)) continue;
    sources.push(captured);
    direct.set(resultSourceObservationKey(captured), file.path);
  }
  const observations = await readResultSourceObservations(app, sources, direct);
  for (const captured of sources) {
    const observation = observations.get(resultSourceObservationKey(captured));
    if (observation?.state === "available" && observation.revision !== captured.revision) return observation.currentPath;
  }
}

export async function parentChangedSinceResult(app: App, notePath: string, source: string): Promise<boolean> {
  return !!await changedParentPath(app, notePath, source);
}

export async function showChangedParent(
  app: App, notePath: string, source: string, parent: HTMLElement, findParent?: (path: string) => Promise<TFile | null>,
): Promise<void> {
  const previous = statusChecks.get(parent);
  if (!previous && !/molbio-source-revisions|source_revision/.test(source)) return;
  let generation = 0;
  const check = async () => {
    if (!parent.isConnected) return;
    const current = ++generation;
    const path = await changedParentPath(app, notePath, source, findParent);
    // Prose saves repeat this check; preserve the button and its focus.
    if (current === generation && statusChecks.get(parent) === check && parent.isConnected
      && parent.dataset.parentPath !== (path ?? "")) {
      parent.dataset.parentPath = path ?? "";
      parent.classList.add("molbio-parent-status", "callout");
      parent.dataset.callout = "warning";
      parent.setAttribute("role", "status");
      parent.hidden = !path;
      parent.textContent = "";
      if (path) {
        const name = path.split("/").pop()!.replace(/\.md$/, "");
        const label = name.length > 40 ? name.slice(0, 39) + "…" : name;
        // The Sequence toolbar shows this as one line that may end in an ellipsis; the tooltip has it whole.
        const full = `${name} changed after this was made.`;
        parent.createSpan({ text: `${label} changed after this was made.`, attr: { title: full, "aria-description": full } });
        const button = parent.createEl("button", { text: `Open ${label}` });
        button.setAttribute("title", "Command: Open changed parent");
        button.onclick = viewAction("Open changed parent", async () => {
          if (!findParent) return app.workspace.openLinkText(path, notePath, "tab");
          const file = await findParent(path);
          if (file && button.isConnected) await revealWorkbenchFile(app, file);
        });
      }
    }
  };
  statusChecks.set(parent, check);
  if (!previous) sourceCache(app)?.statuses.add(new WeakRef(parent));
  await check();
}

/** Mount outside editable content, once per open note/mode. No editor updates
 * or document scans: parent edits reuse the event-debounced checks above. */
export function registerResultParentNotices(app: App, addCommand?: (command: Command) => unknown): () => void {
  addCommand?.({ id: "open-changed-parent", name: "Open changed parent", checkCallback: checking => {
    const button = focusedView(app)?.containerEl.querySelector<HTMLButtonElement>(".molbio-parent-status:not([hidden]) button");
    if (!checking) button?.click();
    return !!button;
  } });
  const mounted = new Map<HTMLElement, { path: string; status: HTMLElement }>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const remove = (root: HTMLElement) => {
    const entry = mounted.get(root)!;
    statusChecks.delete(entry.status);
    entry.status.remove();
    mounted.delete(root);
  };
  const refresh = (changed?: TFile) => {
    if (stopped) return;
    const live = new Set<HTMLElement>();
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as MarkdownView;
      const file = view.file;
      if (!file) continue;
      const fm = app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm || !(fm["molbio-parent-notes"] || fm["molbio-derived-from"] || fm.source_note)) continue;
      const root = view.contentEl.querySelector<HTMLElement>(view.getMode() === "preview"
        ? ".markdown-preview-view" : ".markdown-source-view.is-live-preview");
      if (!root) continue;
      live.add(root);
      const previous = mounted.get(root);
      if (previous?.path === file.path && previous.status.isConnected && changed !== file) continue;
      let status = previous?.status;
      if (!status?.isConnected || previous?.path !== file.path) {
        if (previous) remove(root);
        status = root.ownerDocument.createElement("div");
        status.className = "molbio-parent-status";
        status.hidden = true;
        const title = root.querySelector(".inline-title");
        if (title) title.after(status);
        else root.querySelector(".cm-sizer, .markdown-preview-sizer")?.prepend(status);
      }
      const entry = { path: file.path, status };
      mounted.set(root, entry);
      void app.vault.read(file).then(source => {
        // A newer report capture may have finished reading first.
        if (mounted.get(root) === entry) return showChangedParent(app, file.path, source, status);
      }).catch(() => {});
    }
    for (const root of mounted.keys()) if (!live.has(root)) remove(root);
  };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(refresh, 0); };
  const events = [app.workspace.on("layout-change", schedule), app.workspace.on("file-open", schedule)];
  const metadata = app.metadataCache.on("changed", (file) => {
    if ([...mounted.values()].some(entry => entry.path === file.path)
      || app.metadataCache.getFileCache(file)?.frontmatter?.["molbio-parent-notes"]) refresh(file);
  });
  app.workspace.onLayoutReady(schedule);
  return () => {
    stopped = true;
    clearTimeout(timer);
    events.forEach(event => app.workspace.offref(event));
    app.metadataCache.offref(metadata);
    for (const root of mounted.keys()) remove(root);
  };
}
