import type { ChimeraXStatus } from "./types";
import { missingProteinHttpTransport, type ProteinHttpTransport } from "./http";

const DEFAULT_PORT = 8000;
const CHIMERAX_HOST = "127.0.0.1";
const CHIMERAX_COMMAND_TIMEOUT_MS = 5000;
/**
 * Probe timeout is intentionally shorter than the command timeout: a probe
 * either succeeds quickly against a listening REST server or it isn't there
 * at all, and the modal blocks on it before the "Open in ChimeraX" button
 * lights up — long waits feel like the UI hung.
 */
const CHIMERAX_PROBE_TIMEOUT_MS = 2000;
const DANGEROUS_STRUCTURE_URL_RE = /[\u0000-\u001f\u007f\s;'"`<>\\]/;
const DANGEROUS_ENCODED_STRUCTURE_URL_RE = /%(?:00|09|0a|0d|20|22|27|3b|3c|3e|5c|60)/i;
const ALPHAFOLD_STRUCTURE_PATH_RE = /^\/files\/AF-[A-Z0-9]+-F\d+-model_v\d+\.(?:cif|pdb)$/i;
const RCSB_STRUCTURE_PATH_RE = /^\/download\/[0-9A-Z]{4}\.(?:cif|pdb)$/i;

function chimeraxUrl(port: number): string {
  return `http://${CHIMERAX_HOST}:${port}/run`;
}

function commandSignal(callerSignal?: AbortSignal): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CHIMERAX_COMMAND_TIMEOUT_MS);

  const abortFromCaller = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      abortFromCaller();
    } else {
      callerSignal.addEventListener("abort", abortFromCaller, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", abortFromCaller);
    },
  };
}

export function canonicalizeStructureDownloadUrl(rawUrl: string): string {
  if (
    DANGEROUS_STRUCTURE_URL_RE.test(rawUrl) ||
    DANGEROUS_ENCODED_STRUCTURE_URL_RE.test(rawUrl)
  ) {
    throw new Error("Structure URL contains characters that are unsafe for ChimeraX commands.");
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Structure URL must be a valid URL.");
  }

  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Structure URL must be an https URL without credentials, query, or fragment.");
  }

  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  const allowed =
    (host === "alphafold.ebi.ac.uk" && ALPHAFOLD_STRUCTURE_PATH_RE.test(path)) ||
    (host === "files.rcsb.org" && RCSB_STRUCTURE_PATH_RE.test(path));
  if (!allowed) {
    throw new Error("Structure URL must be a known AlphaFold or RCSB structure download URL.");
  }

  return url.href;
}

export function canonicalizeChimeraXStructureUrl(rawUrl: string): string {
  return canonicalizeStructureDownloadUrl(rawUrl);
}

/**
 * Probe whether ChimeraX REST server is listening.
 * Tries GET http://127.0.0.1:{port}/run with a short timeout.
 *
 * Intentionally swallows all errors (including network and abort) and reports
 * `available: false` — the modal uses this to gate a "Open in ChimeraX" button
 * and never needs to distinguish "no server" from "wrong port" at the call site.
 */
export async function probeChimeraX(
  port: number = DEFAULT_PORT,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<ChimeraXStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHIMERAX_PROBE_TIMEOUT_MS);
  try {
    const resp = await transport(chimeraxUrl(port), {
      method: "GET",
      signal: controller.signal,
    });
    clearTimeout(timer);
    // Any response means ChimeraX is listening
    const available = resp.ok || resp.status > 0;
    return { available, port };
  } catch {
    clearTimeout(timer);
    return { available: false, port };
  }
}

/**
 * Send a command string to ChimeraX.
 * POST http://127.0.0.1:{port}/run with form data: command={cmd}
 */
export async function sendChimeraXCommand(
  command: string,
  port: number = DEFAULT_PORT,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<void> {
  const body = new URLSearchParams({ command });
  const commandAbort = commandSignal(signal);
  try {
    const resp = await transport(chimeraxUrl(port), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: commandAbort.signal,
    });
    if (!resp.ok) {
      throw new Error(
        `ChimeraX command "${command}" failed on port ${port}: ${resp.status} ${resp.statusText}`,
      );
    }
  } catch (err) {
    if (commandAbort.didTimeout()) {
      // Preserve the underlying abort/network error so callers that want
      // diagnostics can walk the chain. `.cause` is the ES2022 idiom; we
      // attach it manually here because the project targets ES2020.
      const timeoutErr = new Error(
        `ChimeraX command "${command}" timed out after ${CHIMERAX_COMMAND_TIMEOUT_MS} ms on port ${port}.`,
      );
      (timeoutErr as Error & { cause?: unknown }).cause = err;
      throw timeoutErr;
    }
    throw err;
  } finally {
    commandAbort.cleanup();
  }
}

/**
 * Open a structure in ChimeraX with appropriate coloring.
 */
export async function openInChimeraX(
  cifUrl: string,
  isAlphaFold: boolean,
  port: number = DEFAULT_PORT,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
  signal?: AbortSignal,
): Promise<void> {
  const structureUrl = canonicalizeChimeraXStructureUrl(cifUrl);

  // Open the structure
  await sendChimeraXCommand(`open ${structureUrl}`, port, signal, transport);

  if (isAlphaFold) {
    // Color by pLDDT (AlphaFold confidence coloring)
    await sendChimeraXCommand("color bfactor palette alphafold", port, signal, transport);
  } else {
    // Default coloring for experimental structures
    await sendChimeraXCommand("color bychain", port, signal, transport);
  }
}
