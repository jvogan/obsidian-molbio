// @ts-expect-error TS5097 -- direct Node tests use the explicit TypeScript path.
import { settingsRecord } from "./settings-persistence.ts";

export const SANGER_REFERENCE_MEMORY_KEY = "sangerReferenceMemory";
const MAX_REMEMBERED_REFERENCES = 200;

/** Stable IDs can relocate. References without an ID are bound to their exact bytes. */
export type TraceReferenceIdentity = { id: string } | { revision: string };
export type RememberedSangerReference = { referencePath: string; identity: TraceReferenceIdentity };
/** Insertion order is least to most recently used. Trace paths include a file extension. */
export type SangerReferenceMemory = Record<string, RememberedSangerReference>;

/** Session-local ordering of explicit choices, shared by all trace tabs. */
export class SangerReferenceChoiceStamps {
  private stamp = 0;
  private readonly latest = new Map<string, number>();

  begin(tracePath: string): number {
    const stamp = ++this.stamp;
    this.latest.set(tracePath, stamp);
    return stamp;
  }

  isCurrent(tracePath: string, stamp: number): boolean {
    return this.latest.get(tracePath) === stamp;
  }
}

export function parseTraceReferenceIdentity(raw: unknown): TraceReferenceIdentity | null {
  const { id, revision } = settingsRecord(raw);
  if (typeof id === "string" && id.trim()) return { id };
  if (typeof revision === "string" && /^sha256:[a-f0-9]{64}$/.test(revision)) return { revision };
  return null;
}

function isVaultPath(path: unknown): path is string {
  return typeof path === "string" && path.trim().length > 0 && !/^[A-Za-z]:|[\\\x00-\x1f]/.test(path)
    && path.split("/").every(part => part && part !== "." && part !== "..");
}

export function readSangerReferenceMemory(pluginData: unknown): SangerReferenceMemory {
  const stored = settingsRecord(settingsRecord(pluginData)[SANGER_REFERENCE_MEMORY_KEY]);
  const entries: [string, RememberedSangerReference][] = [];
  for (const [tracePath, value] of Object.entries(stored)) {
    const { referencePath, identity: rawIdentity } = settingsRecord(value);
    const identity = parseTraceReferenceIdentity(rawIdentity);
    if (isVaultPath(tracePath) && /\.(?:ab1|abi)$/i.test(tracePath) && isVaultPath(referencePath) && identity) {
      entries.push([tracePath, { referencePath, identity }]);
    }
  }
  return Object.fromEntries(entries.slice(-MAX_REMEMBERED_REFERENCES));
}

export function getRememberedSangerReference(
  memory: SangerReferenceMemory | undefined, tracePath: string,
): RememberedSangerReference | undefined {
  return memory && Object.prototype.hasOwnProperty.call(memory, tracePath) ? memory[tracePath] : undefined;
}

/** Insert, replace, or mark a choice as used. An omitted choice clears it. */
export function setRememberedSangerReference(
  memory: SangerReferenceMemory, tracePath: string, choice?: RememberedSangerReference,
): SangerReferenceMemory {
  const entries = Object.entries(memory);
  const previous = getRememberedSangerReference(memory, tracePath);
  if (!choice && !previous) return memory;
  if (choice === previous && entries[entries.length - 1]?.[0] === tracePath) return memory;
  const next = entries.filter(([path]) => path !== tracePath);
  if (choice) next.push([tracePath, choice]);
  return Object.fromEntries(next.slice(-MAX_REMEMBERED_REFERENCES));
}

export function renameRememberedSangerPaths(
  memory: SangerReferenceMemory, oldPath: string, newPath: string,
): SangerReferenceMemory {
  const move = (path: string): string => path === oldPath || path.startsWith(oldPath + "/")
    ? newPath + path.slice(oldPath.length) : path;
  const destinations = new Set(Object.keys(memory).filter(path => move(path) !== path).map(move));
  let changed = false;
  const entries: [string, RememberedSangerReference][] = [];
  for (const [tracePath, choice] of Object.entries(memory)) {
    const movedTrace = move(tracePath);
    // A moved trace owns its destination even if a closed vault missed a deletion there.
    if (movedTrace === tracePath && destinations.has(tracePath)) continue;
    const referencePath = move(choice.referencePath);
    changed ||= movedTrace !== tracePath || referencePath !== choice.referencePath;
    entries.push([movedTrace, { ...choice, referencePath }]);
  }
  return changed ? Object.fromEntries(entries) : memory;
}

export function deleteRememberedSangerPaths(memory: SangerReferenceMemory, path: string): SangerReferenceMemory {
  const deleted = (candidate: string): boolean => candidate === path || candidate.startsWith(path + "/");
  const entries = Object.entries(memory);
  const next = entries.filter(([tracePath, { referencePath }]) => !deleted(tracePath) && !deleted(referencePath));
  return next.length === entries.length ? memory : Object.fromEntries(next);
}

/** Follow the vault's own rename rewrite only when the remembered bytes match its input. */
export function followRememberedSangerReferenceRevision(
  memory: SangerReferenceMemory, path: string, before: string, after: string,
): SangerReferenceMemory {
  let changed = false;
  const entries = Object.entries(memory).map(([tracePath, choice]) => {
    if (choice.referencePath !== path || !("revision" in choice.identity) || choice.identity.revision !== before) {
      return [tracePath, choice] as const;
    }
    changed = true;
    return [tracePath, { referencePath: path, identity: { revision: after } }] as const;
  });
  return changed ? Object.fromEntries(entries) : memory;
}
