/*!
 * Scalar CRISPRater implementation compatible with crisprScore 1.14.0.
 * Source: https://github.com/bioc/crisprScore/blob/RELEASE_3_22/R/getCrispraterScores.R
 * This follows the package's scalar calculation, including its 11-base GC
 * window divided by 10. It is not a claim of exact equivalence to the paper.
 * It returns the raw model score, without a clamp, probability or rescaling.
 *
 * Copyright (c) 2022, Genentech, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
export function scoreCrisprater(spacer: string): number {
  if (typeof spacer !== "string" || !/^[ACGT]{20}$/i.test(spacer)) {
    throw new Error("CRISPRater requires exactly 20 unambiguous DNA bases (A, C, G, T).");
  }
  const s = spacer.toUpperCase();
  const gc = [...s.slice(3, 14)].filter((base) => base === "G" || base === "C").length / 10;
  const is = (index: number, bases: string) => bases.includes(s[index - 1]) ? 1 : 0;
  return 0.6505037 + 0.14177385 * gc
    + 0.06966514 * is(20, "G") + 0.04216254 * is(3, "TA")
    + 0.03303432 * is(12, "GA") + 0.02355430 * is(6, "G")
    - 0.04746424 * is(4, "TA") - 0.04878001 * is(18, "GA")
    - 0.06981921 * is(5, "CA") - 0.07087756 * is(14, "G")
    - 0.08160700 * is(15, "A");
}
