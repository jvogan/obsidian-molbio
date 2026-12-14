import { homedir } from "os";
import { existsSync } from "fs";
import { basename } from "path";
import type { LocalModuleConfig } from "./local-modules";
import type { ModuleInstallCommand } from "./module-recipes";

export type ModuleAgentPromptRecipe = Pick<LocalModuleConfig,
  "id" | "label" | "description" | "kind" | "toolClass" | "commandPath" | "args"
  | "inputFormat" | "outputFormat" | "inputBinding" | "outputBinding"
  | "requiredOutputHeaders" | "acceptedArtifactTypes" | "outputArtifactTypes"
  | "permissions" | "environmentAllowlist" | "probeArgs" | "capabilities"
  | "reportKind" | "timeoutMs" | "enabled" | "agentEnabled">;

/** Shared handoff for curated recipes and the user's own CLI/tool request. */
export function buildCliModuleAgentPrompt(recipe: ModuleAgentPromptRecipe, installCommands: readonly ModuleInstallCommand[] = []): string {
  const draft = {
    schemaVersion: 2,
    id: recipe.id,
    label: recipe.label,
    description: recipe.description,
    kind: recipe.kind,
    toolClass: recipe.toolClass ?? "generic",
    enabled: false,
    commandPath: existsSync(recipe.commandPath) ? recipe.commandPath : `<absolute path to ${basename(recipe.commandPath) || recipe.id}>`,
    args: recipe.args,
    inputFormat: recipe.inputFormat,
    outputFormat: recipe.outputFormat,
    requiredOutputHeaders: recipe.requiredOutputHeaders ?? [],
    inputBinding: recipe.inputBinding ?? { mode: "file", filename: "input.fasta" },
    outputBinding: recipe.outputBinding ?? { mode: "stdout" },
    acceptedArtifactTypes: recipe.acceptedArtifactTypes ?? [],
    outputArtifactTypes: recipe.outputArtifactTypes ?? [],
    permissions: recipe.permissions ?? [],
    environmentAllowlist: recipe.environmentAllowlist ?? [],
    probeArgs: recipe.probeArgs ?? ["--version"],
    capabilities: recipe.capabilities ?? [],
    reportKind: recipe.reportKind ?? recipe.toolClass ?? recipe.kind,
    timeoutMs: recipe.timeoutMs,
    agentEnabled: false,
  };
  return [
    "~ is the person's home folder.",
    `Create an Obsidian MolBio local adapter for ${recipe.label}.`,
    `User intent: ${recipe.description.replace(/\.$/, "")}.`,
    ...(recipe.id === "aries-protein" ? [`MolBio writes its bundled ARIES wrapper to ${recipe.args[0]} when you choose the preset.`] : []),
    `Recipe id: ${recipe.id}; kind: ${recipe.kind}; tool class: ${recipe.toolClass ?? "generic"}.`,
    "Read docs/custom-modules.md in the MolBio repository when available. The curated catalog is not a tool allowlist: another CLI can use the same contracts.",
    "Preparation:",
    "- Verify the tool's official CLI, license (including models/components), installed version, platform, runtime dependencies and data/model downloads. Do not invent flags, paths, scores or successful installation.",
    "- Use an existing machine-local executable or prepare a small wrapper outside every vault. Explain missing dependencies and installation steps; do not install packages, download models, probe or run the proposed tool as part of draft submission.",
    "- MolBio does not install tools; the person installs them outside Obsidian. A recipe or successful package install does not prove the adapter works.",
    ...(installCommands.length ? [
      "- If the tool is missing, these commands install it on this computer. Run one only if the person asks you to. Module Manager's Find then looks in the usual install folders and in named conda environments:",
      ...installCommands.map((entry) => `  - ${entry.manager}: ${entry.command}${entry.note ? ` (${entry.note})` : ""}`),
    ] : []),
    "Execution contract:",
    "- Find an absolute commandPath on this computer and use an argument array; MolBio uses direct spawn with shell:false. Never supply a shell command string or mutate vault notes directly.",
    "- Keep enabled false and agentEnabled false. Declare only required environment variable names; never put credentials or secret values in JSON, scripts, notes or prompts.",
    "- Input binding is file, stdin or argument; output is stdout or file. Use {{input}} for file/argument input and {{output}} for file output. Keep diagnostics on stderr and only the declared result on stdout.",
    "- Supported formats: fasta, aligned-fasta, clustal, stockholm, json, tsv, csv, text. Include requiredOutputHeaders for known TSV/CSV columns. Keep requested artifacts and permissions limited to the intended output.",
    "- macOS denies child-process creation, Linux requires working unprivileged namespaces, and Windows cannot expose modules to agents. Do not bypass containment for wrappers needing helper processes.",
    "- The runner supplies a fixed PATH and temporary HOME. Explicitly account for runtime libraries and persistent model/cache paths; do not depend on an interactive shell or silently download models on a run. Declared files remain subject to the execution manifest; imported packages rely on the reviewed host installation.",
    "Biological output contracts:",
    "- MSA: kind/toolClass msa; FASTA input; preferably aligned-fasta output. Preserve unique record identifiers, every input record and each ungapped sequence; all output rows must have equal length. Declare DNA/RNA/protein support honestly and refuse unsupported alphabet, size or missing output. Do not silently truncate, translate or drop records.",
    "- CRISPR guide tables: analysis with TSV output. Name each input sequence and guide; include spacer, strand, start, end and PAM/PFS when applicable. Coordinates must be 1-based inclusive on the original input sequence, including minus-strand results; describe spacer orientation, PAM coordinates and cut-site convention explicitly. Never present offset or reverse-complement coordinates as source coordinates.",
    "- CRISPR scores must identify nuclease, method, package/model version, score direction and reference/source. Preserve the source sequence identity/revision through MolBio's report flow. On-target activity is not genome-wide off-target specificity: a genome search requires a named reference assembly/index and its version. Leave unavailable scores absent, never fabricate them or label local scanning as a genome-wide search.",
    "- Supply a small real biological fixture with source accession and expected semantic checks; a --version probe alone is insufficient. Validate record preservation, coordinates, finite scores and required output columns as appropriate.",
    "Submission steps:",
    "1. Build the complete schemaVersion 2 config below with real local paths, enabled:false and agentEnabled:false. Do not call shell tools to execute the proposed command.",
    "2. Call molbio_submit_module_draft({config: <complete config>}); read draftId and validation state. Check molbio_get_module_draft({draftId}) for review status.",
    "3. Tell the user to click Review in the MolBio notice. Only the user approves the exact machine-local config in Module Manager; approval runs the normal contained probe and fixture checks. Stop and wait for that review.",
    "4. After the user confirms approval, call molbio_list_modules to verify exposure, then probe or run only the approved module. A changed command, helper or execution config needs fresh review.",
    "If MCP is unavailable, return the full disabled JSON for import in Module Manager and the same review instructions; do not claim that you submitted it.",
    "Start from this draft JSON and adjust the contract and paths for the requested tool:",
    JSON.stringify(draft, null, 2),
  ].join("\n").split(homedir()).join("~");
}
