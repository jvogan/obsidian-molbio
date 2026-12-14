import { bridgeVaultId, buildMcpConfigSnippet } from "../http-bridge-security";
import { statSync } from "fs";
/**
 * Browse registered HTTP/MCP operations alphabetically, filter by name or
 * description, and copy operation IDs or connection settings.
 */

import { App } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { getRegisteredOperations, type BioOperation } from "../operation-registry";
import { rafDebounce } from "./ui-utils";
import { notify } from "../util/notify";
import { sanitizeVaultSegment } from "../vault-names";

// ────────────────────────────────────────────────────────────────────────────
// Search-filter helper (exported for tests)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Filter an operations list by a free-text query against id, name (description
 * row) and description. Case-insensitive. Whitespace-trimmed. An empty query
 * matches every operation.
 *
 * Exported so tests can exercise the filter
 * logic without booting Obsidian / DOM polyfills. Generic so callers passing
 * full `BioOperation[]` get the full row type back, not just the `Pick<...>`.
 */
export function filterOperations<T extends { name: string; description: string }>(
  operations: ReadonlyArray<T>,
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return operations.slice();
  return operations.filter((op) => {
    const haystack = `${op.name} ${op.description}`.toLowerCase();
    return haystack.includes(q);
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin-shape narrow type
// ────────────────────────────────────────────────────────────────────────────

/**
 * The modal accepts an OPTIONAL plugin reference — used to surface the HTTP
 * bridge URL when the user has the bridge enabled, AND to resolve the
 * absolute path to this plugin folder so the MCP config snippet shows a
 * ready-to-paste `args` array instead of a `/path/to/...` placeholder.
 *
 * We deliberately keep this typed as a minimal structural shape rather than
 * the full plugin class so the modal stays light to import (no main.ts ↔
 * modal cycle). `manifest.dir` is the vault-relative folder ("e.g.
 * .obsidian/plugins/molbio") that Obsidian populates when the plugin is
 * loaded — combined with `app.vault.adapter.basePath` (desktop only) it
 * yields an absolute filesystem path.
 */
export interface OperationsListModalPlugin {
  settings?: {
    httpBridgePort?: number;
    httpBridgeEnabled?: boolean;
  };
  manifest?: {
    dir?: string;
    id?: string;
  };
  httpBridge?: {
    getAuthTokenFilePath?: () => string | null;
  };
  ensureBridge?: () => { start(port: number): Promise<void>; isRunning(): boolean };
  /**
   * Optional method to flip the bridge ON from the Bridge-OFF
   * banner CTA. The modal calls it via `plugin.startHttpBridge?.()` so
   * builds remain green even when the host plugin doesn't expose
   * the method.
   */
  startHttpBridge?: () => void | Promise<void>;
  /**
   * Provided by the host plugin so the banner CTA can persist the
   * `httpBridgeEnabled = true` flip alongside the bridge start. Called
   * via `?.()` so missing-method environments don't break.
   */
  saveSettings?: () => void | Promise<void>;
}

// ────────────────────────────────────────────────────────────────────────────
// MCP config snippet — built per-open so we can substitute the actual path
// when one is resolvable (desktop FileSystemAdapter + loaded plugin manifest).
// ────────────────────────────────────────────────────────────────────────────

const MCP_PATH_PLACEHOLDER = "/absolute/path/to/mcp-server/molbio-mcp.js";

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Ready-to-paste bridge call that reads, but never prints, the rotating token. */
export function buildAuthenticatedOperationCurl(
  port: number,
  operationName: string,
  tokenFilePath?: string | null,
  vaultId?: string,
): string {
  const tokenSource = tokenFilePath
    ? `TOKEN_FILE=${shellSingleQuote(tokenFilePath)}`
    : 'TOKEN_FILE="${MOLBIO_BRIDGE_TOKEN_FILE:?Set MOLBIO_BRIDGE_TOKEN_FILE to the running bridge token path}"';
  return `${tokenSource}\n` +
    `printf 'header = "Authorization: Bearer %s"\\n' "$(tr -d '\\r\\n' < "$TOKEN_FILE")" | \\\n` +
    `curl -X POST 'http://127.0.0.1:${port}/operations/${operationName}' --config - \\\n` +
    // The bridge refuses a call meant for another vault on the same port.
    (vaultId ? `  -H 'X-MolBio-Vault-Id: ${vaultId}' \\\n` : "") +
    `  -H 'Content-Type: application/json' \\\n` +
    `  -d '{}'`;
}

// ────────────────────────────────────────────────────────────────────────────
const ACTIONS_CELL_STYLE =
  "display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; min-width: 0;";

// Vault-distinguishing MCP server key. Multiple Obsidian
// vaults registering under the same `"molbio"` key in the `mcpServers` map
// of an MCP client such as Claude Desktop would collide — the second one
// silently overwrites the first. Suffix the key with a sanitized vault
// segment so each vault's snippet drops into the config side-by-side.
// `findMcpServerKey` is shared with the visible hint helper so both reads
// stay in sync.
function buildMcpServerKey(app: App): string {
  const segment = sanitizeVaultSegment(app.vault.getName(), "vault");
  return `molbio-${segment}`;
}

export { buildMcpConfigSnippet };

function checkMcpServer(path: string | null) {
  if (!path) return { path: MCP_PATH_PLACEHOLDER, hint: "Replace the placeholder path." };
  try {
    if (statSync(path).isFile()) return { path, hint: "Path resolved." };
  } catch { /* The companion is optional and may be unreadable. */ }
  return { path: MCP_PATH_PLACEHOLDER, hint: "MCP server not found at this path." };
}

export function mcpServerPathHint(path: string | null): string {
  return checkMcpServer(path).hint;
}

/**
 * Example snippet for the extension API footer — pasted into another
 * Obsidian plugin's `onload()`. Mirrors the public surface of
 * `registerOperation()` in `operation-registry.ts`. Kept as a module
 * constant so the Copy-example button and the visible <pre> show the
 * exact same text.
 */
const REGISTER_OPERATION_EXAMPLE = `// In your plugin's onload():
const molbio = this.app.plugins.getPlugin("molbio");
molbio?.registerOperation({
  name: "my_custom_op",
  description: "What it does",
  httpMethod: "POST",
  requiresWrites: false,
  inputSchema: { type: "object", properties: {} }, // JSON Schema
  // app is the Obsidian App; context is optional caller metadata.
  execute: async (input, app, context) => { /* ... */ },
  summarize: ({ input, result }) => \`Did the thing: \${JSON.stringify(result)}\`,
});`;

/**
 * Resolve the absolute path to this plugin's `mcp-server/molbio-mcp.js`
 * entrypoint, or `null` if any required input is missing (mobile adapters
 * don't expose `basePath`; the modal can also be opened without a plugin
 * reference for type-narrow callers).
 */
function resolveMcpServerPath(
  app: App,
  plugin: OperationsListModalPlugin | undefined,
): string | null {
  const adapterBase = (app.vault.adapter as { basePath?: string }).basePath;
  const manifestDir = plugin?.manifest?.dir;
  if (!adapterBase || !manifestDir) return null;
  return `${adapterBase}/${manifestDir}/mcp-server/molbio-mcp.js`;
}

// ────────────────────────────────────────────────────────────────────────────
// Clipboard helper
// ────────────────────────────────────────────────────────────────────────────

/**
 * Single copy-to-clipboard helper used by every Copy button in the modal.
 * Mirrors the defensive pattern in bio-result-modal.ts: feature-detects
 * `navigator.clipboard.writeText`, falls back to a polite Notice telling the
 * user to select-and-copy manually when the API is unavailable (Obsidian
 * desktop has it; some sandboxed test harnesses don't).
 *
 * Routes success/error messages through `notify` so duration + period
 * punctuation stay consistent with the rest of the plugin.
 */
function copyToClipboard(text: string, label: string): void {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        notify.copied(label);
      })
      .catch(() => {
        notify.copyFailed("manual");
      });
  } else {
    notify.copyFailed("no-api");
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class OperationsListModal extends MolBioModal {
  private readonly plugin?: OperationsListModalPlugin;
  private query = "";
  private resultsEl: HTMLElement | null = null;
  private countEl: HTMLElement | null = null;
  private readonly operations: BioOperation[];
  private readonly mcpPathHint: string;
  /** Final snippet string — substituted path if resolved, else placeholder. */
  private readonly mcpConfigSnippet: string;
  /** Vault-distinguishing key for the snippet's mcpServers map. */
  private readonly mcpServerKey: string;
  /**
   * Filter pills — both default on. Clicking a pill toggles
   * inclusion of that bucket; turning both off shows nothing (matching
   * "filter both away" intent). The pill DOM elements are tracked so
   * `aria-pressed` + active-class state stay in sync without rebuilding
   * them on every keystroke.
   */
  private filterRead = true;
  private filterWrite = true;
  private readPillEl: HTMLButtonElement | null = null;
  private writePillEl: HTMLButtonElement | null = null;
  /** Kept refs so the "Clear filters" CTA in the
   * filtered-no-match empty state can reset query + pills + visuals. */
  private searchEl: HTMLInputElement | null = null;
  private readPillApply: (() => void) | null = null;
  private writePillApply: (() => void) | null = null;
  /**
   * Once the modal is open the row DOM is
   * stable for the modal's lifetime, so we keep tracked references to the
   * rendered rows + block headers + count text and toggle `style.display`
   * instead of rebuilding everything on every keystroke. Empty-state
   * elements are also kept so they can flip visibility without DOM churn.
   *
   * - `rowEntries` holds one entry per registered operation with the
   *   pre-lowercased haystack and the `requiresWrites` flag — both used
   *   in `updateVisibility()` to decide display.
   * - `blockHeaderEntries` holds the GET / POST block headers + their
   *   running count nodes so we can re-text the count and hide the
   *   whole block when all its rows are hidden.
   * - `emptyZeroEl` is the "no operations registered" state (rendered
   *   only when `operations.length === 0`, never toggled at runtime —
   *   the registry doesn't mutate while the modal is open).
   * - `emptyFilteredEl` is the "no matches" state, shown/hidden based on
   *   the visible-count from `updateVisibility()`.
   */
  private rowEntries: Array<{
    el: HTMLElement;
    haystack: string;
    isWrite: boolean;
  }> = [];
  private blockHeaderEntries: Array<{
    el: HTMLElement;
    countEl: HTMLElement;
  }> = [];
  private tableEl: HTMLElement | null = null;
  /** The description cells, so the ones a narrow grid cuts can carry their whole sentence. */
  private descEls: HTMLElement[] = [];
  private descObserver: ResizeObserver | null = null;
  private curlButtons: Array<{ button: HTMLButtonElement; name: string }> = [];
  private rowHelp: HTMLElement | null = null;
  private rowHelpAnchor: HTMLElement | null = null;
  private emptyFilteredEl: HTMLElement | null = null;
  private emptyFilteredCopyEl: HTMLElement | null = null;
  /**
   * RAF-debounced visibility update — coalesces multiple keystrokes (and
   * pill clicks) in the same frame into one DOM pass, instead of rebuilding
   * the entire results subtree (~65 operations × per-row listeners) on each
   * keystroke, which causes a perceptible filter-flash + reflow per input
   * event.
   */
  private renderResultsDebounced = rafDebounce(() => this.updateVisibility());

  constructor(app: App, plugin?: OperationsListModalPlugin) {
    super(app, {
      title: "Operations",
      // Name concrete clients instead of the jargon "agents", so
      // newcomers understand what kinds of programs invoke these endpoints.
      description:
        "HTTP/MCP operation catalog.",
      size: "lg",
    });
    this.plugin = plugin;
    // Snapshot the registry at construction time so a hot-reload while the
    // modal is open doesn't cause rows to vanish mid-scroll.
    this.operations = getRegisteredOperations()
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    // Per-row haystacks live on `rowEntries` (populated
    // during the one-time `renderResults()` build).
    // Resolve plugin path once at open time — it doesn't change while the
    // modal is on screen, and we want consistent behaviour between the
    // visible <pre> block and the Copy snippet button.
    const server = checkMcpServer(resolveMcpServerPath(app, plugin));
    this.mcpPathHint = server.hint;
    // Compute the vault-distinguishing server key once so the
    // snippet, the hint paragraph, and the Copy snippet button all show
    // the same identifier.
    this.mcpServerKey = buildMcpServerKey(app);
    this.mcpConfigSnippet = buildMcpConfigSnippet(
      server.path,
      this.mcpServerKey,
      plugin?.settings?.httpBridgePort ?? 7474,
      plugin?.httpBridge?.getAuthTokenFilePath?.(),
      { id: bridgeVaultId(app), name: app.vault.getName() },
    );
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-operations-list-modal");
    contentEl.addEventListener("scroll", this.positionRowHelp, true);

    // Tag the modal root with `is-bridge-off` when
    // the HTTP bridge is disabled in settings. CSS uses this to dim the
    // connection-helpers panel + neutralize the per-row curl buttons so
    // the visible body matches the bridge-OFF banner's warning instead
    // of contradicting it.
    const bridgeOff = this.plugin?.settings?.httpBridgeEnabled === false;
    if (bridgeOff) {
      contentEl.addClass("is-bridge-off");
    }

    // ── Subtitle / lede ────────────────────────────────────────────────────
    // Concrete client names, not "agents" jargon.
    // ── Bridge-OFF banner ──────────────────────────────────────────────────
    // When the HTTP bridge is disabled, the curl rows below silently point
    // at a port nothing is listening on. Surface that fact at the top with
    // an Enable CTA so users don't have to guess why requests fail.
    this.renderBridgeOffBanner(contentEl);

    // ── Bridge + MCP helper section ────────────────────────────────────────
    this.renderConnectionHelpers(contentEl);

    // ── Read/write filter pills ────────────────────────────────────────────
    // Sit above the search so the user can narrow by kind before fuzzing the
    // text query. Both default to on (show everything); clicks toggle either
    // pill off. Reuses the same rafDebounce pipeline as the search input.
    this.renderFilterPills(contentEl);

    // ── Search input ───────────────────────────────────────────────────────
    const searchWrap = contentEl.createDiv({ cls: "molbio-operations-search-wrap" });
    const search = searchWrap.createEl("input", {
      cls: "molbio-operations-search molbio-shortcuts-search",
      attr: {
        type: "search",
        placeholder: "Filter operations",
        "aria-label": "Filter registered operations",
        autocomplete: "off",
        spellcheck: "false",
      },
    }) as HTMLInputElement;
    search.addEventListener("input", () => {
      this.query = search.value;
      // Coalesce keystrokes via rafDebounce so rapid
      // typing produces one DOM rebuild per frame, not one per keystroke.
      this.renderResultsDebounced();
    });
    // Track the input so the empty-state "Clear
    // filters" affordance can sync the visible field with `this.query`.
    this.searchEl = search;
    this.countEl = searchWrap.createSpan({
      cls: "molbio-operations-count",
      attr: { role: "status", "aria-live": "polite" },
    });

    // ── Results table ──────────────────────────────────────────────────────
    this.resultsEl = contentEl.createDiv({ cls: "molbio-operations-results" });
    this.renderResults();

    // ── Extension API footer ───────────────────────────────────────────────
    // Subtle, collapsed-by-default — power users click to reveal the
    // registerOperation() example snippet. Stays at the very bottom so it
    // doesn't compete with the main operations list.
    this.renderExtensionFooter(contentEl);

    setTimeout(() => {
      try {
        search.focus();
      } catch {
        // Some test harnesses don't implement focus().
      }
    }, 50);
  }

  onClose(): void {
    // Drop the bridge-off class so a subsequent
    // open with the bridge enabled doesn't inherit dimmed chrome.
    this.contentEl.removeClass("is-bridge-off");
    this.descObserver?.disconnect();
    this.descObserver = null;
    this.descEls = [];
    this.curlButtons = [];
    this.contentEl.removeEventListener("scroll", this.positionRowHelp, true);
    this.rowHelp?.remove();
    this.rowHelp = this.rowHelpAnchor = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ── Section renderers ────────────────────────────────────────────────────

  /**
   * When the HTTP bridge is disabled in settings, render a
   * top-of-modal banner explaining that the curl rows below won't connect.
   * Includes an "Enable bridge" CTA that flips the flag, persists settings,
   * and starts the bridge.
   *
   * The banner is a no-op when `httpBridgeEnabled` is true OR the modal was
   * constructed without a plugin reference (test harness).
   */
  private renderBridgeOffBanner(parent: HTMLElement): void {
    const enabled = this.plugin?.settings?.httpBridgeEnabled;
    if (enabled !== false) return;

    const banner = parent.createDiv({
      cls: "molbio-modal-info-banner molbio-operations-bridge-off-banner",
      attr: { role: "status", "aria-live": "polite" },
    });
    // Styling lives in styles.css under the
    // ".molbio-operations-bridge-off-banner" selector so the banner
    // uses a calm neutral panel + left-edge accent stripe instead of a
    // bright error-tinted fill. The modal title stays the loudest
    // element on screen.

    const messages = banner.createDiv({ cls: "molbio-operations-bridge-messages" });
    const textWrap = messages.createDiv({ cls: "molbio-operations-bridge-off-text" });
    textWrap.createEl("div", { text: "The HTTP bridge is off." });
    textWrap.createEl("div", {
      // shorter; says what the bridge is for.
      text: "Turn it on so local agents such as Claude Code can call these.",
    });
    const enabledText = messages.createDiv({ cls: "molbio-operations-bridge-off-text molbio-operations-bridge-on-text" });
    enabledText.createEl("div", { text: "HTTP bridge enabled." });
    // the next step to connect an agent, not a pointer to the curl buttons.
    enabledText.createEl("div", { text: "Copy the MCP snippet into your agent's config." });

    // No `mod-cta` (violet accent) here: this is a warning-state CTA.
    // Style inline with `--text-warning` (the established amber/saffron
    // token) so the CTA colour signals "warning state" instead of
    // "primary action." The "Read only" / "Includes write" info pills below
    // stay neutral.
    const enableBtn = banner.createEl("button", {
      cls: "molbio-operations-bridge-enable-btn",
      text: "Enable bridge",
      attr: {
        type: "button",
        "aria-label": "Enable bridge: Enable the HTTP bridge",
      },
    });
    // a flat button the height and surface of Copy URL, not an amber fill; the banner says the state.
    enableBtn.setAttribute(
      "style",
      [
        "padding: 4px 12px",
        "height: 28px",
        "border-radius: 6px",
        "border: 1px solid var(--background-modifier-border)",
        "background: var(--background-secondary)",
        "color: var(--text-normal)",
        "box-shadow: none",
        "cursor: pointer",
        "font-size: var(--font-ui-small)",
      ].join("; "),
    );
    enableBtn.addEventListener("click", () => {
      void this.handleEnableBridge(banner, enableBtn);
    });
  }

  /**
   * Shared click handler for the Enable-bridge CTA. Flips the
   * `httpBridgeEnabled` flag, persists settings, and starts the bridge
   * through the host plugin.
   */
  private async handleEnableBridge(
    banner: HTMLElement,
    btn: HTMLButtonElement,
  ): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) {
      notify.warn("Plugin reference unavailable. Enable the bridge from Settings.");
      return;
    }
    if (btn.getAttribute("aria-disabled") === "true") return;
    btn.setAttribute("aria-disabled", "true");
    btn.setAttribute("aria-busy", "true");
    let saved = false;
    try {
      if (plugin.settings) {
        plugin.settings.httpBridgeEnabled = true;
      }
      await plugin.saveSettings?.();
      saved = true;
      if (plugin.startHttpBridge) {
        await plugin.startHttpBridge();
      } else {
        const bridge = plugin.ensureBridge?.();
        if (!bridge) throw new Error("Bridge startup unavailable");
        await bridge.start(plugin.settings?.httpBridgePort ?? 7474);
        if (!bridge.isRunning()) throw new Error("Bridge startup failed");
      }
      notify.copied("Bridge enabled");
      if (!banner.isConnected) return;
      this.contentEl.removeClass("is-bridge-off");
      for (const { button, name } of this.curlButtons) this.setCurlBridgeState(button, name, false);
      this.positionRowHelp();
      this.announce("HTTP bridge enabled.");
    } catch {
      if (plugin.settings) {
        plugin.settings.httpBridgeEnabled = false;
        if (saved) {
          try { await plugin.saveSettings?.(); } catch { /* Keep the startup failure visible. */ }
        }
      }
      notify.warn("Could not enable the bridge. Open Settings → MolBio → HTTP bridge.");
      btn.removeAttribute("aria-disabled");
    } finally {
      btn.removeAttribute("aria-busy");
    }
  }

  private renderConnectionHelpers(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-operations-connection" });

    // ── HTTP bridge URL (only if the port is set in plugin settings) ───────
    const port = this.plugin?.settings?.httpBridgePort;
    if (typeof port === "number" && Number.isFinite(port) && port > 0) {
      const bridgeUrl = `http://127.0.0.1:${port}`;
      const row = section.createDiv({ cls: "molbio-operations-connection-row" });
      row.createEl("div", {
        cls: "molbio-operations-connection-label",
        text: "HTTP bridge URL",
      });
      const valueWrap = row.createDiv({ cls: "molbio-operations-connection-value" });
      const code = valueWrap.createEl("code", {
        cls: "molbio-operations-connection-code",
        text: bridgeUrl,
      });
      code.setAttribute("aria-label", `HTTP bridge URL: ${bridgeUrl}`);
      const copyBtn = valueWrap.createEl("button", {
        cls: "molbio-operations-copy-btn molbio-operations-copy-btn--size-parity",
        text: "Copy URL",
        attr: { type: "button", "aria-label": "Copy URL: Copy bridge URL to clipboard" },
      });
      // "Copy URL" and "Copy snippet" are both copy-to-clipboard with the same
      // intent, so inline-style both buttons with the same height/padding/radius
      // so they read as one paired control.
      copyBtn.setAttribute(
        "style",
        [
          "padding: 4px 12px",
          "height: 28px",
          "border-radius: 6px",
          "border: 1px solid var(--background-modifier-border)",
          "background: var(--background-secondary)",
          "color: var(--text-normal)",
          "box-shadow: none",
          "cursor: pointer",
          "font-size: var(--font-ui-small)",
          "line-height: 1",
        ].join("; "),
      );
      copyBtn.addEventListener("click", () => {
        copyToClipboard(bridgeUrl, "bridge URL");
        this.announce(`Copied bridge URL ${bridgeUrl}.`);
      });

      const tokenFilePath = this.plugin?.httpBridge?.getAuthTokenFilePath?.() ?? null;
      if (tokenFilePath) {
        const authRow = section.createDiv({ cls: "molbio-operations-connection-row" });
        authRow.createEl("div", {
          cls: "molbio-operations-connection-label",
          text: "Authentication file",
        });
        const authValue = authRow.createDiv({ cls: "molbio-operations-connection-value" });
        const authCode = authValue.createEl("code", {
          cls: "molbio-operations-connection-code",
          text: tokenFilePath,
        });
        authCode.setAttribute("aria-label", `Bridge authentication token file: ${tokenFilePath}`);
        const copyAuthBtn = authValue.createEl("button", {
          cls: "molbio-operations-copy-btn molbio-operations-copy-btn--size-parity",
          text: "Copy auth path",
          attr: { type: "button", "aria-label": "Copy auth path: Copy bridge authentication file path" },
        });
        copyAuthBtn.addEventListener("click", () => {
          copyToClipboard(tokenFilePath, "authentication path");
          this.announce("Copied bridge authentication file path.");
        });
      }
    }

    // ── MCP config snippet (always shown) ──────────────────────────────────
    const mcpRow = section.createDiv({
      cls: "molbio-operations-connection-row molbio-operations-connection-row--mcp",
    });
    const mcpHeader = mcpRow.createDiv({ cls: "molbio-operations-connection-header" });
    mcpHeader.createEl("div", {
      cls: "molbio-operations-connection-label",
      text: "MCP server config",
    });
    const copySnippet = mcpHeader.createEl("button", {
      cls: "molbio-operations-copy-btn molbio-operations-copy-btn--size-parity",
      text: "Copy snippet",
      attr: { type: "button", "aria-label": "Copy snippet: Copy MCP config snippet to clipboard" },
    });
    // Matches "Copy URL" exactly (same height / padding /
    // radius / surface tone) so the two copy affordances read as a single
    // styled control set.
    copySnippet.setAttribute(
      "style",
      [
        "padding: 4px 12px",
        "height: 28px",
        "border-radius: 6px",
        "border: 1px solid var(--background-modifier-border)",
        "background: var(--background-secondary)",
        "color: var(--text-normal)",
        "box-shadow: none",
        "cursor: pointer",
        "font-size: var(--font-ui-small)",
        "line-height: 1",
      ].join("; "),
    );
    copySnippet.addEventListener("click", () => {
      copyToClipboard(this.mcpConfigSnippet, "MCP config snippet");
      this.announce("Copied MCP config snippet.");
    });
    const hintText = this.mcpPathHint;
    mcpRow
      .createEl("p", {
        cls: "molbio-operations-connection-hint",
        // each case names the one step that connects an agent.
        text: hintText === "Path resolved."
          ? "MCP server found. Needs Node 26 or later. Run npm ci in its folder before first use."
          : hintText === "MCP server not found at this path."
            ? "MCP server not found. Take the mcp-server folder from the release zip, run npm ci inside it, then use the full path to its molbio-mcp.js in the snippet below."
            : hintText,
      })
      .setAttribute("aria-label", "MCP config snippet helper text");
    // no "Multi-vault note"; the vault-specific key is already in the snippet, and nobody acts on it.
    // The MCP JSON block carries no language class: a class would let
    // Obsidian's Markdown pipeline (and certain themes) syntax-highlight tokens
    // like `"node"`, while the URL pill above is plain mono with no
    // highlighting. One visual register for both copy targets: "no
    // highlighting", because the snippet is meant to be copied verbatim and
    // visual noise distracts from the action. We strip any language hint AND
    // inline a "color: inherit" override so any theme tokenizer that fires
    // later can't repaint the JSON tokens.
    const snippetDetails = mcpRow.createEl("details", {
      cls: "molbio-operations-snippet-details",
    });
    snippetDetails.createEl("summary", {
      text: "Show snippet",
    });
    const pre = snippetDetails.createEl("pre", {
      cls: "molbio-operations-connection-snippet",
      attr: { "aria-label": "MCP server JSON snippet" },
    });
    const codeEl = pre.createEl("code", { text: this.mcpConfigSnippet });
    codeEl.setAttribute(
      "style",
      [
        "color: var(--text-normal)",
        "background: transparent",
        "font-family: var(--font-monospace)",
      ].join("; "),
    );
    // Strip any auto-attached language class (`language-json`, etc.) so
    // theme-level tokenizers don't apply syntax-highlight rules. Idempotent
    // when nothing matches.
    codeEl.className = "";
  }

  /**
   * Two toggle pills above the search input that narrow the list
   * to read-only or write operations. Both default on (no narrowing). The
   * pills are buttons with `aria-pressed` reflecting current state so
   * screen readers announce the toggle clearly. They carry inline
   * styles so they look like pills without depending on additional CSS.
   */
  private renderFilterPills(parent: HTMLElement): void {
    const wrap = parent.createDiv({
      cls: "molbio-operations-filter-pills",
      attr: { role: "group", "aria-label": "Filter by operation kind" },
    });

    const makePill = (
      label: string,
      ariaLabel: string,
      getState: () => boolean,
      onToggle: () => void,
    ): { btn: HTMLButtonElement; apply: () => void } => {
      const btn = wrap.createEl("button", {
        cls: "molbio-operations-filter-pill molbio-shortcuts-chip",
        text: label,
        attr: {
          type: "button",
          "aria-label": ariaLabel,
          "aria-pressed": "true",
        },
      });
      // Inline styles so the pills are recognizable without new CSS.
      //
      // The active state is a light neutral selection fill
      // (`--molbio-selected-bg`), so the pills read as informational
      // filters rather than primary actions. The amber bridge-OFF CTA stands alone
      // as the only warning-coloured element in the modal.
      const applyVisualState = () => {
        const active = getState();
        btn.setAttribute("aria-pressed", active ? "true" : "false");
        btn.toggleClass("is-active", active);
        btn.toggleClass("is-inactive", !active);
        btn.setAttribute(
          "style",
          [
            "padding: 4px 10px",
            "height: 28px",
            "border-radius: 6px",
            "border: 1px solid var(--background-modifier-border)",
            "box-shadow: none",
            "cursor: pointer",
            "font-size: var(--font-ui-small)",
            // on is a light selection fill (snaps), not a tab underline.
            active
              ? "background: var(--molbio-selected-bg); color: var(--text-normal)"
              : "background: transparent; color: var(--text-muted)",
          ].join("; "),
        );
      };
      applyVisualState();
      btn.addEventListener("click", () => {
        onToggle();
        applyVisualState();
        // Reuse the same rafDebounce pipeline as the search input so
        // multi-toggle in the same frame coalesces into one DOM rebuild.
        this.renderResultsDebounced();
      });
      return { btn, apply: applyVisualState };
    };

    const readPill = makePill(
      "Read",
      "Toggle read-only operations",
      () => this.filterRead,
      () => {
        this.filterRead = !this.filterRead;
      },
    );
    this.readPillEl = readPill.btn;
    this.readPillApply = readPill.apply;

    const writePill = makePill(
      "Write",
      "Toggle write operations",
      () => this.filterWrite,
      () => {
        this.filterWrite = !this.filterWrite;
      },
    );
    this.writePillEl = writePill.btn;
    this.writePillApply = writePill.apply;
  }

  /**
   * Used by the "Clear filters" CTA in the filtered
   * empty state. Resets the query input + both filter pills to their
   * default-on state, syncs DOM visuals, and re-renders.
   */
  private clearAllFilters(): void {
    this.query = "";
    if (this.searchEl) {
      this.searchEl.value = "";
    }
    this.filterRead = true;
    this.filterWrite = true;
    this.readPillApply?.();
    this.writePillApply?.();
    // Rows still exist in the DOM; just flip every
    // row back to visible via updateVisibility() rather than rebuilding with
    // renderResults.
    this.updateVisibility();
    // Restore focus to the search field so the user can immediately
    // type a wider query.
    this.searchEl?.focus();
  }

  /**
   * Collapsed "Add your own operation" footer that explains the
   * `registerOperation()` extension API. Subtle by design — sits at the
   * very bottom of the modal so it doesn't compete with the operations
   * list. The example snippet is the same string that the Copy button
   * writes to the clipboard, guaranteeing the visible block and the
   * copied text never drift.
   */
  private renderExtensionFooter(parent: HTMLElement): void {
    const details = parent.createEl("details", {
      cls: "molbio-operations-extension-footer",
    });
    // Inline-style the wrapper so the footer looks subtle without a CSS
    // change.
    details.setAttribute(
      "style",
      [
        "margin-top: 16px",
        "padding-top: 12px",
        "border-top: 1px solid var(--background-modifier-border)",
        "font-size: var(--font-ui-smaller)",
        "color: var(--text-muted)",
      ].join("; "),
    );

    details.createEl("summary", {
      cls: "molbio-operations-extension-summary",
      text: "Add your own operation",
    });

    const body = details.createDiv({
      cls: "molbio-operations-extension-body",
    });

    const para = body.createEl("p", { cls: "molbio-operations-extension-intro" });
    para.appendText("External plugins can register additional operations via the plugin's ");
    para.createEl("code", { text: "registerOperation()" });
    para.appendText(" API.");

    const pre = body.createEl("pre", {
      cls: "molbio-operations-extension-snippet",
      attr: { "aria-label": "registerOperation example snippet" },
    });
    pre.setAttribute(
      "style",
      [
        "background: var(--background-secondary)",
        "padding: 10px",
        "border-radius: 6px",
        "overflow-x: auto",
        "font-size: var(--font-ui-smaller)",
        "margin: 0 0 8px 0",
      ].join("; "),
    );
    pre.createEl("code", {
      text: REGISTER_OPERATION_EXAMPLE,
      attr: { class: "language-ts" },
    });

    const copyBtn = body.createEl("button", {
      cls: "molbio-operations-copy-btn",
      text: "Copy example",
      attr: {
        type: "button",
        "aria-label": "Copy example: Copy registerOperation example snippet to clipboard",
      },
    });
    copyBtn.addEventListener("click", () => {
      copyToClipboard(REGISTER_OPERATION_EXAMPLE, "registerOperation example");
      this.announce("Copied registerOperation example.");
    });

    // Point readers at the longer-form spec for third-party
    // plugin integration. The snippet alone covers the API surface but
    // not the security model, write-flag semantics, or example consumers.
    const docsLine = body.createEl("p", {
      cls: "molbio-operations-extension-docs",
    });
    docsLine.appendText("See ");
    docsLine.createEl("code", { text: "docs/non-claude-mcp-guide.md" });
    docsLine.appendText(" and README → ");
    docsLine.createEl("strong", { text: "Agent access" });
    docsLine.appendText(" for the full third-party plugin integration spec.");
  }

  /**
   * `renderResults` builds the ENTIRE
   * row set exactly once (every registered operation, every block header,
   * the table header, the empty-states scaffolding). On every subsequent
   * input/pill change, `updateVisibility()` walks the existing DOM and
   * toggles `style.display`. No DOM churn, no listener re-attach, no
   * filter-flash on keystroke.
   *
   * The only path that still rebuilds is the "registry was empty at open"
   * branch — that empty state is terminal (the registry doesn't mutate
   * while the modal is open) and produces no rows to toggle.
   */
  private renderResults(): void {
    const host = this.resultsEl;
    if (!host) return;
    host.empty();
    this.rowEntries = [];
    this.blockHeaderEntries = [];
    this.descEls = [];
    this.curlButtons = [];
    this.descObserver?.disconnect();
    this.descObserver = null;
    this.tableEl = null;
    this.emptyFilteredEl = null;
    this.emptyFilteredCopyEl = null;

    if (this.operations.length === 0) {
      this.updateCount(0, 0);
      // Actionable copy + Open Index Health CTA.
      // Zero registered operations is unexpected (the registry seeds
      // ~80 ops on module load), so this state most likely means a
      // plugin load error. Point the user at Index Health for triage.
      const wrap = host.createDiv({
        cls: "molbio-modal-empty-state molbio-operations-empty-zero",
        attr: { role: "status" },
      });
      wrap.createEl("p", {
        text: "No operations registered. This is unexpected — try reloading Obsidian. If the issue persists, check Help → Index health.",
      });
      const btn = wrap.createEl("button", {
        cls: "mod-cta",
        text: "Open index health",
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        if (commands?.executeCommandById?.("molbio:open-index-health")) return;
        if (commands?.executeCommandById?.("open-index-health")) return;
        notify.openFailed("Index health");
      });
      return;
    }

    // ── Table header ───────────────────────────────────────────────────────
    const table = host.createDiv({
      cls: "molbio-operations-table",
      attr: { role: "table", "aria-label": "Registered operations" },
    });
    this.tableEl = table;
    // The cut descriptions are measured once the table has a width, and again when it changes.
    if (typeof ResizeObserver !== "undefined") {
      this.descObserver = new ResizeObserver(() => this.markCutDescriptions());
      this.descObserver.observe(table);
    }
    const headerRow = table.createDiv({
      cls: "molbio-operations-row molbio-operations-row--header",
      attr: { role: "row" },
    });
    headerRow.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--id",
      text: "ID",
      attr: { role: "columnheader" },
    });
    headerRow.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--desc",
      text: "Description",
      attr: { role: "columnheader" },
    });
    headerRow.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--kind",
      text: "Kind",
      attr: { role: "columnheader" },
    });
    headerRow.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--actions",
      text: "Copy",
      attr: { role: "columnheader", "aria-label": "Copy as" },
    });

    // ── Data rows — one group. Every registered operation is a POST (reads
    // included: the Kind column says read or write), so a GET/POST split
    // would file read-only rows under "actions".
    // Build with ALL ops. Visibility is driven by
    // `updateVisibility()` from the cached haystack + filter pill state, NOT
    // from a per-keystroke `filtered` array.
    // with one group this row only repeated the count beside the filter; it stays for screen readers.
    const blockHeader = table.createDiv({
      cls: "molbio-operations-block-header molbio-sr-only",
      attr: { role: "rowgroup", "aria-label": "All operations" },
    });
    const blockTitle = blockHeader.createEl("h4", {
      cls: "molbio-operations-block-title",
    });
    blockTitle.createSpan({ cls: "molbio-operations-block-title-text", text: "All operations" });
    const countEl = blockTitle.createSpan({
      cls: "molbio-operations-block-count",
      text: `${this.operations.length}`,
    });
    blockHeader.createEl("p", {
      cls: "molbio-operations-block-sublabel",
      text: "Rows marked write can change your notes. Rows marked read look things up or work something out without changing your notes.",
    });
    // Track this block header so updateVisibility() can re-text the count.
    this.blockHeaderEntries.push({ el: blockHeader, countEl });
    for (const op of this.operations) {
      this.renderOperationRow(table, op);
    }

    // ── Empty-filtered state (hidden until updateVisibility flips it on) ──
    // Pre-build the "no matches" empty state so updateVisibility() can
    // toggle visibility instead of mounting + unmounting it on each
    // keystroke. The copy is rewritten in-place via emptyFilteredCopyEl.
    const emptyWrap = host.createDiv({
      cls: "molbio-modal-empty-state molbio-operations-empty-filtered",
      attr: { role: "status" },
    });
    emptyWrap.hide();
    this.emptyFilteredEl = emptyWrap;
    this.emptyFilteredCopyEl = emptyWrap.createEl("p", { text: "" });
    const clearBtn = emptyWrap.createEl("button", {
      cls: "mod-cta",
      text: "Reset filters",
      attr: { type: "button" },
    });
    clearBtn.addEventListener("click", () => {
      this.clearAllFilters();
    });

    // First-pass visibility + count sync.
    this.updateVisibility();
  }

  /**
   * Incremental show/hide for the operations table.
   *
   * Walks each tracked row entry, decides display via:
   *   (a) text-query match against the pre-lowercased haystack, AND
   *   (b) the read/write filter pill state.
   *
   * Then walks each block header and toggles its visibility based on
   * whether any of its rows are visible. Finally updates the search
   * counter and the empty-filtered state copy.
   *
   * No DOM allocation, no listener churn — just `style.display` writes.
   * Preserves focus because nothing is re-mounted; the search field
   * keeps caret + selection across the call.
   */
  private updateVisibility(): void {
    if (!this.tableEl || this.rowEntries.length === 0) {
      // No rows to toggle (registry was empty at open).
      this.updateCount(0, 0);
      return;
    }

    const q = this.query.trim().toLowerCase();
    let visibleCount = 0;
    for (const entry of this.rowEntries) {
      const kindOk = entry.isWrite ? this.filterWrite : this.filterRead;
      const textOk = q ? entry.haystack.includes(q) : true;
      const show = kindOk && textOk;
      entry.el.style.display = show ? "" : "none";
      if (show) visibleCount++;
    }

    // Block headers: hide when every row in the block is hidden, and
    // re-text the count to match the visible-in-block tally.
    for (const block of this.blockHeaderEntries) {
      // Walk forward from this block header until the next block header
      // or end of table, counting visible rows. Rows are inserted in
      // document order immediately after their block header.
      let perBlockVisible = 0;
      let sib = block.el.nextElementSibling;
      while (sib && !sib.classList.contains("molbio-operations-block-header")) {
        if (
          sib.classList.contains("molbio-operations-row") &&
          (sib as HTMLElement).style.display !== "none"
        ) {
          perBlockVisible++;
        }
        sib = sib.nextElementSibling;
      }
      block.el.style.display = perBlockVisible === 0 ? "none" : "";
      block.countEl.setText(`${perBlockVisible}`);
    }

    this.updateCount(visibleCount, this.operations.length);

    // Empty-filtered state — show when no rows match, otherwise hide.
    if (this.emptyFilteredEl && this.emptyFilteredCopyEl) {
      if (visibleCount === 0) {
        const trimmed = this.query.trim();
        // Acknowledge the active filter pills
        // and call out the "both pills off" case explicitly.
        const pillsActive = !(this.filterRead && this.filterWrite);
        const bothPillsOff = !this.filterRead && !this.filterWrite;
        let copy: string;
        if (bothPillsOff) {
          copy =
            "Both filters are off. Turn on Read or Write to see operations.";
        } else if (trimmed && pillsActive) {
          copy = `No operations match "${trimmed}" with the current filters. Try clearing filters or widening your search.`;
        } else if (trimmed) {
          copy = `No operations match "${trimmed}". Try clearing filters or widening your search.`;
        } else if (pillsActive) {
          copy = "No operations match the current filters. Try clearing filters or widening your search.";
        } else {
          copy = "No operations match. Try widening your search.";
        }
        this.emptyFilteredCopyEl.setText(copy);
        this.emptyFilteredEl.style.removeProperty("display");
      } else {
        this.emptyFilteredEl.hide();
      }
    }
    // Rows that were hidden are measured now they show.
    this.markCutDescriptions();
  }

  private renderOperationRow(table: HTMLElement, op: BioOperation): void {
    const row = table.createDiv({
      cls: "molbio-operations-row",
      attr: { role: "row" },
    });
    // Track the row + its precomputed
    // haystack + write-flag so `updateVisibility()` can toggle display
    // without rebuilding the DOM tree. The haystack composition matches
    // the `filterOperations` helper exactly (`name + ' ' + desc`,
    // lowercased) so filter behaviour is identical.
    const haystackLower = `${op.name} ${op.description}`.toLowerCase();
    this.rowEntries.push({
      el: row,
      haystack: haystackLower,
      isWrite: op.requiresWrites,
    });

    // ── ID cell (mono, click-to-copy) ──────────────────────────────────────
    const idCell = row.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--id",
      attr: { role: "cell" },
    });
    const idBtn = idCell.createEl("button", {
      cls: "molbio-operations-id-btn",
      text: op.name,
      attr: {
        type: "button",
        // Standardized "Copy <thing>" phrasing across the three
        // copy affordances in this row.
        title: `Copy operation id (${op.name})`,
        "aria-label": `Copy operation id ${op.name}`,
        "data-op-id": op.name,
        // Inline mono font fallback in case styles.css does not yet have a
        // class — Obsidian provides --font-monospace globally.
        style: "font-family: var(--font-monospace);",
      },
    });
    idBtn.addEventListener("click", () => {
      copyToClipboard(op.name, `id ${op.name}`);
      this.announce(`Copied id ${op.name}.`);
    });

    // ── Description cell (description carries the human-readable name) ────
    const descCell = row.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--desc",
      attr: { role: "cell" },
    });
    const descEl = descCell.createEl("div", {
      cls: "molbio-operations-desc",
      text: op.description || "(no description)",
    });
    this.descEls.push(descEl);
    this.bindRowHelp(descEl);

    // ── Kind badge ─────────────────────────────────────────────────────────
    const kindCell = row.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--kind",
      attr: { role: "cell" },
    });
    const isWrite = op.requiresWrites;
    const badge = kindCell.createEl("span", {
      cls: `molbio-operations-badge${isWrite ? " is-write" : " is-read"}`,
      text: isWrite ? "write" : "read",
    });
    badge.setAttribute(
      "aria-label",
      isWrite
        ? "Write operation — may modify vault data"
        : "Read-only operation",
    );

    // ── Per-row "Copy ID" action: copies the `molbio:<id>` qualified form
    //    that agent prompts / MCP tool prefixes typically use. The ID cell
    //    above copies the bare id for raw API calls.
    const actionsCell = row.createDiv({
      cls: "molbio-operations-cell molbio-operations-cell--actions",
      attr: { role: "cell" },
    });
    // Flex-wrap so the two copy buttons stack onto a
    // second row inside this cell if the modal width forces it, rather
    // than overflowing the row or squeezing the description further.
    actionsCell.setAttribute("style", ACTIONS_CELL_STYLE);
    const copyMcpBtn = actionsCell.createEl("button", {
      cls: "molbio-operations-copy-btn",
      // Standardized "Copy <thing>" phrasing.
      text: "MCP",
      attr: {
        type: "button",
        title: `Copy molbio: command (molbio:${op.name})`,
        "aria-label": `Copy molbio:${op.name} command`,
      },
    });
    copyMcpBtn.addEventListener("click", () => {
      const qualified = `molbio:${op.name}`;
      copyToClipboard(qualified, qualified);
      this.announce(`Copied ${qualified}.`);
    });

    // Resolve the authentication path when copied, including after an in-place bridge start.
    const copyCurlBtn = actionsCell.createEl("button", {
      cls: "molbio-operations-copy-btn",
      text: "curl",
      attr: { type: "button" },
    });
    this.curlButtons.push({ button: copyCurlBtn, name: op.name });
    this.setCurlBridgeState(copyCurlBtn, op.name, this.contentEl.classList.contains("is-bridge-off"));
    this.bindRowHelp(copyCurlBtn);
    copyCurlBtn.addEventListener("click", () => {
      if (copyCurlBtn.getAttribute("aria-disabled") === "true") return;
      const curlBody = buildAuthenticatedOperationCurl(
        this.plugin?.settings?.httpBridgePort ?? 7474,
        op.name,
        this.plugin?.httpBridge?.getAuthTokenFilePath?.() ?? null,
        bridgeVaultId(this.app),
      );
      copyToClipboard(curlBody, `curl for ${op.name}`);
      this.announce(`Copied curl for ${op.name}.`);
    });
  }

  private setCurlBridgeState(button: HTMLButtonElement, name: string, bridgeOff: boolean): void {
    button.classList.toggle("is-bridge-disabled", bridgeOff);
    // Keep the unavailable button focusable so keyboard users can read its help.
    if (bridgeOff) {
      button.setAttribute("aria-disabled", "true");
      button.setAttribute("aria-label", `The bridge is off. Turn it on in the banner above to copy curl for ${name}.`);
    } else {
      button.removeAttribute("aria-disabled");
      button.setAttribute("aria-label", `Copy curl example for ${name}`);
    }
  }

  private bindRowHelp(anchor: HTMLElement): void {
    const show = () => {
      if (!anchor.hasAttribute("aria-label")) return;
      this.rowHelpAnchor = anchor;
      this.positionRowHelp();
    };
    const hide = () => {
      if (this.rowHelpAnchor !== anchor) return;
      this.rowHelpAnchor = null;
      this.positionRowHelp();
    };
    anchor.addEventListener("focus", show);
    anchor.addEventListener("blur", () => { if (!anchor.matches(":hover")) hide(); });
    anchor.addEventListener("pointerenter", show);
    anchor.addEventListener("pointerleave", () => { if (!anchor.matches(":focus-visible")) hide(); });
    anchor.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.rowHelpAnchor === anchor) {
        hide();
        event.stopPropagation();
      }
    });
  }

  private positionRowHelp = (): void => {
    const anchor = this.rowHelpAnchor;
    const label = anchor?.getAttribute("aria-label");
    const view = anchor?.ownerDocument.defaultView;
    if (!anchor?.isConnected || !label || !view || anchor.closest<HTMLElement>(".molbio-operations-row")?.style.display === "none") {
      if (this.rowHelp) this.rowHelp.hidden = true;
      return;
    }
    const help = this.rowHelp ??= anchor.ownerDocument.body.createDiv({
      cls: "molbio-operations-row-help",
      attr: { "aria-hidden": "true" },
    });
    if (help.textContent !== label) help.textContent = label;
    help.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const { offsetWidth, offsetHeight } = help;
    const left = Math.max(8, Math.min(rect.left, view.innerWidth - offsetWidth - 8));
    const top = rect.top >= offsetHeight + 16 ? rect.top - offsetHeight - 8 : rect.bottom + 8;
    help.style.left = `${left}px`;
    help.style.top = `${Math.max(8, Math.min(top, view.innerHeight - offsetHeight - 8))}px`;
  };

  /**
   * The grid shows two lines of a description. A description it cuts (measured, so the
   * narrow grid is covered as well as the wide one) gets its whole sentence on hover
   * and focus, and an accessible name. A description that fits gets no extra tab stop.
   */
  private markCutDescriptions(): void {
    for (const el of this.descEls ?? []) {
      if (!el.isConnected || el.offsetParent === null) continue;
      const cut = el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1;
      if (cut === (el.dataset.cut === "1")) continue;
      if (cut) {
        el.dataset.cut = "1";
        el.setAttribute("tabindex", "0");
        el.setAttribute("role", "note");
        el.setAttribute("aria-label", el.textContent ?? "");
      } else {
        delete el.dataset.cut;
        el.removeAttribute("tabindex");
        el.removeAttribute("role");
        el.removeAttribute("aria-label");
      }
    }
    this.positionRowHelp();
  }

  private updateCount(shown: number, total: number): void {
    if (!this.countEl) return;
    if (shown === total) {
      this.countEl.setText(
        `${total} operation${total === 1 ? "" : "s"}`,
      );
    } else {
      this.countEl.setText(`${shown} of ${total} operations`);
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Public opener — mirrors the convention used by other modal files
// ────────────────────────────────────────────────────────────────────────────

export function openOperationsListModal(
  app: App,
  plugin?: OperationsListModalPlugin,
): void {
  new OperationsListModal(app, plugin).open();
}
