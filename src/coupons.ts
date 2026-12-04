import { copAmounts } from "./browser.ts";
import type { CouponPost } from "./types.ts";

/**
 * Coupon posts in every source (D-132 on the site): a post with a code that is not a product is
 * sent as a store coupon, with its discount (see couponOf).
 */

type CouponDiscount = Omit<CouponPost, "description">;

/** A title about a discount code: "Cupón de descuento en ENEBA 13%", "… CON EL CUPON MADRUGÓN". */
const COUPON_TITLE = /\bcup[oó]n(es)?\b|c[oó]digo\s+de\s+descuento/i;

export function isCouponTitle(title: string): boolean {
  return COUPON_TITLE.test(title);
}

/** "$ 11,36 USD", "$10.00 USD OFF", "10USD" → 11.36, 10, 10. */
export function usdAmounts(text: string): number[] {
  return [...text.matchAll(/(\d+(?:[.,]\d{1,2})?)\s*USD\b/gi)]
    .map((m) => Number(m[1]!.replace(",", ".")))
    .filter((n) => Number.isFinite(n) && n > 0);
}

const PERCENT = /(\d{1,3}(?:[.,]\d+)?)\s*(?:%|por\s*ciento)/i;

/**
 * The discount of a coupon post: a percentage or an amount in the title first ("13%", "10USD"),
 * else the amount the card shows ("$ 20 USD", "$10.00 USD OFF", "$20.000 COP"). The title wins
 * because the card may show the price of the product used as an example instead.
 */
export function couponDiscount(title: string, text: string): CouponDiscount | null {
  const percent = Number(PERCENT.exec(title)?.[1]?.replace(",", "."));
  if (percent > 0 && percent <= 100) {
    return { discountType: "PERCENT", discount: percent, currency: null };
  }
  for (const source of [title, text]) {
    const usd = usdAmounts(source)[0];
    if (usd !== undefined) return { discountType: "AMOUNT", discount: usd, currency: "USD" };
    const cop = copAmounts(source)[0];
    if (cop !== undefined) return { discountType: "AMOUNT", discount: cop, currency: "COP" };
  }
  return null;
}

/** "… cupón para Amazon …", "… descuento en ENEBA 13% …" → the store the title names. */
export function storeFromTitle(title: string): string | null {
  return /\b(?:para|en)\s+([A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñ&.'-]*)/.exec(title)?.[1] ?? null;
}

/**
 * The coupon of a post, or null when it is a product. A coupon has a code and a discount that can
 * be read, and either the source marks it as one (on Promocajita its price reads "15 % OFF" and its
 * button "VER CUPÓN") or it has no product price and its title is about a coupon ("… CON EL CUPON
 * MADRUGÓN"). A product "+ cupón del 15%" has a price: it stays a product.
 */
export function couponOf(post: {
  title: string;
  code: string | null;
  price: number | null;
  text: string;
  /** The source itself shows the post as a coupon. */
  marked?: boolean;
  /**
   * The discount shown where a product shows its price ("15 % OFF", "$10.00 USD OFF"): it marks
   * the post as a coupon and is its discount.
   */
  offPrice?: string | null;
  description?: string | null;
}): CouponPost | null {
  if (!post.code) return null;
  const marked = post.marked || Boolean(post.offPrice);
  if (!marked && (post.price !== null || !isCouponTitle(post.title))) return null;
  const discount =
    (post.offPrice ? couponDiscount(post.offPrice, "") : null) ??
    couponDiscount(post.title, post.text);
  return discount && { ...discount, description: post.description ?? null };
}
