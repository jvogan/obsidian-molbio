/* Pure postMessage wrapper around parseGenBank / parseFasta.
 * Runs in a Worker context — no DOM, no Obsidian imports.
 *
 * Communication: On receiving an "init-port" message the worker switches to
 * posting responses via the transferred MessagePort (port2 of the channel set
 * up in ParserWorkerClient). Falls back to self.postMessage if no port
 * is received.
 */
import { parseGenBank } from "../plasmid/genbank";
import type { GenBankParseResult } from "../plasmid/genbank";
import { parseFasta } from "../plasmid/fasta";
import type { FastaParseResult } from "../plasmid/fasta";

interface WorkerRequest {
  id: number;
  type: "parse" | "ping" | "init-port";
  format?: "genbank" | "fasta";
  text?: string;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: GenBankParseResult | FastaParseResult | "pong";
  error?: string;
}

/** The MessagePort transferred from the main thread, if any. */
let port: MessagePort | null = null;

/** Post a response back via the channel port when available, else via self. */
function postMsg(m: WorkerResponse): void {
  if (port) {
    port.postMessage(m);
  } else {
    (self as unknown as Worker).postMessage(m);
  }
}

/** Handle a parse/ping request arriving on either channel. */
function handleRequest(e: MessageEvent<WorkerRequest>): void {
  const { id, type } = e.data;
  if (type === "ping") {
    postMsg({ id, ok: true, result: "pong" });
    return;
  }
  try {
    const text = e.data.text ?? "";
    const format = e.data.format ?? "genbank";
    if (format === "genbank") {
      const result = parseGenBank(text);
      postMsg({ id, ok: true, result });
    } else {
      const result = parseFasta(text);
      postMsg({ id, ok: true, result });
    }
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
