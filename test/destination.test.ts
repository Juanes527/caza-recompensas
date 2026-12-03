import { describe, expect, it, vi } from "vitest";

import { couponBody, ingestOffer, priceToSend, wakeDestination } from "../src/destination.ts";
import type { SourceOffer } from "../src/types.ts";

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

describe("ingestOffer with a coupon post (D-132)", () => {
  const post: SourceOffer = {
    source: "promocajita",
    sourceId: "6b08f5c5b7c64296ea415bec",
    title: "Disponible cupon para Amazon BANCOLBLACK con tarjetas Bancolombia",
    link: null,
    shop: "Amazon",
    price: null,
    normalPrice: null,
    currency: "COP",
    coupon: "BANCOLBLACK",
    category: "TIENDAS",
    freeShipping: false,
    freeShippingEligible: false,
    requiresMailbox: false,
    requiresPrime: false,
    publishedAt: new Date("2026-11-27T12:00:00Z"),
    endAt: null,
    imageUrl: "https://pccajita.s3.us-east-2.amazonaws.com/images/offers/a.webp",
    couponPost: {
      discountType: "AMOUNT",
      discount: 20,
      currency: "USD",
      description: "Aplica en compras iguales o superiores a 100usd",
    },
  };

  it("sends kind coupon with the code, discount and text, and no link when it has none", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ slug: "x" }), { status: 201 }));
    expect(await ingestOffer(config(fetch), post)).toEqual({ kind: "published", slug: "x" });
    const init = (fetch.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      kind: "coupon",
      title: post.title,
      couponCode: "BANCOLBLACK",
      store: "Amazon",
      discountType: "AMOUNT",
      discount: 20,
      currency: "USD",
      description: "Aplica en compras iguales o superiores a 100usd",
      category: "TIENDAS",
      imageUrl: post.imageUrl,
    });
  });

  it("does not send a coupon without a picture: the destination would refuse it", async () => {
    const fetch = vi.fn();
    expect(await ingestOffer(config(fetch), { ...post, imageUrl: null })).toEqual({
      kind: "rejected",
      reason: "no_images",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a percentage without a currency, and the link when the post has one", () => {
    expect(
      couponBody({
        ...post,
        link: "https://www.eneba.com/us/x?af_id=pccajita",
        couponPost: { discountType: "PERCENT", discount: 13, currency: null, description: null },
      }),
    ).toMatchObject({ link: "https://www.eneba.com/us/x?af_id=pccajita", discount: 13 });
    expect(couponBody({ ...post, couponPost: { ...post.couponPost!, currency: null } })).not.toHaveProperty("currency");
  });
});

describe("priceToSend", () => {
  const free = (title: string, price: number | null = null) => priceToSend({ title, price });

  it("sends 0 for a post with no price whose title says the deal itself is free", () => {
    expect(free("Epic games: Juegos misteriosos gratis a partir de la otra semana")).toBe(0);
    expect(free("Strange Antiquities GRATIS en Epic")).toBe(0);
  });

  it("never makes free a post with a price, the shipping, a second item or a gift", () => {
    expect(free("Juegos gratis", 15000)).toBe(15000);
    expect(free("Audífonos JBL con envío gratis")).toBeNull();
    expect(free("Compra uno y lleva otro gratis")).toBeNull();
    expect(free("2x1 en pizzas, la segunda gratis")).toBeNull();
    expect(free("REDMI Pad 2(4+128)+ GRATIS Headphones Neo+Cover")).toBeNull();
    expect(free("Ojoo llevate el Xiaomi 15 Verde + GRATIS SCOOTER")).toBeNull();
    expect(free("Silla de oficina")).toBeNull();
  });
});
