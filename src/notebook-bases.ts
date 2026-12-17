// @ts-expect-error TS5097 -- direct Node test imports require the TypeScript extension.
import { SANGER_VERIFICATION_EVIDENCE_VERSION } from "./plasmid/sanger-msa.ts";
/**
 * notebook-bases.ts - Starter Obsidian Bases for MolBio metadata.
 *
 * Bases are YAML-backed `.base` files. Keep this module pure so the same
 * starter definitions can be tested and reused by commands or future agents.
 */

import { assertNonInventoryOutputTarget } from "./inventory-stock-constraints";
import { sha256HexFromBytes } from "./notebook-checksum";

export interface StarterBaseFile {
  path: string;
  content: string;
}

const BASE_FOLDER = "MolBio Bases";
const PLASMID_FILTER = '(note["molbio-kind"] == "plasmid" || note["type"] == "plasmid")';
const STARTER_MARKER = "# molbio-starter-base: ";
const EVIDENCE_REFERENCE_COLUMN = "Evidence references (unchecked)";

// Files emitted by every earlier generator (git history of this module), hashed
// after `normalizedStarterText`. User edits do not match even with a marker.
const LEGACY_STARTER_SHA256: Record<string, readonly string[]> = {
  "Constructs.base": [
    "1e565fc5e07f3ba15865cb8b0e014ede47c8b6e1a21c61c41bf5d944710d8efa",
    // Last generator before the unavailable-value fallback change.
    "71c41f4ca27baba357cb3650b5042826e86a3b63daa35010885e94ef93b06f99",
    "5a7edb10ae11b7b56deea87d47858e1986659aab04a281eff730644c523890f2",
    "78dd15b54d5e339f40bb3468c826d37e40e741204fa85d15e5d7bad0766c5abe",
    "33a365e0a3a8e435f3a6e4261a739f04c701076a867f0e2dd9bb0e5d8d1c3864",
  ],
  "Parts.base": [
    "4d6ebc460a4982effe444d72ced0d9d09224ad8a509c4b75a9a2407c13e81d77",
    "ca38505eadb995992469a6619112e9261d9057b2e9c9526ec1f44b8d31673d53",
    "3cad35864d4b152cf279b3fb7a826789a5a46b40ed0e25fd96798863eda5fe37",
    "ea753140dd8be3faa84a19c991bd0bb90778843b5bd7ecf531d4e7c9c1155d62",
    "de8f225583846de65ac07b90ee8452fe1b5051bd29b7279750e005c20611e14e",
  ],
  "Assembly Levels.base": [
    "53bff1edf4fa794ed0d9c4c0681e666c18feb1f9bcf46adbc50e0b1bb8c1d987",
    "4ceef03be5e8b0e2a6be109209d75b0016b1d8e9678900fd8d24651f1d2ab51c",
    "61774d12d917da7a57e7980e358d75182a116efe1b15efdfb57357a7ce4e5215",
    "d931bf82b13e2c49c9a25880d547de95ed7bb9efe9e18f9b85c94482784074f4",
    "f2ed826f5bed71beeefae8f4d9db00da40cc01b86c99e1d14c31754ddfa50e15",
  ],
  "Review Queue.base": [
    "3d98145ad4f62090ae07c08183533fd9d7411893d0da03c3edf4fb3ea7d6a92a",
    "1c77721afc40b0cc493620b8622d15a17789af2f8563645b563785b2956bc977",
    "cce1c919954eb59f407ea36752a99239c70090bbe2f99ddeb99a97055a56a382",
    "6bfd1cf98332ece0672033809f1c762d3532c523f1b59e33873aaee3957334f5",
    "6997a2ef97a6988060b22472fa8b30c8cc33bf9ba251664a66052e72e9656a90",
    "2498518894d1c0a84dd00c2ae2c2bca041d66c0f25b272872a8834ce88de6cc0",
    "50e6b12bc5ffea8dda5e3c84da38f03383a19d54a4f246e40ada95d86b3b4f4c",
  ],
  "Imports and Exports.base": [
    "afecc558750c32e631d64c196680d7d20e77080a887e99c7104f008e8517493e",
    "38b4c842070e319f3980a9105adb80e26081ad7be14d55d9b9e635de8cccf5bf",
    "7e22d22346495675638a8a507296495e2f2ab564f4168d7ab9224b36b95c4fcf",
    "66cad19b0f54e9e5cfcaf2320ea5a714fa0e028e7f01ca229af2ef92e21532a7",
    "243b361502f0e253422bec169a9473087d86cf6dc5f2c613d8924fd46fc6fb42",
  ],
  "Evidence and Materials.base": [
    "375ab8a5a26cb565e935fccfc9c7cc345b7296bfab7376ac108fabe55653aeca",
    "b919a31ecefe5bed447df79b2bd86dfc6d057ae845d31b24eb002804e7e9ada7",
    "664d0216d4832a108fb0ed7e2b40dcc5127efdd02a8cd05b23a81996829501e3",
    "80f1a6ffd364e98f9aa2a989e07b0dce702320f44b8811b7f9409a26b1ed83a4",
  ],
  "Sequence Repair Queue.base": [
    "588a8d84bc25b66b9b4e74fb21e8e37123851ab654587e9a52a99c944f6c6dc2",
    "d015777e7840dc9f2ec52749fdc772f2e73441695df565eb593fb3584ad95c17",
    "0ffbf4efcb19fc98a2bb5490f71c7f31da7bbf2c831a0692927a4337aa0490c5",
  ],
  "Verification Queue.base": [
    "ac0c0331fb8102d4aea9243cdece7d944d7aac7edf9dd236aec57ae1612b943f",
    "8fe4667fd13e871a6679afeb5f5847b526fc5420e5ac1495f11eefdc20f71204",
    "1bcf9f4fbcb5f5e9880d6c7929474bb926c24756ffd8f4f948240cea16d3b829",
    "4dbaf6fff74a71fccd9a6bcb5c17f02a26de87e0527521424107fa75f81e18da",
  ],
  "Lineage Repair Queue.base": [
    "e37c077ce43532709a6badd0f6550d22e418bd040102eab9d3647934c6f5449b",
    "ee73c67d845f64968850e41622bf57bc3c2922ea19e5f437f63bcf3373edd1a8",
    "aa4bdd3d19c93e1a3037101be2099db3d34af4a947a7117bcb41e4ee11c1bd0e",
    "b912d8304480783fb0ac43b2fc0950b7d16cd58bb99635a1e42c1e56ae7417a6",
  ],
  "Features.base": [
    "ab7b3a8ccdac2915c998bb06ac85bddf18164873eecc6727197ba10cc874c058",
    "0497834d977319d2883533977f3259305a520e5fb60f751d50aa32cb1bc1dee0",
    "9c2ba809779b4d31c364e251edc232b255e2b10d5dbebba49211981d369be45e",
  ],
  "Operation Reports.base": [
    "d7f137ed859776c0eaa9b24c6e98c41a765a8e09c5fa550ed5e07c9584ce160f",
    "c888dac2a9212750ad47749b0d2263dfff917f5e75757c39e64957d90cf12d0c",
    "c89b934cf6877c961067b09d4b205e5d69f29a4c0f33e93a6ebfedeee7266b13",
    "4d8725551b5822bb8d748947eb52ad7a4150097e1d58d5585489f09f98ef6d51",
    "272a5389462e8e6a4488dcc9879dd49960a9d149deabdeb497f120e549a127d1",
  ],
  "Inventory.base": [
    "c041280a27b67432f4fa932c099d3777aa126f9aec173c7eed8efe2a05ec92fa",
    "c2107a9951d5c235d691814f03c6b3e37dc8954b877832ae27b5bea3ff62deb3",
    "ef7f6d2e6dc6e975b44c57fa65b882bc215040dd5eb05e21817c5586b56bb012",
  ],
  "Plasmid Library.base": [
    "58ac31ffb9ebd1511ed6864aa0e6b309bd7deef3648dcab828271b953586a56f",
    // Last generator with the original library view display names.
    "220d1a39ee807ec514d8d0e594dcda9f76fe10a8a013bd3484dbeec60eacad63",
    "ba91074ee20ae682ada26b550b7705cb730e44cd4969758e0bf10c8c312697c1",
    "26a2cf4f745c3e821dd33922fc9b876d957a1cea4868c92b645cde8798a2439e",
    "743807934bf0832bb5658b43c3bd69cac133fb3a418e42b20c7d6e1dde32e0aa",
    "908fa233cb1219611ca32681e3351928a774b8a3b7d946275fe9a044f8212f4d",
  ],
};

function starterName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function markerFor(base: StarterBaseFile): string {
  return `${STARTER_MARKER}${starterName(base.path)}\n`;
}

/** Line endings and trailing whitespace a sync tool or editor may change. */
function normalizedStarterText(text: string): string {
  return `${text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trimEnd()}\n`;
}

// Complete formula lines emitted by earlier verification evidence versions.
// All other lines must still match the generated file, including any filters
// for the configured templates folder.
const PREVIOUS_VERIFICATION_LINES = new Map<string, readonly string[]>([
  ["effective_state", [
    "24e4e5d0c40df044cefd32dd5595d9bbe2ae0053db4d015d46a490685468a636",
    "39f7ad34498f02fc8cb3404b66143b2ccc25f22a1e382c9c4c9ea2c9efd502bc",
  ]],
  ["effective_verification", [
    "233481c21fe7d8bbbeb54a580bd6fab28a50e17ff1c6d031a734b4175cdcd968",
    "e28de8b3354b8d87ecd364f1558bccda950cb56941c7c15535c8a5b0ac29c101",
  ]],
  ["effective_review_badges", [
    "7ae9b9a09457b4e1a1900bc0c5c6b7f67a7590fa1961de184e3d647529a6b934",
    "67f456e89fff9f991ab3becc8cd3d6029814fe26b86f7558fce1bcb124ce6f3d",
  ]],
]);

function matchesPreviousVerificationStarter(existing: string, generated: string): boolean {
  const lines = existing.split("\n");
  const expected = generated.split("\n");
  return lines.length === expected.length && lines.every((line, i) => {
    const key = /^ {2}(effective_\w+): /.exec(expected[i])?.[1];
    const digests = key && PREVIOUS_VERIFICATION_LINES.get(key);
    if (!digests) return line === expected[i];
    return line.startsWith(`  ${key}: `) && digests.includes(sha256HexFromBytes(new TextEncoder().encode(line)));
  });
}

export function isGeneratedStarterBase(base: StarterBaseFile, existing: string): boolean {
  const name = starterName(base.path);
  if (!Object.prototype.hasOwnProperty.call(LEGACY_STARTER_SHA256, name)) return false;
  const normalized = normalizedStarterText(existing);
  if (normalized === normalizedStarterText(base.content)) return true;
  const marker = markerFor(base);
  const unmarked = normalized.endsWith(marker)
    ? normalizedStarterText(normalized.slice(0, -marker.length))
    : normalized;
  const current = normalizedStarterText(base.content.slice(0, -marker.length));
  if (unmarked === current) return true;
  const previousEvidenceFormula = replaceEvidenceFormula(current, effectiveEvidenceFormula, LEGACY_EVIDENCE_FORMULA);
  const previousEvidenceLabel = replaceEvidenceLabel(previousEvidenceFormula, EVIDENCE_REFERENCE_COLUMN, "Evidence");
  if (unmarked === previousEvidenceFormula || unmarked === previousEvidenceLabel) return true;
  const previousStarters = new Set([current, previousEvidenceFormula, previousEvidenceLabel]);
  for (const starter of previousStarters) if (matchesPreviousVerificationStarter(unmarked, starter)) return true;
  return LEGACY_STARTER_SHA256[name].includes(sha256HexFromBytes(new TextEncoder().encode(unmarked)));
}

export function describeStarterBaseChange(base: StarterBaseFile, existing: string): string {
  const before = existing.replace(markerFor(base), "");
  const after = base.content.replace(markerFor(base), "");
  const sections: Array<[string, string]> = [
    ["filters", "filters"], ["formulas", "formulas"],
    ["properties", "columns"], ["views", "views"],
  ];
  const section = (content: string, heading: string): string => {
    const start = content.indexOf(`${heading}:\n`);
    if (start < 0) return "";
    const next = content.slice(start + heading.length + 2).search(/^[a-z]+:\n/m);
    return next < 0 ? content.slice(start) : content.slice(start, start + heading.length + 2 + next);
  };
  const changed = sections.filter(([heading]) => section(before, heading) !== section(after, heading))
    .map(([, label]) => label);
  return changed.length > 0 ? `Updates ${changed.join(", ")}.` : "Adds the starter marker.";
}

export interface StarterBaseUpdateVault<File extends { path: string }> {
  getAbstractFileByPath(path: string): { path: string } | null;
  read(file: File): Promise<string>;
  create(path: string, content: string): Promise<File>;
  process(file: File, fn: (content: string) => string): Promise<string>;
}

export async function updateStarterBase<File extends { path: string }>(
  vault: StarterBaseUpdateVault<File>, file: File, base: StarterBaseFile, expectedContent: string,
): Promise<"updated" | "changed"> {
  const current = await vault.read(file);
  if (current !== expectedContent || current === base.content || !isGeneratedStarterBase(base, current)) {
    return "changed";
  }
  let backupPath = `${file.path}.bak`;
  for (let index = 1; vault.getAbstractFileByPath(backupPath); index++) {
    backupPath = `${file.path}.bak.${index}`;
  }
  await vault.create(backupPath, current);
  let updated = false;
  await vault.process(file, (latest) => {
    assertNonInventoryOutputTarget(vault, file.path, latest);
    if (latest !== current) return latest;
    updated = true;
    return base.content;
  });
  return updated ? "updated" : "changed";
}

function replaceEvidenceFormula(content: string, before: string, after: string): string {
  return content.replace(`  effective_evidence: ${quote(before)}\n`, () => `  effective_evidence: ${quote(after)}\n`);
}

function replaceEvidenceLabel(content: string, before: string, after: string): string {
  const property = "  formula.effective_evidence:\n    displayName: ";
  return content.replace(`${property}${quote(before)}\n`, `${property}${quote(after)}\n`);
}

export function buildStarterBaseFiles(
  folder = BASE_FOLDER, templatesFolder = "MolBio Templates", options?: { uncheckedEvidenceLabel?: boolean },
): StarterBaseFile[] {
  const cleanFolder = normalizeFolder(folder);
  const files: StarterBaseFile[] = [
    {
      path: `${cleanFolder}/Constructs.base`,
      content: baseFile({
        filter: PLASMID_FILTER,
        properties: [
          ["file.name", "Construct"],
          ["file.folder", "Folder"],
          ['note["molbio-has-sequence"]', "Has Sequence"],
          ['note["molbio-length"]', "Length"],
          ['note["molbio-gc"]', "GC%"],
          ['note["molbio-topology"]', "Topology"],
          ['note["molbio-node-state"]', "State"],
          ['note["molbio-verification-status"]', "Verification"],
          ['note["molbio-unique-cutters"]', "Unique Cutters"],
          ['note["molbio-last-activity"]', "Last Activity"],
        ],
        views: [
          {
            name: "Constructs",
            order: [
              "file.name",
              "file.folder",
              'note["molbio-has-sequence"]',
              'note["molbio-length"]',
              'note["molbio-gc"]',
              'note["molbio-topology"]',
              'note["molbio-node-state"]',
              'note["molbio-verification-status"]',
              'note["molbio-unique-cutters"]',
              'note["molbio-last-activity"]',
            ],
            groupBy: 'note["molbio-node-state"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Parts.base`,
      content: partsBaseFile(),
    },
    {
      path: `${cleanFolder}/Assembly Levels.base`,
      content: assemblyLevelsBaseFile(),
    },
    {
      path: `${cleanFolder}/Review Queue.base`,
      content: baseFile({
        filter: '(note["molbio-review-status"] != "reviewed" && note["molbio-review-status"] != "dismissed") && (note["molbio-review-status"] == "open" || note["molbio-review-status"] == "needs-review" || note["molbio-review-status"] == "requested" || formula.effective_state == "review" || formula.effective_state == "failed" || formula.effective_state == "missing-sequence" || (formula.effective_review_badges && (formula.effective_review_badges.contains("needs-review") || formula.effective_review_badges.contains("missing-sequence"))) || note["curation-status"] == "needs-review" || note["curation-status"] == "unreviewed" || note["curation-status"] == "draft")',
        properties: [
          ["file.name", "Item"],
          ["file.folder", "Folder"],
          ['note["molbio-kind"]', "Kind"],
          ['note["molbio-node-state"]', "State"],
          ['note["curation-status"]', "Curation"],
          ['note["molbio-review-badges"]', "Review Badges"],
          ['note["molbio-evidence-count"]', "Evidence"],
          ['note["molbio-last-activity"]', "Last Activity"],
        ],
        formulaKeys: ['note["molbio-node-state"]', 'note["molbio-review-badges"]'],
        views: [
          {
            name: "Review Queue · saved fields",
            order: [
              "file.name",
              "file.folder",
              'note["molbio-kind"]',
              'note["molbio-node-state"]',
              'note["curation-status"]',
              'note["molbio-review-badges"]',
              'note["molbio-evidence-count"]',
              'note["molbio-last-activity"]',
            ],
            groupBy: 'note["molbio-node-state"]',
            limit: null,
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Imports and Exports.base`,
      content: baseFile({
        filter: 'formula.effective_role == "import-export" || note["molbio-research-kind"] == "eln-sync" || note["molbio-export-kind"] || file.ext == "gb" || file.ext == "gbk" || file.ext == "gbff" || file.ext == "fa" || file.ext == "fas" || file.ext == "fasta" || file.ext == "fna" || file.ext == "aln" || file.ext == "sto" || file.ext == "stockholm" || file.ext == "nwk" || file.ext == "newick" || file.ext == "tree" || file.ext == "canvas" || file.ext == "ab1" || file.ext == "abi" || file.ext == "scf" || file.ext == "png" || file.ext == "svg" || file.ext == "csv" || file.ext == "tsv"',
        properties: [
          ["file.name", "Artifact"],
          ["file.ext", "Extension"],
          ['note["molbio-kind"]', "Kind"],
          ['note["molbio-node-state"]', "State"],
          ['note["molbio-evidence-count"]', "Evidence"],
          ["file.mtime", "Modified"],
        ],
        formulaKeys: ['note["molbio-node-role"]'],
        views: [
          {
            name: "Imports and Exports",
            order: [
              "file.name",
              "file.ext",
              'note["molbio-kind"]',
              'note["molbio-node-state"]',
              'note["molbio-evidence-count"]',
              "file.mtime",
            ],
            groupBy: 'note["molbio-kind"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Evidence and Materials.base`,
      content: baseFile({
        filter: 'formula.effective_role == "evidence" || formula.effective_role == "material" || note["molbio-research-kind"] == "material" || note["molbio-research-kind"] == "sample" || note["molbio-research-kind"] == "dataset" || note["molbio-research-kind"] == "result"',
        properties: [
          ["file.name", "Record"],
          ['note["molbio-kind"]', "Kind"],
          ['note["molbio-node-role"]', "Role"],
          ['note["molbio-node-state"]', "State"],
          ['note["molbio-evidence-count"]', "Evidence"],
          ["file.mtime", "Modified"],
        ],
        formulaKeys: ['note["molbio-node-role"]'],
        views: [
          {
            name: "Evidence and Materials",
            order: [
              "file.name",
              'note["molbio-kind"]',
              'note["molbio-node-role"]',
              'note["molbio-node-state"]',
              'note["molbio-evidence-count"]',
              "file.mtime",
            ],
            groupBy: 'note["molbio-node-role"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Sequence Repair Queue.base`,
      content: baseFile({
        filter: `${PLASMID_FILTER} && (note["has-sequence"] == false || note["molbio-has-sequence"] == false)`,
        properties: [
          ["file.name", "Construct"],
          ['note["molbio-length"]', "Length"],
          ['note["molbio-topology"]', "Topology"],
          ['note["molbio-review-badges"]', "Review Badges"],
          ['note["molbio-last-activity"]', "Last Activity"],
        ],
        views: [
          {
            name: "Sequence Repair Queue",
            order: [
              "file.name",
              'note["molbio-length"]',
              'note["molbio-topology"]',
              'note["molbio-review-badges"]',
              'note["molbio-last-activity"]',
            ],
            groupBy: 'note["molbio-topology"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Verification Queue.base`,
      content: baseFile({
        filter: `(${PLASMID_FILTER} || note["molbio-kind"] == "part" || note["molbio-kind"] == "assembly-level") && formula.effective_verification != "verified"`,
        properties: [
          ["file.name", "Item"],
          ['note["molbio-kind"]', "Kind"],
          ['note["molbio-verification-status"]', "Verification"],
          ['note["curation-status"]', "Curation"],
          ['note["molbio-review-badges"]', "Review Badges"],
          ['note["molbio-evidence-count"]', "Evidence"],
          ['note["molbio-last-activity"]', "Last Activity"],
        ],
        views: [
          {
            name: "Verification Queue",
            order: [
              "file.name",
              'note["molbio-kind"]',
              'note["molbio-verification-status"]',
              'note["curation-status"]',
              'note["molbio-review-badges"]',
              'note["molbio-evidence-count"]',
              'note["molbio-last-activity"]',
            ],
            groupBy: 'note["molbio-verification-status"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Lineage Repair Queue.base`,
      content: baseFile({
        filter: '(note["molbio-parent-notes"] && note["molbio-parent-notes"].length > 0) || note["molbio-derived-from"] || formula.effective_lineage == "Linked" || formula.effective_lineage > 0 || formula.effective_role == "lineage-repair"',
        properties: [
          ["file.name", "Item"],
          ['note["molbio-kind"]', "Kind"],
          ['note["molbio-node-state"]', "State"],
          ['note["molbio-lineage-depth"]', "Lineage"],
          ['note["molbio-parent-notes"]', "Parents"],
          ['note["molbio-review-badges"]', "Review Badges"],
        ],
        formulaKeys: ['note["molbio-lineage-depth"]', 'note["molbio-node-role"]'],
        views: [
          {
            name: "Lineage Repair Queue",
            order: [
              "file.name",
              'note["molbio-kind"]',
              'note["molbio-node-state"]',
              'note["molbio-lineage-depth"]',
              'note["molbio-parent-notes"]',
              'note["molbio-review-badges"]',
            ],
            groupBy: 'note["molbio-node-state"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Features.base`,
      content: featuresBaseFile(),
    },
    {
      path: `${cleanFolder}/Operation Reports.base`,
      content: baseFile({
        filter: 'note["molbio-kind"] == "operation-report"',
        properties: [
          ["file.name", "Report"],
          ['note["molbio-operation"]', "Operation"],
          ['note["molbio-operation-status"]', "Status"],
          ['note["molbio-source-note"]', "Source"],
          ['note["molbio-derived-from"]', "Derived from"],
          ['note["created"]', "Run on"],
          ['note["molbio-node-state"]', "State"],
          ['note["molbio-evidence-count"]', "Evidence"],
        ],
        views: [
          {
            name: "Operation Reports",
            order: [
              "file.name",
              'note["molbio-operation"]',
              'note["molbio-operation-status"]',
              'note["molbio-source-note"]',
              'note["molbio-derived-from"]',
              'note["created"]',
              'note["molbio-node-state"]',
              'note["molbio-evidence-count"]',
            ],
            groupBy: 'note["molbio-operation"]',
          },
        ],
      }),
    },
    {
      path: `${cleanFolder}/Inventory.base`,
      content: inventoryBaseFile(),
    },
    {
      path: `${cleanFolder}/Plasmid Library.base`,
      content: plasmidLibraryBaseFile(),
    },
  ];
  const templateFolders = [...new Set(["MolBio Templates", templatesFolder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")].filter(Boolean))];
  const templateScope = [
    `    - ${quote('note["molbio-template-label"] == null')}`,
    ...templateFolders.map((path) => `    - ${quote(`file.folder != ${JSON.stringify(path)}`)}`),
  ].join("\n");
  return files.map((base) => {
    const content = options?.uncheckedEvidenceLabel
      ? replaceEvidenceLabel(replaceEvidenceFormula(base.content, LEGACY_EVIDENCE_FORMULA, effectiveEvidenceFormula),
        "Evidence", EVIDENCE_REFERENCE_COLUMN)
      : base.content;
    return {
      ...base,
      content: content.replace("filters:\n  and:\n", `filters:\n  and:\n${templateScope}\n`) + markerFor(base),
    };
  });
}

/**
 * First-class sequence part organization.
 *
 * Part notes are design records, not physical inventory rows. Parent/child
 * columns make both directions visible in Bases; `molbio-parent-notes` is the
 * graph-readable direction used by existing relationship collectors.
 */
function partsBaseFile(): string {
  return baseFile({
    filter: 'note["molbio-kind"] == "part"',
    properties: [
      ["file.name", "Part"],
      ['note["part-id"]', "Part ID"],
      ['note["part-status"]', "Part Status"],
      ['note["curation-status"]', "Curation"],
      ['note["part-level"]', "Level"],
      ['note["level-slot"]', "Slot"],
      ['note["part-role"]', "Role"],
      ['note["part-family"]', "Family"],
      ['note["part-module"]', "Module"],
      ['note["assembly-system"]', "System"],
      ['note["assembly-grammar"]', "Grammar"],
      ['note["fusion-sites"]', "Fusion Sites"],
      ['note["domestication-status"]', "Domestication"],
      ['note["sequence-hash"]', "Sequence Hash"],
      ['note["molbio-verification-status"]', "Verification"],
      ['note["source-links"]', "Source Links"],
      ['note["molbio-parent-notes"]', "Parents"],
      ['note["molbio-child-notes"]', "Children"],
      ['note["inventory-stocks"]', "Inventory"],
      ['note["inventory-placeholders"]', "Inventory Placeholders"],
      ['note["molbio-node-state"]', "State"],
    ],
    views: [
      {
        name: "Parts",
        order: [
          "file.name",
          'note["part-id"]',
          'note["part-status"]',
          'note["curation-status"]',
          'note["part-level"]',
          'note["level-slot"]',
          'note["part-role"]',
          'note["part-family"]',
          'note["part-module"]',
          'note["assembly-system"]',
          'note["assembly-grammar"]',
          'note["fusion-sites"]',
          'note["domestication-status"]',
          'note["sequence-hash"]',
          'note["molbio-verification-status"]',
          'note["source-links"]',
          'note["molbio-parent-notes"]',
          'note["molbio-child-notes"]',
          'note["inventory-stocks"]',
          'note["inventory-placeholders"]',
        ],
        groupBy: 'note["part-level"]',
      },
      {
        name: "By role",
        order: [
          'note["part-role"]',
          "file.name",
          'note["part-level"]',
          'note["level-slot"]',
          'note["part-family"]',
          'note["part-module"]',
          'note["assembly-system"]',
          'note["assembly-grammar"]',
          'note["fusion-sites"]',
          'note["domestication-status"]',
          'note["molbio-verification-status"]',
        ],
        groupBy: 'note["part-role"]',
      },
      {
        name: "By slot",
        order: [
          'note["part-level"]',
          'note["level-slot"]',
          "file.name",
          'note["part-role"]',
          'note["part-family"]',
          'note["part-module"]',
          'note["fusion-sites"]',
          'note["sequence-hash"]',
        ],
        groupBy: 'note["level-slot"]',
      },
      {
        name: "By family",
        order: [
          'note["part-family"]',
          'note["part-module"]',
          "file.name",
          'note["part-level"]',
          'note["level-slot"]',
          'note["part-role"]',
          'note["assembly-system"]',
          'note["assembly-grammar"]',
        ],
        groupBy: 'note["part-family"]',
      },
      {
        name: "Curation",
        order: [
          'note["curation-status"]',
          'note["part-status"]',
          'note["molbio-verification-status"]',
          "file.name",
          'note["source-links"]',
          'note["molbio-parent-notes"]',
          'note["molbio-child-notes"]',
          'note["inventory-placeholders"]',
        ],
        groupBy: 'note["curation-status"]',
      },
    ],
  });
}

/**
 * Assembly level organization for Golden Gate / GoldenBraid style hierarchies.
 */
function assemblyLevelsBaseFile(): string {
  return baseFile({
    filter: 'note["molbio-kind"] == "assembly-level"',
    properties: [
      ["file.name", "Assembly Level"],
      ['note["assembly-level"]', "Level"],
      ['note["level-scope"]', "Scope"],
      ['note["assembly-system"]', "System"],
      ['note["assembly-grammar"]', "Grammar"],
      ['note["curation-status"]', "Curation"],
      ['note["accepted-fusion-sites"]', "Accepted Fusion Sites"],
      ['note["level-slots"]', "Slots"],
      ['note["part-roles"]', "Part Roles"],
      ['note["entry-parts"]', "Entry Parts"],
      ['note["output-parts"]', "Output Parts"],
      ['note["molbio-parent-notes"]', "Parent Levels"],
      ['note["molbio-child-notes"]', "Child Levels"],
      ['note["source-links"]', "Source Links"],
      ['note["molbio-verification-status"]', "Verification"],
      ['note["output-molecule-type"]', "Output Type"],
      ['note["molbio-node-state"]', "State"],
    ],
    views: [
      {
        name: "Assembly Levels",
        order: [
          "file.name",
          'note["assembly-level"]',
          'note["level-scope"]',
          'note["assembly-system"]',
          'note["assembly-grammar"]',
          'note["curation-status"]',
          'note["accepted-fusion-sites"]',
          'note["level-slots"]',
          'note["part-roles"]',
          'note["entry-parts"]',
          'note["output-parts"]',
          'note["molbio-parent-notes"]',
          'note["molbio-child-notes"]',
          'note["source-links"]',
          'note["molbio-verification-status"]',
          'note["output-molecule-type"]',
        ],
        groupBy: 'note["assembly-system"]',
      },
      {
        name: "By level",
        order: [
          'note["assembly-level"]',
          'note["level-scope"]',
          "file.name",
          'note["assembly-system"]',
          'note["assembly-grammar"]',
          'note["part-roles"]',
          'note["accepted-fusion-sites"]',
          'note["level-slots"]',
          'note["entry-parts"]',
          'note["output-parts"]',
        ],
        groupBy: 'note["assembly-level"]',
      },
      {
        name: "By grammar",
        order: [
          'note["assembly-grammar"]',
          'note["assembly-system"]',
          'note["assembly-level"]',
          'note["level-scope"]',
          "file.name",
          'note["accepted-fusion-sites"]',
          'note["level-slots"]',
          'note["part-roles"]',
        ],
        groupBy: 'note["assembly-grammar"]',
      },
      {
        name: "Curation",
        order: [
          'note["curation-status"]',
          'note["molbio-verification-status"]',
          "file.name",
          'note["assembly-system"]',
          'note["assembly-grammar"]',
          'note["source-links"]',
          'note["molbio-parent-notes"]',
          'note["molbio-child-notes"]',
        ],
        groupBy: 'note["curation-status"]',
      },
    ],
  });
}

/**
 * Plasmid Library Base.
 *
 * Uses the custom `molbio-plasmid-library` view type registered in
 * src/view/plasmid-library-bases-view.ts. The default rendering is a dense
 * entity list with compact thumbnails and operational
 * metadata. The fallback `table` view is included so the .base file is still
 * useful on Obsidian builds that don't have the custom view available.
 */
function plasmidLibraryBaseFile(): string {
  const lines: string[] = [];
  lines.push("filters:");
  lines.push("  and:");
  lines.push(`    - ${quote(PLASMID_FILTER)}`);
  lines.push("formulas:");
  appendProjectionFormulas(lines, [
    'note["molbio-length"]', 'note["molbio-topology"]',
    'note["molbio-gc"]', 'note["molbio-feature-count"]', 'note["molbio-node-state"]',
    'note["molbio-verification-status"]', 'note["molbio-last-activity"]',
  ]);
  lines.push("properties:");
  for (const [property, displayName] of [
    ["file.name", "Plasmid"],
    ["file.folder", "Folder"],
    ['note["molbio-length"]', "Length"],
    ['note["molbio-gc"]', "GC%"],
    ['note["molbio-topology"]', "Topology"],
    ['note["molbio-feature-count"]', "Features"],
    ['note["molbio-node-state"]', "State"],
    ['note["molbio-verification-status"]', "Verification"],
    ['note["molbio-last-activity"]', "Last activity"],
  ] as Array<[string, string]>) {
    lines.push(`  ${projectedProperty(property)}:`);
    lines.push(`    displayName: ${quote(displayName)}`);
  }
  lines.push("views:");
  // Primary view: the custom card grid.
  lines.push("  - type: molbio-plasmid-library");
  lines.push(`    name: ${quote("Plasmids")}`);
  lines.push("    limit: 500");
  lines.push("    order:");
  for (const property of [
    "file.name",
    "file.folder",
    'note["molbio-length"]',
    'note["molbio-gc"]',
    'note["molbio-topology"]',
    'note["molbio-feature-count"]',
    'note["molbio-node-state"]',
    'note["molbio-verification-status"]',
    'note["molbio-last-activity"]',
  ]) {
    lines.push(`      - ${quote(projectedProperty(property))}`);
  }
  // Fallback table view for older Obsidian / for inspection.
  lines.push("  - type: table");
  lines.push(`    name: ${quote("Plasmid details")}`);
  lines.push("    limit: 500");
  lines.push("    order:");
  for (const property of [
    "file.name",
    "file.folder",
    'note["molbio-length"]',
    'note["molbio-gc"]',
    'note["molbio-topology"]',
    'note["molbio-feature-count"]',
    'note["molbio-node-state"]',
    'note["molbio-verification-status"]',
    'note["molbio-last-activity"]',
  ]) {
    lines.push(`      - ${quote(projectedProperty(property))}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Inventory & registry Base.
 *
 * Tube/strain/oligo/plasmid-stock tracking with
 * structured location mapping. Five views surface the most common inventory
 * questions: "what do I have?", "where is it?", "what's running low?",
 * "which physical tube backs this plasmid note?", "what did I just register?".
 */
function inventoryBaseFile(): string {
  const lines: string[] = [];
  lines.push("filters:");
  lines.push("  and:");
  lines.push(`    - ${quote('note["molbio-kind"] == "inventory"')}`);
  const inventoryProperties: Array<[string, string]> = [
    ["file.name", "Item"],
    ['note["id"]', "ID"],
    ['note["name"]', "Name"],
    ['note["kind"]', "Kind"],
    ['note["status"]', "Status"],
    ['note["location"]["freezer"]', "Freezer"],
    ['note["location"]["shelf"]', "Shelf"],
    ['note["location"]["box"]', "Box"],
    ['note["location"]["well"]', "Well"],
    ['note["concentration"]', "Concentration"],
    ['note["amount"]', "Amount"],
    ['note["expiry"]', "Expiry"],
    ['note["plasmidPath"]', "Plasmid"],
    ['note["derivativeOf"]', "Derived from"],
    ['note["tags"]', "Tags"],
    ['note["createdAt"]', "Registered"],
    ['note["updatedAt"]', "Updated"],
  ];
  lines.push("formulas:");
  appendProjectionFormulas(lines, inventoryProperties.map(([property]) => property));
  lines.push("properties:");
  for (const [property, displayName] of inventoryProperties) {
    lines.push(`  ${projectedProperty(property)}:`);
    lines.push(`    displayName: ${quote(displayName)}`);
  }

  const inventoryViews: Array<{
    name: string;
    order: string[];
    groupBy?: string;
    sort?: { property: string; direction: "ASC" | "DESC" };
    limit?: number;
    extraFilters?: string[];
  }> = [
    {
      name: "All inventory",
      order: [
        "file.name",
        'note["name"]',
        'note["kind"]',
        'note["status"]',
        'note["location"]["freezer"]',
        'note["location"]["shelf"]',
        'note["location"]["box"]',
        'note["location"]["well"]',
        'note["amount"]',
        'note["expiry"]',
      ],
      groupBy: 'note["kind"]',
    },
    {
      name: "By location",
      order: [
        'note["location"]["freezer"]',
        'note["location"]["shelf"]',
        'note["location"]["box"]',
        'note["location"]["well"]',
        "file.name",
        'note["kind"]',
        'note["status"]',
        'note["amount"]',
      ],
      groupBy: 'note["location"]["freezer"]',
    },
    {
      name: "Low stock",
      order: [
        "file.name",
        'note["kind"]',
        'note["status"]',
        'note["amount"]',
        'note["location"]["freezer"]',
        'note["location"]["shelf"]',
        'note["location"]["box"]',
        'note["location"]["well"]',
      ],
      groupBy: 'note["status"]',
      extraFilters: [
        'note["status"] == "low"',
        'note["status"] == "depleted"',
      ],
    },
    {
      name: "Plasmid stocks",
      order: [
        "file.name",
        'note["plasmidPath"]',
        'note["status"]',
        'note["concentration"]',
        'note["amount"]',
        'note["location"]["freezer"]',
        'note["location"]["shelf"]',
        'note["location"]["box"]',
        'note["location"]["well"]',
      ],
      groupBy: 'note["plasmidPath"]',
      extraFilters: ['note["kind"] == "plasmid-stock"'],
    },
    {
      name: "Recent registrations",
      order: [
        'note["createdAt"]',
        "file.name",
        'note["kind"]',
        'note["status"]',
        'note["location"]["freezer"]',
        'note["location"]["shelf"]',
        'note["location"]["box"]',
        'note["location"]["well"]',
      ],
      sort: { property: 'note["createdAt"]', direction: "DESC" },
      limit: 50,
    },
  ];

  lines.push("views:");
  for (const view of inventoryViews) {
    lines.push("  - type: table");
    lines.push(`    name: ${quote(view.name)}`);
    lines.push(`    limit: ${view.limit ?? 200}`);
    if (view.extraFilters && view.extraFilters.length > 0) {
      lines.push("    filters:");
      // Low stock has multiple OR alternatives for status; collapse with `or:`.
      if (view.extraFilters.length === 1) {
        lines.push("      and:");
        lines.push(`        - ${quote(view.extraFilters[0])}`);
      } else {
        lines.push("      or:");
        for (const filter of view.extraFilters) {
          lines.push(`        - ${quote(filter)}`);
        }
      }
    }
    if (view.groupBy) {
      lines.push("    groupBy:");
      lines.push(`      property: ${quote(projectedProperty(view.groupBy))}`);
      lines.push("      direction: ASC");
    }
    if (view.sort) {
      lines.push("    sort:");
      lines.push(`      - property: ${quote(projectedProperty(view.sort.property))}`);
      lines.push(`        direction: ${view.sort.direction}`);
    }
    lines.push("    order:");
    for (const property of view.order) {
      lines.push(`      - ${quote(projectedProperty(property))}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Features index Base.
 *
 * Bases-first feature inventory: rather than promoting every feature into a
 * graph node, we expose the plasmid-block YAML as a queryable table. Plasmid
 * notes already declare features under `features:` inside the molbio block,
 * so Bases can pull the rows directly via the `features` formula table — no
 * extra emission step is required for first-class browsing.
 */
function featuresBaseFile(): string {
  const lines: string[] = [];
  lines.push("filters:");
  lines.push("  and:");
  lines.push(`    - ${quote(PLASMID_FILTER)}`);
  // New notes keep their features in the plasmid code block, which Bases
  // cannot inspect. Keep them discoverable rather than filtering them out.
  lines.push("formulas:");
  lines.push(`  feature_count: ${quote('if(note["feature-count"] || note["feature-count"] == 0, note["feature-count"], if(note["molbio-feature-count"] || note["molbio-feature-count"] == 0, note["molbio-feature-count"], if(note["molbio-features"] || note["molbio-features"] == 0, note["molbio-features"], "Open note")))')}`);
  lines.push(`  feature_types: ${quote('if(note["feature-types"], note["feature-types"], if(note["molbio-feature-types"], note["molbio-feature-types"], "Open note"))')}`);
  lines.push(`  feature_names: ${quote('if(note["molbio-feature-names"], note["molbio-feature-names"], "Open note")')}`);
  appendProjectionFormulas(lines, ['note["molbio-length"]', 'note["molbio-topology"]']);
  lines.push("properties:");
  lines.push("  file.name:");
  lines.push(`    displayName: ${quote("Plasmid")}`);
  lines.push("  formula.feature_count:");
  lines.push(`    displayName: ${quote("Features")}`);
  lines.push("  formula.feature_types:");
  lines.push(`    displayName: ${quote("Types")}`);
  lines.push("  formula.feature_names:");
  lines.push(`    displayName: ${quote("Names")}`);
  lines.push(`  ${projectedProperty('note["molbio-length"]')}:`);
  lines.push(`    displayName: ${quote("Length")}`);
  lines.push(`  ${projectedProperty('note["molbio-topology"]')}:`);
  lines.push(`    displayName: ${quote("Topology")}`);
  lines.push("views:");
  lines.push("  - type: table");
  lines.push(`    name: ${quote("All features")}`);
  lines.push("    limit: 200");
  lines.push("    groupBy:");
  lines.push(`      property: ${quote("file.name")}`);
  lines.push("      direction: ASC");
  lines.push("    order:");
  for (const property of [
    "file.name",
    "formula.feature_count",
    "formula.feature_types",
    "formula.feature_names",
    'note["molbio-length"]',
    'note["molbio-topology"]',
  ]) {
    lines.push(`      - ${quote(projectedProperty(property))}`);
  }
  lines.push("  - type: table");
  lines.push(`    name: ${quote("By type")}`);
  lines.push("    limit: 200");
  lines.push("    groupBy:");
  lines.push(`      property: ${quote('formula.feature_types')}`);
  lines.push("      direction: ASC");
  lines.push("    order:");
  for (const property of [
    'formula.feature_types',
    "file.name",
    "formula.feature_count",
    "formula.feature_names",
  ]) {
    lines.push(`      - ${quote(property)}`);
  }
  lines.push("  - type: table");
  lines.push(`    name: ${quote("CMV promoters")}`);
  lines.push("    limit: 200");
  lines.push("    filters:");
  lines.push("      and:");
  lines.push(`        - ${quote('formula.feature_names contains "CMV"')}`);
  lines.push(`        - ${quote('formula.feature_types contains "promoter"')}`);
  lines.push("    groupBy:");
  lines.push(`      property: ${quote("file.name")}`);
  lines.push("      direction: ASC");
  lines.push("    order:");
  for (const property of [
    "file.name",
    "formula.feature_count",
    "formula.feature_names",
  ]) {
    lines.push(`      - ${quote(property)}`);
  }
  return `${lines.join("\n")}\n`;
}

function baseFile(input: {
  filter: string;
  properties: Array<[string, string]>;
  formulaKeys?: string[];
  views: Array<{ name: string; order: string[]; groupBy: string; limit?: number | null }>;
}): string {
  const lines: string[] = [];
  lines.push("filters:");
  lines.push(`  and:`);
  lines.push(`    - ${quote(input.filter)}`);
  const projected = input.properties.map(([property]) => property);
  const formulas = [...new Set([...projected, ...(input.formulaKeys ?? [])])]
    .filter((property) => BASES_PROJECTIONS[property]);
  if (formulas.length > 0) {
    lines.push("formulas:");
    appendProjectionFormulas(lines, formulas);
  }
  lines.push("properties:");
  for (const [property, displayName] of input.properties) {
    lines.push(`  ${projectedProperty(property)}:`);
    lines.push(`    displayName: ${quote(displayName)}`);
  }
  lines.push("views:");
  for (const view of input.views) {
    lines.push("  - type: table");
    lines.push(`    name: ${quote(view.name)}`);
    if (view.limit !== null) lines.push(`    limit: ${view.limit ?? 200}`);
    lines.push("    groupBy:");
    lines.push(`      property: ${quote(projectedProperty(view.groupBy))}`);
    lines.push("      direction: ASC");
    lines.push("    order:");
    for (const property of view.order) {
      lines.push(`      - ${quote(projectedProperty(property))}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const roleFallbacks = [
  ['note["molbio-kind"] == "plasmid" || note.type == "plasmid"', '"construct"'],
  ['note["molbio-kind"] == "part"', '"part"'],
  ['note["molbio-kind"] == "primer"', '"primer"'],
  ['note["molbio-kind"] == "assembly-level"', '"assembly-level"'],
  ['note["molbio-kind"] == "operation-report"', '"report"'],
  ['note["molbio-kind"] == "protein" || note["molbio-kind"] == "trace"', '"evidence"'],
  ['note["molbio-kind"] == "import-export" || note["molbio-kind"] == "export-continuity"', '"import-export"'],
  ['note["molbio-research-kind"] == "article" || note["molbio-research-kind"] == "protocol"', '"source"'],
  ['note["molbio-research-kind"] == "material" || note["molbio-research-kind"] == "sample"', '"material"'],
  ['note["molbio-research-kind"] == "experiment"', '"experiment"'],
  ['note["molbio-research-kind"] == "project"', '"project"'],
  ['note["molbio-research-kind"] == "dataset" || note["molbio-research-kind"] == "result"', '"evidence"'],
  ['note["molbio-research-kind"] == "artifact"', '"artifact"'],
  ['note["molbio-research-kind"] == "eln-sync"', '"import-export"'],
] as const;
const effectiveRoleFallback = roleFallbacks.reduceRight(
  (fallback, [condition, value]) => `if(${condition}, ${value}, ${fallback})`,
  '"note"',
);
const effectiveRoleFormula = `if(note.role != null, note.role, if(note["molbio-graph-role"] != null, note["molbio-graph-role"], if(note["molbio-role"] != null, note["molbio-role"], if(note["molbio-node-role"] != null, note["molbio-node-role"], ${effectiveRoleFallback}))))`;

const effectiveStatusFormula = ['note["molbio-status"]', "note.status", "note.state", "note.operation_status", 'note["molbio-operation-status"]']
  .reduceRight((fallback, source) => `if(${source} != null, ${source}, ${fallback})`, '""');
const normalizedEffectiveStatus = `${effectiveStatusFormula}.toString().lower().trim()`;
const directVerificationStatus = 'note["molbio-verification-status"]';
const canonicalDirectVerificationPresent = `${directVerificationStatus} != null`;
const safeDirectVerification = `if(${directVerificationStatus} != null, ${directVerificationStatus}, "")`;
const normalizedDirectVerification = `${safeDirectVerification}.toString().lower().trim()`;
const safeLegacyVerification = 'if(note["verification-status"] != null, note["verification-status"], "")';
const normalizedLegacyVerification = `${safeLegacyVerification}.toString().lower().trim()`;
const recognizedDirectVerification = `${normalizedDirectVerification} == "verified" || ${normalizedDirectVerification} == "warning" || ${normalizedDirectVerification} == "unverified"`;
const staleDirectVerification = `${normalizedDirectVerification} == "verified" && note["molbio-verification-evidence-version"] != ${SANGER_VERIFICATION_EVIDENCE_VERSION}`;
const savedDirectVerification = `${normalizedDirectVerification} == "verified" && note["molbio-verification-evidence-version"] == ${SANGER_VERIFICATION_EVIDENCE_VERSION}`;
const uncheckedVerification = `(${savedDirectVerification} || (!(${canonicalDirectVerificationPresent}) && ${normalizedLegacyVerification} == "verified"))`;
const effectiveVerificationFormula = `if(${staleDirectVerification}, "warning", if(${uncheckedVerification} || ${normalizedDirectVerification} == "warning", "evidence-unchecked", if(${recognizedDirectVerification}, ${normalizedDirectVerification}, "unverified")))`;
const storedReviewBadges = 'if(note["review-badges"] != null, note["review-badges"], note["molbio-review-badges"])';
// Static Bases views can surface independent review reasons while the sequence evidence is unchecked.
const badgeFeatureCount = 'if(note["feature-count"] != null, note["feature-count"], if(note["molbio-feature-count"] != null, note["molbio-feature-count"], note["molbio-features"]))';
const derivedUncheckedBadges = `[["verification-needed"], if(note["molbio-review-status"] == "needs-review", ["needs-review"], []), if(note["has-sequence"] == false || note["molbio-has-sequence"] == false, ["missing-sequence"], []), if(${badgeFeatureCount} != null && ${badgeFeatureCount} == 0, ["no-features"], [])].flat()`;
const staleReviewBadges = `if(${storedReviewBadges} != null, if(list(${storedReviewBadges}).contains("verification-needed"), list(${storedReviewBadges}), [list(${storedReviewBadges}), ["verification-needed"]].flat()), ${derivedUncheckedBadges})`;
const defaultReviewBadges = `if(note["review-badges"] != null, note["review-badges"], if(note["molbio-review-badges"] != null, note["molbio-review-badges"], if(note["molbio-review-status"] == "needs-review", "needs-review", if(note["has-sequence"] == false || note["molbio-has-sequence"] == false, "missing-sequence", if(${effectiveVerificationFormula} != "verified", "verification-needed", if(note["feature-count"] != null, if(note["feature-count"] == 0, "no-features", "—"), if(note["molbio-feature-count"] != null, if(note["molbio-feature-count"] == 0, "no-features", "—"), if(note["molbio-features"] == 0, "no-features", "—"))))))))`;
const stateFallbacks = [
  [`${normalizedEffectiveStatus} == "failed" || ${normalizedEffectiveStatus} == "error"`, '"failed"'],
  [`${normalizedEffectiveStatus} == "warning" || ${normalizedEffectiveStatus} == "needs-review" || ${normalizedEffectiveStatus} == "review"`, '"review"'],
  ['note["has-sequence"] == false || note["molbio-has-sequence"] == false', '"missing-sequence"'],
  ['note["molbio-curation-status"] == "draft" || note["molbio-curation-status"] == "unreviewed" || note["molbio-curation-status"] == "needs-review" || note["curation-status"] == "draft" || note["curation-status"] == "unreviewed" || note["curation-status"] == "needs-review"', '"review"'],
  [uncheckedVerification, '"evidence-unchecked"'],
] as const;
const effectiveStateFallback = stateFallbacks.reduceRight(
  (fallback, [condition, value]) => `if(${condition}, ${value}, ${fallback})`,
  `if(${staleDirectVerification} && (${normalizedEffectiveStatus} == "" || ${normalizedEffectiveStatus} == "verified" || ${normalizedEffectiveStatus} == "ready"), "review", if(${normalizedEffectiveStatus} != "", ${normalizedEffectiveStatus}, "ready"))`,
);
const normalizedExplicitNodeState = 'if(note["molbio-node-state"] != null, note["molbio-node-state"], "").toString().lower().trim()';
const effectiveStateFormula = `if(note["molbio-node-state"] != null && !((${staleDirectVerification} || ${uncheckedVerification}) && ${normalizedExplicitNodeState} == "verified"), note["molbio-node-state"], ${effectiveStateFallback})`;

const LEGACY_EVIDENCE_FORMULA = 'if(note["evidence-count"] != null, note["evidence-count"], if(note["molbio-evidence-count"] != null, note["molbio-evidence-count"], (if(note.artifacts, note.artifacts.length, 0) + if(note.links, note.links.length, 0) + if(note.evidence, note.evidence.length, 0) + if(note.references, note.references.length, 0) + if(note.reference, 1, 0))))';
const countedEvidenceReferences = ["artifacts", "molbio-artifacts", "links", "evidence", "references", "reference"]
  .map(key => {
    const field = `note["${key}"]`;
    return `if(${field}.isType("list"), ${field}.filter(value != null && value != "").length, if(${field}.isType("string") && ${field}.trim() != "", 1, 0))`;
  }).join(" + ");
const effectiveEvidenceFormula = ["evidence-count", "molbio-evidence-count"].reduceRight((fallback, key) => {
  const field = `note["${key}"]`;
  return `if(${field}.isType("number") && ${field} >= 0 && ${field} <= ${Number.MAX_SAFE_INTEGER} && ${field} % 1 == 0, ${field}, ${fallback})`;
}, countedEvidenceReferences);

const BASES_PROJECTIONS: Record<string, [string, string]> = {
  'note["molbio-kind"]': ["effective_kind", 'if(note["molbio-kind"], note["molbio-kind"], note["type"])'],
  'note["part-id"]': ["effective_part_id", 'if(note["part-id"], note["part-id"], note["molbio_id"])'],
  'note["part-status"]': ["effective_part_status", 'if(note["part-status"], note["part-status"], if(note["molbio-kind"] == "part", "draft", ""))'],
  'note["curation-status"]': ["effective_curation_status", 'if(note["curation-status"], note["curation-status"], if(note["molbio-curation-status"], note["molbio-curation-status"], note["molbio-review-status"]))'],
  'note["part-level"]': ["effective_part_level", 'if(note["part-level"], note["part-level"], if(note["molbio-kind"] == "part", "L0", ""))'],
  'note["level-slot"]': ["effective_level_slot", 'if(note["level-slot"], note["level-slot"], if(note["molbio-kind"] == "part", "unspecified", ""))'],
  'note["part-role"]': ["effective_part_role", 'if(note["part-role"], note["part-role"], if(note["molbio-kind"] == "part", "unspecified", ""))'],
  'note["assembly-system"]': ["effective_assembly_system", 'if(note["assembly-system"], note["assembly-system"], if(note["molbio-kind"] == "part" || note["molbio-kind"] == "assembly-level", "Golden Gate", ""))'],
  'note["assembly-grammar"]': ["effective_assembly_grammar", 'if(note["assembly-grammar"], note["assembly-grammar"], if(note["molbio-kind"] == "part" || note["molbio-kind"] == "assembly-level", "GoldenBraid", ""))'],
  'note["domestication-status"]': ["effective_domestication_status", 'if(note["domestication-status"], note["domestication-status"], if(note["molbio-kind"] == "part", "unreviewed", ""))'],
  'note["assembly-level"]': ["effective_assembly_level", 'if(note["assembly-level"], note["assembly-level"], if(note["molbio-kind"] == "assembly-level", "L1", ""))'],
  'note["level-scope"]': ["effective_level_scope", 'if(note["level-scope"], note["level-scope"], if(note["molbio-kind"] == "assembly-level", "unspecified", ""))'],
  'note["output-molecule-type"]': ["effective_output_molecule_type", 'if(note["output-molecule-type"], note["output-molecule-type"], if(note["molbio-kind"] == "assembly-level", "DNA assembly", ""))'],
  'note["molbio-length"]': ["effective_length", 'if(note["length"] || note["length"] == 0, note["length"], note["molbio-length"])'],
  'note["molbio-gc"]': ["effective_gc", 'if(note["gc-percent"] || note["gc-percent"] == 0, note["gc-percent"], if(note.gc != null, note.gc, if(note["molbio-gc"] || note["molbio-gc"] == 0, note["molbio-gc"], "—")))'],
  'note["molbio-topology"]': ["effective_topology", 'if(note.topology, note.topology, note["molbio-topology"])'],
  'note["molbio-has-sequence"]': ["effective_has_sequence", 'if(note["has-sequence"] != null, note["has-sequence"], note["molbio-has-sequence"])'],
  'note["location"]["freezer"]': ["location_freezer", 'if(note["freezer"] != null, note["freezer"], if(note["location"], note["location"]["freezer"], ""))'],
  'note["location"]["shelf"]': ["location_shelf", 'if(note["shelf"] != null, note["shelf"], if(note["location"], note["location"]["shelf"], ""))'],
  'note["location"]["box"]': ["location_box", 'if(note["box"] != null, note["box"], if(note["location"], note["location"]["box"], ""))'],
  'note["location"]["well"]': ["location_well", 'if(note["well"] != null, note["well"], if(note["location"], note["location"]["well"], ""))'],
  'note["molbio-node-state"]': ["effective_state", effectiveStateFormula],
  'note["molbio-node-role"]': ["effective_role", effectiveRoleFormula],
  'note["molbio-verification-status"]': ["effective_verification", effectiveVerificationFormula],
  'note["molbio-last-activity"]': ["effective_last_activity", 'if(note["last-activity"], note["last-activity"], if(note["molbio-last-activity"], note["molbio-last-activity"], file.mtime))'],
  'note["molbio-review-badges"]': ["effective_review_badges", `if(${staleDirectVerification} || ${uncheckedVerification}, ${staleReviewBadges}, ${defaultReviewBadges})`],
  'note["molbio-evidence-count"]': ["effective_evidence", LEGACY_EVIDENCE_FORMULA],
  'note["molbio-lineage-depth"]': ["effective_lineage", 'if(note["lineage-depth"] != null, note["lineage-depth"], if(note["molbio-lineage-depth"] != null, note["molbio-lineage-depth"], if(note["molbio-parent-notes"] || note["molbio-derived-from"], "Linked", "—")))'],
  'note["molbio-parent-notes"]': ["effective_parents", 'if(note["molbio-parent-notes"] && note["molbio-parent-notes"].length > 0, note["molbio-parent-notes"], if(note["molbio-derived-from"], note["molbio-derived-from"], "—"))'],
  'note["molbio-unique-cutters"]': ["effective_cutters", 'if(note["unique-cutters"] || note["unique-cutters"] == 0, note["unique-cutters"], if(note["molbio-unique-cutters"] || note["molbio-unique-cutters"] == 0, note["molbio-unique-cutters"], "—"))'],
  'note["molbio-feature-count"]': ["effective_features", 'if(note["feature-count"] || note["feature-count"] == 0, note["feature-count"], if(note["molbio-feature-count"] || note["molbio-feature-count"] == 0, note["molbio-feature-count"], if(note["molbio-features"] || note["molbio-features"] == 0, note["molbio-features"], "Open note")))'],
  'note["molbio-feature-types"]': ["effective_feature_types", 'if(note["feature-types"], note["feature-types"], note["molbio-feature-types"])'],
};

// Obsidian 1.12 applies `displayName` to `note.<key>` ids; a bare key shows
// its raw name as the column header.
function projectedProperty(property: string): string {
  const projection = BASES_PROJECTIONS[property];
  if (projection) return `formula.${projection[0]}`;
  const key = /^note\["([^"\]]+)"\]$/.exec(property)?.[1];
  return key ? `note.${key}` : property;
}

function appendProjectionFormulas(lines: string[], properties: string[]): void {
  for (const property of [...new Set(properties)]) {
    const projection = BASES_PROJECTIONS[property];
    if (projection) lines.push(`  ${projection[0]}: ${quote(projection[1])}`);
  }
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function normalizeFolder(folder: string): string {
  const clean = folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return clean || BASE_FOLDER;
}
