/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Recovers upstream provenance for the grammars vendored under `extensions/<name>/syntaxes/`.
 *
 * `vscode-grammar-updater` writes two provenance fields into every grammar it generates:
 * `information_for_contributors` names the upstream repository and source path, and `version`
 * names the exact upstream commit the copy was taken from. Both are per grammar file, which is
 * what drift detection needs.
 *
 * `cgmanifest.json` is deliberately not used as the pin. It stores one commit hash per upstream
 * repository, so the four extensions that vendor two grammars from a single repository (perl,
 * python, scss, xml) overwrite each other's hash, and the surviving hash belongs to whichever
 * grammar the updater happened to write last.
 *
 * The `blob/master/` segment inside `information_for_contributors` is a constant string emitted
 * by the updater, not the branch the grammar was read from. Branches are recovered from the
 * `update-grammar` scripts instead, which is the only place a non-default branch is recorded;
 * every grammar whose script names no branch is read from whatever branch the repository reports
 * as its default.
 *
 * Two upstream behaviours this rests on are worth stating, because neither is visible in the code:
 *
 * - `vscode-grammar-updater` defaults to the literal branch `master` when a script names none, and
 *   a number of those repositories have since renamed to `main`. Those updates keep working only
 *   because GitHub redirects a renamed branch. This check never depends on that redirect -- it
 *   asks the API for the default branch -- but the redirect is not applied to a `?sha=master`
 *   query parameter, so "correcting" one of those scripts to pass `'master'` explicitly would
 *   make the history lookup fail rather than fall back.
 * - The updater records the pin from a `commits?path=` query with no `sha`, which is always the
 *   default branch, even for the grammars it downloads from a declared branch. Where the two
 *   differ, the pin will not be found on the declared branch and the grammar is reported as
 *   unverifiable rather than as current, which is the safe direction. All declared branches
 *   currently match their repository default.
 */

/** Upstream coordinates recorded inside a generated grammar file. */
export interface GrammarProvenance {
	/** Upstream GitHub repository, for example `atom/language-sass`. */
	repoId: string;
	/** Decoded path of the grammar source inside the upstream repository. */
	repoPath: string;
	/** Upstream commit this copy was generated from. */
	pinnedCommit: string;
}

/**
 * Either the provenance recovered from a grammar file, or the reason it could not be recovered.
 * Callers must render the reason rather than dropping the file, so an unreadable grammar can
 * never be mistaken for an up-to-date one.
 */
export type ProvenanceResult =
	| { readonly kind: 'resolved'; readonly provenance: GrammarProvenance }
	| { readonly kind: 'unresolved'; readonly reason: string };

/** A grammar file written by an `update-grammar` script. */
export interface UpdaterInvocation {
	/** Path of the generated grammar, relative to the extension folder declaring the script. */
	destination: string;
	/** Branch the source is read from, when the invocation names one explicitly. */
	branch: string | undefined;
}

interface GeneratedGrammar {
	information_for_contributors?: unknown;
	version?: unknown;
}

const CONVERTED_FROM = /^This file has been converted from https:\/\/github\.com\/(?<repoId>[^/\s]+\/[^/\s]+)\/blob\/master\/(?<repoPath>\S+)$/;
const VERSION_COMMIT = /^https:\/\/github\.com\/(?<repoId>[^/\s]+\/[^/\s]+)\/commit\/(?<sha>[0-9a-f]{40})$/;
const COMMAND_LINE_UPDATER = /vscode-grammar-updater(?:\/bin(?:\.js)?)?(?<operands>\s+\S.*)$/;
const UPDATER_MODULE_SCRIPT = /^node\s+(?<path>\.\/build\/[\w.-]+\.m?js)\s*$/;

/**
 * Reads the upstream repository, source path and pinned commit out of a generated grammar file.
 */
export function parseGrammarProvenance(contents: string): ProvenanceResult {
	let grammar: GeneratedGrammar;
	try {
		grammar = JSON.parse(contents) as GeneratedGrammar;
	} catch {
		return { kind: 'unresolved', reason: 'file is not valid JSON' };
	}

	const notes = Array.isArray(grammar.information_for_contributors) ? grammar.information_for_contributors : [];
	let source: RegExpExecArray | null = null;
	for (const note of notes) {
		if (typeof note === 'string') {
			source = CONVERTED_FROM.exec(note.trim());
			if (source) {
				break;
			}
		}
	}
	if (!source?.groups) {
		return { kind: 'unresolved', reason: 'information_for_contributors does not name an upstream source file' };
	}

	const version = typeof grammar.version === 'string' ? VERSION_COMMIT.exec(grammar.version.trim()) : null;
	if (!version?.groups) {
		return { kind: 'unresolved', reason: 'version does not name an upstream commit' };
	}
	if (source.groups.repoId.toLowerCase() !== version.groups.repoId.toLowerCase()) {
		return {
			kind: 'unresolved',
			reason: `information_for_contributors names ${source.groups.repoId} but version names ${version.groups.repoId}`
		};
	}

	let repoPath: string;
	try {
		// Updater scripts URL-encode spaces in source paths. Decode once here and let
		// URLSearchParams encode once when the API query is built.
		repoPath = decodeURIComponent(source.groups.repoPath);
	} catch {
		return { kind: 'unresolved', reason: `invalid URL encoding in upstream path "${source.groups.repoPath}"` };
	}

	return {
		kind: 'resolved',
		provenance: { repoId: version.groups.repoId, repoPath, pinnedCommit: version.groups.sha }
	};
}

/**
 * Reads the `node ./build/update-grammar.mjs` style delegation out of an npm script, returning
 * the extension-relative path of the module that performs the update.
 */
export function parseUpdaterModulePath(script: string): string | undefined {
	return UPDATER_MODULE_SCRIPT.exec(script.trim())?.groups?.path;
}

/**
 * Reads the grammars written by a `vscode-grammar-updater <repo> (<src> <dest>)+` command line.
 *
 * Returns `undefined` when the script is not that form so the caller can classify it explicitly
 * rather than silently skipping the extension. The command line form takes no branch operand, so
 * every invocation resolves against the upstream repository's default branch.
 */
export function parseCommandLineInvocations(script: string): UpdaterInvocation[] | undefined {
	// Only the segment that runs the updater is meaningful; `&&` chained commands would
	// otherwise have their operands folded into the source/destination pairing.
	const segment = script.split('&&').find(part => COMMAND_LINE_UPDATER.test(part));
	const operands = segment === undefined ? undefined : COMMAND_LINE_UPDATER.exec(segment)?.groups?.operands.trim().split(/\s+/);
	if (!operands || operands.some(operand => operand.startsWith('-'))) {
		return undefined;
	}
	// The first operand is the repository; the rest alternate source and destination.
	const pairs = operands.slice(1);
	if (pairs.length === 0 || pairs.length % 2 !== 0) {
		return undefined;
	}
	const invocations: UpdaterInvocation[] = [];
	for (let i = 1; i < pairs.length; i += 2) {
		invocations.push({ destination: pairs[i], branch: undefined });
	}
	return invocations;
}

/**
 * Reads the grammars written by an `updateGrammar.update(repo, src, dest, patch, branch)` module.
 *
 * Only the destination and the branch are taken from the script: several updater modules pass the
 * repository and source path through variables, while the generated grammar always records them
 * itself. The branch is the one piece of provenance that exists nowhere else.
 */
export function parseModuleInvocations(source: string): UpdaterInvocation[] {
	const invocations: UpdaterInvocation[] = [];
	for (const openIndex of findUpdateCalls(source)) {
		const args = splitCallArguments(source, openIndex);
		if (!args) {
			continue;
		}
		const destination = readStringLiteral(args[2]);
		if (destination === undefined) {
			// Skips the `function update(...)` declaration in updater modules that define their own
			// wrapper, whose third parameter is an identifier rather than a literal.
			continue;
		}
		invocations.push({ destination, branch: args.length > 4 ? readStringLiteral(args[4]) : undefined });
	}
	return invocations;
}

/**
 * Finds the opening parenthesis of every `update(` call, ignoring occurrences inside strings and
 * comments so that a commented-out invocation is not mistaken for a live one.
 */
function findUpdateCalls(source: string): number[] {
	const offsets: number[] = [];
	for (let i = 0; i < source.length; i++) {
		const character = source[i];
		if (character === '"' || character === '\'' || character === '`') {
			const end = skipStringLiteral(source, i);
			if (end === undefined) {
				break;
			}
			i = end;
			continue;
		}
		if (character === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
			const end = skipComment(source, i);
			if (end === undefined) {
				break;
			}
			i = end;
			continue;
		}
		if (!/[A-Za-z_$]/.test(character)) {
			continue;
		}
		let end = i;
		while (end + 1 < source.length && /[\w$]/.test(source[end + 1])) {
			end++;
		}
		if (source.slice(i, end + 1) === 'update') {
			let next = end + 1;
			while (next < source.length && /\s/.test(source[next])) {
				next++;
			}
			if (source[next] === '(') {
				offsets.push(next);
			}
		}
		i = end;
	}
	return offsets;
}

/**
 * Splits the arguments of a call whose opening parenthesis is at `openIndex`, honouring nesting,
 * strings and comments so that arrow-function arguments do not break the split.
 */
function splitCallArguments(source: string, openIndex: number): string[] | undefined {
	const args: string[] = [];
	let depth = 0;
	let start = openIndex + 1;
	for (let i = openIndex; i < source.length; i++) {
		const character = source[i];
		if (character === '"' || character === '\'' || character === '`') {
			const end = skipStringLiteral(source, i);
			if (end === undefined) {
				return undefined;
			}
			i = end;
			continue;
		}
		if (character === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
			const end = skipComment(source, i);
			if (end === undefined) {
				return undefined;
			}
			i = end;
			continue;
		}
		if (character === '(' || character === '[' || character === '{') {
			depth++;
			continue;
		}
		if (character === ')' || character === ']' || character === '}') {
			depth--;
			if (depth === 0) {
				args.push(source.slice(start, i));
				return args.length === 1 && args[0].trim() === '' ? [] : args;
			}
			continue;
		}
		if (character === ',' && depth === 1) {
			args.push(source.slice(start, i));
			start = i + 1;
		}
	}
	return undefined;
}

/** Returns the index of the closing quote of the literal starting at `start`. */
function skipStringLiteral(source: string, start: number): number | undefined {
	const quote = source[start];
	for (let i = start + 1; i < source.length; i++) {
		if (source[i] === '\\') {
			i++;
			continue;
		}
		if (source[i] === quote) {
			return i;
		}
	}
	return undefined;
}

/** Returns the index of the last character of the comment starting at `start`. */
function skipComment(source: string, start: number): number | undefined {
	if (source[start + 1] === '/') {
		const end = source.indexOf('\n', start);
		return end === -1 ? source.length - 1 : end;
	}
	const end = source.indexOf('*/', start + 2);
	return end === -1 ? undefined : end + 1;
}

/** Returns the value of a single string literal expression, or `undefined` for anything else. */
function readStringLiteral(expression: string | undefined): string | undefined {
	const trimmed = expression?.trim();
	if (!trimmed || trimmed.length < 2) {
		return undefined;
	}
	const quote = trimmed[0];
	if ((quote !== '"' && quote !== '\'' && quote !== '`') || trimmed[trimmed.length - 1] !== quote) {
		return undefined;
	}
	const value = trimmed.slice(1, -1);
	return value.includes(quote) || value.includes('${') ? undefined : value;
}
