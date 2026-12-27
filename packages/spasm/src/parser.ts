import { Codes } from "./codes.ts";
import {
	DOT_KEYWORDS,
	Lexer,
	type SkippedToken,
	type Token,
	type TokenType,
} from "./lexer.ts";
import { SourceFile } from "./source-file.ts";
import { impossible } from "./utils.ts";

export function parse(sourceFile: SourceFile): ParsedModule {
	return new Parser(sourceFile).parse();
}

class Parser {
	constructor(sourceFile: SourceFile) {
		this.#sourceFile = sourceFile;
		this.#lexer = new Lexer(sourceFile.source);

		this.#lookahead = this.#screen();
		this.#consume();

		this.#errors = [];
	}

	parse(): ParsedModule {
		const module = this.#module();
		return {
			sourceFile: this.#sourceFile,
			module,
			errors: this.#errors,
			lineBreaks: this.#lineBreaks,
		};
	}

	#module(): Module {
		const statements: Statement[] = [];

		while (this.#token.type !== "eof") {
			try {
				statements.push(this.#statement());
			} catch (error) {
				if (!(error instanceof ParseError)) {
					throw error;
				}

				this.#errors.push(error);
				this.#resetContinuation();

				// Try to recover by ignoring everything until newline or EOF.
				// The cast defeats TS narrowing `#token.type` to exclude "eof" (from
				// the outer `while (... !== "eof")`); recovery can reach eof at a final
				// statement with no trailing newline.
				while (
					this.#token.type !== "newline" &&
					(this.#token.type as TokenType) !== "eof"
				) {
					this.#consume();
				}

				if (this.#token.type === "newline") {
					this.#consume();
				}
			}
		}

		return {
			type: "module",
			statements,
			eof: this.#token,
		};
	}

	// A statement inside a block body (`.if` arm, `.macro`/`.for`/`.repeat`/
	// `.scope` body): a parse error in it is recorded and the rest of its
	// line skipped, and the *block keeps parsing* - so one bad line doesn't
	// unbalance the enclosing `.endif`/`.endmacro` and cascade into a wall
	// of structural errors. Returns null when the line was skipped.
	#bodyStatement(): Statement | null {
		try {
			return this.#statement();
		} catch (error) {
			if (!(error instanceof ParseError)) throw error;
			this.#errors.push(error);
			this.#resetContinuation();
			while (
				this.#token.type !== "newline" &&
				(this.#token.type as TokenType) !== "eof"
			) {
				this.#consume();
			}
			if (this.#token.type === "newline") this.#consume();
			return null;
		}
	}

	#statement(): Statement {
		const labels: Label[] = [];

		for (;;) {
			const token = this.#token;
			// A lone `:` is an anonymous label, referred to by `:+` / `:-`. It
			// carries the placeholder name `ANONYMOUS_LABEL` until the resolver
			// numbers it, so it needs no separate AST shape.
			if (token.type === ":") {
				labels.push({
					type: "label",
					identifier: { ...token, type: "identifier", text: ANONYMOUS_LABEL },
					colonToken: token,
				});
				this.#consume();
				continue;
			}

			const colonToken = this.#lookahead;
			if (token.type !== "identifier" || colonToken.type !== ":") break;

			// `bne :+` is an instruction with an anonymous-label operand, not a
			// label named `bne`. A sign hugging the colon binds rightwards, and
			// nothing else can follow a label's colon that way - no statement
			// starts with `+` or `-`.
			const saved = this.#save();
			this.#consume();
			this.#consume();
			const sign = this.#token;
			if (
				(sign.type === "+" || sign.type === "-") &&
				sign.start === colonToken.end
			) {
				this.#restore(saved);
				break;
			}

			labels.push({ type: "label", identifier: token, colonToken });
		}

		// `x = 1`, `a := $80`, `y:`, `x(v) = ...`: a register where a symbol
		// is being defined - say so, not "newline expected".
		if (this.#isRegisterToken(this.#token)) {
			const next = this.#lookahead.type;
			if (
				next === "=" ||
				next === ":=" ||
				next === "==" ||
				next === ":" ||
				next === "("
			) {
				this.#registerAsName(this.#token);
			}
		}

		const content = this.#statementContent();

		// A statement that ends without its own newline (`.export name:` with
		// content following on the line): what follows is the next statement.
		if (this.#noNewline) {
			this.#noNewline = false;
			return { type: "statement", labels, content, newline: null };
		}

		// Newline after any other statement is mandatory
		const possibleNewline = this.#expect("newline", "eof");
		const newline = possibleNewline.type === "newline" ? possibleNewline : null;

		// TODO: Report labels on unlabelable statements
		return {
			type: "statement",
			labels,
			content,
			newline,
		};
	}

	#statementContent(): StatementContent | null {
		const token = this.#token;

		switch (token.type) {
			case "identifier": {
				const identifier = token;
				this.#operandFollows();
				this.#consume();

				// `NAME(params) = expr` - an expression macro (a function-valued
				// symbol). Speculative: `(` after an identifier in statement
				// position is usually a macro-call operand (`mva (src),y`), so on
				// any shape mismatch we back up and reparse as an instruction.
				if (this.#token.type === "(") {
					const saved = this.#save();
					const fn = this.#tryFunctionParams();
					if (fn) {
						return this.#finishAssignment(
							identifier,
							fn.operatorToken,
							fn.params,
							fn.parens,
						);
					}
					this.#restore(saved);
				}

				// `=` defines a constant, `:=` defines a label (an address).
				const operator = this.#token;
				if (operator.type === "==") {
					throw new ParseError(operator, [
						"`=` (an assignment; `==` only compares)",
					]);
				}
				if (operator.type === "=" || operator.type === ":=") {
					this.#consume();
					return this.#finishAssignment(identifier, operator, null);
				}

				// `ns::name args` - a namespaced macro call (no opcode has a path).
				if (operator.type === "::") {
					const memberTokens: Token<"identifier">[] = [];
					while (this.#token.type === "::") {
						this.#consume();
						this.#operandFollows();
						memberTokens.push(this.#expect("identifier"));
					}
					return { ...this.#instruction(identifier), memberTokens };
				}

				return this.#instruction(identifier);
			}

			case "org": {
				const org = token;
				this.#consume();
				const expression = this.#expression(1);
				return {
					type: "org",
					org,
					expression,
				};
			}

			case "byte": {
				this.#consume();

				return {
					type: "byte",
					byteToken: token,
					list: this.#expressionList(),
				};
			}

			case "word": {
				this.#consume();

				return {
					type: "word",
					wordToken: token,
					list: this.#expressionList(),
				};
			}

			// The address emitters: `.addr` (2 bytes), `.zpaddr` (1 byte,
			// asserts zeropage), `.rtsaddr` (2 bytes of address minus one, for
			// RTS-dispatch tables). `.byte`/`.word` are integers-only; these
			// take addresses (and untyped all-literal expressions).
			case "addr":
			case "zpaddr":
			case "rtsaddr": {
				this.#consume();
				return {
					type: "addr-data",
					keywordToken: token,
					list: this.#expressionList(),
				};
			}

			// `{ a, b: c } = expr` - destructuring assignment. `{` starts no
			// other statement (imports name their target after the module),
			// so this is unambiguous.
			case "{": {
				const openingBraceToken = token;
				this.#consume();
				const names = this.#destructureNames();
				const closingBraceToken = this.#expect("}");
				const operatorToken = this.#expect("=");
				return {
					type: "destructure",
					openingBraceToken,
					names,
					closingBraceToken,
					operatorToken,
					expression: this.#expression(1),
				};
			}

			// Segment-naming statements take any string-valued expression (a
			// literal in the common case; `prefix + "CODE"` in a format macro
			// parameterized over a segment set).
			case "define_segment": {
				this.#consume();
				const name = this.#expression(1);
				return {
					type: "define-segment",
					defineSegmentToken: token,
					name,
					attributes: this.#attributeTail(),
				};
			}

			case "segment": {
				this.#consume();
				return {
					type: "segment",
					segmentToken: token,
					expression: this.#expression(1),
				};
			}

			case "push": {
				this.#consume();
				return {
					type: "push",
					pushToken: token,
					expression: this.#expression(1),
				};
			}

			// `.emit "X"` places X's bytes here (load = run); `.emit_load "X"`
			// places its bytes here as the *load* address only - the labels bind
			// where `.emplace_run "X"` reserves the run address.
			case "emit":
			case "emit_load": {
				this.#consume();
				return {
					type: "emit",
					emitToken: token,
					name: this.#expression(1),
					...(token.type === "emit_load" && { loadOnly: true }),
				};
			}

			case "emplace":
			case "emplace_run": {
				this.#consume();
				return {
					type: "emplace",
					emplaceToken: token,
					name: this.#expression(1),
					...(token.type === "emplace_run" && { runOnly: true }),
				};
			}

			case "discard": {
				this.#consume();
				return {
					type: "discard",
					discardToken: token,
					name: this.#expression(1),
				};
			}

			case "import": {
				this.#consume();
				const specToken = this.#expect("string");
				// `.import "m" [target] [, attributes]` - the module comes
				// first (so every import statement starts with `.import`, and
				// the names complete once the module is known), the optional
				// target says what it binds, and the attribute tail follows
				// the first top-level comma like a `:=` definition's.
				let binding: Token<"identifier"> | null = null;
				let names: DestructureName[] | undefined;
				let patternBraces: readonly [Token<"{">, Token<"}">] | undefined;
				if ((this.#token.type as TokenType) === "identifier") {
					binding = this.#expect("identifier");
				} else if ((this.#token.type as TokenType) === "{") {
					const openingBraceToken = this.#token as Token as Token<"{">;
					this.#consume();
					names = this.#destructureNames();
					const closingBraceToken = this.#expect("}");
					patternBraces = [openingBraceToken, closingBraceToken];
					for (const name of names) {
						if (!name.defaultExpression) continue;
						const error = new ParseError(name.nameToken, ["an import name"]);
						error.code = Codes.ImportDefault;
						error.message = `"${name.nameToken.text}" cannot have a default - a module's exports are known, so a missing name is a mistake, not a fallback`;
						throw error;
					}
				}
				return {
					type: "import",
					importToken: token,
					specToken,
					binding,
					...(names && { names, patternBraces }),
					attributes: this.#attributeTail(),
				};
			}

			case "export": {
				this.#consume();
				if (this.#token.type === "identifier") {
					// `.export name:` defines a label here AND exports it;
					// `.export name` exports a definition made elsewhere (a name
					// may be exported only once - checked at assemble). `.export
					// name = ...` / `name := ...` / `name(...) = ...` still parse
					// as exported definitions below.
					if (this.#lookahead.type === ":") {
						const nameToken = this.#token;
						this.#consume();
						this.#consume();
						// `.export name: .res 1` - content on the same line is the
						// next statement (the label form needs no newline of its
						// own): `.export name:` then `.res 1`, as if on two lines.
						if (
							(this.#token.type as TokenType) !== "newline" &&
							(this.#token.type as TokenType) !== "eof"
						) {
							this.#noNewline = true;
						}
						return {
							type: "export",
							exportToken: token,
							content: null,
							nameToken,
							definesLabel: true,
						};
					}
					if (
						this.#lookahead.type !== "=" &&
						this.#lookahead.type !== ":=" &&
						this.#lookahead.type !== "("
					) {
						const nameToken = this.#token;
						this.#consume();
						return {
							type: "export",
							exportToken: token,
							content: null,
							nameToken,
						};
					}
				}
				const content = this.#statementContent();
				if (!content) {
					throw new ParseError(this.#token, ["a definition to export"]);
				}
				return { type: "export", exportToken: token, content };
			}

			case "res": {
				this.#consume();
				return { type: "res", resToken: token, count: this.#expression(1) };
			}

			// `.fill count, value` - `.res` with a byte value instead of zeros.
			case "fill": {
				this.#consume();
				const count = this.#expression(1);
				this.#expect(",");
				const fill = this.#expression(1);
				return { type: "res", resToken: token, count, fill };
			}

			case "code":
			case "rodata":
			case "data":
			case "bss":
			case "zeropage": {
				this.#consume();
				return { type: "segment-shorthand", keyword: token };
			}

			case "if":
				return this.#ifBlock(token);

			case "error":
			case "warning": {
				this.#consume();
				const message = this.#expression(1);
				let anchor: Expression | null = null;
				if ((this.#token.type as TokenType) === ",") {
					this.#consume();
					anchor = this.#expression(1);
				}
				return {
					type: "error-directive",
					errorToken: token,
					message,
					anchor,
				};
			}

			// `.var name = expr` - a settable symbol's definition: an assignment
			// with the mark. `.set name = expr` - the update; the name is a
			// reference, not a definition.
			case "var": {
				this.#consume();
				const identifier = this.#expect("identifier");
				const operatorToken = this.#expect("=");
				return {
					type: "assignment",
					identifier,
					operatorToken,
					expression: this.#expression(1),
					attributes: [],
					params: null,
					varToken: token,
				};
			}
			case "set": {
				this.#consume();
				const identifier = this.#expect("identifier");
				const operatorToken = this.#expect("=");
				return {
					type: "set",
					setToken: token,
					identifier,
					operatorToken,
					expression: this.#expression(1),
				};
			}

			// `.group` / `.endgroup` - a reference-driven layout unit inside the
			// module: its content is laid out only if something refers to it.
			// Flat markers (like segment switches), nested by a stack at
			// collect; a group is not a scope.
			case "group": {
				this.#consume();
				return { type: "group", groupToken: token };
			}

			// `.test "name"[, static: 1][, cycles: N]` ... `.endtest` (see
			// TestBlock). After the name, keywords only, any order, once each.
			case "test": {
				this.#consume();
				const nameToken = this.#expect("string");
				let staticExpression: Expression | undefined;
				let cyclesToken: Token<"decimal"> | undefined;
				while ((this.#token.type as TokenType) === ",") {
					this.#consume();
					const key = this.#token;
					if (key.type !== "identifier" || this.#lookahead.type !== ":") {
						const error = new ParseError(key, ["static:", "cycles:"]);
						error.message =
							"`.test` takes keyword arguments after the name: `static: 1`, `cycles: N`";
						throw error;
					}
					this.#consume();
					this.#consume();
					const again = (what: string): never => {
						const error = new ParseError(key, []);
						error.message = `\`${what}:\` is given twice`;
						throw error;
					};
					if (key.text === "static") {
						if (staticExpression) again("static");
						staticExpression = this.#expression(1);
					} else if (key.text === "cycles") {
						if (cyclesToken) again("cycles");
						if ((this.#token.type as TokenType) !== "decimal") {
							const error = new ParseError(this.#token, ["a decimal number"]);
							error.message =
								"`cycles:` takes a decimal number - the test's cycle budget is decided before anything is assembled";
							throw error;
						}
						cyclesToken = this.#consume() as Token<"decimal">;
					} else {
						const error = new ParseError(key, ['"static"', '"cycles"']);
						error.message = `\`.test\` takes \`static:\` and \`cycles:\`, not "${key.text}"`;
						throw error;
					}
				}
				this.#expect("newline");
				const body: Statement[] = [];
				while (
					(this.#token.type as TokenType) !== "endtest" &&
					(this.#token.type as TokenType) !== "eof"
				) {
					const parsed = this.#bodyStatement();
					if (parsed) body.push(parsed);
				}
				const endtestToken = this.#expect("endtest");
				return {
					type: "test-block",
					testToken: token,
					nameToken,
					...(staticExpression && { staticExpression }),
					...(cyclesToken && { cyclesToken }),
					body,
					endtestToken,
				};
			}

			// The other test-only root containers (see testing.ts):
			// `.fixture` ... `.endfixture` - shared test content, a group in
			// test builds; `.setup`/`.teardown` ... `.endsetup`/`.endteardown`
			// - spliced around every test body in the file.
			case "fixture": {
				this.#consume();
				this.#expect("newline");
				const { body, endToken } = this.#testContainerBody("endfixture");
				return { type: "fixture-block", fixtureToken: token, body, endToken };
			}
			case "setup":
			case "teardown": {
				this.#consume();
				this.#expect("newline");
				const { body, endToken } = this.#testContainerBody(
					token.type === "setup" ? "endsetup" : "endteardown",
				);
				return { type: "hook-block", keywordToken: token, body, endToken };
			}
			// `.mock "spec", "replacement"` - a module mock by file; `.mock
			// "spec"` ... `.endmock` - an inline mock module (its body is a
			// module of its own, served by the test host).
			case "mock": {
				this.#consume();
				const specToken = this.#expect("string");
				if ((this.#token.type as TokenType) === ",") {
					this.#consume();
					const replacementToken = this.#expect("string");
					return {
						type: "mock-directive",
						mockToken: token,
						specToken,
						replacementToken,
					};
				}
				const headerNewline = this.#expect("newline");
				const { body, endToken } = this.#testContainerBody("endmock");
				return {
					type: "mock-block",
					mockToken: token,
					specToken,
					body,
					endToken,
					bodyStart: headerNewline.end,
					bodyEnd: endToken.start,
				};
			}

			// `.expect "text"` - see ExpectDirective.
			case "expect": {
				this.#consume();
				return {
					type: "expect-directive",
					keywordToken: token,
					message: this.#expression(1),
				};
			}
			case "endgroup": {
				this.#consume();
				return { type: "endgroup", endgroupToken: token };
			}
			// `.library` - the module lays out nothing at its root (everything
			// laid out is in a `.group`) and imports no module that does:
			// importing it has no layout effect. Root content is an error.
			case "library": {
				this.#consume();
				const nameToken =
					(this.#token.type as TokenType) === "identifier"
						? this.#expect("identifier")
						: undefined;
				return { type: "library", libraryToken: token, nameToken };
			}

			// `.reference sym, ...` - a reference from here (reference-driven
			// layout: pulls the symbols' modules in), emitting nothing.
			// `.ignore sym, ...` - silence the unused-symbol warning for these.
			case "reference":
			case "ignore": {
				this.#consume();
				return {
					type: token.type === "reference" ? "reference" : "ignore",
					keywordToken: token,
					list: this.#expressionList(),
				};
			}

			case "assert": {
				this.#consume();
				const condition = this.#expression(1);
				let message: Expression | null = null;
				let anchor: Expression | null = null;
				if ((this.#token.type as TokenType) === ",") {
					this.#consume();
					message = this.#expression(1);
					if ((this.#token.type as TokenType) === ",") {
						this.#consume();
						anchor = this.#expression(1);
					}
				}
				return {
					type: "assert-directive",
					assertToken: token,
					condition,
					message,
					anchor,
				};
			}

			// `.rttrace item, ...` / `.rtassert cond, item...` - runtime debug
			// directives. Zero bytes; the emulator evaluates them (see the
			// debug-info module). Same list shape as `.byte`; for `.rtassert`
			// the first element is the condition, the rest are message items.
			// Their lists run long (a message in pieces), so these two continue
			// across lines after the keyword and after every comma.
			case "rttrace": {
				this.#consume();
				this.#skipNewlines();
				return {
					type: "rttrace",
					keywordToken: token,
					list: this.#expressionList(true),
				};
			}

			case "rtassert": {
				this.#consume();
				this.#skipNewlines();
				return {
					type: "rtassert",
					keywordToken: token,
					list: this.#expressionList(true),
				};
			}

			// `.rtmark name [= expr]` - a run-time capture: when execution
			// passes here the host stores `expr` (default `.rt::cycles`)
			// under the mark, and `name` is a run-time value reading it.
			// Parsed as an assignment so hygiene, scoping, and definitions
			// treat `name` like any symbol; the assembler sees `markToken`.
			case "rtmark": {
				this.#consume();
				const identifier = this.#expect("identifier");
				let operatorToken: Token<"=">;
				let expression: Expression;
				if ((this.#token.type as TokenType) === "=") {
					operatorToken = this.#consume() as Token<"=">;
					expression = this.#expression(1);
				} else {
					// Synthesized `.rt::cycles`, carrying the keyword's position.
					operatorToken = { ...token, type: "=", text: "=" };
					expression = {
						type: "rt-expression",
						rtToken: { ...token, type: "rt", text: ".rt" },
						colonColonToken: { ...token, type: "::", text: "::" },
						member: { ...token, type: "identifier", text: "cycles" },
					};
				}
				return {
					type: "assignment",
					identifier,
					operatorToken,
					expression,
					attributes: [],
					params: null,
					markToken: token,
				};
			}

			// `.rtchannel expr` - set the ambient debug channel (a string; ""
			// returns to the unnamed channel). Mirrors `.segment`'s statement/
			// expression split: the parenless statement sets, `.rtchannel()`
			// in expression position reads.
			case "rtchannel": {
				this.#consume();
				return {
					type: "rtchannel",
					keywordToken: token,
					expression: this.#expression(1),
				};
			}

			// `.segment_map { CODE: "PROBE_CODE", ... }` - the lexical segment
			// map: from here on, every segment name in this module's text
			// (shorthands included) is looked up in it - and must be in it.
			// `.segment_map .null` clears.
			case "segment_map": {
				this.#consume();
				return {
					type: "segment-map",
					keywordToken: token,
					expression: this.#expression(1),
				};
			}

			// `.for element : list ... .endfor` (C++ range-for style) -
			// iterate a list value, the
			// loop variable bound per iteration. Body definitions are local
			// per iteration (collect-time hygiene, like `.if` arm scoping).
			case "for": {
				this.#consume();
				const nameToken = this.#expect("identifier");
				const colonToken = this.#expect(":");
				const iterable = this.#expression(1);
				this.#expect("newline");
				const body: Statement[] = [];
				while (
					this.#token.type !== "endfor" &&
					(this.#token.type as TokenType) !== "eof"
				) {
					{
						const parsed = this.#bodyStatement();
						if (parsed) body.push(parsed);
					}
				}
				const endforToken = this.#expect("endfor");
				return {
					type: "for-block",
					forToken: token,
					nameToken,
					colonToken,
					iterable,
					body,
					endforToken,
				};
			}

			// `.repeat n ... .endrepeat` - emit the body n times. Same
			// per-iteration hygiene as `.for`; deliberately no iteration
			// variable (use `.for i : .range(...)` when the index matters).
			case "repeat": {
				this.#consume();
				const count = this.#expression(1);
				this.#expect("newline");
				const body: Statement[] = [];
				while (
					this.#token.type !== "endrepeat" &&
					(this.#token.type as TokenType) !== "eof"
				) {
					{
						const parsed = this.#bodyStatement();
						if (parsed) body.push(parsed);
					}
				}
				const endrepeatToken = this.#expect("endrepeat");
				return {
					type: "repeat-block",
					repeatToken: token,
					count,
					body,
					endrepeatToken,
				};
			}

			// `.scope [name] ... .endscope` - a namespace for the body's
			// non-local definitions: named, they become entries of a dict
			// bound to the name (`Command::OPEN`, labels included); unnamed,
			// the body is a pure hygiene wall - nothing inside is reachable.
			case "scope": {
				this.#consume();
				let nameToken: Token<"identifier"> | undefined;
				if (this.#token.type === "identifier") {
					nameToken = this.#token;
					this.#consume();
				}
				this.#expect("newline");
				const body: Statement[] = [];
				while (
					this.#token.type !== "endscope" &&
					(this.#token.type as TokenType) !== "eof"
				) {
					{
						const parsed = this.#bodyStatement();
						if (parsed) body.push(parsed);
					}
				}
				const endscopeToken = this.#expect("endscope");
				return {
					type: "scope-block",
					scopeToken: token,
					nameToken,
					body,
					endscopeToken,
				};
			}

			// An arm/end keyword only appears inside `#ifBlock`'s body loop; in
			// statement position it's stray (or carries a label, which arms and
			// `.endif` can't).
			case "elseif":
			case "else":
			case "endif":
			case "endfor":
			case "endrepeat":
			case "endtest":
			case "endfixture":
			case "endsetup":
			case "endteardown":
			case "endmock":
			case "endscope": {
				const error = new ParseError(token, ["a statement"]);
				error.code = Codes.StrayConditionalKeyword;
				error.message = `\`.${token.type}\` without a matching \`.${
					token.type === "endfor"
						? "for"
						: token.type === "endrepeat"
							? "repeat"
							: token.type.startsWith("end")
								? token.type.slice(3)
								: "if"
				}\``;
				throw error;
			}

			case "macro": {
				this.#consume();
				const nameToken = this.#expect("identifier");
				const params: MacroParam[] = [];
				// `.macro name (a, b)` - the optional parenthesized form. After
				// `.macro NAME` a `(` can only open a parameter list, so the
				// definition side is unambiguous (a call site's `open (foo)` is
				// not: there parens group or mean indirect addressing, so the
				// paren form is definitions-only). Inside the parens newlines
				// continue the statement, so a long signature can span lines.
				let parens: readonly [Token<"(">, Token<")">] | undefined;
				let headerNewline: Token<"newline">;
				try {
					const openingToken =
						(this.#token.type as TokenType) === "("
							? (this.#consume() as Token<"(">)
							: undefined;
					this.#macroParams(params);
					// A register where the next parameter would go (`, x`) ends
					// the list early: name the real problem.
					const t = this.#token.type as TokenType;
					if (t === "a" || t === "x" || t === "y") this.#expect("identifier");
					if (openingToken) {
						parens = [openingToken, this.#expect(")")];
					}
					headerNewline = this.#expect("newline");
				} catch (error) {
					// A broken header: skip the body too, so it isn't parsed as
					// module-level text (a wall of unrelated errors) - the caller's
					// recovery then lands on the line after `.endmacro`.
					if (!(error instanceof ParseError)) throw error;
					this.#resetContinuation();
					while (
						(this.#token.type as TokenType) !== "endmacro" &&
						(this.#token.type as TokenType) !== "eof"
					) {
						this.#consume();
					}
					if ((this.#token.type as TokenType) === "endmacro") this.#consume();
					throw error;
				}
				const body: Statement[] = [];
				while (
					this.#token.type !== "endmacro" &&
					(this.#token.type as TokenType) !== "eof"
				) {
					{
						const parsed = this.#bodyStatement();
						if (parsed) body.push(parsed);
					}
				}
				this.#expect("endmacro");
				return {
					type: "macro",
					macroToken: token,
					nameToken,
					params,
					...(parens && { parens }),
					headerNewline,
					body,
				};
			}
		}

		return null;
	}

	// `.if cond ... [.elseif cond ...]* [.else ...] .endif` - a conditional
	// block. Arms hold ordinary statements; nested `.if`s consume their own
	// `.endif` recursively via `#statement`.
	#ifBlock(ifToken: Token<"if">): IfBlock {
		this.#consume();
		const arms: IfArm[] = [];
		let arm: IfArm = {
			keyword: ifToken,
			condition: this.#expression(1),
			body: [],
		};
		this.#expect("newline");

		for (;;) {
			const token = this.#token;
			switch (token.type) {
				case "elseif": {
					if (arm.condition === null) {
						throw new ParseError(token, ['".endif" (".else" is final)']);
					}
					arms.push(arm);
					this.#consume();
					arm = { keyword: token, condition: this.#expression(1), body: [] };
					this.#expect("newline");
					break;
				}
				case "else": {
					if (arm.condition === null) {
						throw new ParseError(token, ['".endif" (".else" is final)']);
					}
					arms.push(arm);
					this.#consume();
					arm = { keyword: token, condition: null, body: [] };
					this.#expect("newline");
					break;
				}
				case "endif": {
					arms.push(arm);
					this.#consume();
					return { type: "if-block", arms, endifToken: token };
				}
				case "eof":
					throw new ParseError(token, ['".endif"']);
				default: {
					const parsed = this.#bodyStatement();
					if (parsed) arm.body.push(parsed);
				}
			}
		}
	}

	// Operands are comma-separated. A comma followed by a register name binds
	// to the preceding operand as its indexed suffix (registers are reserved
	// words, so this is unambiguous - `#operand` consumes those commas itself);
	// any other comma separates operands. Real mnemonics take at most one
	// operand (the encoder enforces arity); macro calls take any number.
	#instruction(identifier: Token<"identifier">): Instruction {
		const mnemonic = identifier;
		const operands: Operand[] = [];
		const argNames: (Token<"identifier"> | undefined)[] = [];
		let sawName = false;

		// `name: operand` - a keyword argument (macro calls only; a keyword
		// arg list is a braceless dict literal, sharing the `:` association
		// mark). The colon must not start `::`, `:=`, or a hugging `:+`/`:-`.
		const argName = (): Token<"identifier"> | undefined => {
			if (this.#isRegisterToken(this.#token) && this.#lookahead.type === ":") {
				this.#registerAsName(this.#token);
			}
			if (this.#token.type !== "identifier") return undefined;
			const colon = this.#lookahead;
			if (colon.type !== ":") return undefined;
			const name = this.#token;
			const saved = this.#save();
			this.#consume();
			this.#consume();
			const next = this.#token as Token;
			if (
				(next.type === "+" || next.type === "-") &&
				next.start === colon.end
			) {
				this.#restore(saved); // `name :+` - an anonymous-label operand
				return undefined;
			}
			return name;
		};

		const one = (): boolean => {
			const name = argName();
			const operand = this.#operand();
			if (!operand) {
				if (name) throw new ParseError(this.#token, ["an operand"]);
				return false;
			}
			operands.push(operand);
			argNames.push(name);
			if (name) sawName = true;
			return true;
		};

		if (one()) {
			while (this.#token.type === ",") {
				this.#consume();
				if (!one()) {
					throw new ParseError(this.#token, ["an operand"]);
				}
			}
		}

		return {
			type: "instruction",
			mnemonic,
			operands,
			argNames: sawName ? argNames : undefined,
		};
	}

	#operand(): Operand | null {
		const token = this.#token;
		switch (token.type) {
			case "newline":
			case "eof":
				return null;

			case "#": {
				const hashToken = token;
				this.#consume();
				const expression = this.#expression(1);
				return {
					type: "immediate-operand",
					hashToken,
					expression,
				};
			}

			// `...expr` - a spread argument (a macro call's): a simple operand
			// carrying the spread; the macro binder expands it.
			case "...": {
				const spreadToken = token;
				this.#consume();
				return {
					type: "simple-operand",
					expression: {
						type: "spread-expression",
						spreadToken,
						expression: this.#expression(1),
					},
				};
			}

			case "a": {
				const accumulatorToken = token;
				this.#consume();
				return {
					type: "accumulator-operand",
					accumulatorToken,
				};
			}

			// A bare `x`/`y` is not an operand: the registers index (`addr,x`),
			// and their run-time values are `.x`/`.y`.
			case "x":
			case "y": {
				const error = new ParseError(token, ["an operand"]);
				error.code = Codes.RegisterAsName;
				error.message = `\`${token.type}\` is a register, not an operand - it indexes as \`addr,${token.type}\`; \`.${token.type}\` is its run-time value in a debug expression`;
				throw error;
			}

			case "(":
				{
					const openingBracketToken = token;
					this.#consume();
					const expression = this.#expression(1);

					const possibleInsideComma = this.#token;
					if (possibleInsideComma.type === ",") {
						// Indexed-indirect operand "(expr, X)"
						const commaToken = possibleInsideComma;
						this.#consume();
						const register = this.#expect("x");
						const closingBracketToken = this.#expect(")");

						return {
							type: "indexed-indirect-operand",
							openingBracketToken,
							expression,
							commaToken,
							register,
							closingBracketToken,
						};
					}

					const closingBracketToken = this.#expect(")");

					// "(expr), Y" - indirect-indexed
					if (this.#token.type === "," && this.#lookahead.type === "y") {
						const commaToken = this.#token;
						this.#consume();
						const register = this.#expect("y");

						return {
							type: "indirect-indexed-operand",
							openingBracketToken,
							expression,
							closingBracketToken,
							commaToken,
							register,
						};
					}

					// Otherwise "(expr)" is a grouped expression. Extend it with any
					// infix tail; if nothing follows, the whole operand was "(expr)" and
					// it's indirect addressing. A tail (or a trailing ",X") makes it a
					// computed value instead - "(sym + 2) * 2" is absolute, not indirect.
					const grouped: GroupedExpression = {
						type: "grouped-expression",
						openingBracketToken,
						expression,
						closingBracketToken,
					};

					let head: Expression = grouped;
					for (;;) {
						const next = this.#expressionTail(1, head);
						if (!next) break;
						head = next;
					}

					// A conditional continues the operand like any tail:
					// `lda (flag) ? 1 : 2` is a computed value, not indirect
					// (this branch hand-rolls its tail loop, so the ternary
					// needs wiring here too).
					const conditional = this.#maybeConditional(head);
					if (conditional) head = conditional;

					if (
						this.#token.type === "," &&
						(this.#lookahead.type === "x" || this.#lookahead.type === "y")
					) {
						// "(expr), X" / "(expr) * 2, Y" - grouped value, indexed
						const commaToken = this.#token;
						this.#consume();
						const register = this.#expect("x", "y");

						return {
							type: "indexed-operand",
							expression: head,
							commaToken,
							register,
						};
					}

					if (head === grouped) {
						// Nothing followed "(expr)" - indirect addressing.
						return {
							type: "indirect-operand",
							openingBracketToken,
							expression,
							closingBracketToken,
						};
					}

					// Grouped expression with a tail - a computed value operand.
					return {
						type: "simple-operand",
						expression: head,
					};
				}
				break;

			default: {
				const expression = this.#expression(1);
				const possibleComma = this.#token;

				if (possibleComma.type === ",") {
					const commaToken = possibleComma;
					const possibleRegister = this.#lookahead;
					if (possibleRegister.type === "x" || possibleRegister.type === "y") {
						this.#consume();
						this.#consume();
						const register = possibleRegister;
						return {
							type: "indexed-operand",
							expression,
							commaToken,
							register,
						};
					}
				}

				return {
					type: "simple-operand",
					expression,
				};
			}
		}

		return null;
	}

	// Comma-separated expressions. Separators are required between items -
	// juxtaposition (`.byte 1 2`) is an error; a trailing comma is accepted,
	// matching dict literals. `continued`: a comma absorbs the newlines after
	// it (the debug directives' lists).
	#expressionList(continued = false): [Expression, Token<",">?][] {
		const result: [Expression, Token<",">?][] = [];
		let expression: Expression | null = this.#expression(1);

		for (;;) {
			if (this.#token.type !== ",") {
				result.push([expression]);
				return result;
			}
			const comma = this.#token;
			this.#consume();
			if (continued) this.#skipNewlines();
			result.push([expression, comma]);
			expression = this.#maybeExpression(1);
			if (!expression) return result; // trailing comma
		}
	}

	#expression(precedence: number): Expression {
		const expression = this.#maybeExpression(precedence);
		if (!expression) {
			throw new ParseError(this.#token, ["expression"]);
		}

		return expression;
	}

	#maybeExpression(precedence: number): Expression | null {
		let head = this.#expressionHead();
		if (!head) return null;

		for (;;) {
			const tail = this.#expressionTail(precedence, head);

			if (!tail) {
				break;
			}

			head = tail;
		}

		// The conditional engages only at the lowest precedence - the new
		// bottom tier, below `||`.
		if (precedence === 1) {
			const conditional = this.#maybeConditional(head);
			if (conditional) return conditional;
		}

		return head;
	}

	// The body of a test-only container: statements up to its end keyword.
	#testContainerBody<T extends TokenType>(
		end: T,
	): { body: Statement[]; endToken: Token<T> } {
		const body: Statement[] = [];
		while (
			(this.#token.type as TokenType) !== end &&
			(this.#token.type as TokenType) !== "eof"
		) {
			const parsed = this.#bodyStatement();
			if (parsed) body.push(parsed);
		}
		return { body, endToken: this.#expect(end) };
	}

	// A builtin call's argument list, the name token already consumed:
	// `.name(args)` at top level, or `.rt::name(args)` for the run-time
	// terms. A bare value-builtin name (no `(`) is the builtin as a value.
	#builtinCall(token: Token<BuiltinName>): Expression {
		// A bare builtin name is the builtin as a *value* - a function
		// to store, pass to `.map`, apply later. The special forms
		// (`.error`, `.final`, the run-time terms, ...) stay calls.
		if (
			(this.#token.type as TokenType) !== "(" &&
			VALUE_BUILTINS.has(token.type)
		) {
			return this.#postfixTails(
				{ type: "builtin-reference", nameToken: token },
				false,
			);
		}
		const openingBracketToken = this.#expect("(");
		const args: Expression[] = [];
		const argNames: (Token<"identifier"> | undefined)[] = [];
		if ((this.#token.type as TokenType) !== ")") {
			for (;;) {
				// `name: value` - a keyword argument, split from a
				// positional by the dict-entry rule (identifier with a
				// `:` lookahead; a ternary's `?` breaks the pattern).
				if (
					this.#isRegisterToken(this.#token) &&
					this.#lookahead.type === ":"
				) {
					this.#registerAsName(this.#token);
				}
				if (this.#token.type === "identifier" && this.#lookahead.type === ":") {
					argNames.push(this.#token);
					this.#consume();
					this.#consume(); // the ":"
				} else {
					argNames.push(undefined);
				}
				args.push(this.#argument());
				if ((this.#token.type as TokenType) === ",") {
					this.#consume();
					continue;
				}
				break;
			}
		}
		const closingBracketToken = this.#expect(")");
		// A builtin's result takes postfix tails too - `.attributes(x)::size`,
		// `.entries(d)[0]`.
		return this.#postfixTails(
			{
				type: "builtin-call",
				nameToken: token,
				openingBracketToken,
				args,
				argNames,
				closingBracketToken,
			},
			false,
		);
	}

	// `cond ? then : else`, right-associative. The `:` is unambiguous: every
	// other colon is either a distinct token (`::`, `:=`), consumed by its
	// owning structure before the value expression parses (dict keys, keyword
	// args, attributes, labels), or adjacency-gated (`:+`/`:-` - which is why
	// an anonymous-label ref as the else branch needs the space: `c ? a : :+`).
	#maybeConditional(condition: Expression): Expression | null {
		if (this.#token.type !== "?") return null;
		const questionToken = this.#token;
		this.#consume();
		const thenExpression = this.#expression(1);
		const colonToken = this.#expect(":");
		// The ternary `:` is infix, so a line ending with it continues. The
		// token screen can't tell it from a label's colon; here the parser can.
		this.#skipNewlines();
		const elseExpression = this.#expression(1);
		return {
			type: "conditional-expression",
			condition,
			questionToken,
			thenExpression,
			colonToken,
			elseExpression,
		};
	}

	#expressionHead(): Expression | null {
		const token = this.#token;
		switch (token.type) {
			// Primary expressions. An identifier's postfix tails - `::` paths,
			// call application, `[index]` - chain freely.
			case "identifier": {
				this.#consume();
				return this.#postfixTails(token, true);
			}
			// `:+` / `:++` / `:-` ... - the next or previous anonymous label.
			// Adjacency is required, and that is what keeps `key: +1` in a
			// dictionary or an attribute tail a keyed entry with a signed value:
			// there the `:` is consumed by the entry rule, never reaching here.
			case ":": {
				this.#consume();
				const sign = this.#token.type;
				if ((sign !== "+" && sign !== "-") || this.#token.start !== token.end) {
					throw new ParseError(this.#token, ['"+"', '"-"']);
				}
				let text: string = ":";
				let end = token.end;
				while (this.#token.type === sign && this.#token.start === end) {
					text += sign;
					end = this.#token.end;
					this.#consume();
				}
				return { ...token, type: "identifier", text, end };
			}
			case "decimal":
			case "hexadecimal":
			case "binary":
			case "string":
			case "character":
			case "*": {
				this.#consume();
				return this.#postfixTails(token, false);
			}

			// `.weak sym` - a weak reference (unary tier): the symbol's value if
			// its group is live by other references, else `.null`; never
			// pulls. The operand is a symbol path.
			// `.operand(<operand>)` - an operand in expression position, parsed
			// by the operand parser: `.operand(#1)` is `.immediate_operand(1)`,
			// `.operand(($80))` the indirect shape, `.operand(foo,x)` indexed -
			// a value to store, compare, or hand to a macro. Function-like, so
			// it composes without precedence surprises.
			case "operand": {
				this.#consume();
				this.#expect("(");
				const operand =
					(this.#token.type as TokenType) === ")" ? null : this.#operand();
				if (!operand) {
					throw new ParseError(this.#token, ["an operand in `.operand(...)`"]);
				}
				this.#expect(")");
				return this.#postfixTails(
					{ type: "operand-literal", operand, operandToken: token },
					false,
				);
			}

			case "weak": {
				const weakToken = token;
				this.#consume();
				const expression = this.#expression(100);
				let inner = expression;
				while (inner.type === "grouped-expression") inner = inner.expression;
				if (inner.type !== "identifier" && inner.type !== "member-expression") {
					throw new ParseError(this.#token, ["a symbol name after `.weak`"]);
				}
				return { type: "weak-expression", weakToken, expression };
			}

			// Unary prefixes
			case "+":
			case "-":
			case "<":
			case ">":
			case "!":
			case "~": {
				const operator = token;
				this.#consume();
				const expression = this.#expression(100);

				return {
					type: "prefix-expression",
					operator,
					expression,
				};
			}

			// Aggregate literal. `{` opens a context where newlines separate
			// entries like commas do (each nesting level handles its own).
			// Keyed entries (`key: value` - the call-site association mark, so
			// a keyword-arg list is a braceless dict literal) make a
			// dictionary; positional entries make a list; mixing is an error.
			// The empty `{}` is the transparent empty, canonically a dict.
			case "{": {
				const openingBraceToken = token;
				this.#consume();
				const entries: DictEntry[] = [];
				const items: [Expression, Token<",">?][] = [];
				while (this.#token.type !== "}") {
					// Two-token lookahead splits the shapes: an identifier
					// followed by `:` is a key (a positional ternary's `?`
					// intervenes: `{ flag ? a : b }` is one list item).
					const keyed =
						(this.#token.type === "identifier" ||
							this.#isRegisterToken(this.#token)) &&
						this.#lookahead.type === ":";
					if (keyed ? items.length > 0 : entries.length > 0) {
						const error = new ParseError(this.#token, [
							keyed ? "a positional entry" : "a keyed entry",
						]);
						error.code = Codes.MixedAggregateEntries;
						error.message =
							"Keyed and positional entries cannot mix - a dictionary has keys, a list has positions";
						throw error;
					}
					let key: Token<"identifier"> | undefined;
					let colonToken: Token<":"> | undefined;
					if (keyed) {
						key = this.#expect("identifier");
						colonToken = this.#expect(":");
					}
					const value = this.#expression(1);
					let commaToken: Token<","> | undefined;
					if (this.#token.type === ",") {
						commaToken = this.#token;
						this.#consume();
					}
					if (key && colonToken) {
						entries.push({ key, colonToken, value, commaToken });
					} else {
						items.push([value, commaToken]);
					}
					if (!commaToken && (this.#token.type as TokenType) !== "}") {
						throw new ParseError(this.#token, ['","', '"}"']);
					}
				}
				const closingBraceToken = this.#expect("}");
				if (items.length > 0) {
					return {
						type: "list-literal",
						openingBraceToken,
						items,
						closingBraceToken,
					};
				}
				return {
					type: "dict-literal",
					openingBraceToken,
					entries,
					closingBraceToken,
				};
			}

			// Grouping parentheses
			case "(": {
				const openingBracketToken = token;
				this.#consume();
				const expression = this.#expression(1);
				const closingBracketToken = this.#expect(")");

				// A group's postfix tails chain like an identifier's (`(d)::k`,
				// `(l)[0]`) - minus application, which needs a name to apply.
				return this.#postfixTails(
					{
						type: "grouped-expression",
						openingBracketToken,
						expression,
						closingBracketToken,
					},
					false,
				);
			}

			// `.segment()` - the current segment's name; `.segment(name)` - a
			// segment's attributes as a dictionary. The parens keep the
			// statement and expression forms apart. The result takes postfix
			// tails (`.segment("X")::load`).
			case "segment": {
				this.#consume();
				const openingBracketToken = this.#expect("(");
				const argument =
					(this.#token.type as TokenType) === ")"
						? undefined
						: this.#expression(1);
				const closingBracketToken = this.#expect(")");
				return this.#postfixTails(
					{
						type: "segment-expression",
						segmentToken: token,
						openingBracketToken,
						argument,
						closingBracketToken,
					},
					false,
				);
			}

			// `.rtchannel()` - the current ambient debug channel (so macros
			// can save/restore it through `.push`/`.pop`, like the segment).
			case "rtchannel": {
				this.#consume();
				const openingBracketToken = this.#expect("(");
				const closingBracketToken = this.#expect(")");
				return {
					type: "rtchannel-expression",
					keywordToken: token,
					openingBracketToken,
					closingBracketToken,
				};
			}

			case "a_operand":
			case "immediate_operand":
			case "x_indexed_operand":
			case "y_indexed_operand":
			case "indirect_operand":
			case "x_indexed_indirect_operand":
			case "indirect_y_indexed_operand":
			case "is_a_operand":
			case "is_immediate_operand":
			case "is_x_indexed_operand":
			case "is_y_indexed_operand":
			case "is_indirect_operand":
			case "is_x_indexed_indirect_operand":
			case "is_indirect_y_indexed_operand":
			case "is_simple_operand":
			case "is_int":
			case "is_string":
			case "is_addr":
			case "is_zeropage":
			case "is_absolute":
			case "addr":
			case "zeropage":
			case "absolute":
			case "int":
			case "sizeof":
			case "attributes":
			case "error": // the expression form of the directive
			case "warning":
			case "is_dictionary":
			case "is_function":
			case "is_operand":
			case "is_null":
			case "expect":
			case "claim":
			case "unique":
			case "is_unique":
			case "name_of":
			case "is_one_of":
			case "is_list":
			case "length":
			case "encode":
			case "has_key":
			case "contains":
			case "from_entries":
			case "sum":
			case "crc32":
			case "str":
			case "hex":
			case "has_segment":
			case "final":
			case "slice":
			case "range":
			case "entries":
			case "map":
			case "filter":
			case "reduce":
			case "every":
			case "some":
			case "addressing_mode_name":
			case "operand_value": {
				this.#consume();
				return this.#builtinCall(token as Token<BuiltinName>);
			}

			case "null": {
				this.#consume();
				return { type: "null-literal", nullToken: token };
			}

			// Run-time terms, legal only inside the `.rt*` directives (a
			// binding-time restriction the evaluator enforces, not the parser).
			// `.rt::name` - a register, flag, or counter; the member may be
			// one of the reserved register tokens (`.rt::a`), so it can't ride
			// the ordinary `::` path machinery. The name is validated at fold
			// time.
			case "rt": {
				this.#consume();
				const colonColonToken = this.#expect("::");
				const member = this.#token;
				if (
					member.type !== "identifier" &&
					member.type !== "a" &&
					member.type !== "x" &&
					member.type !== "y"
				) {
					throw new ParseError(member, ["a run-time term name"]);
				}
				this.#consume();
				// `.rt::byte(p)` and the other run-time functions: the member
				// names the builtin, parsed like `.name(` with the member as
				// its name token.
				const internal =
					member.type === "identifier" ? RT_TERMS.get(member.text) : undefined;
				if (internal) {
					return this.#builtinCall({
						...member,
						type: internal,
					} as Token<BuiltinName>);
				}
				return {
					type: "rt-expression",
					rtToken: token,
					colonColonToken,
					member,
				};
			}

			// `.outer::name` - `name` as it reads one `.scope` level out; each
			// further `.outer::` steps one more level. Lowered statically by the
			// scope-qualification passes (see macros.ts); never evaluated.
			case "outer": {
				this.#consume();
				this.#expect("::");
				let levels = 1;
				while ((this.#token.type as TokenType) === "outer") {
					this.#consume();
					this.#expect("::");
					levels++;
				}
				const name = this.#expect("identifier");
				return { type: "outer-expression", outerToken: token, levels, name };
			}

			// `.a`/`.x`/`.y` - a register's run-time value, `.rt::a` in short.
			case "dot_register": {
				this.#consume();
				return {
					type: "rt-expression",
					rtToken: token,
					member: {
						...token,
						type: "identifier",
						text: token.text.slice(1).toLowerCase(),
						start: token.start + 1,
					},
				};
			}

			// Bare `a`/`x`/`y` are operand syntax (`asl a`, the `,x` suffix),
			// not values: in expression position the word is a mistake of one
			// kind or the other.
			case "a":
			case "x":
			case "y": {
				const error = new ParseError(token, ["an expression"]);
				error.code = Codes.RegisterAsName;
				error.message = `\`${token.type}\` is a register, not a value - \`.${token.type}\` is its run-time value in a debug expression; as a name write \`${token.type}_\``;
				throw error;
			}

			// `.target::name` / `::cpu` / `::encoding` - the target bundle,
			// readable. Static, unlike `.rt::` - legal anywhere.
			case "target": {
				this.#consume();
				const colonColonToken = this.#expect("::");
				const member = this.#expect("identifier");
				return {
					type: "target-expression",
					keywordToken: token,
					colonColonToken,
					member,
				};
			}

			// `.pop()` - the value on top of the module's `.push` stack.
			// Expression builtins are calls; statements take bare arguments.
			case "pop": {
				this.#consume();
				const openingBracketToken = this.#expect("(");
				const closingBracketToken = this.#expect(")");
				return {
					type: "pop-expression",
					popToken: token,
					openingBracketToken,
					closingBracketToken,
				};
			}

			default:
				return null;
		}
	}

	// The postfix tier, tightest-binding and freely interleaved: `::member`
	// scope resolution, `callee(arg, ...)` function application (identifier
	// heads only - `call` is false after scalar literals), and `[index]` list
	// indexing. Interleaving is what lets `dict::table[i]`, `F(x)[0]`, and
	// `list[0]::key` chain.
	#postfixTails(head: Expression, call: boolean): Expression {
		for (;;) {
			if (this.#token.type === "::") {
				const colonColonToken = this.#token;
				this.#consume();
				// `Dict::(expr)` - the members as the body's names.
				if ((this.#token.type as TokenType) === "(") {
					const openingBracketToken = this.#consume() as Token<"(">;
					const body = this.#expression(1);
					const closingBracketToken = this.#expect(")");
					head = {
						type: "with-expression",
						object: head,
						colonColonToken,
						openingBracketToken,
						body,
						closingBracketToken,
					};
					continue;
				}
				head = {
					type: "member-expression",
					object: head,
					colonColonToken,
					member: this.#expect("identifier"),
				};
			} else if (call && this.#token.type === "(") {
				const openingBracketToken = this.#token;
				this.#consume();
				const args: Expression[] = [];
				const argNames: (Token<"identifier"> | undefined)[] = [];
				let sawName = false;
				if ((this.#token.type as TokenType) !== ")") {
					for (;;) {
						// `name: value` - a keyword argument.
						const first = this.#token as Token;
						if (this.#isRegisterToken(first) && this.#lookahead.type === ":") {
							this.#registerAsName(first);
						}
						if (first.type === "identifier" && this.#lookahead.type === ":") {
							argNames.push(first);
							sawName = true;
							this.#consume();
							this.#consume();
						} else {
							argNames.push(undefined);
						}
						args.push(this.#argument());
						if ((this.#token.type as TokenType) === ",") {
							this.#consume();
							continue;
						}
						break;
					}
				}
				const closingBracketToken = this.#expect(")");
				head = {
					type: "call-expression",
					callee: head,
					openingBracketToken,
					args,
					argNames: sawName ? argNames : undefined,
					closingBracketToken,
				};
			} else if (this.#token.type === "[") {
				const openingBracketToken = this.#token;
				this.#consume();
				const index = this.#expression(1);
				const closingBracketToken = this.#expect("]");
				head = {
					type: "index-expression",
					object: head,
					openingBracketToken,
					index,
					closingBracketToken,
				};
			} else {
				return head;
			}
		}
	}

	#expressionTail(precedence: number, head: Expression): Expression | null {
		switch (this.#token.type) {
			// Left-associative infix operators, lowest to highest precedence:
			// || < && < comparison/equality < additive < multiplicative.
			case "||":
				return this.#infix(this.#token, precedence, 2, head);

			case "&&":
				return this.#infix(this.#token, precedence, 3, head);

			case "=":
				// Inside a contract, `=` is reserved (it starts the default);
				// the expression ends here and `#macroParams` takes over. A
				// nested `=` errors in `#expect` with the `==` hint.
				if (this.#noPlainEquals) return null;
				return this.#infix(this.#token, precedence, 4, head);

			case "!=":
			case "<":
			case ">":
			case "<=":
			case ">=":
				return this.#infix(this.#token, precedence, 4, head);
			// Aliases: `==` is `=` (comparison only - never assignment), `<>`
			// is `!=`. Normalized here so everything downstream sees one op.
			case "==":
				return this.#infix({ ...this.#token, type: "=" }, precedence, 4, head);
			case "<>":
				return this.#infix({ ...this.#token, type: "!=" }, precedence, 4, head);

			// `|` sits with the additive operators, `& ^ << >>` with the
			// multiplicative ones - the ca65 split.
			case "+":
			case "-":
			case "+&":
			case "-&":
			case "|":
				return this.#infix(this.#token, precedence, 5, head);

			case "*":
			case "/":
			case "%":
			case "^":
			case "&":
			case "<<":
			case ">>":
				return this.#infix(this.#token, precedence, 6, head);
		}

		return null;
	}

	#infix(
		operator: InfixExpression["operator"],
		precedence: number,
		operatorPrecedence: number,
		left: Expression,
	): InfixExpression | null {
		if (operatorPrecedence <= precedence) {
			return null;
		}

		this.#consume();

		const right = this.#expression(operatorPrecedence);

		return {
			type: "infix-expression",
			left,
			operator,
			right,
		};
	}

	// The names of a destructuring pattern, between the braces: `name`,
	// `name: local`, `name = default`, `name: local = default`. Trailing
	// comma tolerated, like everywhere else.
	#destructureNames(): DestructureName[] {
		const names: DestructureName[] = [];
		while (this.#token.type === "identifier") {
			const nameToken = this.#expect("identifier");
			let localToken: Token<"identifier"> | undefined;
			if ((this.#token.type as TokenType) === ":") {
				this.#consume();
				localToken = this.#expect("identifier");
			}
			let defaultExpression: Expression | undefined;
			if ((this.#token.type as TokenType) === "=") {
				this.#consume();
				defaultExpression = this.#expression(1);
			}
			const entry: DestructureName = {
				nameToken,
				localToken,
				defaultExpression,
			};
			if ((this.#token.type as TokenType) === ",") {
				entry.commaToken = this.#token as Token as Token<",">;
				names.push(entry);
				this.#consume();
				continue;
			}
			names.push(entry);
			break;
		}
		return names;
	}

	// The parameter list of a `.macro` header, up to (not including) the
	// newline.
	#macroParams(params: MacroParam[]): void {
		let keywordOnly = false;
		while (
			this.#token.type === "identifier" ||
			this.#token.type === "out" ||
			this.#token.type === "kwonly" ||
			this.#token.type === "operand" ||
			this.#token.type === "var" ||
			this.#token.type === "..."
		) {
			const leadingToken = this.#token;
			// Modifiers, in any order, each at most once: `.kwonly` (this
			// parameter and everything after it are keyword-only), `.out`
			// (the argument is a name the body defines), `.operand` (an
			// operand position). `.out` and `.operand` exclude each other -
			// a name is not a value.
			const modifiers = this.#paramModifiers();
			if (modifiers.kwonly) keywordOnly = true;
			const outToken = modifiers.out ?? null;
			const operandToken = modifiers.operand;
			const varToken = modifiers.var;
			// `...name` - the spread parameter, collecting the positional
			// overflow as a list; everything after it is keyword-only.
			if ((this.#token.type as TokenType) === "...") {
				if (keywordOnly && !modifiers.kwonly) {
					throw new ParseError(this.#token, [
						"a parameter (the spread parameter comes before the keyword-only ones)",
					]);
				}
				if (outToken ?? varToken) {
					const error = new ParseError(this.#token, ["a parameter name"]);
					error.code = Codes.OutArgumentShape;
					error.message = `\`.${outToken ? "out" : "var"}\` cannot mark the spread parameter`;
					throw error;
				}
				keywordOnly = true;
				this.#consume();
				const spreadName = this.#expect("identifier");
				// The spread takes a contract like any parameter (it binds to
				// the overflow list); it has no default (implicitly empty).
				let spreadContract: Expression | undefined;
				if ((this.#token.type as TokenType) === ":") {
					this.#consume();
					this.#noPlainEquals = true;
					try {
						spreadContract = this.#expression(1);
					} finally {
						this.#noPlainEquals = false;
					}
				}
				params.push({
					leadingToken,
					outToken: null,
					...(operandToken && { operandToken }),
					nameToken: spreadName,
					contract: spreadContract,
					spread: true,
				});
				if ((this.#token.type as TokenType) !== ",") break;
				this.#consume();
				continue;
			}
			const nameTokenParam = this.#expect("identifier");
			// `name: expr` - the contract. `=` inside it is illegal (write
			// `==`), so the first top-level `=` starts the default.
			let contract: Expression | undefined;
			if ((this.#token.type as TokenType) === ":") {
				this.#consume();
				this.#noPlainEquals = true;
				try {
					contract = this.#expression(1);
				} finally {
					this.#noPlainEquals = false;
				}
			}
			// `name = operand` - a default argument. Parsed as an
			// operand, since that is what an argument is: `= 5`,
			// `= "RODATA"`, and `= #5` all work.
			let defaultOperand: Operand | undefined;
			if ((this.#token.type as TokenType) === "=") {
				this.#consume();
				defaultOperand = this.#operand() ?? undefined;
				if (!defaultOperand) {
					throw new ParseError(this.#token, ["operand"]);
				}
			}
			params.push({
				leadingToken,
				outToken,
				...(operandToken && { operandToken }),
				...(varToken && { varToken }),
				nameToken: nameTokenParam,
				contract,
				defaultOperand,
				...(keywordOnly && { keywordOnly: true as const }),
			});
			// Commas are required between params (a trailing one before
			// the newline is tolerated, like everywhere else).
			if ((this.#token.type as TokenType) !== ",") break;
			this.#consume();
		}
	}

	/** A parameter's modifiers (`.kwonly`, `.out`, `.addr`), any order, no
	 * repeats, `.out`/`.operand` exclusive. */
	#paramModifiers(): ParamModifiers {
		const seen: ParamModifiers = {};
		for (;;) {
			const token = this.#token;
			if (
				token.type !== "kwonly" &&
				token.type !== "out" &&
				token.type !== "operand" &&
				token.type !== "var"
			) {
				break;
			}
			if (seen[token.type]) {
				const error = new ParseError(token, ["a parameter name"]);
				error.code = Codes.DuplicateParamModifier;
				error.message = `\`.${token.type}\` is given twice`;
				throw error;
			}
			(seen as Record<string, Token>)[token.type] = token;
			this.#consume();
		}
		if (seen.out && seen.operand) {
			const error = new ParseError(
				seen.operand.start > seen.out.start ? seen.operand : seen.out,
				["a parameter name"],
			);
			error.code = Codes.OutWithOperand;
			error.message =
				"`.out` and `.operand` cannot combine - an `.out` argument is a name, not a value";
			throw error;
		}
		// `.var` names a settable symbol: neither a fresh name (`.out`) nor a
		// value (`.operand`).
		const clash = seen.var && (seen.out ?? seen.operand);
		if (seen.var && clash) {
			const error = new ParseError(
				seen.var.start > clash.start ? seen.var : clash,
				["a parameter name"],
			);
			error.code = Codes.OutWithVar;
			error.message = `\`.var\` and \`.${clash.type}\` cannot combine - a \`.var\` argument is the name of a settable symbol`;
			throw error;
		}
		return seen;
	}

	/** Set while parsing a macro parameter's contract expression: `=` does
	 * not bind (the first top-level one starts the default). */
	#noPlainEquals = false;

	/** A register token (`a`/`x`/`y`) where a name is being introduced. */
	#isRegisterToken(token: Token): token is Token<"a" | "x" | "y"> {
		return token.type === "a" || token.type === "x" || token.type === "y";
	}

	/** The register-as-name error, for the positions where a register token
	 * followed by the naming punctuation can only be a misnamed symbol. */
	#registerAsName(token: Token<"a" | "x" | "y">): never {
		const error = new ParseError(token, ["identifier"]);
		error.code = Codes.RegisterAsName;
		error.message = `\`${token.type}\` is a register name and cannot be used as a name - write \`${token.type}_\` or a longer name`;
		throw error;
	}

	#expect<T extends TokenType[]>(...types: T) {
		if (this.#noPlainEquals && this.#token.type === "=") {
			const error = new ParseError(this.#token, ["an expression"]);
			error.code = Codes.ContractEquals;
			error.message =
				"Inside a contract, `=` starts the default - write `==` for equality";
			throw error;
		}
		if (!types.includes(this.#token.type)) {
			// A register where a name goes (a parameter, label, key, scope or
			// loop name): the word is reserved - say so, instead of "identifier
			// expected" against something that looks exactly like one.
			if (types.includes("identifier") && this.#isRegisterToken(this.#token)) {
				this.#registerAsName(this.#token);
			}
			throw new ParseError(
				this.#token,
				types.map((t) => (DOT_KEYWORDS.includes(t as any) ? `.${t}` : t)),
			);
		}

		return this.#consume() as Token<T[number]>;
	}

	#skipNewlines(): void {
		while (this.#token.type === "newline") this.#consume();
	}

	// Speculation support: snapshot/restore the lexer position and the two
	// buffered tokens, so a tentative parse can back out without side effects.
	#save(): SavedState {
		return {
			position: this.#lexer.position,
			token: this.#token,
			lookahead: this.#lookahead,
			depth: this.#depth,
			lastBinary: this.#lastBinary,
			lastEndsOperand: this.#lastEndsOperand,
		};
	}

	#restore(state: SavedState): void {
		this.#lexer.position = state.position;
		this.#token = state.token;
		this.#lookahead = state.lookahead;
		this.#depth = state.depth;
		this.#lastBinary = state.lastBinary;
		this.#lastEndsOperand = state.lastEndsOperand;
	}

	// At `(` after a statement-position identifier: try to read a function
	// parameter list followed by `=`. Returns null (without consuming the `=`
	// check's token) when the shape doesn't match - the caller restores.
	#tryFunctionParams(): {
		params: FunctionParam[];
		operatorToken: Token<"=">;
		parens: readonly [Token<"(">, Token<")">];
	} | null {
		const openingToken = this.#consume() as Token<"(">;
		const params: FunctionParam[] = [];
		let keywordOnly = false;
		while (
			this.#token.type === "identifier" ||
			this.#token.type === "kwonly" ||
			this.#token.type === "operand" ||
			this.#token.type === "..."
		) {
			const leadingToken = this.#token;
			// Modifiers as in a macro header (`.out` has no meaning here and
			// backs out of the function reading).
			let modifiers: ParamModifiers;
			try {
				modifiers = this.#paramModifiers();
			} catch (error) {
				if (error instanceof ParseError) return null;
				throw error;
			}
			if (modifiers.out || modifiers.var) return null;
			if ((this.#token.type as TokenType) === "...") {
				if (keywordOnly) return null;
				keywordOnly = true;
				this.#consume();
				const spreadName = this.#token as Token;
				if (spreadName.type !== "identifier") return null;
				this.#consume();
				// The spread takes a contract too (it binds the overflow list).
				let spreadContract: Expression | undefined;
				if ((this.#token.type as TokenType) === ":") {
					this.#consume();
					this.#noPlainEquals = true;
					try {
						spreadContract = this.#expression(1);
					} catch (error) {
						if (error instanceof ParseError) return null;
						throw error;
					} finally {
						this.#noPlainEquals = false;
					}
				}
				params.push({
					leadingToken,
					nameToken: spreadName,
					...(modifiers.operand && { operandToken: modifiers.operand }),
					contract: spreadContract,
					...(spreadContract && {
						contractText: this.#sourceFile.source.slice(
							...getExpressionLocation(spreadContract),
						),
					}),
					spread: true,
				});
				if ((this.#token.type as TokenType) !== ",") break;
				this.#consume();
				continue;
			}
			if (modifiers.kwonly) keywordOnly = true;
			if ((this.#token.type as TokenType) !== "identifier") return null;
			const nameToken = this.#token as Token<"identifier">;
			this.#consume();
			// `name: expr` - the contract, `=` banned inside it (this is a
			// speculative parse, so a ban violation backs out to the
			// instruction reading rather than reporting here).
			let contract: Expression | undefined;
			if ((this.#token.type as TokenType) === ":") {
				this.#consume();
				this.#noPlainEquals = true;
				try {
					contract = this.#expression(1);
				} catch (error) {
					if (error instanceof ParseError) return null; // not a param list
					throw error;
				} finally {
					this.#noPlainEquals = false;
				}
			}
			// `name = expr` - a default argument.
			let defaultExpression: Expression | undefined;
			if ((this.#token.type as TokenType) === "=") {
				this.#consume();
				try {
					defaultExpression = this.#expression(1);
				} catch (error) {
					if (error instanceof ParseError) return null; // not a param list
					throw error;
				}
			}
			params.push({
				leadingToken,
				nameToken,
				...(modifiers.operand && { operandToken: modifiers.operand }),
				contract,
				...(contract && {
					contractText: this.#sourceFile.source.slice(
						...getExpressionLocation(contract),
					),
				}),
				defaultExpression,
				...(keywordOnly && { keywordOnly: true as const }),
			});
			// Commas are required between params, matching macro params.
			if ((this.#token.type as TokenType) !== ",") break;
			this.#consume();
		}
		if ((this.#token.type as TokenType) !== ")") return null;
		const closingToken = this.#consume() as Token<")">;
		if (this.#token.type !== "=") return null;
		const operatorToken = this.#token;
		this.#consume();
		return { params, operatorToken, parens: [openingToken, closingToken] };
	}

	// The shared back half of a definition: RHS expression plus the attribute
	// tail (`, key: value, ...` - unambiguous, the RHS never consumes a
	// top-level comma).
	#finishAssignment(
		identifier: Token<"identifier">,
		operatorToken: Token<"=" | ":=">,
		params: FunctionParam[] | null,
		parens?: readonly [Token<"(">, Token<")">],
	): Assignment {
		const expression = this.#expression(1);
		return {
			type: "assignment",
			identifier,
			operatorToken,
			expression,
			...(parens && { parens }),
			// `:=`'s tail is `.addr`'s parameter list: `size` positional
			// (`BUF := $600, 128`), the rest keyword-only.
			attributes: this.#attributeTail(operatorToken.type === ":="),
			params,
		};
	}

	// An attribute tail: `, key: value, ...` after a statement's main operand.
	// An argument: an expression, or `...expr` (a spread).
	#argument(): Expression {
		if (this.#token.type === "...") {
			const spreadToken = this.#token;
			this.#consume();
			return {
				type: "spread-expression",
				spreadToken,
				expression: this.#expression(1),
			};
		}
		return this.#expression(1);
	}

	#attributeTail(allowPositional = false): Attribute[] {
		const attributes: Attribute[] = [];
		while (this.#token.type === ",") {
			this.#consume();
			const first = this.#token as Token;
			if (
				allowPositional &&
				!(
					(first.type === "identifier" || this.#isRegisterToken(first)) &&
					this.#lookahead.type === ":"
				)
			) {
				attributes.push({ value: this.#expression(1) });
				continue;
			}
			const key = this.#expect("identifier");
			const colonToken = this.#expect(":");
			attributes.push({ key, colonToken, value: this.#expression(1) });
		}
		return attributes;
	}

	// Call the lexer, skipping whitespace tokens - and the newlines that
	// automatic line continuation absorbs. A statement continues onto the
	// next line while inside `(`, `[`, or `{`, or when the line ends with a
	// binary operator. Comma is a
	// separator, not an operator, so a trailing comma ends the line; a
	// label's `:` is not an infix operator, so `end:` ends the line too. An
	// unclassified trailing token terminates, on purpose: an error then lands
	// where the mistake is rather than one line downstream.
	#screen(): Token {
		const skipped: SkippedToken[] = [];
		const prev = this.#token as Token | undefined;
		for (;;) {
			const token = this.#lexer.next();
			if (token.type === "newline") {
				if (this.#depth > 0 || this.#lastBinary) {
					skipped.push(token);
					continue;
				}
			}
			if (token.type !== "whitespace" && token.type !== "comment") {
				this.#track(token);
				if (skipped.length) {
					token.before = skipped;
					if (prev) {
						prev.after = skipped;
					}
				}

				return token;
			}
			skipped.push(token);
		}
	}

	// Error recovery resynchronizes at the next physical line: an unclosed
	// bracket must not keep absorbing newlines, or the skip-to-newline
	// recovery would swallow the rest of the file as one statement.
	#resetContinuation(): void {
		this.#depth = 0;
		this.#lastBinary = false;
		this.#lastEndsOperand = false;
	}

	// Grammar context the token screen lacks: the current token is a
	// statement-head name (a mnemonic or macro name - an identifier like any
	// other to the lexer), so an operator right after it starts an operand.
	// `jmp *` and `bne -1` must end their lines; `* +` would not. Called
	// before the head is consumed, i.e. before the token after the operator
	// is lexed and the newline decision is made.
	#operandFollows(): void {
		const next = this.#lookahead;
		if (INFIX_OR_PREFIX.has(next.type)) {
			this.#lastBinary = false;
			this.#lastEndsOperand = next.type === "*";
		}
	}

	// Continuation state, updated per significant token as it is lexed. A
	// newline that reaches the parser ends a statement, so it resets the
	// operator state (the next line's leading `*` is the program counter).
	#track(token: Token): void {
		if (token.type === "newline") {
			this.#lastBinary = false;
			this.#lastEndsOperand = false;
			return;
		}
		switch (token.type) {
			case "(":
			case "[":
			case "{":
				this.#depth++;
				break;
			case ")":
			case "]":
			case "}":
				if (this.#depth > 0) this.#depth--;
				break;
		}
		const endsOperand = this.#lastEndsOperand;
		// `+ - * < >` are binary only in infix position: `bne :-`, `jmp *`,
		// and `lda #<label` end their lines; `a +`, `* +`, `x <` continue.
		this.#lastBinary =
			ALWAYS_BINARY.has(token.type) ||
			(INFIX_OR_PREFIX.has(token.type) && endsOperand);
		this.#lastEndsOperand =
			ENDS_OPERAND.has(token.type) || (token.type === "*" && !endsOperand);
	}

	#consume(): Token {
		const consumed = this.#token;
		// A newline the parser consumes is a logical line break - the ones
		// continuation absorbs never get here. (Speculation can consume one
		// twice; keep the list strictly ascending.)
		if (
			consumed?.type === "newline" &&
			consumed.start > (this.#lineBreaks[this.#lineBreaks.length - 1] ?? -1)
		) {
			this.#lineBreaks.push(consumed.start);
		}
		this.#token = this.#lookahead;
		this.#lookahead = this.#screen();

		return consumed;
	}

	#sourceFile: SourceFile;
	#lexer: Lexer;
	#token!: Token;
	#lookahead: Token;
	#errors: ParseError[] = [];
	#lineBreaks: number[] = [];
	// Line-continuation state (see `#screen`): the bracket depth, whether the
	// last significant token was a binary operator, and whether it can end an
	// operand (which decides the infix-or-prefix operators).
	#depth = 0;
	#lastBinary = false;
	#noNewline = false;
	#lastEndsOperand = false;
}

// Operators that are always binary: a line ending with one continues.
const ALWAYS_BINARY: ReadonlySet<TokenType> = new Set<TokenType>([
	"||",
	"&&",
	"=",
	"==",
	"!=",
	"<>",
	"<=",
	">=",
	"/",
	"%",
	"^",
	"&",
	"|",
	"<<",
	">>",
	"+&",
	"-&",
	"::",
	"?",
]);

// Operators that are binary in infix position and prefix (or, for `*`, the
// program counter) otherwise.
const INFIX_OR_PREFIX: ReadonlySet<TokenType> = new Set<TokenType>([
	"+",
	"-",
	"*",
	"<",
	">",
]);

// Tokens after which an operator is in infix position.
const ENDS_OPERAND: ReadonlySet<TokenType> = new Set<TokenType>([
	"identifier",
	"decimal",
	"hexadecimal",
	"binary",
	"string",
	"character",
	")",
	"]",
	"}",
	"a",
	"x",
	"y",
]);

export interface ParsedModule {
	sourceFile: SourceFile;
	module: Module;
	errors: ParseError[];
	/** Offsets of the newlines that end a statement (a logical line), in
	 * ascending order - the newlines line continuation absorbed are not
	 * among them. Tooling maps an offset to its logical line's end with it. */
	lineBreaks: number[];
}

/**
 * A secondary span attached to a `Message` - "previously defined here",
 * "imported here", and the like. Notes carry no notes of their own.
 */
export interface MessageNote {
	start: number;
	end: number;
	message: string;
	/** Module id the span refers into, for file:line:col attribution. */
	file?: string;
	/** An expansion/application hop: the note sits at the call of `hop`
	 * (its display name), outermost hop first among such notes. */
	hop?: string;
	/** The hop note underlines a splice occurrence inside `hop`'s body (the
	 * failing value passed through it), not the hop's call site. */
	spliced?: true;
	/** The site a narrated diagnostic was raised at - inside a macro or
	 * function body - after the diagnostic itself moved to the call site. */
	origin?: true;
}

export interface Message {
	type: "error" | "warning" | "info";
	/** The diagnostic's stable code ("SP2001", ...) - see src/codes.ts. */
	code: string;
	start: number;
	end: number;
	message: string;
	/** Module id the span refers into, for file:line:col attribution. */
	file?: string;
	/** For symbol-related diagnostics (undefined symbol, ...): the qualified
	 * symbol name, machine-readable (dictionary paths NUL-joined). */
	symbol?: string;
	/** The module `symbol` is resolved from - the site that raised the
	 * diagnostic, which for a narrated one is the body, not `file`. */
	symbolFile?: string;
	/** The qualified key of the symbol whose definition was evaluating when
	 * the diagnostic was raised. An errored definition leaves its symbol
	 * unresolved; this is what lets the "undefined symbol" reports that
	 * would follow from reading it be recognized as echoes and dropped. */
	definer?: string;
	/** Related locations, rendered as `note:` lines after the message. */
	notes?: MessageNote[];
	/**
	 * Pre-rendered `file:line:col - type: message` + source excerpt with a
	 * squiggle marker, followed by one such block per note.
	 */
	formatted?: string;
	/** Like `formatted`, with ANSI colors - print when stderr is a tty. */
	formattedColor?: string;
}

export class ParseError implements Message {
	constructor(found: Token, expected: string[]) {
		let list: string;
		if (expected.length === 1) {
			list = expected[0]!;
		} else if (expected.length === 2) {
			list = expected.join(" or ");
		} else {
			const head = expected.slice(0, -1);
			const last = expected[expected.length - 1];
			list = `${head.join(", ")} or ${last}`;
		}

		const upper = list[0]?.toUpperCase();
		if (list[0] !== upper) {
			list = upper + list.slice(1);
		}

		this.message = `${list} expected`;
		this.start = found.start;
		this.end = found.end;
	}

	type = "error" as const;
	code: string = Codes.Expected;
	message: string;
	start: number;
	end: number;
	file?: string;
	formatted?: string;
}

export function getExpressionLocation(
	expression: Expression,
): [start: number, end: number] {
	switch (expression.type) {
		case "decimal":
		case "hexadecimal":
		case "binary":
		case "identifier":
		case "string":
		case "character":
		case "*":
			return [expression.start, expression.end];
		case "member-expression":
			return [
				getExpressionLocation(expression.object)[0],
				expression.member.end,
			];
		case "grouped-expression":
			return [
				expression.openingBracketToken.start,
				expression.closingBracketToken.end,
			];
		case "dict-literal":
			return [
				expression.openingBraceToken.start,
				expression.closingBraceToken.end,
			];
		case "call-expression":
			return [
				getExpressionLocation(expression.callee)[0],
				expression.closingBracketToken.end,
			];
		case "segment-expression":
			return [
				expression.segmentToken.start,
				expression.closingBracketToken.end,
			];
		case "pop-expression":
			return [expression.popToken.start, expression.closingBracketToken.end];
		case "builtin-call":
			return [expression.nameToken.start, expression.closingBracketToken.end];
		case "operand-literal":
			return getOperandLocation(expression.operand);
		case "argument":
			return getExpressionLocation(expression.expression);
		case "null-literal":
			return [expression.nullToken.start, expression.nullToken.end];
		case "with-expression":
			return [
				getExpressionLocation(expression.object)[0],
				expression.closingBracketToken.end,
			];
		case "builtin-reference":
			return [expression.nameToken.start, expression.nameToken.end];
		case "value-literal":
			return [expression.start, expression.end];
		case "rt-expression":
			return [expression.rtToken.start, expression.member.end];
		case "outer-expression":
			return [expression.outerToken.start, expression.name.end];
		case "rtchannel-expression":
			return [
				expression.keywordToken.start,
				expression.closingBracketToken.end,
			];
		case "conditional-expression":
			return [
				getExpressionLocation(expression.condition)[0],
				getExpressionLocation(expression.elseExpression)[1],
			];
		case "list-literal":
			return [
				expression.openingBraceToken.start,
				expression.closingBraceToken.end,
			];
		case "index-expression":
			return [
				getExpressionLocation(expression.object)[0],
				expression.closingBracketToken.end,
			];
		case "target-expression":
			return [expression.keywordToken.start, expression.member.end];
		case "prefix-expression":
			return [
				expression.operator.start,
				getExpressionLocation(expression.expression)[1],
			];
		case "spread-expression":
			return [
				expression.spreadToken.start,
				getExpressionLocation(expression.expression)[1],
			];
		case "weak-expression":
			return [
				expression.weakToken.start,
				getExpressionLocation(expression.expression)[1],
			];
		case "infix-expression": {
			// A span must index one file: when a side was spliced in by macro
			// expansion (an argument or a default), use the expression *as
			// written in the operator's file* - a spliced side's anchor
			// remembers the parameter occurrence it replaced, so the span
			// still covers `prefix + "CODE"` in the body. Failing that, the
			// operator alone.
			if (mixedSources(expression)) {
				const file = expression.operator.origin;
				const start = writtenSpan(expression.left, file);
				const end = writtenSpan(expression.right, file);
				if (start && end && end[1] >= start[0]) return [start[0], end[1]];
				return [expression.operator.start, expression.operator.end];
			}
			return [
				getExpressionLocation(expression.left)[0],
				getExpressionLocation(expression.right)[1],
			];
		}
		default:
			impossible(expression);
	}
}

/**
 * The hygiene origin of an expression's leftmost token - the module whose
 * source `getExpressionLocation(expression)[0]` indexes into (undefined means
 * the containing module). Diagnostics spanning an expression attribute with
 * this so span and file agree even in macro-expanded statements, where an
 * operand's tokens may come from a different file than the statement around
 * it.
 */
export function getExpressionOrigin(
	expression: Expression,
): string | undefined {
	return getExpressionAnchorToken(expression)?.origin;
}

/** An operand's span as written in `file`: its own, when its anchor lives
 * there and wasn't spliced; else the parameter occurrence in `file` that the
 * splice replaced (recorded on the anchor, outermost hop first). */
function writtenSpan(
	expression: Expression,
	file: string | undefined,
): readonly [number, number] | undefined {
	const anchor = getExpressionAnchorToken(expression);
	if (!anchor) return undefined;
	if (!anchor.substitutedAt?.length) {
		return anchor.origin === file
			? getExpressionLocation(expression)
			: undefined;
	}
	// Outermost hop first: through nested expansions the *innermost*
	// occurrence is the one in the body that holds this operator.
	for (let i = anchor.substitutedAt.length - 1; i >= 0; i--) {
		const site = anchor.substitutedAt[i]!;
		if (site.file === file) return [site.start, site.end];
	}
	return undefined;
}

/** Whether an infix expression's sides come from different source files
 * (one spliced in by macro expansion): its span can't straddle them. */
export function mixedSources(expression: InfixExpression): boolean {
	const left = getExpressionAnchorToken(expression.left);
	const right = getExpressionAnchorToken(expression.right);
	// Different files; or a side that was spliced in (a macro argument or a
	// parameter default - text from elsewhere, even in the same file); or a
	// span that would run backwards.
	return (
		left?.origin !== right?.origin ||
		Boolean(left?.substitutedAt?.length) ||
		Boolean(right?.substitutedAt?.length) ||
		(right !== undefined && left !== undefined && right.end < left.start)
	);
}

/**
 * The expression's *anchor* token: the leftmost token that can carry hygiene
 * metadata (`origin`, `substitutedAt`). Splicing writes there and diagnostics
 * read there, so the two always meet on the same token.
 */
export function getExpressionAnchorToken(
	expression: Expression,
): Token | undefined {
	switch (expression.type) {
		case "decimal":
		case "hexadecimal":
		case "binary":
		case "identifier":
		case "string":
		case "character":
		case "*":
			return expression;
		case "member-expression":
			return getExpressionAnchorToken(expression.object);
		// Only identifiers (and a few keywords) get hygiene stamps, so for
		// wrappers whose leftmost token is punctuation, the inner expression
		// is the informative one - its tokens come from the same source text.
		case "grouped-expression":
		case "prefix-expression":
		case "weak-expression":
		case "spread-expression":
			return getExpressionAnchorToken(expression.expression);
		case "dict-literal":
			return expression.openingBraceToken;
		case "call-expression":
			return getExpressionAnchorToken(expression.callee);
		case "infix-expression":
			// Mixed sources: the operator token is the one that agrees with
			// the location above (see `getExpressionLocation`).
			return mixedSources(expression)
				? expression.operator
				: getExpressionAnchorToken(expression.left);
		case "segment-expression":
			return expression.segmentToken;
		case "pop-expression":
			return expression.popToken;
		case "builtin-call":
			return expression.nameToken;
		case "builtin-reference":
			return expression.nameToken;
		case "value-literal":
			return undefined;
		case "null-literal":
			return expression.nullToken;
		case "with-expression":
			return getExpressionAnchorToken(expression.object);
		case "rt-expression":
			return expression.rtToken;
		case "outer-expression":
			return expression.outerToken;
		case "rtchannel-expression":
			return expression.keywordToken;
		case "conditional-expression":
			return getExpressionAnchorToken(expression.condition);
		case "list-literal":
			return expression.openingBraceToken;
		case "index-expression":
			return getExpressionAnchorToken(expression.object);
		case "target-expression":
			return expression.keywordToken;
		case "operand-literal": {
			const operand = expression.operand;
			if (operand.type === "accumulator-operand") {
				return operand.accumulatorToken;
			}
			return getExpressionAnchorToken(operand.expression);
		}
		case "argument":
			return getExpressionAnchorToken(expression.expression);
		default:
			impossible(expression);
	}
}

/** Visit every identifier token in expression position (path keys are not
 * identifiers in this sense - only a path's root resolves as a name). */
export function forEachIdentifier(
	expression: Expression,
	visit: (token: Token<"identifier">) => void,
	/** Also visit each `*` (the location counter). */
	visitStar?: (token: Token<"*">) => void,
): void {
	const recur = (e: Expression) => forEachIdentifier(e, visit, visitStar);
	switch (expression.type) {
		case "identifier":
			visit(expression);
			return;
		case "*":
			visitStar?.(expression);
			return;
		case "member-expression":
			recur(expression.object);
			return;
		case "grouped-expression":
		case "prefix-expression":
		case "weak-expression":
		case "spread-expression":
			recur(expression.expression);
			return;
		case "conditional-expression":
			recur(expression.condition);
			recur(expression.thenExpression);
			recur(expression.elseExpression);
			return;
		case "list-literal":
			for (const [item] of expression.items) recur(item);
			return;
		case "index-expression":
			recur(expression.object);
			recur(expression.index);
			return;
		case "infix-expression":
			recur(expression.left);
			recur(expression.right);
			return;
		case "call-expression":
			recur(expression.callee);
			for (const argument of expression.args) recur(argument);
			return;
		case "dict-literal":
			for (const entry of expression.entries) recur(entry.value);
			return;
		case "builtin-call":
			for (const argument of expression.args) recur(argument);
			return;
		case "segment-expression":
			if (expression.argument) recur(expression.argument);
			return;
		case "operand-literal":
			if (expression.operand.type !== "accumulator-operand") {
				recur(expression.operand.expression);
			}
			return;
		case "argument":
			recur(expression.expression);
			return;
		case "null-literal":
			return;
		case "with-expression":
			// The body's names are members, not identifiers of the scope.
			recur(expression.object);
			return;
		default:
			return; // literals
	}
}

export function getOperandLocation(
	operand: Operand,
): [start: number, end: number] {
	switch (operand.type) {
		case "accumulator-operand":
			return [operand.accumulatorToken.start, operand.accumulatorToken.end];
		case "simple-operand":
			return getExpressionLocation(operand.expression);
		case "immediate-operand":
			return [
				operand.hashToken.start,
				getExpressionLocation(operand.expression)[1],
			];
		case "indexed-operand":
			return [
				getExpressionLocation(operand.expression)[0],
				operand.register.end,
			];
		case "indirect-operand":
			return [
				operand.openingBracketToken.start,
				operand.closingBracketToken.end,
			];
		case "indexed-indirect-operand":
			return [
				operand.openingBracketToken.start,
				operand.closingBracketToken.end,
			];
		case "indirect-indexed-operand":
			return [operand.openingBracketToken.start, operand.register.end];

		default:
			impossible(operand);
	}
}

/**
 * The operand's own tokens beyond its expression - the punctuation (`#`,
 * brackets, index registers) that `getOperandLocation` may span. Expansion
 * stamps these with the defining module like literals, so diagnostics can
 * widen from the expression to the whole operand exactly when every token
 * agrees on a file.
 */
export function getOperandPunctuationTokens(operand: Operand): Token[] {
	switch (operand.type) {
		case "accumulator-operand":
			return [operand.accumulatorToken];
		case "simple-operand":
			return [];
		case "immediate-operand":
			return [operand.hashToken];
		case "indexed-operand":
			return [operand.commaToken, operand.register];
		case "indirect-operand":
			return [operand.openingBracketToken, operand.closingBracketToken];
		case "indexed-indirect-operand":
			return [
				operand.openingBracketToken,
				operand.commaToken,
				operand.register,
				operand.closingBracketToken,
			];
		case "indirect-indexed-operand":
			return [
				operand.openingBracketToken,
				operand.closingBracketToken,
				operand.commaToken,
				operand.register,
			];
		default:
			impossible(operand);
	}
}

export interface Module {
	type: "module";
	statements: Statement[];
	eof: Token<"eof">;
}

export interface Statement {
	type: "statement";
	labels: Label[];
	content: StatementContent | null;
	newline: Token<"newline"> | null;
	/**
	 * For a statement cloned out of a macro body: the chain of call sites it
	 * was expanded through, innermost first - `trail[0]` is the call that
	 * produced this statement, `trail[at the end]` the original source-level
	 * call. Diagnostics walk it to narrate the expansion path.
	 */
	expansionTrail?: readonly ExpansionSite[];
}

/**
 * A parameter-contract check, synthesized at macro expansion (never parsed):
 * the contract expression with the arguments spliced in, evaluated per pass
 * where the call stood. A falsy result reports at the call and poisons the
 * expansion - diagnostics from its statements are suppressed for the pass.
 */
/**
 * Synthesized at the head of a macro expansion, one per argument: evaluates
 * the argument's cell where the call stands, so the argument is by value -
 * read once per pass at the call (`.pop` pops there; `*` is the call's),
 * and judged there too (a shape's rules apply even to an argument the body
 * never reads).
 */
export interface ArgumentTouch {
	type: "argument-touch";
	expression: Expression;
}

export interface ContractCheck {
	type: "contract-check";
	/** The contract, arguments substituted (bare-name sugar applied). */
	expression: Expression;
	macroName: string;
	paramName: string;
	/** The contract as written, in the defining module. */
	contractSpan: readonly [number, number];
	contractFile: string;
	/** The contract's source text, for the diagnostic. */
	contractText?: string;
	/** The argument as written (or the default the call took): where a
	 * violation points. */
	argSpan: readonly [number, number];
	argFile: string;
	/** The parameter took its default: the span is in the macro header, so
	 * the violation's notes must still name the call. */
	defaulted?: true;
}

interface ParamModifiers {
	kwonly?: Token<"kwonly">;
	out?: Token<"out">;
	operand?: Token<"operand">;
	var?: Token<"var">;
}

/**
 * `Dict::(body)` - the body with every bare name resolving as a member of
 * `Dict` (`Mode::(read | write)` is `Mode::read | Mode::write`). Pascal's
 * `with`, minus the outer scope: a name that is not a member is an error,
 * not a fallback to the surroundings. Macro parameters and hygiene stamps
 * stop at the parentheses too - the body is members only.
 */
export interface WithExpression {
	type: "with-expression";
	object: Expression;
	colonColonToken: Token<"::">;
	openingBracketToken: Token<"(">;
	body: Expression;
	closingBracketToken: Token<")">;
}

/**
 * A macro argument at one of its parameter's occurrences - the *cell* that
 * makes substitution by-value: the caller's expression (cloned, splice-
 * recorded, identifiers fixed) behind a memo shared by every occurrence of
 * that parameter in the expansion, evaluated once per pass. The value is
 * then *promoted* the way an instruction operand would be where the
 * position says so - a memory shape (`1234,y`) always, a simple argument
 * for an `.operand` parameter: an all-literal integer becomes an address
 * (`lda 1234` and `m 1234` agree); an immediate's stays a number; elsewhere
 * a literal is an integer. Contracts see the promoted value. A spread
 * parameter's list promotes per item (`promote: "items"`).
 */
export interface ArgumentExpression {
	type: "argument";
	expression: Expression;
	/** Memo key, unique per (expansion, parameter). */
	cell: string;
	promote: "value" | "items" | false;
}

/** One hop of a macro-expansion trail: the call to `macro` at this span. */
export interface ExpansionSite {
	macro: string;
	file: string;
	start: number;
	end: number;
	/** The expansion's id: `*` tokens in its arguments carry it (see
	 * `Token.anchor`), and the collector records the location counter at
	 * the expansion's first statement under it. */
	anchor?: number;
}

export type StatementContent =
	| ArgumentTouch
	| TestBlock
	| FixtureBlock
	| HookBlock
	| MockDirective
	| MockBlock
	| ExpectDirective
	| Instruction
	| Org
	| Byte
	| Word
	| Assignment
	| SetDirective
	| NameListDirective
	| GroupMarker
	| EndGroupMarker
	| LibraryDirective
	| SegmentMapDirective
	| DefineSegment
	| ArmSentinel
	| Segment
	| Emit
	| Emplace
	| Discard
	| Import
	| Export
	| Res
	| SegmentShorthand
	| Macro
	| IfBlock
	| ErrorDirective
	| AssertDirective
	| Push
	| RtTrace
	| RtAssert
	| RtChannel
	| AddrData
	| ForBlock
	| RepeatBlock
	| ScopeBlock
	| ContractCheck
	| Destructure;

/**
 * `.for element : list ... .endfor` (C++ range-for style). Iterative, like
 * `.if`: the iterable
 * re-evaluates per pass and the body collects once per element with the
 * loop variable bound through an env overlay. Body definitions (labels,
 * assignments) are local per iteration - renamed with unspellable
 * iteration-indexed hygiene names at collect.
 */
export interface ForBlock {
	type: "for-block";
	forToken: Token<"for">;
	nameToken: Token<"identifier">;
	colonToken: Token<":">;
	iterable: Expression;
	body: Statement[];
	endforToken: Token<"endfor">;
}

/**
 * `.scope [name] ... .endscope` - the body's non-local definitions (labels
 * and assignments alike - they are one binding mechanism) become entries of
 * a namespace. Named: a dict-valued symbol, `name::member` outside,
 * unqualified between siblings inside; exportable wholesale with
 * `.export .scope name`. Unnamed: a hygiene wall - the definitions are
 * renamed unreachably and nothing inside can be referenced from outside.
 * Implemented by static qualification: members are renamed to the same
 * `name\0member` table spelling dict-literal entries use, so `::` access,
 * export chains, and navigation ride the existing machinery.
 */
export interface ScopeBlock {
	type: "scope-block";
	scopeToken: Token<"scope">;
	nameToken?: Token<"identifier"> | undefined;
	body: Statement[];
	endscopeToken: Token<"endscope">;
	/** The scope's final qualified name, stamped by the scope-scoping pass
	 * (the name for named scopes, an unspellable gensym for anonymous ones).
	 * Doubles as the "already qualified" marker: the pass runs twice - before
	 * expansion for written scopes, after it for macro-spliced clones - and
	 * skips stamped blocks. */
	scopeName?: string;
}

/**
 * `.repeat n ... .endrepeat` - the body, n times. `.for` without the loop
 * variable: same iterative collection, same per-iteration hygiene for body
 * definitions, no binding (reach for `.for i : .range(1, n)` instead when
 * the index matters).
 */
export interface RepeatBlock {
	type: "repeat-block";
	repeatToken: Token<"repeat">;
	count: Expression;
	body: Statement[];
	endrepeatToken: Token<"endrepeat">;
}

/**
 * One arm of an `.if` block: the opening keyword, its condition (null for
 * `.else`), and the arm's statements. Names defined inside an arm are local
 * to it (see the arm-scoping pass in macros.ts).
 */
export interface IfArm {
	keyword: Token<"if" | "elseif" | "else">;
	condition: Expression | null;
	body: Statement[];
}

/**
 * `.if cond ... [.elseif cond ...]* [.else ...] .endif`. Arm selection is
 * re-decided every pass: the first arm whose condition is resolved and
 * nonzero wins; an unresolved condition is skipped, so everything falls to
 * `.else` until the conditions settle - write the `.else` arm as the
 * pessimistic (always-correct) form.
 */
export interface IfBlock {
	type: "if-block";
	arms: IfArm[];
	endifToken: Token<"endif">;
}

/** `.error expr[, anchor]` - report the (string) message when collected, on
 * the converged pass only. `.warning expr[, anchor]` is the same at the
 * warning tier. */
export interface ErrorDirective {
	type: "error-directive";
	/** The keyword: `.error` or `.warning` - the tier of the report. */
	errorToken: Token<"error" | "warning">;
	message: Expression;
	/**
	 * Optional location anchor: the error attributes to this expression's
	 * provenance - spliced from a macro argument, that's the caller's
	 * argument at the call site. Location-only, never evaluated.
	 */
	anchor: Expression | null;
}

/** `.assert condition[, message[, anchor]]` - a static assertion: the
 * condition evaluates like an `.if`'s, and a zero result reports like
 * `.error` (same anchoring and expansion narration; the message defaults to
 * "Assertion failed"). */
export interface AssertDirective {
	type: "assert-directive";
	assertToken: Token<"assert">;
	condition: Expression;
	message: Expression | null;
	/** Location anchor, exactly `.error`'s. */
	anchor: Expression | null;
}

/**
 * `.rttrace item, ...` - a runtime trace point. Emits no bytes; the record
 * (address + folded items) lands in the debug info for the emulator to fire
 * at the committed opcode fetch of the bound address.
 */
export interface RtTrace {
	type: "rttrace";
	keywordToken: Token<"rttrace">;
	list: [Expression, Token<",">?][];
}

/**
 * `.rtassert cond[, item, ...]` - a runtime assertion. The first element is
 * the condition, the rest are announcement items. Emits no bytes.
 */
export interface RtAssert {
	type: "rtassert";
	keywordToken: Token<"rtassert">;
	list: [Expression, Token<",">?][];
}

/**
 * `.rtchannel expr` - set the ambient debug channel for subsequent `.rt*`
 * directives (per module, reset to the unnamed channel at module start; ""
 * returns to it). A `!` name prefix pins the channel's records always-on.
 */
export interface RtChannel {
	type: "rtchannel";
	keywordToken: Token<"rtchannel">;
	expression: Expression;
}

/** `.segment_map dict` - the lexical segment-name map (see collect). */
export interface SegmentMapDirective {
	type: "segment-map";
	keywordToken: Token<"segment_map">;
	expression: Expression;
}

/** `.rtchannel()` in expression position: the current ambient channel. */
export interface RtChannelExpression {
	type: "rtchannel-expression";
	keywordToken: Token<"rtchannel">;
	openingBracketToken: Token<"(">;
	closingBracketToken: Token<")">;
}

/**
 * One `key: value` in an attribute tail - a `:=` definition's
 * (`X := $0300, size: 2`, the address constructor's keywords) or a
 * `.define_segment`'s (`.define_segment "BANK2", addrspace: 2`).
 */
/** One item of an attribute tail: `key: value`, or (where the tail allows
 * positionals - the `:=` tail's `size`) a bare `value`. */
export interface Attribute {
	key?: Token<"identifier">;
	colonToken?: Token<":">;
	value: Expression;
}

export interface Assignment {
	type: "assignment";
	identifier: Token<"identifier">;
	operatorToken: Token<"=" | ":=">;
	expression: Expression;
	/** Present on `.var name = expr`: a settable symbol - defined here, and
	 * later `.set` statements change it. Every definition-enumerating pass
	 * treats it as an ordinary definition (hygiene, arm/iteration scoping);
	 * only the assembler cares that it can change. */
	varToken?: Token<"var">;
	/** Present on `.rtmark name [= expr]`: the symbol is a run-time value
	 * reading what the host captured when execution passed the mark (the
	 * expression's value there); the assembler emits the mark record. */
	markToken?: Token<"rtmark">;
	/** Placement attributes; only `:=` definitions may carry them. */
	attributes: Attribute[];
	/** Parameters of an expression macro (`DOUBLE(x) = 2 * x`); null for a
	 * plain definition. */
	params: FunctionParam[] | null;
	/** The parameter list's brackets (present with `params`). */
	parens?: readonly [Token<"(">, Token<")">];
}

/** `.set name = expr` - update a settable symbol (`.var`) defined above. */
export interface SetDirective {
	type: "set";
	setToken: Token<"set">;
	identifier: Token<"identifier">;
	operatorToken: Token<"=">;
	expression: Expression;
}

/** One expression-macro parameter, with an optional default. */
export interface FunctionParam {
	/** The parameter's first token as written (`...`, `.kwonly`, or the
	 * name) - where its leading trivia (doc comments) hangs. */
	leadingToken: Token;
	nameToken: Token<"identifier">;
	/** `.operand name` - see MacroParam.operandToken. */
	operandToken?: Token<"operand">;
	/** `name: expr` - the parameter's contract (see MacroParam.contract). */
	contract?: Expression;
	/** The contract as written, for diagnostics (sliced at parse - the
	 * expression macro's value has no other route to its source). */
	contractText?: string;
	defaultExpression?: Expression;
	/** After the `...` marker: keyword-only. */
	keywordOnly?: true;
	/** `...name`: the spread parameter (positional overflow as a list). */
	spread?: true;
}

/**
 * The placeholder name the parser gives a lone `:`. It can't be spelled as an
 * identifier, so it never collides; `resolveAnonymousLabels` replaces it with
 * a numbered name (`:0`, `:1`, ...) and rewrites the `:+` / `:-` references
 * that point at it.
 */
export const ANONYMOUS_LABEL = ":";

export interface Label {
	type: "label";
	identifier: Token<"identifier">;
	colonToken: Token<":">;
	/**
	 * A call's label carried onto the first statement of its expansion: how
	 * many innermost hops of that statement's `expansionTrail` are *not* the
	 * label's - it sits at the call's level, outside the expansion, for
	 * automatic sizing. Absent (0) for a label written on its own statement.
	 */
	depthHops?: number;
}

export interface Instruction {
	type: "instruction";
	mnemonic: Token<"identifier">;
	/** Path segments of a namespaced macro call (`ns::m args`); real
	 * instructions never carry these. */
	memberTokens?: Token<"identifier">[];
	operands: Operand[];
	/**
	 * Parallel to `operands`: each argument's keyword name (`aux1: #4`), or
	 * `undefined` for positional ones. Absent when every argument is
	 * positional. Keyword arguments only mean something on macro calls;
	 * encode rejects them on real instructions.
	 */
	argNames?: (Token<"identifier"> | undefined)[];
}

export type Operand =
	| AccumulatorOperand
	| SimpleOperand
	| ImmediateOperand
	| IndexedOperand
	| IndirectOperand
	| IndexedIndirectOperand
	| IndirectIndexedOperand;

export interface AccumulatorOperand {
	type: "accumulator-operand";
	accumulatorToken: Token<"a">;
}

export interface SimpleOperand {
	type: "simple-operand";
	expression: Expression;
}

export interface ImmediateOperand {
	type: "immediate-operand";
	hashToken: Token<"#">;
	expression: Expression;
}

export interface IndexedOperand {
	type: "indexed-operand";
	expression: Expression;
	commaToken: Token<",">;
	register: Token<"x" | "y">;
}

export interface IndirectOperand {
	type: "indirect-operand";
	openingBracketToken: Token<"(">;
	expression: Expression;
	closingBracketToken: Token<")">;
}

export interface IndexedIndirectOperand {
	type: "indexed-indirect-operand";
	openingBracketToken: Token<"(">;
	expression: Expression;
	commaToken: Token<",">;
	register: Token<"x">;
	closingBracketToken: Token<")">;
}

export interface IndirectIndexedOperand {
	type: "indirect-indexed-operand";
	openingBracketToken: Token<"(">;
	expression: Expression;
	closingBracketToken: Token<")">;
	commaToken: Token<",">;
	register: Token<"y">;
}

export interface Org {
	type: "org";
	org: Token<"org">;
	expression: Expression;
}

/** `.group` / `.endgroup` markers - see the collect stage. */
export interface GroupMarker {
	type: "group";
	groupToken: Token<"group">;
}
export interface EndGroupMarker {
	type: "endgroup";
	endgroupToken: Token<"endgroup">;
}
/** `.library` - a side-effect-free module: root content is an error. */
export interface LibraryDirective {
	type: "library";
	libraryToken: Token<"library">;
	/** `.library name` - a *namespace module*: `name` is the canonical
	 * binding importers should use, and splat-importing it is an error (an
	 * explicit `.import "m" { a, b }` stays legal). */
	nameToken?: Token<"identifier">;
}

/** `.reference sym, ...` (a reference from here, emitting nothing) and
 * `.ignore sym, ...` (silence the unused-symbol warning). */
export interface NameListDirective {
	type: "reference" | "ignore";
	keywordToken: Token<"reference" | "ignore">;
	list: [Expression, Token<",">?][];
}

export interface Byte {
	type: "byte";
	byteToken: Token<"byte">;
	list: [Expression, Token<",">?][];
}

export interface Word {
	type: "word";
	wordToken: Token<"word">;
	list: [Expression, Token<",">?][];
}

/** `.addr`/`.zpaddr`/`.rtsaddr` - the address-emitting data statements. */
export interface AddrData {
	type: "addr-data";
	keywordToken: Token<"addr" | "zpaddr" | "rtsaddr">;
	list: [Expression, Token<",">?][];
}

/**
 * Synthesized by `scopeIfArms`, never parsed: at the start of an `.if` arm,
 * the names the chain's *other* arms define and this one doesn't. Each is
 * defined as a sentinel when this arm is taken - so a name defined in any
 * arm is defined by the block whichever arm wins (the definition set stays
 * pass-invariant), and reading it under the wrong arm is a specific error.
 */
export interface ArmSentinel {
	type: "arm-sentinel";
	ifToken: Token<"if">;
	names: Token<"identifier">[];
}

export interface DefineSegment {
	type: "define-segment";
	defineSegmentToken: Token<"define_segment">;
	/** The segment name: any string-valued expression, resolved when the
	 * statement is reached (a literal in the common case). */
	name: Expression;
	/** Segment attributes (`addrspace:`), inherited by its labels and `*`. */
	attributes: Attribute[];
}

export interface Segment {
	type: "segment";
	segmentToken: Token<"segment">;
	/** The segment name: a string literal, or any string-valued expression
	 * (`.segment .pop` restores a saved name). */
	expression: Expression;
}

/** `.push expr` - push a value onto the module's value stack. */
export interface Push {
	type: "push";
	pushToken: Token<"push">;
	expression: Expression;
}

/** `.segment()` in expression position: the current segment's name; with a
 * (string) argument, that segment's attributes as a dictionary. */
export interface SegmentExpression {
	type: "segment-expression";
	segmentToken: Token<"segment">;
	openingBracketToken: Token<"(">;
	argument?: Expression | undefined;
	closingBracketToken: Token<")">;
}

/** The operand/value builtin names, callable in expression position. */
export const BUILTIN_NAMES = [
	"a_operand",
	"immediate_operand",
	"x_indexed_operand",
	"y_indexed_operand",
	"indirect_operand",
	"x_indexed_indirect_operand",
	"indirect_y_indexed_operand",
	"is_a_operand",
	"is_immediate_operand",
	"is_x_indexed_operand",
	"is_y_indexed_operand",
	"is_indirect_operand",
	"is_x_indexed_indirect_operand",
	"is_indirect_y_indexed_operand",
	"is_simple_operand",
	"is_int",
	"is_string",
	"is_addr",
	"is_zeropage",
	"is_absolute",
	"addr",
	"zeropage",
	"absolute",
	"int",
	"sizeof",
	"attributes",
	"is_dictionary",
	"is_function",
	"is_operand",
	"operand_value",
	"addressing_mode_name",
	"is_null",
	"expect",
	"claim",
	"unique",
	"is_unique",
	"name_of",
	"is_one_of",
	"is_list",
	"length",
	"encode",
	"has_key",
	"contains",
	"from_entries",
	"sum",
	"crc32",
	"str",
	"hex",
	"has_segment",
	"final",
	"slice",
	"range",
	"entries",
	"map",
	"filter",
	"reduce",
	"every",
	"some",
	"rt_byte",
	"rt_word",
	"rt_int",
	"rt_uint",
	"rt_bytes",
	"rt_text",
] as const;

export type BuiltinName = (typeof BUILTIN_NAMES)[number];

/** The run-time functions, members of `.rt::` (`.rt::byte(p)`), by their
 * member name -> the builtin's internal name (`.byte`/`.int` are taken
 * by the data directive and the constructor). */
export const RT_TERMS: ReadonlyMap<string, RtTerm> = new Map([
	["byte", "rt_byte"],
	["word", "rt_word"],
	["int", "rt_int"],
	["uint", "rt_uint"],
	["bytes", "rt_bytes"],
	["text", "rt_text"],
]);
export type RtTerm =
	| "rt_byte"
	| "rt_word"
	| "rt_int"
	| "rt_uint"
	| "rt_bytes"
	| "rt_text";

/** The builtins that are plain functions of their argument values - the
 * ones a bare `.name` denotes as a value. The rest are special forms:
 * `.error`/`.warning` (an unevaluated anchor), `.final` (a symbol's
 * identity), the run-time terms (`.rt::byte` and friends),
 * and `.pop` (a side effect). */
export const VALUE_BUILTINS: ReadonlySet<string> = new Set(
	BUILTIN_NAMES.filter(
		(name) =>
			![
				"error",
				"warning",
				"final",
				"rt_byte",
				"rt_word",
				"rt_int",
				"rt_uint",
				"rt_bytes",
				"rt_text",
				"pop",
			].includes(name),
	),
);

/**
 * A builtin call (`.immediate_operand(3)`, `.slice(list, start: 3)`).
 * `argNames` parallels `args`: the keyword token for a `name: value`
 * argument, `undefined` for a positional one. Most builtins reject keyword
 * arguments; `.slice` is the first customer.
 */
/**
 * A builtin named bare (`.str`, `.hex`): evaluates to a builtin function
 * value. Only the value builtins (`VALUE_BUILTINS`); special forms need
 * their argument expressions and can't be values.
 */
export interface BuiltinReference {
	type: "builtin-reference";
	nameToken: Token<BuiltinName | "error" | "warning">;
}

/**
 * An already-evaluated value in expression position - synthesized when a
 * builtin is applied through a function value (the arguments were
 * evaluated by the call), never parsed. `span`/`origin` are the argument's,
 * for diagnostics.
 */
export interface ValueLiteral {
	type: "value-literal";
	value: import("./value.ts").Value | undefined;
	start: number;
	end: number;
	origin?: string;
}

export interface BuiltinCall {
	/** For `.unique` inside a macro body: the expansion the call was cloned
	 * into, so each expansion's occurrence is its own value. */
	expansion?: number;
	type: "builtin-call";
	/** A value builtin, or `.error`/`.warning` - the directives' expression
	 * forms. */
	nameToken: Token<BuiltinName | "error" | "warning">;
	openingBracketToken: Token<"(">;
	args: Expression[];
	argNames: (Token<"identifier"> | undefined)[];
	closingBracketToken: Token<")">;
}

/**
 * A shaped operand in expression position: spliced there by macro
 * substitution (a shaped argument used in an expression), or written as
 * `.operand(<operand>)` (then `operandToken` is the keyword). Evaluates to an
 * `OperandValue` (a simple operand to its plain value).
 */
export interface OperandLiteral {
	type: "operand-literal";
	operand: Operand;
	/** Present when written in source as `.operand(...)`. */
	operandToken?: Token<"operand">;
}

/** `.null`: the null value. A bare literal, not a call - like `*`, it *is*
 * rather than *does*, so it takes no parens. */
export interface NullLiteral {
	type: "null-literal";
	nullToken: Token<"null">;
}

/** `.pop()` in expression position: the value on top of the module's stack. */
export interface PopExpression {
	type: "pop-expression";
	popToken: Token<"pop">;
	openingBracketToken: Token<"(">;
	closingBracketToken: Token<")">;
}

export interface Emit {
	type: "emit";
	emitToken: Token<"emit" | "emit_load">;
	name: Expression;
	/** `.emit_load`: bytes here (the load address), labels elsewhere (the
	 * segment's `.emplace_run`). */
	loadOnly?: true;
}

export interface Emplace {
	type: "emplace";
	emplaceToken: Token<"emplace" | "emplace_run">;
	name: Expression;
	/** `.emplace_run`: the run address of a segment whose bytes an
	 * `.emit_load` places elsewhere. */
	runOnly?: true;
}

/** `.discard "X"` - deliberately drop a segment (satisfies the every-segment-
 * is-consumed check without placing it). */
export interface Discard {
	type: "discard";
	discardToken: Token<"discard">;
	name: Expression;
}

/**
 * One name in a destructuring pattern: `name`, `name: local` (rename), or
 * `name = default` / `name: local = default` (value forms only - an import's
 * export set is static, so a default there would paper over a typo).
 */
export interface DestructureName {
	/** The name as exported, or the key indexed out of the value. */
	nameToken: Token<"identifier">;
	/** `name: local` - the local binding (defaults to `nameToken`). */
	localToken?: Token<"identifier">;
	/** `= expr` - bound when the key is missing (value destructuring only). */
	defaultExpression?: Expression;
	/** Set during expansion when the name bound a MACRO: the value side then
	 * tolerates its absence (a macro is not a value). */
	macroBound?: true;
	commaToken?: Token<",">;
}

/**
 * `{ a, b: c } = expr` - destructuring assignment. `{ n } = X` binds `n` to
 * whatever `X::n` means, in every namespace where it means something: a
 * statically-known scope or dictionary path binds macros too (the import
 * form, below, is the special case where the path is a module), a computed
 * right-hand side binds values only. A list right-hand side binds
 * positionally (no renaming - a list has no names to rename).
 */
/** The local names a destructuring pattern binds. */
export function destructureLocals(
	names: readonly DestructureName[],
): Token<"identifier">[] {
	return names.map((n) => n.localToken ?? n.nameToken);
}

export interface Destructure {
	type: "destructure";
	openingBraceToken: Token<"{">;
	names: DestructureName[];
	closingBraceToken: Token<"}">;
	operatorToken: Token<"=">;
	expression: Expression;
}

export interface Import {
	type: "import";
	importToken: Token<"import">;
	specToken: Token<"string">;
	/** `.import "m" name` binds the module's export dict; null = splat. */
	binding: Token<"identifier"> | null;
	/** `.import "m" { a, b: c }` - a *filtered* splat: only these exports
	 * enter the scope, under their local names, in every namespace (a name
	 * that is both a macro and a symbol brings both - the two can never
	 * interfere, and a rename renames both sides). */
	names?: DestructureName[];
	/** The pattern's braces, for diagnostics. */
	patternBraces?: readonly [Token<"{">, Token<"}">];
	/** `segment_map: { ... }` - instancing: the imported module (and its
	 * imports) collected under that segment map, as a distinct module. The
	 * value must be a literal (it's module identity, decided at load). */
	attributes: Attribute[];
}

export interface Export {
	type: "export";
	exportToken: Token<"export">;
	/** The exported definition; null for the name forms below. */
	content: StatementContent | null;
	/** `.export name` (export an existing definition) or `.export name:`
	 * (define a label here and export it). */
	nameToken?: Token<"identifier">;
	definesLabel?: boolean;
}

/**
 * `.test "name"[, static: 1]` ... `.endtest` - a test block: parsed, and
 * otherwise ignored by normal assembly (no expansion, no layout, no cost to
 * importers); `spasm test` builds each block as its own program with the
 * enclosing module's scope visible. `static: 1` means assemble and lay out
 * only, never run.
 */
export interface TestBlock {
	type: "test-block";
	testToken: Token<"test">;
	nameToken: Token<"string">;
	/** The `static:` argument, when given. */
	staticExpression?: Expression;
	/** The `cycles:` argument, when given: the run's cycle budget. */
	cyclesToken?: Token<"decimal">;
	body: Statement[];
	endtestToken: Token<"endtest">;
}

/** `.fixture` ... `.endfixture` - test-only shared content: stripped by
 * normal assembly, a reference-pulled `.group` in a test build. */
export interface FixtureBlock {
	type: "fixture-block";
	fixtureToken: Token<"fixture">;
	body: Statement[];
	endToken: Token<"endfixture">;
}

/** `.setup`/`.teardown` ... `.endsetup`/`.endteardown` - statements
 * spliced before/after every test body in the file. */
export interface HookBlock {
	type: "hook-block";
	keywordToken: Token<"setup" | "teardown">;
	body: Statement[];
	endToken: Token<"endsetup" | "endteardown">;
}

/** `.mock "spec", "replacement"` - in a test build, the module `spec`
 * resolves to is served by `replacement` (a specifier resolved from this
 * module) for every importer except the replacement itself. */
export interface MockDirective {
	type: "mock-directive";
	mockToken: Token<"mock">;
	specToken: Token<"string">;
	replacementToken: Token<"string">;
}

/** `.mock "spec"` ... `.endmock` - an inline mock module: the body is a
 * module of its own (scope, imports, exports), served by the test host
 * as the enclosing file with everything outside `[bodyStart, bodyEnd)`
 * blanked, so positions survive. */
export interface MockBlock {
	type: "mock-block";
	mockToken: Token<"mock">;
	specToken: Token<"string">;
	body: Statement[];
	endToken: Token<"endmock">;
	bodyStart: number;
	bodyEnd: number;
}

/** The statement contents only a test build keeps. */
export type TestContent =
	| TestBlock
	| FixtureBlock
	| HookBlock
	| MockDirective
	| MockBlock;

/** `.expect "text"` inside a test block: the next statement must produce a
 * diagnostic whose message contains `text`. */
export interface ExpectDirective {
	type: "expect-directive";
	keywordToken: Token<"expect">;
	message: Expression;
}

/** `.res count` reserves zeros; `.fill count, value` (same node, `fill`
 * present) writes `value` bytes instead. */
export interface Res {
	type: "res";
	resToken: Token<"res" | "fill">;
	count: Expression;
	fill?: Expression;
}

export interface SegmentShorthand {
	type: "segment-shorthand";
	keyword: Token<"code" | "rodata" | "data" | "bss" | "zeropage">;
}

/** A macro parameter; `.out` marks the outward channel (the caller's plain
 * identifier receives a definition made by the body). */
export interface MacroParam {
	/** The parameter's first token as written (`...`, `.kwonly`, `.out`, or
	 * the name) - where its leading trivia (doc comments) hangs. */
	leadingToken: Token;
	outToken: Token<"out"> | null;
	/** `.operand name`: an operand position - a bare all-literal integer
	 * argument is read as an address, the way an instruction reads its
	 * operand; everything else is taken as written. */
	operandToken?: Token<"operand">;
	/** `.var name`: the argument is the name of a settable symbol (a
	 * `.var`), bound by name - the body's `.set name = ...` writes the
	 * caller's variable and its reads see the current value. */
	varToken?: Token<"var">;
	nameToken: Token<"identifier">;
	/** `name: expr` - the parameter's contract, an expression with the
	 * macro's parameters in scope, checked per call (see ContractCheck).
	 * Inside it `=` is illegal (it starts the default) - equality is `==`. */
	contract?: Expression;
	/** `name = operand` - the default argument, definition-side (its free
	 * names resolve in the defining module). Trailing params only. */
	defaultOperand?: Operand;
	/** After the `...` marker: keyword-only. */
	keywordOnly?: true;
	/** `...name`: the spread parameter - the positional overflow, as a
	 * list (implicitly defaulting to an empty one). */
	spread?: true;
}

export interface Macro {
	type: "macro";
	macroToken: Token<"macro">;
	nameToken: Token<"identifier">;
	params: MacroParam[];
	/** The brackets of the parenthesized parameter-list form, when used. */
	parens?: readonly [Token<"(">, Token<")">];
	/** The newline ending the header line (the statement's own `newline` is
	 * the one after `.endmacro`). */
	headerNewline: Token<"newline">;
	body: Statement[];
}

interface SavedState {
	position: number;
	token: Token;
	lookahead: Token;
	depth: number;
	lastBinary: boolean;
	lastEndsOperand: boolean;
}

export type Expression =
	| ArgumentExpression
	| WithExpression
	| Token<"identifier">
	| Token<"string">
	| Token<"character">
	| Token<"*">
	| BuiltinReference
	| ValueLiteral
	| SpreadExpression
	| IntegerLiteral
	| GroupedExpression
	| WeakExpression
	| PrefixExpression
	| InfixExpression
	| MemberExpression
	| DictLiteral
	| CallExpression
	| SegmentExpression
	| PopExpression
	| BuiltinCall
	| OperandLiteral
	| NullLiteral
	| RtExpression
	| OuterExpression
	| RtChannelExpression
	| ConditionalExpression
	| ListLiteral
	| IndexExpression
	| TargetExpression;

/**
 * `.target::member` - the target bundle, readable from the language: `name`
 * (the identity - which machine), `cpu`, `encoding`. Static, so it works in
 * `.if` conditions and anywhere else, unlike the runtime-only `.rt::`.
 */
export interface TargetExpression {
	type: "target-expression";
	keywordToken: Token<"target">;
	colonColonToken: Token<"::">;
	member: Token<"identifier">;
}

/**
 * `{ 1, 2, 3 }` - a list literal: brace-enclosed *positional* entries (keyed
 * entries make a {@link DictLiteral}; mixing is an error; the empty `{}`
 * parses as an empty dictionary, the transparent empty both shapes accept).
 * Newlines separate entries like commas do, as in dictionaries.
 */
export interface ListLiteral {
	type: "list-literal";
	openingBraceToken: Token<"{">;
	items: [Expression, Token<",">?][];
	closingBraceToken: Token<"}">;
}

/**
 * `object[index]` - list indexing, a postfix tail chaining with `::` and
 * calls. A *leading* `[` in operand position is reserved for 65816 long
 * indirect addressing; brackets never start an expression (list literals are
 * braces) - the invariant that keeps spaced index tails unambiguous.
 */
export interface IndexExpression {
	type: "index-expression";
	object: Expression;
	openingBracketToken: Token<"[">;
	index: Expression;
	closingBracketToken: Token<"]">;
}

/**
 * `cond ? then : else` - the lazy conditional, the expression language's
 * lowest-precedence tier (below `||`), right-associative. Lazy: only the
 * taken branch evaluates, which is what lets a recursive expression macro
 * bottom out (`SUM(n) = n = 0 ? 0 : n + SUM(n-1)`).
 */
export interface ConditionalExpression {
	type: "conditional-expression";
	condition: Expression;
	questionToken: Token<"?">;
	thenExpression: Expression;
	colonToken: Token<":">;
	elseExpression: Expression;
}

/**
 * `.rt::name` - a live CPU register (`a/x/y/s/p/pc`) or flag
 * (`n/z/c/v/d/i`). A runtime term: legal only inside `.rt*` directives,
 * where it survives folding into the debug info; anywhere else the evaluator
 * rejects it. The member name is validated at fold time.
 */
export interface RtExpression {
	type: "rt-expression";
	/** `.cpu` (then `::member`), or the short form's `.a`/`.x`/`.y` token. */
	rtToken: Token<"rt" | "dot_register">;
	colonColonToken?: Token<"::">;
	member: Token<"identifier" | "a" | "x" | "y">;
}

/**
 * `.outer::name` (`levels` = 1), `.outer::.outer::name` (2), ... - `name` as
 * it reads that many `.scope` levels out from where it is written: past the
 * enclosing scope's members (which would otherwise shadow it), and, inside a
 * macro body, reaching the parameters and body locals. Lowered away by the
 * static scope passes; reaching the evaluator is an error.
 */
export interface OuterExpression {
	type: "outer-expression";
	outerToken: Token<"outer">;
	levels: number;
	name: Token<"identifier">;
}

/** Function application: `DOUBLE(2)`, `lib::DOUBLE(2)`. */
export interface CallExpression {
	type: "call-expression";
	callee: Expression;
	openingBracketToken: Token<"(">;
	args: Expression[];
	/** Per argument, its keyword (`name: value`) or undefined; absent when
	 * every argument is positional. */
	argNames?: (Token<"identifier"> | undefined)[];
	closingBracketToken: Token<")">;
}

export interface DictEntry {
	// Keys are ordinary identifiers - register names stay reserved here too,
	// because a future namespace-splat must be able to turn any key into a
	// bare symbol. Keys and scope names share one name grammar.
	key: Token<"identifier">;
	colonToken: Token<":">;
	value: Expression;
	commaToken?: Token<",">;
}

/**
 * `{ key: value, ... }` - a dictionary (namespace) literal. Only valid as the
 * whole right-hand side of a `=` definition; entries lower to qualified
 * symbols accessed with `::`.
 */
export interface DictLiteral {
	type: "dict-literal";
	openingBraceToken: Token<"{">;
	entries: DictEntry[];
	closingBraceToken: Token<"}">;
}

/** Dictionary access: `object::member`, e.g. `NOTES::C4` or nested paths. */
export interface MemberExpression {
	type: "member-expression";
	object: Expression;
	colonColonToken: Token<"::">;
	member: Token<"identifier">;
}

export type IntegerLiteral =
	| Token<"decimal">
	| Token<"hexadecimal">
	| Token<"binary">;

export interface GroupedExpression {
	type: "grouped-expression";
	openingBracketToken: Token<"(">;
	expression: Expression;
	closingBracketToken: Token<")">;
}

export interface PrefixExpression {
	type: "prefix-expression";
	operator: Token<"+" | "-" | "<" | ">" | "!" | "~">;
	expression: Expression;
}

/** `.weak sym`: the symbol's value if its group is live by other
 * references, else `.null`; never a reference that pulls. */
/**
 * `...expr` in an argument list - a spread: a list's elements join the
 * positionals, a dictionary's entries the keywords, as if written out. Only
 * legal as a whole argument (a call's, a builtin's, a macro call's operand);
 * evaluated anywhere else it is an error.
 */
export interface SpreadExpression {
	type: "spread-expression";
	spreadToken: Token<"...">;
	expression: Expression;
}

export interface WeakExpression {
	type: "weak-expression";
	weakToken: Token<"weak">;
	/** A symbol path (identifier or `::` member expression). */
	expression: Expression;
}

export interface InfixExpression {
	type: "infix-expression";
	left: Expression;
	operator: Token<
		| "*"
		| "/"
		| "%"
		| "^"
		| "&"
		| "<<"
		| ">>"
		| "+"
		| "-"
		| "+&"
		| "-&"
		| "|"
		| "="
		| "!="
		| "<"
		| ">"
		| "<="
		| ">="
		| "||"
		| "&&"
	>;
	right: Expression;
}
