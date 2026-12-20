import type { Page } from "playwright";

import { copAmounts, relativeTime, withPage } from "../browser.ts";
import { couponOf, storeFromTitle } from "../coupons.ts";
import type { Source, SourceOffer } from "../types.ts";

export const PROMOCAJITA_HOME = "https://www.promocajita.com/";

/** What the home page shows for one offer, as read from the rendered page. */
export type PromocajitaCard = {
  /** Path of the offer page: /deal/<slug>-<24 hex id> */
  href: string;
  title: string;
  /** Visible text of the card: time, category, prices, discount. */
  text: string;
  /** The "VER OFERTA" link: the store, with the community's affiliate tag. */
  link: string | null;
  image: string | null;
  /** The card's category link text, e.g. "CUIDADO FACIAL". */
  category: string | null;
  /** Texts of the card's "Copiar cupón" buttons; none when the offer has no coupon. */
  coupons: string[];
};

const OBJECT_ID = /([0-9a-f]{24})$/;
const COUPON_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/;

/**
 * The code on a set of "Copiar cupón" buttons (the home card's, or the offer page's: one per
 * layout, the hidden one empty), if any.
 */
export function dealCoupon(buttonTexts: string[]): string | null {
  return buttonTexts.map((text) => text.trim()).find((text) => COUPON_CODE.test(text)) ?? null;
}

/**
 * When an offer ends, from what Promocajita's API keeps: the day (`expiredAt`, at midnight UTC)
 * and an optional Colombian time (`expiredHour`, "23:59"), the end of the day without one. Null
 * when the offer has no end date.
 */
export function dealEnd(expiredAt: unknown, expiredHour: unknown): Date | null {
  const day = typeof expiredAt === "string" ? /^\d{4}-\d{2}-\d{2}/.exec(expiredAt)?.[0] : null;
  if (!day) return null;
  const time =
    typeof expiredHour === "string" ? /^([01]\d|2[0-3]):[0-5]\d/.exec(expiredHour)?.[0] : null;
  const end = new Date(`${day}T${time ?? "23:59"}:00-05:00`);
  return Number.isNaN(end.getTime()) ? null : end;
}

/** The card lists its shipping facts as lines: "Envío gratis", "Elegible Envío gratis", "Requiere Casillero". */
function hasLine(text: string, pattern: RegExp): boolean {
  return text.split("\n").some((line) => pattern.test(line.trim()));
}

/** The card's "OFERTA EXPIRADA" mark; the offer page says "La oferta expiró hace …". */
const EXPIRED_LINE = /^oferta expirada$/i;
const EXPIRED_PAGE = /la oferta expir[oó]/i;
const FREE_LINE = /^gratis$/i;
/**
 * A coupon post shows its discount where a product shows its price ("15 % OFF", "$10.00 USD OFF"),
 * and its button says "VER CUPÓN" where a product's says "VER OFERTA".
 */
const OFF_PRICE = /^\S.*\d.*\boff$/i;
const COUPON_BUTTON = /^ver cup[oó]n$/i;

function createdAt(objectId: string): Date | null {
  const date = new Date(parseInt(objectId.slice(0, 8), 16) * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Promocajita is a single-page app (the HTML is empty until it runs), so cards are read from the
 * rendered page. The post id is the trailing Mongo ObjectId of its address, whose first four
 * bytes are the creation time in seconds.
 */
export function parsePromocajita(cards: PromocajitaCard[], now: Date): SourceOffer[] {
  const offers: SourceOffer[] = [];
  for (const card of cards) {
    const id = OBJECT_ID.exec(card.href)?.[1];
    const title = card.title.replace(/\s+/g, " ").trim();
    if (!id || title.length < 5) continue;
    const link = card.link && /^https?:\/\//i.test(card.link) ? card.link : null;
    const coupon = dealCoupon(card.coupons);
    // A free deal shows "GRATIS" in place of the price, and its old price after it.
    const amounts = copAmounts(card.text);
    const [price, other] = hasLine(card.text, FREE_LINE) ? [0, ...amounts] : amounts;
    const discount = couponOf({
      title,
      code: coupon,
      price: price ?? null,
      text: card.text,
      marked: hasLine(card.text, COUPON_BUTTON),
      // The card repeats the title as a line; a title ending in "OFF" is not the price.
      offPrice:
        card.text
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line !== title && OFF_PRICE.test(line)) ?? null,
    });
    // Only a coupon may come without a link: its code is used at the store's checkout.
    if (!link && !discount) continue;
    offers.push({
      source: "promocajita",
      sourceId: id,
      title,
      link,
      shop:
        /Tienda\s+([^\n|]+)/.exec(card.text)?.[1]?.trim() ??
        (discount ? storeFromTitle(title) : null),
      price: discount ? null : (price ?? null),
      normalPrice:
        !discount && price !== undefined && other !== undefined && other > price ? other : null,
      currency: "COP",
      coupon,
      category: card.category?.replace(/\s+/g, " ").trim() || null,
      freeShipping: hasLine(card.text, /^env[ií]o gratis$/i),
      freeShippingEligible: hasLine(card.text, /^elegible\s+env[ií]o gratis$/i),
      requiresMailbox: hasLine(card.text, /^requiere\s+casillero$/i),
      // Promocajita shows no Prime mark.
      requiresPrime: false,
      publishedAt: createdAt(id) ?? relativeTime(card.text, now),
      // The card only says that the offer already ended: then it ends now (skipped). The end
      // date of one still running is read with its page (dealEnd).
      endAt: hasLine(card.text, EXPIRED_LINE) ? now : null,
      imageUrl: card.image,
      ...(discount && { couponPost: discount }),
    });
  }
  return offers;
}

async function readCards(page: Page): Promise<PromocajitaCard[]> {
  {
    await page.goto(PROMOCAJITA_HOME, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => document.querySelectorAll('a[href^="/deal/"]').length >= 10,
      undefined,
      { timeout: 20_000 },
    );
    return page.evaluate(() => {
      const social = /(facebook|instagram|tiktok|t\.me|whatsapp|grupocajita)/;
      const seen = new Set<string>();
      const cards: PromocajitaCard[] = [];
      for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a[href^="/deal/"]')) {
        const href = anchor.getAttribute("href")!;
        if (seen.has(href)) continue;
        // The card is the largest ancestor that still holds only this offer.
        const deals = (el: HTMLElement) =>
          new Set([...el.querySelectorAll('a[href^="/deal/"]')].map((a) => a.getAttribute("href")));
        let card: HTMLElement = anchor;
        while (card.parentElement && deals(card.parentElement).size <= 1) card = card.parentElement;
        const titles = [...card.querySelectorAll<HTMLAnchorElement>(`a[href="${href}"]`)];
        const title = titles.map((a) => a.innerText.trim()).find(Boolean) ?? "";
        const link =
          [...card.querySelectorAll<HTMLAnchorElement>('a[href^="http"]')]
            .map((a) => a.href)
            .find((h) => !social.test(h)) ?? null;
        seen.add(href);
        cards.push({
          href,
          title,
          text: card.innerText,
          link,
          image: card.querySelector("img")?.getAttribute("src") ?? null,
          category:
            card.querySelector<HTMLAnchorElement>('a[href^="/deals/categorias/"]')?.innerText ??
            null,
          coupons: [
            ...card.querySelectorAll<HTMLButtonElement>('button[aria-label="Copiar cupón"]'),
          ].map((button) => button.innerText),
        });
      }
      return cards;
    });
  }
}

/**
 * Offer pages opened per run for their picture, coupon and expired mark: the newest ones. Most home
 * cards show no picture, so an offer whose page is not opened is sent without one and rejected
 * (no_images): the cap covers every card of the home page (about 35), a few seconds each.
 */
const MAX_DEAL_PAGES = 40;
const OFFER_IMAGE = /\/images\/offers\//;

type DealPage = {
  image: string | null;
  endAt: Date | null;
  coupon: string | null;
  expired: boolean;
  /** Coupon posts only: where "APLICAR CUPÓN" sends, the store it names, and the post's text. */
  link: string | null;
  store: string | null;
  description: string | null;
};

const NOTHING: DealPage = {
  image: null,
  endAt: null,
  coupon: null,
  expired: false,
  link: null,
  store: null,
  description: null,
};

/** The end date from the API the offer page itself reads; null when it cannot be read. */
async function readDealEnd(page: Page, id: string): Promise<Date | null> {
  try {
    const response = await page.request.get(`${PROMOCAJITA_HOME}api/v1.5/offers/${id}`, {
      timeout: 10_000,
    });
    const body = await response.json();
    const offer = body.offer ?? body.data ?? body;
    return dealEnd(offer.expiredAt, offer.expiredHour);
  } catch {
    return null;
  }
}

/**
 * What the home card may leave out, read from the offer's own page once it has rendered: the
 * full-size picture (`og:image`, about 1200 px; most home cards show none, they load it lazily)
 * and the coupon, in case the card did not show it; also whether it already expired. For a coupon
 * post also its text, the store it is "Disponible en" and the link of "APLICAR CUPÓN": a button
 * that opens the store with `window.open`, caught here instead of opening a window.
 */
async function readDealPage(page: Page, href: string, isCoupon: boolean): Promise<DealPage> {
  try {
    await page.goto(new URL(href, PROMOCAJITA_HOME).toString(), { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /\/images\/offers\//.test(
          document.querySelector('meta[property="og:image"]')?.getAttribute("content") ?? "",
        ) &&
        // The offer itself has rendered (its "IR A LA OFERTA" button, or a coupon's code), with
        // its expired mark if any.
        (/ir a la oferta|aplicar cup[oó]n/i.test(document.body.innerText) ||
          document.querySelector('button[aria-label="Copiar cupón"]') !== null),
      undefined,
      { timeout: 10_000 },
    );
    const { image, couponTexts, text, link, description } = await page.evaluate((coupon) => {
      let opened: string | null = null;
      if (coupon) {
        const original = window.open;
        window.open = (url) => {
          opened ??= url === undefined ? null : String(url);
          return null;
        };
        try {
          [...document.querySelectorAll<HTMLButtonElement>("button")]
            .find((button) => /aplicar cup[oó]n/i.test(button.innerText))
            ?.click();
        } finally {
          window.open = original;
        }
      }
      return {
        text: document.body.innerText,
        image: document.querySelector('meta[property="og:image"]')?.getAttribute("content") ?? null,
        couponTexts: [
          ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Copiar cupón"]'),
        ].map((button) => button.innerText),
        link: opened,
        description:
          document.querySelector<HTMLElement>(".offer-detail-description")?.innerText ?? null,
      };
    }, isCoupon);
    return {
      image: image && OFFER_IMAGE.test(image) ? image : null,
      endAt: await readDealEnd(page, OBJECT_ID.exec(href)?.[1] ?? ""),
      coupon: dealCoupon(couponTexts),
      expired: EXPIRED_PAGE.test(text),
      link: link && /^https?:\/\//i.test(link) ? link : null,
      store: /Disponible en\s*\n+\s*([^\n]+)/.exec(text)?.[1]?.trim() || null,
      description:
        description
          ?.replace(/\n\s*\n+/g, "\n\n")
          .trim()
          .slice(0, 5000) || null,
    };
  } catch {
    return NOTHING;
  }
}

export const promocajita: Source = {
  name: "promocajita",
  read: ({ isSeen, since }) =>
    withPage(async (page) => {
      const cards = await readCards(page);
      const offers = parsePromocajita(cards, new Date());
      const hrefOf = new Map(cards.map((c) => [OBJECT_ID.exec(c.href)?.[1], c.href]));

      const pending = offers
        .filter((o) => !isSeen(o.sourceId) && o.publishedAt >= since)
        .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
        .slice(0, MAX_DEAL_PAGES);
      for (const offer of pending) {
        const href = hrefOf.get(offer.sourceId);
        if (!href) continue;
        const deal = await readDealPage(page, href, offer.couponPost !== undefined);
        const { image, coupon, expired } = deal;
        offer.endAt = expired ? new Date() : (deal.endAt ?? offer.endAt);
        // The card's thumbnail (300 px) is the fallback when the page gives no picture.
        if (image) offer.imageUrl = image;
        // The card's coupon reaches every offer, also those past MAX_DEAL_PAGES; the page fills in.
        offer.coupon ??= coupon;
        if (offer.couponPost) {
          offer.link ??= deal.link;
          // The page names the store ("Disponible en Eneba"); the title is only a guess.
          offer.shop = deal.store ?? offer.shop;
          offer.couponPost.description = deal.description;
        }
      }
      return offers;
    }),
};
