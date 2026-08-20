import {
	BUILTIN_NAMES,
	DOT_KEYWORDS,
	SIGNATURES,
	formatSignature,
	evaluate,
	OPCODES,
	parse,
	SEP,
	SourceFile,
	type Definition,
	type EvalEnv,
	type ModuleScope,
	type SegmentInfo,
	type Value,
} from "@sfotty-pie/spasm";

import { formatValue } from "./outline.ts";

/**
 * Completion candidate building, kept free of LSP library imports so it can
 * run standalone (structurally compatible with `CompletionItem`).
 */

/** The LSP `CompletionItemKind` constants this module uses. */
const KIND = {
	method: 2,
	function: 3,
	field: 5,
	variable: 6,
	module: 9,
	enumMember: 20,
	constant: 21,
	keyword: 14,
} as const;

export interface CompletionCandidate {
	label: string;
	kind: (typeof KIND)[keyof typeof KIND];
	detail?: string;
	documentation?: string;
}

export interface CompletionInputs {
	/** The current file's module id (absolute path). */
	path: string;
	/** Offset of the cursor in the document. */
	offset: number;
	/** The line's text from its start up to the cursor. */
	linePrefix: string;
	/** The document's full text (for enclosing-macro-body detection). */
	text: string;
	definitions: Map<string, Definition>;
	moduleScopes: Map<string, ModuleScope>;
	/** Every segment the analysis saw (`.segment(name)`'s view), for name
	 * completion and value-directed `::` completion. */
	segments?: Map<string, SegmentInfo>;
}

// Optional label prefixes (named or anonymous), then the word being typed.
// Matching means the cursor is naming a statement: a mnemonic, a directive,
// or a macro call.
const STATEMENT_PREFIX =
	/^[ \t]*(?::[ \t]+)?(?:@?[A-Za-z_]\w*[ \t]*:[ \t]+)*\.?@?\w*$/;

// A `::` path hugging the cursor's word: capture the segments before it.
const PATH_PREFIX = /(@?[A-Za-z_]\w*(?:::@?[A-Za-z_]\w*)*)::@?\w*$/;

// The start of an assignment's right-hand side: the one expression spot where
// a directive (`name = .import "m"`) is valid.
const ASSIGNMENT_RHS =
	/^[ \t]*(?:\.export[ \t]+)?@?[A-Za-z_]\w*(?:\([^)]*\))?[ \t]*:?=[ \t]*\.?\w*$/;

// An expression macro's parameter list, when the cursor is in its body (same
// line by definition): `DOUBLE(v) = 2 * v`.
const EXPRESSION_MACRO =
	/^[ \t]*(?:\.export[ \t]+)?@?[A-Za-z_]\w*\(([^)]*)\)[ \t]*=/;

export function buildCompletions(
	inputs: CompletionInputs,
): CompletionCandidate[] {
	const { linePrefix } = inputs;
	if (inComment(linePrefix)) return [];

	const segmentNames = segmentNameCompletions(inputs);
	if (segmentNames) return segmentNames;
	if (inComment(linePrefix) || inString(linePrefix)) return [];

	const macroParams = macroParamCompletions(linePrefix);
	if (macroParams) return macroParams;
	const statement = STATEMENT_PREFIX.test(linePrefix);
	const path = PATH_PREFIX.exec(linePrefix);
	if (path) {
		// `.cpu::` - the debug pseudovariable's fixed key set (the leading dot
		// sits just before the matched root, which the path regex can't see).
		if (
			path[1]!.toLowerCase() === "cpu" &&
			linePrefix[path.index - 1] === "."
		) {
			return CPU_KEY_COMPLETIONS;
		}
		// Statement-ness of the *path*: the whole line prefix ends in `::`,
		// which the statement regex rejects - what matters is whether the
		// path's root sits where a mnemonic would (`branch::jne` is a macro
		// call; `.byte branch::X` is not).
		const pathStatement = STATEMENT_PREFIX.test(
			linePrefix.slice(0, path.index) + "x",
		);
		return pathCompletions(inputs, path[1]!.split("::"), pathStatement);
	}
	// `::` after any other expression (`.attributes(x)::`, `.segment("X")::`,
	// `F(1)::`, `T[0]::`): value-directed - evaluate the object, offer its keys.
	const valueKeys = valueKeyCompletions(inputs);
	if (valueKeys) return valueKeys;
	if (statement) return statementCompletions(inputs);
	const attributes = attributeCompletions(linePrefix);
	if (attributes) return attributes;
	return expressionCompletions(inputs);
}

// A `.macro NAME ` header with the cursor where a parameter starts: after
// the name, or after a comma (a `.kwonly` marker may already be there).
const MACRO_HEADER =
	/^[ \t]*(?:\.export[ \t]+)?\.macro[ \t]+@?[A-Za-z_]\w*[ \t]+(.*)$/i;
const PARAM_START = /(?:^|,)[ \t]*(\.kwonly[ \t]+)?\.?\w*$/i;

/** `.out` / `.kwonly` in a macro header's parameter slots - the markers the
 * statement and expression completions never offer. */
function macroParamCompletions(
	linePrefix: string,
): CompletionCandidate[] | undefined {
	const header = MACRO_HEADER.exec(linePrefix);
	if (!header) return undefined;
	const slot = PARAM_START.exec(header[1]!);
	if (!slot) return undefined;
	const markers = slot[1] ? ["out"] : ["out", "kwonly"];
	return markers.map((name) => ({
		label: "." + name,
		kind: KIND.keyword,
		...signatureDetail(name),
	}));
}

// A `:=` definition, up to its RHS: the attribute tail follows at the first
// top-level comma. `.define_segment "X"` likewise, with `addrspace` only.
const LABEL_DEFINITION = /^[ \t]*(?:\.export[ \t]+)?@?[A-Za-z_]\w*[ \t]*:=/;
const DEFINE_SEGMENT = /^[ \t]*\.define_segment[ \t]+"[^"]*"/i;
// `.import "x"` / `name = .import "x"` - the tail takes `segment_map:`.
const IMPORT_HEAD =
	/^[ \t]*(?:(?:\.export[ \t]+)?|@?[A-Za-z_]\w*[ \t]*=[ \t]*)\.import[ \t]+"[^"]*"/i;
// The cursor is on an attribute key: a top-level comma, then a partial word.
const ATTRIBUTE_KEY = /,[ \t]*[A-Za-z_]?\w*$/;

/**
 * The name a splat entry supplies for `local` - `local` itself for a plain
 * splat, the export a `{ a, b: c } = .import "m"` pattern named for it, and
 * undefined when the pattern does not carry the name at all.
 */
function throughSplat(
	splat: { only?: ReadonlyMap<string, string> },
	local: string,
): string | undefined {
	return splat.only ? splat.only.get(local) : local;
}

/** A registry entry's signature and doc, for a candidate's detail. */
function signatureDetail(name: string): {
	detail?: string;
	documentation?: string;
} {
	const spec = SIGNATURES.get(name);
	if (!spec) return {};
	return { detail: formatSignature(spec), documentation: spec.doc };
}

/** The keyword-only parameters of a registry entry - what a tail offers. */
function keywordParams(name: string) {
	return (SIGNATURES.get(name)?.params ?? []).filter((p) => p.keywordOnly);
}

/**
 * Keyword-tail completions, from the signature registry: after `NAME :=
 * expr,` and inside an `.address(...)` call, `.address`'s keywords; after
 * `.define_segment "X",`, `.define_segment`'s; after `.import "x",`,
 * `.import`'s. Keys already given on the line are skipped. Returns
 * undefined when the cursor isn't in a tail.
 */
function attributeCompletions(
	linePrefix: string,
): CompletionCandidate[] | undefined {
	if (!ATTRIBUTE_KEY.test(linePrefix)) return undefined;
	let owner: string;
	let tailStart: number;
	const address = lastOpenCall(linePrefix, "address");
	if (address !== -1) {
		owner = "address";
		tailStart = address;
	} else if (LABEL_DEFINITION.test(linePrefix)) {
		owner = "address";
		tailStart = LABEL_DEFINITION.exec(linePrefix)![0].length;
	} else if (DEFINE_SEGMENT.test(linePrefix)) {
		owner = "define_segment";
		tailStart = DEFINE_SEGMENT.exec(linePrefix)![0].length;
	} else if (IMPORT_HEAD.test(linePrefix)) {
		owner = "import";
		tailStart = IMPORT_HEAD.exec(linePrefix)![0].length;
	} else {
		return undefined;
	}
	// The comma before the cursor must be at the tail's bracket depth - a
	// comma inside a nested `.address(...)` or `{ ... }` is not a tail comma.
	const tail = linePrefix.slice(tailStart);
	if (bracketDepth(tail.slice(0, tail.lastIndexOf(","))) !== 0) {
		return undefined;
	}
	return keywordParams(owner)
		.filter((param) => !new RegExp(`\\b${param.name}[ \\t]*:`).test(tail))
		.map((param) => ({
			label: param.name + ":",
			kind: KIND.variable,
			detail: `${param.type ?? "attribute"}${param.default === undefined ? "" : ` = ${param.default}`}`,
			documentation: param.doc,
		}));
}

/** Net `(`/`{` depth of a text fragment. */
function bracketDepth(text: string): number {
	let depth = 0;
	for (const char of text) {
		if (char === "(" || char === "{") depth++;
		else if (char === ")" || char === "}") depth--;
	}
	return depth;
}

/** The index just past the `(` of the innermost still-open `.name(` call in
 * the prefix, or -1. */
function lastOpenCall(linePrefix: string, name: string): number {
	const re = new RegExp(`\\.${name}[ \\t]*\\(`, "gi");
	let result = -1;
	for (const match of linePrefix.matchAll(re)) {
		const after = match.index + match[0].length;
		if (bracketDepth(linePrefix.slice(after)) >= 0) result = after;
	}
	return result;
}

// The `.cpu::` members: registers, flags, and branch-mnemonic condition
// aliases - a fixed vocabulary, valid only inside `.dbgtrace`/`.dbgassert`.
const CPU_KEY_COMPLETIONS: CompletionCandidate[] = [
	...["a", "x", "y", "s", "p", "pc"].map((name) => ({
		label: name,
		kind: KIND.variable,
		detail: "register",
	})),
	...["n", "z", "c", "v", "d", "i", "b"].map((name) => ({
		label: name,
		kind: KIND.field,
		detail: "flag",
	})),
	...Object.entries({
		eq: "Z set",
		ne: "Z clear",
		cs: "C set",
		cc: "C clear",
		mi: "N set",
		pl: "N clear",
		vs: "V set",
		vc: "V clear",
	}).map(([name, detail]) => ({
		label: name,
		kind: KIND.enumMember,
		detail: `condition (${detail})`,
	})),
];

function inComment(linePrefix: string): boolean {
	// A ; outside a string starts a comment; strings are single-line, so
	// scanning the prefix suffices.
	let quoted: '"' | "'" | undefined;
	for (let i = 0; i < linePrefix.length; i++) {
		const char = linePrefix[i]!;
		if (quoted) {
			if (char === "\\") i++;
			else if (char === quoted) quoted = undefined;
		} else if (char === '"' || char === "'") quoted = char;
		else if (char === ";") return true;
	}
	return false;
}

function inString(linePrefix: string): boolean {
	let quoted: '"' | "'" | undefined;
	for (let i = 0; i < linePrefix.length; i++) {
		const char = linePrefix[i]!;
		if (quoted) {
			if (char === "\\") i++;
			else if (char === quoted) quoted = undefined;
		} else if (char === '"' || char === "'") quoted = char;
	}
	return quoted !== undefined;
}

/** Mnemonics, directives, and callable macros. */
function statementCompletions(inputs: CompletionInputs): CompletionCandidate[] {
	const out = new Map<string, CompletionCandidate>();
	// Statement keywords only - the expression builtins complete in
	// expression position instead.
	for (const keyword of DOT_KEYWORDS) {
		if (EXPRESSION_KEYWORDS.has(keyword)) continue;
		out.set("." + keyword, {
			label: "." + keyword,
			kind: KIND.keyword,
			...signatureDetail(keyword),
		});
	}
	for (const mnemonic of Object.keys(OPCODES)) {
		const label = mnemonic.toLowerCase();
		out.set(label, { label, kind: KIND.keyword });
	}
	addMacros(out, inputs, inputs.path, false);
	for (const splat of scopeOf(inputs)?.splats ?? []) {
		addMacros(out, inputs, splat.id, true, splat.only);
	}
	addBindings(out, inputs);
	// `.out` params are defined in label position, so bodies offer them here.
	addEnclosingMacroParams(out, inputs);
	return [...out.values()];
}

/** Symbols visible in expression position. */
function expressionCompletions(
	inputs: CompletionInputs,
): CompletionCandidate[] {
	const out = new Map<string, CompletionCandidate>();
	addOwnSymbols(out, inputs);
	for (const splat of scopeOf(inputs)?.splats ?? []) {
		addModuleExports(out, inputs, splat.id, splat.only);
	}
	addBindings(out, inputs);
	addLocals(out, inputs);
	addEnclosingMacroParams(out, inputs);
	addExpressionMacroParams(out, inputs);
	addKeywordArgs(out, inputs);
	// At an argument's start inside a call whose positional slots are used
	// up (or after a keyword), only keywords can follow: offer just them.
	// Otherwise they join the expression candidates in normal order.
	const keys = new Map<string, CompletionCandidate>();
	const keywordsOnly = addCallKeywordArgs(keys, inputs);
	if (keywordsOnly && keys.size) return [...keys.values()];
	for (const [label, candidate] of keys) out.set(label, candidate);
	// The expression builtins: operand constructors/predicates, value
	// predicates, `.segment()`, `.pop()`.
	for (const name of BUILTIN_NAMES) {
		out.set("." + name, {
			label: "." + name,
			kind: KIND.keyword,
			...signatureDetail(name),
		});
	}
	out.set(".segment", { label: ".segment", kind: KIND.keyword });
	out.set(".pop", { label: ".pop", kind: KIND.keyword });
	out.set(".error", { label: ".error", kind: KIND.keyword });
	out.set(".warning", { label: ".warning", kind: KIND.keyword });
	out.set(".null", { label: ".null", kind: KIND.keyword });
	// The debug runtime terms (`.peek`/`.dpeek`/`.dump` arrive via
	// BUILTIN_NAMES above) and the ambient-channel reader.
	out.set(".cpu", { label: ".cpu", kind: KIND.keyword });
	out.set(".dbgchannel", { label: ".dbgchannel", kind: KIND.keyword });
	if (ASSIGNMENT_RHS.test(inputs.linePrefix)) {
		out.set(".import", { label: ".import", kind: KIND.keyword });
	}
	return [...out.values()];
}

// The head of a macro-call line: optional labels, then the callee (possibly
// `ns::name`), then whitespace - meaning the cursor is in the argument area.
const CALL_HEAD =
	/^[ \t]*(?::[ \t]+)?(?:@?[A-Za-z_]\w*[ \t]*:[ \t]+)*(@?[A-Za-z_]\w*(?:::@?[A-Za-z_]\w*)?)[ \t]/;

/**
 * In a macro call's argument area, offer the params as keyword arguments
 * (`aux1:`), skipping ones already given by name on the line.
 */
function addKeywordArgs(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): void {
	const head = CALL_HEAD.exec(inputs.linePrefix)?.[1];
	if (!head) return;
	const key = resolveMacroKey(inputs, head);
	if (key === undefined) return;

	const prefix = key + "\0";
	for (const [symbol, definition] of inputs.definitions) {
		if (definition.kind !== "parameter" || !symbol.startsWith(prefix)) {
			continue;
		}
		const name = symbol.slice(prefix.length);
		if (name.includes("\0")) continue;
		// Already given by name on this line?
		if (new RegExp(`\\b${name}[ \\t]*:`).test(inputs.linePrefix)) continue;
		out.set(name + ":", { label: name + ":", kind: KIND.variable });
	}
}

/**
 * Inside the innermost open call `(...)` on the line - a builtin's
 * (`.dump_text(...`) or an expression macro's (`F(...`, `ns::F(...`) - offer
 * its parameters as keyword arguments (`until:`), from the signature
 * registry or the function's own parameter definitions, skipping ones
 * already given by name. Everything with a signature, one mechanism.
 */
function addCallKeywordArgs(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): boolean {
	const call = innermostOpenCall(inputs.linePrefix);
	if (!call) return false;
	const given = inputs.linePrefix.slice(call.argsStart);
	// The arguments written so far, split at the call's own commas; the
	// cursor is at an argument's start when the current one is a bare word.
	const args = splitTopLevel(given);
	const current = args[args.length - 1] ?? "";
	const atArgumentStart = /^[ \t]*@?\w*$/.test(current);
	const isKeyword = (arg: string) => /^[ \t]*@?\w+[ \t]*:/.test(arg);
	const positionalsGiven = args
		.slice(0, -1)
		.filter((a) => !isKeyword(a)).length;
	const sawKeyword = args.slice(0, -1).some(isKeyword);
	const offer = (name: string, detail?: string, documentation?: string) => {
		if (new RegExp(`\\b${name}[ \\t]*:`).test(given)) return;
		out.set(name + ":", {
			label: name + ":",
			kind: KIND.variable,
			...(detail && { detail }),
			...(documentation && { documentation }),
		});
	};
	let positionalCount: number;
	if (call.callee.startsWith(".")) {
		const spec = SIGNATURES.get(call.callee.slice(1).toLowerCase());
		if (!spec || spec.kind !== "builtin") return false;
		positionalCount = spec.params.filter((p) => !p.keywordOnly).length;
		spec.params.forEach((param, i) => {
			// A slot already filled positionally isn't offered.
			if (!param.keywordOnly && i < positionalsGiven) return;
			offer(
				param.name,
				`${param.type ?? ""}${param.default === undefined ? "" : ` = ${param.default}`}`.trim(),
				param.doc,
			);
		});
	} else {
		// A user function: its params are symbols under its name, in
		// definition order.
		const key = resolveSymbolKey(inputs, call.callee);
		if (key === undefined) return false;
		const prefix = key + "\0";
		const names: string[] = [];
		for (const [symbol, definition] of inputs.definitions) {
			if (definition.kind !== "parameter" || !symbol.startsWith(prefix)) {
				continue;
			}
			const name = symbol.slice(prefix.length);
			if (name.includes("\0")) continue;
			names.push(name);
		}
		positionalCount = names.length;
		names.forEach((name, i) => {
			if (i < positionalsGiven) return;
			offer(name);
		});
	}
	return atArgumentStart && (sawKeyword || positionalsGiven >= positionalCount);
}

/** Split text at commas outside brackets and strings. */
function splitTopLevel(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | undefined;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const char = text[i]!;
		if (quote) {
			if (char === "\\") i++;
			else if (char === quote) quote = undefined;
			continue;
		}
		if (char === '"' || char === "'") quote = char;
		else if (char === "(" || char === "{" || char === "[") depth++;
		else if (char === ")" || char === "}" || char === "]") depth--;
		else if (char === "," && depth === 0) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts;
}

/** The innermost `(` still open on the line, and the callee written before
 * it (`.name`, `name`, or `ns::name`); undefined when not inside a call. */
function innermostOpenCall(
	linePrefix: string,
): { callee: string; argsStart: number } | undefined {
	const stack: number[] = [];
	for (let i = 0; i < linePrefix.length; i++) {
		const char = linePrefix[i];
		if (char === "(" || char === "{" || char === "[") stack.push(i);
		else if (char === ")" || char === "}" || char === "]") stack.pop();
	}
	while (stack.length) {
		const at = stack.pop()!;
		if (linePrefix[at] !== "(") return undefined; // inside a list/dict, not a call
		const head = /(\.?@?[A-Za-z_]\w*(?:::@?[A-Za-z_]\w*)*)[ \t]*$/.exec(
			linePrefix.slice(0, at),
		);
		if (head) return { callee: head[1]!, argsStart: at + 1 };
		return undefined; // `(` of grouping, not a call
	}
	return undefined;
}

/** The scope inputs name resolution needs (signature help shares them). */
export type ResolveInputs = Pick<
	CompletionInputs,
	"path" | "definitions" | "moduleScopes"
>;

/** A macro call's qualified key: own, splat-exported, or `ns::name`. */
export function resolveMacroKey(
	inputs: ResolveInputs,
	head: string,
): string | undefined {
	const scope = inputs.moduleScopes.get(inputs.path);
	const sep = head.indexOf("::");
	if (sep !== -1) {
		const bound = scope?.bindings.get(head.slice(0, sep));
		const name = head.slice(sep + 2);
		if (bound && inputs.moduleScopes.get(bound)?.macroExports.has(name)) {
			return bound + "\0\0" + name;
		}
		return undefined;
	}
	if (inputs.definitions.has(inputs.path + "\0\0" + head)) {
		return inputs.path + "\0\0" + head;
	}
	for (const splat of scope?.splats ?? []) {
		const exported = throughSplat(splat, head);
		if (
			exported !== undefined &&
			inputs.moduleScopes.get(splat.id)?.macroExports.has(exported)
		) {
			return splat.id + "\0\0" + exported;
		}
	}
	return undefined;
}

/** A symbol's qualified key: own, splat-exported, or `ns::name`. */
export function resolveSymbolKey(
	inputs: ResolveInputs,
	head: string,
): string | undefined {
	const scope = inputs.moduleScopes.get(inputs.path);
	const sep = head.indexOf("::");
	if (sep !== -1) {
		const bound = scope?.bindings.get(head.slice(0, sep));
		const name = head.slice(sep + 2);
		if (bound && inputs.moduleScopes.get(bound)?.exports.has(name)) {
			return bound + "\0" + name;
		}
		return undefined;
	}
	if (inputs.definitions.has(inputs.path + "\0" + head)) {
		return inputs.path + "\0" + head;
	}
	for (const splat of scope?.splats ?? []) {
		const exported = throughSplat(splat, head);
		if (
			exported !== undefined &&
			inputs.moduleScopes.get(splat.id)?.exports.has(exported)
		) {
			return splat.id + "\0" + exported;
		}
	}
	return undefined;
}

/** Dot keywords that are expression builtins, not statements. */
const EXPRESSION_KEYWORDS: ReadonlySet<string> = new Set([
	...BUILTIN_NAMES,
	"pop",
	"null",
	"cpu",
]);

/**
 * Inside a `.macro` body, the macro's params are in scope. The body extent
 * isn't in the definitions map, so find the enclosing `.macro`/`.endmacro`
 * pair textually (both are line-anchored directives).
 */
function addEnclosingMacroParams(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): void {
	const before = inputs.text.slice(0, inputs.offset);
	const opens =
		/(?:^|\n)[ \t]*(?:\.export[ \t]+)?\.(macro|endmacro)(?:[ \t]+(@?[A-Za-z_]\w*))?/gi;
	let enclosing: string | undefined;
	for (const match of before.matchAll(opens)) {
		enclosing = match[1]!.toLowerCase() === "macro" ? match[2] : undefined;
	}
	if (enclosing === undefined) return;

	const prefix = inputs.path + SEP + SEP + enclosing + SEP;
	for (const [key, definition] of inputs.definitions) {
		if (definition.kind !== "parameter" || !key.startsWith(prefix)) continue;
		const name = key.slice(prefix.length);
		out.set(name, { label: name, kind: KIND.variable });
	}

	// The body's own definitions so far (`k = ...`, `k := ...`, `k:`, `.var
	// k`): a never-expanded body defines no symbols, so read them off the
	// text between the `.macro` and the cursor.
	const bodyStart = before.lastIndexOf(
		"\n",
		before.search(/(?:^|\n)[ \t]*(?:\.export[ \t]+)?\.macro\b[^\n]*$/i),
	);
	const body = before.slice(bodyStart < 0 ? 0 : bodyStart);
	const definitionLine =
		/(?:^|\n)[ \t]*(?:\.var[ \t]+)?(@?[A-Za-z_]\w*)[ \t]*(?::=|=(?!=)|:(?![:=]))/g;
	for (const match of body.matchAll(definitionLine)) {
		const name = match[1]!;
		if (/^(?:a|x|y)$/i.test(name) || out.has(name)) continue;
		out.set(name, { label: name, kind: KIND.variable, detail: "body local" });
	}
}

/** On an expression-macro line (`F(x) = ...`), the params are in scope. */
function addExpressionMacroParams(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): void {
	const match = EXPRESSION_MACRO.exec(inputs.linePrefix);
	if (!match) return;
	for (const param of match[1]!.split(",")) {
		const name = param.trim();
		if (/^@?[A-Za-z_]\w*$/.test(name)) {
			out.set(name, { label: name, kind: KIND.variable });
		}
	}
}

/** Completions after `::`: a binding's exports, or a dictionary's keys. */
function pathCompletions(
	inputs: CompletionInputs,
	segments: string[],
	statement: boolean,
): CompletionCandidate[] {
	const out = new Map<string, CompletionCandidate>();
	const root = segments[0]!;

	// A namespace binding: first key completes the bound module's exports
	// (and, in statement position, its exported macros).
	const bound = scopeOf(inputs)?.bindings.get(root);
	if (bound !== undefined) {
		if (segments.length === 1) {
			addModuleExports(out, inputs, bound);
			if (statement) {
				for (const name of inputs.moduleScopes.get(bound)?.macroExports ?? []) {
					out.set(name, { label: name, kind: KIND.method });
				}
			}
		} else {
			addDictKeys(out, inputs, bound, segments.slice(1));
		}
		return [...out.values()];
	}

	// A dictionary in scope: own module first, then splat exports.
	const ownerOf = (module: string): string | undefined =>
		inputs.definitions.has(module + SEP + root) ? module : undefined;
	const owner =
		ownerOf(inputs.path) ??
		(scopeOf(inputs)?.splats ?? []).find((splat) => {
			const exported = throughSplat(splat, root);
			return (
				exported !== undefined &&
				inputs.moduleScopes.get(splat.id)?.exports.has(exported) &&
				ownerOf(splat.id) !== undefined
			);
		})?.id;
	if (owner !== undefined) addDictKeys(out, inputs, owner, segments);
	if (out.size === 0) {
		// Nothing structural (a dict that came from an expression, say -
		// `V = F(1)`): fall back to the value's keys.
		addValueKeys(out, valueOf(inputs, segments.join("::")));
	}
	return [...out.values()];
}

// Segment-name spots: the statement forms (`.segment "`, `.define_segment "`,
// `.emit "`, `.emplace "`, `.discard "`) and the expression form
// (`.segment("`) - inside the string, or right before it (then the names
// come quoted).
const SEGMENT_NAME_QUOTED =
	/\.(segment|define_segment|emit|emplace|discard)[ \t]*\(?[ \t]*"[^"]*$/i;
const SEGMENT_NAME_BARE =
	/\.(segment|define_segment|emit|emplace|discard)[ \t]*\(?[ \t]*$/i;

/** Segment names, where a segment name goes. */
function segmentNameCompletions(
	inputs: CompletionInputs,
): CompletionCandidate[] | undefined {
	const names = inputs.segments;
	if (!names || names.size === 0) return undefined;
	const { linePrefix } = inputs;
	const quoted = SEGMENT_NAME_QUOTED.test(linePrefix);
	const bare = !quoted && SEGMENT_NAME_BARE.test(linePrefix);
	if (!quoted && !bare) return undefined;
	return [...names.keys()].map((name) => ({
		label: quoted ? name : `"${name}"`,
		kind: KIND.module,
		detail: "segment",
	}));
}

/**
 * `::` after a non-path expression: extract the operand text before the
 * `::`, parse it, evaluate it against the analysis (symbol values, segment
 * placement), and offer the resulting dictionary's keys.
 */
function valueKeyCompletions(
	inputs: CompletionInputs,
): CompletionCandidate[] | undefined {
	const match = /::@?\w*$/.exec(inputs.linePrefix);
	if (!match) return undefined;
	const before = inputs.linePrefix.slice(0, match.index);
	const operand = trailingOperand(before);
	if (!operand) return undefined;
	const out = new Map<string, CompletionCandidate>();
	addValueKeys(out, valueOf(inputs, operand));
	return out.size ? [...out.values()] : undefined;
}

/** The maximal operand expression ending at the end of `text`: balanced
 * brackets, names, dotted builtins, `::` paths, literals - stopping at an
 * operator or whitespace at depth 0. */
function trailingOperand(text: string): string {
	let i = text.length;
	let depth = 0;
	while (i > 0) {
		const c = text[i - 1]!;
		if (c === ")" || c === "]" || c === "}") depth++;
		else if (c === "(" || c === "[" || c === "{") {
			if (depth === 0) break;
			depth--;
		} else if (depth === 0 && !/[\w@$%.:"']/.test(c)) break;
		i--;
	}
	return text.slice(i).trim();
}

/** Evaluate an expression's text against the analysis; undefined if it
 * doesn't parse or resolve. */
function valueOf(inputs: CompletionInputs, source: string): Value | undefined {
	const { module, errors } = parse(
		new SourceFile("completion", `_ = ${source}`),
	);
	if (errors.length) return undefined;
	const content = module.statements[0]?.content;
	if (content?.type !== "assignment") return undefined;
	const env: EvalEnv = {
		resolve: (name, origin) => lookupValue(inputs, origin ?? inputs.path, name),
		locationCounter: undefined,
		report: () => {},
		segmentInfo: (name) => inputs.segments?.get(name),
	};
	try {
		return evaluate(content.expression, env);
	} catch {
		return undefined;
	}
}

/** Resolve a (possibly `SEP`-joined) name the way the assembler's scopes
 * do: own module, splat exports, then namespace bindings. */
function lookupValue(
	inputs: CompletionInputs,
	moduleId: string,
	name: string,
): Value | undefined {
	const own = inputs.definitions.get(moduleId + SEP + name);
	if (own) return own.value;
	const scope = inputs.moduleScopes.get(moduleId);
	if (!scope) return undefined;
	const sep = name.indexOf(SEP);
	const root = sep === -1 ? name : name.slice(0, sep);
	for (const splat of scope.splats) {
		const exported = throughSplat(splat, root);
		if (
			exported !== undefined &&
			inputs.moduleScopes.get(splat.id)?.exports.has(exported)
		) {
			const rest = sep === -1 ? "" : name.slice(sep);
			return inputs.definitions.get(splat.id + SEP + exported + rest)?.value;
		}
	}
	const bound = scope.bindings.get(root);
	if (bound !== undefined && sep !== -1) {
		return lookupValue(inputs, bound, name.slice(sep + 1));
	}
	return undefined;
}

/** A dictionary value's keys as completions, with formatted values. */
function addValueKeys(
	out: Map<string, CompletionCandidate>,
	value: Value | undefined,
): void {
	if (typeof value !== "object" || value === null || value.type !== "dict") {
		return;
	}
	for (const [key, entry] of value.entries) {
		out.set(key, {
			label: key,
			kind:
				typeof entry === "object" && entry !== null && entry.type === "dict"
					? KIND.module
					: KIND.enumMember,
			detail: formatValue(entry),
		});
	}
}

function scopeOf(inputs: CompletionInputs): ModuleScope | undefined {
	return inputs.moduleScopes.get(inputs.path);
}

function addBindings(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): void {
	for (const [name] of scopeOf(inputs)?.bindings ?? []) {
		out.set(name, { label: name, kind: KIND.module });
	}
}

function addMacros(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
	moduleId: string,
	exportedOnly: boolean,
	/** A destructuring import's filter: local name -> the export it names. */
	only?: ReadonlyMap<string, string>,
): void {
	const prefix = moduleId + SEP + SEP;
	const exported = inputs.moduleScopes.get(moduleId)?.macroExports;
	for (const [key, definition] of inputs.definitions) {
		if (definition.kind !== "macro" || !key.startsWith(prefix)) continue;
		const name = key.slice(prefix.length);
		if (name.includes(SEP)) continue;
		if (exportedOnly && !exported?.has(name)) continue;
		// A filtered splat offers its names under their local spellings only.
		if (only) {
			for (const [local, target] of only) {
				if (target === name)
					out.set(local, { label: local, kind: KIND.method });
			}
			continue;
		}
		out.set(name, { label: name, kind: KIND.method });
	}
}

/** The module's own single-segment symbols (hygiene machinery excluded). */
function addOwnSymbols(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): void {
	const prefix = inputs.path + SEP;
	for (const [key, definition] of inputs.definitions) {
		if (!key.startsWith(prefix) || key.startsWith(prefix + SEP)) continue;
		const name = key.slice(prefix.length);
		if (name.includes(SEP) || name.includes("@") || name.startsWith(":")) {
			continue;
		}
		out.set(name, candidateFor(name, definition));
	}
}

function addModuleExports(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
	moduleId: string,
	only?: ReadonlyMap<string, string>,
): void {
	for (const name of inputs.moduleScopes.get(moduleId)?.exports ?? []) {
		const definition = exportDefinition(inputs, moduleId, name);
		if (!definition) continue;
		if (only) {
			for (const [local, target] of only) {
				if (target === name) out.set(local, candidateFor(local, definition));
			}
			continue;
		}
		out.set(name, candidateFor(name, definition));
	}
}

/**
 * The definition a module's export denotes: its own, or - a re-export - the
 * origin's, found through the module's splat imports, transitively.
 */
function exportDefinition(
	inputs: CompletionInputs,
	moduleId: string,
	name: string,
	seen = new Set<string>(),
): Definition | undefined {
	if (seen.has(moduleId)) return undefined;
	seen.add(moduleId);
	const own = inputs.definitions.get(moduleId + SEP + name);
	if (own) return own;
	const scope = inputs.moduleScopes.get(moduleId);
	for (const splat of scope?.splats ?? []) {
		const exported = throughSplat(splat, name);
		if (
			exported !== undefined &&
			inputs.moduleScopes.get(splat.id)?.exports.has(exported)
		) {
			return exportDefinition(inputs, splat.id, exported, seen);
		}
	}
	return undefined;
}

/** `@` locals of the enclosing label (the nearest preceding one). */
function addLocals(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
): void {
	const prefix = inputs.path + SEP;
	let owner: string | undefined;
	let ownerStart = -1;
	for (const [key, definition] of inputs.definitions) {
		if (!key.startsWith(prefix) || definition.kind !== "label") continue;
		const name = key.slice(prefix.length);
		if (name.includes(SEP) || name.includes("@")) continue;
		if (definition.start < inputs.offset && definition.start > ownerStart) {
			owner = name;
			ownerStart = definition.start;
		}
	}
	if (owner === undefined) return;

	const localPrefix = prefix + owner + "@";
	for (const [key, definition] of inputs.definitions) {
		if (!key.startsWith(localPrefix)) continue;
		const local = key.slice(localPrefix.length);
		if (/^(?:if)?\d+$/.test(local) || local.includes(SEP)) continue;
		out.set("@" + local, {
			label: "@" + local,
			kind: KIND.field,
			detail: detailFor(definition),
		});
	}
}

/** Entries of the dictionary at `moduleId` :: segments, one level deep. */
function addDictKeys(
	out: Map<string, CompletionCandidate>,
	inputs: CompletionInputs,
	moduleId: string,
	segments: string[],
): void {
	const prefix = moduleId + SEP + segments.join(SEP) + SEP;
	for (const [key, definition] of inputs.definitions) {
		if (!key.startsWith(prefix)) continue;
		const name = key.slice(prefix.length);
		if (name.includes(SEP)) continue;
		out.set(name, {
			label: name,
			kind: definition.kind === "namespace" ? KIND.module : KIND.enumMember,
			detail: detailFor(definition),
		});
	}
}

function candidateFor(
	name: string,
	definition: Definition,
): CompletionCandidate {
	const kind =
		definition.kind === "label"
			? KIND.function
			: definition.kind === "namespace"
				? KIND.module
				: definition.kind === "function"
					? KIND.function
					: definition.kind === "variable"
						? KIND.variable
						: KIND.constant;
	return { label: name, kind, detail: detailFor(definition) };
}

function detailFor(definition: Definition): string | undefined {
	const formatted = formatValue(definition.value);
	if (formatted === undefined) return undefined;
	// A settable symbol's table value is the last one set; a read sees
	// whatever was set before it.
	return definition.kind === "variable"
		? `.var, last ${formatted}`
		: `= ${formatted}`;
}
