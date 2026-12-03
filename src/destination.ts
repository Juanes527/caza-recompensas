import type { SourceOffer } from "./types.ts";

export type IngestConfig = {
  /** Site origin, e.g. https://example.com */
  baseUrl: string;
  secret: string;
  fetch?: typeof fetch;
};

/** What the destination site answered to one offer, reduced to what the run has to decide. */
export type IngestOutcome =
  | { kind: "published"; slug: string }
  | { kind: "duplicate"; slug: string }
  /** Will never be publishable (expired, unknown store, no images…): do not try again. */
  | { kind: "rejected"; reason: string }
  /** Hourly cap reached: stop the run, keep the rest for the next one. */
  | { kind: "capped" }
  /** Server or network trouble: try this offer again next run. */
  | { kind: "retry"; detail: string }
  /** The bot cannot work at all (bad secret, endpoint off): stop and report. */
  | { kind: "fatal"; detail: string };

/** The destination may be a small free instance (0.1 CPU): one offer can take tens of seconds. */
const TIMEOUT_MS = 120_000;
/** A free instance that slept wakes up in about a minute. */
const WAKE_TIMEOUT_MS = 120_000;

export function ingestConfigFromEnv(env: NodeJS.ProcessEnv = process.env): IngestConfig {
  const baseUrl = env.TARGET_URL;
  const secret = env.BOT_INGEST_SECRET;
  if (!baseUrl || !secret) throw new Error("TARGET_URL and BOT_INGEST_SECRET are required");
  return { baseUrl, secret };
}

/**
 * Wakes the destination before the queue starts: a free instance sleeps after some idle minutes and
 * its first request waits for it to start. Best effort: a failure here only means the first offer
 * waits instead (or is retried next run), so it is reported and ignored.
 */
export async function wakeDestination(config: IngestConfig): Promise<boolean> {
  try {
    const response = await (config.fetch ?? fetch)(new URL("/health", config.baseUrl), {
      signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * What the destination expects for a coupon post (kind "coupon"): the code, its discount, the
 * post's text and a picture; the link only when the post has one. Null when it cannot be sent:
 * the destination requires a picture, as for products (no_images).
 */
export function couponBody(offer: SourceOffer): Record<string, unknown> | null {
  const post = offer.couponPost;
  if (!post || !offer.coupon || !offer.imageUrl) return null;
  return {
    kind: "coupon",
    title: offer.title,
    couponCode: offer.coupon,
    ...(offer.link && { link: offer.link }),
    ...(offer.shop && { store: offer.shop }),
    discountType: post.discountType,
    discount: post.discount,
    ...(post.currency && { currency: post.currency }),
    ...(post.description && { description: post.description }),
    ...(offer.category && { category: offer.category }),
    ...(offer.endAt && { endAt: offer.endAt.toISOString() }),
    imageUrl: offer.imageUrl,
  };
}

/**
 * "gratis" that is not about the shipping, a second item ("lleva otro gratis", 2x1) nor a gift
 * with a purchase ("Xiaomi 15 + GRATIS Scooter").
 */
const FREE_TITLE = /\bgratis\b/i;
const NOT_FREE_ITSELF =
  /env[ií]o\s+gratis|\+\s*gratis|\b(?:otr[oa]s?|segund[oa]|lleva\w*|regalo)\s+(?:\S+\s+)?gratis|\b\d\s*x\s*\d\b/i;

/**
 * The price to send: the post's own, or 0 when it shows none but its title says the deal itself
 * is free ("Epic games: Juegos misteriosos gratis…": Promocajita shows no price nor "GRATIS" mark
 * for it). A deal with a price is never made free by its title.
 */
export function priceToSend(offer: Pick<SourceOffer, "price" | "title">): number | null {
  if (offer.price !== null) return offer.price;
  return FREE_TITLE.test(offer.title) && !NOT_FREE_ITSELF.test(offer.title) ? 0 : null;
}

function productBody(offer: SourceOffer): Record<string, unknown> {
  const price = priceToSend(offer);
  return {
    link: offer.link,
    title: offer.title,
    ...(offer.coupon && { couponCode: offer.coupon }),
    // Names a new store only when its page cannot be read and the link's domain carries the name.
    ...(offer.shop && { store: offer.shop }),
    ...(offer.category && { category: offer.category }),
    ...(offer.freeShipping && { freeShipping: true }),
    ...(offer.freeShippingEligible && { freeShippingEligible: true }),
    ...(offer.requiresMailbox && { requiresMailbox: true }),
    ...(offer.requiresPrime && { requiresPrime: true }),
    // 0 is a free deal: sent, so the destination lists it as free.
    ...(price !== null && { currentPrice: price }),
    ...(price !== null &&
      offer.normalPrice !== null &&
      offer.normalPrice > price && { originalPrice: offer.normalPrice }),
    ...(offer.endAt && { endAt: offer.endAt.toISOString() }),
    ...(offer.imageUrl && { imageUrl: offer.imageUrl }),
  };
}

export async function ingestOffer(
  config: IngestConfig,
  offer: SourceOffer,
): Promise<IngestOutcome> {
  let body: Record<string, unknown>;
  if (offer.couponPost) {
    const coupon = couponBody(offer);
    if (!coupon) return { kind: "rejected", reason: "no_images" };
    body = coupon;
  } else {
    body = productBody(offer);
  }

  let response: Response;
  try {
    response = await (config.fetch ?? fetch)(new URL("/api/bot/ingest", config.baseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: "retry", detail: String(error) };
  }

  const answer: unknown = await response.json().catch(() => null);
  const field = (name: string) =>
    typeof answer === "object" && answer !== null && name in answer
      ? String((answer as Record<string, unknown>)[name])
      : "";

  switch (response.status) {
    case 201:
      return { kind: "published", slug: field("slug") };
    case 409:
      return { kind: "duplicate", slug: field("slug") };
    case 422:
      return { kind: "rejected", reason: field("reason") || "unprocessable" };
    case 429:
      return { kind: "capped" };
    case 400:
      // Our own request was malformed: this offer will never go through.
      return { kind: "rejected", reason: `bad_request:${field("fields")}` };
    case 401:
    case 503:
      return { kind: "fatal", detail: `HTTP ${response.status}` };
    default:
      return { kind: "retry", detail: `HTTP ${response.status}` };
  }
}
