/**
 * digest-gel-export.ts - Pure SVG renderer for the exported digest gel image.
 *
 * The dialog and exported PNG use this renderer's explicit colours:
 * dark text on a white page and light bands on a dark gel, legible whether the
 * image lands in a light or a dark context. Lane titles sit in their own row
 * above the gel, so no lane divider or band can cross a label.
 *
 * No DOM or Obsidian dependency: the modal rasterizes the returned SVG string,
 * and tests read its geometry directly.
 */

import { formatGenBankNumber } from "./format-range";
import { computeDigestGelLayout, type DigestGelLayout, type DigestGelLayoutConfig } from "./digest-gel-layout";

export interface DigestGelExportInput {
  sourceName: string;
  enzymeNames: readonly string[];
  topology: "circular" | "linear";
  sourceLength: number;
  /** Fragment lengths in bp, in any order. */
  fragmentLengths: readonly number[];
  /** Visible in the image, so PNG exports preserve the simulation mode. */
  methylationLabel?: string;
  /** Visible export-boundary notices, shared by the UI and headless writer. */
  notices?: readonly string[];
}

/** Estimated text box in SVG user units, for overlap checks. */
export interface DigestGelExportTextBox {
  role: "title" | "subtitle" | "lane-label" | "ladder-label" | "fragment-label" | "caption";
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fill: string;
  fontSize: number;
}

export interface DigestGelExportImage {
  svg: string;
  width: number;
  height: number;
  /** Plain-language description of the image, for alt text and reports. */
  description: string;
  textBoxes: DigestGelExportTextBox[];
  /** The dark gel panel; every band sits inside it and no text overlaps it. */
  gelPanel: { x: number; y: number; width: number; height: number };
  ladderBands: number[];
  /** Shared band geometry for the dialog's interactive controls. */
  layout: DigestGelLayout;
}

/** Explicit high-contrast palette: independent of any Obsidian theme. */
export const DIGEST_GEL_EXPORT_COLORS = {
  page: "#ffffff",
  text: "#111111",
  secondaryText: "#3a3a3a",
  gel: "#17191e",
  well: "#4a505c",
  band: "#f5f5f5",
  ladderBand: "#c4c4c4",
  laneTitle: "#555555",
  leader: "#6b6b6b",
} as const;

const FONT_FAMILY = "Helvetica, Arial, sans-serif";
const WIDTH = 600;
const MARGIN = 24;
// Sized so labels stay >= 11 px when a note shrinks the 600-unit image to
// 394 px (measured in a 520 px pane): 17 x 394 / 600 = 11.2 px.
const TITLE_SIZE = 22;
const SUBTITLE_SIZE = 17;
const LABEL_SIZE = 18;
const CAPTION_SIZE = 17;
export const DIGEST_GEL_CAPTION = [
  "Log-scale ladder (bp); simulated positions;",
  "brightness follows DNA mass; faint bands enhanced.",
];
const CHAR_WIDTH = 0.56; // average glyph advance for Helvetica/Arial, in em
const PANEL_X = 116;
const PANEL_Y = 104;
const PANEL_WIDTH = 280;
const PANEL_HEIGHT = 320;
const LADDER_X = 136;
const LADDER_WIDTH = 64;
const SAMPLE_X = 236;
const SAMPLE_WIDTH = 140;
const LADDER_LABEL_RIGHT = PANEL_X - 12;
const FRAGMENT_LABEL_X = PANEL_X + PANEL_WIDTH + 20;
const LANE_LABEL_Y = 95;

function estimateWidth(text: string, fontSize: number, bold = false): number {
  return Number((text.length * fontSize * (bold ? CHAR_WIDTH + 0.04 : CHAR_WIDTH)).toFixed(2));
}

function xml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fitText(text: string, fontSize: number, maxWidth: number, bold = false): string {
  if (estimateWidth(text, fontSize, bold) <= maxWidth) return text;
  const perChar = fontSize * (bold ? CHAR_WIDTH + 0.04 : CHAR_WIDTH);
  const keep = Math.max(1, Math.floor(maxWidth / perChar) - 1);
  return `${text.slice(0, keep).trimEnd()}…`;
}

function bp(length: number): string {
  return `${formatGenBankNumber(Math.round(length))} bp`;
}

function ladderLabel(value: number): string {
  return value >= 1000 ? `${formatGenBankNumber(value / 1000)} kb` : `${value} bp`;
}

/**
 * Exact sizes for single bands; a range and a count for co-migrating bands.
 * The count always survives: a range too wide for `maxWidth` drops its " bp"
 * (the ladder gives the unit), then goes to kb, before any text is cut.
 */
function fragmentLabel(lengths: readonly { length: number; count: number }[], maxWidth = Infinity): string {
  const total = lengths.reduce((sum, entry) => sum + entry.count, 0);
  if (total === 1) return bp(lengths[0].length);
  if (lengths.length === 1) return `${bp(lengths[0].length)} ×${total}`;
  const largest = Math.max(...lengths.map((entry) => entry.length));
  const smallest = Math.min(...lengths.map((entry) => entry.length));
  const kb = (value: number) => (value / 1000).toFixed(1);
  const forms = [
    `${formatGenBankNumber(smallest)}–${bp(largest)} ×${total}`,
    `${formatGenBankNumber(smallest)}–${formatGenBankNumber(largest)} ×${total}`,
    `${kb(smallest)}–${kb(largest)} kb ×${total}`,
  ];
  return forms.find((form) => estimateWidth(form, LABEL_SIZE) <= maxWidth) ?? forms[forms.length - 1];
}

export function digestGelExportTitle(sourceName: string, enzymeNames: readonly string[]): string {
  const enzymes = enzymeNames.length > 0 ? enzymeNames.join(" + ") : "no enzymes";
  return `${sourceName} · ${enzymes}`;
}

export function buildDigestGelExportSvg(input: DigestGelExportInput): DigestGelExportImage {
  const lengths = input.fragmentLengths.map((length) => Math.max(1, Math.round(length)));
  const config: DigestGelLayoutConfig = {
    height: PANEL_Y + PANEL_HEIGHT,
    width: WIDTH - MARGIN,
    paddingTop: PANEL_Y + 24,
    paddingBottom: 16,
    ladderBarX: LADDER_X,
    ladderBarWidth: LADDER_WIDTH,
    ladderLabelX: LADDER_LABEL_RIGHT,
    dividerX: PANEL_X + PANEL_WIDTH / 2,
    sampleBarX: SAMPLE_X,
    sampleBarWidth: SAMPLE_WIDTH,
    fragmentLabelX: FRAGMENT_LABEL_X,
    minLabelGap: 23,
    estimatedLabelCharWidth: LABEL_SIZE * CHAR_WIDTH,
  };
  const layout = computeDigestGelLayout(lengths.length > 0 ? lengths : [input.sourceLength || 1], config);
  const colors = DIGEST_GEL_EXPORT_COLORS;
  const parts: string[] = [];
  const textBoxes: DigestGelExportTextBox[] = [];
  const text = (
    role: DigestGelExportTextBox["role"],
    value: string,
    x: number,
    baseline: number,
    fontSize: number,
    fill: string,
    anchor: "start" | "middle" | "end" = "start",
    bold = false,
  ): void => {
    const width = estimateWidth(value, fontSize, bold);
    const left = anchor === "start" ? x : anchor === "middle" ? x - width / 2 : x - width;
    textBoxes.push({
      role, text: value, x: Number(left.toFixed(2)), y: Number((baseline - fontSize * 0.8).toFixed(2)),
      width, height: Number((fontSize * 1.05).toFixed(2)), fill, fontSize,
    });
    parts.push(`<text x="${x}" y="${baseline}" font-size="${fontSize}"${bold ? ' font-weight="700"' : ""} fill="${fill}" text-anchor="${anchor}">${xml(value)}</text>`);
  };

  const title = fitText(digestGelExportTitle(input.sourceName, input.enzymeNames), TITLE_SIZE, WIDTH - 2 * MARGIN, true);
  text("title", title, MARGIN, 36, TITLE_SIZE, colors.text, "start", true);
  const fragmentCount = lengths.length;
  const subtitle = [
    input.topology === "circular" ? "Circular" : "Linear",
    bp(input.sourceLength),
    `${fragmentCount} fragment${fragmentCount === 1 ? "" : "s"}`,
    "simulated gel",
  ].join(" · ");
  text("subtitle", fitText(subtitle, SUBTITLE_SIZE, WIDTH - 2 * MARGIN), MARGIN, 62, SUBTITLE_SIZE, colors.secondaryText);

  // Lane titles sit above the gel; nothing is drawn between them.
  text("lane-label", "Ladder", LADDER_X + LADDER_WIDTH / 2, LANE_LABEL_Y, LABEL_SIZE, colors.laneTitle, "middle");
  text("lane-label", "Digest", SAMPLE_X + SAMPLE_WIDTH / 2, LANE_LABEL_Y, LABEL_SIZE, colors.laneTitle, "middle");

  parts.push(`<rect x="${PANEL_X}" y="${PANEL_Y}" width="${PANEL_WIDTH}" height="${PANEL_HEIGHT}" rx="6" fill="${colors.gel}"/>`);
  parts.push(`<rect x="${LADDER_X}" y="${PANEL_Y + 8}" width="${LADDER_WIDTH}" height="6" rx="1" fill="${colors.well}"/>`);
  parts.push(`<rect x="${SAMPLE_X}" y="${PANEL_Y + 8}" width="${SAMPLE_WIDTH}" height="6" rx="1" fill="${colors.well}"/>`);

  const bpToY = (value: number): number => {
    const inner = config.height - config.paddingTop - config.paddingBottom;
    const frac = (Math.log10(Math.max(value, 1)) - layout.scale.scaleLogMin)
      / (layout.scale.scaleLogMax - layout.scale.scaleLogMin);
    return config.paddingTop + (1 - Math.min(1, Math.max(0, frac))) * inner;
  };
  const ladderBands = layout.visibleLadderBands;
  let previousLadderLabelY = -Infinity;
  // Top to bottom (largest first) so collision spacing only ever moves a
  // label down onto free space.
  for (const value of [...ladderBands].sort((a, b) => b - a)) {
    const y = Number(bpToY(value).toFixed(2));
    parts.push(`<rect x="${LADDER_X}" y="${(y - 1.5).toFixed(2)}" width="${LADDER_WIDTH}" height="3" rx="1" fill="${colors.ladderBand}"/>`);
    const baseline = Number((y + LABEL_SIZE * 0.35).toFixed(2));
    // Every ladder band keeps a label; adjacent labels never overlap.
    const labelY = Math.max(baseline, previousLadderLabelY + LABEL_SIZE + 2);
    previousLadderLabelY = labelY;
    text("ladder-label", ladderLabel(value), LADDER_LABEL_RIGHT, Number(labelY.toFixed(2)), LABEL_SIZE, colors.text, "end");
  }

  for (const band of layout.displayBands) {
    const height = Math.max(3, band.height * 1.4);
    const opacity = band.opacity;
    parts.push(`<rect x="${SAMPLE_X}" y="${(band.y - height / 2).toFixed(2)}" width="${SAMPLE_WIDTH}" height="${height.toFixed(2)}" rx="1.5" fill="${colors.band}" fill-opacity="${opacity.toFixed(2)}"/>`);
  }

  const bandByY = new Map(layout.displayBands.map((band) => [Number(band.y.toFixed(2)), band]));
  for (const label of layout.labels) {
    const band = bandByY.get(label.sourceY);
    const value = band
      ? fitText(fragmentLabel(band.lengths, WIDTH - MARGIN - FRAGMENT_LABEL_X), LABEL_SIZE, WIDTH - MARGIN - FRAGMENT_LABEL_X)
      : label.text;
    const baseline = label.y;
    const leaderEndY = Number((baseline - LABEL_SIZE * 0.35).toFixed(2));
    parts.push(`<path d="M ${PANEL_X + PANEL_WIDTH + 2} ${label.sourceY} L ${FRAGMENT_LABEL_X - 10} ${label.sourceY} L ${FRAGMENT_LABEL_X - 4} ${leaderEndY}" fill="none" stroke="${colors.leader}" stroke-width="1"/>`);
    text("fragment-label", value, FRAGMENT_LABEL_X, baseline, LABEL_SIZE, colors.text);
  }

  // One line each: the omitted-labels note is the part that must not be cut.
  const captionLines = [
    ...DIGEST_GEL_CAPTION,
    ...(layout.omittedLabelCount > 0
      ? [`${layout.omittedLabelCount} ${layout.omittedLabelCount === 1 ? "label" : "labels"} omitted.`] : []),
    ...(input.methylationLabel ? [input.methylationLabel.replace(/^Ignores methylation$/, "$&.")] : []),
  ];
  const captionY = PANEL_Y + PANEL_HEIGHT + 28;
  captionLines.forEach((line, index) => {
    text("caption", index === 0 ? fitText(line, CAPTION_SIZE, WIDTH - 2 * MARGIN) : line, MARGIN, captionY + 24 * index, CAPTION_SIZE, colors.secondaryText);
  });
  const captionBottom = captionY + 20 + 24 * (captionLines.length - 1);
  const notices = (input.notices ?? []).flatMap(notice => notice.match(/.{1,56}(?:\s|$)|\S+/g) ?? []).map(line => line.trim());
  notices.forEach((notice, index) => {
    text("caption", notice, MARGIN, captionBottom + 20 + index * 24, CAPTION_SIZE, colors.secondaryText);
  });
  const height = captionBottom + (notices.length ? notices.length * 24 + 8 : 0);

  const description = `${input.methylationLabel ? input.methylationLabel + ". " : ""}${digestGelExportTitle(input.sourceName, input.enzymeNames)}. Simulated agarose gel with a log-scale ladder `
    + `(${ladderBands.map(ladderLabel).join(", ")}) and ${fragmentCount} fragment${fragmentCount === 1 ? "" : "s"}: `
    + `${[...lengths].sort((a, b) => b - a).map(bp).join(", ")}.`;

  const svg = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" font-family="${FONT_FAMILY}" role="img">`,
    `<title>${xml(description)}</title>`,
    `<rect x="0" y="0" width="${WIDTH}" height="${height}" fill="${colors.page}"/>`,
    ...parts,
    "</svg>",
  ].join("\n");

  return {
    svg,
    width: WIDTH,
    height,
    description,
    textBoxes,
    gelPanel: { x: PANEL_X, y: PANEL_Y, width: PANEL_WIDTH, height: PANEL_HEIGHT },
    ladderBands,
    layout,
  };
}

// Helvetica advance widths (1/1000 em) for ASCII 32-126, from its AFM.
const HELVETICA_WIDTHS = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const WIN_ANSI: Record<string, number> = { "€": 0x80, "…": 0x85, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "™": 0x99 };
// DejaVu Sans Greek subset, with its copyright/permission retained in the
// embedded font's name table; see licenses/digest-gel-greek-font.txt.
// CID values are subset glyph IDs; widths are scaled to 1000 units/em.
const GREEK_GLYPHS: Record<string, readonly [number, number]> = {
  "Α": [17, 684], "Β": [18, 686], "Χ": [38, 685], "Δ": [20, 684], "Ε": [21, 632], "Φ": [37, 787],
  "Γ": [19, 557], "Η": [23, 752], "Ι": [25, 295], "ϑ": [66, 619], "Κ": [26, 656], "Λ": [27, 684],
  "Μ": [28, 863], "Ν": [29, 748], "Ο": [31, 787], "Π": [32, 752], "Θ": [24, 787], "Ρ": [33, 603],
  "Σ": [34, 632], "Τ": [35, 611], "Υ": [36, 611], "ς": [58, 587], "Ω": [40, 764], "Ξ": [30, 632],
  "Ψ": [39, 787], "Ζ": [22, 685], "α": [41, 659], "β": [42, 638], "χ": [63, 578], "δ": [44, 612],
  "ε": [45, 541], "φ": [62, 660], "γ": [43, 592], "η": [47, 634], "ι": [49, 338], "ϕ": [67, 660],
  "κ": [50, 589], "λ": [51, 592], "μ": [52, 636], "ν": [53, 559], "ο": [55, 612], "π": [56, 602],
  "θ": [48, 612], "ρ": [57, 635], "σ": [59, 634], "τ": [60, 602], "υ": [61, 579], "ϖ": [68, 837],
  "ω": [65, 837], "ξ": [54, 558], "ψ": [64, 660], "ζ": [46, 544],
};
const GREEK_FONT_LENGTH = 15680;
// ASCIIHex + Flate keeps the PDF entirely ASCII and needs no runtime codec.
const GREEK_FONT_HEX = "78DAED3B0B585555D67B9FC7058F895CE082539617AE402AF9E08A9A66890AF84020044CB3C90B171091875C101D1D91CC079A35F868D4D032C91C324B6726B1A1C7343ED1C6476163A93DB0B0BF329D6AA60FEFDDCCDAEB9C73B9209ACD5FDAFF7D3FD773CE7EAEF75A7BEDF57D124A08E94C161291F44F9CD82F32EFF3A28F09A14360342D23CF56E8DDCDEA4388B00DFADBB26D8E42E2053F327C20F46FC99E39376B53C3476709113F22C4786E7AA6CD7EC76D813D61AE0E9E41D361A0CB7BB219DADFC2D3737A5EF19CDCBA904680FF3B78BACD2CC8B02D3BFFE80BB03F09E61FCFB3CD292409248DCF41DF9C6FCBCBCCEE35FFDF8498F612129E5458E0286E292753007F009F279C7661F27A79F2D11E0F77BDE73BD2C39BF0BFE30B7CCEF16F93681FD8D2CC920D79064E933AC9FF609F571EBB9D1043534B734B83210F2179FEC5E2482CB1825C82E1693B4FF94FF2012E644264ABBC1E86EE50BFE27B244BF003B23A1B44D15B120409D62FF4DC9C9415632723C44AF1A4218005D00D5E79B451A589FF496F932C792EF1957F4B0EC93EE49041228784A9D0BE0FDA4DF075C2379E38A477C821A9B1A5599E4786C3D709DFA9D2A764961C4476E8FBA51258CFDB0087CF73587CAF0E8FCFE9301117CCF1351C36EF73F81C361FE77870FE769220C7029EDBC89B521D31739CD244B2589A4272653FF22AEF0B7F265BA5DDE40D981FCEE991E69071D26C928B6B8F93717200ACDB0530FCB06F973693B5721C29949E26C3F8D7F047B254FA16E6D57634A70944236A4F77781478A66A7AE94E243282DB2368582092B859FC8378483C2E9E6C69810D95E2167127F41A5A5A9C0B9D65CE39CE59CEFC76FABC05DFF15A4FE6BBE0D90C6D237CB7C0F3076887C077273C9C965EF03DAE3E64247C1BE03909ED5108A13B994872C922F23BF20250FE3135D121743C9D41CBE93ABA97FE8B32C12098840861A0708F305A7844582EAC129E135E14FE2C1C13FE217C249C1745B1B3E82FA68A0F89BF13DF968CD26829437A41FA560E93C7C94BE5CDF26BF269F99CA1B361ACE17E43A9619BE113AF00AF482F9BD716AF13DEC4BBAF77B6778DF787DEFFE4FE417C81A5E97203B4406A9406532BB588C1A245A86317845036EF53E1EE13CB5C0F2F6B907D5CBF127734F7A165AC1C640B7C4A5FC23E6F9002F8303506470E8A1A18667137428323034D0106AF40784B9660BA9A8EDEB271E3165647FBACA9AC5CC33A0B5253F3C2F96B9F63172FBBCE0B875C6796AE786CB190C5EE2D289A55B8F5CD9D15CF06980FAF3BF83EB77E8E6D0560EB4C887FB029D8A83D87C4975DB70A075C770BDF3BEF951B6A586C8DABB1465D2F0FD3D65B8DC146ABD1026FCBA17AE16C7DBD2BA45E6E705509F6E63E7CAF069FAE86F522AE8775B0A2B98F3623CF80190567403EF00F016DA292EB36F156F62F979583AB104A5D639C8DC251D7007597A107ECBA85D30B5B003DB5F07DF42EFA5B5A46EFDAC7CA0EB3B2BD7283D35BFCBEB98FDCC30976DAFCB18ED10A7B3BE15E201D11525FE1C9BDECA26B06ECB9DC43FAB8B98FF4F1E51E5C838E9646F9947C11780D82ED21C4E84BAC91FC1D6EE6EF607C8BE1A7998B8AA74F53CA5A4ED3A1740E5BC6F6B37D6C299D2BC7B35AF629FB8CD5D231F4567A1B1D53CD1E649BD8D3EC415A4DD3E1F71CC7C375B01235EECFF56D75AB59E20AB6182D74355BB961C34A36841EBCCCD15C66F5723FD7D1554B97ACDADAF8C1994F5CDB086D6906289F0314382744AE45D08B41FADA75E1B0EB0228B0B94146A90FF7D41F059B04E9C1BFF253D4414B4E31B3404EB1A96CF2FB820944DF20F471599DDF0BF35C8B4508DBB4C509389A905222E26EC0229DA29BE853A75C170FC38E0D4296F39F60350738AEA980AB872E6F1305A2A268B0435AEB4C120F5C1E2EBEECCC961B365C2EA8D92055821466B5344A25D23C5DDA065340A02A897094B905E52F38D66C7F61EDEAEDDB575FA47EECC2C54BEC6B6A143F6C3A74A8E9FCC1039F57B183EC4BF6153B40EFA6FE3400CE534A76B034E953691AF7257FD0B90A556F0C36190C9690B070F56DDC51BB7CE99AB5B596D04EE6EEBDC65A6292BB4656A6673DD19BA51914D798CA35DBB6092B9DCFDE7377E75BD60405262425262624B8DE8378A7F9BA9F814738E86B3E0C7D81E85EC66D1D629C155DEC90B8D9D50BD5D22652183052C8205888125962D4E53DC2508813B2CFE50DDBD06F34D82B10B688B8342943DF47C7CD350C7D0923B76EC522F18333957035D0102F031AF3E04146DFF03034672F43B0393CCCE83B7810DD27BCE5BA97A69F2E7F84DB75F9C285E568D77575DCAEEB5E7BAD4E2CAC11965457ABA65D5DCD4DBBBA5A33ED13EF9C38C14DFB9D132A2DDCFB8116D94DDB0CEC1B502E3AE7D0B35A7880A49F3620C7275818E7178E43759741E5D0CB0DC58A7D6FE4904B241D638C17B76BCEA1A8C5311AC903518EB8DE998DCFAC1AD1A7E672590D40D1E402503AB5935B8C5B872BB1AF90769132144D9946710474A7F0BEF35EFA210B869039847E58535323140AC69A1AD7370045F74A80D29943D53D08FA5D54ED00D6535AB40F0734062F30FCA0C020EBA0C160FBA01B314CD5CAE028AB293028902BCACB6411DE7A32FD9147D29FAC7F327DE142F87CBBE9B5D7367E57FFEDC6BABA8DDFD64B8F9B2639F6EF734C32C177DF7EF83A7D03973C43BBD2AE9B97063EFD74D092CDEC12FBE7E625411B39A7C3DD9CDF829C729A3E009AC0E583078587848789E02EBE40147C802C237C042F83C51024BC45E9C9BA5AB9E191FCE5F5CBF31F69906BEB4E52BAE4E51347E874BA9E65B3CFAA1FF3112F39BBFA3CC6AD848FAC3B7262CC058E2501B01C959B4818C813C4A9F10B6E8EFCC34830701E059C079B81ED00605B3EEADAB63323E3D147FFF10FF6EF0CFB2ED7367ADFA6B163DE7C830EA0FDFEFA665CDCE65DBB76D9B66EADBF5859C9CE7C5DBF75AB6DD7AE156BD7D6D27BF7EDDBB7971D7E6BCD9A9518699AA473D25CD0406F2084E354850EFEE0EF6F15017BA0D56AB200E3E1A00EFEE50AB09AC58488BB762D193E617CFCDC2563AA33AADFBEB393A597F981FC5FA7F432F6FD75C4135F149594ADDC4F070B9D9ABECA5FFECAE99CDC06DA44435D9B3F18D0AB7F554AEF070A26F55AB7110253D8F20D3CEEBF099169992118FC1672AB5008A5BEC166D0AF04DF1031D00A6D39CA6C1C68311BE9DC3DB486EEDA4EBBB13BDE9D5CB08F9A597F9AFB3FEC720C331A447A9095B10BF629EC3B1646C7BD08BE7A6B600D1DF1013BC8E56C062C6510FF203A006A0CD934CC6289B246D29CEFE8AFFFC686D5B2F7231E1E10BB0F0C385EB45F7E86A5D11A71F4824D448FCA103DBA93BB603F88CA14206B668882190896095A0A8E0CD24D178336882E4CFC32EB6B17F53E56F27845C5C5AF975754448DAFA27BCECC61DD460F4E4B4D8328FEA06DC108D9185B32B57F68E152F605FB77D5C68D55D4FFC873237A26AEA4BEB1ECCEDBC7CE3A72B8C871FEF503D3B23BF3E8BAB8A5513C28CD27919C1AB00FC06F8D047309F35023D79D5BA33CC4ABB4460D1C445714DE734FD1ACBDF135E9B6A4FBE34A6362478F2A7E6A4DC5988494D4DF3F949A1A37252535E94279F972616AB7E8110FAD4C4CE8D6EDF9DBBB74E9DB7744EC5D11EBAC431E983264889F7FE80BDD7D7C1E7CF0C599AB80A25C962C7E6F08E0DE120A923181A55A0646056AE66C167D2998B20922AC50FF6862CAB8A42D31BDCDE61E435DCF526198EB4B31CB155146C727CE71244D1A1F2F475842A3227A0B56FA259DBC670F5BC3C2590EE07815746887B3D1C4F3038B11B203381FA161350DE2FC07054AF6DAF9F3D76EDFB367E4E429257FCDC810AA2FEF92C63CBDE9F56AD75269DA8ECCC8C8D239106D66B57C2E95C0AD8C471B3C0BFC5419F90BAAF8441AE9A15B307A71A76B51D798B4B54F4E1CDBA9FBA0B4D5EBEF1FE14F875FAC80BF8B979655542C13F6B386B2AA8DCBE921DADDBEA96A01730A7F7AF71DB69CAD78B7A1E15D5A4267BFF32EB7C2AD604CF960855D3807016E078B12694648CF99930BFE949C4CA569AE3E957DFB574D4B7F57A8873D6F40AC5C0C7BD45C53CD55BC8C96375EA78D1FB138CA3E66E915AF4BD3583F7A9C4D71C50A23CBD97D5A8E23958146382E35BD09E7061F1428FC4690FF0687D882BFD12FC6F5CB9D56F2899CD9FC94788F73AF14B97FC12641E4D150CB177C0DFC740268E3005A37A00264CF737810F8E04160DED6019AB2BDE833AC663F0D9E638F97846EDD67BC1AD3B7F7B29DF3A469CE94F9DBCB0BA3ECA58B26CF2F4AD8FBD2B962D55A240AB485756C2D46DFD09EE05316B018B3314036F5F4F713DE6F63369574023B7FFA986872AD107C5DFB057A85F5D03FD388077A52695F3258D099373AD504B23A760938D3322C88F35D55CE5A4E49EB80B320CCCF2C6D32A2289ED51B2DE3A4012B070CEE1AE16519173A672ACBA87B429A56EB4A1A739F4C1777B965D1CB4295F301711BC4096EA1D560A146EE0714ADD20F4C1EB32A3058593559C4400386FF7ED82B475A5A8ECCDB39748FD8E7F955AB9EE78FB82E6B8A0548FD1E7E7536BB6B8778B4E9CCE1A6A6C3F000B5B3C0CF9A00434F3837D4FC1BFDDE0DB7BD30856DEC1B7612AE0586D467E3133626FD71FFFE971625B925793BBD97FA503F3AD462D9DEA74FE3DB6F37C6B715A31EFD4EA2D5DEC173522F77520A0600120B3479B88AE058979CC673D3B4C40D42C6DFF3340F9925FE3DDFF13A4F4F77FF267F556DD519F6951AE5A8E9A972AE053BD8571EE030728BD0DDC2C86346B03140F84C730E3655EAC4261D519DC3AFB6D6D558097BD7B67C22F586BDDD75AF8A6C6F9DE1AA9325470ECE7D32675857EF3BC04063EFEABDB08AFD31331D3D6EE9889863B3FF92B5B074D194798E0DAEBF9CA37366EF03FF134821E8F4B8341DF29F5E9C7B933152CB49F420019AD598C7208B11D7E82B0E8F7EF8E1D4B4D8418F955554941FDE7D60C9B265595B470E4D4B9B50281EAE74254F7FE8C363850F6E7C74253BC52E6D5EC7F269E57A2E903B56E575DF1294E078BDDE912DBC44FB72E90C63A910F96CDC4665113C59444F9682F849E6CFC515DE5338BD96BD7D8AEE7A65C08601B154885E43ADA75802F6186BA665AE636237FA1EB8B7D7F3AC5CE8EF3CCF7AF10E87AE72388DDC06D0F969C2AF05EE3C077BE0DF468B10D394BBE8D5D471F3772F1A95FAEAA2D9A777FF2AD456FA8D50E15AB03B7EA48FD8E08CF01999F29250EE9AE3CCCFB0B07C0E7B694BA3211C60DFCAEDD538D0DF2A987CAD91462B7F0D14AD7E2638ED45410863B6A7F63F71F670CDE1B34FEC7F8AD9D8C5E05EB70BC95FD011ECCD8B2C51B8D5F519DD7991F7BE70EDA07D58836A976A1C57085C5429A64D287D99A7F003B9EFF9C27DC71864F2F533FB893B068C5C3B71CEDC71D49F1D59F4CEB197DEFF8E9D6316F65DDDCBB4DF7362E1BF16D4544CA99932B8263A870E7AE62CB33B9D2C93BE424F4060FB86BD4679A1459514C42D137802CF538D57DA80D5E8AF999F453482AFF03C4A701E585C51B1F8001AC19203BB674D48A1346DC2ACDDB3E227519A1A6F086019EBABE0C6F655D57A56A0D9817FD57ABAB1B934DB517FB024DB592B8EC92E390826017C47B77C62E0BEE2CBFDD13F4A75C1D09EA20089D3C0C1C1C1062E62D12A40923A30DA10B17A02C8F352482F0828B609D250E7AAB8B347A51AE9E859715B6DEDD16AD78B94D2DEAC4148AE3E7AFC799475A328D21DCF7BD439BCD41397074379985AE0806B491FB84E832260760AAF86497083A0FD319FE76D4ABA434F6D0BC49BC66B6DC963DCE0D1EE123A94A6686D1F323DEC71328A149042329714911C924DA69362D0E69D2403FCD00C994F7FF859A1950E2BCC6424AC29869CBD185667121BC92311303A96E4C3FABED08A2633E16726C96E580EEC65C23713F6CC86B71D562AD78175901B6B0A609A0DB866C09E7C58CDE9B0C19E1F877134B466C0BE3452022B3260AD0DA165E20E1B72640628F9F02E8435E9003707D699617F0160B7E19C4226406F264AA280C4C19E99F0E67B33492E8C16C02F97C422A5C56D20EBDC5D29433EE740089C630EB18094C25ACEDF4F4335871407337361CD74DC99037385B0A208E8E01232932C68172035D10875368E5D9D8F56AD94B4D1CAD5B851E0D711EF69A8271BB43CA576A57D28702BF8EF7FCA75D9DC4F6FE9E61FE0390766146C15E3881D66F250D6B93056001AF8215A386749082F0FA139D032F335D866A02D13F7A97C6523967C4DEB119ADE556DA9D8541B2B421B8B40BA0A50FBF9B8BF10A139340C0500B558B3B11CCD0A6C084395B4A2C12C462ADADB5306AEE376A842D721F0D52AEDAA2D67C2B843B3BD100F2B0941CDF1BD76FC3A90AE0CD863D3F853D00B32C042F3104A31CEE8F2C982D64CCD93EE74D3D88AC14C2622FDC560BFAAF5738CAD32E12385E83576C09081BB756AECC84131DA5A3ACC16E3AC8A43B9068608CD9B3380B21284A2CAA4146D603AAC2EC17D33D18373DA71A4F350D4C62A556A4B5086111EDAE1ED3CD4A7AA6BC52382386077C455F88870F3D90F23881921ABFEA0C2CED1A4DA56FBD7E65A979C4A6DA1DBA28B91AE56AB6BE5A814E591775D18746FC8021E8AD05A1DB8A715A31DDF1C47047EB92466C08A0C84A7AED1F5978567801AD9740D65206E3B529CA3513A14BD3345A3CE06100B3032B4EAC03316B54AE0CA48900FEB8B356F70B459ABFB4A618731C0739F1979B621E50AC6E6B6B6A64A433D4B6CD7D02787ACC68B22B4A0024DC2D7AB6DBE662ED29B855180C3EEDB4652D7DACB6532573B5B54EC5CE65948A35DB3A49968A745EE1195522E53BB87CE3DAD4E3F416D7822E660CC98893DC5CD911D29E5FACAF79046769B7355C5A4C7501B5A8F6ABB3A8EF6F271FC204F3A958AC641AB85D95047D74F415B3CEDE5D1116D119ABE67E2BE9CAB4473C5AD9D228CB3368C2BAD70F51187DB22757F697F7A646A712E13B9D03195225776DC1FD2C17918E2E6BBFD0E05E6F4D336C4C3CA549F896F77BEA4A3BF1778D05AA2F9816E27B36136A7038965923928E77CCD930BE1A79E5E368CA899EE1D9E7A5769D647940E3D653A4678337E1D1A8D99684957B3133DD67514BBED7812E4A3DE3DE5D59154150FC979EAF0BFF55507464DFDAC6EF536DD936C78AEE9B94791B6A32DC442B4E85C78676B1A53CF436E558A3BAAFE9C91EAEA5CA56B3E52AC9D87596E498D213188279124408FE349845E0A9904796432CE8D853133E471C9309306BDD1303A1AF5128D337C3E04BD7112B439C444928AB05418C9F0E6B027C308876DC63EEF8D87F509008BEF8D210F208E18803611284B8436873D0146E3E11BA3ADE33B46C1482AF4793B0EB350155F02EC4A41DFE1FB382D2AA52930DE8AB52D556311A34ED904E82503FC31DA6C34C01E8BF038FD11981FF1768246A72AB96484CE65C4217398A380A278ECF1D154F826C1BA8928CF68E459A5360179888579959718A440D5844AD128F826016EBE220EE84A4129704C29DACA08D423E76734EEE758C7E32A95B2444DCBC9780BD0A1F4D564A9D2C1E59FE6C63C11F98F879F19F94F819114D44D34C0D7E1EAB613871038DD0A4A2315F98B463924228691B88E4B91CB33DE6D71C91E5A1985F2E27A8BC0BB65347212E7D64E7B4E74689EDAE9C83A14378638E42F0625158FAB27821C6360FD58F7886A8F6391D7519AAC5598AADDAB3611EF21DD51C823D7ECFD803546B3A968945D5B2EB89E2621FDAD5CA81A88D6DEA33C64D6AAFD044DBB3A3D298839A503A94C425F8CC155D1A8EB896E1F8945FF9DA0519EEAB6B0D61890AAD967A29BB2B6F2D5FD485F773DB14385A5E36EABC1D1684FF11A8513DDD2505728D780ABC6AE1838D732F09E53EC8EDB6D4F6ECFACB1351BF5CC3B233C62AD6726A046E1385C9BD76E5DEBA87A5B52CFACD6BB8E67EED6D10D5BBF1D47B4C97A5BB30F3576AB7722CFACD78EF9B99A033ADC594901E68105EECCA41467333D6E2B6AEDA4A0CD3D8F63B6E1D91FE1C6A59F45051E598E1DA99EA961737420CDAB9F50CA1537C3423CEF552CA5D82ED63213CE5F89B6968FFFA6DD6DB8A8DD6DAA5507E60E75A0F3D251E6E029FF22D477A17697CA4109F37CB2AF06B7C87D2F6B9509974016CEE5B5D37AABF5716843AFA82A146346DC4AB91D65AD20AC6CC4A960BCD26B5C37BFEAF453573A7F49F520A54D3DC87CC3EA414A87F520F30DAE0729D7550F6A9BC96778D0E4B8E29E717D15D48E2A2CCA4DAB2B99AFA82B29FF5F57F2A82B296DFCE1FF5E5D496973C2DEBCBA92F20BAD2B291DD695CC37B8AEA45CA35E7063EA4ACA8FAE2B997F96BA927295BAD2D54EDFAB5797D4FBB99A49FCD2AA4B4ABBEA92F9265697946B48D7EC21C15F769549411B33FF02AA4CCA2FB8CAA4B4AB32996F4A9549F9C12A93F9865599941F516532FF6C55260565900650C721B5AAB4A361FEC6D58E940E757EB36A47CA15B523F34DAB1D2957AD1D996F60ED48F911B523F34DAB1DE991F5EA27CA95151FE5BFA8F8987FA68A8FF2BFAAF8987FA28A8FE251F1B956DDE1A7A8D0145F017F8447A541413CBCD7176F2CC5C0D150B803F64339CDC0BD2530E7408E8BD02EB2B47A4E268C733B2A86D55C2EB9F0F443DAEC9835F5C5FCB510C6DA6663A2FA1F415B16F0FF6BDCE19FC0FFAF694B0B11FF03946D06E7>";

/**
 * The same gel as a one-page PDF, for LaTeX, which cannot include SVG. It
 * reads only the shapes and text of an SVG from buildDigestGelExportSvg, in
 * Helvetica and an embedded Greek font subset, so Greek titles do not depend
 * on the recipient's fonts. A Unicode map preserves copying/searching. Other
 * text uses WinAnsi; characters outside these fonts print as "?".
 */
export function digestGelExportPdf(svg: string): string {
  const height = Number(/<svg [^>]*height="([\d.]+)"/.exec(svg)?.[1] ?? 0);
  const width = Number(/<svg [^>]*width="([\d.]+)"/.exec(svg)?.[1] ?? 0);
  const n = (value: number): string => String(Number(value.toFixed(2)));
  const hex = (code: number, length: number): string => code.toString(16).padStart(length, "0").toUpperCase();
  const rgb = (hex: string, alpha = 1, under = DIGEST_GEL_EXPORT_COLORS.gel): string => [1, 3, 5].map(at => {
    const value = parseInt(hex.slice(at, at + 2), 16) * alpha + parseInt(under.slice(at, at + 2), 16) * (1 - alpha);
    return n(value / 255);
  }).join(" ");
  const attr = (tag: string, name: string): string => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
  const ops: string[] = [];
  let usesGreek = false;
  for (const [tag, kind, content] of svg.matchAll(/<(rect|path|text)\b[^>]*>(?:([^<]*)<\/text>)?/g)) {
    if (kind === "rect") {
      const x = Number(attr(tag, "x")), y = Number(attr(tag, "y")), w = Number(attr(tag, "width")), h = Number(attr(tag, "height"));
      ops.push(`${rgb(attr(tag, "fill"), Number(attr(tag, "fill-opacity") || 1))} rg ${n(x)} ${n(height - y - h)} ${n(w)} ${n(h)} re f`);
    } else if (kind === "path") {
      const points = attr(tag, "d").match(/-?[\d.]+/g)!.map(Number);
      const line = points.reduce((out, value, index) => index % 2 ? `${out} ${n(height - value)} ${index === 1 ? "m" : "l"}` : `${out} ${n(value)}`, "");
      ops.push(`${rgb(attr(tag, "stroke"))} RG ${attr(tag, "stroke-width") || 1} w${line} S`);
    } else {
      const value = content.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
      const size = Number(attr(tag, "font-size"));
      let advance = 0;
      const runs: { font: number; literal: string }[] = [];
      for (const char of value) {
        const symbol = GREEK_GLYPHS[char];
        if (symbol) usesGreek = true;
        const font = symbol ? 3 : attr(tag, "font-weight") ? 2 : 1;
        const code = symbol?.[0] ?? (char.charCodeAt(0) < 0x7f && char.length === 1 ? char.charCodeAt(0) : WIN_ANSI[char] ?? (/^[\u00A0-ÿ]$/.test(char) ? char.charCodeAt(0) : 63));
        advance += (symbol?.[1] ?? (code >= 32 && code < 127 ? HELVETICA_WIDTHS[code - 32] : 556)) * size / 1000;
        const encoded = String.fromCharCode(code);
        const literal = symbol ? hex(code, 4) : code < 32 || code > 126 ? `\\${code.toString(8).padStart(3, "0")}` : /[\\()]/.test(encoded) ? `\\${encoded}` : encoded;
        if (runs.at(-1)?.font === font) runs[runs.length - 1].literal += literal;
        else runs.push({ font, literal });
      }
      const anchor = attr(tag, "text-anchor");
      const x = Number(attr(tag, "x")) - (anchor === "middle" ? advance / 2 : anchor === "end" ? advance : 0);
      ops.push(`BT ${rgb(attr(tag, "fill"))} rg ${n(x)} ${n(height - Number(attr(tag, "y")))} Td ${runs.map(run => `/F${run.font} ${size} Tf ${run.font === 3 ? `<${run.literal}>` : `(${run.literal})`} Tj`).join(" ")} ET`);
    }
  }
  const stream = ops.join("\n");
  const byteLength = (text: string): number => new TextEncoder().encode(text).length;
  const streamObject = (text: string, dictionary = ""): string => `<< /Length ${byteLength(text)} ${dictionary}>>\nstream\n${text}\nendstream`;
  const unicodeMap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /GelGreek def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${Object.keys(GREEK_GLYPHS).length} beginbfchar\n${Object.entries(GREEK_GLYPHS).map(([char, [code]]) => `<${hex(code, 4)}> <${hex(char.charCodeAt(0), 4)}>`).join("\n")}\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R /F2 5 0 R ${usesGreek ? "/F3 7 0 R " : ""}>> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    streamObject(stream),
    ...(usesGreek ? [
      "<< /Type /Font /Subtype /Type0 /BaseFont /MolBioGelGreek /Encoding /Identity-H /DescendantFonts [9 0 R] /ToUnicode 8 0 R >>",
      streamObject(unicodeMap),
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MolBioGelGreek /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 10 0 R /CIDToGIDMap /Identity /W [${Object.values(GREEK_GLYPHS).sort((a, b) => a[0] - b[0]).map(([code, width]) => `${code} [${width}]`).join(" ")}] >>`,
      "<< /Type /FontDescriptor /FontName /MolBioGelGreek /Flags 4 /FontBBox [-3 -210 804 768] /ItalicAngle 0 /Ascent 929 /Descent -236 /CapHeight 729 /StemV 80 /FontFile2 11 0 R >>",
      streamObject(GREEK_FONT_HEX, `/Filter [/ASCIIHexDecode /FlateDecode] /Length1 ${GREEK_FONT_LENGTH} `),
    ] : []),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const at = byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
