import { describe, expect, it, vi } from "vitest";

import { wakeDestination } from "../src/destination.ts";

const config = (fetch: typeof globalThis.fetch) => ({
  baseUrl: "https://processor.example.com",
  secret: "s".repeat(32),
  fetch,
});

describe("wakeDestination", () => {
  it("calls /health on the destination and says whether it answered", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await wakeDestination(config(fetch))).toBe(true);
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe("https://processor.example.com/health");
  });

  it("never throws: an error or a 404 only answers false", async () => {
    expect(await wakeDestination(config(vi.fn(async () => new Response("", { status: 404 }))))).toBe(false);
    expect(
      await wakeDestination(config(vi.fn(async () => Promise.reject(new Error("ECONNRESET"))))),
    ).toBe(false);
  });
});
