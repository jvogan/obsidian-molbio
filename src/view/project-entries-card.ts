import { Keymap, type App, type CachedMetadata, type EventRef, type TFile } from "obsidian";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { hasInventoryKind } from "../inventory-index-collector";
import { classifyNotebookKind, noteDisplayName } from "../notebook-classify";
import { absorbNotebookEvidenceReference, notebookArtifactReferences, notebookEvidenceKey, resolveNotebookEvidenceFile, type NotebookEvidenceReference } from "../notebook-evidence-matrix";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { notebookRowMatchesSavedView } from "../notebook-home";
import { analyzeNotebookSubject } from "../notebook-review";
import { primerLinkHeading } from "../plasmid/primer-library";
import { teamInventoryAccessMode } from "../team-inventory-access";
import { readBuiltAgainst, readMolBioFrontmatterRecord, type SangerReviewEvidenceHashes } from "../vault-metadata";
import { exportRootsFromPaths } from "../vault-scope";
import { localDate } from "../util/local-date";
import { getVaultNoteIndex, noteIdentityKeys, type VaultNoteIndexEntry } from "../vault-note-index";
import { provenancePathFromFrontmatter, provenanceSidecarPath, readActivity } from "./activity-log";
import { openMolBioNote } from "./molbio-note-navigation";
import { entryScope, entryTemplatesFolder, extractNotebookEntryParents, notebookEntryIdentity, notebookEntryReviewContext, notebookEntryReviewFields } from "./notebook-entry-links";
import { entryProjectPaths } from "./notebook-entry-membership";
import { notify } from "../util/notify";
import { projectWorkQueue, renderProjectWorkQueue } from "./project-work-queue";
import { checkNotebookDirectReviews, containedApp, directReviewIsCurrent, hasNotebookEvidence, NotebookEvidenceModal, renderEvidenceSummary, watchEvidenceFiles, type NotebookEvidenceNote, type NotebookEvidenceScope } from "./notebook-evidence";

interface ProjectEntry {
  file: TFile;
  time: number;
  date: string;
  status: string;
  needsReview: boolean;
  hasParents: boolean;
  sidecarPath: string;
}

function entryStatus(app: App, file: TFile, fm: Record<string, unknown>, source: string, context: ReturnType<typeof notebookEntryReviewContext>) {
  const fields = notebookEntryReviewFields(fm, extractNotebookEntryParents(fm, source, app, file.path));
  const kind = classifyNotebookKind({ frontmatter: fm, path: file.path, content: source });
  const name = noteDisplayName({ path: file.path, frontmatter: fm }).title;
  const frontmatter = readCloningNoteMetadata(source, fm);
  const molbioId = notebookEntryIdentity(kind, fm, frontmatter);
  const sidecarPath = provenancePathFromFrontmatter(fm) ?? provenanceSidecarPath(app, file);
  const sidecar = getVaultNoteIndex(app)?.get(sidecarPath);
  const live = app.vault.getFileByPath(sidecarPath);
  const sidecarText = sidecar && live && live === sidecar.file && live.stat.mtime === sidecar.mtime && live.stat.size === sidecar.size
    ? sidecar.sourceText : undefined;
  const activity = readActivity(app, file, {
    sourceFrontmatter: fm, sourceText: source,
    sidecarText: sidecarText ?? "",
    ...(sidecarText === undefined ? {} : { sidecarFrontmatter: sidecar?.frontmatter, sidecarFrontmatterFromSource: true }),
  });
  const review = analyzeNotebookSubject({ kind, name, path: file.path, frontmatter, content: source, activity, molbioId, ...fields }, context);
  const needsReview = notebookRowMatchesSavedView({ review, reviewState: fields.reviewState }, "needs-review");
  const value = fm["molbio-status"] ?? fm.status;
  const recorded = typeof value === "string" ? value.trim().replace(/[-_]+/g, " ") : "";
  let status = recorded ? recorded.charAt(0).toUpperCase() + recorded.slice(1) : "—";
  if (needsReview) status = "Needs review";
  else if (!recorded || recorded.toLowerCase() === "needs review") {
    status = fields.reviewState === "reviewed" ? "Reviewed" : fields.reviewState === "dismissed" ? "Review dismissed" : "—";
  }
  return { status, needsReview, sidecarPath, hasParents: fields.parents.length > 0 || typeof frontmatter.source_plasmid === "string" };
}

/** The projects a note is an entry of: its `project` property, for a note in scope that is an entry. One rule for the lookup, and for the question whether one changed note joined a project. */
function projectsOf(app: App, inScope: (path: string) => boolean, path: string, file: TFile | null): string[] {
  if (!file || file.path !== path || file.extension !== "md" || !inScope(path)) return [];
  return entryProjectPaths(app, inScope, file, app.metadataCache.getFileCache(file));
}

function projectLinks(app: App) {
  const inScope = entryScope(app);
  const members = new Map<string, Set<string>>();
  const backlinks = new Map<string, Set<string>>();
  const outgoing = new Map<string, { projects: string[]; links: string[] }>();
  const update = (path: string, file: TFile | null) => {
    const previous = outgoing.get(path);
    const source = file?.extension === "md" && inScope(path) ? file : null;
    const projects = projectsOf(app, inScope, path, file);
    const links = source ? Object.keys(app.metadataCache.resolvedLinks?.[path] ?? {}) : [];
    for (const [map, before, after] of [[members, previous?.projects, projects], [backlinks, previous?.links, links]] as const) {
      for (const target of before ?? []) {
        const sources = map.get(target);
        sources?.delete(path);
        if (!sources?.size) map.delete(target);
      }
      for (const target of after) {
        if (!map.has(target)) map.set(target, new Set());
        map.get(target)!.add(path);
      }
    }
    if (projects.length || links.length) outgoing.set(path, { projects, links });
    else outgoing.delete(path);
    const before = previous?.projects ?? [];
    return before.length !== projects.length || before.some((target) => !projects.includes(target));
  };
  for (const file of app.vault.getMarkdownFiles()) update(file.path, file);
  return { inScope, members, backlinks, update };
}

interface ProjectLinkStore {
  links: ReturnType<typeof projectLinks>;
  users: number;
  listeners: Set<(scopeChanged: boolean) => void>;
  reviewContext?: ReturnType<typeof notebookEntryReviewContext>;
  stop(): void;
}

const openProjectLinks = new WeakMap<App, ProjectLinkStore>();

export function retainProjectLinks(app: App, listener?: (scopeChanged: boolean) => void): () => void {
  let held = openProjectLinks.get(app);
  if (!held) {
    const store: ProjectLinkStore = { links: projectLinks(app), users: 0, listeners: new Set(), stop: () => {} };
    const notify = (scopeChanged: boolean) => store.listeners.forEach((listener) => listener(scopeChanged));
    let templates = entryTemplatesFolder(app);
    const rebuild = () => {
      templates = entryTemplatesFolder(app);
      store.links = projectLinks(app);
      store.reviewContext = undefined;
      notify(true);
    };
    const checkTemplates = () => { if (entryTemplatesFolder(app) !== templates) rebuild(); };
    const update = (file: TFile) => {
      checkTemplates();
      if (store.links.update(file.path, file)) notify(false);
    };
    const remove = (file: TFile) => { if (store.links.update(file.path, null)) notify(false); };
    const refs = [app.metadataCache.on("changed", update), app.metadataCache.on("resolve", update),
      app.metadataCache.on("deleted", remove)];
    const manifestChanged = (file: { path: string }) => { if (exportRootsFromPaths([file.path]).size) rebuild(); };
    const vaultRefs = [app.vault.on?.("create", manifestChanged), app.vault.on?.("delete", manifestChanged),
      app.vault.on?.("rename", (file, oldPath) => {
        if (!("extension" in file) || exportRootsFromPaths([oldPath, file.path]).size) { rebuild(); return; }
        const removed = store.links.update(oldPath, null);
        const added = store.links.update(file.path, file as TFile);
        if (removed || added) notify(false);
      })];
    const offScope = getVaultNoteIndex(app)?.subscribe(() => {
      store.reviewContext = undefined;
      checkTemplates();
    });
    store.stop = () => {
      refs.forEach((ref) => app.metadataCache.offref?.(ref));
      vaultRefs.forEach((ref) => { if (ref) app.vault.offref?.(ref); });
      offScope?.();
    };
    openProjectLinks.set(app, store);
    held = store;
  }
  const store = held;
  store.users++;
  if (listener) store.listeners.add(listener);
  return () => {
    if (listener) store.listeners.delete(listener);
    if (--store.users) return;
    store.stop();
    openProjectLinks.delete(app);
  };
}

export function projectEntryCounts(app: App, projectPaths: readonly string[], include?: (path: string) => boolean): Map<string, number> {
  if (!projectPaths.length) return new Map();
  const { members, inScope } = openProjectLinks.get(app)?.links ?? projectLinks(app);
  return new Map(projectPaths.filter(inScope).map((path) => {
    const paths = members.get(path);
    return [path, paths && include ? [...paths].filter(include).length : paths?.size ?? 0];
  }));
}

/** A sidebar listing needs the same order as the overview without computing review status. */
function projectEntryFiles(app: App, paths: Iterable<string>) {
  const entries = [...paths].flatMap(path => {
    const file = app.vault.getFileByPath(path);
    const fm = file && app.metadataCache.getFileCache(file)?.frontmatter;
    if (!file || !fm) return [];
    const created = typeof fm.created === "string" ? fm.created : "";
    const parsed = Date.parse(created);
    const time = Number.isFinite(parsed) ? parsed : file.stat.ctime;
    return [{ file, fm, time, date: localDate(Number.isFinite(parsed) ? created : time) }];
  });
  return entries.sort((a, b) => b.time - a.time || b.file.stat.ctime - a.file.stat.ctime || a.file.path.localeCompare(b.file.path));
}

export function projectEntries(app: App, projectPath: string): ProjectEntry[] {
  const store = openProjectLinks.get(app);
  const lookup = store?.links ?? projectLinks(app);
  const paths = lookup.members.get(projectPath);
  if (!paths?.size) return [];
  const index = getVaultNoteIndex(app);
  const context = store?.reviewContext ?? notebookEntryReviewContext(index?.query({ includeExports: false, excludeShareExports: true }).flatMap((entry) => {
    if (!entry.notebookRelevant || !lookup.inScope(entry.path)) return [];
    const frontmatter = readCloningNoteMetadata(entry.sourceText ?? "", entry.frontmatter);
    return [{ path: entry.path, name: noteDisplayName({ path: entry.path, frontmatter: entry.frontmatter }).title,
      molbioId: notebookEntryIdentity(entry.notebookKind, entry.frontmatter, frontmatter) }];
  }) ?? [...paths].map((path) => ({ path, name: path })));
  if (store && index?.readyState) store.reviewContext = context;
  return projectEntryFiles(app, paths).map(({ file, fm, time, date }) => {
    const indexed = index?.get(file.path);
    const source = indexed?.mtime === file.stat.mtime && indexed?.size === file.stat.size ? indexed?.sourceText : undefined;
    return { file, time, date,
      ...entryStatus(app, file, source !== undefined ? indexed?.frontmatter ?? {} : fm, source ?? "", context) };
  });
}

interface ProjectResource {
  file: TFile;
  name: string;
  heading?: string;
}

interface ProjectResources {
  constructs: ProjectResource[];
  primers: ProjectResource[];
  stocks: ProjectResource[];
  /** Evidence the project's notes do not list in their own properties: files they link or embed, outputs that link back, and what linked constructs and stocks register. */
  evidence: NotebookEvidenceReference[];
  paths: Set<string>;
}

const EVIDENCE_KINDS = new Set(["artifact", "dataset", "result", "operation-report", "msa", "trace"]);
const ATTACHMENT_EXCLUSIONS = new Set(["md", "canvas", "base"]);
/** A link that names a file, not a note: `[[pbr322.gb]]`, not `[[Protocol v1.2]]`. */
const attachmentName = (link: string) => /\.[a-z][a-z\d]{1,5}$/i.test(link) && !/\.(?:md|canvas|base)$/i.test(link);

/** Read saved links and attachments without opening or changing their notes. */
function projectResources(app: App, project: TFile, entries: readonly { file: TFile }[], backlinkPaths: readonly string[],
  deletedPath?: string, linked?: Set<string>): ProjectResources {
  const index = getVaultNoteIndex(app);
  const inScope = openProjectLinks.get(app)?.links.inScope ?? entryScope(app);
  const constructs = new Map<string, ProjectResource>();
  const primers = new Map<string, ProjectResource>();
  const stocks = new Map<string, ProjectResource>();
  const evidence = new Map<string, NotebookEvidenceReference>();
  const paths = new Set<string>();
  const scopedFile = (file: TFile | null) => {
    if (!file || file.path === deletedPath || !inScope(file.path)) return null;
    paths.add(file.path);
    return file;
  };
  /** One listing per file: a second record of it adds its recorded checksums to the first. */
  const listEvidence = (key: string, reference: NotebookEvidenceReference) => {
    const listed = evidence.get(key);
    if (listed) absorbNotebookEvidenceReference(listed, reference);
    else evidence.set(key, reference);
  };
  const visit = (file: TFile, heading: string, includeResources: boolean, evidenceLink: boolean, owner?: string) => {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    if (fm?.["molbio-template-label"] || isRepairStubFrontmatter(fm)) return;
    if (includeResources) linked?.add(file.path);
    const indexed = index?.get(file.path);
    const current = indexed && indexed.mtime === file.stat.mtime && indexed.size === file.stat.size ? indexed : undefined;
    const kind = current?.notebookKind ?? classifyNotebookKind({ frontmatter: fm, path: file.path });
    const stockProperties = current ? current.frontmatter : fm;
    if (includeResources && (kind === "plasmid" || current?.hasPlasmidBlock)) {
      constructs.set(file.path, { file, name: file.basename });
    } else if (includeResources && kind === "primer-library") {
      const key = `${file.path}${heading ? `#${heading}` : ""}`;
      const records: unknown[] = Array.isArray(fm?.primers) ? fm.primers : [];
      const picked = records.find((row) => {
        const name = (row as { name?: unknown } | null)?.name;
        return typeof name === "string" && primerLinkHeading(name) === heading;
      }) as { name: string } | undefined;
      if (picked) primers.set(key, { file, name: picked.name, heading });
      else if (!heading) primers.set(key, { file, name: `${file.basename} (library)` });
    } else if (includeResources && (kind === "inventory" || hasInventoryKind(stockProperties?.["molbio-kind"]))) {
      const storedName = stockProperties?.name;
      const name = typeof storedName === "string" ? storedName.trim() : "";
      stocks.set(file.path, { file, name: name || file.basename });
    } else if (EVIDENCE_KINDS.has(kind) || evidenceLink) {
      listEvidence(file.path, { name: file.name, path: file.path, owner });
    }
  };
  const collect = (source: TFile, includeResources: boolean) => {
    const cache: CachedMetadata | null = app.metadataCache.getFileCache(source);
    const refs = [...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? [])];
    const visited = new Set<string>();
    for (const reference of refs) {
      const [rawLink, ...subpath] = reference.link.split("#");
      const link = rawLink.trim();
      const path = `[[${link}]]`;
      const resolved = link ? resolveNotebookEvidenceFile(app, path, source.path) : null;
      if (/^\.\.?[\\/]/.test(link)) {
        const cached = app.metadataCache.getFirstLinkpathDest(link, source.path);
        if (cached && cached.path !== resolved?.path) visited.add(cached.path);
      }
      const file = scopedFile(resolved);
      if (!file || file === source) {
        // A linked file that has been trashed stays listed as a missing file, instead of leaving Evidence with no trace of it.
        if (attachmentName(link) && (!resolved || resolved.path === deletedPath)) listEvidence(notebookEvidenceKey(app, path, source.path) ?? path, {
          name: link.split("/").pop() ?? link, path, owner: source.path,
        });
        continue;
      }
      visited.add(file.path);
      const evidenceProperty = "key" in reference && typeof reference.key === "string"
        && /^(?:evidence|artifacts|molbio-artifacts)(?:\.|$)/.test(reference.key);
      visit(file, subpath.join("#"), includeResources, evidenceProperty || !ATTACHMENT_EXCLUSIONS.has(file.extension.toLowerCase()), source.path);
    }
    // The index also knows resolved Markdown references and the written target paths of attachments.
    for (const path of Object.keys(app.metadataCache.resolvedLinks?.[source.path] ?? {})) {
      if (!visited.has(path)) {
        const file = scopedFile(app.vault.getFileByPath(path));
        if (file && file !== source) visit(file, "", includeResources, !ATTACHMENT_EXCLUSIONS.has(file.extension.toLowerCase()), source.path);
      }
    }
    // The project's and its entries' own properties are read for their artifacts by the Evidence summary. What a linked
    // construct or stock records is read the way Evidence reads it: a stored path or link names a file, a filename does not.
    if (!includeResources) {
      for (const artifact of notebookArtifactReferences(cache?.frontmatter)) {
        const resolved = resolveNotebookEvidenceFile(app, artifact.path, source.path);
        const target = scopedFile(resolved);
        if (resolved && !target && resolved.path !== deletedPath) continue;
        const key = notebookEvidenceKey(app, artifact.path, source.path);
        listEvidence(key ?? `${source.path}#${artifact.name}`, {
          name: target?.name ?? artifact.name, ...(artifact.path ? { path: target?.path ?? artifact.path } : {}), hashes: artifact.hashes, owner: source.path,
        });
      }
    }
  };
  collect(project, true);
  for (const { file } of entries) {
    const indexed = index?.get(file.path);
    if (indexed?.file === file && indexed.hasPlasmidBlock) constructs.set(file.path, { file, name: file.basename });
    collect(file, true);
  }
  // Output notes can link back to an entry even when no output link was added to the entry itself.
  const sourcePaths = new Set([project.path, ...entries.map(({ file }) => file.path)]);
  for (const path of backlinkPaths) {
    if (sourcePaths.has(path)) continue;
    const file = scopedFile(app.vault.getFileByPath(path));
    if (file) visit(file, "", true, false);
  }
  for (const { file } of [...constructs.values(), ...stocks.values()]) {
    if (!sourcePaths.has(file.path)) collect(file, false);
  }
  const sorted = (items: Map<string, ProjectResource>) => [...items.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.file.path.localeCompare(b.file.path));
  return { constructs: sorted(constructs), primers: sorted(primers), stocks: sorted(stocks), evidence: [...evidence.values()].sort((a, b) => (a.path ?? "").localeCompare(b.path ?? "") || a.name.localeCompare(b.name)), paths };
}

/** Expand a single sidebar project using the same membership, order and stock links as its overview. */
export function projectNavigatorContents(app: App, project: TFile) {
  const { members, backlinks, inScope } = openProjectLinks.get(app)?.links ?? projectLinks(app);
  const linked = new Set<string>();
  if (!inScope(project.path)) return { entries: [], stocks: [], linked };
  const entries = projectEntryFiles(app, members.get(project.path) ?? []).map(({ file }) => ({ file, name: file.basename }));
  const sources = [...new Set(entries.flatMap(({ file }) => [...backlinks.get(file.path) ?? []]))].sort();
  const { stocks } = projectResources(app, project, entries, sources, undefined, linked);
  // Reports can cite a project or one of its entries without a reciprocal link.
  for (const path of backlinks.get(project.path) ?? []) if (inScope(path)) linked.add(path);
  for (const { file } of entries) linked.add(file.path);
  linked.delete(project.path);
  return { entries, stocks, linked };
}

/** What a project's Evidence covers besides its own notes: the files its entries and linked constructs and stocks record or link to. The overview and Notebook's detail share it. */
export function projectEvidenceScope(app: App, project: TFile, entries: readonly ProjectEntry[]): NotebookEvidenceScope {
  const scope: NotebookEvidenceScope = { linked: [] };
  let entryPaths = new Set<string>();
  /** The entries, the files and the notes whose change matters, read together from the project's membership as it is now. */
  const read = (currentEntries: readonly ProjectEntry[]) => {
    const { members, backlinks, inScope } = openProjectLinks.get(app)?.links ?? projectLinks(app);
    entryPaths = new Set(members.get(project.path));
    const sources = [...new Set([...entryPaths].flatMap((path) => [...backlinks.get(path) ?? []]))].sort();
    const resources = projectResources(app, project, currentEntries, sources);
    scope.members = [project, ...currentEntries.map(({ file }) => file)];
    scope.constructs = resources.constructs.map(({ file }) => file);
    scope.linked = resources.evidence;
    scope.dependencies = resources.paths;
    scope.inScope = inScope;
  };
  read(entries);
  scope.refresh = () => read(projectEntries(app, project.path));
  scope.admits = (path) => {
    if (exportRootsFromPaths([path]).size) return true;
    const file = app.vault.getFileByPath(path);
    if (!file || file.extension !== "md" || !scope.inScope?.(path)) return false;
    if (Object.keys(app.metadataCache.resolvedLinks?.[path] ?? {}).some(target => entryPaths.has(target))) return true;
    return projectsOf(app, scope.inScope, path, file).includes(project.path);
  };
  return scope;
}

/** Home reports the standing of saved direct reviews on constructs in this project. */
export function mountProjectVerificationStanding(app: App, project: TFile, status: HTMLElement): () => void {
  const releaseLinks = retainProjectLinks(app, scopeChanged => { if (scopeChanged) refresh(); });
  const scope = projectEvidenceScope(app, project, projectEntries(app, project.path));
  let notes: NotebookEvidenceNote[] = [];
  let pending: AbortController | undefined;
  const refresh = () => {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    scope.refresh?.();
    const reviews = (scope.constructs ?? []).flatMap(file => {
      const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
      const record = readMolBioFrontmatterRecord(frontmatter).verification;
      return record?.verifiedAt && (record.status === "verified" || record.status === "warning")
        ? [{ note: { path: file.path, frontmatter }, record }] : [];
    });
    notes = reviews.map(({ note }) => note);
    status.hidden = true;
    if (!reviews.length) return;
    const eligible = reviews.filter(({ note, record }) => {
      const trace = resolveNotebookEvidenceFile(app, record.traceFile, note.path);
      return (!trace || scope.inScope?.(trace.path) !== false)
        && !record.reviewedSources?.some(source => scope.inScope?.(source.path) === false);
    }).map(({ note }) => note);
    const current = new Set<string>();
    void checkNotebookDirectReviews(app, eligible, (path, state) => {
      if (state === "current") current.add(path);
    }, controller.signal).then(() => {
      if (controller.signal.aborted) return;
      const recheck = reviews.length - current.size;
      const verified = reviews.filter(({ note, record }) => record.status === "verified" && current.has(note.path)).length;
      const warnings = current.size - verified;
      status.setText([
        recheck && `${recheck} sequence ${recheck === 1 ? "review" : "reviews"} to re-check`,
        warnings && `${warnings} sequence ${warnings === 1 ? "review" : "reviews"} with warnings`,
        verified && `${verified} current sequence ${verified === 1 ? "review" : "reviews"}`,
      ].filter(Boolean).join(" · "));
      status.hidden = false;
    });
  };
  const stopWatching = watchEvidenceFiles(app, () => notes, refresh, scope);
  refresh();
  return () => { pending?.abort(); stopWatching(); releaseLinks(); };
}

export function renderProjectEntries(
  el: HTMLElement,
  entries: ReturnType<typeof projectEntries>,
  onOpen: (file: TFile, event: MouseEvent) => void,
  onCreate?: () => void,
): void {
  el.empty();
  const heading = el.createDiv({ cls: "molbio-project-entries-heading" });
  heading.createEl("h5", { text: onCreate ? "Entries" : `Entries (${entries.length})` });
  if (onCreate) {
    const button = heading.createEl("button", { text: "New entry in this project", attr: { type: "button" } });
    button.addEventListener("click", onCreate);
    button.dataset.projectFocus = "create";
  }
  if (entries.length === 0) {
    el.createDiv({ cls: "molbio-project-entries-empty", text: onCreate ? "New entries start with this project selected." : "No entries in this project yet." });
    return;
  }
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { file } of entries) {
    if (names.has(file.basename)) duplicates.add(file.basename);
    names.add(file.basename);
  }
  const table = el.createEl("table", { attr: { "aria-label": "Project entries" } });
  const head = table.createEl("thead").createEl("tr");
  for (const text of ["Entry", "Date", "Status"]) head.createEl("th", { text, attr: { scope: "col" } });
  const body = table.createEl("tbody");
  for (const { file, date, status } of entries) {
    const row = body.createEl("tr");
    projectLink(row.createEl("td"), file.path, duplicates.has(file.basename) ? file.path.slice(0, -3) : file.basename,
      `entry:${file.path}`, (event) => onOpen(file, event));
    row.createEl("td").createEl("time", { text: date, attr: { datetime: date } });
    row.createEl("td", { text: status });
  }
}

function projectLink(el: HTMLElement, path: string, name: string, focusKey: string, onOpen: (event: MouseEvent) => void): void {
  const link = el.createEl("a", { cls: "internal-link", text: name, attr: { href: path, "data-href": path } });
  link.dataset.projectFocus = focusKey;
  link.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onOpen(event);
  });
}

function renderProjectResources(app: App, el: HTMLElement, project: TFile, resources: ProjectResources, evidenceRow: HTMLElement): void {
  const facts = el.createEl("dl", { cls: "molbio-project-resources" });
  const groups = [["Constructs", resources.constructs], ["Primers", resources.primers], ["Stocks", resources.stocks]] as const;
  for (const [label, items] of groups) {
    if (!items.length) continue;
    const row = facts.createDiv();
    row.createEl("dt", { text: label });
    const value = row.createEl("dd");
    const names = new Map<string, number>();
    for (const { name } of items) names.set(name, (names.get(name) ?? 0) + 1);
    items.forEach(({ file, name, heading }, index) => {
      if (index > 0) value.append(", ");
      const path = heading ? `${file.path}#${heading}` : file.path;
      const label = names.get(name) === 1 ? name : `${name} (${file.path})`;
      projectLink(value, path, label, `resource:${path}`, (event) => {
        if (heading) void app.workspace.openLinkText(path, project.path, Boolean(Keymap.isModEvent(event)));
        else void openMolBioNote(app, file, event);
      });
    });
  }
  facts.append(evidenceRow);
}

/** Like the inventory card, this subscribes only while its note is displayed. */
export function mountProjectEntriesCard(app: App, el: HTMLElement, project: TFile): () => void {
  const releaseLinks = retainProjectLinks(app, (scopeChanged) => { if (scopeChanged) refresh(); });
  const lookup = openProjectLinks.get(app)!;
  el.classList.add("molbio-project-entries", "molbio-project-entries-note", "molbio-print-screen");
  const index = getVaultNoteIndex(app);
  const evidenceRow = el.ownerDocument.createElement("div");
  evidenceRow.createEl("dt", { text: "Evidence" });
  const evidenceValue = evidenceRow.createEl("dd");
  const summary = evidenceValue.createSpan();
  const details = evidenceValue.createEl("button", { text: "Evidence details", attr: { type: "button" } });
  details.dataset.projectFocus = "evidence";
  // One scope for the project and its entries: a file counts once, and files only an entry's text links to are included.
  const scope: NotebookEvidenceScope = { linked: [] };
  let evidenceFiles: TFile[] = [];
  let notes: NotebookEvidenceNote[] = [];
  let linkedKey = "";
  let overview = false;
  let stopWatching: (() => void) | undefined;
  const evidenceNotes = () => evidenceFiles.map(file => ({ path: file.path, frontmatter: app.metadataCache.getFileCache(file)?.frontmatter }));
  const refreshEvidence = () => {
    notes = evidenceNotes();
    renderEvidenceSummary(summary, app, notes, undefined, scope);
  };
  const stopEvidence = () => {
    stopWatching?.();
    stopWatching = undefined;
    evidenceFiles = [];
    notes = [];
    scope.linked = [];
    scope.members = [];
    scope.constructs = [];
    scope.dependencies = undefined;
    linkedKey = "";
    evidenceRow.remove();
  };
  details.addEventListener("click", () => {
    const entries = projectEntries(app, project.path);
    new NotebookEvidenceModal(app, [project, ...entries.map(({ file }) => file)], undefined, projectEvidenceScope(app, project, entries)).open();
  });
  /** The row shows next to the overview, or alone for a project whose only evidence is recorded in its own properties or in an alignment built against it. */
  const evidenceShown = () => overview || hasNotebookEvidence(app, evidenceNotes(), scope);
  const onEvidenceChange = () => {
    refreshEvidence();
    if (el.contains(evidenceRow) !== evidenceShown()) refresh();
  };
  let previous: string | undefined;
  let watched = new Map<string, VaultNoteIndexEntry | null | undefined>();
  let identities = new Set<string>();
  let identityPaths = "";
  let constructPaths = new Set<string>();
  let linksSignature = "";
  const evidence = new Map<string, {
    paths: string[];
    controller: AbortController;
    result?: { hashes: SangerReviewEvidenceHashes; fingerprintsOf(source: string, path: string): ReadonlySet<string> };
    /** For a construct's saved direct verdict (keyed `direct:<path>`): what Evidence says once it has checked. */
    current?: boolean;
  }>();
  const invalidateEvidence = (path: string) => {
    for (const [review, check] of evidence) {
      if (!check.paths.includes(path)) continue;
      check.controller.abort();
      evidence.delete(review);
    }
  };
  let teamMode = teamInventoryAccessMode(app.vault);
  const relatedPaths = () => [...new Set([...identities].flatMap((id) => index?.identityPathCandidates(id) ?? []))].sort();
  const identitiesFor = (files: readonly { file: TFile }[], inventory: boolean) => files.flatMap(({ file }) => {
    const keys = noteIdentityKeys(app.metadataCache.getFileCache(file)?.frontmatter ?? null, inventory);
    return [...keys.molbio, ...keys.inventory];
  });
  const linkInputs = () => {
    const { members, backlinks } = lookup.links;
    const paths = [...members.get(project.path) ?? []].sort();
    const sources = [...new Set(paths.flatMap((path) => [...backlinks.get(path) ?? []]))].sort();
    return { sources, signature: JSON.stringify([project.path, paths, sources]) };
  };
  const render = (entries: ProjectEntry[], resources: ProjectResources, queue: ReturnType<typeof projectWorkQueue>["rows"], showEvidence: boolean) => {
    const signature = JSON.stringify([
      project.path, entries.map(({ file, date, status }) => [file.path, date, status]), showEvidence,
      [resources.constructs, resources.primers, resources.stocks].map((group) => group.map(({ file, name, heading }) => [file.path, name, heading])),
      queue.map(({ file, name, reason, label, stockId, reviewPath }) => [file.path, name, reason, label, stockId, reviewPath]),
    ]);
    if (signature === previous) return;
    previous = signature;
    const focused = el.ownerDocument.activeElement;
    const focusKey = el.contains(focused) ? focused?.getAttribute("data-project-focus") : null;
    renderProjectEntries(el, entries, (file, event) => void openMolBioNote(app, file, event), () => {
      void import("./notebook-entry-modal")
        .then(({ NotebookEntryModal }) => {
          new NotebookEntryModal(app, undefined, undefined, { project }).open();
        })
        .catch((error) => notify.error("Open notebook entry", error));
    });
    if (showEvidence) renderProjectResources(app, el, project, resources, evidenceRow);
    if (entries.length || queue.length) renderProjectWorkQueue(el, queue);
    if (focusKey) {
      const controls = Array.from(el.querySelectorAll<HTMLElement>("[data-project-focus]"));
      const restore = controls.find((control) => control.dataset.projectFocus === focusKey) ?? controls[0];
      restore?.focus({ preventScroll: true });
    }
  };
  let parentedReview = "";
  const reviewSignature = (entries: readonly ProjectEntry[]) =>
    JSON.stringify(entries.filter(({ hasParents }) => hasParents).map(({ file, needsReview }) => [file.path, needsReview]));
  const refresh = (deletedPath?: string, currentEntries?: ProjectEntry[]) => {
    if (!lookup.links.inScope(project.path)) {
      previous = undefined;
      parentedReview = "[]";
      watched.clear();
      for (const check of evidence.values()) check.controller.abort();
      evidence.clear();
      stopEvidence();
      el.empty();
      return;
    }
    const { sources, signature } = linkInputs();
    linksSignature = signature;
    teamMode = teamInventoryAccessMode(app.vault);
    const entries = currentEntries ?? projectEntries(app, project.path);
    parentedReview = reviewSignature(entries);
    const resources = projectResources(app, project, entries, sources, deletedPath);
    const queue = projectWorkQueue(app, entries, resources, lookup.links.inScope, deletedPath);
    const { rows, dependencies, directInputs } = queue;
    const reviewInputs = new Map([...queue.reviewInputs, ...[...directInputs].map(([path, { paths }]) => [`direct:${path}`, paths] as const)]);
    constructPaths = new Set(resources.constructs.map(({ file }) => file.path));
    identities = new Set([...identitiesFor(entries, false), ...identitiesFor(resources.stocks, true)]);
    const related = relatedPaths();
    identityPaths = JSON.stringify(related);
    watched = new Map([project.path, ...entries.flatMap(({ file, sidecarPath }) => [file.path, sidecarPath]), ...resources.paths, ...dependencies, ...related]
      .map((path) => [path, index?.get(path)]));
    for (const [path, check] of evidence) {
      const paths = reviewInputs.get(path);
      if (paths?.length === check.paths.length && paths.every((input, i) => input === check.paths[i])) continue;
      check.controller.abort();
      evidence.delete(path);
    }
    const files = [project, ...entries.map(({ file }) => file)];
    scope.members = files;
    scope.constructs = resources.constructs.map(({ file }) => file);
    scope.dependencies = resources.paths;
    scope.inScope = lookup.links.inScope;
    const linked = JSON.stringify([scope.constructs.map(file => file.path),
      resources.evidence.map(({ name, path, hashes, owner }) => [name, path, hashes, owner])]);
    if (files.length !== notes.length || files.some((file, i) => file !== evidenceFiles[i] || file.path !== notes[i].path) || linked !== linkedKey) {
      evidenceFiles = files;
      scope.linked = resources.evidence;
      linkedKey = linked;
      refreshEvidence();
    }
    stopWatching ??= watchEvidenceFiles(app, () => notes, onEvidenceChange, scope);
    overview = entries.length > 0 || resources.evidence.length > 0 || resources.constructs.length > 0 || resources.primers.length > 0 || resources.stocks.length > 0;
    render(entries, resources, rows.filter((row) => !row.verifiedWith?.((path) => evidence.get(path)?.result)
      && !row.verifiedDirectly?.((path) => evidence.get(`direct:${path}`)?.current)), evidenceShown());
    for (const [path, paths] of reviewInputs) {
      if (evidence.has(path)) continue;
      const controller = new AbortController();
      const check: NonNullable<ReturnType<typeof evidence.get>> = { paths, controller };
      evidence.set(path, check);
      const direct = directInputs.get(path.replace(/^direct:/, ""));
      if (path.startsWith("direct:") && direct) {
        void directReviewIsCurrent(app, direct.note, controller.signal).then((current) => {
          if (controller.signal.aborted) return;
          check.current = current;
          refresh();
        }).catch(() => { /* Keep the review action when Evidence cannot check the verdict. */ });
        continue;
      }
      void import("./sanger-msa/sanger-msa-document").then(async ({ loadSangerReviewEvidenceHashes, sangerReferenceFingerprints }) => {
        if (controller.signal.aborted) return;
        const hashes = await loadSangerReviewEvidenceHashes(containedApp(app, lookup.links.inScope), [path], controller.signal);
        if (controller.signal.aborted) return;
        check.result = { hashes, fingerprintsOf: sangerReferenceFingerprints };
        refresh();
      }).catch(() => { /* Keep the review action when its evidence cannot be checked. */ });
    }
  };
  const changed = (file: TFile) => {
    const reference = readBuiltAgainst(app, file);
    if (watched.has(file.path) || (reference && constructPaths.has(reference)) || linkInputs().signature !== linksSignature) {
      refresh();
      if (reference && constructPaths.has(reference)) watched.set(file.path, index?.get(file.path));
    }
  };
  const deleted = (file: { path: string }) => {
    invalidateEvidence(file.path);
    if (watched.has(file.path) || linkInputs().signature !== linksSignature) refresh(file.path);
  };
  const refs = [
    app.metadataCache.on("changed", (file) => { invalidateEvidence(file.path); changed(file); }),
    app.metadataCache.on("resolve", changed),
    app.metadataCache.on("deleted", deleted),
    app.metadataCache.on("resolved", () => { if (linkInputs().signature !== linksSignature) refresh(); }),
  ];
  const vaultRefs = [app.vault.on?.("rename", (_file, oldPath) => deleted({ path: oldPath })),
    app.vault.on?.("modify", (file) => {
      if ([...evidence.values()].some((check) => check.paths.includes(file.path))) {
        invalidateEvidence(file.path);
        refresh();
      } else if ("extension" in file && file.extension !== "md" && watched.has(file.path)) refresh();
    }),
    app.vault.on?.("delete", deleted)];
  const onTeamInventory = (): void => { if (watched.size && teamMode !== teamInventoryAccessMode(app.vault)) refresh(); };
  const teamEvents = app.workspace as unknown as { on?(name: "molbio:team-inventory-changed", callback: () => void): EventRef };
  const teamRef = teamEvents.on?.("molbio:team-inventory-changed", onTeamInventory);
  const unsubscribe = index?.subscribe(() => {
    const updated = [...watched].filter(([path, entry]) => index.get(path) !== entry);
    for (const [path] of updated) invalidateEvidence(path);
    if (teamMode !== teamInventoryAccessMode(app.vault) || JSON.stringify(relatedPaths()) !== identityPaths || updated.length) refresh();
    else if (parentedReview !== "[]") {
      const entries = projectEntries(app, project.path);
      if (reviewSignature(entries) !== parentedReview) refresh(undefined, entries);
    }
  });
  refresh();
  if (index && !index.readyState) void index.ensureReady().catch(() => { /* Keep the metadata-only overview if the index cannot load. */ });
  return () => {
    stopEvidence();
    for (const check of evidence.values()) check.controller.abort();
    unsubscribe?.();
    refs.forEach((ref) => app.metadataCache.offref(ref));
    vaultRefs.forEach((ref) => { if (ref) app.vault.offref?.(ref); });
    if (teamRef) app.workspace.offref(teamRef);
    releaseLinks();
  };
}
