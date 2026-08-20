/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { suite, test } from 'node:test';
import {
	parseCommandLineInvocations,
	parseGrammarProvenance,
	parseModuleInvocations,
	parseUpdaterModulePath
} from '../grammarProvenance.ts';

function generatedGrammar(repoId: string, repoPath: string, sha: string): string {
	return JSON.stringify({
		information_for_contributors: [
			`This file has been converted from https://github.com/${repoId}/blob/master/${repoPath}`,
			'If you want to provide a fix or improvement, please create a pull request against the original repository.',
			'Once accepted there, we are happy to receive an update request.'
		],
		version: `https://github.com/${repoId}/commit/${sha}`,
		scopeName: 'source.example'
	});
}

suite('grammar provenance', () => {
	test('reads the repository, source path and pinned commit out of a generated grammar', () => {
		assert.deepStrictEqual(
			parseGrammarProvenance(generatedGrammar('atom/language-sass', 'grammars/scss.cson', 'f52ab12f7f9346cc2568129d8c4419bd3d506b47')),
			{
				kind: 'resolved',
				provenance: {
					repoId: 'atom/language-sass',
					repoPath: 'grammars/scss.cson',
					pinnedCommit: 'f52ab12f7f9346cc2568129d8c4419bd3d506b47'
				}
			}
		);
	});

	test('gives each grammar of a two grammar repository its own pin, unlike the repository wide cgmanifest hash', () => {
		// extensions/scss vendors two grammars from atom/language-sass. cgmanifest.json can only
		// hold one hash for the pair, and PR #330193 left it holding sassdoc's, which made the
		// byte-current scss grammar look years stale. The per file pins cannot collide this way.
		assert.deepStrictEqual(
			[
				parseGrammarProvenance(generatedGrammar('atom/language-sass', 'grammars/scss.cson', 'f52ab12f7f9346cc2568129d8c4419bd3d506b47')),
				parseGrammarProvenance(generatedGrammar('atom/language-sass', 'grammars/sassdoc.cson', '303bbf0c250fe380b9e57375598cfd916110758b'))
			].map(result => result.kind === 'resolved' ? [result.provenance.repoPath, result.provenance.pinnedCommit] : result),
			[
				['grammars/scss.cson', 'f52ab12f7f9346cc2568129d8c4419bd3d506b47'],
				['grammars/sassdoc.cson', '303bbf0c250fe380b9e57375598cfd916110758b']
			]
		);
	});

	test('decodes upstream paths that the updater scripts URL encode', () => {
		assert.deepStrictEqual(
			parseGrammarProvenance(generatedGrammar('textmate/perl.tmbundle', 'Syntaxes/Perl%206.tmLanguage', 'a'.repeat(40))),
			{
				kind: 'resolved',
				provenance: {
					repoId: 'textmate/perl.tmbundle',
					repoPath: 'Syntaxes/Perl 6.tmLanguage',
					pinnedCommit: 'a'.repeat(40)
				}
			}
		);
	});

	test('reports why provenance could not be recovered instead of dropping the file', () => {
		assert.deepStrictEqual(
			[
				parseGrammarProvenance('not json'),
				parseGrammarProvenance(JSON.stringify({ scopeName: 'source.example' })),
				parseGrammarProvenance(JSON.stringify({
					information_for_contributors: ['This file has been converted from https://github.com/owner/repository/blob/master/grammar.cson'],
					version: '0.1.0'
				})),
				parseGrammarProvenance(JSON.stringify({
					information_for_contributors: ['This file has been converted from https://github.com/owner/repository/blob/master/grammar.cson'],
					version: `https://github.com/other/repository/commit/${'b'.repeat(40)}`
				}))
			],
			[
				{ kind: 'unresolved', reason: 'file is not valid JSON' },
				{ kind: 'unresolved', reason: 'information_for_contributors does not name an upstream source file' },
				{ kind: 'unresolved', reason: 'version does not name an upstream commit' },
				{ kind: 'unresolved', reason: 'information_for_contributors names owner/repository but version names other/repository' }
			]
		);
	});

	test('reads every source and destination pair from a command line updater invocation', () => {
		assert.deepStrictEqual(
			parseCommandLineInvocations('node ../node_modules/vscode-grammar-updater/bin atom/language-sass grammars/scss.cson ./syntaxes/scss.tmLanguage.json grammars/sassdoc.cson ./syntaxes/sassdoc.tmLanguage.json'),
			[
				{ destination: './syntaxes/scss.tmLanguage.json', branch: undefined },
				{ destination: './syntaxes/sassdoc.tmLanguage.json', branch: undefined }
			]
		);
	});

	test('rejects command lines it cannot pair reliably rather than inventing destinations', () => {
		assert.deepStrictEqual(
			[
				parseCommandLineInvocations('node ./build/update-grammar.mjs'),
				parseCommandLineInvocations('node ../node_modules/vscode-grammar-updater/bin owner/repository only-a-source.cson'),
				parseCommandLineInvocations('node ../node_modules/vscode-grammar-updater/bin owner/repository --flag src.cson ./syntaxes/out.json')
			],
			[undefined, undefined, undefined]
		);
	});

	test('reads only the updater segment of an && chained script', () => {
		assert.deepStrictEqual(
			parseCommandLineInvocations('node ../node_modules/vscode-grammar-updater/bin owner/repository src.cson ./syntaxes/out.json && node ./build/postprocess.mjs'),
			[{ destination: './syntaxes/out.json', branch: undefined }]
		);
	});

	test('recovers the non default branch that only the updater module records', () => {
		const module = [
			'var updateGrammar = require(\'vscode-grammar-updater\');',
			'async function updateGrammars() {',
			'\tawait updateGrammar.update(\'RedCMD/YAML-Syntax-Highlighter\', \'syntaxes/yaml.tmLanguage.json\', \'./syntaxes/yaml.tmLanguage.json\',  undefined, \'main\');',
			'\tawait updateGrammar.update(\'textmate/c.tmbundle\', \'Syntaxes/Platform.tmLanguage\', \'./syntaxes/platform.tmLanguage.json\');',
			'}'
		].join('\n');

		assert.deepStrictEqual(parseModuleInvocations(module), [
			{ destination: './syntaxes/yaml.tmLanguage.json', branch: 'main' },
			{ destination: './syntaxes/platform.tmLanguage.json', branch: undefined }
		]);
	});

	test('splits invocations around arrow functions, comments and sibling extension destinations', () => {
		const module = [
			'import { update } from \'vscode-grammar-updater\';',
			'function update2(repoId, repoPath, dest, modify) { }',
			'// update(\'commented/out\', \'a\', \'./syntaxes/commented.json\');',
			'update(tsGrammarRepo, \'TypeScriptReact.tmLanguage\', \'../javascript/syntaxes/JavaScript.tmLanguage.json\', grammar => adaptToJavaScript(patchGrammar(grammar), \'.js\'));',
			'vscodeGrammarUpdater.update(razorGrammarRepo, grammarPath, \'./syntaxes/cshtml.tmLanguage.json\', grammar => patchGrammar(grammar), \'main\');'
		].join('\n');

		assert.deepStrictEqual(parseModuleInvocations(module), [
			{ destination: '../javascript/syntaxes/JavaScript.tmLanguage.json', branch: undefined },
			{ destination: './syntaxes/cshtml.tmLanguage.json', branch: 'main' }
		]);
	});

	test('resolves the updater module an npm script delegates to', () => {
		assert.deepStrictEqual(
			[
				parseUpdaterModulePath('node ./build/update-grammars.js'),
				parseUpdaterModulePath('node ./build/update-grammar.mjs'),
				parseUpdaterModulePath('node ../node_modules/vscode-grammar-updater/bin owner/repository a b')
			],
			['./build/update-grammars.js', './build/update-grammar.mjs', undefined]
		);
	});
});
