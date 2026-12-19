import type { JsonCanvasData, JsonCanvasEdge, JsonCanvasTextNode } from "./plasmid/cloning-canvas";
import { extractPlasmidBlockBody } from "./plasmid/feature-yaml";
import { parsePlasmidBlock } from "./plasmid/parse";
import {
  SAMPLE_ALIGNMENT_FILENAME,
  SAMPLE_ARTICLE_FILENAME,
  SAMPLE_ASSEMBLED_FILENAME,
  SAMPLE_CLONING_FILENAME,
  SAMPLE_DIGEST_FILENAME,
  SAMPLE_ENTRY_FILENAME,
  SAMPLE_EXAMPLE_FILENAMES,
  SAMPLE_FP_MSA_FILENAME,
  SAMPLE_FRAGMENT_FILENAME,
  SAMPLE_INVENTORY_FILENAME,
  SAMPLE_MSA_FILENAME,
  SAMPLE_PBR322_FILENAME,
  SAMPLE_PET28A_FILENAME,
  SAMPLE_PLATE_CSV_FILENAME,
  SAMPLE_PROJECT_FILENAME,
  SAMPLE_PROTEIN_FILENAME,
  SAMPLE_PROTOCOL_FILENAME,
  SAMPLE_SANGER_MSA_FILENAME,
} from "./sample-notebook-notes";

type ExampleName = typeof SAMPLE_EXAMPLE_FILENAMES[number];

function overviewTargets(folder: string, reference: string) {
  return {
    "sample-project": `${folder}/${SAMPLE_PROJECT_FILENAME}`,
    "sample-reference": reference,
    "sample-entry": `${folder}/${SAMPLE_ENTRY_FILENAME}`,
    "sample-report": `${folder}/${SAMPLE_DIGEST_FILENAME}`,
  };
}

/** Short linked cards keep the overview readable without embedding the full notes. */
export function buildSampleCloningOverview(folder: string, reference: string): string {
  const targets = overviewTargets(folder, reference);
  const card = (id: keyof typeof targets, x: number, heading: string, label: string): JsonCanvasTextNode => ({
    id, type: "text", x, y: 264, width: 260, height: 120,
    text: `**${heading}**\n\n[[${targets[id]}|${label}]]`,
  });
  const edge = (toNode: keyof typeof targets, fromSide: JsonCanvasEdge["fromSide"]) => ({
    id: `link-${toNode}`, fromNode: "sample-project", fromSide, toNode, toSide: "top" as const, toEnd: "none",
  });
  const canvas: JsonCanvasData = {
    nodes: [
      {
        id: "sample-project", type: "text", x: 230, y: 0, width: 400, height: 176,
        text: `### Sample Cloning Overview\n\nFollow a link to open a note in this fictional project.\n\n[[${targets["sample-project"]}|Open Sample Project]]`,
      },
      card("sample-reference", 0, "Reference", "pUC19"),
      card("sample-entry", 300, "Notebook entry", "pUC19 Digest Review"),
      card("sample-report", 600, "Saved result", "Sample Digest Report"),
    ],
    edges: [edge("sample-reference", "left"), edge("sample-entry", "bottom"), edge("sample-report", "right")],
  };
  return JSON.stringify(canvas, null, 2) + "\n";
}

/** A notebook dataset with ordinary links. Only stock notes declare the inventory kind. */
export function buildSampleInventoryNote(folder: string, reference: string, molbioId: string): string {
  return [
    "---",
    "molbio-kind: other",
    "molbio-research-kind: dataset",
    "molbio-review-status: open",
    `molbio_id: ${JSON.stringify(molbioId)}`,
    `project: "[[${folder}/${SAMPLE_PROJECT_FILENAME}]]"`,
    "tags: [molbio, sample]",
    "---",
    "",
    "# Sample Inventory",
    "",
    "> [!info] Fictional example",
    "> This table links to sample notes. It adds no stock to Inventory.",
    "",
    "| Fictional item | Related record | Open note |",
    "| --- | --- | --- |",
    `| Amber folder | Reference | [[${reference}\\|pUC19]] |`,
    `| Blue folder | Notebook entry | [[${folder}/${SAMPLE_ENTRY_FILENAME}\\|pUC19 Digest Review]] |`,
    `| Green folder | Saved result | [[${folder}/${SAMPLE_DIGEST_FILENAME}\\|Sample Digest Report]] |`,
    "",
    `Return to [[${folder}/${SAMPLE_PROJECT_FILENAME}|Sample Project]]. To see these notes on a Canvas, choose **Explore samples** on **Home** and open **Cloning scheme**.`,
    "",
  ].join("\n");
}

/** Accept edits to card labels and positions while checking the destination of each link. */
function isSampleOverview(source: string, folder: string, reference: string): boolean {
  try {
    const canvas: JsonCanvasData = JSON.parse(source);
    return Array.isArray(canvas.edges) && Array.isArray(canvas.nodes)
      && Object.entries(overviewTargets(folder, reference)).every(([id, path]) =>
        canvas.nodes.some(node => node.id === id && node.type === "text" && node.text.includes(`[[${path}|`)));
  } catch {
    return false;
  }
}

/** A matching filename alone must never turn an unrelated file into a tour stop. */
export function matchesSampleExample(name: Exclude<ExampleName, typeof SAMPLE_PBR322_FILENAME>, source: string, folder: string, reference: string): boolean {
  const linksTo = (filename: string): boolean =>
    [filename, filename.replace(/\.md$/, "")].some(target => source.includes(`[[${folder}/${target}]]`) || source.includes(`[[${folder}/${target}|`));
  switch (name) {
    case SAMPLE_PROJECT_FILENAME:
      // The copyable starter vault keeps the .md extension in this table link.
      return source.includes(`[[${reference}|pUC19]]`) && !source.includes("pGEM-T Easy")
        && [SAMPLE_PBR322_FILENAME, SAMPLE_PBR322_FILENAME.slice(0, -3)].some(target =>
          source.includes(`[[${folder}/${target}\\|pBR322]]`));
    case SAMPLE_PET28A_FILENAME:
      return source.includes("```plasmid") && source.includes('name: "pET-28a(+)"');
    case SAMPLE_ENTRY_FILENAME:
      return linksTo(SAMPLE_PROJECT_FILENAME) && linksTo(SAMPLE_DIGEST_FILENAME) && source.includes(`[[${reference}|pUC19]]`);
    case SAMPLE_FRAGMENT_FILENAME:
      return source.includes("```plasmid") && source.includes('name: "GFP coding fragment"');
    case SAMPLE_PROTEIN_FILENAME:
      return source.includes("```protein") && source.includes("EGFP protein sample");
    case SAMPLE_ALIGNMENT_FILENAME:
      return source.includes("# MCS Alignment") && source.includes("```alignment");
    case SAMPLE_DIGEST_FILENAME:
      return source.includes(`[[${reference}]]`) && source.includes("molbio-operation-report");
    case SAMPLE_MSA_FILENAME:
      return source.includes("# Origin of Replication MSA") && source.includes("```molbio-msa");
    case SAMPLE_CLONING_FILENAME:
      return isSampleOverview(source, folder, reference);
    case SAMPLE_INVENTORY_FILENAME: {
      // The project navigator has the project path before it knows where pUC19 lives.
      const references = reference ? [reference] : ["pUC19.md", `${folder}/pUC19.md`];
      return source.includes("# Sample Inventory") && source.includes("Fictional example")
        && /^molbio-kind: other\s*$/m.test(source) && linksTo(SAMPLE_PROJECT_FILENAME)
        && references.some(path => source.includes(`[[${path}\\|pUC19]]`))
        && source.includes(`[[${folder}/${SAMPLE_ENTRY_FILENAME}\\|`)
        && source.includes(`[[${folder}/${SAMPLE_DIGEST_FILENAME}\\|`);
    }
    case SAMPLE_ASSEMBLED_FILENAME: {
      if (!source.includes("```plasmid")
        || !/^name:\s*["']?pET-28a\(\+\)-EGFP["']?\s*$/m.test(source)
        || !/["']?assembly-parts["']?\s*:/.test(source)
        || !/["']?assembly-junctions["']?\s*:/.test(source)
        || !linksTo(SAMPLE_PET28A_FILENAME)
        || !linksTo(SAMPLE_FRAGMENT_FILENAME)
        || !linksTo(SAMPLE_PROJECT_FILENAME)) {
        return false;
      }
      try {
        const parsed = parsePlasmidBlock(extractPlasmidBlockBody(source));
        return parsed.ok && parsed.plasmid.name === "pET-28a(+)-EGFP";
      } catch {
        return false;
      }
    }
    case SAMPLE_FP_MSA_FILENAME:
      return source.includes("# Fluorescent Protein MSA")
        && source.includes("```molbio-msa")
        && /^alphabet:\s*["']?protein["']?\s*$/m.test(source)
        && source.includes("```newick")
        && linksTo(SAMPLE_PROTEIN_FILENAME);
    case SAMPLE_SANGER_MSA_FILENAME: {
      const references = reference ? [reference] : ["pUC19.md", `${folder}/pUC19.md`];
      const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return source.includes("# pUC19 MCS Sanger Review")
        && source.includes("```molbio-sanger-msa")
        && /^blockId:\s*["']?mbs_sample_puc19_sanger["']?\s*$/m.test(source)
        && references.some(path => new RegExp(`^template:\\s*["']?${escapeRegExp(path)}["']?\\s*$`, "m").test(source));
    }
    case SAMPLE_PROTOCOL_FILENAME:
      return /^molbio-research-kind:\s*["']?protocol["']?\s*$/m.test(source)
        && source.includes("10.1038/nmeth.1318")
        && linksTo(SAMPLE_PROJECT_FILENAME)
        && linksTo(SAMPLE_ARTICLE_FILENAME);
    case SAMPLE_ARTICLE_FILENAME:
      return /^molbio-research-kind:\s*["']?article["']?\s*$/m.test(source)
        && source.includes("10.1038/nmeth.1318")
        && linksTo(SAMPLE_PROJECT_FILENAME)
        && linksTo(SAMPLE_PROTOCOL_FILENAME);
    case SAMPLE_PLATE_CSV_FILENAME: {
      const clean = source.replace(/^\uFEFF/, "");
      if (!/^well,sampleId,inventoryId,constructPath,tracePath,status,barcode,notes\r?\n/.test(clean)
        || !clean.includes("pET28a-EGFP-c1")) {
        return false;
      }
      const references = reference ? [reference] : ["pUC19.md", `${folder}/pUC19.md`];
      const assembled = `${folder}/${SAMPLE_ASSEMBLED_FILENAME}`;
      const pet = `${folder}/${SAMPLE_PET28A_FILENAME}`;
      const pbr = `${folder}/${SAMPLE_PBR322_FILENAME}`;
      const allowedConstructs = new Set([...references, assembled, pet, pbr]);
      const seenConstructs = new Set<string>();
      const lines = clean.split(/\r?\n/);
      for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        const cols = parseCsvLine(line);
        const constructPath = cols[3]?.trim() ?? "";
        if (!constructPath) continue;
        if (!allowedConstructs.has(constructPath)) return false;
        seenConstructs.add(constructPath);
      }
      return references.some((path) => seenConstructs.has(path))
        && seenConstructs.has(assembled)
        && seenConstructs.has(pet)
        && seenConstructs.has(pbr);
    }
  }
}

function parseCsvLine(line: string): string[] {
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}
