import { resolveStoreUrl } from "./links.ts";
import { policyFromEnv } from "./policy.ts";
import { selectOffers } from "./run.ts";
import { SOURCES } from "./sources/index.ts";
import { SeenPosts } from "./state.ts";

/**
 * Reads the sources and prints what the next run would send to the destination site, with the
 * same selection (recent posts, oldest first). Publishes nothing and remembers nothing.
 * `npm run dry-run [source]` reads one source; the first RESOLVE offers of each get their link
 * followed to the store.
 */
const RESOLVE = 4;
const only = process.argv[2];
const policy = policyFromEnv();
const seen = new SeenPosts(process.env.STATE_FILE ?? "seen-posts.json");
const now = new Date();

for (const source of SOURCES.filter((s) => !only || s.name === only)) {
  let offers;
  try {
    offers = await source.read({
      isSeen: (id) => seen.hasId(source.name, id),
      since: new Date(now.getTime() - policy.maxAgeMs),
    });
  } catch (error) {
    console.log(`${source.name}: FAILED ${String(error)}\n`);
    continue;
  }
  const selected = selectOffers(offers, { seen, now, maxAgeMs: policy.maxAgeMs });
  console.log(
    `${source.name}: ${offers.length} offers read, ${selected.length} would be sent ` +
      `(at most ${policy.maxAgeMs / 60_000} min old, one every ${policy.gapMs / 1_000} s)\n`,
  );

  for (const [index, o] of selected.entries()) {
    const store =
      o.link === null
        ? "(no link)"
        : index < RESOLVE
        ? await resolveStoreUrl(o.link).catch((e: unknown) => `ERROR ${String(e)}`)
        : "(not followed)";
    console.log(
      [
        `#${o.sourceId} ${o.title.slice(0, 70)}`,
        `   ${o.couponPost ? `CUPÓN ${o.couponPost.discount}${o.couponPost.discountType === "PERCENT" ? " %" : ` ${o.couponPost.currency}`} · ` : ""}` +
          `${o.shop ?? "?"} · cat ${o.category ?? "-"} · ${o.price ?? "?"} COP (before ${o.normalPrice ?? "?"})` +
          ` · image ${o.imageUrl ? "yes" : "NO"} · coupon ${o.coupon ?? "-"}${o.freeShipping ? " · ENVÍO GRATIS" : ""}${o.freeShippingEligible ? " · elegible envío gratis" : ""}${o.requiresMailbox ? " · CASILLERO" : ""}${o.requiresPrime ? " · PRIME" : ""} · posted ${o.publishedAt.toISOString()}`,
        `   ${o.link}\n   -> ${store}`,
      ].join("\n"),
    );
  }
  console.log();
}
