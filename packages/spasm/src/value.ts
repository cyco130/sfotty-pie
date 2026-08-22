import type { DebugOp } from "./debug-info.ts";
import type { Expression } from "./parser.ts";

/**
 * An expression macro: a function-valued symbol (`DOUBLE(x) = 2 * x`). The
 * only operations are application (`DOUBLE(2)`) and assignment aliasing
 * (`D = DOUBLE`). The value is interned per definition site so it stays
 * identity-stable across passes (the fixpoint compares values with `!==`).
 */
/**
 * A function value: an expression macro (`F(v) = ...`), or a builtin
 * referenced bare (`my_str = .str`) - both apply with `(...)`, both are
 * `.is_function`, both pass to `.map` and friends. A builtin carries only
 * its name; its parameters and behavior are the builtin's own.
 */
export type FunctionValue = UserFunctionValue | BuiltinFunctionValue;

export interface BuiltinFunctionValue {
	type: "function";
	builtin: string;
	params?: undefined;
}

export interface UserFunctionValue {
	type: "function";
	builtin?: undefined;
	params: readonly string[];
	/** Per-param default expressions (trailing only); `undefined` = required.
	 * Evaluated in the defining module's scope, like the body. */
	defaults: readonly (Expression | undefined)[];
	/** Per-param: keyword-only (after the `...` marker). */
	keywordOnly: readonly boolean[];
	/** Per-param: the spread parameter (`...name`). */
	spread: readonly boolean[];
	/** Per-param: `.operand` - an operand position: a bare all-literal
	 * integer argument is promoted to an address. */
	operand: readonly boolean[];
	body: Expression;
	/** Per-param contracts (see the manual, "Parameter contracts"): the
	 * expression (bare-name sugar applied), checked per application before
	 * the body evaluates; `text` is the contract as written, applied form. */
	contracts?: readonly (
		| { expression: Expression; text?: string }
		| undefined
	)[];
	/** The module the body's free names resolve in (lexical hygiene). */
	moduleId: string;
}

/**
 * A dictionary (`N = { A: 1, B: 2 }`): an immutable, statically-keyed record,
 * accessed with `::`. Entries are held inline rather than lowered into the
 * symbol table, so a dictionary is an ordinary value - it can be aliased
 * (`M = N`), and the list type sits in the union beside it.
 *
 * An entry is `undefined` while unresolved, so a dictionary with a forward
 * reference in it is still a value; the fixpoint settles the entry. That means
 * a dictionary carries state between passes, so it takes part in convergence
 * detection (see `isEqual`).
 */
export interface DictValue {
	type: "dict";
	entries: ReadonlyMap<string, Value | undefined>;
}

/**
 * A list (`T = { 1, 2, 3 }` - positional entries make a list, keyed entries a
 * dictionary): an immutable sequence, read with postfix indexing (`T[i]`).
 * Entries hold `undefined` while unresolved, like a dictionary's, so a list
 * is an aggregate and takes part in convergence. The empty `{}` is a single
 * transparent value satisfying both aggregate shapes - it evaluates as an
 * empty dictionary, every list operation accepts it as the empty list, and
 * `isEqual` treats the two empties as the same value.
 */
export interface ListValue {
	type: "list";
	entries: readonly (Value | undefined)[];
}

/**
 * An address (`start:`, `X := $0600`, `.addr($0600)`): a *place*, distinct
 * from the integers that merely measure. Unsigned within its space,
 * construction asserts the range and `+`/`-` wrap within it (hardware-true:
 * zeropage-indexed addressing wraps in page zero, the bus wraps at 64K).
 * `<`/`>` extract bytes as integers; other arithmetic must lower explicitly
 * with `.int()`. The attribute set is deliberately open - `meta:`
 * (user-defined) is reserved to join the five below later; `.attributes(x)`
 * reads them all as a dictionary.
 */
export interface AddressValue {
	type: "address";
	/** The location, always within `[0, 256^addrsize)` (the target CPU's
	 * space when unmarked). */
	base: bigint;
	/** Object extent in bytes; null = unknown (`size: .null` - a place whose
	 * contents' shape isn't known, like an OS vector). */
	size: bigint | null;
	/** Encoding width (1 zeropage, 2 absolute, 3 far); null = unmarked,
	 * resolve by range (by region, once regions land). */
	addrsize: 1 | 2 | 3 | null;
	/** Address space: an integer ID telling apart same-base places behind a
	 * banking window (encoding ignores it - the CPU sees the base; it is a
	 * static-reasoning tag). 0 = the conventional space; null = unknown, a
	 * wildcard compatible with any space (like `size: .null`). Not "bank":
	 * the 65816's bank byte is part of `base`. Segments carry the tag and
	 * their labels (and `*`) inherit it. */
	addrspace: bigint | null;
	/** Whether the place may be read (1) or not (0 - a write-only hardware
	 * register); null = unknown, treated as allowed. Default 1; segments
	 * carry it and their labels inherit. */
	readable: 0 | 1 | null;
	/** Whether the place may be written (1) or not (0 - ROM, a read-only
	 * register); null = unknown, treated as allowed. Default 1. */
	writable: 0 | 1 | null;
}

/**
 * The null value (`.null`): definite absence, as a first-class value - the
 * idiomatic optional-argument sentinel (`target = .null` default,
 * `.if target = .null` test). Distinct from `undefined`, which means "not
 * resolved yet" and defers: null is fully resolved and answers. A singleton,
 * so identity comparison suffices.
 */
export interface NullValue {
	type: "null";
}

export const NULL: NullValue = { type: "null" };

/**
 * An operand's shape, in the constructor-prefix spelling. The word order of
 * the indirect pair encodes the operation order: `x_indexed_indirect` indexes
 * then dereferences (`(v,x)`); `indirect_y_indexed` dereferences then indexes
 * (`(v),y`).
 */
export type OperandShape =
	| "a"
	| "immediate"
	| "x_indexed"
	| "y_indexed"
	| "indirect"
	| "x_indexed_indirect"
	| "indirect_y_indexed";

/**
 * An operand value: a shaped instruction operand as a first-class value,
 * made by a constructor builtin (`.immediate_operand(3)`) or by passing a
 * shaped argument to a macro. Register shapes wrap nothing; the rest hold
 * their expression's value (`undefined` while unresolved, like a dictionary
 * entry). In operand position the value *becomes* that operand
 * (`lda .immediate_operand(3)` is `lda #3`); in expressions it can be
 * stored, compared, and introspected, but not used in arithmetic or as data.
 * A *simple* operand has no value of this type - a plain value already is
 * one, which is why there is no constructor for it.
 */
export interface OperandValue {
	type: "operand";
	shape: OperandShape;
	value?: Value | undefined;
}

/**
 * A resolved compile-time value: integers (`bigint`, so width is never the
 * limit), strings, functions (expression macros), dictionaries, and lists.
 * The typed-value system grows this union additively.
 */
/**
 * A run-time expression: a value that *is* its expression tree over the
 * run-time leaves - the CPU registers and flags (`.a`, `.x`, `.rt::z`),
 * memory reads (`.rt::byte`, `.rt::word`). Arithmetic, comparison, and the
 * conditional on one build a bigger tree instead of a number; it can be
 * stored, passed, and compared structurally, and only `.rttrace`/
 * `.rtassert` consume it (serialized into the debug sidecar, evaluated by
 * the emulator). Every assembly-time consumer rejects it through
 * `asNumber`. The tree is the sidecar's own form (see `DebugExpr`).
 */
export interface RuntimeValue {
	type: "runtime";
	tree: DebugOp;
	/** A run-time *string* - `.str`/`.hex` of a run-time number: the host
	 * formats it when the record fires. An item only: not a number, not
	 * joinable with `+`. */
	text?: true;
	/** A run-time *blob* - `.rt::bytes`/`.rt::text` of memory: bytes read
	 * when the record fires. An item (a hex block / quoted text), a mark's
	 * value, an operand of `==`/`!=` (against another blob, a byte list, or
	 * a string), or `.crc32`/`.sum`'s argument - never a number. */
	blob?: "bytes" | "text";
}

/**
 * A unique value (`.unique("x")`): equal only to itself. Its identity is its
 * *site* - the `.unique` occurrence (module and span, plus the expansion it
 * was cloned into, inside a macro body) - so every pass yields the same
 * value for the same occurrence, which the fixpoint needs, and two
 * occurrences are two values. `name` is for diagnostics only. Usable as a
 * value anywhere (stored, passed, compared); not as data, an operand, or in
 * arithmetic. Typo-safe enums, register names, dictionary brands.
 */
export interface UniqueValue {
	type: "unique";
	id: string;
	name: string;
}

export type Value =
	| bigint
	| string
	| FunctionValue
	| DictValue
	| ListValue
	| OperandValue
	| AddressValue
	| RuntimeValue
	| UniqueValue
	| NullValue;

/**
 * Value equality, as the fixpoint needs it: "would the next pass see the same
 * thing?"
 *
 * Numbers and strings compare by value and functions by identity (they're
 * interned per definition site, and comparing bodies would be pointless work).
 * Dictionaries compare structurally and **order-insensitively** - a dictionary
 * is a record, so its identity is its contents, not the order they were
 * written in. Lists compare structurally and **order-sensitively** - a
 * sequence's identity includes position. Recursion is bounded because
 * aggregate construction caps nesting depth.
 */
export function isEqual(a: Value | undefined, b: Value | undefined): boolean {
	if (a === b) return true; // covers bigint, string, and function identity
	if (a === undefined || b === undefined) return false;
	if (typeof a !== "object" || typeof b !== "object") return false;
	if (a.type === "operand" && b.type === "operand") {
		return a.shape === b.shape && isEqual(a.value, b.value);
	}
	if (a.type === "null" && b.type === "null") return true;
	if (a.type === "runtime" && b.type === "runtime") {
		return JSON.stringify(a.tree) === JSON.stringify(b.tree);
	}
	if (a.type === "unique" && b.type === "unique") return a.id === b.id;
	// Full structural equality - the fixpoint's question is "would the next
	// pass see the same thing?", attributes included. The `=` *operator*
	// compares (space, base) only (same place); that lives in the evaluator.
	if (a.type === "address" && b.type === "address") {
		return (
			a.base === b.base &&
			a.size === b.size &&
			a.addrsize === b.addrsize &&
			a.addrspace === b.addrspace &&
			a.readable === b.readable &&
			a.writable === b.writable
		);
	}
	if (a.type === "list" && b.type === "list") {
		if (a.entries.length !== b.entries.length) return false;
		return a.entries.every((entry, i) => isEqual(entry, b.entries[i]));
	}
	// The transparent empty: `{}` satisfies both aggregate shapes, so the
	// empty dictionary and the empty list are the same value.
	if (a.type === "list" || b.type === "list") {
		const list = a.type === "list" ? a : (b as ListValue);
		const other = a.type === "list" ? b : a;
		return (
			list.entries.length === 0 &&
			other.type === "dict" &&
			other.entries.size === 0
		);
	}
	if (a.type !== "dict" || b.type !== "dict") return false;
	if (a.entries.size !== b.entries.size) return false;
	for (const [key, value] of a.entries) {
		if (!b.entries.has(key)) return false;
		if (!isEqual(value, b.entries.get(key))) return false;
	}
	return true;
}

const ESCAPES: Record<string, string> = {
	"\\": "\\",
	'"': '"',
	"'": "'",
	n: "\n",
	t: "\t",
	r: "\r",
	"0": "\0",
};

/**
 * Decode a string/character literal's raw text (surrounding quotes included)
 * into its value, calling `onBadEscape` for each unrecognized `\x` (which is
 * then kept verbatim). The full escape/encoding policy (ATASCII, screen codes)
 * is still TODO; this is the minimal C-style set.
 */
export function decodeStringLiteral(
	raw: string,
	onBadEscape: (escape: string) => void,
): string {
	const body = raw.slice(1, -1);
	let result = "";
	for (let i = 0; i < body.length; i++) {
		const char = body[i]!;
		if (char !== "\\") {
			result += char;
			continue;
		}
		// The lexer guarantees a character follows every backslash.
		const escaped = body[++i]!;
		const mapped = ESCAPES[escaped];
		if (mapped === undefined) {
			onBadEscape(escaped);
			result += escaped;
		} else {
			result += mapped;
		}
	}
	return result;
}
