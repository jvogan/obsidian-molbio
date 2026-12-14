import { plasmidFeatureCount } from "../plasmid/display-features";
import { isMultipartImportWarning, type GenBankArchive } from "../plasmid/genbank-archive";
import { genBankSaveName } from "../plasmid/genbank";
import {
  GENBANK_UNVERIFIED_NOTICE,
  genBankClaimRequiresRecheck,
  genBankQualifiersFromNotes,
  sanitizeRetainedGenBankTranslation,
  unsupportedGenBankCdsQualifier,
} from "../plasmid/genbank-qualifiers";
import { activeMultipartFeatures, translateMultipartFeature } from "../plasmid/multipart";
import type { Plasmid } from "../plasmid/types";
import { canonicalizeWorkbenchPlasmidSequence } from "../plasmid/workbench-note";

export function isSequenceAccession(name: string): boolean {
  return /^(?:[A-Z]{1,6}_?\d{5,}|[A-Z]{1,3}_\d+)(?:\.\d+)?$/i.test(name);
}

export function hasReadableGenBankLocus(plasmid: Plasmid): boolean {
  const locus = plasmid.genbank?.locus ?? plasmid.name;
  return /\p{L}/u.test(locus) && !isSequenceAccession(locus)
    && !/^SYN[A-Z0-9_.-]*\d[A-Z0-9_.-]*$/.test(locus)
    && locus !== plasmid.genbank?.accession;
}

export function genBankImportName(source: string, plasmid: Plasmid): string {
  return hasReadableGenBankLocus(plasmid) ? plasmid.name : genBankSaveName(source, plasmid.name);
}

export function genBankImportAliases(plasmid: Plasmid, savedName: string): string[] {
  return [plasmid.genbank?.locus ?? plasmid.name, plasmid.name, savedName];
}

export function prepareGenBankImport(plasmid: Plasmid, warnings: readonly string[]) {
  const canonical = canonicalizeWorkbenchPlasmidSequence(plasmid, "GenBank sequence");
  const importWarnings = [...warnings];
  if (!plasmid.sequence && !warnings.some(warning => warning.startsWith("ORIGIN ") || warning.startsWith("No ORIGIN "))) {
    importWarnings.push("The record has no sequence, so sequence-dependent tools are unavailable.");
  }
  for (const feature of canonical.plasmid.features) {
    if (feature.type?.toLowerCase() !== "cds") continue;
    const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
    // The parser already reports unterminated qualifiers.
    if (unsupported?.malformed) continue;
    const checked = genBankClaimRequiresRecheck(feature) ? sanitizeRetainedGenBankTranslation(canonical.plasmid, feature) : feature;
    const removalPrefix = "Retained GenBank /translation removed: ";
    const notes = checked.notes?.split("\n") ?? [];
    const removedTranslation = notes.find(note => note.startsWith(removalPrefix));
    if (removedTranslation) {
      importWarnings.push(`“${feature.name}” keeps its imported protein translation for reference only because ${removedTranslation.slice(removalPrefix.length)}`);
    } else if (unsupported) {
      const retained = notes.includes(GENBANK_UNVERIFIED_NOTICE)
        && genBankQualifiersFromNotes(checked.notes).some(([key]) => key.toLowerCase() === "translation");
      importWarnings.push(`MolBio cannot calculate a protein for “${feature.name}” because it cannot apply the /${unsupported.key} qualifier${retained ? ", and the supplied protein translation is kept for reference only" : ""}.`);
    } else if (notes.includes(GENBANK_UNVERIFIED_NOTICE)) {
      importWarnings.push(`“${feature.name}” keeps its imported protein translation as unverified because MolBio cannot check its coding rules.`);
    }
  }
  for (const feature of activeMultipartFeatures(canonical.plasmid)) {
    if (feature.key.toLowerCase() !== "cds"
      || !feature.qualifiers.some(([key, value]) => key.toLowerCase() === "translation" && value.trim())) continue;
    if (!translateMultipartFeature(canonical.plasmid, feature).ok) {
      importWarnings.push(`“${feature.name}” keeps its supplied protein translation for reference only because MolBio could not verify it.`);
    }
  }
  return { ...canonical, importWarnings };
}

export function genBankImportFeatureCount(plasmid: Plasmid): number {
  return plasmidFeatureCount(plasmid) + activeMultipartFeatures(plasmid).length;
}

export function genBankImportDisclosures(plasmid: Plasmid, source: string, warnings: readonly string[], archive?: GenBankArchive): string[] {
  const disclosures: string[] = [];
  if (plasmidFeatureCount(plasmid) < plasmid.features.length) {
    disclosures.push("Whole-record source retained as metadata.");
  }
  if (archive) {
    const joined = activeMultipartFeatures(plasmid).length;
    const missingSequence = warnings.filter(warning => isMultipartImportWarning(warning)
      && warning.endsWith("No validated sequence is available; original retained in the archive.")).length;
    const omitted = archive.unrenderedCount - joined - missingSequence;
    if (joined) {
      disclosures.push(joined === 1
        ? "1 joined feature is read-only because its segments depend on this sequence and topology."
        : `${joined.toLocaleString()} joined features are read-only because their segments depend on this sequence and topology.`);
    }
    if (missingSequence) {
      disclosures.push(missingSequence === 1
        ? "1 joined feature is kept only in the original import because no validated sequence is available."
        : `${missingSequence.toLocaleString()} joined features are kept only in the original import because no validated sequence is available.`);
    }
    if (omitted > 0) {
      disclosures.push(omitted === 1
        ? "1 feature with an unsupported location is kept only in the original import because MolBio could not safely place it on the map."
        : `${omitted.toLocaleString()} features with unsupported locations are kept only in the original import because MolBio could not safely place them on the map.`);
    }
  }
  const record = source.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").split(/^LOCUS/m, 2)[1];
  const header = record?.split(/^(?:FEATURES|ORIGIN|CONTIG|\/\/)/m, 1)[0] ?? "";
  const references = /^REFERENCE\s/m.test(header);
  const comments = /^COMMENT\s/m.test(header);
  const fields = references && comments ? "References and comments" : references ? "References" : comments ? "Comments" : "";
  if (!archive) {
    disclosures.push(fields
      ? `Keep a separate copy of the original GenBank record to preserve the ${fields.toLowerCase()} omitted from this note.`
      : "This note omits the original GenBank record, so keep a separate copy if you need it.");
  } else if (fields) {
    disclosures.push(`${fields} are kept in the original import because plasmid notes have no fields for them.`);
  }
  return disclosures;
}

export function genBankImportWarningLines(warnings: readonly string[], archive?: GenBankArchive): string[] {
  return warnings
    .filter(warning => !archive || !isMultipartImportWarning(warning))
    .map(warning => {
      const [message, pointer] = warning.split(/\r?\n/, 2);
      const location = pointer?.match(/^Line (\d+), column (\d+):$/);
      return location ? `${message.replace(/\.$/, "")} (line ${location[1]}, column ${location[2]}).` : message;
    });
}
