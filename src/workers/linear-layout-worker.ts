/* Pure postMessage wrapper around computeLinearLayout.
 * Runs in a Worker context — no DOM, no Obsidian imports.
 *
 * Communication: On receiving an "init-port" message the worker switches to
 * posting responses via the transferred MessagePort (port2 of the channel set
 * up in LayoutWorkerClient). This keeps the response path on a dedicated
 * MessageChannel, avoiding the shared worker message queue and reducing
 * round-trip latency. Falls back to self.postMessage if no port is received.
 *
 * Delta protocol (Wave-L #8): Each compute request carries an opaque
 * `plasmidCacheKey`. The first request for an exact client snapshot carries
 * the full `plasmid`; we cache the most recent payload. Repeated requests
 * omit `plasmid` and reuse it by key. On miss we reply `{ ok: false, cacheMiss: true }` and
 * the main thread retries with the full payload attached.
 */
import { computeLinearLayout } from "../plasmid/linear-layout";
import type { LinearLayout, LinearLayoutOptions } from "../plasmid/linear-layout";
import type { Plasmid } from "../plasmid/types";

interface WorkerRequest {
  id: number;
  type: "compute" | "ping" | "init-port";
  plasmid?: Plasmid;
  plasmidCacheKey?: string;
  opts?: LinearLayoutOptions;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: LinearLayout | "pong";
  error?: string;
  cacheMiss?: boolean;
}

/** The MessagePort transferred from the main thread, if any. */
let port: MessagePort | null = null;

let cachedPlasmidCacheKey: string | null = null;
let cachedPlasmid: Plasmid | null = null;

/** Post a response back via the channel port when available, else via self. */
function postMsg(m: WorkerResponse): void {
  if (port) {
    port.postMessage(m);
  } else {
    (self as unknown as Worker).postMessage(m);
  }
}

/** Handle a compute/ping request arriving on either channel. */
function handleComputeRequest(e: MessageEvent<WorkerRequest>): void {
  const { id, type } = e.data;
  if (type === "ping") {
    postMsg({ id, ok: true, result: "pong" });
    return;
  }
  try {
    const { plasmid: incomingPlasmid, plasmidCacheKey, opts } = e.data;
    let plasmid: Plasmid | undefined = incomingPlasmid;
    if (plasmid && plasmidCacheKey) {
      cachedPlasmidCacheKey = plasmidCacheKey;
      cachedPlasmid = plasmid;
    } else if (!plasmid && plasmidCacheKey) {
      plasmid = cachedPlasmidCacheKey === plasmidCacheKey ? cachedPlasmid ?? undefined : undefined;
      if (!plasmid) {
        postMsg({ id, ok: false, cacheMiss: true, error: "cache-miss" });
        return;
      }
    }
    const layout = computeLinearLayout(
      plasmid as Plasmid,
      opts as LinearLayoutOptions,
    );
    postMsg({ id, ok: true, result: layout });
  } catch (err) {
    postMsg({ id, ok: false, error: String(err) });
  }
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  // "init-port" carries port2 of the main-thread MessageChannel.
  if (e.data?.type === "init-port" && e.ports[0]) {
    port = e.ports[0];
    port.onmessage = handleComputeRequest;
    port.start();
    return;
  }
  // Fallback: handle compute on the main worker channel (e.g., during ping
  // before port is set up, or when MessageChannel is unavailable).
  handleComputeRequest(e);
};

export {};
