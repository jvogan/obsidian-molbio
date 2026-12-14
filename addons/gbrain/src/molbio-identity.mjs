/** Shared source-backed identity vocabulary for builders, Share and GBrain. */
export const MOLBIO_PRIMARY_ID_FIELD = "molbio_id";
export const MOLBIO_ID_FIELDS = Object.freeze(["molbio-id", MOLBIO_PRIMARY_ID_FIELD, "id", "part-id", "plate-id"]);

export function molbioIdValue(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function readMolBioId(metadata) {
  for (const field of MOLBIO_ID_FIELDS) {
    const id = molbioIdValue(metadata?.[field]);
    if (id !== null) return id;
  }
  return null;
}
