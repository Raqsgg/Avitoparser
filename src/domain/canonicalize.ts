import type { PlatformId } from "./types.js";

const PLATFORM_HOSTS: ReadonlyArray<{ platform: PlatformId; hosts: readonly string[] }> = [
  { platform: "avito", hosts: ["avito.ru", "www.avito.ru", "m.avito.ru"] },
  { platform: "cian", hosts: ["cian.ru", "www.cian.ru"] },
  { platform: "autoru", hosts: ["auto.ru", "www.auto.ru"] },
  { platform: "youla", hosts: ["youla.ru", "www.youla.ru"] },
];

const VOLATILE_PARAMS = new Set(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid"]);

export function detectPlatformFromUrl(rawUrl: string): PlatformId | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  for (const entry of PLATFORM_HOSTS) {
    if (entry.hosts.includes(host) || entry.hosts.some((h) => host.endsWith(`.${h}`))) {
      return entry.platform;
    }
  }
  return null;
}

/**
 * Produces a deterministic canonical URL so multiple users watching the exact same search
 * share a single scrape execution.
 */
export function canonicalizeSearchUrl(rawUrl: string): { platform: PlatformId; canonicalUrl: string } {
  const parsed = new URL(rawUrl.trim());
  const platform = detectPlatformFromUrl(parsed.href);
  if (!platform) {
    throw new Error(`Unsupported or non-HTTPS search URL: ${rawUrl}`);
  }

  // Normalize mobile subdomains for shared deduplication.
  if (platform === "avito" && parsed.hostname === "m.avito.ru") {
    parsed.hostname = "www.avito.ru";
  } else if (!parsed.hostname.startsWith("www.") && (platform === "avito" || platform === "cian" || platform === "youla")) {
    parsed.hostname = `www.${parsed.hostname}`;
  }

  parsed.hash = "";
  const sortedEntries = [...parsed.searchParams.entries()]
    .filter(([key]) => !VOLATILE_PARAMS.has(key.toLowerCase()))
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));

  parsed.search = "";
  for (const [key, val] of sortedEntries) {
    parsed.searchParams.append(key, val);
  }
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return { platform, canonicalUrl: parsed.href };
}
