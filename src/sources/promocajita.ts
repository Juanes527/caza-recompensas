import type { Page } from "playwright";

import { copAmounts, relativeTime, withPage } from "../browser.ts";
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

/** The card lists its shipping facts as lines: "Envío gratis", "Elegible Envío gratis", "Requiere Casillero". */
function hasLine(text: string, pattern: RegExp): boolean {
  return text.split("\n").some((line) => pattern.test(line.trim()));
}

/** The card's "OFERTA EXPIRADA" mark; the offer page says "La oferta expiró hace …". */
const EXPIRED_LINE = /^oferta expirada$/i;
const EXPIRED_PAGE = /la oferta expir[oó]/i;
const FREE_LINE = /^gratis$/i;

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
    if (!id || title.length < 5 || !card.link || !/^https?:\/\//i.test(card.link)) continue;

    // A free deal shows "GRATIS" in place of the price, and its old price after it.
    const amounts = copAmounts(card.text);
    const [price, other] = hasLine(card.text, FREE_LINE) ? [0, ...amounts] : amounts;
    offers.push({
      source: "promocajita",
      sourceId: id,
      title,
      link: card.link,
      shop: /Tienda\s+([^\n|]+)/.exec(card.text)?.[1]?.trim() ?? null,
      price: price ?? null,
      normalPrice: price !== undefined && other !== undefined && other > price ? other : null,
      currency: "COP",
      coupon: dealCoupon(card.coupons),
      category: card.category?.replace(/\s+/g, " ").trim() || null,
      freeShipping: hasLine(card.text, /^env[ií]o gratis$/i),
      freeShippingEligible: hasLine(card.text, /^elegible\s+env[ií]o gratis$/i),
      requiresMailbox: hasLine(card.text, /^requiere\s+casillero$/i),
      // Promocajita shows no Prime mark.
      requiresPrime: false,
      publishedAt: createdAt(id) ?? relativeTime(card.text, now),
      // No end date is shown, only that the offer already ended: then it ends now (skipped).
      endAt: hasLine(card.text, EXPIRED_LINE) ? now : null,
      imageUrl: card.image,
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

type DealPage = { image: string | null; coupon: string | null; expired: boolean };

/**
 * What the home card may leave out, read from the offer's own page once it has rendered: the
 * full-size picture (`og:image`, about 1200 px; most home cards show none, they load it lazily)
 * and the coupon, in case the card did not show it; also whether it already expired.
 */
async function readDealPage(page: Page, href: string): Promise<DealPage> {
  try {
    await page.goto(new URL(href, PROMOCAJITA_HOME).toString(), { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () =>
        /\/images\/offers\//.test(
          document.querySelector('meta[property="og:image"]')?.getAttribute("content") ?? "",
        ) &&
        // The offer itself has rendered (its "IR A LA OFERTA" button), with its expired mark if any.
        /ir a la oferta/i.test(document.body.innerText),
      undefined,
      { timeout: 10_000 },
    );
    const { image, couponTexts, text } = await page.evaluate(() => ({
      text: document.body.innerText,
      image: document.querySelector('meta[property="og:image"]')?.getAttribute("content") ?? null,
      couponTexts: [
        ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Copiar cupón"]'),
      ].map((button) => button.innerText),
    }));
    return {
      image: image && OFFER_IMAGE.test(image) ? image : null,
      coupon: dealCoupon(couponTexts),
      expired: EXPIRED_PAGE.test(text),
    };
  } catch {
    return { image: null, coupon: null, expired: false };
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
        const { image, coupon, expired } = await readDealPage(page, href);
        if (expired) offer.endAt = new Date();
        // The card's thumbnail (300 px) is the fallback when the page gives no picture.
        if (image) offer.imageUrl = image;
        // The card's coupon reaches every offer, also those past MAX_DEAL_PAGES; the page fills in.
        offer.coupon ??= coupon;
      }
      return offers;
    }),
};
