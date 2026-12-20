import { describe, expect, it } from "vitest";

import { copAmounts, relativeTime } from "../src/browser.ts";
import { unwrapAmazonOnelink } from "../src/links.ts";
import { descuentosTechId, homeError, toOffer } from "../src/sources/descuentostech.ts";
import { couponDiscount, isCouponTitle, storeFromTitle, usdAmounts } from "../src/coupons.ts";
import {
  dealCoupon,
  dealEnd,
  parsePromocajita,
  type PromocajitaCard,
} from "../src/sources/promocajita.ts";
import { BotCheckError } from "../src/types.ts";

const NOW = new Date("2026-10-21T12:00:00Z");

describe("copAmounts / relativeTime", () => {
  it("reads Colombian prices with dot thousands", () => {
    expect(copAmounts("$94.613 COP | $122.997 COP | -23%")).toEqual([94613, 122997]);
    expect(copAmounts("≈ $26.020 COP")).toEqual([26020]);
    expect(copAmounts("$8.00 USD")).toEqual([]);
  });

  it("turns 'Hace N …' into a moment", () => {
    expect(relativeTime("🕐 Hace 20 min", NOW).toISOString()).toBe("2026-10-21T11:40:00.000Z");
    expect(relativeTime("Hace 8 minutos", NOW).toISOString()).toBe("2026-10-21T11:52:00.000Z");
    expect(relativeTime("Hace 3 horas", NOW).toISOString()).toBe("2026-10-21T09:00:00.000Z");
    expect(relativeTime("Hace 2 días", NOW).toISOString()).toBe("2026-10-19T12:00:00.000Z");
    expect(relativeTime("ayer", NOW)).toEqual(NOW);
  });
});

describe("parsePromocajita", () => {
  const card = (extra: Partial<PromocajitaCard> = {}): PromocajitaCard => ({
    href: "/deal/kit-mini-medicube-glow-favorites-6ad929ea5dc732d88132095e",
    title: "Kit Mini Medicube Glow Favorites, 5 piezas",
    text: "Hace 14 minutos\nCUIDADO FACIAL\nKit Mini Medicube\n$94.613 COP\n$122.997 COP\n-23%\nTienda Amazon\nEnvío gratis\nVER OFERTA",
    link: "https://www.amazon.com/dp/B0H5W743CH?tag=pccajita-20&linkCode=ogi&th=1",
    image: null,
    category: "CUIDADO FACIAL",
    coupons: [],
    ...extra,
  });

  it("reads prices, store, and the creation time inside the post id", () => {
    const [offer] = parsePromocajita([card()], NOW);
    expect(offer).toMatchObject({
      source: "promocajita",
      sourceId: "6ad929ea5dc732d88132095e",
      price: 94613,
      normalPrice: 122997,
      shop: "Amazon",
      category: "CUIDADO FACIAL",
      currency: "COP",
    });
    expect(offer?.publishedAt.toISOString()).toBe(new Date(0x6ad929ea * 1000).toISOString());
  });

  it("reads free shipping, eligible-for-free-shipping and mailbox from the card lines", () => {
    const shipping = (lines: string) =>
      parsePromocajita([card({ text: `Hace 8 minutos\n$217.610 COP\n${lines}` })], NOW)[0];
    expect(shipping("Envío gratis")).toMatchObject({
      freeShipping: true,
      freeShippingEligible: false,
      requiresMailbox: false,
    });
    expect(shipping("Elegible Envío gratis")).toMatchObject({
      freeShipping: false,
      freeShippingEligible: true,
    });
    expect(shipping("Requiere Casillero\nEnvío gratis")).toMatchObject({
      freeShipping: true,
      requiresMailbox: true,
    });
    expect(shipping("Tienda Amazon")).toMatchObject({
      freeShipping: false,
      requiresMailbox: false,
    });
  });

  it("takes the coupon the card shows, and none when it shows none", () => {
    const [withCoupon, without] = parsePromocajita(
      [card({ coupons: ["SY8K8VSP", ""] }), card({ href: "/deal/otra-6ad929ea5dc732d88132095f" })],
      NOW,
    );
    expect(withCoupon?.coupon).toBe("SY8K8VSP");
    expect(without?.coupon).toBeNull();
  });

  it("ends now an offer its card marks as expired", () => {
    const [expired, live] = parsePromocajita(
      [
        card({ text: "Hace 2 horas\nOFERTA EXPIRADA\n$178.416 COP" }),
        card({ href: "/deal/otra-6ad929ea5dc732d88132095f" }),
      ],
      NOW,
    );
    expect(expired?.endAt).toEqual(NOW);
    expect(live?.endAt).toBeNull();
  });

  it("reads a free deal as price 0 with its old price", () => {
    const [offer] = parsePromocajita(
      [card({ text: "Hace 8 minutos\nGRATIS\n$55.900 COP\n-100%\nEnvío gratis" })],
      NOW,
    );
    expect(offer).toMatchObject({ price: 0, normalPrice: 55900, freeShipping: true });
  });

  it("keeps no old price when the card shows only one", () => {
    const [offer] = parsePromocajita(
      [card({ text: "Hace 8 minutos\n$217.610 COP\nTienda Amazon" })],
      NOW,
    );
    expect(offer).toMatchObject({ price: 217610, normalPrice: null });
  });

  it("skips cards with no store link, no id, or no real title", () => {
    expect(
      parsePromocajita(
        [card({ link: null }), card({ href: "/deal/sin-id" }), card({ title: "ok" })],
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("Promocajita coupon posts (D-132)", () => {
  const coupon = (extra: Partial<PromocajitaCard>): PromocajitaCard => ({
    href: "/deal/disponible-cupon-para-amazon-bancolblack-con-tarjetas-bancolombia-6b08f5c5b7c64296ea415bec",
    title: "Disponible cupon para Amazon BANCOLBLACK con tarjetas Bancolombia",
    text: "Hace 6 días\nTIENDAS\nDisponible cupon para Amazon BANCOLBLACK\n$ 20 USD\nBANCOLBLACK",
    link: null,
    image: null,
    category: "TIENDAS",
    coupons: ["BANCOLBLACK"],
    ...extra,
  });

  it("knows a title about a coupon", () => {
    expect(isCouponTitle("Cupon de descuento en ENEBA 13% en compras digitales")).toBe(true);
    expect(isCouponTitle("Código de descuento Rappi")).toBe(true);
    expect(isCouponTitle("Mercado Libre - 10% OFF CON EL CUPON MADRUGÓN")).toBe(true);
    expect(isCouponTitle("Kit Mini Medicube Glow Favorites")).toBe(false);
  });

  it("takes the cards Promocajita marks VER CUPÓN, and price-less coupon titles", () => {
    const card = (extra: Partial<PromocajitaCard>) => parsePromocajita([coupon(extra)], NOW)[0];
    // G2A: the title never says "cupón", but the card shows "15 % OFF" and "VER CUPÓN".
    expect(
      card({
        href: "/deal/15percent-de-descuento-en-juegos-seleccionados-g2a-6b11f656b7c64296eaf616c8",
        title: "15% DE DESCUENTO EN JUEGOS SELECCIONADOS - G2A",
        text: "Hace 16 horas\nJUEGOS XBOX\n15% DE DESCUENTO EN JUEGOS SELECCIONADOS - G2A\n15 % OFF\nTienda G2A\nSankara7\n3\nG2AXMAS\nVER CUPÓN\n10",
        coupons: ["G2AXMAS"],
      }),
    ).toMatchObject({
      shop: "G2A",
      coupon: "G2AXMAS",
      couponPost: { discountType: "PERCENT", discount: 15 },
    });
    // Only the price says OFF (no "cupón" in the title, no VER CUPÓN): the OFF price is the
    // discount, never the title's number.
    expect(
      card({
        title: "Descuento de bienvenida en Rappi 2026",
        text: "Hace 1 hora\nTIENDAS\nDescuento de bienvenida en Rappi 2026\n$20.000 COP OFF\nTienda Rappi\nRAPPI20\nVER OFERTA",
        link: "https://www.rappi.com.co/",
        coupons: ["RAPPI20"],
      }),
    ).toMatchObject({
      price: null,
      couponPost: { discountType: "AMOUNT", discount: 20000, currency: "COP" },
    });
    // A title that ends in OFF is not an OFF price.
    expect(
      card({
        title: "Audífonos Sony con 30% OFF",
        text: "Hace 1 hora\nAUDIO\nAudífonos Sony con 30% OFF\n$199.900 COP\nTienda Amazon\nSONY30\nVER OFERTA",
        link: "https://www.amazon.com/dp/B0X",
        coupons: ["SONY30"],
      })?.couponPost,
    ).toBeUndefined();
    // MADRUGÓN: "con el cupón", but no price: a store coupon, with its link.
    expect(
      card({
        title: "Mercado Libre - 10% OFF CON EL CUPON MADRUGÓN",
        text: "Hace 1 hora\nTIENDAS\nMercado Libre - 10% OFF CON EL CUPON MADRUGÓN\nTienda Mercado Libre\nMADRUGON\nVER OFERTA",
        link: "https://www.mercadolibre.com.co/cupones",
        coupons: ["MADRUGON"],
      })?.couponPost,
    ).toMatchObject({ discountType: "PERCENT", discount: 10 });
    // A product with a price and its coupon stays a product.
    const product = card({
      title: "Xiaomi Robot Vacuum S40C + cupon del 15%",
      text: "Hace 1 hora\nHOGAR\nXiaomi Robot Vacuum S40C\n$699.900 COP\n$899.900 COP\nTienda Xiaomi\nREGALOXIAOMI\nVER OFERTA",
      link: "https://www.mi.com/co/p",
      coupons: ["REGALOXIAOMI"],
    });
    expect(product?.price).toBe(699900);
    expect(product?.couponPost).toBeUndefined();
  });

  it("reads the discount from the title first, else from the card", () => {
    // The card shows the price of the game used as an example; the title has the coupon's 13 %.
    expect(couponDiscount("Cupon de descuento en ENEBA 13% en compras", "$ 11,36 USD")).toEqual({
      discountType: "PERCENT",
      discount: 13,
      currency: null,
    });
    expect(couponDiscount("CUPON CASITA 10USD DE DESCUENTO", "$10.00 USD OFF")).toEqual({
      discountType: "AMOUNT",
      discount: 10,
      currency: "USD",
    });
    expect(couponDiscount("Cupón para Amazon", "$ 20 USD")).toMatchObject({ discount: 20 });
    expect(couponDiscount("Cupón Rappi", "$20.000 COP")).toEqual({
      discountType: "AMOUNT",
      discount: 20000,
      currency: "COP",
    });
    expect(couponDiscount("Cupón Rappi", "sin valor")).toBeNull();
    expect(usdAmounts("$ 11,36 USD · $10.00 USD OFF")).toEqual([11.36, 10]);
  });

  it("guesses the store from the title", () => {
    expect(storeFromTitle("Disponible cupon para Amazon BANCOLBLACK")).toBe("Amazon");
    expect(storeFromTitle("Cupon de descuento en ENEBA 13% en compras digitales")).toBe("ENEBA");
    expect(storeFromTitle("CUPON CASITA 10USD DE DESCUENTO")).toBeNull();
  });

  it("keeps a coupon post without a link, as a coupon with its discount and no price", () => {
    const [offer] = parsePromocajita([coupon({})], NOW);
    expect(offer).toMatchObject({
      sourceId: "6b08f5c5b7c64296ea415bec",
      link: null,
      shop: "Amazon",
      coupon: "BANCOLBLACK",
      price: null,
      category: "TIENDAS",
      couponPost: { discountType: "AMOUNT", discount: 20, currency: "USD", description: null },
    });
  });

  it("needs the code: a coupon title without one, and no link, is skipped", () => {
    expect(parsePromocajita([coupon({ coupons: [] })], NOW)).toEqual([]);
    // With a link it is read as an ordinary post.
    const [offer] = parsePromocajita(
      [coupon({ coupons: [], link: "https://www.amazon.com/promo" })],
      NOW,
    );
    expect(offer?.couponPost).toBeUndefined();
  });
});

describe("DescuentosTech", () => {
  const home = {
    href: "/oferta/juego-de-60-destornilladores-de-precision-qhzsk2nc",
    title: "Juego de 60 destornilladores de precisión",
    text: "🕐 Hace 20 min\nJuego de 60\n≈ $26.020 COP\nTienda\nAmazon",
    image: "https://x.supabase.co/a.jpg",
  };

  it("takes the post id from the address", () => {
    expect(descuentosTechId(home.href)).toBe("qhzsk2nc");
    expect(descuentosTechId("/tendencia")).toBeNull();
  });

  it("joins the card with the store link and coupon of its own page", () => {
    const offer = toOffer(
      home,
      {
        link: "https://www.amazon.com/dp/B0CCXT6NMQ?tag=destec2-20",
        coupon: "Y5VHXN7C",
        category: "HERRAMIENTA",
        shop: "Newegg",
        freeShipping: true,
        requiresMailbox: true,
        expired: false,
        price: 26020,
        image: null,
      },
      NOW,
    );
    expect(offer).toMatchObject({
      source: "descuentostech",
      sourceId: "qhzsk2nc",
      price: 26020,
      coupon: "Y5VHXN7C",
      category: "HERRAMIENTA",
      shop: "Newegg",
      freeShipping: true,
      freeShippingEligible: false,
      requiresMailbox: true,
      requiresPrime: false,
      endAt: null,
      imageUrl: "https://x.supabase.co/a.jpg",
      normalPrice: null,
    });
    expect(offer?.publishedAt.toISOString()).toBe("2026-10-21T11:40:00.000Z");
  });

  it("sends a coupon post (coupon title, code, no price) as a coupon", () => {
    const detail = {
      link: "https://www.eneba.com/us/promo",
      coupon: "CD13",
      category: "VIDEOJUEGOS",
      shop: "Eneba",
      freeShipping: false,
      requiresMailbox: false,
      expired: false,
      price: null,
      image: null,
    };
    const card = {
      ...home,
      title: "Cupón de descuento en ENEBA 13% en juegos digitales",
      text: "🕐 Hace 5 min",
    };
    expect(toOffer(card, detail, NOW)?.couponPost).toEqual({
      discountType: "PERCENT",
      discount: 13,
      currency: null,
      description: null,
    });
    // A free game (price 0) or a product with a price is never a coupon.
    expect(toOffer(card, { ...detail, price: 0 }, NOW)?.couponPost).toBeUndefined();
  });

  it("falls back to the card price and drops posts without a store link", () => {
    const withoutPrice = toOffer(
      home,
      {
        link: "https://tienda.co/p",
        coupon: null,
        category: null,
        shop: null,
        freeShipping: false,
        requiresMailbox: false,
        expired: false,
        price: null,
        image: null,
      },
      NOW,
    );
    expect(withoutPrice?.price).toBe(26020);
    expect(
      toOffer(
        home,
        {
          link: null,
          coupon: null,
          category: null,
          shop: null,
          freeShipping: false,
          requiresMailbox: false,
          expired: false,
          price: null,
          image: null,
        },
        NOW,
      ),
    ).toBeNull();
  });

  it("ends now an offer its page marks as expired", () => {
    const expired = toOffer(
      home,
      {
        link: "https://tienda.co/p",
        coupon: null,
        category: null,
        shop: null,
        freeShipping: false,
        requiresMailbox: false,
        expired: true,
        price: null,
        image: null,
      },
      NOW,
    );
    expect(expired?.endAt).toEqual(NOW);
  });

  it("uses the product behind an Amazon OneLink wrapper", () => {
    const wrapped =
      "https://www.amazon.co.uk/dp/B0H9Z71PJK?ar_srct=T1&ar_su=https%3A%2F%2Fwww.amazon.com%2Fdp%2FB0H9Z71PJK%3Ftag%3Ddestec2-20";
    expect(unwrapAmazonOnelink(wrapped)).toBe(
      "https://www.amazon.com/dp/B0H9Z71PJK?tag=destec2-20",
    );
    expect(unwrapAmazonOnelink("https://www.amazon.com/dp/B0CCXT6NMQ")).toBe(
      "https://www.amazon.com/dp/B0CCXT6NMQ",
    );
    expect(
      toOffer(
        home,
        {
          link: wrapped,
          coupon: null,
          category: null,
          shop: null,
          freeShipping: false,
          requiresMailbox: false,
          expired: false,
          price: null,
          image: null,
        },
        NOW,
      )?.link,
    ).toBe("https://www.amazon.com/dp/B0H9Z71PJK?tag=destec2-20");
  });
});

describe("dealCoupon", () => {
  it("takes the code of the offer page's copy-coupon buttons", () => {
    expect(dealCoupon([" BANCOLMARTES\n", "BANCOLMARTES"])).toBe("BANCOLMARTES");
  });

  it("gives nothing when the page has no coupon or the button holds no code", () => {
    expect(dealCoupon([])).toBeNull();
    expect(dealCoupon(["Copiar cupón con espacios"])).toBeNull();
  });
});

describe("homeError", () => {
  it("tells a bot verification from any other empty home", () => {
    const check = homeError("TimeoutError", "Espere mientras se verifica su solicitud…");
    expect(check).toBeInstanceOf(BotCheckError);
    expect(homeError("TimeoutError", "503 Service Unavailable")).not.toBeInstanceOf(BotCheckError);
  });
});

describe("dealEnd", () => {
  it("reads the day and the Colombian time, or the end of the day without one", () => {
    const day = "2026-12-21T00:00:00.000Z";
    expect(dealEnd(day, "11:00")?.toISOString()).toBe("2026-12-21T16:00:00.000Z");
    expect(dealEnd(day, "23:09:02")?.toISOString()).toBe("2026-12-22T04:09:00.000Z");
    expect(dealEnd(day, undefined)?.toISOString()).toBe("2026-12-22T04:59:00.000Z");
    expect(dealEnd(null, "")).toBeNull();
  });
});
