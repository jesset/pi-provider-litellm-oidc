import type { ProviderHeaders } from "@earendil-works/pi-ai";

export function mergeRequestHeaders(...sources: (ProviderHeaders | undefined)[]): Record<string, string> {
  const merged = new Map<string, [string, string]>();
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      const normalizedName = name.toLowerCase();
      merged.delete(normalizedName);
      if (value !== null) merged.set(normalizedName, [name, value]);
    }
  }
  return Object.fromEntries(merged.values());
}
