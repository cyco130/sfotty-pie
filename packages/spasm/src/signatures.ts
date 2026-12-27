// The signature registry: what every directive and builtin is called with,
// and a line of documentation - one backbone for validation (attribute
// tails take exactly the registry's keywords), the language server
// (completion of keyword tails, hover on a `.keyword`), and the manual's
// directive table. Statement macros and expression macros carry the same
// shape on their definitions; builtins join the value world in time.
//
// Grammar note: a directive's *syntax* is still the parser's - `.for x :
// list` and `.set x = v` aren't calls - so a signature here describes the
// argument slots as the one binding rule sees them: positionals, then
// keywords (`.kwonly` before the keyword-only ones), each with an optional
// default and a type hint for tooling.

/** A parameter of a directive or builtin, as tooling sees it. */
export interface ParamSpec {
	name: string;
	/** After the `.kwonly` marker: given as `name: value` only. */
	keywordOnly?: true;
	/** The default, as source text; absent = required. */
	default?: string;
	/** A type hint for completion/hover (`"string"`, `"integer"`,
	 * `"address"`, `"segment"`, `"list"`, `"dictionary"`, `"expression"`,
	 * `"operand"`, `"symbol"`, `"items"`, `"any"`). */
	type?: string;
	/** Markdown; for a user macro/function, its doc comment lines joined. */
	doc?: string;
	/** A user parameter's contract, as source text (`fits::lda`). */
	contract?: string;
	/** `...name`: the spread parameter. */
	spread?: true;
	/** `.out name`: a macro's output parameter. */
	out?: true;
}

export interface SignatureSpec {
	/** The dotted name, without the dot - or the user macro/function's name. */
	name: string;
	/** How the name is shown when it differs from `.name` (`.rt::byte` for
	 * the internal `rt_byte`). */
	display?: string;
	/** `macro`: a user statement macro; `function`: a user expression macro. */
	kind: "directive" | "builtin" | "block" | "form" | "macro" | "function";
	params: readonly ParamSpec[];
	/** One line - a user definition's doc summary (empty when undocumented). */
	doc: string;
	/** For an expression form: what it evaluates to. */
	returns?: string;
	/** A user definition's doc body: the paragraphs after the summary. */
	body?: readonly string[];
	/** A user definition's `@key:` doc sections. */
	sections?: readonly { key: string; lines: string[] }[];
}

const p = (
	name: string,
	type: string,
	doc?: string,
	extra: Partial<ParamSpec> = {},
): ParamSpec => ({ name, type, ...(doc && { doc }), ...extra });
const kw = (
	name: string,
	type: string,
	def: string,
	doc?: string,
): ParamSpec => ({
	name,
	type,
	default: def,
	keywordOnly: true,
	...(doc && { doc }),
});
const opt = (
	name: string,
	type: string,
	def: string,
	doc?: string,
): ParamSpec => ({ name, type, default: def, ...(doc && { doc }) });

/** The address attributes: `.addr(base, ...)`, the `:=` tail. */
export const ADDRESS_ATTRIBUTE_PARAMS: readonly ParamSpec[] = [
	// `size` is positional-capable: `BUF := $600, 128` is the common form.
	opt(
		"size",
		"integer",
		"1",
		"object extent in bytes; `.null` = unknown (a copied address keeps its own)",
	),
	kw(
		"addrsize",
		"integer",
		".null",
		"encoding width: 1 (zeropage), 2 (absolute), 3 (far); `.null` = by range",
	),
	kw("addrspace", "integer", "0", "address space id (`.null` = unknown)"),
	kw("readable", "integer", "1", "access flag (0/1, `.null` = unknown)"),
	kw("writable", "integer", "1", "access flag (0/1, `.null` = unknown)"),
];

/** The segment attributes: `.define_segment "X", ...`. */
export const SEGMENT_ATTRIBUTE_PARAMS: readonly ParamSpec[] = [
	kw(
		"addrspace",
		"integer",
		"0",
		"the segment's address space; labels inherit it",
	),
	kw("readable", "integer", "1", "access flag, inherited by labels"),
	kw("writable", "integer", "1", "access flag, inherited by labels (0 = ROM)"),
	kw(
		"addrsize",
		"integer",
		"2",
		"1: must render inside zero page; 2: absolute",
	),
];

const SPECS: SignatureSpec[] = [
	// Data and layout
	{
		name: "byte",
		kind: "directive",
		params: [p("items", "items", "integers, strings, lists (splatted)")],
		doc: "Emit bytes.",
	},
	{
		name: "word",
		kind: "directive",
		params: [p("items", "items")],
		doc: "Emit 16-bit little-endian words.",
	},
	{
		name: "addr",
		kind: "directive",
		params: [p("items", "items", "addresses (a literal adopts)")],
		doc: "Emit 16-bit addresses (typed: integers other than literals are errors). In expression position `.addr(x)` is the address constructor.",
	},
	{
		name: "zpaddr",
		kind: "directive",
		params: [p("items", "items")],
		doc: "Emit 8-bit zero-page addresses.",
	},
	{
		name: "rtsaddr",
		kind: "directive",
		params: [p("items", "items")],
		doc: "Emit addresses minus one (RTS-trick tables).",
	},
	{
		name: "res",
		kind: "directive",
		params: [p("count", "integer", "evaluated at the reservation's address")],
		doc: "Reserve `count` zero bytes (allowed in emplaced segments).",
	},
	{
		name: "fill",
		kind: "directive",
		params: [p("count", "integer"), p("value", "integer", "a byte, -128..255")],
		doc: "Emit `count` copies of `value` (data: not in emplaced segments).",
	},
	{
		name: "org",
		kind: "directive",
		params: [p("address", "address")],
		doc: "Set the location counter (the run address); writes nothing.",
	},
	{
		name: "segment",
		kind: "directive",
		params: [
			p("name", "segment", "a string expression, through the segment maps"),
		],
		doc: "Switch the current segment (statement); `.segment()` / `.segment(name)` in expressions.",
	},
	{
		name: "code",
		kind: "directive",
		params: [],
		doc: 'Switch to segment "CODE".',
	},
	{
		name: "rodata",
		kind: "directive",
		params: [],
		doc: 'Switch to segment "RODATA".',
	},
	{
		name: "data",
		kind: "directive",
		params: [],
		doc: 'Switch to segment "DATA".',
	},
	{
		name: "bss",
		kind: "directive",
		params: [],
		doc: 'Switch to segment "BSS".',
	},
	{
		name: "zeropage",
		kind: "directive",
		params: [],
		doc: 'Switch to segment "ZEROPAGE".',
	},
	{
		name: "define_segment",
		kind: "directive",
		params: [p("name", "string"), ...SEGMENT_ATTRIBUTE_PARAMS],
		doc: "Declare a segment (with inheritable attributes) without switching to it.",
	},
	{
		name: "emit",
		kind: "directive",
		params: [p("name", "segment")],
		doc: "Place a segment's bytes here (load and run address).",
	},
	{
		name: "emplace",
		kind: "directive",
		params: [p("name", "segment")],
		doc: "Reserve a segment's size here (run address; no bytes).",
	},
	{
		name: "emit_load",
		kind: "directive",
		params: [p("name", "segment")],
		doc: "Place a segment's bytes here (load address only; labels bind at its `.emplace_run`).",
	},
	{
		name: "emplace_run",
		kind: "directive",
		params: [p("name", "segment")],
		doc: "The run address of a segment whose bytes an `.emit_load` places elsewhere.",
	},
	{
		name: "discard",
		kind: "directive",
		params: [p("name", "segment")],
		doc: "Never place a segment; content in it is dead.",
	},
	{
		name: "segment_map",
		kind: "directive",
		params: [
			p("map", "dictionary", "logical name -> real name; `.null` clears"),
		],
		doc: "Lexical segment map: names this text uses translate through it.",
	},
	{
		name: "push",
		kind: "directive",
		params: [p("value", "any")],
		doc: "Push a value onto the module's value stack (`.pop()` takes it back).",
	},
	// Symbols and modules
	{
		name: "var",
		kind: "directive",
		params: [p("name", "symbol"), p("value", "expression")],
		doc: "Define a settable symbol (`.set` changes it).",
	},
	{
		name: "set",
		kind: "directive",
		params: [p("name", "symbol"), p("value", "expression")],
		doc: "Change a settable symbol.",
	},
	{
		name: "import",
		kind: "directive",
		params: [
			p("specifier", "string", "relative path or bare library name"),
			kw(
				"segment_map",
				"dictionary",
				".null",
				"instance the module under this map (a literal or a load-time expression)",
			),
		],
		doc: 'Import a module: `.import "m"` (splat), `.import "m" name` (namespaced), `.import "m" { a, b }` (named exports only).',
	},
	{
		name: "export",
		kind: "directive",
		params: [
			p(
				"definition",
				"any",
				"a definition, `name`, `name:`, `.macro`, `.var`, `.scope`, `.import`",
			),
		],
		doc: "Publish a symbol, label, macro, or re-export.",
	},
	{
		name: "reference",
		kind: "directive",
		params: [p("symbols", "symbol", "one or more")],
		doc: "Force a use of symbols (pulls their groups into layout).",
	},
	{
		name: "ignore",
		kind: "directive",
		params: [p("symbols", "symbol", "one or more")],
		doc: "Silence the unused-symbol warning for these names.",
	},
	{
		name: "weak",
		kind: "form",
		params: [p("symbol", "symbol")],
		doc: "Weak reference: the symbol's value if its group is live by other references, else `.null` (expression prefix form).",
	},
	{
		name: "operand",
		kind: "form",
		params: [p("operand", "operand")],
		doc: "An operand in expression position, by the operand parser: `.operand(#1)`, `.operand(($80))`, `.operand(table,x)`.",
	},
	{
		name: "library",
		kind: "directive",
		params: [],
		doc: "The module lays out nothing at its root and imports no module that does.",
	},
	{
		name: "group",
		kind: "block",
		params: [],
		doc: "Open a group: content laid out only when something references it (`.endgroup` closes).",
	},
	{ name: "endgroup", kind: "block", params: [], doc: "Close a `.group`." },
	{
		name: "test",
		kind: "block",
		params: [
			p("name", "string"),
			kw("static", "integer", "0", "1: assemble and lay out only, never run"),
			kw(
				"cycles",
				"integer",
				"the runner's --max-cycles",
				"the run's cycle budget - a decimal literal",
			),
		],
		doc: 'Open a test block (`.endtest` closes): ignored by normal assembly, built and run as its own program by `spasm test`, with the module\'s scope visible. Inside, `.expect "text"` before a statement requires that statement to raise a diagnostic containing the text; `rts` from the body passes, a failed `.rtassert` or a crash fails.',
	},
	{ name: "endtest", kind: "block", params: [], doc: "Close a `.test` block." },
	{
		name: "fixture",
		kind: "block",
		params: [],
		doc: "Open a fixture (`.endfixture` closes): test-only shared content - fakes, buffers, helpers - stripped by normal assembly and a reference-pulled `.group` in every test build of the file.",
	},
	{ name: "endfixture", kind: "block", params: [], doc: "Close a `.fixture`." },
	{
		name: "setup",
		kind: "block",
		params: [],
		doc: "Open a setup block (`.endsetup` closes): statements run before every test body in the file.",
	},
	{ name: "endsetup", kind: "block", params: [], doc: "Close a `.setup`." },
	{
		name: "teardown",
		kind: "block",
		params: [],
		doc: "Open a teardown block (`.endteardown` closes): statements run after every test body in the file, before its `rts`.",
	},
	{
		name: "endteardown",
		kind: "block",
		params: [],
		doc: "Close a `.teardown`.",
	},
	{
		name: "mock",
		kind: "block",
		params: [
			p("spec", "string", "the module to replace, as an import specifier"),
			opt(
				"replacement",
				"string",
				"inline",
				"a specifier for the fake; absent: the block up to `.endmock` is the fake module",
			),
		],
		doc: 'A module mock for test builds: every importer of `spec` (except the fake itself, so a fake can import and re-export the real one) gets the replacement. `.mock "spec", "./fake.spasm"` names a file; `.mock "spec"` ... `.endmock` holds the fake inline - a module of its own. At a file\'s root it applies to every test in the file; inside a `.test` to that test only, overriding a root mock of the same spec.',
	},
	{
		name: "endmock",
		kind: "block",
		params: [],
		doc: "Close an inline `.mock`.",
	},
	{
		name: "scope",
		kind: "block",
		params: [p("name", "symbol")],
		doc: "Open a named scope (a little module: dictionary + macro namespace); `.endscope` closes.",
	},
	{ name: "endscope", kind: "block", params: [], doc: "Close a `.scope`." },
	// Macros
	{
		name: "macro",
		kind: "block",
		params: [
			p("name", "symbol"),
			p(
				"params",
				"any",
				"parameters: `name`, `name = default`, `.out name`, `.kwonly name` (this and the rest keyword-only), `...name` (the positional overflow, as a list)",
			),
		],
		doc: "Define a statement macro (`.endmacro` closes); called like an instruction with keyword arguments allowed.",
	},
	{ name: "endmacro", kind: "block", params: [], doc: "Close a `.macro`." },
	{
		name: "out",
		kind: "form",
		params: [],
		doc: "In a macro parameter list: the parameter names a symbol the body defines for the caller.",
	},
	{
		name: "kwonly",
		kind: "form",
		params: [],
		doc: "In a parameter list (macro or expression macro): this parameter and every one after it are keyword-only.",
	},
	// Conditionals and loops
	{
		name: "if",
		kind: "block",
		params: [p("condition", "expression")],
		doc: "Conditional assembly, re-decided each pass; arms are emit-only. `.elseif`/`.else`/`.endif`.",
	},
	{
		name: "elseif",
		kind: "block",
		params: [p("condition", "expression")],
		doc: "Another arm of an `.if`.",
	},
	{
		name: "else",
		kind: "block",
		params: [],
		doc: "The final arm of an `.if`.",
	},
	{ name: "endif", kind: "block", params: [], doc: "Close an `.if`." },
	{
		name: "for",
		kind: "block",
		params: [p("name", "symbol"), p("list", "list", "`.for name : list`")],
		doc: "Iterate a body over a list's elements (`.endfor` closes).",
	},
	{ name: "endfor", kind: "block", params: [], doc: "Close a `.for`." },
	{
		name: "repeat",
		kind: "block",
		params: [p("count", "integer")],
		doc: "Repeat a body `count` times (`.endrepeat` closes).",
	},
	{ name: "endrepeat", kind: "block", params: [], doc: "Close a `.repeat`." },
	// Diagnostics
	{
		name: "error",
		kind: "directive",
		params: [
			p("message", "string"),
			opt(
				"anchor",
				"expression",
				"-",
				"location only: where to report (a macro parameter attributes to the caller's argument)",
			),
		],
		doc: "Report an error (converged pass); `.error(message, anchor)` in expressions.",
	},
	{
		name: "warning",
		kind: "directive",
		params: [p("message", "string"), opt("anchor", "expression", "-")],
		doc: "Report a warning; `.warning(message, anchor)` in expressions evaluates to `.null`.",
	},
	{
		name: "assert",
		kind: "directive",
		params: [
			p("condition", "expression"),
			opt("message", "string", "-"),
			opt("anchor", "expression", "-"),
		],
		doc: "Error unless the condition holds (converged pass).",
	},
	// Debug directives
	{
		name: "rttrace",
		kind: "directive",
		params: [
			p(
				"items",
				"items",
				"strings, run-time expressions, `.rt::bytes(...)`, `.rt::text(...)`",
			),
		],
		doc: "A trace record at this address (debug sidecar; prints under an emulator with `-g`).",
	},
	{
		name: "rtassert",
		kind: "directive",
		params: [
			p("condition", "expression", "run-time expression"),
			p("items", "items", "announcement items"),
		],
		doc: 'A run-time assertion record at this address. Without items it announces what it wanted: `.rtassert .rt::cs` reports "`.rt::c` must be set", `.rtassert .a == 5` reports "`.a` must be `5`, it is " + the value.',
	},
	{
		name: "rtmark",
		kind: "directive",
		params: [
			p("name", "symbol"),
			opt(
				"= expr",
				"run-time expression",
				".rt::cycles",
				"what the host captures when execution passes the mark",
			),
		],
		doc: "A run-time capture point: `.rtmark start` stores `.rt::cycles` (or `= expr`'s value) when execution passes here, and `start` reads it in a later `.rttrace`/`.rtassert` - `.rtassert .rt::cycles - start < 200`. Re-passing overwrites; reading an unreached mark is a host error.",
	},
	{
		name: "rtchannel",
		kind: "directive",
		params: [p("name", "string", "colon hierarchy; `!` prefix pins it on")],
		doc: "Set the debug channel for the records that follow; `.rtchannel()` reads it.",
	},
	{
		name: "rt",
		kind: "form",
		params: [],
		doc: "The run-time terms, values only `.rttrace`/`.rtassert` can evaluate: registers `.rt::a/x/y/s/p/pc` (`.a`/`.x`/`.y` for short), flags `n/z/c/v/d/i/b`, conditions `eq/ne/cs/cc/mi/pl/vs/vc`, counters `cycles` (CPU cycles executed since reset, DMA halts excluded) and `clocks` (machine cycles elapsed, halts included - a8 only); memory `.rt::byte(p)`, `.rt::word(p)`, `.rt::int(p[, size])`, `.rt::uint(p[, size])`, blobs `.rt::bytes(p, n)`, `.rt::text(p, n)`.",
	},
	{
		name: "target",
		kind: "form",
		params: [],
		doc: "The build target: `.target::name`, `.target::cpu`, `.target::encoding`.",
	},
	{
		name: "outer",
		kind: "form",
		params: [],
		doc: "A name as it reads one `.scope` level out - past the scope's own members: `.outer::name`; `.outer::.outer::name` steps two levels. Inside a macro body it reaches the parameters and body locals.",
	},
	// Builtins - values
	{ name: "null", kind: "form", params: [], doc: "The null value." },
	{
		name: "pop",
		kind: "builtin",
		params: [],
		doc: "Take the top of the module's value stack.",
		returns: "any",
	},
	{
		name: "addr",
		kind: "builtin",
		params: [p("base", "integer | address"), ...ADDRESS_ATTRIBUTE_PARAMS],
		doc: "Construct an address (or copy one with attributes overridden). As a statement, `.addr items` emits 16-bit addresses.",
		returns: "address",
	},
	{
		name: "zeropage",
		kind: "builtin",
		params: [p("value", "address")],
		doc: "Mark an address zero-page (addrsize 1).",
		returns: "address",
	},
	{
		name: "absolute",
		kind: "builtin",
		params: [p("value", "address")],
		doc: "Mark an address absolute (addrsize 2).",
		returns: "address",
	},
	{
		name: "int",
		kind: "builtin",
		params: [p("value", "integer | address")],
		doc: "Lower an address to its integer base.",
		returns: "integer",
	},
	{
		name: "sizeof",
		kind: "builtin",
		params: [p("value", "address")],
		doc: "An address's size (a label's run, `size:`, a segment's `::run`).",
		returns: "integer",
	},
	{
		name: "attributes",
		kind: "builtin",
		params: [p("value", "address")],
		doc: "An address's attributes as a dictionary (`::size`, `::addrsize`, `::addrspace`, `::readable`, `::writable`).",
		returns: "dictionary",
	},
	{
		name: "is_int",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is an integer.",
		returns: "integer",
	},
	{
		name: "is_string",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is a string.",
		returns: "integer",
	},
	{
		name: "is_addr",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is an address.",
		returns: "integer",
	},
	{
		name: "is_zeropage",
		kind: "builtin",
		params: [p("value", "address")],
		doc: "1 if the address (or integer) would encode zero-page: its mark (`.zeropage(x)`, `addrsize: 1`) when marked, else its range ($00-$FF).",
		returns: "integer",
	},
	{
		name: "is_absolute",
		kind: "builtin",
		params: [p("value", "address")],
		doc: "1 if the address (or integer) would encode absolute: its mark (`.absolute(x)`, `addrsize: 2`) when marked, else its range (>= $100).",
		returns: "integer",
	},
	{
		name: "is_dictionary",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is a dictionary.",
		returns: "integer",
	},
	{
		name: "is_list",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is a list.",
		returns: "integer",
	},
	{
		name: "is_function",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is a function (an expression macro).",
		returns: "integer",
	},
	{
		name: "is_null",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is `.null`.",
		returns: "integer",
	},
	{
		name: "expect",
		kind: "builtin",
		params: [
			p("what", "string", "what the contract wanted, as a noun phrase"),
			kw(
				"explain",
				"integer",
				"0",
				"1: keep the alternatives beside it as a note saying what `what` means",
			),
		],
		doc: 'Always 0 - and, in a contract, the reason it failed: `v % 2 == 0 || .expect("an even number")` reports "`v` must be an even number"; the wording stands alone. With `explain: 1` it names the alternatives before it instead - `... || .expect("addressable", explain: 1)` reports "must be addressable" plus a note, `\'addressable\' means ...`. Short for `.claim(what, 0)`.',
		returns: "integer",
	},
	{
		name: "unique",
		kind: "builtin",
		params: [p("name", "string", "for diagnostics; not part of the identity")],
		doc: 'A value equal only to itself: `REGX = .unique("x")`. Each `.unique` occurrence is its own value (the same one every pass); typo-safe enums, register names, dictionary brands. Not data, not an operand, no arithmetic.',
		returns: "unique",
	},
	{
		name: "is_one_of",
		kind: "builtin",
		params: [
			p("value", "any"),
			{
				...p("alternatives", "any", "compared with `==`, one by one"),
				spread: true,
			},
		],
		doc: '1 if `value` equals one of the alternatives (`==`: structural, addresses by place, a literal adopts). As a contract it reports the alternatives as written: `mode: .is_one_of(mode, "D:", "S:")` fails with \'must be "D:" or "S:"\', `.is_one_of(v, Mode::read, 1)` with \'must be `Mode::read` or `1`\'.',
		returns: "integer",
	},
	{
		name: "name_of",
		kind: "builtin",
		params: [p("value", "unique")],
		doc: "The name a `.unique` value was made with, as a string - the bridge to a dictionary keyed by the same names: `CONSTANTS[.name_of(mode)]`. A projection, not an inverse: distinct uniques may share a name.",
		returns: "string",
	},
	{
		name: "is_unique",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is a `.unique` value.",
		returns: "integer",
	},
	{
		name: "claim",
		kind: "builtin",
		params: [
			p("what", "string", "what the value asserts, as a noun phrase"),
			p("value", "any", "returned unchanged"),
			kw(
				"explain",
				"integer",
				"0",
				"1: keep the value's own reason as a note saying what `what` means",
			),
		],
		doc: '`value`, claiming `what` for a contract\'s report either way: `is_byte(v) = .claim("a byte", .is_int(v) && v < 256)` fails with "must be a byte" and, negated, "must not be a byte". With `explain: 1` the value\'s own reason becomes a note: `\'a byte\' means an integer`.',
		returns: "any",
	},
	{
		name: "is_operand",
		kind: "builtin",
		params: [p("value", "any")],
		doc: "1 if the value is a shaped operand.",
		returns: "integer",
	},
	{
		name: "length",
		kind: "builtin",
		params: [
			p("value", "list | string"),
			opt(
				"encoding",
				"string",
				"target's",
				"for a string: the byte count in this encoding",
			),
		],
		doc: "A list's element count, or a string's encoded byte count.",
		returns: "integer",
	},
	{
		name: "encode",
		kind: "builtin",
		params: [p("text", "string"), opt("encoding", "string", "target's")],
		doc: "A string's bytes in an encoding, as a list.",
		returns: "list",
	},
	{
		name: "has_key",
		kind: "builtin",
		params: [p("aggregate", "dictionary | list"), p("key", "string | integer")],
		doc: "1 if the dictionary has the key / the list the index.",
		returns: "integer",
	},
	{
		name: "contains",
		kind: "builtin",
		params: [p("aggregate", "dictionary | list"), p("value", "any")],
		doc: "1 if a dictionary has the key / a list the element.",
		returns: "integer",
	},
	{
		name: "from_entries",
		kind: "builtin",
		params: [p("entries", "list", '`{ key: "name", value: v }` entries')],
		doc: "A dictionary from key/value entries (the inverse of `.entries`).",
		returns: "dictionary",
	},
	{
		name: "entries",
		kind: "builtin",
		params: [p("dictionary", "dictionary")],
		doc: "A dictionary's `{ key, value }` entries as a list.",
		returns: "list",
	},
	{
		name: "slice",
		kind: "builtin",
		params: [
			p("list", "list | string"),
			opt("start", "integer", "0", "negative counts from the end"),
			kw("end", "integer", ".null", "exclusive; negative from the end"),
			kw("count", "integer", ".null", "instead of `end:`"),
		],
		doc: "A sub-list, or a sub-string by character; bounds clamp.",
		returns: "list | string",
	},
	{
		name: "range",
		kind: "builtin",
		params: [p("first", "integer"), p("last", "integer", "inclusive")],
		doc: "The integers first..last (empty when first > last).",
		returns: "list",
	},
	{
		name: "map",
		kind: "builtin",
		params: [p("list", "list"), p("function", "function")],
		doc: "Apply a function to each element.",
		returns: "list",
	},
	{
		name: "filter",
		kind: "builtin",
		params: [p("list", "list"), p("predicate", "function")],
		doc: "The elements the predicate accepts.",
		returns: "list",
	},
	{
		name: "reduce",
		kind: "builtin",
		params: [
			p("list", "list"),
			p("function", "function", "(accumulator, element)"),
			p("initial", "any"),
		],
		doc: "Fold a list.",
		returns: "any",
	},
	{
		name: "every",
		kind: "builtin",
		params: [p("list", "list"), p("predicate", "function")],
		doc: "1 if the predicate accepts every element (an empty list passes); a resolved rejection decides while other elements are unresolved.",
		returns: "integer",
	},
	{
		name: "some",
		kind: "builtin",
		params: [p("list", "list"), p("predicate", "function")],
		doc: "1 if the predicate accepts an element (an empty list fails); a resolved acceptance decides while other elements are unresolved.",
		returns: "integer",
	},
	{
		name: "sum",
		kind: "builtin",
		params: [p("list", "list", "integers")],
		doc: "The integers of a list added up.",
		returns: "integer",
	},
	{
		name: "crc32",
		kind: "builtin",
		params: [p("bytes", "list | string")],
		doc: "IEEE CRC-32 of a byte list or a string's encoded bytes.",
		returns: "integer",
	},
	{
		name: "str",
		kind: "builtin",
		params: [
			p("value", "integer | address"),
			opt("base", "integer", "10", "2..36"),
			opt("min_length", "integer", "0", "left zero-padding"),
		],
		doc: "An integer or address as text. Of a run-time value (`.str(.a)`, `.str(.rt::word(p))`), a run-time string the emulator formats - a `.rttrace`/`.rtassert` item only.",
		returns: "string",
	},
	{
		name: "hex",
		kind: "builtin",
		params: [
			p("value", "integer | address"),
			opt("min_length", "integer", "even", "0 = no padding"),
		],
		doc: "Hexadecimal text, padded to an even length by default.",
		returns: "string",
	},
	{
		name: "has_segment",
		kind: "builtin",
		params: [
			p("name", "string"),
			kw(
				"declared",
				"integer",
				"0",
				"1: only a `.define_segment`ed name counts, not one merely used - the honest check for a segment-name parameter",
			),
		],
		doc: "1 if a segment of that name exists (through the segment maps).",
		returns: "integer",
	},
	{
		name: "final",
		kind: "form",
		params: [p("variable", "symbol", "a settable symbol")],
		doc: "A settable symbol's converged (final) value - looking ahead past later `.set`s.",
	},
	{
		name: "operand_value",
		kind: "builtin",
		params: [p("operand", "operand")],
		doc: "The value inside a shaped operand (untyped, like a literal); a plain value as is.",
		returns: "any",
	},
	{
		name: "addressing_mode_name",
		kind: "builtin",
		params: [p("operand", "operand")],
		doc: 'The mode an operand selects ("immediate", "absolute,X", ...).',
		returns: "string",
	},
	// Operand constructors and predicates
	{
		name: "a_operand",
		kind: "builtin",
		params: [],
		doc: "An accumulator operand (`asl a`).",
		returns: "operand",
	},
	...(
		[
			"immediate",
			"x_indexed",
			"y_indexed",
			"indirect",
			"x_indexed_indirect",
			"indirect_y_indexed",
		] as const
	).map(
		(shape): SignatureSpec => ({
			name: `${shape}_operand`,
			kind: "builtin",
			params: [p("value", "integer | address")],
			doc: `A ${shape.replace(/_/g, " ")} operand with that value.`,
			returns: "operand",
		}),
	),
	...(
		[
			"a",
			"immediate",
			"x_indexed",
			"y_indexed",
			"indirect",
			"x_indexed_indirect",
			"indirect_y_indexed",
			"simple",
		] as const
	).map(
		(shape): SignatureSpec => ({
			name: `is_${shape}_operand`,
			kind: "builtin",
			params: [p("value", "any")],
			doc: `1 if the value is a ${shape.replace(/_/g, " ")} operand.`,
			returns: "integer",
		}),
	),
	// Run-time terms - `.rt::` members; the internal names keep clear of
	// `.byte`/`.int`.
	{
		name: "rt_byte",
		display: ".rt::byte",
		kind: "builtin",
		params: [p("address", "expression")],
		doc: "The byte at an address at run time (unsigned) - a run-time value, for `.rttrace`/`.rtassert`.",
		returns: "integer",
	},
	{
		name: "rt_word",
		display: ".rt::word",
		kind: "builtin",
		params: [p("address", "expression")],
		doc: "The little-endian word at an address at run time (unsigned) - a run-time value.",
		returns: "integer",
	},
	{
		name: "rt_int",
		display: ".rt::int",
		kind: "builtin",
		params: [
			p("address", "expression"),
			opt("size", "integer", ".sizeof(address)", "1..8 bytes, little-endian"),
		],
		doc: "A signed integer read from memory at run time: `size` bytes, little-endian, the size defaulting to the address's own (`size:`, a label's run).",
		returns: "integer",
	},
	{
		name: "rt_uint",
		display: ".rt::uint",
		kind: "builtin",
		params: [
			p("address", "expression"),
			opt("size", "integer", ".sizeof(address)", "1..8 bytes, little-endian"),
		],
		doc: "An unsigned integer read from memory at run time: `size` bytes, little-endian, the size defaulting to the address's own.",
		returns: "integer",
	},
	{
		name: "rt_bytes",
		display: ".rt::bytes",
		kind: "builtin",
		params: [
			p("address", "address"),
			opt("size", "integer", ".sizeof(address)"),
		],
		doc: "The bytes at an address at run time - a run-time blob: a hex block as a `.rttrace` item, a mark's value (a snapshot), an operand of `==`/`!=` against another blob, a byte list, or a string, or `.crc32`/`.sum`'s argument.",
		returns: "bytes",
	},
	{
		name: "rt_text",
		display: ".rt::text",
		kind: "builtin",
		params: [
			p("address", "address"),
			opt(
				"size",
				"integer",
				".sizeof(address)",
				"the byte count; `.null` = unbounded (with `until:`; the runtime caps at 4096)",
			),
			kw(
				"until",
				"integer",
				"none",
				"a terminator byte value: the text stops before it",
			),
		],
		doc: "Text at an address at run time - a run-time blob that prints quoted and compares like `.rt::bytes` (against a string, encoded through the target encoding).",
		returns: "bytes",
	},
];

/** The registry, by dotted name (without the dot). */
/**
 * By name. `.addr` is both the data directive (statement position) and the
 * address constructor (expression position): the map holds the builtin -
 * every lookup by name is a call site or a keyword binder - and the
 * directive spec stays in `SPECS` for the statement-level listings.
 */
export const SIGNATURES: ReadonlyMap<string, SignatureSpec> = new Map(
	[...SPECS]
		.sort((a, b) =>
			a.kind === b.kind
				? 0
				: a.kind === "builtin"
					? 1
					: b.kind === "builtin"
						? -1
						: 0,
		)
		.map((spec) => [spec.name, spec]),
);

/** Render a signature the way hover shows it: `.name a, b = 1, ..., c: 2`. */
export function formatSignature(spec: SignatureSpec): string {
	return formatSignatureParts(spec).label;
}

/**
 * A signature's label plus each parameter's `[start, end)` range in it (the
 * parameter as shown, `name = default`), for signature help's highlighting
 * of the active parameter.
 */
export function formatSignatureParts(spec: SignatureSpec): {
	label: string;
	params: [number, number][];
} {
	const shown: string[] = [];
	let keywordOnly = false;
	for (const param of spec.params) {
		const name = `${param.out ? ".out " : ""}${param.spread ? "..." : ""}${param.name}`;
		const text =
			param.default === undefined ? name : `${name} = ${param.default}`;
		if (param.keywordOnly && !keywordOnly) {
			keywordOnly = true;
			shown.push(`.kwonly ${text}`);
		} else {
			shown.push(text);
		}
	}
	const head =
		spec.kind === "builtin"
			? `${spec.display ?? "." + spec.name}(`
			: spec.kind === "function"
				? `${spec.name}(`
				: spec.kind === "macro"
					? `${spec.name}${shown.length ? " " : ""}`
					: `${spec.display ?? "." + spec.name}${shown.length ? " " : ""}`;
	const params: [number, number][] = [];
	let label = head;
	shown.forEach((text, index) => {
		if (index > 0) label += ", ";
		// The `.kwonly ` marker is part of the list, not of the parameter.
		const marker = text.startsWith(".kwonly ") ? ".kwonly ".length : 0;
		params.push([label.length + marker, label.length + text.length]);
		label += text;
	});
	if (spec.kind === "builtin" || spec.kind === "function") label += ")";
	return { label, params };
}
