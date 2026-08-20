/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Minimal GitHub REST client for the grammar drift check.
 *
 * A full sweep issues well over a hundred sequential requests, so transient failures are expected
 * and are retried with backoff. Permanent failures are never retried and never swallowed: the
 * caller has to be able to tell "upstream moved on" apart from "we could not find out".
 */

/** Results collected across every page that was read. */
export interface GitHubPagedResult<T> {
	items: T[];
	/**
	 * `false` when the walk stopped with pages still unread, either because the page budget ran
	 * out or because `stopWhen` reported that enough had been read.
	 */
	complete: boolean;
}

export interface GitHubClient {
	/** GETs JSON, retrying transient failures and throwing for permanent ones. */
	getJson<T>(url: string): Promise<T>;
	/** Like `getJson`, but resolves to `undefined` when the resource does not exist. */
	tryGetJson<T>(url: string): Promise<T | undefined>;
	/**
	 * Follows `Link: rel="next"` until the last page, `maxPages`, or `stopWhen` reports that
	 * enough has been read, whichever comes first.
	 */
	getPaged<T>(url: string, maxPages: number, stopWhen?: (items: T[]) => boolean): Promise<GitHubPagedResult<T>>;
}

export interface GitHubClientOptions {
	/** Token used to raise the rate limit. Unauthenticated runs get 60 requests per hour. */
	token?: string | undefined;
	fetch?: typeof globalThis.fetch;
	sleep?: (milliseconds: number) => Promise<void>;
	random?: () => number;
	/** Abort a single attempt after this long. */
	timeoutInMilliseconds?: number;
	/** Total attempts per request, including the first. */
	maxAttempts?: number;
	/** Upper bound on a single backoff or rate-limit wait. */
	maxRetryDelayInMilliseconds?: number;
}

/** One successful response, already parsed. */
interface JsonResult<T> {
	/** `true` when the request was allowed to resolve a missing resource and did. */
	notFound: boolean;
	body: T | undefined;
	nextUrl: string | undefined;
}

const DEFAULT_TIMEOUT_IN_MILLISECONDS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_MAX_RETRY_DELAY_IN_MILLISECONDS = 60_000;
const BASE_RETRY_DELAY_IN_MILLISECONDS = 1_000;

/** Statuses that indicate a temporary problem rather than a wrong request. */
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Creates a client bound to the given options. Every dependency the tests need to control is
 * injectable and defaults to the real implementation.
 */
export function createGitHubClient(options: GitHubClientOptions = {}): GitHubClient {
	const doFetch = options.fetch ?? globalThis.fetch;
	const sleep = options.sleep ?? (milliseconds => new Promise<void>(resolve => setTimeout(resolve, milliseconds)));
	const random = options.random ?? Math.random;
	const timeoutInMilliseconds = options.timeoutInMilliseconds ?? DEFAULT_TIMEOUT_IN_MILLISECONDS;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const maxRetryDelayInMilliseconds = options.maxRetryDelayInMilliseconds ?? DEFAULT_MAX_RETRY_DELAY_IN_MILLISECONDS;

	const headers: Record<string, string> = {
		'User-Agent': 'vscode-grammar-drift-check',
		'Accept': 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28'
	};
	if (options.token) {
		headers['Authorization'] = 'Bearer ' + options.token;
	}

	function transientError(error: unknown, url: string): Error {
		return new Error(`${error instanceof Error ? error.message : String(error)} for ${url}`);
	}

	/**
	 * Performs one GET, including the body read, retrying everything transient.
	 *
	 * The body is parsed inside the retry loop on purpose: a connection reset part-way through a
	 * response is exactly as transient as one during the request itself, and reading it outside
	 * would leave a retryable failure unretried.
	 */
	async function requestJson<T>(url: string, allowNotFound: boolean): Promise<JsonResult<T>> {
		let lastError: Error | undefined;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			let response: Response;
			try {
				response = await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutInMilliseconds) });
			} catch (error) {
				// Network failures and the per-attempt timeout are both transient by nature.
				lastError = transientError(error, url);
				if (attempt === maxAttempts) {
					break;
				}
				await sleep(backoffDelay(attempt, random, maxRetryDelayInMilliseconds));
				continue;
			}

			const notFound = allowNotFound && response.status === 404;
			if (response.ok || notFound) {
				let body: T | undefined;
				try {
					body = notFound ? undefined : await response.json() as T;
				} catch (error) {
					lastError = transientError(error, url);
					if (attempt === maxAttempts) {
						break;
					}
					await sleep(backoffDelay(attempt, random, maxRetryDelayInMilliseconds));
					continue;
				}
				return { notFound, body, nextUrl: nextPageUrl(response.headers.get('link')) };
			}

			// `describeFailure` decides whether this really is a rate limit, so the remediation hint
			// is attached to `lastError` and survives to the final attempt.
			lastError = new Error(`${describeFailure(response, options.token)} for ${url}`);
			if (!isRetryableResponse(response)) {
				throw lastError;
			}
			const requestedDelay = retryDelayFromHeaders(response, Date.now());
			const delay = requestedDelay ?? backoffDelay(attempt, random, maxRetryDelayInMilliseconds);
			if (delay > maxRetryDelayInMilliseconds) {
				// Waiting out a long rate-limit window would hang the job. Report it instead of
				// pretending the request simply failed.
				throw new Error(`${lastError.message}: retry after ${Math.round(delay / 1000)}s exceeds the ${Math.round(maxRetryDelayInMilliseconds / 1000)}s limit`);
			}
			if (attempt === maxAttempts) {
				break;
			}
			await sleep(delay);
		}
		throw lastError ?? new Error(`request failed for ${url}`);
	}

	return {
		async getJson<T>(url: string): Promise<T> {
			return (await requestJson<T>(url, false)).body as T;
		},

		async tryGetJson<T>(url: string): Promise<T | undefined> {
			const result = await requestJson<T>(url, true);
			return result.notFound ? undefined : result.body;
		},

		async getPaged<T>(url: string, maxPages: number, stopWhen?: (items: T[]) => boolean): Promise<GitHubPagedResult<T>> {
			const items: T[] = [];
			let nextUrl: string | undefined = url;
			for (let page = 0; page < maxPages && nextUrl; page++) {
				const result: JsonResult<T[]> = await requestJson<T[]>(nextUrl, false);
				items.push(...(result.body ?? []));
				nextUrl = result.nextUrl;
				if (stopWhen?.(items)) {
					// Everything the caller asked for is already in hand; the rest of the history
					// would be paid for and thrown away.
					break;
				}
			}
			return { items, complete: nextUrl === undefined };
		}
	};
}

/** Exponential backoff with full jitter, so parallel jobs do not retry in lockstep. */
function backoffDelay(attempt: number, random: () => number, maximum: number): number {
	const ceiling = Math.min(BASE_RETRY_DELAY_IN_MILLISECONDS * 2 ** (attempt - 1), maximum);
	return Math.round(ceiling * (0.5 + random() * 0.5));
}

function isRetryableResponse(response: Response): boolean {
	return RETRYABLE_STATUSES.has(response.status) || isRateLimited(response);
}

/**
 * GitHub signals the primary rate limit with 403 or 429 plus an exhausted remaining count, and
 * secondary limits with 403 or 429 plus `retry-after` while the remaining count is still positive.
 */
function isRateLimited(response: Response): boolean {
	if (response.status !== 403 && response.status !== 429) {
		return false;
	}
	return response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after');
}

/** The wait GitHub asked for, in milliseconds, or `undefined` when it did not ask for one. */
function retryDelayFromHeaders(response: Response, now: number): number | undefined {
	const retryAfter = Number(response.headers.get('retry-after'));
	if (Number.isFinite(retryAfter) && retryAfter > 0) {
		return retryAfter * 1000;
	}
	const reset = Number(response.headers.get('x-ratelimit-reset'));
	if (response.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset > 0) {
		return Math.max(0, reset * 1000 - now);
	}
	return undefined;
}

function rateLimitMessage(response: Response, token: string | undefined): string {
	return token
		? `GitHub API rate limit exceeded (${response.status})`
		: `GitHub API rate limit exceeded (${response.status}). Set GITHUB_TOKEN to raise the limit.`;
}

function describeFailure(response: Response, token: string | undefined): string {
	return isRateLimited(response) ? rateLimitMessage(response, token) : `${response.status} ${response.statusText}`;
}

/** Extracts the `rel="next"` target from a `Link` header. */
export function nextPageUrl(link: string | null): string | undefined {
	if (!link) {
		return undefined;
	}
	for (const entry of link.split(',')) {
		const match = /^\s*<(?<url>[^>]+)>\s*;\s*rel="next"/.exec(entry);
		if (match?.groups) {
			return match.groups.url;
		}
	}
	return undefined;
}
