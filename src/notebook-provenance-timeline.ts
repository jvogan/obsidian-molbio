/**
 * notebook-provenance-timeline.ts — Pure provenance/audit timeline engine.
 *
 * Takes a flat list of `ProvenanceEvent` records harvested from
 * activity logs (note appendices, legacy sidecars and frontmatter, operation
 * reports) and build a temporal DAG that surfaces what
 * happened to a notebook over time.
 *
 * Algorithm:
 *   1. Filter to a target note path when provided. Each event has a `notePath`;
 *      events on a different note are kept only when they appear in the
 *      ancestor chain (their checksum matches the target's parentChecksum).
 *   2. Build parent links via two complementary signals:
 *        a. Same notePath + sequential timestamps → previous event is the
 *           "parent" of the next (single chain per path).
 *        b. parentChecksum on event B equals the checksum of some event A →
 *           A is a parent of B (cross-note transformations like "import
 *           Source.gb produced pUC19.md").
 *   3. Assign lanes per chain (one lane per notePath). Lanes are reused once
 *      their previous event ends (newest-by-time), so non-overlapping chains
 *      collapse into a single column.
 *   4. Produce kindCounts and warnings (orphan parentChecksums, malformed
 *      timestamps, etc.).
 *
 * Pure module: no Obsidian, no DOM, no fs. Designed so the modal viewer and
 * tests share identical behavior.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface ProvenanceEvent {
  id: string;
  /** Milliseconds since epoch. */
  timestamp: number;
  /** Original `YYYY-MM-DD` local calendar day when the source records a date-only value. */
  dateOnly?: string;
  /** Operation kind: "import" | "digest" | "ligation" | "annotate" | "export" | "edit" | string. */
  kind: string;
  /** Optional actor — user, agent slug, or module name. */
  actor?: string;
  /** Vault-relative path of the affected note. */
  notePath: string;
  /** sha256 of the resulting note content (hex). */
  checksum?: string;
  /** sha256 of the input note content (used for cross-note chain walks). */
  parentChecksum?: string;
  /** Human-readable one-liner describing what happened. */
  summary?: string;
  /** Optional additional artifact paths produced by the operation. */
  artifacts?: readonly string[];
  /** Registered-operation result, retained from the durable operation feed. */
  status?: "success" | "failure";
  /** Caller retry/request correlation id, when supplied. */
  requestId?: string;
  /** Sanitized operation failure detail. */
  error?: string;
  // ──────────────────────────────────────────────────────────────────────
  // Temporal Episode fields.
  //
  // When a ProvenanceEvent is projected from an Episode-shape activity
  // entry, these fields carry the supersession/validity trail so the lens
  // can render "X was superseded by Y" arrows directly. They are all
  // optional — legacy events without an Episode shape leave them
  // undefined and the engine falls back to its existing chain logic.
  // ──────────────────────────────────────────────────────────────────────
  /** "Valid from" timestamp (ms since epoch) when distinct from `timestamp`. */
  validFrom?: number;
  /** Id of a later ProvenanceEvent that supersedes this one. */
  invalidatedBy?: string;
  /** Tool/operation slug that emitted the Episode (e.g. `mcp.digest`). */
  source?: string;
}

export interface ProvenanceTimelineNode {
  event: ProvenanceEvent;
  /** Event ids of direct ancestors. */
  parents: string[];
  /** Event ids of direct descendants. */
  children: string[];
  /** Lane index assigned for visualization (constant within a path's chain). */
  lane: number;
  /** Depth = number of ancestors (0 for roots). */
  depth: number;
}

export interface ProvenanceTimeline {
  /** The target path the build was filtered against, or null when "all events". */
  targetPath: string | null;
  /** Nodes sorted by timestamp ascending; ties broken deterministically by id. */
  nodes: ProvenanceTimelineNode[];
  /** Total number of distinct lanes used. */
  laneCount: number;
  /** Histogram of event kinds. */
  kindCounts: Record<string, number>;
  /** Diagnostics surfaced to the UI (orphan parents, bad timestamps, etc.). */
  warnings: string[];
}

/**
 * Lightweight success event produced by `setOperationSuccessHook`. The
 * timeline engine merges these alongside the legacy activity-log events so
 * MCP-driven (or autonomous) operation runs show up in the timeline without
 * requiring a manual "log this" step from the user.
 */
export interface OperationFeedEntry {
  operationName: string;
  /** Milliseconds since epoch. */
  timestamp: number;
  status?: "success" | "failure";
  contextPath?: string;
  actor?: string;
  requestId?: string;
  summary?: string;
  artifacts?: ReadonlyArray<string>;
  error?: string;
}

export interface BuildProvenanceTimelineInput {
  events: readonly ProvenanceEvent[];
  /** Optional target note path. When set, the engine restricts the result to
   *  the target's chain plus its ancestors (followed via parentChecksum). */
  targetPath?: string;
  /**
   * Optional success-hook events harvested from
   * `MolBio/Provenance/operation-feed.ndjson`. Each entry is converted into a
   * synthetic `ProvenanceEvent` (kind = `operation.<operationName>`) and
   * merged into the regular event pipeline.
   */
  operationFeed?: ReadonlyArray<OperationFeedEntry>;
}

// ────────────────────────────────────────────────────────────────────────────
// Public builder
// ────────────────────────────────────────────────────────────────────────────

export function buildProvenanceTimeline(
  input: BuildProvenanceTimelineInput,
): ProvenanceTimeline {
  const warnings: string[] = [];
  const targetPath = input.targetPath?.trim() ? input.targetPath.trim() : null;

  // Step 0: lift the optional operation feed into ProvenanceEvent shape so
  // the rest of the pipeline treats every record uniformly. Feed entries
  // without an explicit contextPath get a sentinel notePath that lets them
  // sort into their own lane without being filtered away by later passes.
  const feedEvents = liftOperationFeed(input.operationFeed, warnings);
  const allEvents: ProvenanceEvent[] =
    feedEvents.length === 0
      ? [...input.events]
      : [...input.events, ...feedEvents];

  // Step 1: sanitize inputs. Drop events with malformed timestamps but record
  // a warning so tests + UI can surface them.
  const cleaned: ProvenanceEvent[] = [];
  const seenIds = new Set<string>();
  for (const raw of allEvents) {
    if (!raw || typeof raw !== "object") {
      warnings.push("Skipped event: payload is not an object.");
      continue;
    }
    if (typeof raw.id !== "string" || raw.id.length === 0) {
      warnings.push("Skipped event without id.");
      continue;
    }
    if (seenIds.has(raw.id)) {
      warnings.push(`Skipped duplicate event id: ${raw.id}.`);
      continue;
    }
    if (!Number.isFinite(raw.timestamp)) {
      warnings.push(`Skipped event ${raw.id}: timestamp is not finite.`);
      continue;
    }
    if (typeof raw.notePath !== "string" || raw.notePath.length === 0) {
      warnings.push(`Skipped event ${raw.id}: missing notePath.`);
      continue;
    }
    seenIds.add(raw.id);
    cleaned.push({
      id: raw.id,
      timestamp: Math.trunc(raw.timestamp),
      ...(typeof raw.dateOnly === "string" && parseLocalDateOnlySpan(raw.dateOnly)
        ? { dateOnly: raw.dateOnly.trim() }
        : {}),
      kind: typeof raw.kind === "string" && raw.kind.trim().length > 0
        ? raw.kind.trim()
        : "other",
      actor: typeof raw.actor === "string" && raw.actor.trim().length > 0
        ? raw.actor.trim()
        : undefined,
      notePath: raw.notePath.trim(),
      checksum: typeof raw.checksum === "string" && raw.checksum.trim().length > 0
        ? raw.checksum.trim().toLowerCase()
        : undefined,
      parentChecksum:
        typeof raw.parentChecksum === "string" && raw.parentChecksum.trim().length > 0
          ? raw.parentChecksum.trim().toLowerCase()
          : undefined,
      summary: typeof raw.summary === "string" && raw.summary.length > 0
        ? raw.summary
        : undefined,
      artifacts: Array.isArray(raw.artifacts)
        ? raw.artifacts.filter((a): a is string => typeof a === "string" && a.length > 0)
        : undefined,
      status: raw.status === "success" || raw.status === "failure"
        ? raw.status
        : undefined,
      requestId:
        typeof raw.requestId === "string" && raw.requestId.trim().length > 0
          ? raw.requestId.trim().slice(0, 128)
          : undefined,
      error:
        typeof raw.error === "string" && raw.error.trim().length > 0
          ? raw.error.trim().slice(0, 2_000)
          : undefined,
      // Episode fields — passed through verbatim when present.
      validFrom: Number.isFinite(raw.validFrom)
        ? Math.trunc(raw.validFrom as number)
        : undefined,
      invalidatedBy:
        typeof raw.invalidatedBy === "string" && raw.invalidatedBy.trim().length > 0
          ? raw.invalidatedBy.trim()
          : undefined,
      source:
        typeof raw.source === "string" && raw.source.trim().length > 0
          ? raw.source.trim()
          : undefined,
    });
  }

  // Step 2: index events by checksum (for cross-note chain walks) and by
  // notePath (for same-path sequential chains).
  const byChecksum = new Map<string, ProvenanceEvent[]>();
  const byPath = new Map<string, ProvenanceEvent[]>();
  for (const ev of cleaned) {
    if (ev.checksum) {
      const list = byChecksum.get(ev.checksum) ?? [];
      list.push(ev);
      byChecksum.set(ev.checksum, list);
    }
    const pathList = byPath.get(ev.notePath) ?? [];
    pathList.push(ev);
    byPath.set(ev.notePath, pathList);
  }
  // Sort each path's events by timestamp ascending so we can chain them.
  for (const list of byPath.values()) {
    list.sort(compareEvents);
  }

  // Step 3: derive parent edges.
  //   - parentChecksum links: any event B whose parentChecksum matches the
  //     checksum of some earlier event A creates A → B. This is the primary
  //     signal for cross-note "this output came from that input" links.
  //   - same-path chain: within a single notePath, consecutive events form a
  //     chain (prev → current). This is the secondary signal so a note that
  //     sees multiple edits without explicit checksums still threads.
  const parentMap = new Map<string, Set<string>>(); // child id → parent ids
  for (const ev of cleaned) parentMap.set(ev.id, new Set());

  for (const ev of cleaned) {
    if (ev.parentChecksum) {
      const candidates = byChecksum.get(ev.parentChecksum);
      if (!candidates || candidates.length === 0) {
        warnings.push(
          `Event ${ev.id} references parentChecksum ${shortHash(ev.parentChecksum)} but no event has that checksum.`,
        );
        continue;
      }
      // Pick the latest event with the matching checksum that occurred *before*
      // this event. This handles the case where a checksum is re-emitted.
      let best: ProvenanceEvent | null = null;
      for (const cand of candidates) {
        if (cand.id === ev.id) continue;
        // The full ordering key must be strictly earlier. Allowing an
        // equal-time candidate here can make two same-timestamp events with
        // the same checksum select one another and turn the provenance DAG
        // into a cycle.
        if (compareEvents(cand, ev) >= 0) continue;
        if (!best || compareEvents(best, cand) < 0) best = cand;
      }
      if (best) {
        parentMap.get(ev.id)?.add(best.id);
      } else {
        warnings.push(
          `Event ${ev.id} references parentChecksum ${shortHash(ev.parentChecksum)} but no earlier event has that checksum.`,
        );
      }
    }
  }

  // Same-path sequential chain — only when the cross-checksum link did not
  // already supply a parent for this event (so cross-note links win).
  for (const list of byPath.values()) {
    for (let i = 1; i < list.length; i++) {
      const child = list[i];
      const prev = list[i - 1];
      if (parentMap.get(child.id)?.size) continue;
      parentMap.get(child.id)?.add(prev.id);
    }
  }

  // Episode supersession is a first-class graph edge: when event A carries
  // `invalidatedBy: B`, A is an ancestor of B even when the two events live
  // on different note paths. Validate the reference against the cleaned
  // event index before adding it so filtered views never expose a dangling
  // edge. Add these edges before cycle resolution and target reachability;
  // otherwise a target-path view can omit B (or fail to diagnose a cycle)
  // even though the Episode record explicitly links the two events.
  addValidatedSupersessionEdges(cleaned, parentMap, warnings);

  // Parent candidates are ordered strictly before their child above, so a
  // cycle should be impossible. Keep a defensive post-resolution check
  // anyway: future edge sources must not be able to make the depth walk
  // silently return misleading zero/partial depths.
  removeProvenanceCycles(parentMap, warnings);

  // Step 4: optionally restrict to the target's connected component, walking
  // backwards through parent edges (ancestors) and forwards through child
  // edges (descendants). This is what we want when the user asks "show me
  // the provenance of this note" — they expect the chain that produced it
  // plus everything that came after.
  let workingEvents = cleaned;
  if (targetPath) {
    const childMap = invertParentMap(parentMap);
    const reachable = computeReachable(cleaned, parentMap, childMap, targetPath);
    if (reachable.size === 0) {
      warnings.push(`No events found for target path: ${targetPath}.`);
    }
    workingEvents = cleaned.filter((ev) => reachable.has(ev.id));
  }

  // Step 5: lane assignment. Each notePath claims a lane; lanes get reused
  // across notePaths whose chains do not overlap in time (the previous user
  // of the lane is fully past the new chain's start time).
  const sortedEvents = [...workingEvents].sort(compareEvents);
  const lanesByPath = new Map<string, number>();
  // For each lane, track the latest timestamp that lane is "occupied through".
  const laneEnds: number[] = [];

  for (const ev of sortedEvents) {
    if (lanesByPath.has(ev.notePath)) continue;
    // Find the first lane whose laneEnds[i] < ev.timestamp.
    let assigned = -1;
    for (let i = 0; i < laneEnds.length; i++) {
      if (laneEnds[i] < ev.timestamp) {
        assigned = i;
        break;
      }
    }
    if (assigned === -1) {
      assigned = laneEnds.length;
      laneEnds.push(ev.timestamp);
    } else {
      laneEnds[assigned] = ev.timestamp;
    }
    lanesByPath.set(ev.notePath, assigned);
    // Now extend the lane's end to cover the entire chain for this notePath.
    const chain = byPath.get(ev.notePath) ?? [];
    let lastInChain = ev.timestamp;
    for (const c of chain) {
      if (c.timestamp > lastInChain) lastInChain = c.timestamp;
    }
    laneEnds[assigned] = lastInChain;
  }

  // Step 6: compute depth per node (number of ancestors via the resolved DAG).
  const depth = new Map<string, number>();
  // Supersession references are validated by id rather than timestamp: a
  // migrated vault can contain back-dated wall-clock entries. Resolve depth
  // recursively so a valid edge to a later-sorted parent still contributes
  // its ancestry, while the cycle pass above guarantees termination.
  const includedIdsForDepth = new Set(sortedEvents.map((ev) => ev.id));
  const depthState = new Set<string>();
  const depthFor = (id: string): number => {
    const cached = depth.get(id);
    if (cached != null) return cached;
    // Defensive guard in case a future edge source bypasses cycle removal.
    if (depthState.has(id)) return 0;
    depthState.add(id);
    let maxParentDepth = -1;
    for (const pid of parentMap.get(id) ?? []) {
      if (!includedIdsForDepth.has(pid)) continue;
      const candidateDepth = depthFor(pid);
      if (candidateDepth > maxParentDepth) maxParentDepth = candidateDepth;
    }
    depthState.delete(id);
    const result = maxParentDepth + 1;
    depth.set(id, result);
    return result;
  };
  for (const ev of sortedEvents) depthFor(ev.id);

  // Step 7: assemble nodes.
  const kindCounts = new Map<string, number>();
  const childMap = invertParentMap(parentMap);
  const includedIds = new Set(sortedEvents.map((ev) => ev.id));
  const nodes: ProvenanceTimelineNode[] = sortedEvents.map((ev) => {
    kindCounts.set(ev.kind, (kindCounts.get(ev.kind) ?? 0) + 1);
    return {
      event: ev,
      // Filter edges to the returned component. A target-path result must be
      // internally closed; exposing ids for globally-known nodes that were
      // intentionally omitted makes consumers render dangling edges and can
      // leak unrelated notebook structure through the filtered view.
      parents: [...(parentMap.get(ev.id) ?? new Set<string>())]
        .filter((id) => includedIds.has(id))
        .sort(),
      children: [...(childMap.get(ev.id) ?? new Set<string>())]
        .filter((id) => includedIds.has(id))
        .sort(),
      lane: lanesByPath.get(ev.notePath) ?? 0,
      depth: depth.get(ev.id) ?? 0,
    };
  });

  return {
    targetPath,
    nodes,
    laneCount: laneEnds.length,
    kindCounts: Object.fromEntries(kindCounts),
    warnings: dedupeStrings(warnings),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Internals
// ────────────────────────────────────────────────────────────────────────────

function compareEvents(a: ProvenanceEvent, b: ProvenanceEvent): number {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function invertParentMap(
  parentMap: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [child, parents] of parentMap) {
    if (!out.has(child)) out.set(child, new Set());
    for (const parent of parents) {
      const list = out.get(parent) ?? new Set<string>();
      list.add(child);
      out.set(parent, list);
    }
  }
  return out;
}

function computeReachable(
  events: readonly ProvenanceEvent[],
  parentMap: ReadonlyMap<string, ReadonlySet<string>>,
  childMap: ReadonlyMap<string, ReadonlySet<string>>,
  targetPath: string,
): Set<string> {
  const reachable = new Set<string>();
  // Seed with every event whose notePath matches the target.
  const queue: string[] = [];
  for (const ev of events) {
    if (ev.notePath === targetPath) {
      reachable.add(ev.id);
      queue.push(ev.id);
    }
  }
  // Walk backwards through parents (ancestors).
  const ancestorQueue = [...queue];
  while (ancestorQueue.length > 0) {
    const id = ancestorQueue.shift()!;
    for (const parent of parentMap.get(id) ?? []) {
      if (reachable.has(parent)) continue;
      reachable.add(parent);
      ancestorQueue.push(parent);
    }
  }
  // Walk forwards through children (descendants).
  const descQueue = [...queue];
  while (descQueue.length > 0) {
    const id = descQueue.shift()!;
    for (const child of childMap.get(id) ?? []) {
      if (reachable.has(child)) continue;
      reachable.add(child);
      descQueue.push(child);
    }
  }
  return reachable;
}

function addValidatedSupersessionEdges(
  events: readonly ProvenanceEvent[],
  parentMap: Map<string, Set<string>>,
  warnings: string[],
): void {
  const byId = new Map<string, ProvenanceEvent>();
  for (const event of events) byId.set(event.id, event);
  for (const event of events) {
    const successorId = event.invalidatedBy;
    if (!successorId) continue;
    if (successorId === event.id) {
      warnings.push(`Skipped self-supersession on event ${event.id}.`);
      continue;
    }
    const successor = byId.get(successorId);
    if (!successor) {
      warnings.push(
        `Event ${event.id} references invalidatedBy ${successorId} but no event has that id.`,
      );
      continue;
    }
    // A → B: B owns A as a direct parent. Set semantics make this harmless
    // when same-path or checksum ancestry already supplied the same edge.
    parentMap.get(successor.id)?.add(event.id);
  }
}

function removeProvenanceCycles(
  parentMap: Map<string, Set<string>>,
  warnings: string[],
): void {
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const current = state.get(id);
    if (current === 2) return;
    if (current === 1) return;
    state.set(id, 1);
    const parents = parentMap.get(id) ?? new Set<string>();
    // Parent-map insertion order follows vault/file traversal order. Sort
    // here so a malformed supersession cycle resolves to the same surviving
    // edge regardless of whether the collector saw A before B (or vice
    // versa), including equal-timestamp events.
    for (const parent of [...parents].sort()) {
      if (state.get(parent) === 1) {
        parents.delete(parent);
        warnings.push(`Removed provenance cycle edge ${id} → ${parent}.`);
        continue;
      }
      visit(parent);
    }
    state.set(id, 2);
  };
  // The first node visited determines which back-edge is removed from a
  // cycle. Use the canonical event-id order rather than collector order so
  // full rebuilds and incremental/modal projections agree deterministically.
  for (const id of [...parentMap.keys()].sort()) visit(id);
}

function shortHash(hex: string): string {
  return hex.length > 10 ? `${hex.slice(0, 10)}…` : hex;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

const OPERATION_FEED_NOTE_PATH = "(operation-feed)";

/**
 * Convert success-hook feed entries into ProvenanceEvent records so the
 * regular sanitisation/lane-assignment pipeline can ingest them. Entries
 * with a `contextPath` thread into that note's chain; everything else lands
 * on a synthetic "(operation-feed)" path so non-note actions still surface.
 */
function liftOperationFeed(
  feed: ReadonlyArray<OperationFeedEntry> | undefined,
  warnings: string[],
): ProvenanceEvent[] {
  if (!feed || feed.length === 0) return [];
  const out: ProvenanceEvent[] = [];
  let i = 0;
  for (const raw of feed) {
    if (!raw || typeof raw !== "object") {
      warnings.push("Skipped operation feed entry: payload is not an object.");
      continue;
    }
    if (typeof raw.operationName !== "string" || raw.operationName.trim().length === 0) {
      warnings.push("Skipped operation feed entry without operationName.");
      continue;
    }
    if (!Number.isFinite(raw.timestamp)) {
      warnings.push(`Skipped operation feed entry ${raw.operationName}: timestamp is not finite.`);
      continue;
    }
    const opName = raw.operationName.trim();
    const ts = Math.trunc(raw.timestamp);
    const path =
      typeof raw.contextPath === "string" && raw.contextPath.trim().length > 0
        ? raw.contextPath.trim()
        : OPERATION_FEED_NOTE_PATH;
    out.push({
      id: `op-feed:${opName}:${ts}:${i++}`,
      timestamp: ts,
      kind: `operation.${opName}`,
      notePath: path,
      actor: typeof raw.actor === "string" && raw.actor.trim().length > 0 ? raw.actor.trim() : "operation-registry",
      status: raw.status === "success" || raw.status === "failure"
        ? raw.status
        : undefined,
      requestId:
        typeof raw.requestId === "string" && raw.requestId.trim().length > 0
          ? raw.requestId.trim().slice(0, 128)
          : undefined,
      error:
        typeof raw.error === "string" && raw.error.trim().length > 0
          ? raw.error.trim().slice(0, 2_000)
          : undefined,
      summary:
        typeof raw.summary === "string" && raw.summary.length > 0
          ? raw.summary
          : `Operation ${opName} ${raw.status === "failure" ? "failed" : "completed"}`,
      artifacts: Array.isArray(raw.artifacts)
        ? raw.artifacts.filter((a): a is string => typeof a === "string" && a.length > 0)
        : undefined,
    });
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Episode → ProvenanceEvent projection
// ────────────────────────────────────────────────────────────────────────────

/**
 * Minimal Episode shape this module needs — purposefully decoupled from
 * `activity-log.ts` so the timeline engine stays Obsidian-free and pure.
 * The bootstrap layer harvests Episodes via `readEpisodes` and maps them
 * through `projectEpisodeToEvent` before feeding `buildProvenanceTimeline`.
 */
export interface EpisodeLike {
  id: string;
  time: string;
  action: string;
  detail: string;
  by: string;
  valid_from?: string;
  invalidated_by?: string;
  source?: string;
}

/**
 * Project a single Episode-shape record into a `ProvenanceEvent`. The
 * supersession (`invalidated_by`) and tool (`source`) markers ride along
 * verbatim so the Provenance lens can render the trail directly.
 *
 * Returns `null` when the Episode timestamp is unparseable — the caller
 * should drop the entry rather than letting `NaN` flow downstream.
 */
export function projectEpisodeToEvent(
  episode: EpisodeLike,
  notePath: string,
): ProvenanceEvent | null {
  const ts = Date.parse(episode.time);
  if (!Number.isFinite(ts)) return null;
  const validFromMs = episode.valid_from ? Date.parse(episode.valid_from) : Number.NaN;
  return {
    id: episode.id,
    timestamp: ts,
    kind: episode.action.trim() || "other",
    actor: episode.by && episode.by.length > 0 ? episode.by : undefined,
    notePath,
    summary: episode.detail || undefined,
    validFrom: Number.isFinite(validFromMs) ? Math.trunc(validFromMs) : undefined,
    invalidatedBy:
      episode.invalidated_by && episode.invalidated_by.length > 0
        ? episode.invalidated_by
        : undefined,
    source: episode.source && episode.source.length > 0 ? episode.source : undefined,
  };
}

/**
 * Batch-project Episodes from a single note into `ProvenanceEvent[]`. The
 * supersession trail is preserved: events whose id appears in another
 * event's `invalidated_by` stay in the result (the lens needs both ends
 * of the arrow to draw the supersession edge).
 *
 * Dropped Episodes (malformed timestamps) are silently skipped — callers
 * already have warnings from `readEpisodes`.
 */
export function projectEpisodesToEvents(
  episodes: readonly EpisodeLike[],
  notePath: string,
): ProvenanceEvent[] {
  const out: ProvenanceEvent[] = [];
  for (const ep of episodes) {
    const ev = projectEpisodeToEvent(ep, notePath);
    if (ev) out.push(ev);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Episode chain-depth
// ────────────────────────────────────────────────────────────────────────────

/**
 * Hard cap on `computeEpisodeChainDepth` walks. Stops a pathological
 * cyclic chain (A → B → … → A) from hanging the renderer; in practice
 * any value above ~5 is already a UI smell worth flagging.
 */
export const EPISODE_CHAIN_DEPTH_CAP = 20;

/**
 * Threshold above which the Provenance lens treats the chain as "deep" —
 * the supersession edge gets a `--deep-chain` modifier and the detail
 * panel surfaces a "Chain depth: N hops — consider consolidating" row.
 * Tuned at 3 because real workflows rarely supersede an event more than
 * twice; deeper chains usually mean the user wanted to delete + recreate
 * rather than incrementally fix.
 */
export const EPISODE_CHAIN_DEPTH_WARN = 3;

/**
 * Termination reason for an episode chain-depth walk. Threaded
 * back so callers can distinguish "natural" terminations (head / cap)
 * from corruption indicators (cycle / dangling). The UI uses this to
 * decide whether to apply the `--deep-chain` warning styling: only
 * "head" and "cap" reasons earn the visual flag, since cycle/dangling
 * usually reflect data corruption rather than a legitimately-long
 * supersession history worth surfacing.
 *
 * Values:
 *   - "head"     — walk reached an event with no `invalidatedBy` field
 *                  (natural terminus, the chain ended cleanly).
 *   - "cap"      — walk hit `EPISODE_CHAIN_DEPTH_CAP` (20) before reaching
 *                  a head; chain is at least this long, possibly longer.
 *   - "cycle"    — walk re-encountered an already-visited event; chain
 *                  references form a cycle (probable data corruption).
 *   - "dangling" — walk hit an `invalidatedBy` that doesn't resolve to
 *                  any event in the input array (broken reference;
 *                  probable corruption or in-progress migration).
 */
export type EpisodeChainDepthReason = "head" | "cap" | "cycle" | "dangling";

export interface EpisodeChainDepthResult {
  /** Number of forward hops walked along `invalidatedBy`. */
  depth: number;
  /** Why the walk stopped. See `EpisodeChainDepthReason`. */
  reason: EpisodeChainDepthReason;
}

/**
 * Walk the supersession chain from `rootId` forward via `invalidatedBy`
 * references, counting hops. Returns `{ depth, reason }`:
 *   - depth = 0 when `rootId` has no successor (head of chain, or chain unknown);
 *   - depth = 1 when `rootId` is directly superseded by another event;
 *   - depth = N when `rootId` is the start of an N-hop chain.
 *
 * The walk is bounded by `EPISODE_CHAIN_DEPTH_CAP` (20 hops) so a cyclic
 * chain (e.g. A→B→…→Y→A) cannot hang the caller. Events are looked up
 * via an internal id→event index built lazily; the array order does NOT
 * have to be chronological — the index disambiguates regardless.
 *
 * Termination `reason` lets the UI distinguish a legitimately
 * deep chain (head/cap) from a corrupted chain (cycle/dangling).
 *
 * The function is pure and side-effect-free.
 */
export function computeEpisodeChainDepth(
  events: readonly ProvenanceEvent[],
  rootId: string,
): EpisodeChainDepthResult {
  if (!Array.isArray(events) || events.length === 0) {
    return { depth: 0, reason: "head" };
  }
  if (typeof rootId !== "string" || rootId.length === 0) {
    return { depth: 0, reason: "head" };
  }

  // Build the lookup index once. O(n) — events arrays in practice are
  // small (≤ ~10k per the MAX_PROVENANCE_TIMELINE_EVENTS cap).
  const byId = buildEpisodeChainIndex(events);
  return computeEpisodeChainDepthWithIndex(byId, rootId);
}

/**
 * build the `byId` map ONCE so callers that walk
 * many roots over the same events array (e.g. the SVG renderer in
 * `provenance-timeline-modal.ts::buildSvg` which loops every layoutNode)
 * don't rebuild the map per call. With N events and M roots the per-loop
 * pattern was O(N×M); pre-building the index drops it to O(N + M).
 *
 * Returns an empty map for invalid inputs so callers don't have to
 * null-check.
 */
export function buildEpisodeChainIndex(
  events: readonly ProvenanceEvent[],
): ReadonlyMap<string, ProvenanceEvent> {
  const byId = new Map<string, ProvenanceEvent>();
  if (!Array.isArray(events)) return byId;
  for (const ev of events) {
    if (ev && typeof ev.id === "string" && ev.id.length > 0) byId.set(ev.id, ev);
  }
  return byId;
}

/**
 * variant of `computeEpisodeChainDepth` that takes
 * a pre-built `byId` index instead of rebuilding it on every call.
 * Callers walking many roots over a single events array (the SVG
 * supersession renderer is the canonical hot caller) should build the
 * index once with `buildEpisodeChainIndex(events)` and pass it here.
 *
 * Behaviour is identical to `computeEpisodeChainDepth`; the only
 * difference is the index lifetime.
 */
export function computeEpisodeChainDepthWithIndex(
  byId: ReadonlyMap<string, ProvenanceEvent>,
  rootId: string,
): EpisodeChainDepthResult {
  if (typeof rootId !== "string" || rootId.length === 0) {
    return { depth: 0, reason: "head" };
  }
  const root = byId.get(rootId);
  if (!root) return { depth: 0, reason: "head" };

  // Walk forward. `visited` guards against cycles — encountering an id
  // we've already counted means we've looped, and we stop immediately.
  let depth = 0;
  let reason: EpisodeChainDepthReason = "head";
  const visited = new Set<string>();
  visited.add(rootId);
  let cursor: ProvenanceEvent | undefined = root;
  while (cursor && depth < EPISODE_CHAIN_DEPTH_CAP) {
    const nextId = cursor.invalidatedBy;
    if (!nextId || typeof nextId !== "string") {
      reason = "head";
      break;
    }
    if (visited.has(nextId)) {
      // Cycle: count the hop into the already-visited node, then stop.
      depth += 1;
      reason = "cycle";
      break;
    }
    const next = byId.get(nextId);
    if (!next) {
      // Dangling reference — `invalidatedBy` points at an event that
      // isn't present in `events`. Count nothing further; flag the
      // corruption so the UI can choose not to highlight.
      reason = "dangling";
      break;
    }
    visited.add(nextId);
    depth += 1;
    cursor = next;
  }
  // If we exited because we hit the cap (and didn't already set
  // cycle/dangling), the chain is at least CAP hops long.
  if (depth >= EPISODE_CHAIN_DEPTH_CAP && reason === "head") {
    reason = "cap";
  }
  return { depth, reason };
}

// ────────────────────────────────────────────────────────────────────────────
// Deep-chain label cluster placement
// ────────────────────────────────────────────────────────────────────────────

/**
 * Vertical-overlap threshold (px). Two labels closer than this on the Y
 * axis are considered "clustered" and the second one in the cluster
 * gets a Y offset to avoid the collision.
 *
 * Tuned 24px so two consecutive deep-chain labels on nearby
 * supersession edges (typical dense-graph case: 4-5 deep chains in the
 * same horizontal band) clear each other.
 */
export const DEEP_CHAIN_LABEL_CLUSTER_THRESHOLD = 24;

/**
 * Vertical offset applied to the "lifted" (alternating) label in a
 * cluster. Pairs with the pill height (~18px) so the lifted label sits
 * above its baseline neighbor with one pill-height of clearance.
 */
export const DEEP_CHAIN_LABEL_ALT_OFFSET = 12;

/**
 * Input shape for `layoutDeepChainLabels`. We don't take the full SVG
 * node — only the data the layout pass needs.
 */
export interface DeepChainLabelInput {
  /** Hop count to display in the pill. */
  depth: number;
  /** Midpoint X of the supersession edge (pixels). */
  midX: number;
  /** Midpoint Y of the supersession edge (pixels). */
  midY: number;
}

/**
 * Output shape — same labels with a `yOffset` field. The renderer adds
 * `yOffset` to `midY` to get the final pill/text Y.
 */
export interface DeepChainLabelLayout extends DeepChainLabelInput {
  /** Pixels to add to `midY` for collision-free placement. */
  yOffset: number;
}

/**
 * Compute Y offsets for a list of deep-chain labels so that labels
 * within `DEEP_CHAIN_LABEL_CLUSTER_THRESHOLD` of each other on Y don't
 * overlap.
 *
 * Algorithm:
 *   1. Sort labels by midY ascending.
 *   2. For each label, compare to the PREVIOUS label. If the absolute
 *      Y delta is ≤ threshold, mark the cluster, alternate the offset
 *      between +0 and `-ALT_OFFSET` (lifted above baseline).
 *   3. When the Y delta exceeds the threshold, reset the alternation
 *      toggle — a new cluster starts.
 *
 * Pure / side-effect-free; the renderer wraps each output in a pill
 * `<rect>` + a `<text>` digit.
 */
export function layoutDeepChainLabels(
  labels: readonly DeepChainLabelInput[],
): DeepChainLabelLayout[] {
  const sorted = labels
    .slice()
    .sort((a, b) => a.midY - b.midY)
    .map((spec) => ({ ...spec, yOffset: 0 }));
  let toggle = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0) continue;
    const prev = sorted[i - 1];
    if (Math.abs(sorted[i].midY - prev.midY) <= DEEP_CHAIN_LABEL_CLUSTER_THRESHOLD) {
      toggle = toggle === 0 ? 1 : 0;
      sorted[i].yOffset = toggle === 1 ? -DEEP_CHAIN_LABEL_ALT_OFFSET : 0;
    } else {
      toggle = 0;
      sorted[i].yOffset = 0;
    }
  }
  return sorted;
}

/**
 * Parse a `YYYY-MM-DD` local calendar day into `[localStartMs, localEndMs]`.
 * Rejects rolled-over calendar dates such as `2026-02-31`.
 */
export function parseLocalDateOnlySpan(raw: string | undefined): [number, number] | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    !Number.isFinite(start.getTime())
    || start.getFullYear() !== year
    || start.getMonth() !== month - 1
    || start.getDate() !== day
  ) {
    return null;
  }
  const end = new Date(year, month - 1, day, 23, 59, 59, 999);
  return [start.getTime(), end.getTime()];
}

/**
 * Local-time coordinate for plotting an event on a timeline axis: date-only
 * events sit on local midnight of their recorded calendar day instead of UTC midnight.
 */
export function effectiveProvenanceTimestamp(
  event: Pick<ProvenanceEvent, "timestamp" | "dateOnly">,
): number {
  const span = parseLocalDateOnlySpan(event.dateOnly);
  return span ? span[0] : event.timestamp;
}

/**
 * Test whether a provenance event falls within `[fromMs, toMs]`. Date-only
 * events match when their local calendar day overlaps the requested window.
 */
export function provenanceEventMatchesDateRange(
  event: Pick<ProvenanceEvent, "timestamp" | "dateOnly">,
  fromMs: number,
  toMs = Number.POSITIVE_INFINITY,
): boolean {
  if (typeof event.timestamp !== "number" || !Number.isFinite(event.timestamp)) return false;
  if (fromMs > toMs) return false;
  const span = parseLocalDateOnlySpan(event.dateOnly);
  if (span) {
    return span[1] >= fromMs && span[0] <= toMs;
  }
  return event.timestamp >= fromMs && event.timestamp <= toMs;
}

/**
 * Format an event's visible timestamp. Date-only events render as their local
 * calendar date rather than shifting UTC midnight into the previous local day.
 */
export function formatProvenanceEventTime(
  event: Pick<ProvenanceEvent, "timestamp" | "dateOnly">,
): string {
  try {
    const span = parseLocalDateOnlySpan(event.dateOnly);
    if (span) {
      return new Date(span[0]).toLocaleDateString();
    }
    const d = new Date(event.timestamp);
    if (Number.isNaN(d.getTime())) return "?";
    return d.toLocaleString();
  } catch {
    return "?";
  }
}

/** The event's local day for a chart's label ("Nov 20"), with the year when it is not this one. */
export function formatProvenanceEventDay(
  event: Pick<ProvenanceEvent, "timestamp" | "dateOnly">,
  now = Date.now(),
): string {
  const d = new Date(effectiveProvenanceTimestamp(event));
  if (Number.isNaN(d.getTime())) return "?";
  const thisYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(thisYear ? {} : { year: "numeric" }) });
}

/**
 * Relative-time label for a provenance event. Date-only events compare whole
 * local calendar days so an un-timed day never renders a fabricated hour offset.
 */
export function formatProvenanceEventRelativeTime(
  event: Pick<ProvenanceEvent, "timestamp" | "dateOnly">,
  now = Date.now(),
): string {
  if (!Number.isFinite(event.timestamp) || !Number.isFinite(now)) return "";
  const span = parseLocalDateOnlySpan(event.dateOnly);
  if (span) {
    if (now >= span[0] && now <= span[1]) return "today";
    const today = new Date(now);
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0, 0).getTime();
    const diffDays = Math.round((todayStart - span[0]) / (24 * 60 * 60 * 1000));
    if (diffDays === 0) return "today";
    const past = diffDays > 0;
    const absDays = Math.abs(diffDays);
    let unit: string;
    let value: number;
    if (absDays < 7) { unit = "d"; value = absDays; }
    else if (absDays < 30) { unit = "w"; value = Math.round(absDays / 7); }
    else if (absDays < 365) { unit = "mo"; value = Math.round(absDays / 30); }
    else { unit = "y"; value = Math.round(absDays / 365); }
    return past ? `${value}${unit} ago` : `in ${value}${unit}`;
  }
  const diff = now - event.timestamp;
  if (!Number.isFinite(diff)) return "";
  const abs = Math.abs(diff);
  const past = diff >= 0;
  const SEC = 1000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const WEEK = 7 * DAY;
  const MONTH = 30 * DAY;
  const YEAR = 365 * DAY;
  let unit: string;
  let value: number;
  if (abs < MIN) { unit = "s"; value = Math.round(abs / SEC); }
  else if (abs < HOUR) { unit = "m"; value = Math.round(abs / MIN); }
  else if (abs < DAY) { unit = "h"; value = Math.round(abs / HOUR); }
  else if (abs < WEEK) { unit = "d"; value = Math.round(abs / DAY); }
  else if (abs < MONTH) { unit = "w"; value = Math.round(abs / WEEK); }
  else if (abs < YEAR) { unit = "mo"; value = Math.round(abs / MONTH); }
  else { unit = "y"; value = Math.round(abs / YEAR); }
  return past ? `${value}${unit} ago` : `in ${value}${unit}`;
}
