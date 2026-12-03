import { afterEach, describe, expect, it, vi } from "vitest";

import { looksLikeErrorPage, resolveOrKeep, unwrapAwin } from "../src/links.ts";
import { runOnce } from "../src/run.ts";
import { SeenPosts } from "../src/state.ts";
import type { SourceOffer } from "../src/types.ts";

afterEach(() => vi.unstubAllGlobals());

/** A fake `fetch` that answers each URL with a redirect to the next one in the chain. */
function stubRedirects(chain: Record<string, string | null>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const next = chain[String(input)];
      if (next === undefined) throw new Error("unexpected " + String(input));
      return next === null
        ? new Response("", { status: 200 })
        : new Response("", { status: 302, headers: { location: next } });
    }),
  );
}

describe("looksLikeErrorPage", () => {
  it("flags the pages stores send robots to", () => {
    expect(looksLikeErrorPage("https://www.ebay.com/n/error?statuscode=500")).toBe(true);
    expect(looksLikeErrorPage("https://www.amazon.com/errors/validateCaptcha")).toBe(true);
    expect(looksLikeErrorPage("https://www.ebay.com/itm/189052825936")).toBe(false);
  });
});

describe("resolveOrKeep", () => {
  it("follows a short link up to the product and drops the affiliate tag", async () => {
    stubRedirects({
      "https://link.amazon/abc": "https://amzlinks.in/abc",
      "https://amzlinks.in/abc": "https://www.amazon.com/dp/B0FDVSCRGP?tag=otro-20&th=1",
      "https://www.amazon.com/dp/B0FDVSCRGP?tag=otro-20&th=1": null,
    });
    expect(await resolveOrKeep("https://link.amazon/abc")).toBe(
      "https://www.amazon.com/dp/B0FDVSCRGP",
    );
  });

  it("keeps the original link when the store answers with an error page", async () => {
    stubRedirects({
      "https://ebay.us/xyz": "https://www.ebay.com/n/error?statuscode=500",
      "https://www.ebay.com/n/error?statuscode=500": null,
    });
    expect(await resolveOrKeep("https://ebay.us/xyz")).toBe("https://ebay.us/xyz");
  });

  it("reads the product out of an Awin link without visiting Awin", async () => {
    stubRedirects({
      "https://www.adidas.co/tenis-de-running-treadmove/KI8355.html": null,
    });
    expect(
      await resolveOrKeep(
        "https://www.awin1.com/cread.php?awinmid=79924&awinaffid=3126875&clickref=DropOfertas&ued=https%3A%2F%2Fwww.adidas.co%2Ftenis-de-running-treadmove%2FKI8355.html",
      ),
    ).toBe("https://www.adidas.co/tenis-de-running-treadmove/KI8355.html");
  });

  it("keeps the product of an Awin link even when the store cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(
      await resolveOrKeep(
        "https://www.awin1.com/cread.php?awinmid=79924&awinaffid=1&ued=https%3A%2F%2Fwww.adidas.co%2FKI8355.html",
      ),
    ).toBe("https://www.adidas.co/KI8355.html");
  });

  it("leaves Awin links without a usable product alone", () => {
    for (const link of [
      "https://www.awin1.com/cread.php?awinmid=79924&awinaffid=1",
      "https://www.awin1.com/cread.php?ued=javascript%3Aalert(1)",
      "https://www.awin1.com/other.php?ued=https%3A%2F%2Fwww.adidas.co%2FKI8355.html",
      "https://awin1.com.evil.example/cread.php?ued=https%3A%2F%2Fx.example",
    ]) {
      expect(unwrapAwin(link)).toBe(link);
    }
  });

  it("keeps the original link when resolving fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await resolveOrKeep("https://amzn.to/abc")).toBe("https://amzn.to/abc");
  });
});

describe("the run log", () => {
  const offer: SourceOffer = {
    source: "promocajita",
    sourceId: "6ad958585dc732d881341896",
    title: "Cargador Rápido 25W USB-C",
    link: "https://www.amazon.com/dp/B0GH6K6L5L",
    shop: "Amazon",
    price: 26776,
    normalPrice: null,
    currency: "COP",
    coupon: null,
    category: null,
    freeShipping: false,
    freeShippingEligible: false,
    requiresMailbox: false,
    requiresPrime: false,
    publishedAt: new Date("2026-10-22T00:27:04Z"),
    endAt: null,
    imageUrl: null,
  };

  it("says why an offer was rejected", async () => {
    const lines: string[] = [];
    const seen = new SeenPosts("test-seen-log.json", () => new Date("2026-10-22T00:30:00Z"));
    await runOnce({
      offers: [offer],
      ingest: async () => ({ kind: "rejected", reason: "no_images" }),
      seen,
      now: () => new Date("2026-10-22T00:30:00Z"),
      log: (line) => lines.push(line),
    });
    expect(lines[0]).toContain("-> rejected (no_images)");
  });
});
