export const MOLBIO_PLUGIN_ID = "molbio";
export const LEGACY_MOLBIO_PLUGIN_ID = "obsidian-molbio";

export function getMolBioPlugin<T = unknown>(registry?: Record<string, T>): T | undefined {
  return registry?.[MOLBIO_PLUGIN_ID] ?? registry?.[LEGACY_MOLBIO_PLUGIN_ID];
}

export function resolveMolBioCommandId(
  registeredCommands: Record<string, unknown> | undefined,
  shortId: string,
): string {
  const current = `${MOLBIO_PLUGIN_ID}:${shortId}`;
  const legacy = `${LEGACY_MOLBIO_PLUGIN_ID}:${shortId}`;
  if (registeredCommands?.[current]) return current;
  if (registeredCommands?.[legacy]) return legacy;
  return Object.keys(registeredCommands ?? {}).find((id) => id === shortId || id.endsWith(`:${shortId}`)) ?? shortId;
}
