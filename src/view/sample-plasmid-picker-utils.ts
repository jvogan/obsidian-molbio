/**
 * sample-plasmid-picker-utils.ts — pure helpers for the sample-plasmid
 * picker, kept free of any Obsidian import so they can be unit-tested
 * directly under the `--experimental-strip-types` runner (mirrors the
 * gibson-utils.ts pattern).
 */

/**
 * Recognize sample markers so the picker can consider notes that were moved
 * or renamed. A marker identifies a candidate, whose saved plasmid is then
 * compared against the reference by the picker.
 *
 * Two creation flows seed samples and stamp different frontmatter, so both are
 * recognized:
 *   - the picker (SamplePlasmidPickerModal#onChooseItem) writes
 *     `molbio_id: <id>` plus the `sample` tag (older picker notes used
 *     `molbio-id`);
 *   - the welcome / "create sample" flow (plasmid-view#createSamplePlasmid)
 *     writes a random underscore `molbio_id` plus `molbio-operation` /
 *     `source: molbio-sample-plasmid` (a stable slug of "MolBio sample
 *     plasmid" via workbench-note#operationKey) and tags [plasmid, created],
 *     with no `molbio-id: <id>` and no `sample` tag.
 *
 * Returning false means the note carries none of these markers.
 */
export function sampleNoteMatchesId(
  fm: Record<string, unknown> | undefined | null,
  sampleId: string,
): boolean {
  if (!fm) return false;
  // Picker signature: exact canonical id, with the legacy alias accepted.
  const id = typeof fm.molbio_id === "string" ? fm.molbio_id : fm["molbio-id"];
  if (typeof id === "string" && id === sampleId) {
    return true;
  }
  // Welcome / "create sample" signature: the sample-plasmid provenance
  // marker. Either key alone is sufficient; both resolve to the same slug.
  if (
    fm["molbio-operation"] === "molbio-sample-plasmid"
    || fm.source === "molbio-sample-plasmid"
  ) {
    return true;
  }
  // Tag fallback: notes tagged `sample` (covers older notes that pre-date
  // the molbio-id key). Tags come back as an array OR a comma/space-
  // separated string (Obsidian's frontmatter parser is loose), so normalize.
  const tagsRaw = fm.tags;
  const tags = new Set<string>();
  if (Array.isArray(tagsRaw)) {
    for (const t of tagsRaw) {
      if (typeof t === "string") tags.add(t.replace(/^#/, "").toLowerCase());
    }
  } else if (typeof tagsRaw === "string") {
    for (const t of tagsRaw.split(/[,\s]+/)) {
      if (t) tags.add(t.replace(/^#/, "").toLowerCase());
    }
  }
  return tags.has("sample");
}
