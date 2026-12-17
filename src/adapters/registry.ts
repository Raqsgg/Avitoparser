import { canonicalizeSearchUrl, detectPlatformFromUrl } from "../domain/canonicalize.js";
import { AdapterError, type NormalizedListing, type PlatformId } from "../domain/types.js";
import type { AdapterFetchOptions, PlatformAdapter } from "../ports/adapter.js";
import { AvitoAdapter } from "./avito/avito-adapter.js";

/**
 * Starter adapter contract for upcoming platforms (CIAN, Auto.ru, Youla).
 * Each future platform lives in its own isolated adapter so core scheduling,
 * deduplication, billing, and Telegram delivery never change when adding sites.
 */
class PlannedPlatformAdapter implements PlatformAdapter {
  readonly defaultIntervalSec = 120;
  readonly isSkeleton = true;

  constructor(readonly platform: PlatformId) {}

  canHandleUrl(url: string): boolean {
    return detectPlatformFromUrl(url) === this.platform;
  }

  canonicalizeUrl(url: string): string {
    return canonicalizeSearchUrl(url).canonicalUrl;
  }

  async fetchListings(_searchUrl: string, _options?: AdapterFetchOptions): Promise<NormalizedListing[]> {
    throw new AdapterError(`Adapter for platform '${this.platform}' is registered as a skeleton and not implemented yet.`);
  }
}

export class AdapterRegistry {
  private readonly adapters = new Map<PlatformId, PlatformAdapter>();

  constructor(initial: PlatformAdapter[] = []) {
    for (const adapter of initial) {
      this.register(adapter);
    }
  }

  register(adapter: PlatformAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  get(platform: PlatformId): PlatformAdapter {
    const adapter = this.adapters.get(platform);
    if (!adapter) {
      throw new Error(`No adapter registered for platform: ${platform}`);
    }
    return adapter;
  }

  resolveForUrl(url: string): PlatformAdapter {
    for (const adapter of this.adapters.values()) {
      if (adapter.canHandleUrl(url)) {
        return adapter;
      }
    }
    throw new Error(`No adapter supports URL: ${url}`);
  }

  listPlatforms(): PlatformId[] {
    return [...this.adapters.keys()];
  }

  listLivePlatforms(): PlatformId[] {
    return [...this.adapters.values()].filter((a) => !a.isSkeleton).map((a) => a.platform);
  }
}

export function createDefaultRegistry(zenPath?: string): AdapterRegistry {
  return new AdapterRegistry([
    new AvitoAdapter({ zenPath }),
    new PlannedPlatformAdapter("cian"),
    new PlannedPlatformAdapter("autoru"),
    new PlannedPlatformAdapter("youla"),
  ]);
}
