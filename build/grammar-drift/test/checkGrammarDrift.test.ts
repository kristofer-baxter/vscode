/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import {
	collectGrammarInventory,
	commitsUrl,
	compareUrl,
	contentsUrl,
	createDependencies,
	createDriftOutcome,
	exitCodeFor,
	formatJsonReport,
	formatReport,
	parseArguments,
	resolveDestination,
	runGrammarDriftCheck,
	GRAMMARS_WITHOUT_PROVENANCE,
	ORPHANED_GRAMMAR_SOURCES,
	type CheckDependencies,
	type DirectoryEntry,
	type GitHubCommit,
	type GrammarDriftResult,
	type OrphanedSource
} from '../checkGrammarDrift.ts';
import type { GitHubClient, GitHubPagedResult } from '../githubApi.ts';

const EXTENSIONS_ROOT = join('/repo', 'extensions');
const NOW = Date.parse('2026-08-19T00:00:00Z');
const SCSS_PIN = 'f52ab12f7f9346cc2568129d8c4419bd3d506b47';
const SASSDOC_PIN = '303bbf0c250fe380b9e57375598cfd916110758b';

/** Builds the file a `vscode-grammar-updater` run writes, including its provenance header. */
function generatedGrammar(repoId: string, repoPath: string, sha: string): string {
	return JSON.stringify({
		information_for_contributors: [`This file has been converted from https://github.com/${repoId}/blob/master/${repoPath}`],
		version: `https://github.com/${repoId}/commit/${sha}`
	});
}

function commit(sha: string, committerDate: string, authorDate = committerDate): GitHubCommit {
	return { sha, commit: { author: { date: authorDate }, committer: { date: committerDate } } };
}

function relativize(path: string): string | undefined {
	const normalized = path.replaceAll('\\', '/');
	const root = EXTENSIONS_ROOT.replaceAll('\\', '/');
	if (normalized === root) {
		return '';
	}
	return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : undefined;
}

/** An in-memory `extensions` folder, keyed by path relative to that folder. */
function createFileSystem(files: Record<string, string>): Pick<CheckDependencies, 'readFile' | 'readDirectory'> {
	return {
		async readFile(path: string): Promise<string | undefined> {
			const relative = relativize(path);
			return relative === undefined ? undefined : files[relative];
		},
		async readDirectory(path: string): Promise<DirectoryEntry[] | undefined> {
			const relative = relativize(path);
			if (relative === undefined) {
				return undefined;
			}
			const prefix = relative === '' ? '' : `${relative}/`;
			const entries = new Map<string, DirectoryEntry>();
			for (const file of Object.keys(files)) {
				if (!file.startsWith(prefix)) {
					continue;
				}
				const rest = file.slice(prefix.length).split('/');
				entries.set(rest[0], { name: rest[0], isDirectory: rest.length > 1 });
			}
			return entries.size === 0 ? undefined : [...entries.values()];
		}
	};
}

interface UpstreamSpec {
	repositories?: Record<string, { default_branch?: string; archived?: boolean } | 'missing' | 'error'>;
	/** Commits touching a path, newest first, keyed by `repo#ref#path`. */
	history?: Record<string, GitHubCommit[]>;
	/** Paths that no longer exist upstream, keyed by `repo#ref#path`. */
	removed?: string[];
	/** Marks the history of a key as longer than the page budget. */
	incomplete?: string[];
	/**
	 * Compare answers keyed by `repo#base...head`. Keying on the operands is the point: GitHub
	 * describes `head` relative to `base`, so a request made in the wrong direction finds no
	 * answer here instead of quietly receiving one that reads plausibly.
	 */
	compare?: Record<string, { status?: string; ahead_by?: number; behind_by?: number }>;
}

function createGitHub(spec: UpstreamSpec): GitHubClient {
	const parse = (url: string) => {
		const parsed = new URL(url);
		const [, , repoOwner, repoName, resource] = parsed.pathname.split('/');
		return { repoId: `${repoOwner}/${repoName}`, resource, parsed };
	};

	const client: GitHubClient = {
		async getJson<T>(url: string): Promise<T> {
			const result = await client.tryGetJson<T>(url);
			if (result === undefined) {
				throw new Error(`404 Not Found for ${url}`);
			}
			return result;
		},

		async tryGetJson<T>(url: string): Promise<T | undefined> {
			const { repoId, resource, parsed } = parse(url);
			if (resource === undefined) {
				const repository = spec.repositories?.[repoId];
				if (repository === 'error') {
					throw new Error(`503 Service Unavailable for ${url}`);
				}
				return repository === 'missing' || repository === undefined ? undefined : repository as unknown as T;
			}
			if (resource === 'contents') {
				const path = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
				const key = `${repoId}#${parsed.searchParams.get('ref')}#${path}`;
				return spec.removed?.includes(key) ? undefined : { path } as unknown as T;
			}
			if (resource === 'compare') {
				const range = parsed.pathname.split('/compare/')[1];
				if (spec.compare === undefined) {
					return { status: 'diverged', ahead_by: 3, behind_by: 2 } as unknown as T;
				}
				const comparison = spec.compare[`${repoId}#${range}`];
				if (comparison === undefined) {
					throw new Error(`unexpected comparison ${repoId}#${range}`);
				}
				return comparison as unknown as T;
			}
			throw new Error(`unexpected request to ${url}`);
		},

		async getPaged<T>(url: string): Promise<GitHubPagedResult<T>> {
			const { repoId, parsed } = parse(url);
			const key = `${repoId}#${parsed.searchParams.get('sha')}#${parsed.searchParams.get('path')}`;
			return { items: (spec.history?.[key] ?? []) as T[], complete: !spec.incomplete?.includes(key) };
		}
	};
	return client;
}

function createDeps(files: Record<string, string>, upstream: UpstreamSpec = {}): CheckDependencies {
	return { ...createFileSystem(files), github: createGitHub(upstream), now: () => NOW };
}

/** Tests bring their own allowlist so they exercise the mechanism, not the production entries. */
const NO_ALLOWLIST = new Map<string, string>();
const NO_ORPHANS = new Map<string, OrphanedSource>();

function inventoryOf(files: Record<string, string>, allowlist: ReadonlyMap<string, string> = NO_ALLOWLIST) {
	return collectGrammarInventory(EXTENSIONS_ROOT, createDeps(files), allowlist);
}

function check(
	files: Record<string, string>,
	upstream: UpstreamSpec = {},
	maxAgeInDays = 30,
	orphanedSources: ReadonlyMap<string, OrphanedSource> = NO_ORPHANS
): Promise<GrammarDriftResult> {
	return runGrammarDriftCheck(
		{ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays, extension: undefined, allowlist: NO_ALLOWLIST, orphanedSources },
		createDeps(files, upstream)
	);
}

/**
 * The two grammars extensions/scss vendors from a single upstream repository. cgmanifest.json can
 * only record one commit for the pair, which is what made the byte-current scss grammar look years
 * out of date; each generated file records its own.
 */
const SCSS_FILES = {
	'scss/package.json': JSON.stringify({
		scripts: { 'update-grammar': 'node ../node_modules/vscode-grammar-updater/bin atom/language-sass grammars/scss.cson ./syntaxes/scss.tmLanguage.json grammars/sassdoc.cson ./syntaxes/sassdoc.tmLanguage.json' }
	}),
	'scss/syntaxes/scss.tmLanguage.json': generatedGrammar('atom/language-sass', 'grammars/scss.cson', SCSS_PIN),
	'scss/syntaxes/sassdoc.tmLanguage.json': generatedGrammar('atom/language-sass', 'grammars/sassdoc.cson', SASSDOC_PIN)
};

const SCSS_UPSTREAM: UpstreamSpec = {
	repositories: { 'atom/language-sass': { default_branch: 'master' } },
	history: {
		'atom/language-sass#master#grammars/scss.cson': [commit(SCSS_PIN, '2019-06-18T00:00:00Z')],
		'atom/language-sass#master#grammars/sassdoc.cson': [commit(SASSDOC_PIN, '2018-11-05T00:00:00Z')]
	}
};

suite('grammar inventory', () => {
	test('checks both grammars a repository-wide hash could not tell apart', async () => {
		const inventory = await inventoryOf(SCSS_FILES);

		assert.deepStrictEqual(inventory.errors, []);
		assert.deepStrictEqual(inventory.grammars.map(grammar => [grammar.file, grammar.repoPath, grammar.pinnedCommit]), [
			['extensions/scss/syntaxes/sassdoc.tmLanguage.json', 'grammars/sassdoc.cson', SASSDOC_PIN],
			['extensions/scss/syntaxes/scss.tmLanguage.json', 'grammars/scss.cson', SCSS_PIN]
		]);
	});

	test('attributes a grammar written into a sibling extension to the script that writes it', async () => {
		const inventory = await inventoryOf({
			'typescript-basics/package.json': JSON.stringify({ scripts: { 'update-grammar': 'node ./build/update-grammars.mjs' } }),
			'typescript-basics/build/update-grammars.mjs': [
				'update(repo, \'TypeScript.tmLanguage\', \'./syntaxes/TypeScript.tmLanguage.json\', patch);',
				'update(repo, \'TypeScriptReact.tmLanguage\', \'../javascript/syntaxes/JavaScript.tmLanguage.json\', patch);'
			].join('\n'),
			'typescript-basics/syntaxes/TypeScript.tmLanguage.json': generatedGrammar('microsoft/TypeScript-TmLanguage', 'TypeScript.tmLanguage', 'a'.repeat(40)),
			'javascript/syntaxes/JavaScript.tmLanguage.json': generatedGrammar('microsoft/TypeScript-TmLanguage', 'TypeScriptReact.tmLanguage', 'b'.repeat(40))
		});

		assert.deepStrictEqual(inventory.errors, []);
		assert.deepStrictEqual(
			inventory.grammars.map(grammar => [grammar.file, grammar.updateCommand]),
			[
				['extensions/javascript/syntaxes/JavaScript.tmLanguage.json', '(cd extensions/typescript-basics && npm run update-grammar)'],
				['extensions/typescript-basics/syntaxes/TypeScript.tmLanguage.json', '(cd extensions/typescript-basics && npm run update-grammar)']
			]
		);
	});

	test('recovers the branch an updater module names', async () => {
		const inventory = await inventoryOf({
			'yaml/package.json': JSON.stringify({ scripts: { 'update-grammar': 'node ./build/update-grammar.mjs' } }),
			'yaml/build/update-grammar.mjs': 'update(repo, \'syntaxes/yaml.tmLanguage.json\', \'./syntaxes/yaml.tmLanguage.json\', undefined, \'main\');',
			'yaml/syntaxes/yaml.tmLanguage.json': generatedGrammar('RedCMD/YAML-Syntax-Highlighter', 'syntaxes/yaml.tmLanguage.json', 'c'.repeat(40))
		});

		assert.deepStrictEqual(inventory.errors, []);
		assert.strictEqual(inventory.grammars[0].declaredBranch, 'main');
	});

	test('lists a file with no upstream commit rather than skipping it', async () => {
		const inventory = await inventoryOf(
			{
				'markdown-math/syntaxes/md-math.tmLanguage.json': JSON.stringify({ scopeName: 'markdown.math' }),
				'javascript/syntaxes/Readme.md': 'notes'
			},
			new Map([
				['markdown-math/syntaxes/md-math.tmLanguage.json', 'hand-authored in this repository'],
				['javascript/syntaxes/Readme.md', 'documentation, not a grammar']
			])
		);

		assert.deepStrictEqual(inventory.grammars, []);
		assert.deepStrictEqual(inventory.errors, []);
		assert.deepStrictEqual(inventory.unchecked.map(entry => entry.file), [
			'extensions/javascript/syntaxes/Readme.md',
			'extensions/markdown-math/syntaxes/md-math.tmLanguage.json'
		]);
	});

	test('fails a new unreadable grammar instead of adding it to the unchecked pile', async () => {
		const inventory = await inventoryOf({
			'newcomer/syntaxes/newcomer.tmLanguage.json': JSON.stringify({ scopeName: 'source.newcomer' })
		});

		assert.deepStrictEqual(inventory.errors, [
			'extensions/newcomer/syntaxes/newcomer.tmLanguage.json: information_for_contributors does not name an upstream source file; regenerate it with npm run update-grammar or add it to GRAMMARS_WITHOUT_PROVENANCE with a reason'
		]);
	});

	test('reports an allowlist entry that is no longer accurate', async () => {
		const inventory = await inventoryOf(
			{ 'markdown-math/syntaxes/md-math.tmLanguage.json': generatedGrammar('James-Yu/LaTeX-Workshop', 'syntax/math.json', 'd'.repeat(40)) },
			new Map([
				['markdown-math/syntaxes/md-math.tmLanguage.json', 'hand-authored in this repository'],
				['git-base/syntaxes/ignore.tmLanguage.json', 'hand-authored in this repository']
			])
		);

		assert.deepStrictEqual(inventory.errors, [
			'extensions/markdown-math/syntaxes/md-math.tmLanguage.json: listed in GRAMMARS_WITHOUT_PROVENANCE but now records an upstream commit; remove the entry',
			'extensions/git-base/syntaxes/ignore.tmLanguage.json: listed in GRAMMARS_WITHOUT_PROVENANCE but no longer exists; remove the entry'
		]);
		assert.strictEqual(inventory.grammars.length, 1, 'the file is checked now that it records a commit');
	});

	test('keeps every allowlist entry pointed at a syntaxes folder with a stated reason', () => {
		assert.deepStrictEqual(
			[...GRAMMARS_WITHOUT_PROVENANCE].filter(([file, reason]) => !/^[^/]+\/syntaxes\/[^/]+$/.test(file) || reason.trim() === ''),
			[]
		);
	});

	test('reports an update-grammar script it cannot read instead of losing the branch silently', async () => {
		const inventory = await inventoryOf({
			'mystery/package.json': JSON.stringify({ scripts: { 'update-grammar': 'bash ./update.sh' } }),
			'mystery/syntaxes/mystery.tmLanguage.json': generatedGrammar('owner/repository', 'grammar.cson', 'e'.repeat(40))
		});

		assert.deepStrictEqual(inventory.errors, [
			'mystery: update-grammar script "bash ./update.sh" is not a recognized vscode-grammar-updater invocation',
			'extensions/mystery/syntaxes/mystery.tmLanguage.json: the mystery update-grammar script does not name this file, so the upstream branch cannot be recovered'
		]);
		assert.strictEqual(inventory.grammars.length, 1, 'the grammar is still checked against its default branch');
	});

	test('reports an update-grammar destination that no longer exists', async () => {
		const inventory = await inventoryOf({
			'ghost/package.json': JSON.stringify({ scripts: { 'update-grammar': 'node ../node_modules/vscode-grammar-updater/bin owner/repository grammar.cson ./syntaxes/ghost.tmLanguage.json' } }),
			'ghost/syntaxes/other.tmLanguage.json': generatedGrammar('owner/repository', 'other.cson', 'f'.repeat(40))
		});

		assert.deepStrictEqual(inventory.errors, [
			'extensions/ghost/syntaxes/other.tmLanguage.json: the ghost update-grammar script does not name this file, so the upstream branch cannot be recovered',
			'ghost: update-grammar writes extensions/ghost/syntaxes/ghost.tmLanguage.json, which does not exist'
		]);
	});

	test('reports two invocations of one script that write the same file', async () => {
		const inventory = await inventoryOf({
			'yaml/package.json': JSON.stringify({ scripts: { 'update-grammar': 'node ./build/update-grammar.mjs' } }),
			'yaml/build/update-grammar.mjs': [
				'update(repo, \'syntaxes/yaml.tmLanguage.json\', \'./syntaxes/yaml.tmLanguage.json\', undefined, \'main\');',
				'update(other, \'yaml.tmLanguage.json\', \'./syntaxes/yaml.tmLanguage.json\', undefined, \'master\');'
			].join('\n'),
			'yaml/syntaxes/yaml.tmLanguage.json': generatedGrammar('RedCMD/YAML-Syntax-Highlighter', 'syntaxes/yaml.tmLanguage.json', 'c'.repeat(40))
		});

		assert.deepStrictEqual(inventory.errors, ['extensions/yaml/syntaxes/yaml.tmLanguage.json: written more than once by the yaml update-grammar script']);
		assert.strictEqual(inventory.grammars[0].declaredBranch, 'main', 'the first invocation still wins, and the disagreement is reported');
	});

	test('refuses to report success when it found nothing to check', async () => {
		await assert.rejects(check({ 'placeholder/package.json': '{}' }), /no vendored grammars found/);
		await assert.rejects(check({}), /extensions folder not found/);
	});
});

suite('drift outcome', () => {
	const grammar = { repoPath: 'grammars/scss.cson', pinnedCommit: SCSS_PIN };

	test('treats the newest commit on the path as current', () => {
		assert.deepStrictEqual(
			createDriftOutcome(grammar, 'master', [commit(SCSS_PIN, '2026-08-01T00:00:00Z')], true, NOW),
			{ status: 'current' }
		);
	});

	test('measures age from the landing date, not the date the patch was written', () => {
		// moby/moby rewrote history in 2024 and left commits whose author dates are from 2018.
		// Measuring from the author date would have reported six years of drift on day one.
		const outcome = createDriftOutcome(
			grammar,
			'master',
			[
				commit('1'.repeat(40), '2026-08-14T00:00:00Z', '2018-04-02T00:00:00Z'),
				commit('2'.repeat(40), '2026-08-09T00:00:00Z', '2017-01-01T00:00:00Z'),
				commit(SCSS_PIN, '2024-10-25T00:00:00Z', '2016-01-01T00:00:00Z')
			],
			true,
			NOW
		);

		assert.deepStrictEqual(outcome, {
			status: 'behind',
			commitsBehind: 2,
			latestCommit: '1'.repeat(40),
			latestCommitDate: '2026-08-14T00:00:00Z',
			driftSinceDate: '2026-08-09T00:00:00Z',
			ageInDays: 10
		});
	});

	test('never reports a negative age when an upstream clock runs ahead', () => {
		const outcome = createDriftOutcome(
			grammar,
			'master',
			[commit('1'.repeat(40), '2027-01-01T00:00:00Z'), commit(SCSS_PIN, '2026-01-01T00:00:00Z')],
			true,
			NOW
		);

		assert.strictEqual(outcome.status === 'behind' && outcome.ageInDays, 0);
	});

	test('reports a pin it could not locate as unknown, with no invented count or age', () => {
		assert.deepStrictEqual(
			createDriftOutcome(grammar, 'master', [commit('9'.repeat(40), '2026-08-01T00:00:00Z')], false, NOW),
			{
				status: 'unknown',
				reason: 'pinned commit f52ab12 is not in the newest 1 commit(s) touching grammars/scss.cson on master, and the history was not exhausted'
			}
		);
		assert.deepStrictEqual(
			createDriftOutcome(grammar, 'master', [commit('9'.repeat(40), '2026-08-01T00:00:00Z')], true, NOW),
			{
				status: 'unknown',
				reason: 'pinned commit f52ab12 is not in the 1 commit(s) that touch grammars/scss.cson on master'
			}
		);
	});

	test('reports an empty upstream history as unknown', () => {
		assert.deepStrictEqual(createDriftOutcome(grammar, 'main', [], true, NOW), {
			status: 'unknown',
			reason: 'no commits on main touch grammars/scss.cson'
		});
	});

	test('reports an unreadable upstream date as unknown', () => {
		assert.deepStrictEqual(
			createDriftOutcome(grammar, 'master', [commit('1'.repeat(40), 'not a date'), commit(SCSS_PIN, '2020-01-01T00:00:00Z')], true, NOW),
			{ status: 'unknown', reason: 'upstream commit 1111111 has an unreadable committer date "not a date"' }
		);
	});
});

suite('grammar drift check', () => {
	test('does not report a byte-current grammar as stale because a sibling shares its repository', async () => {
		const result = await check(SCSS_FILES, SCSS_UPSTREAM);

		assert.deepStrictEqual(
			{ checked: result.checked, current: result.current, drifted: result.drifted, unverified: result.unverified, errors: result.errors },
			{ checked: 2, current: 2, drifted: [], unverified: [], errors: [] }
		);
		assert.strictEqual(exitCodeFor(result), 0);
	});

	test('reports drift with the commit, the landing date and the command that fixes it', async () => {
		const pin = 'a'.repeat(40);
		const result = await check(
			{
				'rust/package.json': JSON.stringify({ scripts: { 'update-grammar': 'node ../node_modules/vscode-grammar-updater/bin dustypomerleau/rust-syntax syntaxes/rust.tmLanguage.json ./syntaxes/rust.tmLanguage.json' } }),
				'rust/syntaxes/rust.tmLanguage.json': generatedGrammar('dustypomerleau/rust-syntax', 'syntaxes/rust.tmLanguage.json', pin)
			},
			{
				repositories: { 'dustypomerleau/rust-syntax': { default_branch: 'master' } },
				history: {
					'dustypomerleau/rust-syntax#master#syntaxes/rust.tmLanguage.json': [
						commit('b'.repeat(40), '2026-05-01T00:00:00Z'),
						commit(pin, '2025-01-01T00:00:00Z')
					]
				}
			}
		);

		assert.deepStrictEqual(result.drifted, [{
			file: 'extensions/rust/syntaxes/rust.tmLanguage.json',
			extension: 'rust',
			repoId: 'dustypomerleau/rust-syntax',
			repoPath: 'syntaxes/rust.tmLanguage.json',
			ref: 'master',
			refSource: 'default branch',
			pinnedCommit: pin,
			latestCommit: 'b'.repeat(40),
			latestCommitDate: '2026-05-01T00:00:00Z',
			driftSinceDate: '2026-05-01T00:00:00Z',
			ageInDays: 110,
			commitsBehind: 1,
			stale: true,
			sourceRemoved: false,
			updateCommand: '(cd extensions/rust && npm run update-grammar)',
			notes: []
		}]);
		assert.strictEqual(exitCodeFor(result), 1);
		assert.match(formatReport(result), /fix:\s+\(cd extensions\/rust && npm run update-grammar\)/);
	});

	test('says an update cannot help when the upstream source has been deleted', async () => {
		const pin = 'a'.repeat(40);
		const result = await check(
			{ 'docker/syntaxes/docker.tmLanguage.json': generatedGrammar('moby/moby', 'contrib/syntax/Dockerfile.tmLanguage', pin) },
			{
				repositories: { 'moby/moby': { default_branch: 'master' } },
				history: {
					'moby/moby#master#contrib/syntax/Dockerfile.tmLanguage': [
						commit('b'.repeat(40), '2025-08-01T00:00:00Z'),
						commit(pin, '2024-01-01T00:00:00Z')
					]
				},
				removed: ['moby/moby#master#contrib/syntax/Dockerfile.tmLanguage']
			}
		);

		assert.strictEqual(result.drifted[0].sourceRemoved, true);
		assert.strictEqual(result.drifted[0].updateCommand, undefined);
		assert.match(formatReport(result), /fix:\s+find the new upstream source, or retire the vendored copy/);
	});

	test('notes a grammar tracking a branch that is no longer the upstream default', async () => {
		const pin = 'a'.repeat(40);
		const result = await check(
			{
				'cpp/package.json': JSON.stringify({ scripts: { 'update-grammar': 'node ./build/update-grammar.mjs' } }),
				'cpp/build/update-grammar.mjs': 'update(repo, \'c.tmLanguage\', \'./syntaxes/c.tmLanguage.json\', undefined, \'master\');',
				'cpp/syntaxes/c.tmLanguage.json': generatedGrammar('jeff-hykin/better-c-syntax', 'autogenerated/c.tmLanguage.json', pin)
			},
			{
				repositories: { 'jeff-hykin/better-c-syntax': { default_branch: 'main', archived: true } },
				history: {
					'jeff-hykin/better-c-syntax#master#autogenerated/c.tmLanguage.json': [
						commit('b'.repeat(40), '2026-01-01T00:00:00Z'),
						commit(pin, '2025-01-01T00:00:00Z')
					]
				}
			}
		);

		assert.deepStrictEqual(result.drifted[0].notes, [
			'update-grammar reads branch "master" while the upstream default branch is "main"',
			'upstream repository is archived'
		]);
		assert.strictEqual(result.drifted[0].refSource, 'update-grammar script');
	});

	test('keeps reporting the rest of the sweep when one repository cannot be reached', async () => {
		const result = await check(
			{
				...SCSS_FILES,
				'unreachable/syntaxes/broken.tmLanguage.json': generatedGrammar('owner/unreachable', 'grammar.cson', 'a'.repeat(40)),
				'gone/syntaxes/gone.tmLanguage.json': generatedGrammar('owner/deleted', 'grammar.cson', 'b'.repeat(40))
			},
			{ ...SCSS_UPSTREAM, repositories: { ...SCSS_UPSTREAM.repositories, 'owner/unreachable': 'error', 'owner/deleted': 'missing' } }
		);

		assert.strictEqual(result.checked, 2);
		assert.strictEqual(result.current, 2);
		assert.deepStrictEqual(result.unverified.map(entry => [entry.file, entry.reason]), [
			['extensions/gone/syntaxes/gone.tmLanguage.json', 'upstream repository owner/deleted is unavailable, so the branch to compare against is unknown'],
			['extensions/unreachable/syntaxes/broken.tmLanguage.json', '503 Service Unavailable for https://api.github.com/repos/owner/unreachable']
		]);
		assert.strictEqual(exitCodeFor(result), 3);
	});

	test('reports an unlocatable pin as unverifiable, not as up to date', async () => {
		const result = await check(
			{ 'less/syntaxes/less.tmLanguage.json': generatedGrammar('radium-v/Better-Less', 'Syntaxes/Better%20Less.tmLanguage', 'a'.repeat(40)) },
			{
				repositories: { 'radium-v/Better-Less': { default_branch: 'master' } },
				history: { 'radium-v/Better-Less#master#Syntaxes/Better Less.tmLanguage': [commit('b'.repeat(40), '2026-08-18T00:00:00Z')] },
				incomplete: ['radium-v/Better-Less#master#Syntaxes/Better Less.tmLanguage'],
				compare: { [`radium-v/Better-Less#master...${'a'.repeat(40)}`]: { status: 'diverged', ahead_by: 3, behind_by: 2 } }
			}
		);

		assert.deepStrictEqual(result.drifted, []);
		assert.strictEqual(result.checked, 1);
		assert.strictEqual(result.current, 0);
		assert.strictEqual(
			result.unverified[0].reason,
			'pinned commit aaaaaaa is not in the newest 1 commit(s) touching Syntaxes/Better Less.tmLanguage on master, and the history was not exhausted. '
			+ 'Compared with master, the pinned commit is diverged: 3 commit(s) ahead of master, 2 behind it.'
		);
		assert.strictEqual(exitCodeFor(result), 3);
	});

	test('describes an unlocatable pin from the pin\'s side of the comparison, not the branch\'s', async () => {
		// GitHub answers `base...head` about head. Asking `master...<pin>` is what makes `status`,
		// `ahead_by` and `behind_by` statements about the pin; asking `<pin>...master` returns the
		// same three fields describing master, and every direction in the sentence inverts.
		const pin = 'a'.repeat(40);
		const files = { 'less/syntaxes/less.tmLanguage.json': generatedGrammar('radium-v/Better-Less', 'less.cson', pin) };
		const upstream = (comparison: { status?: string; ahead_by?: number; behind_by?: number }): UpstreamSpec => ({
			repositories: { 'radium-v/Better-Less': { default_branch: 'master' } },
			history: { 'radium-v/Better-Less#master#less.cson': [commit('b'.repeat(40), '2026-08-18T00:00:00Z')] },
			compare: { [`radium-v/Better-Less#master...${pin}`]: comparison }
		});

		const behind = await check(files, upstream({ status: 'behind', ahead_by: 0, behind_by: 7257 }));
		const ahead = await check(files, upstream({ status: 'ahead', ahead_by: 4, behind_by: 0 }));
		const identical = await check(files, upstream({ status: 'identical', ahead_by: 0, behind_by: 0 }));
		const unreachable = await check(files, upstream({}));

		assert.deepStrictEqual(
			[behind, ahead, identical, unreachable].map(result => result.unverified[0].reason.split('. ').slice(1).join('. ')),
			[
				'Compared with master, the pinned commit is behind: 0 commit(s) ahead of master, 7257 behind it.',
				'Compared with master, the pinned commit is ahead: 4 commit(s) ahead of master, 0 behind it.',
				'Compared with master, the pinned commit is identical: 0 commit(s) ahead of master, 0 behind it.',
				'The pinned commit is not reachable from master.'
			]
		);
	});

	test('does not fail the build for drift that is younger than the threshold', async () => {
		const pin = 'a'.repeat(40);
		const upstream: UpstreamSpec = {
			repositories: { 'owner/repository': { default_branch: 'main' } },
			history: {
				'owner/repository#main#grammar.cson': [
					commit('b'.repeat(40), '2026-08-15T00:00:00Z'),
					commit(pin, '2026-01-01T00:00:00Z')
				]
			}
		};
		const files = { 'example/syntaxes/example.tmLanguage.json': generatedGrammar('owner/repository', 'grammar.cson', pin) };

		const fresh = await check(files, upstream, 30);
		assert.strictEqual(fresh.drifted[0].stale, false);
		assert.strictEqual(exitCodeFor(fresh), 0);
		assert.match(formatReport(fresh), /All grammars are within 30 days of upstream\./);

		const strict = await check(files, upstream, 3);
		assert.strictEqual(strict.drifted[0].stale, true);
		assert.strictEqual(exitCodeFor(strict), 1);
	});

	test('does not call a scope in which nothing could be verified a success', async () => {
		const deps = createDeps({ 'markdown-math/syntaxes/md-math.tmLanguage.json': JSON.stringify({ scopeName: 'markdown.math' }) });
		const allowlist = new Map([['markdown-math/syntaxes/md-math.tmLanguage.json', 'hand-authored in this repository']]);
		const result = await runGrammarDriftCheck(
			{ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays: 30, extension: 'markdown-math', allowlist, orphanedSources: NO_ORPHANS },
			deps
		);

		assert.strictEqual(result.checked, 0);
		assert.strictEqual(result.unchecked.length, 1);
		assert.match(formatReport(result), /Nothing was verified: no grammar in scope records an upstream commit\./);
		assert.strictEqual(exitCodeFor(result), 3);
	});

	test('accepts a recorded orphan without failing, and keeps it in the report', async () => {
		const pin = 'a'.repeat(40);
		const removedBy = 'b'.repeat(40);
		const result = await check(
			{ 'docker/syntaxes/docker.tmLanguage.json': generatedGrammar('moby/moby', 'contrib/syntax/Dockerfile.tmLanguage', pin) },
			{
				repositories: { 'moby/moby': { default_branch: 'master' } },
				history: {
					'moby/moby#master#contrib/syntax/Dockerfile.tmLanguage': [commit(removedBy, '2025-08-01T00:00:00Z'), commit(pin, '2024-10-25T00:00:00Z')]
				},
				removed: ['moby/moby#master#contrib/syntax/Dockerfile.tmLanguage']
			},
			30,
			new Map([['extensions/docker/syntaxes/docker.tmLanguage.json', { removedBy, reason: 'upstream deleted it and named no successor' }]])
		);

		assert.deepStrictEqual([result.drifted, result.errors], [[], []]);
		assert.deepStrictEqual(result.orphaned, [{
			file: 'extensions/docker/syntaxes/docker.tmLanguage.json',
			extension: 'docker',
			repoId: 'moby/moby',
			repoPath: 'contrib/syntax/Dockerfile.tmLanguage',
			ref: 'master',
			pinnedCommit: pin,
			removedBy,
			removedDate: '2025-08-01T00:00:00Z',
			reason: 'upstream deleted it and named no successor'
		}]);
		assert.strictEqual(exitCodeFor(result), 0);
		assert.match(formatReport(result), /Orphaned upstream sources \(1\)[\s\S]*upstream deleted it and named no successor/);
		assert.match(formatReport(result), /All grammars are up to date, apart from 1 with no upstream left\.$/);
	});

	test('fails a recorded orphan the moment upstream stops matching the record', async () => {
		const pin = 'a'.repeat(40);
		const removedBy = 'b'.repeat(40);
		const orphans = new Map([['extensions/docker/syntaxes/docker.tmLanguage.json', { removedBy, reason: 'upstream deleted it' }]]);
		const files = { 'docker/syntaxes/docker.tmLanguage.json': generatedGrammar('moby/moby', 'contrib/syntax/Dockerfile.tmLanguage', pin) };
		const history = { 'moby/moby#master#contrib/syntax/Dockerfile.tmLanguage': [commit(removedBy, '2025-08-01T00:00:00Z'), commit(pin, '2024-10-25T00:00:00Z')] };

		// The source is back, so the deletion is no longer the whole story.
		const restored = await check(files, { repositories: { 'moby/moby': { default_branch: 'master' } }, history }, 30, orphans);
		// Something landed after the recorded removal.
		const moved = await check(
			files,
			{
				repositories: { 'moby/moby': { default_branch: 'master' } },
				history: { 'moby/moby#master#contrib/syntax/Dockerfile.tmLanguage': [commit('c'.repeat(40), '2026-01-01T00:00:00Z'), ...history['moby/moby#master#contrib/syntax/Dockerfile.tmLanguage']] },
				removed: ['moby/moby#master#contrib/syntax/Dockerfile.tmLanguage']
			},
			30,
			orphans
		);
		// The upstream source is current again, so there is nothing orphaned about it.
		const current = await check(
			files,
			{ repositories: { 'moby/moby': { default_branch: 'master' } }, history: { 'moby/moby#master#contrib/syntax/Dockerfile.tmLanguage': [commit(pin, '2024-10-25T00:00:00Z')] } },
			30,
			orphans
		);
		// The grammar itself is gone from the tree.
		const removedLocally = await check(SCSS_FILES, SCSS_UPSTREAM, 30, orphans);

		assert.deepStrictEqual(
			[restored, moved, current, removedLocally].map(result => [result.errors, result.orphaned.length, exitCodeFor(result)]),
			[
				[['extensions/docker/syntaxes/docker.tmLanguage.json: listed in ORPHANED_GRAMMAR_SOURCES as removed by bbbbbbb, but contrib/syntax/Dockerfile.tmLanguage exists again on master; re-check the upstream source and update or remove the entry'], 0, 1],
				[['extensions/docker/syntaxes/docker.tmLanguage.json: listed in ORPHANED_GRAMMAR_SOURCES as removed by bbbbbbb, but ccccccc now tops the history of contrib/syntax/Dockerfile.tmLanguage on master; re-check the upstream source and update or remove the entry'], 0, 1],
				[['extensions/docker/syntaxes/docker.tmLanguage.json: listed in ORPHANED_GRAMMAR_SOURCES, but contrib/syntax/Dockerfile.tmLanguage is current on master; remove the entry'], 0, 3],
				[['extensions/docker/syntaxes/docker.tmLanguage.json: listed in ORPHANED_GRAMMAR_SOURCES but no longer records an upstream commit; remove the entry'], 0, 3]
			]
		);
		assert.strictEqual(restored.drifted.length, 1, 'a record that no longer holds falls back to ordinary drift');
	});

	test('keeps every production orphan record pointed at a real grammar with a stated reason', () => {
		assert.deepStrictEqual(
			[...ORPHANED_GRAMMAR_SOURCES].filter(([file, source]) =>
				!/^extensions\/[^/]+\/syntaxes\/[^/]+$/.test(file) || !/^[0-9a-f]{40}$/.test(source.removedBy) || source.reason.trim() === ''),
			[]
		);
	});

	test('surfaces an archived upstream even when the grammar is not behind it', async () => {
		const pin = 'a'.repeat(40);
		const result = await check(
			{ 'clojure/syntaxes/clojure.tmLanguage.json': generatedGrammar('atom/language-clojure', 'grammars/clojure.cson', pin) },
			{
				repositories: { 'atom/language-clojure': { default_branch: 'master', archived: true } },
				history: { 'atom/language-clojure#master#grammars/clojure.cson': [commit(pin, '2020-01-01T00:00:00Z')] }
			}
		);

		assert.deepStrictEqual(result.advisories, [{ file: 'extensions/clojure/syntaxes/clojure.tmLanguage.json', notes: ['upstream repository is archived'] }]);
		assert.strictEqual(exitCodeFor(result), 0, 'an archived upstream is a warning, not a failure');
		assert.match(formatReport(result), /Advisories \(1\)[\s\S]*clojure\.tmLanguage\.json -- upstream repository is archived/);
	});

	test('fails drift that is exactly as old as the threshold, not just older', async () => {
		const pin = 'a'.repeat(40);
		const files = { 'example/syntaxes/example.tmLanguage.json': generatedGrammar('owner/repository', 'grammar.cson', pin) };
		const upstream: UpstreamSpec = {
			repositories: { 'owner/repository': { default_branch: 'main' } },
			history: {
				// The oldest unpulled change landed exactly 10 days before NOW.
				'owner/repository#main#grammar.cson': [commit('b'.repeat(40), '2026-08-09T00:00:00Z'), commit(pin, '2026-01-01T00:00:00Z')]
			}
		};

		assert.deepStrictEqual(
			await Promise.all([9, 10, 11].map(async maxAgeInDays => (await check(files, upstream, maxAgeInDays)).drifted[0].stale)),
			[true, true, false]
		);
	});

	test('leaves another extension\'s collection problem out of a scoped run', async () => {
		const deps = createDeps({
			...SCSS_FILES,
			'newcomer/syntaxes/newcomer.tmLanguage.json': JSON.stringify({ scopeName: 'source.newcomer' })
		}, SCSS_UPSTREAM);

		const scoped = await runGrammarDriftCheck({ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays: 30, extension: 'scss', allowlist: NO_ALLOWLIST, orphanedSources: NO_ORPHANS }, deps);
		const whole = await runGrammarDriftCheck({ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays: 30, extension: undefined, allowlist: NO_ALLOWLIST, orphanedSources: NO_ORPHANS }, deps);

		assert.deepStrictEqual([scoped.errors, exitCodeFor(scoped)], [[], 0]);
		assert.strictEqual(whole.errors.length, 1, 'the same problem still fails an unscoped run');
	});

	test('counts only the repositories it actually reached', async () => {
		const result = await check(
			{
				...SCSS_FILES,
				'unreachable/syntaxes/broken.tmLanguage.json': generatedGrammar('owner/unreachable', 'grammar.cson', 'a'.repeat(40))
			},
			{ ...SCSS_UPSTREAM, repositories: { ...SCSS_UPSTREAM.repositories, 'owner/unreachable': 'error' } }
		);

		assert.strictEqual(result.repositories, 1, 'a repository that could not be read is not coverage');
		assert.match(formatReport(result), /^Checked 2 vendored grammar\(s\) across 1 upstream repositories; 2 are current\./);
	});

	test('reads a history shared by two grammars once, and stops at the older of their pins', async () => {
		const requests: string[] = [];
		const newer = 'a'.repeat(40);
		const older = 'b'.repeat(40);
		const history = [commit(newer, '2026-01-01T00:00:00Z'), commit(older, '2025-01-01T00:00:00Z')];
		const deps = createDeps(
			{
				'typescript-basics/syntaxes/TypeScriptReact.tmLanguage.json': generatedGrammar('microsoft/TypeScript-TmLanguage', 'TypeScriptReact.tmLanguage', newer),
				'javascript/syntaxes/JavaScript.tmLanguage.json': generatedGrammar('microsoft/TypeScript-TmLanguage', 'TypeScriptReact.tmLanguage', older)
			},
			{
				repositories: { 'microsoft/TypeScript-TmLanguage': { default_branch: 'main' } },
				history: { 'microsoft/TypeScript-TmLanguage#main#TypeScriptReact.tmLanguage': history }
			}
		);
		const github = deps.github;
		const instrumented: CheckDependencies = {
			...deps,
			github: {
				...github,
				getPaged<T>(url: string, maxPages: number, stopWhen?: (items: T[]) => boolean) {
					requests.push(url);
					// The predicate must not be satisfied by the newer pin alone, or the grammar
					// pinned to the older commit would be reported as unlocatable.
					assert.strictEqual(stopWhen?.(history.slice(0, 1) as T[]), false);
					assert.strictEqual(stopWhen?.(history as T[]), true);
					return github.getPaged<T>(url, maxPages, stopWhen);
				}
			}
		};

		const result = await runGrammarDriftCheck({ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays: 30, extension: undefined, allowlist: NO_ALLOWLIST, orphanedSources: NO_ORPHANS }, instrumented);

		assert.strictEqual(requests.length, 1, 'the same path on the same branch is only fetched once');
		assert.deepStrictEqual([result.checked, result.current, result.drifted.length, result.unverified], [2, 1, 1, []]);
	});

	test('says what actually went wrong when nothing in scope could be reached', async () => {
		const result = await check(
			{ 'unreachable/syntaxes/broken.tmLanguage.json': generatedGrammar('owner/unreachable', 'grammar.cson', 'a'.repeat(40)) },
			{ repositories: { 'owner/unreachable': 'error' } }
		);

		assert.strictEqual(result.checked, 0);
		assert.match(formatReport(result), /Nothing was verified: every grammar in scope failed to resolve against upstream\./);
		assert.strictEqual(exitCodeFor(result), 3);
	});

	test('rejects an --extension that matches nothing rather than checking nothing', async () => {
		const deps = createDeps(SCSS_FILES, SCSS_UPSTREAM);
		await assert.rejects(
			runGrammarDriftCheck({ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays: 30, extension: 'typo', allowlist: NO_ALLOWLIST, orphanedSources: NO_ORPHANS }, deps),
			/--extension "typo" does not match any extension/
		);

		const scoped = await runGrammarDriftCheck({ extensionsRoot: EXTENSIONS_ROOT, maxAgeInDays: 30, extension: 'scss', allowlist: NO_ALLOWLIST, orphanedSources: NO_ORPHANS }, deps);
		assert.strictEqual(scoped.checked, 2);
	});
});

suite('urls and paths', () => {
	test('encodes a source path with a space exactly once', () => {
		assert.strictEqual(
			commitsUrl('textmate/perl.tmbundle', 'Syntaxes/Perl 6.tmLanguage', 'master', 100),
			'https://api.github.com/repos/textmate/perl.tmbundle/commits?path=Syntaxes%2FPerl+6.tmLanguage&sha=master&per_page=100'
		);
		assert.strictEqual(
			contentsUrl('textmate/perl.tmbundle', 'Syntaxes/Perl 6.tmLanguage', 'master'),
			'https://api.github.com/repos/textmate/perl.tmbundle/contents/Syntaxes/Perl%206.tmLanguage?ref=master'
		);
	});

	test('asks the compare API about the pin, and keeps a slashed ref in one piece', () => {
		// `base...head` is answered about head, so the pin has to be the second operand; the
		// separators of a ref have to survive, because `%2F` in the path is a 404.
		assert.deepStrictEqual(
			[
				compareUrl('moby/moby', 'master', 'c2029cb'),
				compareUrl('owner/repository', 'release/1.0', 'feature/x')
			],
			[
				'https://api.github.com/repos/moby/moby/compare/master...c2029cb',
				'https://api.github.com/repos/owner/repository/compare/release/1.0...feature/x'
			]
		);
	});

	test('resolves updater destinations relative to the extension that declares them', () => {
		assert.deepStrictEqual(
			[
				resolveDestination('scss', './syntaxes/scss.tmLanguage.json'),
				resolveDestination('typescript-basics', '../javascript/syntaxes/JavaScript.tmLanguage.json'),
				resolveDestination('rust', 'syntaxes/rust.tmLanguage.json'),
				resolveDestination('example', '../../outside.json'),
				resolveDestination('example', './')
			],
			[
				'scss/syntaxes/scss.tmLanguage.json',
				'javascript/syntaxes/JavaScript.tmLanguage.json',
				'rust/syntaxes/rust.tmLanguage.json',
				undefined,
				undefined
			]
		);
	});
});

suite('command line', () => {
	test('accepts the documented options', () => {
		assert.deepStrictEqual(parseArguments([]), { json: false, maxAgeInDays: 30, extension: undefined });
		assert.deepStrictEqual(parseArguments(['--json', '--max-age-days', '0', '--extension', 'scss']), { json: true, maxAgeInDays: 0, extension: 'scss' });
	});

	test('keeps the absent values of the machine-readable report addressable', () => {
		const report = JSON.parse(formatJsonReport({
			maxAgeInDays: 30, checked: 1, current: 0, repositories: 1,
			drifted: [{
				file: 'extensions/x/syntaxes/x.tmLanguage.json', extension: 'x', repoId: 'o/r', repoPath: 'g.cson',
				ref: 'main', refSource: 'default branch', pinnedCommit: 'a'.repeat(40), latestCommit: 'b'.repeat(40),
				latestCommitDate: '2026-08-17T00:00:00Z', driftSinceDate: '2026-08-17T00:00:00Z', ageInDays: 2,
				commitsBehind: 1, stale: false, sourceRemoved: false, updateCommand: undefined, notes: []
			}],
			unverified: [{ file: 'extensions/y/syntaxes/y.tmLanguage.json', repoId: 'o/r', repoPath: 'g.cson', ref: undefined, pinnedCommit: 'c'.repeat(40), reason: 'unreachable' }],
			orphaned: [], advisories: [], unchecked: [], errors: []
		}, '2026-08-19T00:00:00Z'));

		assert.deepStrictEqual(
			[report.checkedAt, Object.hasOwn(report.drifted[0], 'updateCommand'), report.drifted[0].updateCommand, Object.hasOwn(report.unverified[0], 'ref'), report.unverified[0].ref],
			['2026-08-19T00:00:00Z', true, null, true, null]
		);
	});

	test('rejects anything that would silently disable the check', () => {
		assert.throws(() => parseArguments(['--extension', 'scss', '--extension', 'css']), /--extension can only be given once/);
		assert.throws(() => parseArguments(['--max-age-days', 'soon']), /--max-age-days expects a non-negative number/);
		assert.throws(() => parseArguments(['--max-age-days', '-1']), /--max-age-days expects a non-negative number/);
		assert.throws(() => parseArguments(['--max-age-days']), /--max-age-days requires a value/);
		assert.throws(() => parseArguments(['--extension', '--json']), /--extension requires a value/);
		assert.throws(() => parseArguments(['--verbose']), /unknown argument "--verbose"/);
	});
});

suite('invocation', () => {
	test('finds the extensions folder when it is reached through a symlink', async () => {
		const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
		await fs.mkdir(join(repoRoot, '.build'), { recursive: true });
		const scratch = await fs.mkdtemp(join(repoRoot, '.build', 'grammar-drift-'));
		try {
			const link = join(scratch, 'linked-grammar-drift');
			await fs.symlink(join(repoRoot, 'build', 'grammar-drift'), link, 'dir');

			// A cwd outside the repository and an entry point behind a symlink both have to resolve
			// to the real checkout, and the script has to recognise itself as the entry point.
			const failure = await promisify(execFile)(
				process.execPath,
				[join(link, 'checkGrammarDrift.ts'), '--extension', 'not-an-extension'],
				{ cwd: scratch, env: { ...process.env, GITHUB_TOKEN: '' } }
			).then(() => undefined, (error: { code?: number; stderr?: string }) => error);

			assert.strictEqual(failure?.code, 2);
			assert.match(failure?.stderr ?? '', /--extension "not-an-extension" does not match any extension with vendored grammars/);
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	});
});

suite('this repository', () => {
	const extensionsRoot = fileURLToPath(new URL('../../../extensions/', import.meta.url));

	test('classifies every vendored grammar in the tree without a collection error', async () => {
		const inventory = await collectGrammarInventory(extensionsRoot, createDependencies(undefined));
		const extensions = await fs.readdir(extensionsRoot, { withFileTypes: true });
		const generated: string[] = [];
		for (const entry of extensions.filter(entry => entry.isDirectory())) {
			const syntaxes = await fs.readdir(join(extensionsRoot, entry.name, 'syntaxes')).catch(() => []);
			generated.push(...syntaxes.map(name => `extensions/${entry.name}/syntaxes/${name}`));
		}

		assert.deepStrictEqual(inventory.errors, [], 'a grammar the tool cannot classify is a gap in coverage, not a pass');
		assert.deepStrictEqual(
			[...inventory.grammars.map(grammar => grammar.file), ...inventory.unchecked.map(entry => entry.file)].sort(),
			generated.sort(),
			'every generated grammar is either checked or explicitly accounted for'
		);
	});

	test('keeps the allowlist pointed at files that are still here and still without provenance', async () => {
		const withProvenance: string[] = [];
		for (const [file] of GRAMMARS_WITHOUT_PROVENANCE) {
			const contents = await fs.readFile(join(extensionsRoot, file), 'utf8').catch(() => undefined);
			if (contents === undefined || contents.includes('"commit":')) {
				withProvenance.push(file);
			}
		}

		assert.deepStrictEqual(withProvenance, [], 'an allowlist entry that is gone or now traceable has to be removed');
	});
});
