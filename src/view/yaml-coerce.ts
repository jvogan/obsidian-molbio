/**
 * yaml-coerce.ts — type-safe YAML field coercion helpers.
 *
 * Codeblock YAML is `unknown` at the field level. A user who supplies a list
 * or mapping where a scalar is expected would previously produce an
 * "[object Object]" leak into error messages via `String(value)`.
 * `coerceStringField` catches that case and returns a typed error instead.
 */

export type CoerceResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

/**
 * Coerce a YAML field that should be a string.
 *
 * - `string`  → trimmed value (ok)
 * - `null` / `undefined` → typed error ("field is required")
 * - `array` / `object` / other → typed error ("must be a string (got <type>)")
 */
export function coerceStringField(
  yamlField: unknown,
  fieldName: string,
  blockKind: string,
): CoerceResult {
  if (typeof yamlField === "string") {
    return { ok: true, value: yamlField.trim() };
  }
  if (yamlField == null) {
    return { ok: false, error: `${blockKind} block field "${fieldName}" is required` };
  }
  const typeName = Array.isArray(yamlField)
    ? "list"
    : typeof yamlField === "object"
    ? "mapping"
    : typeof yamlField;
  return {
    ok: false,
    error: `${blockKind} block field "${fieldName}" must be a string (got ${typeName})`,
  };
}
