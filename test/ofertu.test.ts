import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clean } from "../src/links.ts";
import { parseOfertuHome } from "../src/sources/ofertu.ts";

const html = readFileSync(new URL("./fixtures/ofertu-home.html", import.meta.url), "utf8");

describe("parseOfertuHome", () => {
  const offers = parseOfertuHome(html);

  it("reads the offers embedded in the page", () => {
    expect(offers).toHaveLength(6);
    expect(offers[0]).toMatchObject({
      source: "ofertu",
      sourceId: "91190",
      shop: "Amazon",
      price: 63871,
      normalPrice: 191678,
      coupon: null,
      currency: "COP",
    });
    expect(offers[0]?.link).toMatch(/^https:\/\/amzn\.to\//);
    expect(offers[0]?.endAt).toBeInstanceOf(Date);
  });

  it("reads the shipping facts: cost 0 is free shipping, applies_shipping is eligible", () => {
    expect(offers[0]).toMatchObject({
      freeShipping: true,
      freeShippingEligible: false,
      requiresMailbox: false,
    });
    expect(offers[1]).toMatchObject({ freeShipping: false, freeShippingEligible: false });
    expect(offers[2]).toMatchObject({ freeShipping: false, freeShippingEligible: true });
  });

  it("reads the Prime mark", () => {
    expect(offers.map((x) => x.requiresPrime)).toEqual([false, false, false, false, true, false]);
  });

  it("reads price 0 as a free deal and no price as none", () => {
    const page = (offer: object) =>
      `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            fallback: {
              "https://api-nest.ofertu.co/api/ofertu/offers?page=1": [
                {
                  id: 1,
                  title: "30 dias gratis de amazon prime",
                  url: "https://amzn.to/x",
                  published_at: "2026-12-03T10:00:00-05:00",
                  normal_price: null,
                  ...offer,
                },
              ],
            },
          },
        },
      })}</script>`;
    expect(parseOfertuHome(page({ actual_price: 0 }))[0]).toMatchObject({
      price: 0,
      normalPrice: null,
    });
    expect(parseOfertuHome(page({ actual_price: null }))[0]?.price).toBeNull();
  });

  it("keeps the coupon code when the post has one", () => {
    expect(offers[1]?.coupon).toBe("CUPON10");
  });

  it("fails loudly when the page shape changes", () => {
    expect(() => parseOfertuHome("<html></html>")).toThrow(/__NEXT_DATA__/);
    const noOffers =
      '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"fallback":{}}}}</script>';
    expect(() => parseOfertuHome(noOffers)).toThrow(/offers list/);
  });
});

describe("clean", () => {
  it("reduces Amazon links to /dp/ASIN without affiliate tags", () => {
    const url = new URL(
      "https://www.amazon.com/Some-Title/dp/B0ABCDEFGH/ref=sr_1_1?tag=ofertu-20&th=1",
    );
    expect(clean(url)).toBe("https://www.amazon.com/dp/B0ABCDEFGH");
  });

  it("drops tracking parameters on other stores", () => {
    expect(clean(new URL("https://tienda.co/p/1?utm_source=x&color=rojo#a"))).toBe(
      "https://tienda.co/p/1?color=rojo",
    );
  });
});

describe("Ofertu coupon posts (D-132)", () => {
  const page = (items: unknown[]) =>
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          fallback: {
            "https://api.ofertu.co/api/ofertu/offers?order=published_at&page=1&per_page=24": items,
          },
        },
      },
    })}</script>`;
  const post = (extra: Record<string, unknown>) => ({
    id: 97398,
    title: "Cupón de 10 USD de Descuento en Amazon.com Pagando con Davivienda, DaviPlata o DAVIbank",
    url: "https://www.amazon.com/-/es/b/ref=ae_bd_davivienda_wd/?node=18096121011",
    image_url: "https://ofertu.s3.us-east-1.amazonaws.com/5f0wj2fa9zvl0bwltat61o3tixun",
    short_description:
      "Échenle un ojo a este gangazo de cupón promocional de 10 USD de descuento directo en Amazon.com los días jueves usando el código CASITA . Ideal para.....",
    published_at: "2026-12-03T14:39:30.567-05:00",
    end_date: "2026-12-11T14:53:00.000-05:00",
    shop: "Amazon",
    applies_shipping: true,
    code: "CASITA",
    ...extra,
  });

  it("sends a coupon title with a code and no price as a coupon, with the title's discount", () => {
    const [offer] = parseOfertuHome(page([post({})]));
    expect(offer).toMatchObject({
      coupon: "CASITA",
      price: null,
      shop: "Amazon",
      couponPost: { discountType: "AMOUNT", discount: 10, currency: "USD", description: null },
    });
  });

  it("keeps a product that comes with a coupon as a product", () => {
    const [withPrice, withoutCode] = parseOfertuHome(
      page([
        post({
          id: 1,
          title: "Freidora de Aire Black+Decker Purify 4 Litros + Cupón de Descuento en Mercado Libre",
          actual_price: 189900,
        }),
        post({ id: 2, code: "" }),
      ]),
    );
    expect(withPrice?.couponPost).toBeUndefined();
    expect(withoutCode?.couponPost).toBeUndefined();
  });
});
