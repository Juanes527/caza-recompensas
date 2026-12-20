import type { Page } from "playwright";

import { copAmounts, relativeTime, withPage } from "../browser.ts";
import { couponOf } from "../coupons.ts";
import { unwrapAmazonOnelink } from "../links.ts";
import { BotCheckError, type Source, type SourceOffer } from "../types.ts";

const ORIGIN = "https://descuentostech.com";
/** Offer pages opened per run: the newest unseen ones; the rest wait for the next run. */
const MAX_DETAIL_PAGES = 12;

/** What the home page shows for one offer. */
export type DescuentosTechCard = {
  /** Path of the offer page: /oferta/<slug>-<8 chars id> */
  href: string;
  title: string;
  /** Visible text of the card: time and price. */
  text: string;
  image: string | null;
};

/** What only the offer's own page has: the store link, the coupon and the shipping marks. */
export type DescuentosTechDetail = {
  /** The "VER OFERTA" link: the store, with the community's affiliate tag. */
  link: string | null;
  coupon: string | null;
  /** The offer's category as shown on its page, e.g. "HERRAMIENTA". */
  category: string | null;
  /** The store's name as the page shows it ("Tienda: Amazon"), else its structured data's seller. */
  shop: string | null;
  /** The "✈ Envío gratis" and "Casillero" marks next to the store. */
  freeShipping: boolean;
  requiresMailbox: boolean;
  /** The page marks the offer "Oferta expirada". */
  expired: boolean;
  /** Price in COP from the page's structured data; 0 when the page shows "GRATIS". */
  price: number | null;
  image: string | null;
};

const POST_ID = /-([a-z0-9]{8})$/;

export function descuentosTechId(href: string): string | null {
  return POST_ID.exec(href)?.[1] ?? null;
}

/**
 * DescuentosTech is a single-page app: the home lists the offers but only each offer's page has
 * the store link and the coupon, so those pages are opened for the posts not seen yet.
 * Its prices are conversions to COP of the store's USD price.
 */
export function toOffer(
  card: DescuentosTechCard,
  detail: DescuentosTechDetail,
  now: Date,
): SourceOffer | null {
  const id = descuentosTechId(card.href);
  const title = card.title.replace(/\s+/g, " ").trim();
  if (!id || title.length < 5 || !detail.link || !/^https?:\/\//i.test(detail.link)) return null;
  const price = detail.price ?? copAmounts(card.text)[0] ?? null;
  const couponPost = couponOf({ title, code: detail.coupon, price, text: card.text });
  return {
    source: "descuentostech",
    sourceId: id,
    title,
    link: unwrapAmazonOnelink(detail.link),
    shop: detail.shop,
    price,
    // The page shows a discount and the store's USD price, not the old price in COP.
    normalPrice: null,
    currency: "COP",
    coupon: detail.coupon,
    category: detail.category,
    freeShipping: detail.freeShipping,
    // DescuentosTech has no "eligible for free shipping" nor Prime mark.
    freeShippingEligible: false,
    requiresMailbox: detail.requiresMailbox,
    requiresPrime: false,
    publishedAt: relativeTime(card.text, now),
    // The page shows no end date, only that the offer already ended: then it ends now (skipped).
    endAt: detail.expired ? now : null,
    imageUrl: detail.image ?? card.image,
    ...(couponPost && { couponPost }),
  };
}

async function openHome(page: Page): Promise<void> {
  await page.goto(ORIGIN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".dt-card a.dt-card-main");
}

/** The error for a home with no cards, from what the page was showing. */
export function homeError(cause: unknown, shown: string): Error {
  const text = shown.replace(/\s+/g, " ").slice(0, 300);
  const message = `${String(cause)}\nPage showed: ${text}`;
  return /se verifica su solicitud/i.test(text) ? new BotCheckError(message) : new Error(message);
}

/**
 * The home sometimes shows no card in time (seen on GitHub Actions), so it is loaded once more.
 * If that fails too, the error says what the page was showing, to tell a block from an outage.
 */
async function readCards(page: Page): Promise<DescuentosTechCard[]> {
  try {
    await openHome(page).catch(() => openHome(page));
  } catch (error) {
    const shown = await page.innerText("body").catch(() => "");
    throw homeError(error, shown);
  }
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".dt-card")].flatMap((card) => {
      const href = card.querySelector("a.dt-card-main")?.getAttribute("href");
      if (!href) return [];
      return [
        {
          href,
          title: card.querySelector<HTMLElement>(".dt-card-title")?.innerText ?? "",
          text: card.innerText,
          image: card.querySelector("img")?.getAttribute("src") ?? null,
        },
      ];
    }),
  );
}

async function readDetail(page: Page, href: string): Promise<DescuentosTechDetail> {
  await page.goto(new URL(href, ORIGIN).toString(), {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector("a.dt-btn-ver, .dt-card-error, h1");
  return page.evaluate(() => {
    const text = (selector: string) =>
      document.querySelector<HTMLElement>(selector)?.innerText.trim() || null;
    let price: number | null = null;
    let image: string | null = null;
    let seller: string | null = null;
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const graph = JSON.parse(script.textContent ?? "");
        const product = (graph["@graph"] ?? [graph]).find(
          (n: { "@type"?: string }) => n["@type"] === "Product",
        );
        const offerPrice = Number(product?.offers?.price);
        if (Number.isFinite(offerPrice) && offerPrice > 0) price = offerPrice;
        // A free game gives price 0 here and "GRATIS" as the offer's own price (".dt-price-now";
        // the similar offers below use other classes). A 0 alone could mean "no price".
        if (
          offerPrice === 0 &&
          /^gratis$/i.test(document.querySelector(".dt-price-now")?.textContent?.trim() ?? "")
        ) {
          price = 0;
        }
        const pictures = [product?.image].flat().filter((u) => typeof u === "string");
        image = pictures[0] ?? null;
        const name = product?.offers?.seller?.name;
        if (typeof name === "string" && name.trim()) seller = name.trim();
      } catch {
        // structured data is optional
      }
    }
    return {
      link: document.querySelector<HTMLAnchorElement>("a.dt-btn-ver")?.href ?? null,
      coupon: text(".dt-coupon-code"),
      category: text(".dt-meta-cat"),
      freeShipping: document.querySelector(".dt-free-ship") !== null,
      requiresMailbox: document.querySelector(".dt-locker-badge") !== null,
      expired: document.querySelector(".dt-expired-badge") !== null,
      shop: text(".dt-store-name") ?? seller,
      price,
      image,
    };
  });
}

export const descuentostech: Source = {
  name: "descuentostech",
  read: ({ isSeen, since }) =>
    withPage(async (page) => {
      const now = new Date();
      const cards = (await readCards(page)).filter((c) => {
        const id = descuentosTechId(c.href);
        return id !== null && !isSeen(id) && relativeTime(c.text, now) >= since;
      });
      const offers: SourceOffer[] = [];
      for (const card of cards.slice(0, MAX_DETAIL_PAGES)) {
        const offer = toOffer(card, await readDetail(page, card.href), now);
        if (offer) offers.push(offer);
      }
      return offers;
    }),
};
