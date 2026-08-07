/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { suite, test } from 'node:test';
import { commitsUrl, createDriftReport, parseUpdateGrammarScript } from '../checkGrammarDrift.ts';

const source = {
	extension: 'example',
	repoId: 'owner/repository',
	repoPath: 'Syntaxes/Grammar Name.plist'
};

suite('grammar drift check', () => {
	test('decodes updater paths before encoding the API query once', () => {
		const [parsed] = parseUpdateGrammarScript(
			'example',
			'node vscode-grammar-updater/bin owner/repository Syntaxes/Grammar%20Name.plist ./syntaxes/grammar.tmLanguage.json'
		);

		assert.deepStrictEqual(parsed, source);
		assert.strictEqual(
			commitsUrl(parsed, 100),
			'https://api.github.com/repos/owner/repository/commits?path=Syntaxes%2FGrammar+Name.plist&per_page=100'
		);
	});

	test('treats a newer repository snapshot with the latest grammar as current', () => {
		const latestGrammarCommit = {
			sha: 'grammar-latest',
			commit: { author: { date: '2026-08-01T00:00:00Z' } }
		};

		assert.strictEqual(
			createDriftReport(source, 'newer-snapshot', [latestGrammarCommit], [latestGrammarCommit]),
			undefined
		);
	});

	test('counts grammar changes rather than repository snapshot commits', () => {
		const commits = [
			{ sha: 'grammar-latest', commit: { author: { date: '2026-08-01T00:00:00Z' } } },
			{ sha: 'grammar-middle', commit: { author: { date: '2026-07-01T00:00:00Z' } } },
			{ sha: 'grammar-pinned', commit: { author: { date: '2026-06-01T00:00:00Z' } } }
		];

		assert.deepStrictEqual(
			createDriftReport(source, 'newer-snapshot', commits, [commits[2]], Date.parse('2026-08-11T00:00:00Z')),
			{
				extension: 'example',
				repoId: 'owner/repository',
				repoPath: 'Syntaxes/Grammar Name.plist',
				pinnedCommit: 'newer-snapshot',
				latestCommit: 'grammar-latest',
				latestCommitDate: '2026-08-01T00:00:00Z',
				driftSinceDate: '2026-07-01T00:00:00Z',
				ageInDays: 41,
				commitsBehind: 2,
				pinnedFound: true
			}
		);
	});
});
