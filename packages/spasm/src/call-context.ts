// The call under the cursor, for signature help. While the user types, the
// statement is usually unparsable (`open _, #4,`), so this is a lexer-level
// scan over the statement's tokens up to the cursor, not a parse: it finds
// the statement start (the parser's logical line breaks, so a call continued
// across lines is one statement), then walks forward tracking the open
// calls - a statement-head name (or `ns::name` path) is a macro call,
// `name(` a function call, `.name(` a builtin call - and reports the
// innermost one still open at the cursor: what is being called, how many
// positional arguments are complete, and whether the cursor's argument is
// named.
import { DOT_KEYWORDS, Lexer, type Token } from "./lexer.ts";
import { SIGNATURES } from "./signatures.ts";
import { parse } from "./parser.ts";
import { SourceFile } from "./source-file.ts";

export interface CallContext {
	/** `directive`: a statement-level directive with keyword parameters
	 * (`.test "x", static: 1`), its registry spec under `callee`. */
	kind: "macro" | "function" | "builtin" | "directive";
	/** The callee as written: `open`, `cio::open`, `sum`, `.str`. */
	callee: string;
	/** The callee's last name token, for resolving it through the analysis. */
	calleeSpan: readonly [number, number];
	/** Positional arguments completed before the cursor's argument (a blank
	 * `_` counts). */
	positionals: number;
	/** The keyword naming the cursor's argument, when it has one. */
	keyword?: string;
	/** Whether a keyword argument precedes the cursor's argument (a further
	 * positional would be an error). */
	afterKeyword: boolean;
	/** The keywords given so far in this call (the cursor's included). */
	given: readonly string[];
	/** Tokens of the cursor's argument written so far (0 = at its start). */
	argumentTokens: number;
}

interface Frame {
	kind: CallContext["kind"];
	callee: string;
	calleeSpan: readonly [number, number];
	positionals: number;
	keyword?: string;
	afterKeyword: boolean;
	given: string[];
	/** Tokens seen in the cursor's argument so far. */
	argTokens: number;
	/** Brackets opened inside the current argument, not yet closed. */
	depth: number;
	/** Open `?` of ternaries in the current argument (their `:` is not a
	 * keyword's). */
	ternary: number;
}

const KEYWORDS: ReadonlySet<string> = new Set(DOT_KEYWORDS);

export function callContextAt(
	text: string,
	offset: number,
	id = "call",
): CallContext | undefined {
	// The statement start: just past the last logical line break before the
	// cursor. (Error recovery resynchronizes the breaks at physical lines, so
	// an unfinished statement above doesn't swallow this one.)
	const { lineBreaks } = parse(new SourceFile(id, text));
	let low = 0;
	let high = lineBreaks.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (lineBreaks[mid]! < offset) low = mid + 1;
		else high = mid;
	}
	const start = low > 0 ? lineBreaks[low - 1]! + 1 : 0;

	const lexer = new Lexer(text.slice(start, offset));
	const tokens: Token[] = [];
	let inComment = false;
	for (;;) {
		const token = lexer.next();
		if (token.type === "eof") break;
		inComment = token.type === "comment";
		if (
			token.type === "whitespace" ||
			token.type === "comment" ||
			token.type === "newline"
		) {
			continue;
		}
		tokens.push({
			...token,
			start: token.start + start,
			end: token.end + start,
		});
	}
	if (inComment) return undefined;

	// Skip labels (`name:` and anonymous `:`).
	let i = 0;
	for (;;) {
		if (tokens[i]?.type === ":") i++;
		else if (tokens[i]?.type === "identifier" && tokens[i + 1]?.type === ":") {
			i += 2;
		} else break;
	}
	const head = tokens[i];
	if (!head) return undefined;

	const frames: Frame[] = [];
	/** Index of the statement head's last name token (a `(` right after it
	 * is a grouped operand, not a call). */
	let headEnd = -1;
	if (head.type === "identifier") {
		let callee = head.text;
		let calleeSpan: readonly [number, number] = [head.start, head.end];
		let j = i + 1;
		while (tokens[j]?.type === "::" && tokens[j + 1]?.type === "identifier") {
			callee += "::" + tokens[j + 1]!.text;
			calleeSpan = [tokens[j + 1]!.start, tokens[j + 1]!.end];
			j += 2;
		}
		const next = tokens[j]?.type;
		// A definition, not a call.
		if (next === "=" || next === ":=" || next === "==") return undefined;
		frames.push(frame("macro", callee, calleeSpan));
		headEnd = j - 1;
		i = j;
	} else {
		// A directive: a statement-level frame when its registry signature
		// has keyword parameters (`.test "x", static: 1`), so those get
		// completion and signature help like a call's. Other directives
		// (and instructions): only nested calls count.
		i++;
		if (KEYWORDS.has(head.type)) {
			const spec = SIGNATURES.get(head.type);
			if (
				spec &&
				(spec.kind === "directive" || spec.kind === "block") &&
				spec.params.some((p) => p.keywordOnly)
			) {
				frames.push(
					frame("directive", "." + head.type, [head.start, head.end]),
				);
				headEnd = i - 1;
			}
		}
	}

	let outerDepth = 0;
	for (; i < tokens.length; i++) {
		const token = tokens[i]!;
		const top = frames[frames.length - 1];

		if (token.type === "(") {
			const prev = tokens[i - 1];
			const prevIndex = i - 1;
			if (prev && prevIndex !== headEnd) {
				if (
					prev.type === "identifier" &&
					tokens[prevIndex - 1]?.type === "::" &&
					tokens[prevIndex - 2]?.type === "rt"
				) {
					// `.rt::byte(` - a run-time function, registered under its
					// internal name (`rt_byte`).
					frames.push(
						frame("builtin", `.rt_${prev.text}`, [prev.start, prev.end]),
					);
					continue;
				}
				if (prev.type === "identifier") {
					// `ns::F(` - the callee path.
					let callee = prev.text;
					let k = prevIndex;
					while (
						tokens[k - 1]?.type === "::" &&
						tokens[k - 2]?.type === "identifier"
					) {
						callee = tokens[k - 2]!.text + "::" + callee;
						k -= 2;
					}
					frames.push(frame("function", callee, [prev.start, prev.end]));
					continue;
				}
				if (KEYWORDS.has(prev.type)) {
					frames.push(
						frame("builtin", `.${prev.type}`, [prev.start, prev.end]),
					);
					continue;
				}
			}
			if (top) {
				top.depth++;
				top.argTokens++;
			} else outerDepth++;
			continue;
		}
		if (token.type === "[" || token.type === "{") {
			if (top) {
				top.depth++;
				top.argTokens++;
			} else outerDepth++;
			continue;
		}
		if (token.type === ")") {
			if (top && top.depth === 0) frames.pop();
			else if (top) top.depth--;
			else if (outerDepth > 0) outerDepth--;
			continue;
		}
		if (token.type === "]" || token.type === "}") {
			if (top && top.depth > 0) top.depth--;
			else if (!top && outerDepth > 0) outerDepth--;
			continue;
		}
		if (!top || top.depth > 0) {
			if (top) top.argTokens++;
			continue;
		}

		if (token.type === ",") {
			// In a macro call a comma before a register is an operand's index
			// suffix (`foo, x`), not an argument separator.
			const next = tokens[i + 1]?.type;
			if (
				top.kind === "macro" &&
				(next === "a" || next === "x" || next === "y")
			) {
				top.argTokens++;
				continue;
			}
			if (top.keyword !== undefined) top.afterKeyword = true;
			else top.positionals++;
			top.keyword = undefined;
			top.argTokens = 0;
			top.ternary = 0;
			continue;
		}
		if (token.type === "?") top.ternary++;
		if (token.type === ":" && top.ternary > 0) top.ternary--;
		if (
			token.type === "identifier" &&
			top.argTokens === 0 &&
			tokens[i + 1]?.type === ":" &&
			!hugsSign(tokens[i + 1]!, tokens[i + 2])
		) {
			top.keyword = token.text;
			top.given.push(token.text);
			top.argTokens = 1;
			i++; // the colon
			continue;
		}
		top.argTokens++;
	}

	const top = frames[frames.length - 1];
	if (!top) return undefined;
	return {
		kind: top.kind,
		callee: top.callee,
		calleeSpan: top.calleeSpan,
		positionals: top.positionals,
		...(top.keyword !== undefined && { keyword: top.keyword }),
		afterKeyword: top.afterKeyword,
		given: top.given,
		argumentTokens: top.argTokens,
	};
}

function frame(
	kind: CallContext["kind"],
	callee: string,
	calleeSpan: readonly [number, number],
): Frame {
	return {
		kind,
		callee,
		calleeSpan,
		positionals: 0,
		afterKeyword: false,
		given: [],
		argTokens: 0,
		depth: 0,
		ternary: 0,
	};
}

/** `:+` / `:-` hugging the colon: an anonymous-label reference. */
function hugsSign(colon: Token, next: Token | undefined): boolean {
	return (
		next !== undefined &&
		(next.type === "+" || next.type === "-") &&
		next.start === colon.end
	);
}
