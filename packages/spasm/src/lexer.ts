export class Lexer {
	constructor(source: string) {
		this.#source = source;
	}

	next(): Token {
		const rest = this.#source.slice(this.position);
		const match = rest.match(BIG_REGEX);

		if (!match) {
			const start = this.position;

			// Consume
			this.position++;

			return {
				type: "invalid",
				text: this.#source.slice(start, this.position),
				start,
				end: this.position,
			};
		}

		for (let i = 1; i < match.length; i++) {
			const text = match[i];

			if (text !== undefined) {
				const type = REGEXES[i - 1]![1];
				const start = this.position;
				const end = this.position + text.length;
				this.position = end;

				return { type, text, start, end } as Token;
			}
		}

		throw new Error("Unreachable");
	}

	position = 0;

	#source: string;
}

export const DOT_KEYWORDS = [
	"byte",
	"org",
	"word",
	"segment",
	"define_segment",
	"emit",
	"emplace",
	"discard",
	"import",
	"export",
	"out",
	"kwonly",
	"res",
	"code",
	"rodata",
	"data",
	"bss",
	"zeropage",
	"macro",
	"endmacro",
	"push",
	"pop",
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
	"zeropage",
	"absolute",
	"int",
	"sizeof",
	"attributes",
	"is_dictionary",
	"is_list",
	"is_function",
	"is_operand",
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
	"operand_value",
	"addressing_mode_name",
	"null",
	"is_null",
	"expect",
	"claim",
	"unique",
	"is_unique",
	"name_of",
	"is_one_of",
	"test",
	"endtest",
	"fixture",
	"endfixture",
	"setup",
	"endsetup",
	"teardown",
	"endteardown",
	"mock",
	"endmock",
	"if",
	"elseif",
	"else",
	"endif",
	"for",
	"endfor",
	"repeat",
	"endrepeat",
	"scope",
	"endscope",
	"addr",
	"zpaddr",
	"rtsaddr",
	"error",
	"warning",
	"fill",
	"assert",
	"var",
	"set",
	"reference",
	"ignore",
	"group",
	"endgroup",
	"library",
	"weak",
	"operand",
	"segment_map",
	"emit_load",
	"emplace_run",
	"rttrace",
	"rtassert",
	"rtchannel",
	"rtmark",
	"rt_byte",
	"rt_word",
	"rt_int",
	"rt_uint",
	"rt_bytes",
	"rt_text",
	"rt",
	"target",
	"outer",
] as const;

const REGISTER_NAMES = ["a", "x", "y"] as const;

// Helper to turn "byte" into "[bB][yY][tT][eE]"
function ignoreCaseSource(str: string) {
	return str
		.split("")
		.map((char) =>
			/[a-z]/i.test(char)
				? `[${char.toLowerCase()}${char.toUpperCase()}]`
				: char,
		)
		.join("");
}

const REGEXES = [
	// Delimiters
	[/$/, "eof"],
	[/\n|\r\n?/, "newline"],

	// Whitespaces. A backslash before the line break is a line continuation:
	// the whole sequence (trailing blanks and a trailing comment allowed) is
	// trivia, so the newline never reaches the parser.
	[/[ \t]+/, "whitespace"],
	[/\\[ \t]*(?:;[^\n\r]*)?(?:\n|\r\n?)/, "whitespace"],
	[/;[^\n\r]*/, "comment"],

	// `...` - the keyword-only marker in parameter lists (and, one day, the
	// spread). Before the keywords, which start with a single dot.
	[/\.\.\./, "..."],

	// Keywords
	...DOT_KEYWORDS.map(
		(keyword) =>
			[
				new RegExp(`\\.${ignoreCaseSource(keyword)}(?![a-zA-Z_0-9])`),
				keyword,
			] as const,
	),

	// `.a`/`.x`/`.y`: the registers as run-time values (sugar for
	// `.rt::a` ...). Bare `a`/`x`/`y` stay operand syntax only.
	[/\.[aAxXyY](?![a-zA-Z_0-9])/, "dot_register"],
	[/\.[a-zA-Z_][a-zA-Z_0-9]*/, "invalid:keyword"],

	...REGISTER_NAMES.map(
		(keyword) =>
			[
				new RegExp(`${ignoreCaseSource(keyword)}(?![a-zA-Z_0-9])`),
				keyword,
			] as const,
	),
	// A leading `@` marks a local label (`@loop`), scoped to the enclosing
	// non-local label. It's only ever leading: the qualified forms the local
	// -label and macro-hygiene passes synthesize (`owner@name`, `name@3`) are
	// deliberately unspellable.
	// A local label may be all digits after the `@` (`@1`).
	[/@?[a-zA-Z_][a-zA-Z_0-9]*|@[0-9][a-zA-Z_0-9]*/, "identifier"],

	// Numeric literals. `%` hugging a binary digit is a binary literal, so the
	// modulo operator needs a space before a right operand starting with 0 or 1
	// (`a % 1`, not `a%1`) - the ca65 tension, resolved the same way.
	[/[0-9_]+/, "decimal"],
	[/\$[0-9_A-Fa-f]+/, "hexadecimal"],
	[/%[01_]+/, "binary"],

	// String literals (single-line: a raw line break ends recovery here)
	[/"(?:[^"\r\n\\]|\\.)*"/, "string"],
	[/"(?:[^"\r\n\\]|\\.)*/, "invalid:string"],

	// Character literals (single-line)
	[/'(?:[^'\r\n\\]|\\.)*'/, "character"],
	[/'(?:[^'\r\n\\]|\\.)*/, "invalid:character"],

	// Multi character punctuation (must precede its single-character prefixes).
	// Note `<<` vs `< <`: the shift lexes greedily, so comparing against a
	// low byte (`a < <b`) needs the space - same tension as ca65.
	[/\|\|/, "||"],
	[/&&/, "&&"],
	[/!=/, "!="],
	// `==` and `<>` are aliases of `=` and `!=` in comparisons (the parser
	// normalizes them); `==` is never an assignment.
	[/==/, "=="],
	[/<>/, "<>"],
	[/:=/, ":="],
	[/::/, "::"],
	[/<</, "<<"],
	[/>>/, ">>"],
	// `+&`/`-&`: add/subtract, then mask to the address's width - the
	// wrapping forms of address arithmetic. `&` is never a prefix operator,
	// so nothing that parses today changes meaning.
	[/\+&/, "+&"],
	[/-&/, "-&"],
	[/<=/, "<="],
	[/>=/, ">="],

	// Single character punctuation. (If `?=` import defaults ever land, that
	// token must be added above this line - greedy, like `::` before `:`.)
	[/\?/, "?"],
	[/#/, "#"],
	[/\(/, "("],
	[/\)/, ")"],
	[/\[/, "["],
	[/\]/, "]"],
	[/\{/, "{"],
	[/\}/, "}"],
	[/,/, ","],

	[/:/, ":"],
	[/=/, "="],

	[/!/, "!"],
	[/~/, "~"],
	[/</, "<"],
	[/>/, ">"],
	[/\+/, "+"],
	[/-/, "-"],
	[/\*/, "*"],
	[/\//, "/"],
	[/%/, "%"],
	[/\^/, "^"],
	[/&/, "&"],
	[/\|/, "|"],
] as const;

const BIG_REGEX = new RegExp(
	REGEXES.map(([regex]) => {
		const source = typeof regex === "string" ? regex : regex.source;
		return "(^(?:" + source + "))";
	}).join("|"),
);

export type TokenType = (typeof REGEXES)[number][1] | "invalid";

export type Token<T extends TokenType = TokenType> = Distribute<T>;

interface TypedToken<T extends TokenType = TokenType> {
	type: T;
	text: string;
	start: number;
	end: number;
	before?: Array<SkippedToken>;
	after?: Array<SkippedToken>;
	/**
	 * The module id an identifier lexically binds to. Macro expansion stamps
	 * this on the free identifiers of an expanded body (hygiene: they resolve
	 * where the macro was defined, not where it was called), and on `.if`/
	 * `.error` keywords (so keyword-spanned diagnostics attribute to the
	 * macro's file). Absent everywhere else - an unstamped identifier binds to
	 * its containing module.
	 */
	origin?: string;
	/**
	 * For a token spliced as a macro argument: where the value was written at
	 * each substitution hop, outermost first - the param occurrence the
	 * argument replaced, per expansion level. Carried on the expression's
	 * anchor token; expansion-path diagnostics walk it.
	 */
	substitutedAt?: readonly SubstitutionSite[];
	/**
	 * For a `*` written inside a macro-call argument: the id of the
	 * expansion it was passed to. It then means the location counter *at
	 * the call* (what the caller meant), not at each body statement the
	 * argument is spliced into. Set once, by the outermost call that took
	 * the argument; forwarding through inner calls keeps it.
	 */
	anchor?: number;
	/**
	 * For an identifier whose binding is already decided - a spliced macro
	 * argument (it means what it meant where the caller wrote it) or a name
	 * lowered from `.outer::` (it names a level the surrounding scopes must
	 * not re-capture). The scope-qualification renames leave it alone.
	 */
	fixed?: true;
	/**
	 * For an identifier that was written as a local label (`@name`), however
	 * it has been qualified or renamed since. Local labels don't end another
	 * label's automatic-size run.
	 */
	local?: true;
}

/** One argument-splice site: the param occurrence replaced, in `file`. */
export interface SubstitutionSite {
	file: string;
	start: number;
	end: number;
}

/** Trivia attached to the surrounding tokens: blanks, comments, and the
 * newlines automatic line continuation turned into blanks. */
export type SkippedToken = Token<"whitespace" | "comment" | "newline">;

type Distribute<T> = T extends TokenType ? TypedToken<T> : never;
