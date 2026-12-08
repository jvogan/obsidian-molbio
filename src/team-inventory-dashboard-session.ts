/** Machine-local dashboard drafts. No credentials or draft state enter sync. */
import type { App } from "obsidian";
import { promises as fs } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import type { TeamInventoryRuntime } from "./team-inventory-runtime";
import { TeamInventoryDashboard, type TeamInventoryDashboardSavedState } from "./team-inventory-dashboard";
import { parseTeamInventoryDashboardStateFile } from "./team-inventory-dashboard-state";

interface Session {
  dashboard: TeamInventoryDashboard;
  flush(): Promise<void>;
  stop(): void;
}
const sessions = new WeakMap<object, Promise<Session>>();
/** The shared team marker (TEAM_INVENTORY_MARKER); repeated here so this module stays free of the access module. */
const TEAM_MARKER = "_molbio/team-inventory.json";
/** The shared-folder request files (VAULT_REQUESTS_ROOT in the runtime). */
const REQUEST_FILES = "_molbio/team-requests/";

/** A note created or renamed into place that declares itself an inventory stock in its frontmatter. */
function isStockFile(app: App, path: string): boolean {
  if (!path.endsWith(".md")) return false;
  const cache = app.metadataCache as { getCache?: (path: string) => { frontmatter?: Record<string, unknown> } | null } | undefined;
  const frontmatter = cache?.getCache?.(path)?.frontmatter;
  return frontmatter?.["molbio-kind"] === "inventory";
}

async function readDrafts(path: string): Promise<TeamInventoryDashboardSavedState> {
  try {
    const stat = await fs.lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077
      || typeof process.getuid === "function" && stat.uid !== process.getuid()
      || stat.size > 2_000_000) throw new Error("Inventory draft storage needs review; it must be a private owned file.");
    return parseTeamInventoryDashboardStateFile(await fs.readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {drafts:[],reviews:[]};
    throw error;
  }
}

async function createSession(app: App, runtime: TeamInventoryRuntime, onSaveError?: (error: unknown) => void): Promise<Session> {
  const path = join(runtime.directory, "dashboard-drafts.json");
  const saved = await readDrafts(path);
  let queue: Promise<void> = Promise.resolve();
  let queued: string | undefined;
  let stopped = false;
  let savesSuspended = false;
  const save = (state: TeamInventoryDashboardSavedState): Promise<void> => {
    if (savesSuspended) {
      return Promise.reject(new Error("Inventory draft saving is paused because reconnect completed but its reconciled drafts could not be reloaded. Restart Obsidian before editing or saving another inventory request."));
    }
    const contents = JSON.stringify({ version: 2, ...state });
    if (contents === queued) return queue;
    queued = contents;
    const write = queue.catch(() => {}).then(async () => {
      const temporary = `${path}.${randomUUID()}.next`;
      const file = await fs.open(temporary, "wx", 0o600);
      try { await file.writeFile(contents); await file.sync(); }
      finally { await file.close(); }
      await fs.rename(temporary, path);
      const directory = await fs.open(runtime.directory, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    });
    queue = write;
    void write.catch(error => {
      if (queued === contents) queued = undefined;
      onSaveError?.(error);
    });
    return write;
  };
  const dashboard = new TeamInventoryDashboard({
    runtime, context: runtime.localContext(), savedDrafts:saved.drafts,savedReviews:saved.reviews,saveState:save,
    beginStateMigration: async () => {
      savesSuspended = true;
      try { await queue; }
      catch (error) { savesSuspended = false; throw error; }
    },
    finishStateMigration: () => readDrafts(path),
    completeStateMigration: () => { savesSuspended = false; },
    cancelStateMigration: () => { savesSuspended = false; },
  });
  const unsubscribe = dashboard.subscribe(() => {
    if (!stopped && !savesSuspended) void save(dashboard.exportState()).catch(() => {});
  });
  const checked = () => dashboard.requestFilesChanged(); runtime.teamFilesChecked?.add(checked);
  // Stock notes, the team file, the turn-off record and shared-folder requests can change what this dialog shows.
  const changed = (file: { path?: unknown } | null | undefined, oldPath?: unknown) => {
    const paths = [file?.path, oldPath].filter((path): path is string => typeof path === "string" && !!path);
    const relevant = paths.filter(path => path === TEAM_MARKER || dashboard.watches(path) || isStockFile(app, path));
    if (relevant.length) dashboard.noteChanged(relevant);
    if (paths.some(path => path.startsWith(REQUEST_FILES) || path === TEAM_MARKER || path === "_molbio/team-inventory-closed.json")) dashboard.requestFilesChanged();
  };
  const events = [
    app.vault.on("modify", changed), app.vault.on("create", changed),
    app.vault.on("delete", changed), app.vault.on("rename", changed),
  ];
  return {
    dashboard,
    flush: () => queue,
    stop: () => {
      if (stopped) return;
      stopped = true; unsubscribe();
      runtime.teamFilesChecked?.delete(checked);
      for (const event of events) app.vault.offref(event);
    },
  };
}

export async function getTeamInventoryDashboardSession(
  app: App, runtime: TeamInventoryRuntime, onSaveError?: (error: unknown) => void,
): Promise<TeamInventoryDashboard> {
  let session = sessions.get(app.vault);
  if (!session) {
    session = createSession(app, runtime, onSaveError); sessions.set(app.vault, session);
    void session.catch(() => { if (sessions.get(app.vault) === session) sessions.delete(app.vault); });
  }
  return (await session).dashboard;
}

export async function closeTeamInventoryDashboardSession(app: App): Promise<void> {
  const pending = sessions.get(app.vault);
  if (!pending) return;
  const session = await pending;
  session.stop();
  try { await session.flush(); }
  finally { if (sessions.get(app.vault) === pending) sessions.delete(app.vault); }
}
