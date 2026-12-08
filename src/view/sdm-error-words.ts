/**
 * Words for the mutagenesis dialog's own error line.
 *
 * The engine words its refusals with the name of a parameter, a bracketed range or a template check, and the
 * HTTP bridge and MCP forward that text unchanged, so the engine keeps it. The dialog says the same thing in
 * plain words, here, from the engine's result. A message with no rule is shown as it was written.
 */
const RULES: [RegExp, (m: RegExpExecArray) => string][] = [
  [/^newBase "([A-Za-z])" is the same as the existing base "[A-Za-z]" at position (\d+)\.$/, (m) => `The new base ${m[1].toUpperCase()} is the same as the base at position ${m[2]}.`],
  [/^(position|start|end) \(([^)]*)\) is out of range \[1, (\d+)\]\.$/, (m) => `The ${m[1]} ${m[2]} is outside this plasmid. Use a whole number from 1 to ${Number(m[3]).toLocaleString()}.`],
  [/^Insertion sequence must not be empty\.$/, () => "Enter the bases to insert."],
  [/^Insertion length (\d+) exceeds maximum of (\d+) bp for SDM\.$/, (m) => `This insertion is ${m[1]} bp. Insertions can be up to ${m[2]} bp.`],
  [/^Insertion ".*" must contain only resolved A\/C\/G\/T bases\.$/, () => "Insertions can use only A, C, G, and T."],
  [/^Deletion length (\d+) exceeds maximum of (\d+) bp for SDM\.$/, (m) => `This deletion is ${m[1]} bp. Deletions can be up to ${m[2]} bp.`],
  [/^A linear template cannot delete across the origin.*$/, () => "This plasmid is linear, so the end must be at or after the start."],
  [/^Circular template has only (\d+) non-deleted bases.*$/, (m) => `Only ${m[1]} bp would remain, too few to anchor the primers.`],
  [/^Circular template is too short .*\(minimum (\d+) bp\)\.$/, (m) => `This plasmid is too short for primer arms around the change (it needs at least ${m[1]} bp).`],
  [/^Template is too short \((\d+) bp\)\. SDM requires at least (\d+) bp\.$/, (m) => `This plasmid is ${m[1]} bp. Mutagenesis primers need at least ${m[2]} bp of sequence.`],
  [/^SDM requires a fully resolved A\/C\/G\/T template; found "(.)" at position (\d+)\.$/, (m) => `The sequence has an unresolved base (${m[1]}) at position ${m[2]}. Fix it in the note, then design again.`],
  [/^No sequence attached to this plasmid\.$/, () => "This plasmid has no sequence to design from."],
  [/^(?:Replacement|The requested) codon is already present\.$/, () => "The codon already reads that way. Enter a different codon or amino acid."],
  [/^Residue is outside the selected CDS or its reading frame is invalid\.$/, () => "That residue is outside the chosen CDS."],
  [/^Expected (.)(\d+) at this CDS position\.$/, (m) => `Residue ${m[2]} of this CDS is ${m[1]}, so the change must start with ${m[1]}${m[2]}.`],
  [/^No alternative codon encodes the requested amino acid at this CDS position\.$/, () => "No other codon at this residue codes for that amino acid."],
  [/^Enter a DNA codon \(for example AGA\) or an amino acid change \(for example K12R\)\.$/, () => "Enter a codon (AGA) or an amino acid change (K12R)."],
];

export function sdmErrorWords(message: string): string {
  for (const [pattern, words] of RULES) {
    const match = pattern.exec(message);
    if (match) return words(match);
  }
  return message;
}
