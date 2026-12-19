// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isAgentLedgerPath } from "./agent-write-ledger.ts";

/**
 * A refusal an agent can act on: the target does not exist (404), the input is
 * wrong (422), clashes with the vault's current state (409), or the agent
 * ledger cannot record the write (503). The message says what to change.
 */
export class OperationRefusalError extends Error {
  readonly status: 404 | 409 | 422 | 503;
  readonly code: string;

  constructor(status: 404 | 409 | 422 | 503, code: string, message: string) {
    super(message);
    this.name = "OperationRefusalError";
    this.status = status;
    this.code = code;
  }
}

/** Only MolBio appends to the agent ledger; no agent may create, replace, move, hide or delete it. */
export function assertNotAgentLedgerPath(path: string, label = "Path", scope: "write" | "create-folder" = "write"): void {
  if (isAgentLedgerPath(path, scope)) {
    throw new OperationRefusalError(409, "AGENT_LEDGER_PROTECTED",
      `${label} "${path}" would replace or hide the agent ledger, MolBio/Agent ledger.md. Only MolBio adds to it, and no agent may replace, move or delete it or its MolBio folder. Choose another path.`);
  }
}

/**
 * The one check for a caller-chosen output path or folder. Writes stay in the
 * notes area: no absolute or drive path, no `..`, and no hidden segment such
 * as `.obsidian` or `.git`. Returns the cleaned vault-relative path, or "" for
 * an empty one.
 */
export function assertVaultOutputPath(path: string, label = "Output path"): string {
  const raw = String(path ?? "").trim().replace(/\\/g, "/");
  if (!raw) return "";
  const refuse = (reason: string): never => {
    throw new OperationRefusalError(422, "UNSAFE_OUTPUT_PATH", `${label} "${raw}" is not a safe vault-relative path: ${reason}`);
  };
  if (/[\u0000-\u001F\u007F]/u.test(raw)) refuse("remove the control characters.");
  if (raw.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw)) {
    refuse("start it inside the vault, not at a drive or the filesystem root.");
  }
  const segments = raw.replace(/^\.\//, "").replace(/\/{2,}/g, "/").replace(/\/$/, "").split("/");
  if (segments.some((segment) => segment === "..")) refuse("remove the \"..\" segments.");
  const hidden = segments.find((segment) => segment.startsWith("."));
  if (hidden !== undefined) {
    refuse(`"${hidden}" is hidden. Choose names that do not start with ".".`);
  }
  assertNotAgentLedgerPath(segments.join("/"), label);
  return segments.join("/");
}
