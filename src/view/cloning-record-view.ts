import { readCloningNoteMetadata } from "../cloning-note-metadata";
import type { Plasmid } from "../plasmid/types";
import { colorVarForFeature } from "../plasmid/colors";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import type { SchemeItem, SchemeLink, SchemePresentation } from "./scheme-visual";

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function validCoord(value: unknown, limit: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= limit
    ? value
    : undefined;
}

function parseSavedJunctions(raw: unknown, itemCount: number): SchemeLink[] {
  if (!Array.isArray(raw) || itemCount < 2) return [];
  const links: SchemeLink[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const j = entry as Record<string, unknown>;
    const from = typeof j.from === "number" && Number.isSafeInteger(j.from) ? j.from : -1;
    const to = typeof j.to === "number" && Number.isSafeInteger(j.to) ? j.to : -1;
    if (from < 0 || from >= itemCount || to < 0 || to >= itemCount) continue;

    if (j.kind === "overlap" || typeof j.overlapLength === "number") {
      const overlap = cleanString(j.overlap);
      const overlapLen = typeof j.overlapLength === "number" && j.overlapLength > 0
        ? j.overlapLength
        : (overlap ? overlap.length : 0);
      const tm = typeof j.tm === "number" && Number.isFinite(j.tm) ? j.tm : undefined;
      const tmSuffix = tm !== undefined ? ` · ${tm.toFixed(1)} °C` : "";
      const label = cleanString(j.label) ?? (overlapLen > 0 ? `${overlapLen} bp${tmSuffix}` : "No overlap");
      const status: SchemeLink["status"] = j.ok === false ? "warning" : j.ok === true ? "reported" : "unknown";
      const reason = cleanString(j.reason)
        ?? (overlap ? `Overlap sequence: 5′-${overlap}-3′` : undefined);
      links.push({
        from,
        to,
        status,
        kind: "overlap",
        label,
        ...(reason ? { reason } : {}),
      });
      continue;
    }

    if (j.kind === "restriction" || j.enzyme3 !== undefined || j.enzyme5 !== undefined) {
      const e3 = cleanString(j.enzyme3) ?? "blunt";
      const e5 = cleanString(j.enzyme5) ?? "blunt";
      const type = cleanString(j.type);
      const lostSite = cleanString(j.lostSite);
      const label = cleanString(j.label) ?? (
        type === "incompatible"
          ? `${e3} ≠ ${e5}`
          : lostSite
          ? `${e3} / ${e5} (hybrid)`
          : type === "blunt"
          ? "Blunt"
          : e3 === e5
          ? e3
          : `${e3} / ${e5}`
      );
      const status: SchemeLink["status"] = j.ok === false || type === "incompatible" || Boolean(lostSite)
        ? "warning"
        : "reported";
      const reason = cleanString(j.reason)
        ?? (lostSite
          ? `Neither ${e3} nor ${e5} cuts the joined site (${lostSite}).`
          : (type === "blunt" && j.ok === false
            ? "Both junctions are blunt — ligation is non-directional."
            : undefined));
      links.push({
        from,
        to,
        status,
        kind: "restriction",
        upstreamEnd: e3,
        downstreamEnd: e5,
        label,
        ...(reason ? { reason } : {}),
      });
      continue;
    }

    const status: SchemeLink["status"] = j.ok === true ? "reported" : j.ok === false ? "warning" : "unknown";
    const upstreamEnd = cleanString(j.upstreamEnd);
    const downstreamEnd = cleanString(j.downstreamEnd);
    const label = cleanString(j.label);
    const reason = cleanString(j.reason);
    const kind = j.kind === "overhang" || j.kind === "recombination" ? j.kind : undefined;
    links.push({
      from,
      to,
      status,
      ...(kind ? { kind } : {}),
      ...(upstreamEnd ? { upstreamEnd } : {}),
      ...(downstreamEnd ? { downstreamEnd } : {}),
      ...(label ? { label } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  return links;
}

function deriveOverhangLinks(items: readonly SchemeItem[], topology: Plasmid["topology"]): SchemeLink[] {
  if (items.length < 2) return [];
  const hasAnyOverhang = items.some((item) => Boolean(item.ends?.fivePrime || item.ends?.threePrime));
  if (!hasAnyOverhang) return [];
  const count = topology === "circular" ? items.length : items.length - 1;
  const links: SchemeLink[] = [];
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % items.length;
    const up = items[i].ends?.threePrime?.toUpperCase();
    const down = items[next].ends?.fivePrime?.toUpperCase();
    if (!up && !down) continue;
    if (up && down && up === down) {
      links.push({
        from: i,
        to: next,
        status: "reported",
        kind: "overhang",
        label: up,
        upstreamEnd: up,
        downstreamEnd: down,
      });
    } else if (up && down && up !== down) {
      links.push({
        from: i,
        to: next,
        status: "warning",
        kind: "overhang",
        label: `${up} ≠ ${down}`,
        upstreamEnd: up,
        downstreamEnd: down,
        reason: `Recorded 3′ overhang ${up} does not match 5′ overhang ${down}.`,
      });
    } else {
      links.push({
        from: i,
        to: next,
        status: "unknown",
        kind: "overhang",
        label: up ?? down,
        ...(up ? { upstreamEnd: up } : {}),
        ...(down ? { downstreamEnd: down } : {}),
      });
    }
  }
  return links;
}

/** Read recorded cloning parts and junctions when present, or fall back to
 *  a feature overview of the plasmid without fabricating assembly evidence. */
export function cloningRecordView(source: string, plasmid: Plasmid): SchemePresentation {
  const record = readCloningNoteMetadata(source, parseSourceFrontmatter(source).frontmatter);
  const stored = record["assembly-parts"];
  if (Array.isArray(stored) && stored.length) {
    const items: SchemeItem[] = stored.map((value, index) => {
      const part = value && typeof value === "object" ? value as Record<string, unknown> : {};
      const id = cleanString(part.id);
      const strand = part.strand === 1 || part.strand === -1
        ? part.strand
        : (part.sourceStrand === 1 || part.sourceStrand === -1 ? part.sourceStrand : undefined);
      const fivePrime = cleanString(part.fivePrime);
      const threePrime = cleanString(part.threePrime);
      const start = validCoord(part.productStart, plasmid.length);
      const end = validCoord(part.productEnd, plasmid.length);
      const hasRange = start !== undefined && end !== undefined;
      return {
        ...(id ? { id } : {}),
        name: cleanString(part.name) ?? "Part " + (index + 1),
        kind: typeof part.role === "string" ? part.role : "",
        length: typeof part.length === "number" && Number.isSafeInteger(part.length) && part.length > 0 ? part.length : undefined,
        ...(strand !== undefined ? { strand } : {}),
        ...(hasRange ? { start, end, range: `${start.toLocaleString()}–${end.toLocaleString()}` } : {}),
        ...((fivePrime || threePrime) ? { ends: { ...(fivePrime ? { fivePrime } : {}), ...(threePrime ? { threePrime } : {}) } } : {}),
      };
    });
    const savedLinks = parseSavedJunctions(record["assembly-junctions"], items.length);
    const links = savedLinks.length > 0 ? savedLinks : deriveOverhangLinks(items, plasmid.topology);
    const system = cleanString(record["assembly-system"]) ?? cleanString(record["molbio-operation"]);
    const summary = [
      system,
      plasmid.length > 0 ? `${plasmid.length.toLocaleString()} bp` : "",
      plasmid.topology,
    ].filter(Boolean).join(" · ");
    return {
      source: "Recorded parts",
      topology: plasmid.topology,
      ...(summary ? { summary } : {}),
      items,
      links,
    };
  }
  // Each feature keeps its position in the record while the list is sorted by start, so its
  // automatic colour follows the record's order without searching the list again per feature.
  const items: SchemeItem[] = plasmid.features
    .map((feature, index) => ({ feature, index }))
    .sort((a, b) => a.feature.start - b.feature.start)
    .map(({ feature, index }) => {
      const rawLength = feature.end - feature.start + 1 + (feature.end < feature.start ? plasmid.length : 0);
      return {
        ...(feature.id ? { id: feature.id } : {}),
        name: feature.name,
        kind: feature.type,
        strand: feature.strand,
        start: feature.start,
        end: feature.end,
        color: feature.color ?? `var(${colorVarForFeature(index)})`,
        range: feature.start.toLocaleString() + "–" + feature.end.toLocaleString(),
        length: rawLength > 0 ? rawLength : undefined,
      };
    });
  return {
    source: "Feature overview",
    topology: plasmid.topology,
    summary: plasmid.length > 0 ? `${plasmid.length.toLocaleString()} bp · ${plasmid.topology}` : plasmid.topology,
    items,
    links: [],
  };
}
