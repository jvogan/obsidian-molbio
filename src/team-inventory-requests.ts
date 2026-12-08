/** The shared-folder request path. A member computer signs its join file and its request files with an
 * Ed25519 key that never leaves its private state folder; the team hub verifies them. Pure logic only: the canonical
 * form, keys, signatures, file names and strict parsing of the files under _molbio/team-requests/. */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type JsonWebKey, type KeyObject } from "crypto";
import { inventoryReason } from "./inventory-reason";

export const VAULT_REQUESTS_ROOT = "_molbio/team-requests";
export const VAULT_REQUEST_MAX_BYTES = 16 * 1024;
/** A file that does not parse may still be arriving in pieces; after this long it is answered as unreadable. */
export const VAULT_REQUEST_UNREADABLE_MS = 10 * 60_000;
export const VAULT_OUTCOME_KEEP_MS = 30 * 24 * 60 * 60_000;
export const VAULT_DEVICE_OUTCOME = "_device.json";
/** Domain labels: the hub signs answers and turn-off records with its own key. */
const LABELS = { join: "molbio-team-join-v1", request: "molbio-team-request-v1", "device-answer": "molbio-team-device-answer-v1",
  answer: "molbio-team-answer-v1", closed: "molbio-team-closed-v1" };
export type VaultSignedKind = keyof typeof LABELS;
export const VAULT_HUB_FILE = "hub.json";
const NAME_ID = /^[a-z0-9][a-z0-9-]*$/;
const REVISION = /^sha256:[0-9a-f]{64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const CONTROL = /[\x00-\x1f\x7f]/;

export type VaultRequestKind = "use" | "restock";
export interface VaultRequestCommand { kind: VaultRequestKind; path: string; amountDelta: string; reason: string }
export interface VaultDeviceFile {
  version: 1; teamId: string; hubId: string; deviceId: string; displayName: string; publicKey: string; createdAt: string; signature: string;
}
export interface VaultRequestFile {
  version: 1; teamId: string; hubId: string; deviceId: string; requestId: string; command: VaultRequestCommand;
  basedOn: { path: string; revision: string }; createdAt: string; signature: string;
}
export type VaultOutcomeStatus = "waiting" | "accepted" | "declined" | "conflict" | "failed" | "refused" | "unreadable";
export const VAULT_OUTCOME_STATUSES: readonly VaultOutcomeStatus[] = ["waiting", "accepted", "declined", "conflict", "failed", "refused", "unreadable"];
/** amountLeft: on a conflict over an amount, the amount the stock note holds. */
export interface VaultOutcome {
  version: 2; requestId: string; status: VaultOutcomeStatus; reason?: string; amountAfter?: string; amountLeft?: string;
  decidedAt: string; by?: string;
}
export type VaultDeviceStatus = "approved" | "refused" | "removed";
/** _device.json: the team hub's decision on the member key whose join code is fingerprint. */
export interface VaultDeviceOutcome { status: VaultDeviceStatus; fingerprint: string }

/** Device IDs and request IDs become file names: lower-case letters, digits and hyphens, no leading hyphen. */
export function validVaultDeviceId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && NAME_ID.test(value);
}
export function vaultRequestPrefix(deviceId: string): string { return `vreq-${deviceId.slice(0, 8)}-`; }
export function validVaultRequestId(value: unknown, deviceId: string): value is string {
  return typeof value === "string" && value.length <= 100 && NAME_ID.test(value) && value.startsWith(vaultRequestPrefix(deviceId))
    && value.length > vaultRequestPrefix(deviceId).length;
}
/** vreq-<device prefix>-<milliseconds, base 36, fixed width>-<random>: names sort by the time they were made. */
export function newVaultRequestId(deviceId: string, now = Date.now()): string {
  return `${vaultRequestPrefix(deviceId)}${now.toString(36).padStart(10, "0")}-${randomBytes(6).toString("hex")}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
/** Keys sorted at every level, no white space. Only JSON values are accepted: a number must be finite. */
export function vaultCanonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("A signed team request holds only finite numbers.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(vaultCanonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${vaultCanonicalJson(value[key])}`).join(",")}}`;
  }
  throw new Error("A signed team request holds only JSON values.");
}
/** The bytes signed and verified: a fixed label, a newline, then the canonical form of every field but signature. */
export function vaultSignedBytes(kind: VaultSignedKind, value: Record<string, unknown>): Buffer {
  const { signature: _signature, ...fields } = value;
  return Buffer.from(`${LABELS[kind]}\n${vaultCanonicalJson(fields)}`, "utf8");
}

/** The private key as stored in this computer's private state folder; never written to the vault. */
export interface VaultPrivateKeyFile { version: 1; deviceId: string; publicKey: string; privateKey: JsonWebKey }
export function newVaultKeyFile(deviceId: string): VaultPrivateKeyFile {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { version: 1, deviceId, publicKey: String(jwk.x), privateKey: jwk };
}
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
function publicKeyObject(publicKey: string): KeyObject | null {
  if (!PUBLIC_KEY.test(publicKey) || Buffer.from(publicKey, "base64url").length !== 32) return null;
  try { return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }); } catch { return null; }
}
/** Loads the stored key and checks that it still matches its public half. Error text never holds key material. */
export function vaultPrivateKey(file: VaultPrivateKeyFile, deviceId: string): KeyObject {
  try {
    if (file?.version !== 1 || file.deviceId !== deviceId || !PUBLIC_KEY.test(file.publicKey)) throw new Error();
    const key = createPrivateKey({ key: file.privateKey, format: "jwk" });
    if (createPublicKey(key).export({ format: "jwk" }).x !== file.publicKey) throw new Error();
    return key;
  } catch {
    throw new Error("This computer's team request key is damaged. Leave the team on this computer and ask to join again.");
  }
}
export function vaultSign(kind: VaultSignedKind, value: Record<string, unknown>, key: KeyObject): string {
  return sign(null, vaultSignedBytes(kind, value), key).toString("base64url");
}
export function vaultVerify(kind: VaultSignedKind, value: Record<string, unknown>, publicKey: string): boolean {
  const key = publicKeyObject(publicKey), signature = value.signature;
  if (!key || typeof signature !== "string" || !SIGNATURE.test(signature)) return false;
  try { return verify(null, vaultSignedBytes(kind, value), key, Buffer.from(signature, "base64url")); } catch { return false; }
}
/** The first 16 hex characters (64 bits) of the SHA-256 of the 32-byte public key, as XXXX-XXXX-XXXX-XXXX, for two people
 * to compare. 32 bits fell to a key search in hours. */
export function vaultKeyFingerprint(publicKey: string): string {
  return code(createHash("sha256").update(Buffer.from(publicKey, "base64url")));
}
const code = (hash: ReturnType<typeof createHash>) => hash.digest("hex").slice(0, 16).toUpperCase().match(/.{4}/g)!.join("-");
/** The join code people compare. It covers the member's key and the team hub key the member saved, so the one
 * comparison also proves that the member read the real team hub's key. */
export function vaultJoinCode(memberKey: string, hubKey: string): string {
  return code(createHash("sha256").update("molbio-team-join-code-v1\n").update(Buffer.from(memberKey, "base64url")).update(Buffer.from(hubKey, "base64url")));
}
/** The team hub's signing key, derived from the team hub secret, so it is never stored and lasts as long as the
 * hub's settings. Only the public half leaves this computer, in hub.json. */
export function vaultHubKey(authorityKey: string): { publicKey: string; key: KeyObject } {
  const seed = createHash("sha256").update(`molbio-team-hub-key-v1\n${authorityKey}`).digest();
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  return { publicKey: String(createPublicKey(key).export({ format: "jwk" }).x), key };
}
/** An answer as the team hub writes it, signed for one member computer. deviceId is signed but not stored. */
export function vaultSignAnswer<T extends Record<string, unknown>>(kind: "device-answer" | "answer", value: T, deviceId: string, key: KeyObject): T & { signature: string } {
  return { ...value, signature: vaultSign(kind, { ...value, deviceId }, key) };
}
const FINGERPRINT = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;

function exactKeys(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return required.every(key => key in value) && keys.every(key => required.includes(key) || optional.includes(key));
}
const text = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value);
const TEAM_ID = /^[a-zA-Z0-9-]{8,80}$/;
const HUB_ID = /^[0-9a-f]{64}$/;
/** Direction marks, overrides and isolates, and invisible characters, which can hide or turn a name around.
 * Every default-ignorable character, and U+3164 and U+180E, which show as nothing. */
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u3164\u180e]|\p{Default_Ignorable_Code_Point}/u;
export function validVaultDisplayName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length >= 1 && value.trim().length <= 60 && !CONTROL.test(value) && !INVISIBLE.test(value)
    && value === value.trim();
}

function parseJson(source: string): unknown {
  try { return JSON.parse(source); } catch { return undefined; }
}
/** A device file with exactly the expected fields whose signature verifies with its own key; null otherwise. */
export function parseVaultDeviceFile(source: string): VaultDeviceFile | null {
  const value = parseJson(source);
  if (!exactKeys(value, ["version", "teamId", "hubId", "deviceId", "displayName", "publicKey", "createdAt", "signature"])) return null;
  if (value.version !== 1 || typeof value.teamId !== "string" || !TEAM_ID.test(value.teamId) || typeof value.hubId !== "string"
    || !HUB_ID.test(value.hubId) || !validVaultDeviceId(value.deviceId) || !validVaultDisplayName(value.displayName)
    || typeof value.publicKey !== "string" || typeof value.createdAt !== "string" || !ISO_TIME.test(value.createdAt)) return null;
  return vaultVerify("join", value, value.publicKey) ? value as unknown as VaultDeviceFile : null;
}
/** Step 2 of the hub's checks: exactly the expected fields and types. The signature is checked later, with the approved key. */
export function parseVaultRequestFile(source: string): VaultRequestFile | null {
  const value = parseJson(source);
  if (!exactKeys(value, ["version", "teamId", "hubId", "deviceId", "requestId", "command", "basedOn", "createdAt", "signature"])) return null;
  if (value.version !== 1 || typeof value.teamId !== "string" || typeof value.hubId !== "string" || typeof value.deviceId !== "string"
    || typeof value.requestId !== "string" || !isPlainObject(value.command) || typeof value.signature !== "string"
    || !exactKeys(value.basedOn, ["path", "revision"]) || typeof value.basedOn.path !== "string" || typeof value.basedOn.revision !== "string"
    || typeof value.createdAt !== "string" || !ISO_TIME.test(value.createdAt)) return null;
  return value as unknown as VaultRequestFile;
}
/** Step 6, and the member's own check before it writes: a use or a restock with exactly these fields. */
export function vaultRequestCommandProblem(command: unknown): string | null {
  if (!exactKeys(command, ["kind", "path", "amountDelta", "reason"])) {
    return "A request through the shared folder can only use or restock a stock note, with an amount and a reason.";
  }
  if (command.kind !== "use" && command.kind !== "restock") return "A member computer can send only a use or a restock through the shared folder.";
  if (!text(command.path, 500) || !/\.md$/i.test(String(command.path))) return "Choose a stock note for this request.";
  if (!text(command.amountDelta, 60) || !String(command.amountDelta).trim()) return "Enter an amount for this request.";
  if (typeof command.reason !== "string" || !inventoryReason(command.reason) || command.reason.length > 300) {
    return "Enter a reason of at most 300 characters for this request.";
  }
  return null;
}
export function validVaultRevision(value: unknown): boolean { return typeof value === "string" && REVISION.test(value); }

/** hub.json, the team hub's public details, which a member saves when it first asks to join. Not signed: the
 * join code people compare covers the key it names. */
export function parseVaultHubFile(source: string): { teamId: string; hubId: string; hubKey: string } | null {
  const value = parseJson(source);
  if (!exactKeys(value, ["version", "teamId", "hubId", "hubKey"]) || value.version !== 1 || typeof value.teamId !== "string"
    || !TEAM_ID.test(value.teamId) || typeof value.hubId !== "string" || !HUB_ID.test(value.hubId) || typeof value.hubKey !== "string"
    || !publicKeyObject(value.hubKey)) return null;
  return { teamId: value.teamId, hubId: value.hubId, hubKey: value.hubKey };
}
const answerFor = (value: Record<string, unknown>, kind: "device-answer" | "answer", deviceId: string, hubKey: string) =>
  value.version === 2 && vaultVerify(kind, { ...value, deviceId }, hubKey);
/** An answer read on a member. Null unless the team hub signed it for this computer (version 1 counts as absent).
 * It is still parsed strictly and shown as text only. */
export function parseVaultOutcome(source: string, requestId: string, deviceId: string, hubKey: string): VaultOutcome | null {
  const value = parseJson(source);
  if (!exactKeys(value, ["version", "requestId", "status", "decidedAt", "signature"], ["reason", "amountAfter", "amountLeft", "by"])) return null;
  if (!answerFor(value, "answer", deviceId, hubKey) || value.requestId !== requestId || !VAULT_OUTCOME_STATUSES.includes(value.status as VaultOutcomeStatus)
    || typeof value.decidedAt !== "string" || !ISO_TIME.test(value.decidedAt)
    || (value.reason !== undefined && !text(value.reason, 400)) || (value.amountAfter !== undefined && !text(value.amountAfter, 60))
    || (value.amountLeft !== undefined && !text(value.amountLeft, 60)) || (value.by !== undefined && !text(value.by, 120))) return null;
  const { signature: _signature, ...outcome } = value;
  return outcome as unknown as VaultOutcome;
}
export function parseVaultDeviceOutcome(source: string, deviceId: string, hubKey: string): VaultDeviceOutcome | null {
  const value = parseJson(source);
  if (!exactKeys(value, ["version", "status", "fingerprint", "signature"]) || !answerFor(value, "device-answer", deviceId, hubKey)) return null;
  if (typeof value.fingerprint !== "string" || !FINGERPRINT.test(value.fingerprint)) return null;
  const status = value.status;
  if (status !== "approved" && status !== "refused" && status !== "removed") return null;
  return { status, fingerprint: value.fingerprint };
}
/** Text for an answer: no hashes, one line, bounded. */
export function vaultOutcomeText(value: string, max = 300): string {
  const cleaned = value.replace(/sha256:[0-9a-f]{64}/g, "a recorded version").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}
