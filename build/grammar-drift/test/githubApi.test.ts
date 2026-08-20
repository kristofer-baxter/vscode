/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { suite, test } from 'node:test';
import { createGitHubClient, nextPageUrl, type GitHubClientOptions } from '../githubApi.ts';

interface StubResponse {
	status?: number;
	body?: unknown;
	headers?: Record<string, string>;
	error?: string;
}

interface Harness {
	client: ReturnType<typeof createGitHubClient>;
	urls: string[];
	delays: number[];
}

/** Builds a client whose responses, clock and jitter are all scripted. */
function createHarness(responses: StubResponse[], options: GitHubClientOptions = {}): Harness {
	const urls: string[] = [];
	const delays: number[] = [];
	const queue = [...responses];
	const client = createGitHubClient({
		maxAttempts: 3,
		random: () => 1,
		sleep: async milliseconds => { delays.push(milliseconds); },
		fetch: async url => {
			urls.push(String(url));
			const next = queue.shift();
			if (!next) {
				throw new Error(`unexpected request to ${url}`);
			}
			if (next.error) {
				throw new Error(next.error);
			}
			return new Response(next.body === undefined ? '' : JSON.stringify(next.body), {
				status: next.status ?? 200,
				headers: next.headers
			});
		},
		...options
	});
	return { client, urls, delays };
}

suite('github api client', () => {
	test('retries a server error and returns the eventual success', async () => {
		const harness = createHarness([
			{ status: 502 },
			{ status: 200, body: { default_branch: 'main' } }
		]);

		assert.deepStrictEqual(await harness.client.getJson('https://api.github.com/repos/owner/repository'), { default_branch: 'main' });
		assert.strictEqual(harness.urls.length, 2);
		assert.deepStrictEqual(harness.delays, [1000]);
	});

	test('retries a dropped connection and backs off exponentially', async () => {
		const harness = createHarness([
			{ error: 'fetch failed' },
			{ error: 'fetch failed' },
			{ status: 200, body: [] }
		]);

		assert.deepStrictEqual(await harness.client.getJson('https://api.github.com/repos/owner/repository/commits'), []);
		assert.deepStrictEqual(harness.delays, [1000, 2000]);
	});

	test('honours the retry-after header of a secondary rate limit', async () => {
		const harness = createHarness([
			{ status: 429, headers: { 'retry-after': '7', 'x-ratelimit-remaining': '4999' } },
			{ status: 200, body: { ok: true } }
		]);

		assert.deepStrictEqual(await harness.client.getJson('https://api.github.com/repos/owner/repository'), { ok: true });
		assert.deepStrictEqual(harness.delays, [7000]);
	});

	test('waits for the reset of an exhausted primary rate limit', async () => {
		const reset = Math.ceil(Date.now() / 1000) + 30;
		const harness = createHarness([
			{ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
			{ status: 200, body: { ok: true } }
		]);

		assert.deepStrictEqual(await harness.client.getJson('https://api.github.com/repos/owner/repository'), { ok: true });
		assert.ok(harness.delays[0] > 25_000 && harness.delays[0] <= 31_000, `unexpected delay ${harness.delays[0]}`);
	});

	test('reports rather than waits out a rate limit window longer than the cap', async () => {
		const harness = createHarness(
			[{ status: 429, headers: { 'retry-after': '3600', 'x-ratelimit-remaining': '0' } }],
			{ maxRetryDelayInMilliseconds: 60_000 }
		);

		await assert.rejects(
			harness.client.getJson('https://api.github.com/repos/owner/repository'),
			/rate limit exceeded \(429\).*retry after 3600s exceeds the 60s limit/s
		);
		assert.deepStrictEqual(harness.delays, []);
	});

	test('tells an unauthenticated caller how to raise the rate limit', async () => {
		const harness = createHarness(
			[{ status: 403, headers: { 'retry-after': '600', 'x-ratelimit-remaining': '0' } }],
			{ maxRetryDelayInMilliseconds: 60_000 }
		);

		await assert.rejects(harness.client.getJson('https://api.github.com/repos/owner/repository'), /Set GITHUB_TOKEN to raise the limit/);
	});

	test('treats a 429 with no remaining quota as the primary rate limit', async () => {
		const reset = Math.ceil(Date.now() / 1000) + 20;
		const harness = createHarness([
			{ status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
			{ status: 200, body: { ok: true } }
		]);

		assert.deepStrictEqual(await harness.client.getJson('https://api.github.com/repos/owner/repository'), { ok: true });
		assert.ok(harness.delays[0] > 15_000 && harness.delays[0] <= 21_000, `unexpected delay ${harness.delays[0]}`);
	});

	test('does not call an overloaded server a rate limit just because it asked us to wait', async () => {
		const harness = createHarness([{ status: 503, headers: { 'retry-after': '120' } }], { maxRetryDelayInMilliseconds: 60_000 });

		await assert.rejects(
			harness.client.getJson('https://api.github.com/repos/owner/repository'),
			error => /503/.test((error as Error).message) && !/rate limit/.test((error as Error).message)
		);
	});

	test('still explains a rate limit after the last attempt is spent', async () => {
		const harness = createHarness([
			{ status: 403, headers: { 'retry-after': '1', 'x-ratelimit-remaining': '0' } },
			{ status: 403, headers: { 'retry-after': '1', 'x-ratelimit-remaining': '0' } },
			{ status: 403, headers: { 'retry-after': '1', 'x-ratelimit-remaining': '0' } }
		]);

		await assert.rejects(harness.client.getJson('https://api.github.com/repos/owner/repository'), /rate limit exceeded \(403\).*Set GITHUB_TOKEN/s);
		assert.strictEqual(harness.urls.length, 3);
	});

	test('retries a response whose body dies part-way through', async () => {
		let attempts = 0;
		const client = createGitHubClient({
			maxAttempts: 3,
			sleep: async () => { },
			fetch: async () => {
				attempts++;
				return attempts === 1
					? new Response('[{"sha": "a"', { status: 200, headers: { 'content-type': 'application/json' } })
					: new Response('[{"sha": "a"}]', { status: 200 });
			}
		});

		assert.deepStrictEqual(await client.getJson('https://api.github.com/repos/owner/repository/commits'), [{ sha: 'a' }]);
		assert.strictEqual(attempts, 2, 'a truncated body is as transient as a dropped connection');
	});

	test('stops paging as soon as the caller has what it came for', async () => {
		const harness = createHarness([
			{ body: [{ sha: 'a' }], headers: { link: '<https://api.github.com/page/2>; rel="next"' } },
			{ body: [{ sha: 'b' }], headers: { link: '<https://api.github.com/page/3>; rel="next"' } },
			{ body: [{ sha: 'c' }], headers: { link: '<https://api.github.com/page/4>; rel="next"' } }
		]);

		assert.deepStrictEqual(
			await harness.client.getPaged<{ sha: string }>('https://api.github.com/page/1', 9, items => items.some(item => item.sha === 'b')),
			{ items: [{ sha: 'a' }, { sha: 'b' }], complete: false }
		);
		assert.strictEqual(harness.urls.length, 2, 'the pages after the answer are never paid for');
	});

	test('does not retry a permanent failure', async () => {
		const harness = createHarness([{ status: 451, body: {} }]);

		await assert.rejects(harness.client.getJson('https://api.github.com/repos/owner/repository'), /451/);
		assert.strictEqual(harness.urls.length, 1);
	});

	test('gives up after the attempt budget and reports the last failure', async () => {
		const harness = createHarness([{ status: 503 }, { status: 503 }, { status: 503 }]);

		await assert.rejects(harness.client.getJson('https://api.github.com/repos/owner/repository'), /503/);
		assert.strictEqual(harness.urls.length, 3);
		assert.deepStrictEqual(harness.delays, [1000, 2000]);
	});

	test('separates a missing resource from a failed request', async () => {
		const missing = createHarness([{ status: 404, body: { message: 'Not Found' } }]);
		assert.strictEqual(await missing.client.tryGetJson('https://api.github.com/repos/owner/repository/contents/gone.tmLanguage'), undefined);
		assert.strictEqual(missing.urls.length, 1);

		const failed = createHarness([{ status: 500 }, { status: 500 }, { status: 500 }]);
		await assert.rejects(failed.client.tryGetJson('https://api.github.com/repos/owner/repository'), /500/);
	});

	test('follows the link header until the history ends', async () => {
		const harness = createHarness([
			{ body: [{ sha: 'a' }], headers: { link: '<https://api.github.com/page/2>; rel="next", <https://api.github.com/page/9>; rel="last"' } },
			{ body: [{ sha: 'b' }], headers: { link: '<https://api.github.com/page/1>; rel="prev"' } }
		]);

		assert.deepStrictEqual(await harness.client.getPaged('https://api.github.com/page/1', 5), {
			items: [{ sha: 'a' }, { sha: 'b' }],
			complete: true
		});
		assert.deepStrictEqual(harness.urls, ['https://api.github.com/page/1', 'https://api.github.com/page/2']);
	});

	test('reports an exhausted page budget as incomplete instead of as the whole history', async () => {
		const harness = createHarness([
			{ body: [{ sha: 'a' }], headers: { link: '<https://api.github.com/page/2>; rel="next"' } },
			{ body: [{ sha: 'b' }], headers: { link: '<https://api.github.com/page/3>; rel="next"' } }
		]);

		assert.deepStrictEqual(await harness.client.getPaged('https://api.github.com/page/1', 2), {
			items: [{ sha: 'a' }, { sha: 'b' }],
			complete: false
		});
	});

	test('sends the api version and authorization headers', async () => {
		let seen: Record<string, string> = {};
		const client = createGitHubClient({
			token: 'test-token',
			fetch: async (_url, init) => {
				seen = init?.headers as Record<string, string>;
				return new Response('{}', { status: 200 });
			}
		});

		await client.getJson('https://api.github.com/repos/owner/repository');
		assert.strictEqual(seen['X-GitHub-Api-Version'], '2022-11-28');
		assert.strictEqual(seen['Authorization'], 'Bearer test-token');
	});

	test('aborts an attempt that never responds', async () => {
		const client = createGitHubClient({
			maxAttempts: 1,
			timeoutInMilliseconds: 5,
			sleep: async () => { },
			fetch: (_url, init) => new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted due to timeout')));
			})
		});

		await assert.rejects(client.getJson('https://api.github.com/repos/owner/repository'), /aborted due to timeout/);
	});

	test('reads only the next relation out of a link header', () => {
		assert.deepStrictEqual(
			[
				nextPageUrl(null),
				nextPageUrl('<https://api.github.com/page/9>; rel="last"'),
				nextPageUrl('<https://api.github.com/page/2>; rel="next"')
			],
			[undefined, undefined, 'https://api.github.com/page/2']
		);
	});
});
