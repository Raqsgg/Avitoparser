import type { NormalizedListing, PlatformId, SearchMetadata } from "../domain/types.js";

export interface AdapterFetchOptions {
  proxyUrl?: string | undefined;
  timeoutMs?: number | undefined;
  waitForComplete?: boolean | undefined;
  priority?: "high" | "low" | undefined;
}

export interface PlatformAdapter {
  readonly platform: PlatformId;
  readonly defaultIntervalSec: number;
  readonly isSkeleton?: boolean | undefined;
  canHandleUrl(url: string): boolean;
  canonicalizeUrl(url: string): string;
  fetchListings(searchUrl: string, options?: AdapterFetchOptions): Promise<NormalizedListing[]>;
  fetchDetails?(listingUrl: string, externalId: string, options?: AdapterFetchOptions): Promise<Partial<NormalizedListing>>;
  inspectSearch?(searchUrl: string, options?: AdapterFetchOptions): Promise<SearchMetadata>;
}
