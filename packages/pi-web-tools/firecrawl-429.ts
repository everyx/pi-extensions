/**
 * pi-web-tools — Firecrawl 429 classification, shared by the search and fetch
 * adapters: same vendor, same signal, one reading of it.
 *
 * A Firecrawl 429 is three different things — the keyless per-IP daily quota, a
 * full concurrency queue, and (keyed) the per-minute rate limit. Only the quota
 * names itself in the body (`reason`, usually with `signup_url`). Reading every
 * 429 as quota spent the keyed pool (shared with pi-read-doc's OCR credits) on a
 * busy queue, got a second 429, and told the user to top up when the truth was
 * "retry in a few seconds".
 */

/** What one 429 says it is. */
export interface FirecrawlLimit {
	/** Free-tier/credit quota exhausted — the only case worth a keyed attempt. */
	quota: boolean;
	/** `Retry-After` formatted for a message ("7s"), when the response said so. */
	retryAfter?: string;
}

/** Classify without trusting the body: a queue-full 429 may be HTML, plain
 *  text, or empty, and a parse failure must not mask the 429 itself. */
export async function readFirecrawlLimit(response: Response): Promise<FirecrawlLimit> {
	const body: unknown = await response.json().catch(() => null);
	const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
	const quota = record.reason === "requests" || record.reason === "credits" || typeof record.signup_url === "string";
	const retryAfter = response.headers.get("retry-after")?.trim() ?? "";
	return {
		quota,
		// Only a delay in seconds: an HTTP-date would read as nonsense with an "s" on it.
		...(/^\d+$/.test(retryAfter) ? { retryAfter: `${retryAfter}s` } : {}),
	};
}

/** "HTTP 429, retry after 7s" — the parenthetical both channels build their
 *  messages from, so the same header is never described two different ways. */
export function limitDetail(limit: FirecrawlLimit): string {
	return limit.retryAfter ? `HTTP 429, retry after ${limit.retryAfter}` : "HTTP 429";
}
