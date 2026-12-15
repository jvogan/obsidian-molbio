import type { App } from "obsidian";
import { computeVaultRevision } from "../vault-revision";
import { MAX_PINS_PER_FILE } from "../plasmid/translation-pins";
import { computeMsaCodons, type MsaConcreteTranslationFrame } from "./msa-translation-overlay";

export interface MsaLocalPin {
  row: number;
  frame: MsaConcreteTranslationFrame;
  /** Inclusive alignment columns, starting at 1. */
  start: number;
  end: number;
}

const subscribers = new WeakMap<App, Set<(key: string) => void>>();

/** Consensus and pasted rows have no underlying entry. Store just the coordinates
 * on this device, scoped to this vault, report, block and exact aligned inputs. */
export function localMsaTranslations(
  app: App, report: string, block: number, rows: readonly { name: string; sequence: string }[],
  consensus: string, onChange: () => void,
) {
  const key = "molbio.msa.pins." + computeVaultRevision(JSON.stringify([
    report, block, rows.map(row => [row.name, row.sequence]), consensus,
  ]));
  const listeners = subscribers.get(app) ?? new Set();
  subscribers.set(app, listeners);
  let cached: ReturnType<typeof project> | undefined;
  const listen = (changed: string) => {
    if (key !== changed) return;
    cached = undefined;
    onChange();
  };
  listeners.add(listen);
  const read = (forEdit = false): MsaLocalPin[] => {
    let stored: unknown;
    try { stored = app.loadLocalStorage?.(key); }
    catch {
      if (forEdit) throw new Error("Could not read the translations saved on this device.");
      return [];
    }
    if (!Array.isArray(stored)) return [];
    return stored.slice(0, MAX_PINS_PER_FILE).filter(pin =>
      Number.isInteger(pin?.row) && pin.row >= -1 && pin.row < rows.length
      && Number.isInteger(pin.start) && Number.isInteger(pin.end) && pin.start >= 1
      && pin.end <= consensus.length && pin.start <= pin.end && [1, 2, 3, -1, -2, -3].includes(pin.frame));
  };
  const same = (a: MsaLocalPin, b: MsaLocalPin) =>
    a.row === b.row && a.frame === b.frame && a.start === b.start && a.end === b.end;
  const save = (pins: MsaLocalPin[]) => {
    if (pins.length > MAX_PINS_PER_FILE) throw new Error("Remove a pinned translation from this alignment first.");
    app.saveLocalStorage(key, pins.length ? pins : null);
    for (const callback of listeners) callback(key);
  };
  function project() {
    const cache = new Map<string, ReturnType<typeof computeMsaCodons>>();
    return read().map(pin => {
      const sequence = pin.row === -1 ? consensus : rows[pin.row].sequence;
      const id = pin.row + ":" + pin.frame;
      const all = cache.get(id) ?? computeMsaCodons(sequence, pin.frame);
      cache.set(id, all);
      const codons = all.filter(codon => codon.start >= pin.start && codon.end <= pin.end);
      if (pin.frame < 0) codons.reverse();
      return { pin, frame: pin.frame, codons };
    });
  }
  return {
    entries() { return cached ??= project(); },
    add(additions: MsaLocalPin[]) {
      const pins = read(true);
      for (const pin of additions) if (!pins.some(other => same(pin, other))) pins.push(pin);
      save(pins);
    },
    remove(pin: MsaLocalPin) {
      save(read(true).filter(other => !same(pin, other)));
    },
    dispose() { listeners.delete(listen); },
  };
}
