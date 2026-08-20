// Documentation extraction: `;;` doc comments and the signatures of user
// macros and functions, as one structured record for hover, signature help,
// completion detail, and (in time) a generated reference page.
//
// Doc comments are `;;`. A block doc is the run of whole-line `;;` comments
// directly above a statement (one blank line may separate them); the module
// doc is the run at the top of the file. Plain `;` comments are never
// documentation - a `;` line inside a run ends it. Inside a parameter list,
// though, every comment is a parameter's doc without the marker: trailing
// (`a = 1, ; doc`) or on the line(s) above the parameter.
//
// The extractor reads token trivia, not text: whole-line comments above a
// statement sit on the comment-only empty statements before it, and
// parameter comments sit in the trivia between parameter tokens (inside the
// parens newlines are trivia too, so the comments before the first newline
// trail the previous parameter and the ones after lead the next).
import {
	getExpressionLocation,
	getOperandLocation,
	type Assignment,
	type FunctionParam,
	type Macro,
	type MacroParam,
	type Statement,
	type StatementContent,
} from "./parser.ts";
import type { SkippedToken, Token } from "./lexer.ts";
import type { ParamSpec, SignatureSpec } from "./signatures.ts";

/** A `@key:` section of a doc block: its lines, markers stripped. */
export interface DocSection {
	key: string;
	lines: string[];
}

/** A parsed doc block. */
export interface DocBlock {
	/** The first paragraph that isn't a section, joined into one line. */
	summary: string;
	/** The remaining non-section paragraphs, as markdown lines (blank lines
	 * separate paragraphs). */
	body: string[];
	/** `@key:` sections, in order. */
	sections: DocSection[];
}

/** A statement's documentation, by the name token it documents. */
export interface StatementDocs {
	block?: DocBlock;
	/** For a macro or function definition: the node, for its signature. */
	macro?: Macro;
	func?: Assignment;
}

const SECTION = /^@([a-z][a-z0-9_-]*):[ \t]?(.*)$/;

/**
 * Parse a doc block's lines (markers already stripped). A line starting
 * `@key:` opens a section that runs to the next `@key:` or the end; the
 * rest is paragraphs split on blank lines.
 */
export function parseDocLines(lines: readonly string[]): DocBlock {
	const sections: DocSection[] = [];
	const prose: string[] = [];
	let section: DocSection | undefined;
	for (const raw of lines) {
		const line = raw.trimEnd();
		const match = SECTION.exec(line);
		if (match) {
			section = { key: match[1]!, lines: [] };
			sections.push(section);
			if (match[2]!.trim() !== "") section.lines.push(match[2]!.trim());
			continue;
		}
		if (section) section.lines.push(line);
		else prose.push(line);
	}
	for (const s of sections) {
		while (s.lines.length && s.lines[s.lines.length - 1] === "") {
			s.lines.pop();
		}
	}
	while (prose.length && prose[0] === "") prose.shift();
	while (prose.length && prose[prose.length - 1] === "") prose.pop();
	let split = prose.indexOf("");
	if (split === -1) split = prose.length;
	const summary = prose
		.slice(0, split)
		.map((line) => line.trim())
		.join(" ");
	const body = prose.slice(split + 1);
	while (body.length && body[0] === "") body.shift();
	return { summary, body, sections };
}

/** The doc lines of a comment-only statement: `;;` comments with the marker
 * stripped; undefined when the line holds no doc comment. */
function docCommentOf(statement: Statement): string | undefined {
	if (statement.content || statement.labels.length || !statement.newline) {
		return undefined;
	}
	for (const trivia of statement.newline.before ?? []) {
		if (trivia.type === "comment") {
			return trivia.text.startsWith(";;")
				? trivia.text.replace(/^;; ?/, "")
				: undefined;
		}
	}
	return undefined;
}

/** Whether a statement is an empty line (no content, labels, or comment). */
function isBlank(statement: Statement): boolean {
	return (
		!statement.content &&
		!statement.labels.length &&
		!(statement.newline?.before ?? []).some((t) => t.type === "comment")
	);
}

/**
 * The doc block directly above `statements[index]`: the run of `;;` lines
 * ending there, with at most one blank line between the run and the
 * statement.
 */
function blockAbove(
	statements: readonly Statement[],
	index: number,
): DocBlock | undefined {
	let at = index - 1;
	if (at >= 0 && isBlank(statements[at]!)) at--;
	const lines: string[] = [];
	for (; at >= 0; at--) {
		const line = docCommentOf(statements[at]!);
		if (line === undefined) break;
		lines.unshift(line);
	}
	return lines.length ? parseDocLines(lines) : undefined;
}

/** The module doc: the `;;` run at the top of the file. */
export function moduleDoc(
	statements: readonly Statement[],
): DocBlock | undefined {
	let at = 0;
	while (at < statements.length && isBlank(statements[at]!)) at++;
	const lines: string[] = [];
	for (; at < statements.length; at++) {
		const line = docCommentOf(statements[at]!);
		if (line === undefined) break;
		lines.push(line);
	}
	return lines.length ? parseDocLines(lines) : undefined;
}

/** The comments in a trivia run, split at its first newline: the ones
 * before trail the previous parameter, the ones after lead the next. */
function splitComments(trivia: readonly SkippedToken[] | undefined): {
	trailing: string[];
	leading: string[];
} {
	const trailing: string[] = [];
	const leading: string[] = [];
	let sawNewline = false;
	for (const t of trivia ?? []) {
		if (t.type === "newline") sawNewline = true;
		else if (t.type === "comment") {
			(sawNewline ? leading : trailing).push(t.text.replace(/^;+ ?/, ""));
		}
	}
	return { trailing, leading };
}

/**
 * Per-parameter doc lines: each parameter's leading comments (above it,
 * inside the list) and trailing comment (after it on its line). `terminator`
 * is the token that ends the list - the closing paren, or the statement's
 * newline for a bare macro list.
 */
function paramDocs(
	params: readonly (MacroParam | FunctionParam)[],
	terminator: Token | null | undefined,
): Map<string, string[]> {
	const docs = new Map<string, string[]>();
	params.forEach((param, index) => {
		const { trailing, leading } = splitComments(param.leadingToken.before);
		if (index > 0 && trailing.length) {
			docs.get(params[index - 1]!.nameToken.text)!.push(...trailing);
		}
		docs.set(param.nameToken.text, leading);
	});
	const last = params[params.length - 1];
	if (last && terminator) {
		const { trailing } = splitComments(terminator.before);
		docs.get(last.nameToken.text)!.push(...trailing);
	}
	for (const [name, lines] of docs) if (!lines.length) docs.delete(name);
	return docs;
}

/** The definition a statement content documents, unwrapping `.export`. */
function definitionOf(content: StatementContent | null): {
	nameToken: Token<"identifier">;
	macro?: Macro;
	func?: Assignment;
} | null {
	if (!content) return null;
	if (content.type === "export") {
		if (content.nameToken && content.definesLabel) {
			return { nameToken: content.nameToken };
		}
		return definitionOf(content.content);
	}
	if (content.type === "macro") {
		return { nameToken: content.nameToken, macro: content };
	}
	if (content.type === "assignment") {
		return {
			nameToken: content.identifier,
			...(content.params && { func: content }),
		};
	}
	if (content.type === "scope-block" && content.nameToken) {
		return { nameToken: content.nameToken };
	}
	return null;
}

/**
 * Every documented name in a module, keyed by the name token's start offset
 * (how a `Definition` is matched to it): the block above each defining
 * statement (labels, assignments, macros, functions, named scopes - through
 * `.export`), and each macro/function parameter's own doc. Macro and
 * function definitions are listed even without a doc, for their signature.
 * Walks into `.scope` bodies and `.if` arms; not into macro or loop bodies
 * (their definitions are per-expansion).
 */
export function extractDocs(
	statements: readonly Statement[],
): Map<number, StatementDocs> {
	const out = new Map<number, StatementDocs>();
	const walk = (list: readonly Statement[]): void => {
		list.forEach((statement, index) => {
			const block = blockAbove(list, index);
			const definition = definitionOf(statement.content);
			if (block) {
				for (const label of statement.labels) {
					out.set(label.identifier.start, { block });
				}
			}
			if (definition) {
				const entry: StatementDocs = {
					...(block && { block }),
					...(definition.macro && { macro: definition.macro }),
					...(definition.func && { func: definition.func }),
				};
				if (block || definition.macro || definition.func) {
					out.set(definition.nameToken.start, entry);
				}
				const params = definition.macro
					? paramDocs(
							definition.macro.params,
							definition.macro.parens?.[1] ?? definition.macro.headerNewline,
						)
					: definition.func
						? paramDocs(definition.func.params!, definition.func.parens?.[1])
						: undefined;
				if (params) {
					const list = definition.macro?.params ?? definition.func!.params!;
					for (const param of list) {
						const lines = params.get(param.nameToken.text);
						if (lines) {
							out.set(param.nameToken.start, { block: parseDocLines(lines) });
						}
					}
				}
			}
			const content = statement.content;
			if (content?.type === "scope-block") walk(content.body);
			if (content?.type === "if-block") {
				for (const arm of content.arms) walk(arm.body);
			}
			if (
				content?.type === "export" &&
				content.content?.type === "scope-block"
			) {
				walk(content.content.body);
			}
		});
	};
	walk(statements);
	return out;
}

/** A parameter's doc as the signature carries it: lines joined. */
function paramDoc(
	docs: Map<number, StatementDocs>,
	param: MacroParam | FunctionParam,
): string | undefined {
	const block = docs.get(param.nameToken.start)?.block;
	if (!block) return undefined;
	return [block.summary, ...block.body].filter((l) => l !== "").join("\n");
}

/** A statement macro's signature: parameters with contract and default
 * source text, and the docs. */
export function macroSignature(
	macro: Macro,
	source: string,
	docs: Map<number, StatementDocs>,
): SignatureSpec {
	const params: ParamSpec[] = macro.params.map((param) => ({
		name: param.nameToken.text,
		...(param.keywordOnly && { keywordOnly: true as const }),
		...(param.spread && { spread: true as const }),
		...(param.outToken && { out: true as const }),
		...(param.contract && {
			contract: source.slice(...getExpressionLocation(param.contract)),
		}),
		...(param.defaultOperand && {
			default: source.slice(...getOperandLocation(param.defaultOperand)),
		}),
		...(paramDoc(docs, param) !== undefined && { doc: paramDoc(docs, param) }),
	}));
	return withBlock(
		{ name: macro.nameToken.text, kind: "macro", params, doc: "" },
		docs.get(macro.nameToken.start)?.block,
	);
}

/** An expression macro's (function's) signature. */
export function functionSignature(
	assignment: Assignment,
	source: string,
	docs: Map<number, StatementDocs>,
): SignatureSpec {
	const params: ParamSpec[] = (assignment.params ?? []).map((param) => ({
		name: param.nameToken.text,
		...(param.keywordOnly && { keywordOnly: true as const }),
		...(param.spread && { spread: true as const }),
		...(param.contract && {
			contract: source.slice(...getExpressionLocation(param.contract)),
		}),
		...(param.defaultExpression && {
			default: source.slice(...getExpressionLocation(param.defaultExpression)),
		}),
		...(paramDoc(docs, param) !== undefined && { doc: paramDoc(docs, param) }),
	}));
	return withBlock(
		{ name: assignment.identifier.text, kind: "function", params, doc: "" },
		docs.get(assignment.identifier.start)?.block,
	);
}

function withBlock(
	spec: SignatureSpec,
	block: DocBlock | undefined,
): SignatureSpec {
	if (!block) return spec;
	return {
		...spec,
		doc: block.summary,
		...(block.body.length && { body: block.body }),
		...(block.sections.length && { sections: block.sections }),
	};
}

/**
 * A doc block as markdown lines: summary, body, then each section as a
 * bold heading over its lines. Fenced examples pass through as written.
 */
export function docMarkdown(block: DocBlock): string[] {
	const lines: string[] = [];
	if (block.summary) lines.push(block.summary);
	if (block.body.length) lines.push("", ...block.body);
	for (const section of block.sections) {
		const title = section.key[0]!.toUpperCase() + section.key.slice(1);
		lines.push("", `**${title}**`, "", ...section.lines);
	}
	return lines;
}
