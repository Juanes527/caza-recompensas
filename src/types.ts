/** An offer as published by a source community, before the destination site sees it. */
export type SourceOffer = {
  source: string;
  /** Id inside the source; with `source` it identifies the post across runs. */
  sourceId: string;
  title: string;
  /**
   * The source's outbound link. Usually an affiliate short link: never publish it as is. Only a
   * coupon post may have none (a code used at checkout, e.g. one for a bank's cards).
   */
  link: string | null;
  shop: string | null;
  price: number | null;
  normalPrice: number | null;
  currency: "COP";
  coupon: string | null;
  /** The category the source community chose, by name; null when the source shows none. */
  category: string | null;
  /** What the post says about shipping; false when it says nothing. */
  freeShipping: boolean;
  freeShippingEligible: boolean;
  requiresMailbox: boolean;
  /** A Prime deal: the price or the shipping needs Amazon Prime. */
  requiresPrime: boolean;
  publishedAt: Date;
  endAt: Date | null;
  imageUrl: string | null;
  /** Set when the post is a store coupon (a code and its discount), not a product. */
  couponPost?: CouponPost;
};

/** What a coupon post gives besides its code (`coupon`): the discount and the post's text. */
export type CouponPost = {
  discountType: "PERCENT" | "AMOUNT";
  discount: number;
  /** The amount's currency; null for a percentage. */
  currency: "COP" | "USD" | null;
  /** The post's own text: conditions and how to use it. */
  description: string | null;
};

/**
 * A source answered with its anti-bot verification page. The bot does not try to get past it: the
 * source is skipped this run with a warning, and the run does not fail for it.
 */
export class BotCheckError extends Error {}

/** A community the bot reads. */
export type Source = {
  name: string;
  /**
   * The offers currently listed. `isSeen` and `since` let a source skip the expensive part
   * (opening a post's own page) for posts already decided or older than the policy allows.
   */
  read(context: { isSeen: (sourceId: string) => boolean; since: Date }): Promise<SourceOffer[]>;
};
