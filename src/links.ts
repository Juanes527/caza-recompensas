import type { SourceOffer } from "./types.ts";

const USER_AGENT = "Mozilla/5.0 (compatible; CazaRecompensas/0.1)";
const MAX_HOPS = 6;
const TRACKING =
  /^(utm_|fbclid$|gclid$|tag$|ref$|ref_$|linkcode$|linkid$|camp$|creative$|th$|psc$)/i;

/**
 * Follows redirects (short affiliate links) up to the store page and strips
 * tracking and affiliate parameters. Only for reporting and dedupe keys:
 * The destination site cleans the link again and adds its own affiliate code.
 */
export async function resolveStoreUrl(link: string): Promise<string> {
  return clean(await follow(unwrapLoginWall(link)));
}

/** Where a link ends after its redirects, with every parameter it got on the way. */
async function follow(link: string): Promise<URL> {
  let url = new URL(link);
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new Error("unsupported protocol");
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel();
    const next = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !next) return url;
    url = new URL(next, url);
    // Asking for the product again would only be sent back to the wall.
    const behind = unwrapLoginWall(url.toString());
    if (behind !== url.toString()) return new URL(behind);
  }
  throw new Error("too many redirects");
}

/** Where stores send robots and failed requests instead of the product. */
const ERROR_PAGE =
  /\/(?:n\/)?error\b|[?&]statuscode=|validatecaptcha|\/captcha\b|account-verification|access-denied/i;

export function looksLikeErrorPage(link: string): boolean {
  return ERROR_PAGE.test(link);
}

/**
 * Some communities link to their own Mercado Libre profile (/social/<name>), with the product they
 * mean shown first as the "featured" card; the `ref` parameter is what picks it, so the page is
 * read before any parameter is dropped. Returns that product's address and its picture from
 * Mercado Libre, or null when the page features none.
 */
export function featuredProduct(html: string): { link: string; imageUrl: string | null } | null {
  const start = html.indexOf('class="rl-card-featured"');
  if (start < 0) return null;
  const href =
    /href="(https:\/\/[a-z.]*mercadolibre\.com\.co\/[^"]*?(?:\/p\/MCO|\/up\/MCOU|\/MCO-)\d+[^"]*)"/.exec(
      html.slice(start),
    )?.[1];
  if (!href) return null;
  const product = new URL(href.replaceAll("&amp;", "&"));
  // A /up/ address names its listing in pdp_filters; everything else is tracking.
  const listing = product.searchParams.get("pdp_filters");
  product.search = listing ? `?${new URLSearchParams({ pdp_filters: listing })}` : "";
  product.hash = "";
  // og:image is a 250 px version of the card's picture; the same file exists at about 1000 px.
  const picture = /property="og:image"\s+content="(https:\/\/http2\.mlstatic\.com\/[^"]+)"/.exec(
    html,
  )?.[1];
  return {
    link: product.toString(),
    imageUrl:
      picture?.replace(/\/D_NQ_NP_(?!2X_)(.+)-[A-Z]\.(webp|jpg)$/, "/D_NQ_NP_2X_$1-F.$2") ?? null,
  };
}

const ML_PROFILE = /(^|\.)mercadolibre\.com\.co\/social\//i;
const ML_SHORT_HOST = /^meli\.la$/i;

/**
 * The offer as the destination should get it: its link resolved to the store and, when it pointed
 * to a Mercado Libre profile, the featured product and Mercado Libre's picture of it in place of
 * the community's. Null when a product's link cannot be turned into the product: sending a profile
 * would publish a link to another community. A coupon needs no link, so it just loses it.
 */
export async function toStoreOffer(offer: SourceOffer): Promise<SourceOffer | null> {
  if (!offer.link) return offer;
  const without = () => (offer.couponPost ? { ...offer, link: null } : null);
  try {
    const url = await follow(unwrapLoginWall(unwrapAwin(offer.link)));
    const isShort = ML_SHORT_HOST.test(new URL(offer.link).hostname);
    if (!ML_PROFILE.test(url.hostname + url.pathname)) {
      // Mercado Libre's short link that lands on a robot check would lead to the profile again.
      if (isShort && looksLikeErrorPage(url.toString())) return without();
      return { ...offer, link: await resolveOrKeep(offer.link) };
    }
    if (offer.couponPost) return without();
    const page = await fetch(url, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    const product = page.ok ? featuredProduct(await page.text()) : null;
    if (!product) return null;
    return { ...offer, link: product.link, imageUrl: product.imageUrl ?? offer.imageUrl };
  } catch {
    if (ML_SHORT_HOST.test(new URL(offer.link).hostname)) return without();
    return { ...offer, link: await resolveOrKeep(offer.link) };
  }
}

/**
 * The store link of a post, for the destination site. Short links (link.amazon, amzn.to…) go
 * through several redirects that the destination's own fetcher cannot always follow, so they are
 * resolved here, where it works. When the store answers with an error page or the resolution
 * fails, the original link is kept: sending a link to an error page would publish a broken offer.
 */
export async function resolveOrKeep(raw: string): Promise<string> {
  const link = unwrapLoginWall(unwrapAwin(raw));
  try {
    const resolved = await resolveStoreUrl(link);
    return looksLikeErrorPage(resolved) ? link : resolved;
  } catch {
    return link;
  }
}

/**
 * Awin deep links (www.awin1.com/cread.php?…&ued=<product>) carry the product link in `ued`.
 * It is read from there instead of following the redirect: following it would record a click for
 * the poster's Awin account, and when Awin does not answer the link would be left on awin1.com.
 */
export function unwrapAwin(link: string): string {
  try {
    const url = new URL(link);
    if (!/(^|\.)awin1\.com$/i.test(url.hostname) || url.pathname !== "/cread.php") return link;
    const product = url.searchParams.get("ued");
    return product && /^https?:\/\//i.test(product) ? product : link;
  } catch {
    return link;
  }
}

/**
 * Mercado Libre sometimes hands out its "verify your account" page instead of the product, with the
 * product's address in `go`. That address is what a visitor gets the link to; only one on Mercado
 * Libre is taken.
 */
export function unwrapLoginWall(link: string): string {
  try {
    const url = new URL(link);
    const onMercadoLibre = (host: string) => /(^|\.)mercadolibre\.com\.co$/i.test(host);
    if (!onMercadoLibre(url.hostname) || !url.pathname.startsWith("/gz/account-verification")) {
      return link;
    }
    const go = new URL(url.searchParams.get("go") ?? "");
    return go.protocol === "https:" && onMercadoLibre(go.hostname) ? go.toString() : link;
  } catch {
    return link;
  }
}

export function clean(url: URL): string {
  const out = new URL(url);
  for (const key of [...out.searchParams.keys()]) {
    if (TRACKING.test(key)) out.searchParams.delete(key);
  }
  out.hash = "";
  const asin = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/.exec(out.pathname)?.[1];
  if (/(^|\.)amazon\./.test(out.hostname) && asin) return `https://${out.hostname}/dp/${asin}`;
  return out.toString();
}

/**
 * Amazon Associates "OneLink" sometimes wraps the real product link in another country's store
 * (amazon.co.uk/…?ar_su=<the amazon.com link>). The wrapped link is the one the post meant.
 */
export function unwrapAmazonOnelink(link: string): string {
  try {
    const wrapped = new URL(link).searchParams.get("ar_su");
    return wrapped && /^https?:\/\//i.test(wrapped) ? wrapped : link;
  } catch {
    return link;
  }
}
