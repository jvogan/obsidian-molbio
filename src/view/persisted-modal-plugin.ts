/**
 * persisted-modal-plugin.ts — Shared generic for modals that persist
 * user-curated state per-vault. Used by many modals.
 *
 * Each modal declares its own settings key + state shape:
 *
 *   interface FooModalPlugin extends PersistedModalPlugin<"fooState", PersistedFooState> {}
 *
 * The modal then takes `plugin?: FooModalPlugin | null` and saves/loads
 * state through `plugin.settings.fooState` + `plugin.saveSettings()`.
 *
 * The notebook-graph, ppi/construct-deps, and
 * connections-center modals follow the same pattern with
 * locally-redeclared interfaces. New persistence work imports
 * this generic instead.
 */

export interface PersistedModalPlugin<K extends string, V> {
  settings: { [key in K]?: V };
  saveSettings(): Promise<void>;
}
