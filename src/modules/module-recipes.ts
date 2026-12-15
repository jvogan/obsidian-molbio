import { buildCliModuleAgentPrompt } from "./module-agent-prompt";
import type { LocalModuleConfig, LocalModuleFormat, LocalModuleKind, LocalModuleToolClass } from "./local-modules";
import { defaultModuleHelperRoot, moduleHelperPath, type ModuleHelperId } from "./module-helpers";
import { modulePresetHelperPath } from "./module-preset-helpers";
import { homedir } from "os";
import { join } from "path";

const HOMEBREW_PREFIX = process.platform === "darwin" && process.arch === "arm64"
  ? "/opt/homebrew"
  : "/usr/local";
const REVIEWED_PYTHON3_PATH = process.platform === "darwin"
  ? `${HOMEBREW_PREFIX}/bin/python3`
  : "/usr/bin/python3";
const REVIEWED_RSCRIPT_PATH = process.platform === "darwin"
  ? `${HOMEBREW_PREFIX}/bin/Rscript`
  : "/usr/bin/Rscript";
const EVO2_ADAPTER_PATH = "/usr/local/lib/obsidian-molbio/evo2-nim-adapter.py";
const CARBON_ADAPTER_PATH = "/usr/local/lib/obsidian-molbio/carbon-openai-adapter.py";
const ESM_ADAPTER_PATH = "/usr/local/lib/obsidian-molbio/esm-biohub-adapter.py";
const CARBON_ADAPTER_ENVIRONMENT = [
  "MOLBIO_CARBON_OPENAI_API_KEY", "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN",
  "MOLBIO_CARBON_OPENAI_BASE_URL", "CARBON_OPENAI_BASE_URL",
];
const ESM_ADAPTER_ENVIRONMENT = [
  "MOLBIO_BIOHUB_API_KEY", "BIOHUB_API_KEY", "ESM_API_KEY", "FORGE_API_TOKEN",
  "MOLBIO_BIOHUB_BASE_URL",
];

export type ModuleSetupCapability = "alignment" | "crispr" | "literature" | "report" | "sharing" | "search";
export type ModuleSetupPlatform = "darwin" | "linux" | "win32";

/** A package-manager command the person runs in a terminal, outside Obsidian. */
export interface ModuleInstallCommand {
  manager: "Homebrew" | "conda" | "apt";
  command: string;
  /** Which releases carry a version MolBio can run, when that differs. */
  note?: string;
}

/**
 * Guided-setup facts for one recipe: how to find the tool on a scientist's
 * computer, what to install when it is missing, which real fixture proves it
 * works, and which MolBio workflow uses it afterwards.
 */
export interface ModuleRecipeSetup {
  capability: ModuleSetupCapability;
  /** The name a scientist recognizes, e.g. "Clustal Omega" or "DOI lookup". */
  toolName: string;
  /** The program to find on disk when it differs from toolName, e.g. "curl". */
  programName?: string;
  /** Executable names searched for in common install folders. */
  executableNames: string[];
  /** Fixed system paths tried before the search folders (curl, awk). */
  knownPaths?: string[];
  /** Bundled helper this recipe runs; installed by guided setup. */
  helperId?: ModuleHelperId;
  /** Bundled adapter for a separately installed Python or R environment. */
  presetHelperId?: "aries-protein" | "crisprscore-crisprater";
  /** What to install when the tool is missing, per platform, where no command applies. */
  installHint: Partial<Record<ModuleSetupPlatform, string>>;
  /** Commands that install the tool outside Obsidian, per platform. */
  installCommands?: Partial<Record<ModuleSetupPlatform, ModuleInstallCommand[]>>;
  /** Why the tool cannot run under MolBio's process containment on a platform. */
  unsupported?: Partial<Record<ModuleSetupPlatform, string>>;
  /** Names the real fixture: the Test button reads "Test with <fixtureLabel>". */
  fixtureLabel: string;
  workflow: "msa" | "doi-lookup" | "run-on-plasmid" | "crispr-genome";
}

export interface ModuleRecipe {
  id: string;
  label: string;
  description: string;
  kind: LocalModuleKind;
  config: LocalModuleConfig;
  agentPrompt: string;
  setup?: ModuleRecipeSetup;
  /** Upstream source and license; dependency/model terms still apply. */
  source?: { url: string; license: string; notes?: string };
}

export interface ModuleRecipeCatalogOptions {
  /** Folder that holds installed MolBio helpers (default: per-user folder). */
  helperRoot?: string;
}

/** Replaced in recipe args with the installed helper's absolute path. */
const HELPER_PATH_TOKEN = "{{molbio-helper}}";
const CRISPRDESIGN_ADAPTER = "/usr/local/lib/obsidian-molbio/crisprdesign-adapter.R";
const CRISPRDESIGN_HEADERS = [
  "id", "sequence_name", "strand", "start", "end", "spacer", "protospacer",
  "pam_or_pfs", "pam_site", "cut_site", "percent_gc", "polyT",
];

interface ModuleRecipeDefinition {
  id: string;
  label: string;
  description: string;
  kind: LocalModuleKind;
  toolClass: LocalModuleToolClass;
  commandPath: string;
  args: string[];
  inputFormat: LocalModuleFormat;
  outputFormat: LocalModuleFormat;
  inputMode?: "file" | "stdin" | "argument";
  outputMode?: "stdout" | "file";
  acceptedArtifactTypes?: string[];
  outputArtifactTypes?: string[];
  permissions?: string[];
  environmentAllowlist?: string[];
  capabilities?: string[];
  reportKind?: string;
  timeoutMs: number;
  probeArgs?: string[];
  setup?: ModuleRecipeSetup;
  requiredOutputHeaders?: string[];
  source?: ModuleRecipe["source"];
}

const brewInstall = (formula: string): ModuleInstallCommand => ({ manager: "Homebrew", command: `brew install ${formula}` });
// A named environment keeps the tool apart from other software; Find looks in every named environment.
// The molbio- prefix keeps the name clear of environments a person already has.
// Channels and strict priority follow bioconda's command-line form, so no conda configuration is needed.
const condaInstall = (tool: string, pkg: string, note?: string): ModuleInstallCommand => ({
  manager: "conda",
  command: `conda create -n molbio-${tool} -c conda-forge -c bioconda --strict-channel-priority ${pkg}`,
  ...(note ? { note } : {}),
});
const aptInstall = (pkg: string, note?: string): ModuleInstallCommand => ({
  manager: "apt",
  command: `sudo apt install ${pkg}`,
  ...(note ? { note } : {}),
});
const ALIGNER_ON_WINDOWS = "MolBio runs this aligner on macOS or Linux. On Windows, use the built-in aligner.";

const BUILTIN_MODULE_RECIPE_DEFINITIONS: readonly ModuleRecipeDefinition[] = [
  {
    id: "kalign",
    label: "Kalign",
    description: "Run the Kalign aligner locally for DNA, RNA or protein sequences.",
    kind: "msa",
    toolClass: "msa",
    commandPath: "/usr/local/bin/kalign",
    args: ["-i", "{{input}}", "-o", "{{output}}", "--format", "fasta", "--type", "{{msaType}}"],
    inputFormat: "fasta",
    outputFormat: "aligned-fasta",
    outputMode: "file",
    capabilities: ["msa", "dna", "rna", "protein", "kalign"],
    reportKind: "msa",
    timeoutMs: 60_000,
    source: {
      url: "https://github.com/TimoLassmann/kalign",
      license: "Apache-2.0 from version 3.5; GPL-3.0 up to 3.4",
      notes: "Kalign 3.4 and earlier ship a GPL-3.0 COPYING file: https://github.com/TimoLassmann/kalign/blob/v3.4.0/COPYING. Check the license of the version you install.",
    },
    setup: {
      capability: "alignment",
      toolName: "Kalign",
      executableNames: ["kalign"],
      installHint: { win32: ALIGNER_ON_WINDOWS },
      installCommands: {
        darwin: [brewInstall("kalign"), condaInstall("kalign", "kalign3")],
        linux: [aptInstall("kalign"), condaInstall("kalign", "kalign3")],
      },
      unsupported: { win32: "MolBio runs Kalign on macOS or Linux. On Windows, use the built-in aligner." },
      fixtureLabel: "EF442785.1 aph alignment",
      workflow: "msa",
    },
  },
  {
    id: "aries-protein",
    label: "ARIES protein alignment",
    description: "Align proteins with stock ARIES, ESM2-650M embeddings and a Clustal Omega guide tree; requires a prepared Linux environment and cached weights.",
    kind: "msa",
    toolClass: "msa",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [HELPER_PATH_TOKEN, "--cache-dir", join(homedir(), ".cache", "huggingface"), "--input", "{{input}}", "--output", "{{output}}"],
    probeArgs: [HELPER_PATH_TOKEN, "--version"],
    inputFormat: "fasta",
    outputFormat: "aligned-fasta",
    outputMode: "file",
    acceptedArtifactTypes: ["fasta", "protein-sequence", "cds-translation"],
    outputArtifactTypes: ["aligned-fasta", "protein-alignment"],
    permissions: ["model-weights", "sequence-data"],
    capabilities: ["msa", "protein", "aries", "esm2-650m"],
    reportKind: "msa",
    timeoutMs: 300_000,
    source: {
      url: "https://github.com/Singh-Lab/ARIES", // terminology-allow: upstream repository URL
      license: "MIT",
      notes: "ESM2-650M model is MIT; Clustal Omega is GPL-2.0. Install dependencies and cache weights separately. Runs offline; --device auto follows upstream device selection; default maximum 1022 residues per protein.",
    },
    setup: {
      capability: "alignment",
      toolName: "ARIES protein alignment",
      programName: "ARIES Python environment",
      executableNames: ["python3"],
      presetHelperId: "aries-protein",
      installHint: {
        linux: "Prepare Python 3.10+ with the upstream ARIES package, Clustal Omega and cached facebook/esm2_t33_650M_UR50D weights. Set --cache-dir to the existing Hugging Face cache. Choose the python3 of the conda environment where ARIES is installed. A venv's python3 does not work.",
        darwin: "Stock ARIES starts Clustal Omega, which MolBio's macOS process sandbox blocks. Use Kalign, MUSCLE or Clustal Omega.",
        win32: "MolBio's ARIES preset requires Linux.",
      },
      unsupported: {
        darwin: "Stock ARIES starts Clustal Omega, which MolBio's macOS process sandbox blocks. Use Kalign, MUSCLE or Clustal Omega.",
        win32: "MolBio's ARIES preset requires Linux.",
      },
      fixtureLabel: "EF442785.1 lacI protein excerpts",
      workflow: "msa",
    },
  },
  {
    id: "crisprscore-crisprater",
    label: "crisprScore CRISPRater",
    description: "Find SpCas9 NGG guides on both strands of linear or circular DNA and report CRISPRater on-target scores from crisprScore; no genome specificity is inferred.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_RSCRIPT_PATH,
    args: ["--vanilla", HELPER_PATH_TOKEN, "--method", "crisprater", "--fasta-topology", "--input", "{{input}}", "--output", "{{output}}"],
    probeArgs: ["--vanilla", HELPER_PATH_TOKEN, "--version"],
    inputFormat: "fasta",
    outputFormat: "tsv",
    outputMode: "file",
    requiredOutputHeaders: ["sequence_name", "strand", "start", "end", "spacer", "pam", "topology", "score", "method", "nuclease", "package_version"],
    acceptedArtifactTypes: ["fasta", "sequence", "plasmid-sequence"],
    outputArtifactTypes: ["crispr-score-table", "guide-design-tsv"],
    capabilities: ["crispr", "crisprscore", "crisprater", "cas9", "spcas9", "on-target-score", "guide-design"],
    reportKind: "crispr-on-target-scores",
    timeoutMs: 600_000,
    source: {
      url: "https://github.com/crisprVerse/crisprScore",
      license: "MIT",
      notes: "Uses only the pure-R CRISPRater method (20nt protospacers). Other crisprScore methods have separate context, dependency and component-license requirements. The wrapper reads explicitly declared input topology and treats unmarked FASTA records as linear.",
    },
    setup: {
      capability: "crispr",
      toolName: "crisprScore CRISPRater",
      programName: "R environment with crisprScore",
      executableNames: ["Rscript"],
      presetHelperId: "crisprscore-crisprater",
      installHint: {
        darwin: "R startup starts helper processes, which MolBio's macOS process sandbox blocks. Use the built-in CRISPRater scorer: choose it under Ranking in Find CRISPR guides.",
        linux: "Install R and the Bioconductor crisprScore package in a dedicated environment, then choose that environment's Rscript.",
        win32: "MolBio's local crisprScore preset requires Linux.",
      },
      installCommands: {
        linux: [condaInstall("crisprscore", "bioconductor-crisprscore", "Then choose the Rscript in the molbio-crisprscore environment.")],
      },
      unsupported: {
        darwin: "R startup starts helper processes, which MolBio's macOS process sandbox blocks. Use the built-in CRISPRater scorer: choose it under Ranking in Find CRISPR guides.",
        win32: "MolBio's local crisprScore preset requires Linux.",
      },
      fixtureLabel: "EF442785.1 aph region",
      workflow: "run-on-plasmid",
    },
  },
  {
    id: "mafft",
    label: "MAFFT",
    description: "Run MAFFT for high-quality local multiple sequence alignment.",
    kind: "msa",
    toolClass: "msa",
    commandPath: "/usr/local/bin/mafft",
    args: ["--quiet", "--auto", "{{input}}"],
    inputFormat: "fasta",
    outputFormat: "aligned-fasta",
    capabilities: ["msa", "dna", "protein"],
    reportKind: "msa",
    timeoutMs: 60_000,
    setup: {
      capability: "alignment",
      toolName: "MAFFT",
      executableNames: ["mafft"],
      installHint: { win32: ALIGNER_ON_WINDOWS },
      installCommands: { linux: [aptInstall("mafft"), condaInstall("mafft", "mafft")] },
      unsupported: {
        darwin: "MAFFT starts helper programs, which MolBio's safety sandbox blocks on macOS. Choose Kalign, Clustal Omega or MUSCLE instead.",
        win32: "MolBio runs MAFFT on Linux. On Windows, use the built-in aligner.",
      },
      fixtureLabel: "EF442785.1 aph alignment",
      workflow: "msa",
    },
  },
  {
    id: "muscle",
    label: "MUSCLE",
    description: "Run MUSCLE locally for DNA or protein multiple sequence alignment.",
    kind: "msa",
    toolClass: "msa",
    commandPath: "/usr/local/bin/muscle",
    // MUSCLE 5 cannot reopen /dev/stdout when stdout is a pipe ("Cannot
    // create /dev/stdout"), so it writes the alignment to MolBio's run file.
    args: ["-align", "{{input}}", "-output", "{{output}}"],
    inputFormat: "fasta",
    outputFormat: "aligned-fasta",
    outputMode: "file",
    capabilities: ["msa", "dna", "protein"],
    reportKind: "msa",
    timeoutMs: 60_000,
    setup: {
      capability: "alignment",
      toolName: "MUSCLE",
      executableNames: ["muscle", "muscle5"],
      installHint: { win32: ALIGNER_ON_WINDOWS },
      installCommands: {
        darwin: [condaInstall("muscle", "muscle")],
        linux: [
          aptInstall("muscle", "Debian 12, Ubuntu 24.04 or later. Earlier releases carry MUSCLE 3, which MolBio does not run."),
          condaInstall("muscle", "muscle"),
        ],
      },
      unsupported: { win32: "MolBio runs MUSCLE on macOS or Linux. On Windows, use the built-in aligner." },
      fixtureLabel: "EF442785.1 aph alignment",
      workflow: "msa",
    },
  },
  {
    id: "clustal-omega",
    label: "Clustal Omega",
    description: "Run Clustal Omega locally and parse Clustal alignment output.",
    kind: "msa",
    toolClass: "msa",
    commandPath: "/usr/local/bin/clustalo",
    args: ["-i", "{{input}}", "--outfmt=clu"],
    inputFormat: "fasta",
    outputFormat: "clustal",
    capabilities: ["msa", "dna", "protein", "clustal"],
    reportKind: "msa",
    timeoutMs: 60_000,
    setup: {
      capability: "alignment",
      toolName: "Clustal Omega",
      executableNames: ["clustalo", "clustal-omega", "clustalo-1.2.4-Ubuntu-x86_64"],
      installHint: { win32: ALIGNER_ON_WINDOWS },
      installCommands: {
        darwin: [condaInstall("clustalo", "clustalo")],
        linux: [aptInstall("clustalo"), condaInstall("clustalo", "clustalo")],
      },
      unsupported: { win32: "MolBio runs Clustal Omega on macOS or Linux. On Windows, use the built-in aligner." },
      fixtureLabel: "EF442785.1 aph alignment",
      workflow: "msa",
    },
  },
  {
    id: "custom-motif-scanner",
    label: "Custom Motif Scanner",
    description: "Scan FASTA input for a user-defined motif and emit a structured hit report.",
    kind: "analysis",
    toolClass: "motif-scan",
    commandPath: "/usr/local/bin/motif-scanner",
    args: ["--motif", "ATGCGT", "{{input}}"],
    inputFormat: "fasta",
    outputFormat: "json",
    capabilities: ["motif", "sequence-analysis"],
    reportKind: "motif-scan",
    timeoutMs: 30_000,
  },
  {
    id: "crisprdesign-spcas9",
    label: "crisprDesign SpCas9",
    description: "Run the MIT-licensed crisprDesign R/Bioconductor package on FASTA input for SpCas9 guide design.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_RSCRIPT_PATH,
    args: [
      "--vanilla",
      CRISPRDESIGN_ADAPTER,
      "--nuclease",
      "SpCas9",
      "--input",
      "{{input}}",
      "--output",
      "{{output}}",
    ],
    probeArgs: ["--vanilla", CRISPRDESIGN_ADAPTER, "--version"],
    inputFormat: "fasta",
    outputFormat: "tsv",
    outputMode: "file",
    requiredOutputHeaders: CRISPRDESIGN_HEADERS,
    acceptedArtifactTypes: ["fasta", "sequence", "plasmid-sequence"],
    outputArtifactTypes: ["crispr-guide-table", "guide-design-tsv"],
    capabilities: ["crispr", "crisprdesign", "cas9", "spcas9", "pam", "guide-design"],
    reportKind: "crispr-guide-design",
    timeoutMs: 120_000,
  },
  {
    id: "crisprdesign-casrx",
    label: "crisprDesign CasRx",
    description: "Run the MIT-licensed crisprDesign R/Bioconductor package on FASTA input for Cas13d/CasRx guide design.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_RSCRIPT_PATH,
    args: [
      "--vanilla",
      CRISPRDESIGN_ADAPTER,
      "--nuclease",
      "CasRx",
      "--input",
      "{{input}}",
      "--output",
      "{{output}}",
    ],
    probeArgs: ["--vanilla", CRISPRDESIGN_ADAPTER, "--version"],
    inputFormat: "fasta",
    outputFormat: "tsv",
    outputMode: "file",
    requiredOutputHeaders: CRISPRDESIGN_HEADERS,
    acceptedArtifactTypes: ["fasta", "sequence", "plasmid-sequence", "rna-sequence"],
    outputArtifactTypes: ["crispr-guide-table", "cas13-guide-table", "guide-design-tsv"],
    capabilities: ["crispr", "crisprdesign", "cas13", "cas13d", "casrx", "pfs", "guide-design"],
    reportKind: "crispr-guide-design",
    timeoutMs: 120_000,
  },
  {
    id: "guidescan2",
    label: "GuideScan2",
    description: "Score CRISPR guide specificity against a local genome index in Find CRISPR guides.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: "/usr/local/bin/guidescan",
    // The generic module tests the native CLI in a temporary directory. The
    // CRISPR workflow supplies a reviewed reference and runs enumeration.
    args: ["index", "{{input}}"],
    inputFormat: "fasta",
    outputFormat: "text",
    capabilities: ["crispr", "guidescan2", "genome-specificity"],
    timeoutMs: 300_000,
    source: {
      url: "https://github.com/pritykinlab/guidescan-cli",
      license: "MIT in the current upstream root. GPL-3.0-or-later in bundled SDSL. Bioconda marks the 2.2.1 package license as Unknown.",
      notes: "The MIT notice was added after the 2.2.1 release. Bioconda supplies the executable when you install it. Supply your genome index separately.",
    },
    setup: {
      capability: "crispr",
      toolName: "GuideScan2",
      programName: "guidescan",
      executableNames: ["guidescan"],
      installHint: {},
      installCommands: {
        darwin: [condaInstall("guidescan", "guidescan")],
        linux: [condaInstall("guidescan", "guidescan")],
      },
      unsupported: { win32: "MolBio runs GuideScan2 on macOS or Linux." },
      fixtureLabel: "EF442785.1 aph region",
      workflow: "crispr-genome",
    },
  },
  {
    id: "chopchop-cli",
    label: "CHOPCHOP CLI",
    description: "Run a local CHOPCHOP command-line adapter when the user's academic/non-profit use fits CHOPCHOP's terms.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: "/usr/local/bin/chopchop",
    args: ["--input", "{{input}}", "--output", "{{output}}"],
    inputFormat: "fasta",
    outputFormat: "tsv",
    outputMode: "file",
    acceptedArtifactTypes: ["fasta", "sequence"],
    outputArtifactTypes: ["crispr-guide-table", "guide-design-tsv"],
    permissions: ["network"],
    capabilities: ["crispr", "chopchop", "cas9", "cas13", "academic-only", "guide-design"],
    reportKind: "crispr-guide-design",
    timeoutMs: 180_000,
  },
  {
    id: "evo2-sequence-model",
    label: "Evo 2 Sequence Model",
    description: "Run a reviewed Evo 2 NIM adapter that proposes DNA sequence fills or edits without mutating notes.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [
      EVO2_ADAPTER_PATH,
      "--input",
      "{{input}}",
      "--output",
      "{{output}}",
    ],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["json", "fasta", "plasmid-sequence", "selection"],
    outputArtifactTypes: ["model-sequence-proposal", "sequence-edit-preview", "json"],
    permissions: ["model-weights", "sequence-data", "network"],
    environmentAllowlist: [
      "MOLBIO_EVO2_NIM_API_KEY", "MOLBIO_NVIDIA_API_KEY", "NVCF_RUN_KEY", "NVIDIA_API_KEY",
      "MOLBIO_EVO2_NIM_ENDPOINT", "MOLBIO_EVO2_NIM_BASE_URL", "EVO2_NIM_BASE_URL",
    ],
    probeArgs: [EVO2_ADAPTER_PATH, "--help"],
    capabilities: ["evo2", "evo2-nim", "dna", "sequence-generation", "fill-sequence", "change-sequence", "modify-sequence", "sequence-proposal"],
    reportKind: "model-sequence-proposal",
    timeoutMs: 300_000,
  },
  {
    id: "carbon-500m-sequence-model",
    label: "Carbon 500M Sequence Model",
    description: "Run a reviewed Carbon 500M endpoint adapter for repeatable DNA/RNA sequence proposal generation without mutating notes.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [
      CARBON_ADAPTER_PATH,
      "--model",
      "HuggingFaceBio/Carbon-500M",
      "--input",
      "{{input}}",
      "--output",
      "{{output}}",
    ],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["json", "fasta", "plasmid-sequence", "selection"],
    outputArtifactTypes: ["model-sequence-proposal", "sequence-edit-preview", "json"],
    permissions: ["model-weights", "sequence-data", "network", "hugging-face-optional"],
    environmentAllowlist: CARBON_ADAPTER_ENVIRONMENT,
    probeArgs: [CARBON_ADAPTER_PATH, "--help"],
    capabilities: ["carbon", "carbon-500m", "dna", "rna", "sequence-generation", "fill-sequence", "infill-sequence", "change-sequence", "modify-sequence", "sequence-proposal"],
    reportKind: "model-sequence-proposal",
    timeoutMs: 300_000,
  },
  {
    id: "carbon-3b-sequence-model",
    label: "Carbon 3B Sequence Model",
    description: "Run a reviewed Carbon 3B endpoint adapter for DNA/RNA sequence proposal generation without mutating notes.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [
      CARBON_ADAPTER_PATH,
      "--model",
      "HuggingFaceBio/Carbon-3B",
      "--input",
      "{{input}}",
      "--output",
      "{{output}}",
    ],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["json", "fasta", "plasmid-sequence", "selection"],
    outputArtifactTypes: ["model-sequence-proposal", "sequence-edit-preview", "json"],
    permissions: ["model-weights", "sequence-data", "network", "hugging-face-optional"],
    environmentAllowlist: CARBON_ADAPTER_ENVIRONMENT,
    probeArgs: [CARBON_ADAPTER_PATH, "--help"],
    capabilities: ["carbon", "carbon-3b", "dna", "rna", "sequence-generation", "fill-sequence", "infill-sequence", "change-sequence", "modify-sequence", "sequence-proposal"],
    reportKind: "model-sequence-proposal",
    timeoutMs: 300_000,
  },
  {
    id: "carbon-8b-sequence-model",
    label: "Carbon 8B Sequence Model",
    description: "Run a reviewed Carbon 8B endpoint adapter for higher-capacity DNA/RNA sequence proposal generation without mutating notes.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [
      CARBON_ADAPTER_PATH,
      "--model",
      "HuggingFaceBio/Carbon-8B",
      "--input",
      "{{input}}",
      "--output",
      "{{output}}",
    ],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["json", "fasta", "plasmid-sequence", "selection"],
    outputArtifactTypes: ["model-sequence-proposal", "sequence-edit-preview", "json"],
    permissions: ["model-weights", "sequence-data", "network", "hugging-face-optional"],
    environmentAllowlist: CARBON_ADAPTER_ENVIRONMENT,
    probeArgs: [CARBON_ADAPTER_PATH, "--help"],
    capabilities: ["carbon", "carbon-8b", "dna", "rna", "sequence-generation", "fill-sequence", "infill-sequence", "change-sequence", "modify-sequence", "sequence-proposal"],
    reportKind: "model-sequence-proposal",
    timeoutMs: 300_000,
  },
  {
    id: "esm-c-protein-model",
    label: "ESM-C Protein Model",
    description: "Run a reviewed ESM-C Biohub adapter for protein embeddings, completion, masked-token repair, and edit proposals.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [ESM_ADAPTER_PATH, "--mode", "score", "--model", "esmc-600m-2024-12", "--input", "{{input}}", "--output", "{{output}}"],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["json", "fasta", "protein-sequence", "cds-translation", "selection"],
    outputArtifactTypes: ["protein-model-proposal", "model-sequence-proposal", "embedding-json", "sequence-edit-preview", "json"],
    permissions: ["model-weights", "sequence-data", "network-optional"],
    environmentAllowlist: ESM_ADAPTER_ENVIRONMENT,
    probeArgs: [ESM_ADAPTER_PATH, "--help"],
    capabilities: ["esm-c", "esmc", "protein", "embedding", "sequence-generation", "fill-protein", "change-protein", "modify-protein", "sequence-proposal"],
    reportKind: "model-sequence-proposal",
    timeoutMs: 300_000,
  },
  {
    id: "esm3-protein-model",
    label: "ESM3 Protein Model",
    description: "Run a reviewed ESM3 Biohub adapter for protein generation, masked-token repair, and codon-aware edit proposals.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: REVIEWED_PYTHON3_PATH,
    args: [ESM_ADAPTER_PATH, "--mode", "generate", "--model", "esm3-open-2024-03", "--input", "{{input}}", "--output", "{{output}}"],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["json", "fasta", "protein-sequence", "cds-translation", "selection"],
    outputArtifactTypes: ["protein-model-proposal", "model-sequence-proposal", "embedding-json", "sequence-edit-preview", "json"],
    permissions: ["model-weights", "sequence-data", "network-optional"],
    environmentAllowlist: ESM_ADAPTER_ENVIRONMENT,
    probeArgs: [ESM_ADAPTER_PATH, "--help"],
    capabilities: ["esm3", "esm", "protein", "embedding", "sequence-generation", "fill-protein", "change-protein", "modify-protein", "sequence-proposal"],
    reportKind: "model-sequence-proposal",
    timeoutMs: 300_000,
  },
  {
    id: "gc-skew-report",
    label: "GC-Skew Report",
    description: "Report GC content and GC skew in 200 bp windows for a FASTA sequence, using MolBio's bundled helper and the system awk.",
    kind: "report",
    toolClass: "qc",
    commandPath: "/usr/bin/awk",
    args: ["-v", "window=200", "-f", HELPER_PATH_TOKEN, "{{input}}"],
    probeArgs: ["-v", "mode=version", "-f", HELPER_PATH_TOKEN],
    inputFormat: "fasta",
    outputFormat: "text",
    capabilities: ["qc", "gc-skew", "report"],
    reportKind: "qc",
    timeoutMs: 30_000,
    setup: {
      capability: "report",
      toolName: "GC-skew report",
      executableNames: ["awk"],
      knownPaths: ["/usr/bin/awk"],
      helperId: "gc-skew-report",
      installHint: {
        darwin: "awk is part of macOS at /usr/bin/awk. If MolBio cannot find it, use Choose file to pick an awk program.",
        linux: "Install awk with your package manager (for example sudo apt install gawk).",
        win32: "The GC-skew helper runs on macOS or Linux.",
      },
      installCommands: { linux: [aptInstall("gawk")] },
      unsupported: { win32: "The GC-skew helper runs on macOS or Linux." },
      fixtureLabel: "EF442785.1 aph region",
      workflow: "run-on-plasmid",
    },
  },
  {
    id: "report-only-parser",
    label: "Report-Only Parser",
    description: "Parse a machine output payload into a human-readable report without touching notes.",
    kind: "report",
    toolClass: "report",
    commandPath: "/usr/local/bin/report-only-parser",
    args: ["{{input}}"],
    inputFormat: "json",
    outputFormat: "text",
    capabilities: ["report", "parser"],
    reportKind: "generic-report",
    timeoutMs: 30_000,
  },
  {
    id: "crossref-doi-metadata",
    label: "DOI / Crossref Metadata",
    description: "Look up a paper's title, authors, journal and year from its DOI through the public Crossref API, using the system curl.",
    kind: "literature",
    toolClass: "citation",
    commandPath: "/usr/bin/curl",
    // The DOI arrives percent-encoded as one argument. --globoff keeps curl
    // from expanding brackets or braces; --proto limits the request to HTTPS.
    args: [
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--globoff",
      "--proto",
      "=https",
      "--max-time",
      "30",
      "--header",
      "Accept: application/json",
      "--user-agent",
      "obsidian-molbio-doi-lookup/1.0",
      "https://api.crossref.org/works/{{input}}",
    ],
    probeArgs: ["--version"],
    inputFormat: "text",
    outputFormat: "json",
    inputMode: "argument",
    acceptedArtifactTypes: ["doi", "paper-reference", "citation-key"],
    outputArtifactTypes: ["citation-metadata", "csl-json", "paper-reference"],
    permissions: ["network", "literature", "citation", "read-artifacts", "write-artifacts"],
    capabilities: ["doi", "crossref", "citation", "metadata", "literature"],
    reportKind: "citation-metadata",
    timeoutMs: 30_000,
    setup: {
      capability: "literature",
      toolName: "DOI lookup",
      programName: "curl",
      executableNames: ["curl"],
      knownPaths: ["/usr/bin/curl"],
      installHint: {
        darwin: "curl is part of macOS at /usr/bin/curl. If MolBio cannot find it, use Choose file to pick a curl program.",
        linux: "Install curl with your package manager (for example sudo apt install curl).",
        win32: "DOI lookup runs on macOS or Linux.",
      },
      installCommands: { linux: [aptInstall("curl")] },
      unsupported: { win32: "DOI lookup runs on macOS or Linux." },
      fixtureLabel: "the MAFFT 7 paper DOI",
      workflow: "doi-lookup",
    },
  },
  {
    id: "artifact-classifier",
    label: "Artifact Classifier",
    description: "Classify notebook attachments and instrument outputs into artifact records for review.",
    kind: "importer",
    toolClass: "artifact-import",
    commandPath: "/usr/local/bin/molbio-artifact-classifier",
    args: ["--input", "{{input}}", "--output", "{{output}}"],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["attachment", "instrument-output", "image", "pdf", "csv", "tsv", "json", "fasta", "genbank", "snapgene"],
    outputArtifactTypes: ["artifact-manifest", "classified-artifact"],
    permissions: ["read-artifacts", "write-artifacts"],
    capabilities: ["artifact-import", "classifier", "metadata", "eln"],
    reportKind: "artifact-classification",
    timeoutMs: 60_000,
  },
  {
    id: "ro-crate-exporter",
    label: "RO-Crate Exporter",
    description: "Describe notes, files and cited papers as RO-Crate 1.1 metadata for sharing, using MolBio's bundled helper and the system awk.",
    kind: "eln-export",
    toolClass: "ro-crate",
    commandPath: "/usr/bin/awk",
    args: ["-f", HELPER_PATH_TOKEN, "{{input}}"],
    probeArgs: ["-v", "mode=version", "-f", HELPER_PATH_TOKEN],
    inputFormat: "json",
    outputFormat: "json",
    acceptedArtifactTypes: ["notebook", "artifact-manifest", "citation-metadata", "inventory-item", "dataset"],
    outputArtifactTypes: ["ro-crate", "ro-crate-metadata-json"],
    permissions: ["read-artifacts", "read-notes", "literature", "citation", "inventory", "eln-export", "ro-crate"],
    capabilities: ["ro-crate", "eln-export", "provenance", "metadata"],
    reportKind: "ro-crate-export",
    timeoutMs: 120_000,
    setup: {
      capability: "sharing",
      toolName: "RO-Crate packager",
      executableNames: ["awk"],
      knownPaths: ["/usr/bin/awk"],
      helperId: "ro-crate-packager",
      installHint: {
        darwin: "awk is part of macOS at /usr/bin/awk. If MolBio cannot find it, use Choose file to pick an awk program.",
        linux: "Install awk with your package manager (for example sudo apt install gawk).",
        win32: "The RO-Crate helper runs on macOS or Linux.",
      },
      installCommands: { linux: [aptInstall("gawk")] },
      unsupported: { win32: "The RO-Crate helper runs on macOS or Linux." },
      fixtureLabel: "pET-28a LIC sharing bundle",
      workflow: "run-on-plasmid",
    },
  },
  {
    id: "elabftw-exporter",
    label: "eLabFTW Exporter",
    description: "Transform notebook experiment bundles into an eLabFTW-ready import manifest.",
    kind: "eln-export",
    toolClass: "eln-export",
    commandPath: "/usr/local/bin/elabftw-export",
    args: ["--input", "{{input}}", "--output", "{{output}}"],
    inputFormat: "json",
    outputFormat: "json",
    outputMode: "file",
    acceptedArtifactTypes: ["notebook", "experiment", "artifact-manifest", "citation-metadata", "inventory-item"],
    outputArtifactTypes: ["elabftw-import-json", "eln-export-manifest"],
    permissions: ["read-artifacts", "read-notes", "literature", "citation", "inventory", "eln-export"],
    capabilities: ["elabftw", "eln-export", "experiment", "metadata"],
    reportKind: "elabftw-export",
    timeoutMs: 120_000,
  },
  {
    id: "blast-local",
    label: "BLAST+ (local database)",
    description: "Search a BLAST+ nucleotide database on this computer with blastn. Nothing leaves the computer.",
    kind: "analysis",
    toolClass: "sequence-analysis",
    commandPath: "/usr/local/bin/blastn",
    args: ["-db", join(homedir(), "blastdb", "molbio"), "-query", "{{input}}", "-outfmt", "7 sseqid pident length qstart qend sstart send evalue bitscore stitle", "-max_target_seqs", "25"],
    probeArgs: ["-version"],
    inputFormat: "fasta",
    outputFormat: "text",
    capabilities: ["blast", "dna", "sequence-search"],
    reportKind: "blast-hits",
    timeoutMs: 300_000,
    setup: {
      capability: "search",
      toolName: "BLAST+",
      programName: "blastn",
      executableNames: ["blastn"],
      installHint: { win32: "MolBio runs BLAST+ on macOS or Linux." },
      installCommands: {
        darwin: [brewInstall("blast"), condaInstall("blast", "blast")],
        linux: [aptInstall("ncbi-blast+"), condaInstall("blast", "blast", "Not built for ARM Linux; use apt there.")],
      },
      unsupported: { win32: "MolBio runs BLAST+ on macOS or Linux." },
      fixtureLabel: "EF442785.1 aph region",
      workflow: "run-on-plasmid",
    },
  },
];

export function moduleRecipeCatalog(
  now = new Date().toISOString(),
  options: ModuleRecipeCatalogOptions = {},
): ModuleRecipe[] {
  return BUILTIN_MODULE_RECIPE_DEFINITIONS.map((definition) => {
    const config = moduleRecipeConfig(definition, now, options);
    return {
      id: definition.id,
      label: definition.label,
      description: definition.description,
      kind: definition.kind,
      config,
      agentPrompt: buildModuleAgentPrompt(config, moduleInstallCommandsFor(definition.setup)),
      ...(definition.setup ? { setup: { ...definition.setup } } : {}),
      ...(definition.source ? { source: { ...definition.source } } : {}),
    };
  });
}

/** Recipes that guided setup offers, in the order they are shown. */
export function guidedModuleRecipes(
  now = new Date().toISOString(),
  options: ModuleRecipeCatalogOptions = {},
): Array<ModuleRecipe & { setup: ModuleRecipeSetup }> {
  return moduleRecipeCatalog(now, options)
    .filter((recipe): recipe is ModuleRecipe & { setup: ModuleRecipeSetup } => !!recipe.setup);
}

export function moduleRecipeIds(now = new Date().toISOString()): string[] {
  return moduleRecipeCatalog(now).map((recipe) => recipe.id);
}

export function builtinModuleRecipeConfigs(
  now = new Date().toISOString(),
  options: ModuleRecipeCatalogOptions = {},
): LocalModuleConfig[] {
  return BUILTIN_MODULE_RECIPE_DEFINITIONS.map((definition) => moduleRecipeConfig(definition, now, options));
}

export function builtinMsaModuleConfigs(now = new Date().toISOString()): LocalModuleConfig[] {
  return builtinModuleRecipeConfigs(now).filter((config) => config.kind === "msa");
}

export function mergeMissingModuleRecipeDrafts(
  existing: readonly LocalModuleConfig[],
  recipes = builtinModuleRecipeConfigs(),
): { added: LocalModuleConfig[]; merged: LocalModuleConfig[] } {
  const ids = new Set(existing.map((config) => config.id));
  const added = recipes.filter((recipe) => !ids.has(recipe.id));
  return {
    added,
    merged: [...existing, ...added],
  };
}

const MODEL_RECIPE_CONTRACT_IDS = new Set([
  "evo2-sequence-model",
  "carbon-500m-sequence-model",
  "carbon-3b-sequence-model",
  "carbon-8b-sequence-model",
  "esm-c-protein-model",
  "esm3-protein-model",
]);

/**
 * Upgrade the execution contract of stock model templates saved before the
 * adapter-specific offline probes and endpoint-variable names shipped.
 *
 * The old stock signature is deliberately narrow: a MolBio template with no
 * probe arguments (or only `--version`). User/imported configs and templates
 * with a custom probe are left byte-for-byte alone. A changed execution
 * contract cannot inherit approval evidence, so migrated templates are
 * disabled until Probe, fixture Test, and approval attest the new contract.
 */
export function refreshLegacyModelRecipeContracts(
  existing: readonly LocalModuleConfig[],
  recipes = builtinModuleRecipeConfigs(),
  now = new Date().toISOString(),
): { refreshedIds: string[]; configs: LocalModuleConfig[] } {
  const recipeById = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const refreshedIds: string[] = [];
  const configs = existing.map((config) => {
    if (config.createdBy !== "molbio-template" || !MODEL_RECIPE_CONTRACT_IDS.has(config.id)) return config;
    const probes = config.probeArgs ?? [];
    const legacyProbe = probes.length === 0
      || (probes.length === 1 && probes[0] === "--version");
    if (!legacyProbe) return config;
    const recipe = recipeById.get(config.id);
    if (!recipe) return config;
    const environmentAllowlist = Array.from(new Set([
      ...(config.environmentAllowlist ?? []),
      ...(recipe.environmentAllowlist ?? []),
    ]));
    const recipeProbe = recipe.probeArgs ?? [];
    const probeArgs = recipeProbe.length > 1 && config.args[0]
      ? [config.args[0], ...recipeProbe.slice(1)]
      : [...recipeProbe];
    refreshedIds.push(config.id);
    return {
      ...config,
      environmentAllowlist,
      probeArgs,
      enabled: false,
      agentEnabled: false,
      approval: undefined,
      lastHealthCheck: undefined,
      lastRun: undefined,
      updatedAt: now,
    };
  });
  return { refreshedIds, configs };
}

export function buildModuleAgentPrompt(
  recipe: Pick<LocalModuleConfig, "id" | "label" | "description" | "kind" | "toolClass" | "commandPath" | "args" | "inputFormat" | "outputFormat" | "inputBinding" | "outputBinding" | "requiredOutputHeaders" | "acceptedArtifactTypes" | "outputArtifactTypes" | "permissions" | "environmentAllowlist" | "probeArgs" | "capabilities" | "reportKind" | "timeoutMs" | "enabled" | "agentEnabled">,
  installCommands: readonly ModuleInstallCommand[] = [],
): string {
  return buildCliModuleAgentPrompt(recipe, installCommands);
}

/** The install commands a recipe lists for one platform; empty when it lists none. */
export function moduleInstallCommandsFor(
  setup: Pick<ModuleRecipeSetup, "installCommands"> | undefined,
  platform: NodeJS.Platform = process.platform,
): ModuleInstallCommand[] {
  const key: ModuleSetupPlatform = platform === "darwin" || platform === "win32" ? platform : "linux";
  return [...(setup?.installCommands?.[key] ?? [])];
}

function moduleRecipeConfig(
  definition: ModuleRecipeDefinition,
  now: string,
  options: ModuleRecipeCatalogOptions = {},
): LocalModuleConfig {
  const helperPath = definition.setup?.helperId
    ? moduleHelperPath(definition.setup.helperId, options.helperRoot ?? defaultModuleHelperRoot())
    : definition.setup?.presetHelperId
      ? modulePresetHelperPath(definition.setup.presetHelperId, options.helperRoot ?? defaultModuleHelperRoot())
      : undefined;
  const resolveHelper = (value: string): string => helperPath ? value.split(HELPER_PATH_TOKEN).join(helperPath) : value;
  return {
    id: definition.id,
    label: definition.label,
    description: definition.description,
    kind: definition.kind,
    toolClass: definition.toolClass,
    enabled: false,
    commandPath: definition.commandPath,
    args: definition.args.map(resolveHelper),
    inputFormat: definition.inputFormat,
    outputFormat: definition.outputFormat,
    ...(definition.requiredOutputHeaders ? { requiredOutputHeaders: [...definition.requiredOutputHeaders] } : {}),
    inputBinding: { mode: definition.inputMode ?? "file", filename: inputFilenameForRecipe(definition.inputFormat) },
    outputBinding: { mode: definition.outputMode ?? "stdout", filename: outputFilenameForRecipe(definition.outputFormat) },
    acceptedArtifactTypes: [...(definition.acceptedArtifactTypes ?? [])],
    outputArtifactTypes: [...(definition.outputArtifactTypes ?? [])],
    permissions: [...(definition.permissions ?? [])],
    environmentAllowlist: [...(definition.environmentAllowlist ?? [])],
    probeArgs: (definition.probeArgs ?? ["--version"]).map(resolveHelper),
    capabilities: [...(definition.capabilities ?? [])],
    reportKind: definition.reportKind,
    timeoutMs: definition.timeoutMs,
    agentEnabled: false,
    createdBy: "molbio-template",
    updatedAt: now,
  };
}

function inputFilenameForRecipe(format: LocalModuleFormat): string {
  if (format === "json") return "input.json";
  if (format === "tsv") return "input.tsv";
  if (format === "csv") return "input.csv";
  if (format === "clustal") return "input.aln";
  if (format === "stockholm") return "input.sto";
  if (format === "fasta" || format === "aligned-fasta") return "input.fasta";
  return "input.txt";
}

function outputFilenameForRecipe(format: LocalModuleFormat): string {
  if (format === "json") return "output.json";
  if (format === "tsv") return "output.tsv";
  if (format === "csv") return "output.csv";
  if (format === "clustal") return "output.aln";
  if (format === "stockholm") return "output.sto";
  if (format === "fasta" || format === "aligned-fasta") return "output.fasta";
  return "output.txt";
}
