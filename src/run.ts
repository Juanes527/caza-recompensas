import type { IngestOutcome } from "./destination.ts";
import type { SeenPosts } from "./state.ts";
import type { SourceOffer } from "./types.ts";

export type RunSummary = {
  read: number;
  /** Offers left out before sending, by source and then by why (see SkipReason). */
  skipped: Record<string, Partial<Record<SkipReason, number>>>;
  published: number;
  duplicates: number;
  rejected: Record<string, number>;
  retry: number;
  /** Why the run stopped early, if it did. */
  stopped: "capped" | "fatal" | "budget" | null;
  detail: string | null;
};

export type SkipReason = "seen" | "ended" | "too_old";
type SelectOptions = { seen: SeenPosts; now: Date; maxAgeMs?: number };

/** Why a post is not worth sending now, or null when it is. */
export function skipReason(offer: SourceOffer, options: SelectOptions): SkipReason | null {
  const { seen, now, maxAgeMs } = options;
  if (seen.has(offer)) return "seen";
  if (offer.endAt !== null && offer.endAt.getTime() <= now.getTime()) return "ended";
  if (maxAgeMs !== undefined && now.getTime() - offer.publishedAt.getTime() > maxAgeMs) {
    return "too_old";
  }
  return null;
}

/** The posts worth sending now: unseen, not ended and recent, oldest first. */
export function selectOffers(offers: SourceOffer[], options: SelectOptions): SourceOffer[] {
  return offers
    .filter((o) => skipReason(o, options) === null)
    .sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime());
}

export type RunDeps = {
  offers: SourceOffer[];
  ingest: (offer: SourceOffer) => Promise<IngestOutcome>;
  seen: SeenPosts;
  now?: () => Date;
  /** Only posts at most this old (ms). */
  maxAgeMs?: number;
  /** Queue: wait this long (ms) after each published offer before the next one. */
  gapMs?: number;
  /** Short pause (ms) after an offer that was not published, so the stores are not hit in a burst. */
  politeMs?: number;
  /** Epoch ms after which no new offer is started; the rest waits for the next run. */
  deadline?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

/**
 * Sends the selected offers (see selectOffers) to the destination site, oldest first so the feed
 * keeps their order, as a queue: after each published offer it waits `gapMs`.
 * A post is remembered once the destination site has settled it (published, duplicate or ended);
 * a rejection or a failure that may pass (server or network trouble) is retried next run.
 */
export async function runOnce(deps: RunDeps): Promise<RunSummary> {
  const {
    offers,
    ingest,
    seen,
    now = () => new Date(),
    gapMs = 0,
    politeMs = 0,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = () => {},
  } = deps;
  const summary: RunSummary = {
    read: offers.length,
    skipped: {},
    published: 0,
    duplicates: 0,
    rejected: {},
    retry: 0,
    stopped: null,
    detail: null,
  };

  const options = { seen, now: now(), maxAgeMs: deps.maxAgeMs };
  for (const offer of offers) {
    const reason = skipReason(offer, options);
    if (reason === null) continue;
    const bySource = (summary.skipped[offer.source] ??= {});
    bySource[reason] = (bySource[reason] ?? 0) + 1;
  }
  const pending = selectOffers(offers, options);

  for (const [index, offer] of pending.entries()) {
    if (deps.deadline !== undefined && now().getTime() >= deps.deadline) {
      summary.stopped = "budget";
      break;
    }
    const outcome = await ingest(offer);
    const why =
      outcome.kind === "rejected"
        ? ` (${outcome.reason})`
        : outcome.kind === "retry" || outcome.kind === "fatal"
          ? ` (${outcome.detail})`
          : "";
    log(`${offer.source}#${offer.sourceId} ${offer.title.slice(0, 50)} -> ${outcome.kind}${why}`);

    if (outcome.kind === "capped" || outcome.kind === "fatal") {
      summary.stopped = outcome.kind;
      summary.detail = outcome.kind === "fatal" ? outcome.detail : null;
      break;
    }
    if (outcome.kind === "retry") {
      summary.retry += 1;
      summary.detail = outcome.detail;
    } else {
      // Only a verdict that cannot change is remembered. A rejection (no picture, a store that is
      // not registered yet, a store's error page) can be fixed by the next deploy or by adding the
      // store, so the offer is tried again on the next runs while it is still recent; the
      // destination rejects duplicates anyway. An ended deal never comes back.
      if (outcome.kind !== "rejected" || outcome.reason === "expired") seen.add(offer);
      if (outcome.kind === "published") summary.published += 1;
      else if (outcome.kind === "duplicate") summary.duplicates += 1;
      else summary.rejected[outcome.reason] = (summary.rejected[outcome.reason] ?? 0) + 1;
    }
    const wait = outcome.kind === "published" ? gapMs : politeMs;
    if (wait > 0 && index < pending.length - 1) await sleep(wait);
  }
  return summary;
}
