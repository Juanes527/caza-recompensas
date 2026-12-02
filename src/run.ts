import type { IngestOutcome } from "./destination.ts";
import type { SeenPosts } from "./state.ts";
import type { SourceOffer } from "./types.ts";

/** What happened to the offers of one source, or of the whole run. */
export type Counts = {
  read: number;
  /** Offers left out before sending, by why (see SkipReason). */
  skipped: Partial<Record<SkipReason, number>>;
  published: number;
  duplicates: number;
  /** By the destination's reason. */
  rejected: Record<string, number>;
  retry: number;
};

/** The run's totals, and the same counts for every source that listed at least one offer. */
export type RunSummary = Counts & {
  sources: Record<string, Counts>;
  /** Why the run stopped early, if it did. */
  stopped: "capped" | "fatal" | "budget" | null;
  detail: string | null;
};

const emptyCounts = (): Counts => ({
  read: 0,
  skipped: {},
  published: 0,
  duplicates: 0,
  rejected: {},
  retry: 0,
});

const bump = <K extends string>(record: Partial<Record<K, number>>, key: K) => {
  record[key] = (record[key] ?? 0) + 1;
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
  const summary: RunSummary = { ...emptyCounts(), sources: {}, stopped: null, detail: null };
  // Every count goes to the run's totals and to the offer's source.
  const countsOf = (offer: SourceOffer) => [summary, (summary.sources[offer.source] ??= emptyCounts())];

  const options = { seen, now: now(), maxAgeMs: deps.maxAgeMs };
  for (const offer of offers) {
    const reason = skipReason(offer, options);
    for (const counts of countsOf(offer)) {
      counts.read += 1;
      if (reason !== null) bump(counts.skipped, reason);
    }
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
      for (const counts of countsOf(offer)) counts.retry += 1;
      summary.detail = outcome.detail;
    } else {
      // Only a verdict that cannot change is remembered. A rejection (no picture, a store that is
      // not registered yet, a store's error page) can be fixed by the next deploy or by adding the
      // store, so the offer is tried again on the next runs while it is still recent; the
      // destination rejects duplicates anyway. An ended deal never comes back.
      if (outcome.kind !== "rejected" || outcome.reason === "expired") seen.add(offer);
      for (const counts of countsOf(offer)) {
        if (outcome.kind === "published") counts.published += 1;
        else if (outcome.kind === "duplicate") counts.duplicates += 1;
        else bump(counts.rejected, outcome.reason);
      }
    }
    const wait = outcome.kind === "published" ? gapMs : politeMs;
    if (wait > 0 && index < pending.length - 1) await sleep(wait);
  }
  return summary;
}
