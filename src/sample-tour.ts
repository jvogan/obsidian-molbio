import type { JsonCanvasData, JsonCanvasEdge, JsonCanvasTextNode } from "./plasmid/cloning-canvas";
import {
  SAMPLE_ALIGNMENT_FILENAME,
  SAMPLE_CLONING_FILENAME,
  SAMPLE_DIGEST_FILENAME,
  SAMPLE_ENTRY_FILENAME,
  SAMPLE_EXAMPLE_FILENAMES,
  SAMPLE_FRAGMENT_FILENAME,
  SAMPLE_INVENTORY_FILENAME,
  SAMPLE_MSA_FILENAME,
  SAMPLE_PBR322_FILENAME,
  SAMPLE_PET28A_FILENAME,
  SAMPLE_PROJECT_FILENAME,
  SAMPLE_PROTEIN_FILENAME,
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
  }
}
