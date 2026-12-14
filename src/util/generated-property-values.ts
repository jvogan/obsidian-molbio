/** Hidden note metadata used to remember the last values written by MolBio. */
export const GENERATED_PROPERTY_VALUES_KEY = "molbio-generated-property-values";
/** Marker metadata that means the value (or its deletion) belongs to the user. */
const USER_OWNED_PROPERTY_MARKER = { __molbioUserOwned: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/**
 * Return the property write and ownership marker update for a generated value.
 * A changed or deleted marked property is flipped to a durable user-owned
 * marker; an unmarked value remains owned by the note author.
 */
export function generatedPropertyUpdate(
  frontmatter: Record<string, unknown>,
  key: string,
  value: unknown,
  internalMetadata?: Record<string, unknown> | null,
  userFacingAlias?: string,
): Record<string, unknown> | null {
  const rawGenerated = internalMetadata && Object.prototype.hasOwnProperty.call(internalMetadata, GENERATED_PROPERTY_VALUES_KEY)
    ? internalMetadata[GENERATED_PROPERTY_VALUES_KEY]
    : frontmatter[GENERATED_PROPERTY_VALUES_KEY];
  const generated = isRecord(rawGenerated) ? rawGenerated : {};
  const hasAliasValue = !!userFacingAlias && Object.prototype.hasOwnProperty.call(frontmatter, userFacingAlias);
  const hasFrontmatterValue = Object.prototype.hasOwnProperty.call(frontmatter, key);
  const hasInternalValue = internalMetadata != null && Object.prototype.hasOwnProperty.call(internalMetadata, key);
  const hasValue = hasAliasValue || hasFrontmatterValue || (!userFacingAlias && hasInternalValue);
  const currentValue = hasAliasValue
    ? frontmatter[userFacingAlias!]
    : hasFrontmatterValue ? frontmatter[key] : userFacingAlias ? undefined : internalMetadata?.[key];
  const generatedKey = userFacingAlias && Object.prototype.hasOwnProperty.call(generated, userFacingAlias)
    ? userFacingAlias
    : key;
  const hasGeneratedValue = Object.prototype.hasOwnProperty.call(generated, generatedKey);
  const generatedValue = generated[generatedKey];
  const stillGenerated = hasValue && hasGeneratedValue && sameValue(currentValue, generatedValue);
  if (hasGeneratedValue && sameValue(generatedValue, USER_OWNED_PROPERTY_MARKER)) return null;
  if (hasGeneratedValue && !stillGenerated) {
    const ownedMarkers = { ...generated, [key]: USER_OWNED_PROPERTY_MARKER };
    if (userFacingAlias) ownedMarkers[userFacingAlias] = USER_OWNED_PROPERTY_MARKER;
    return {
      [GENERATED_PROPERTY_VALUES_KEY]: ownedMarkers,
    };
  }
  if (hasValue && !stillGenerated) return null;
  if (stillGenerated && sameValue(currentValue, value)) return null;
  if ((Object.prototype.hasOwnProperty.call(frontmatter, GENERATED_PROPERTY_VALUES_KEY)
    || Object.prototype.hasOwnProperty.call(internalMetadata ?? {}, GENERATED_PROPERTY_VALUES_KEY)) && !isRecord(rawGenerated)) {
    return null;
  }
  return {
    [key]: value,
    [GENERATED_PROPERTY_VALUES_KEY]: { ...generated, [key]: value },
  };
}
