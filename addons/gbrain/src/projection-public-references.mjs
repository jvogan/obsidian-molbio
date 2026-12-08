import { markdownPlainText } from "./markdown-plain-text.mjs";
import { linkLabelKey, privateProseOccurs, publicReferenceRanges } from "./private-prose.mjs";

/** A page's reference exemption depends on the span, not the matcher hit. */
export function createPublicReferenceCheck(readSourceTexts, privateLinks) {
  if (!privateLinks.size) return () => false;
  const checked = new Map();
  let sources;
  return (term) => {
    if (checked.has(term)) return checked.get(term);
    sources ??= readSourceTexts().map((source) => indexSourceReferences(source, privateLinks));
    const result = sources.some(({ text, hasReferences }) => hasReferences && privateProseOccurs(text, term))
      && !sources.some(({ occursOutsideReferences }) => occursOutsideReferences(term));
    checked.set(term, result);
    return result;
  };
}

function indexSourceReferences(source, privateLinks) {
  const plain = markdownPlainText(source, { mapped: false });
  const { text } = plain;
  const references = publicReferenceRanges(plain, privateLinks);
  if (!references.length) return { text, hasReferences: false, occursOutsideReferences: (term) => privateProseOccurs(text, term) };

  // At each UTF-16 position, record the furthest end of a reference that
  // starts at or before it. One pass over ranges and text gives O(1)
  // containment checks, including nested/overlapping ranges. Do not merge
  // adjacent ranges: a span crossing two separate labels is still private.
  const ends = new Uint32Array(text.length + 1);
  for (const { start, end } of references) ends[start] = Math.max(ends[start], end);
  for (let index = 1; index < ends.length; index++) ends[index] = Math.max(ends[index], ends[index - 1]);
  return {
    text,
    hasReferences: true,
    occursOutsideReferences(term) {
      // Match insidePublicReference's trailing-punctuation allowance.
      const width = linkLabelKey(term).length;
      for (let start = text.indexOf(term); start >= 0; start = text.indexOf(term, start + 1)) {
        if (ends[start] > 0 && start + width <= ends[start]) continue;
        // Reuse the shared whole-word rule with its one-code-unit context;
        // never rescan the complete note for each occurrence.
        if (privateProseOccurs(text.slice(Math.max(0, start - 1), start + term.length + 1), term)) return true;
      }
      return false;
    },
  };
}
