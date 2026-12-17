import assert from "node:assert/strict";
import test from "node:test";

import { canonicalizeSearchUrl, detectPlatformFromUrl } from "../src/domain/canonicalize.js";

test("detects supported RF classifieds platforms over HTTPS", () => {
  assert.equal(detectPlatformFromUrl("https://www.avito.ru/all/telefony"), "avito");
  assert.equal(detectPlatformFromUrl("https://m.avito.ru/sochi/videokarty"), "avito");
  assert.equal(detectPlatformFromUrl("https://www.cian.ru/cat.php?deal_type=sale"), "cian");
  assert.equal(detectPlatformFromUrl("https://auto.ru/cars/used/"), "autoru");
  assert.equal(detectPlatformFromUrl("https://youla.ru/moskva/elektronika"), "youla");
  assert.equal(detectPlatformFromUrl("http://www.avito.ru/all"), null);
  assert.equal(detectPlatformFromUrl("https://example.com/test"), null);
});

test("canonicalizeSearchUrl normalizes mobile hosts, strips tracking params, and sorts query params", () => {
  const a = canonicalizeSearchUrl("https://m.avito.ru/all/telefony/?s=104&utm_source=tg&cd=1#top");
  const b = canonicalizeSearchUrl("https://avito.ru/all/telefony?cd=1&s=104");
  assert.equal(a.platform, "avito");
  assert.equal(a.canonicalUrl, b.canonicalUrl);
  assert.equal(a.canonicalUrl, "https://www.avito.ru/all/telefony?cd=1&s=104");
});
