/* Pure postMessage wrapper around needlemanWunsch / smithWaterman /
 * progressiveAlign. Runs in a Worker context — no DOM, no Obsidian imports.
 *
 * Communication: On receiving an "init-port" message the worker switches to
 * posting responses via the transferred MessagePort (port2 of the channel set
 * up in AlignmentWorkerClient). Falls back to self.postMessage if no port
 * is received.
 *
 * NW, SW and MSA yield between bounded slices so an abort message can stop one
 * request without terminating the shared worker.
 */
import { needlemanWunschYielding, smithWatermanYielding, type AlignmentOptions, type AlignmentResult } from "../plasmid/align";
import { progressiveAlign, type MsaAlphabet, type MsaResult, type MsaProgress } from "../plasmid/msa";

interface WorkerRequest {
  id: number;
  type: "nw" | "sw" | "msa" | "ping" | "init-port" | "abort";
  seqA?: string;
  seqB?: string;
  /** For MSA: { name, sequence }[]. Named `sequences` to match MsaInput. */
  sequences?: { name: string; sequence: string }[];
  options?: AlignmentOptions;
  alphabet?: MsaAlphabet;
  reference?: string;
  /** For "abort": the id of the in-flight request to cancel. */
  targetId?: number;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: AlignmentResult | MsaResult | "pong";
  error?: string;
  progress?: MsaProgress;
}

/** The MessagePort transferred from the main thread, if any. */
let port: MessagePort | null = null;

/** In-flight yielding request id → AbortController. */
const inflightAborters = new Map<number, AbortController>();

/** Post a response back via the channel port when available, else via self. */
function postMsg(m: WorkerResponse): void {
  if (port) {
    port.postMessage(m);
  } else {
    (self as unknown as Worker).postMessage(m);
  }
}

/** Handle a request arriving on either channel. */
async function handleRequest(e: MessageEvent<WorkerRequest>): Promise<void> {
  const { id, type } = e.data;
  if (type === "ping") {
    postMsg({ id, ok: true, result: "pong" });
    return;
  }
  if (type === "abort") {
    const target = e.data.targetId;
    if (typeof target === "number") {
      inflightAborters.get(target)?.abort();
    }
    return;
  }
  try {
    if (type === "nw" || type === "sw") {
      const controller = new AbortController();
      inflightAborters.set(id, controller);
      try {
        const align = type === "nw" ? needlemanWunschYielding : smithWatermanYielding;
        const result = await align(e.data.seqA ?? "", e.data.seqB ?? "", e.data.options, controller.signal);
        if (!controller.signal.aborted) postMsg({ id, ok: true, result });
      } finally {
        inflightAborters.delete(id);
      }
      return;
    }
    if (type === "msa") {
      const sequences = e.data.sequences ?? [];
      const controller = new AbortController();
      inflightAborters.set(id, controller);
      try {
        const result = await progressiveAlign({
          sequences,
          options: e.data.options,
          alphabet: e.data.alphabet,
          reference: e.data.reference,
          signal: controller.signal,
          onAlignmentProgress: progress => {
            if (!controller.signal.aborted) postMsg({ id, ok: true, progress });
          },
        });
        postMsg({ id, ok: true, result });
      } finally {
        inflightAborters.delete(id);
      }
      return;
    }
    postMsg({ id, ok: false, error: `Unknown request type: ${String(type)}` });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return;
    postMsg({ id, ok: false, error: String(err instanceof Error ? err.message : err) });
  }
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  // "init-port" carries port2 of the main-thread MessageChannel.
  if (e.data?.type === "init-port" && e.ports[0]) {
    port = e.ports[0];
    port.onmessage = (ev: MessageEvent<WorkerRequest>) => { void handleRequest(ev); };
    port.start();
    return;
  }
  // Fallback: handle on the main worker channel.
  void handleRequest(e);
};

export {};
