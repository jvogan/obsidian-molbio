/**
 * blosum62.ts — BLOSUM62 substitution matrix for protein alignment.
 *
 * Source: NCBI canonical BLOSUM62 table (Henikoff & Henikoff, 1992).
 * ftp://ftp.ncbi.nih.gov/blast/matrices/BLOSUM62
 *
 * Standard 24-character alphabet:
 *   A  R  N  D  C  Q  E  G  H  I  L  K  M  F  P  S  T  W  Y  V  B  Z  X  *
 *
 * The matrix is symmetric: BLOSUM62[a][b] === BLOSUM62[b][a].
 * Values range from -4 to +11.
 *
 * B = Asn/Asp ambiguity (D or N)
 * Z = Gln/Glu ambiguity (E or Q)
 * X = any amino acid
 * * = stop codon
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type BlosumMatrix = Record<string, Record<string, number>>;

// ────────────────────────────────────────────────────────────────────────────
// Matrix data (row-major; all 24 standard BLOSUM62 amino acid codes)
// ────────────────────────────────────────────────────────────────────────────

const ALPHABET = ["A","R","N","D","C","Q","E","G","H","I","L","K","M","F","P","S","T","W","Y","V","B","Z","X","*"] as const;

// Flat upper-triangle + diagonal values in row order (576 entries for 24x24).
// Generated from the NCBI BLOSUM62 matrix.
const RAW: number[][] = [
  // A   R   N   D   C   Q   E   G   H   I   L   K   M   F   P   S   T   W   Y   V   B   Z   X   *
  [ 4, -1, -2, -2,  0, -1, -1,  0, -2, -1, -1, -1, -1, -2, -1,  1,  0, -3, -2,  0, -2, -1,  0, -4], // A
  [-1,  5,  0, -2, -3,  1,  0, -2,  0, -3, -2,  2, -1, -3, -2, -1, -1, -3, -2, -3, -1,  0, -1, -4], // R
  [-2,  0,  6,  1, -3,  0,  0,  0,  1, -3, -3,  0, -2, -3, -2,  1,  0, -4, -2, -3,  3,  0, -1, -4], // N
  [-2, -2,  1,  6, -3,  0,  2, -1, -1, -3, -4, -1, -3, -3, -1,  0, -1, -4, -3, -3,  4,  1, -1, -4], // D
  [ 0, -3, -3, -3,  9, -3, -4, -3, -3, -1, -1, -3, -1, -2, -3, -1, -1, -2, -2, -1, -3, -3, -2, -4], // C
  [-1,  1,  0,  0, -3,  5,  2, -2,  0, -3, -2,  1,  0, -3, -1,  0, -1, -2, -1, -2,  0,  3, -1, -4], // Q
  [-1,  0,  0,  2, -4,  2,  5, -2,  0, -3, -3,  1, -2, -3, -1,  0, -1, -3, -2, -2,  1,  4, -1, -4], // E
  [ 0, -2,  0, -1, -3, -2, -2,  6, -2, -4, -4, -2, -3, -3, -2,  0, -2, -2, -3, -3, -1, -2, -1, -4], // G
  [-2,  0,  1, -1, -3,  0,  0, -2,  8, -3, -3, -1, -2, -1, -2, -1, -2, -2,  2, -3,  0,  0, -1, -4], // H
  [-1, -3, -3, -3, -1, -3, -3, -4, -3,  4,  2, -3,  1,  0, -3, -2, -1, -3, -1,  3, -3, -3, -1, -4], // I
  [-1, -2, -3, -4, -1, -2, -3, -4, -3,  2,  4, -2,  2,  0, -3, -2, -1, -2, -1,  1, -4, -3, -1, -4], // L
  [-1,  2,  0, -1, -3,  1,  1, -2, -1, -3, -2,  5, -1, -3, -1,  0, -1, -3, -2, -2,  0,  1, -1, -4], // K
  [-1, -1, -2, -3, -1,  0, -2, -3, -2,  1,  2, -1,  5,  0, -2, -1, -1, -1, -1,  1, -3, -1, -1, -4], // M
  [-2, -3, -3, -3, -2, -3, -3, -3, -1,  0,  0, -3,  0,  6, -4, -2, -2,  1,  3, -1, -3, -3, -1, -4], // F
  [-1, -2, -2, -1, -3, -1, -1, -2, -2, -3, -3, -1, -2, -4,  7, -1, -1, -4, -3, -2, -2, -1, -2, -4], // P
  [ 1, -1,  1,  0, -1,  0,  0,  0, -1, -2, -2,  0, -1, -2, -1,  4,  1, -3, -2, -2,  0,  0,  0, -4], // S
  [ 0, -1,  0, -1, -1, -1, -1, -2, -2, -1, -1, -1, -1, -2, -1,  1,  5, -2, -2,  0, -1, -1,  0, -4], // T
  [-3, -3, -4, -4, -2, -2, -3, -2, -2, -3, -2, -3, -1,  1, -4, -3, -2, 11,  2, -3, -4, -3, -2, -4], // W
  [-2, -2, -2, -3, -2, -1, -2, -3,  2, -1, -1, -2, -1,  3, -3, -2, -2,  2,  7, -1, -3, -2, -1, -4], // Y
  [ 0, -3, -3, -3, -1, -2, -2, -3, -3,  3,  1, -2,  1, -1, -2, -2,  0, -3, -1,  4, -3, -2, -1, -4], // V
  [-2, -1,  3,  4, -3,  0,  1, -1,  0, -3, -4,  0, -3, -3, -2,  0, -1, -4, -3, -3,  4,  1, -1, -4], // B
  [-1,  0,  0,  1, -3,  3,  4, -2,  0, -3, -3,  1, -1, -3, -1,  0, -1, -3, -2, -2,  1,  4, -1, -4], // Z
  [ 0, -1, -1, -1, -2, -1, -1, -1, -1, -1, -1, -1, -1, -1, -2,  0,  0, -2, -1, -1, -1, -1, -1, -4], // X
  [-4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4, -4,  1], // *
];

// ────────────────────────────────────────────────────────────────────────────
// Build and export the matrix
// ────────────────────────────────────────────────────────────────────────────

function buildMatrix(): BlosumMatrix {
  const matrix: BlosumMatrix = {};
  for (let i = 0; i < ALPHABET.length; i++) {
    const aa = ALPHABET[i];
    matrix[aa] = {};
    for (let j = 0; j < ALPHABET.length; j++) {
      matrix[aa][ALPHABET[j]] = RAW[i][j];
    }
  }
  return matrix;
}

export const BLOSUM62: BlosumMatrix = buildMatrix();

// ────────────────────────────────────────────────────────────────────────────
// Public helper
// ────────────────────────────────────────────────────────────────────────────

/**
 * Returns the BLOSUM62 substitution score for an amino acid pair (a, b).
 *
 * Both characters are uppercased before lookup.
 * - If both are in the matrix, returns the matrix value.
 * - If either is unknown (not in the 24-character alphabet), returns -1.
 *
 * @param a - Single-letter amino acid code (case-insensitive).
 * @param b - Single-letter amino acid code (case-insensitive).
 */
export function blosum62Score(a: string, b: string): number {
  const au = a.toUpperCase();
  const bu = b.toUpperCase();
  const row = BLOSUM62[au];
  if (row === undefined) return -1;
  const val = row[bu];
  if (val === undefined) return -1;
  return val;
}
