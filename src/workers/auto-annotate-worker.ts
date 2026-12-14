/* Pure postMessage wrapper around scanForFeatures.
 * Runs in a Worker context — no DOM, no Obsidian imports.
 *
 * Communication: On receiving an "init-port" message the worker switches to
 * posting responses via the transferred MessagePort (port2 of the channel set
 * up in AutoAnnotateWorkerClient). Falls back to self.postMessage if no port
 * is received.
 *
 * `customFeaturesHash` delta protocol:
 * Mirrors the linear-layout-worker scheme. The client may attach a stable
 * hash of the customFeatures array. On the first call for a given hash the
 * client also includes the full `customFeatures` payload; the worker caches
 * it. Subsequent calls with the same hash and no `customFeatures` payload
 * reuse the most-recent cached value. On a hash miss the worker replies with
 * `cacheMiss: true` so the client can retry with the full payload attached.
 * For users with a large custom library (hundreds of features) this skips
 * the per-scan structured-clone of the library array without maintaining an
 * unbounded worker-side registry.
 */
import { scanForFeaturesWithVariants } from "../plasmid/feature-library-scan";
import type { FoundFeature, LibraryFeature } from "../plasmid/feature-library";

interface WorkerRequest {
  id: number;
  type: "scan" | "ping" | "init-port";
  sequence?: string;
  topology?: "circular" | "linear";
  /** Custom features to merge with the built-in library. */
  customFeatures?: LibraryFeature[];
  /** Built-in features are supplied by the main bundle and cached in the worker. */
  builtInFeatures?: LibraryFeature[];
  /** Optional hash for the customFeatures array (delta protocol). */
  customFeaturesHash?: string;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: FoundFeature[] | "pong";
  error?: string;
  /** Set when the worker had no cached library for the hash. */
  cacheMiss?: boolean;
}

/** The MessagePort transferred from the main thread, if any. */
let port: MessagePort | null = null;

/** Most-recent custom library; the client resends on every hash change. */
let cachedCustomFeaturesHash: string | null = null;
let cachedCustomFeatures: LibraryFeature[] | null = null;
let builtInFeatures: LibraryFeature[] | null = null;

/** Post a response back via the channel port when available, else via self. */
function postMsg(m: WorkerResponse): void {
  if (port) {
    port.postMessage(m);
  } else {
    (self as unknown as Worker).postMessage(m);
  }
}

/** Handle a scan/ping request arriving on either channel. */
function handleRequest(e: MessageEvent<WorkerRequest>): void {
  const { id, type } = e.data;
  if (type === "ping") {
    postMsg({ id, ok: true, result: "pong" });
    return;
  }
  try {
    if (e.data.builtInFeatures) builtInFeatures = e.data.builtInFeatures;
    if (!builtInFeatures) {
      postMsg({ id, ok: false, error: "Built-in feature library is not initialized." });
      return;
    }
    const sequence = e.data.sequence ?? "";
    const topology = e.data.topology ?? "circular";
    const { customFeatures: incoming, customFeaturesHash } = e.data;
    let customFeatures: LibraryFeature[] = [];
    if (incoming && customFeaturesHash) {
      cachedCustomFeaturesHash = customFeaturesHash;
      cachedCustomFeatures = incoming;
      customFeatures = incoming;
    } else if (!incoming && customFeaturesHash) {
      if (cachedCustomFeaturesHash !== customFeaturesHash || !cachedCustomFeatures) {
        postMsg({ id, ok: false, cacheMiss: true, error: "cache-miss" });
        return;
      }
      customFeatures = cachedCustomFeatures;
    } else if (incoming) {
      customFeatures = incoming;
    }
    // Merge built-in + custom features so the worker mirrors the modal's merged scan.
    const library = customFeatures.length > 0
      ? [...builtInFeatures, ...customFeatures]
      : builtInFeatures;
    const hits = scanForFeaturesWithVariants(sequence, topology, library);
    postMsg({ id, ok: true, result: hits });
  } catch (err) {
    postMsg({ id, ok: false, error: String(err) });
  }
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  // "init-port" carries port2 of the main-thread MessageChannel.
  if (e.data?.type === "init-port" && e.ports[0]) {
    port = e.ports[0];
    port.onmessage = handleRequest;
    port.start();
    return;
  }
  // Fallback: handle on the main worker channel.
  handleRequest(e);
};

export {};
