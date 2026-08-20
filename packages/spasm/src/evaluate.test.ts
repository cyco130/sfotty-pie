import { describe, test, expect } from "vitest";
import { parse, type Assignment } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import { evaluate, type EvalEnv } from "./evaluate.ts";
import type { Value } from "./value.ts";

interface Opts {
	symbols?: Record<string, Value>;
	pc?: bigint;
}

// Parse `src` as the RHS of an assignment, evaluate it, return value + reports.
function evalSrc(
	src: string,
	opts: Opts = {},
): { value: Value | undefined; reports: string[] } {
	const { module, errors } = parse(new SourceFile("t", `_ = ${src}`));
	expect(errors).toEqual([]);
	const content = module.statements[0]!.content as Assignment;
	const reports: string[] = [];
	const env: EvalEnv = {
		resolve: (name) => opts.symbols?.[name],
		locationCounter: opts.pc,
		report: (_code, message) => reports.push(message),
	};
	return { value: evaluate(content.expression, env), reports };
}

// Evaluate and assert no errors were reported.
function val(src: string, opts?: Opts): Value | undefined {
	const { value, reports } = evalSrc(src, opts);
	expect(reports).toEqual([]);
	return value;
}

describe("literals", () => {
	test("integers (decimal, hex, binary, underscores)", () => {
		expect(val("42")).toBe(42n);
		expect(val("1_000")).toBe(1000n);
		expect(val("$ff")).toBe(255n);
		expect(val("$0a")).toBe(10n);
		expect(val("$DE_AD")).toBe(0xdeadn);
		expect(val("%1010")).toBe(10n);
		expect(val("%1010_0101")).toBe(0xa5n);
	});

	test("modulo needs a space before a binary-looking operand", () => {
		expect(val("7 % 10")).toBe(7n);
		expect(val("7 % (10)")).toBe(7n);
		// Without the space, `%10` lexes as a binary literal (value 2).
		expect(val("7 - %10")).toBe(5n);
	});

	test("strings and escapes", () => {
		expect(val('"hi"')).toBe("hi");
		expect(val('"a\\"b"')).toBe('a"b'); // embedded escaped quote
		expect(val('"x\\ny"')).toBe("x\ny"); // \n -> newline
	});

	test("character literals", () => {
		expect(val("'A'")).toBe(65n);
		expect(val("' '")).toBe(32n);
		expect(val("'\\n'")).toBe(10n);
	});

	test("a character literal must be a single byte", () => {
		const oneByte = {
			value: undefined,
			reports: ["A character literal must be a single byte"],
		};
		expect(evalSrc("'ab'")).toEqual(oneByte); // multiple characters
		expect(evalSrc("'ü'")).toEqual(oneByte); // one codepoint, two UTF-8 bytes
	});
});

describe("symbols and location counter", () => {
	test("symbols resolve via env", () => {
		expect(val("foo + 1", { symbols: { foo: 10n } })).toBe(11n);
		expect(val("foo", { symbols: { foo: 0x1234n } })).toBe(0x1234n);
	});

	test("an unresolved symbol is undefined (not an error)", () => {
		expect(evalSrc("foo")).toEqual({ value: undefined, reports: [] });
	});

	test("location counter `*` is an address", () => {
		expect(val("* + 2", { pc: 0x0400n })).toEqual({
			type: "address",
			base: 0x0402n,
			size: null,
			addrsize: null,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
		expect(val(".integer(*)", { pc: 0x0400n })).toBe(0x0400n);
	});
});

describe("arithmetic, precedence, associativity", () => {
	test("precedence and grouping", () => {
		expect(val("2 + 3 * 4")).toBe(14n);
		expect(val("(2 + 3) * 4")).toBe(20n);
	});

	test("left-associativity and truncating division", () => {
		expect(val("10 - 3 - 2")).toBe(5n);
		expect(val("7 / 2")).toBe(3n);
		expect(val("7 % 2")).toBe(1n);
		expect(val("-5")).toBe(-5n);
	});
});

describe("comparison, logical, prefix", () => {
	test("comparisons yield 1 or 0", () => {
		expect(val("3 < 5")).toBe(1n);
		expect(val("5 < 3")).toBe(0n);
		expect(val("3 = 3")).toBe(1n);
		expect(val("3 != 3")).toBe(0n);
	});

	test("logical operators short-circuit", () => {
		expect(val("0 && foo")).toBe(0n); // foo never evaluated
		expect(val("1 || foo")).toBe(1n);
		expect(val("1 && 2")).toBe(1n);
		expect(val("5 || 0")).toBe(1n);
		expect(evalSrc("1 && foo").value).toBeUndefined(); // foo needed, unresolved
	});

	test("lo/hi byte and logical not", () => {
		expect(val("<$1234")).toBe(0x34n);
		expect(val(">$1234")).toBe(0x12n);
		expect(val("!0")).toBe(1n);
		expect(val("!5")).toBe(0n);
	});
});

describe("errors", () => {
	test("division and modulo by zero", () => {
		expect(evalSrc("1 / 0")).toEqual({
			value: undefined,
			reports: ["Division by zero"],
		});
		expect(evalSrc("1 % 0")).toEqual({
			value: undefined,
			reports: ["Modulo by zero"],
		});
	});

	test("a string in arithmetic is a type error", () => {
		expect(evalSrc('"a" + 1')).toEqual({
			value: undefined,
			reports: [
				"Cannot add a string and an integer - `+` combines like with like: strings, lists, or dictionaries",
			],
		});
	});

	test("unknown escape is reported but kept verbatim", () => {
		expect(evalSrc('"\\q"')).toEqual({
			value: "q",
			reports: ['Unknown escape sequence "\\q"'],
		});
	});
});

describe("unresolved propagation", () => {
	test("an unresolved operand makes the whole expression undefined", () => {
		expect(evalSrc("foo + 1")).toEqual({ value: undefined, reports: [] });
		expect(evalSrc("foo * (1 + 2)")).toEqual({ value: undefined, reports: [] });
	});
});

describe("conditional expressions", () => {
	const env = {
		resolve: () => undefined,
		locationCounter: undefined,
		report: (_code: string, message: string) => {
			throw new Error(message);
		},
	};

	function evalText(source: string) {
		const { module, errors } = parse(new SourceFile("t", source + "\n"));
		expect(errors).toEqual([]);
		const content = module.statements[0]!.content;
		if (content?.type !== "assignment") throw new Error("not an assignment");
		return evaluate(content.expression, env);
	}

	test("takes the matching branch", () => {
		expect(evalText("V = 1 ? 10 : 20")).toBe(10n);
		expect(evalText("V = 0 ? 10 : 20")).toBe(20n);
	});

	test("precedence: below ||, above nothing; comparisons bind tighter", () => {
		expect(evalText("V = 2 = 2 ? 1 : 0")).toBe(1n);
		expect(evalText("V = 0 || 1 ? 3 : 4")).toBe(3n);
		expect(evalText("V = 1 + 1 ? 5 : 6")).toBe(5n);
	});

	test("right-associative chains and nested then-branches", () => {
		expect(evalText("V = 0 ? 1 : 0 ? 2 : 3")).toBe(3n);
		expect(evalText("V = 1 ? 0 ? 4 : 5 : 6")).toBe(5n);
	});

	test("lazy: the untaken branch never evaluates", () => {
		// The untaken branch divides by zero - an error if evaluated.
		expect(evalText("V = 1 ? 7 : 1 / 0")).toBe(7n);
		expect(evalText("V = 0 ? 1 / 0 : 8")).toBe(8n);
	});
});

describe("<= and >=", () => {
	const env = {
		resolve: () => undefined,
		locationCounter: undefined,
		report: (_code: string, message: string) => {
			throw new Error(message);
		},
	};

	function evalText(source: string) {
		const { module, errors } = parse(new SourceFile("t", source + "\n"));
		expect(errors).toEqual([]);
		const content = module.statements[0]!.content;
		if (content?.type !== "assignment") throw new Error("not an assignment");
		return evaluate(content.expression, env);
	}

	test("compare at the comparison tier", () => {
		expect(evalText("V = 2 <= 2")).toBe(1n);
		expect(evalText("V = 3 <= 2")).toBe(0n);
		expect(evalText("V = 2 >= 2")).toBe(1n);
		expect(evalText("V = 1 >= 2")).toBe(0n);
		// Binds looser than additive, tighter than &&.
		expect(evalText("V = 1 + 1 <= 3 && 4 >= 2 + 2")).toBe(1n);
	});

	test("compose with the unary lo/hi prefixes", () => {
		// `<=` then unary `<` (lo byte): $1234's lo is $34.
		expect(evalText("V = $34 <= <$1234")).toBe(1n);
		expect(evalText("V = >$1234 >= $12")).toBe(1n);
	});
});

describe("addresses", () => {
	const addr = (src: string) => val(src) as import("./value.ts").AddressValue;

	test(".address constructs with defaults (size 1, unmarked)", () => {
		expect(addr(".address($0600)")).toEqual({
			type: "address",
			base: 0x600n,
			size: 1n,
			addrsize: null,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
	});

	test(".address takes size: and addrsize: attributes", () => {
		expect(addr(".address($0600, size: 16, addrsize: 2)")).toEqual({
			type: "address",
			base: 0x600n,
			size: 16n,
			addrsize: 2,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
		expect(addr(".address($E456, size: .null)").size).toBe(null);
	});

	test(".address on an address copies-with-overrides", () => {
		const rewrapped = addr(".address(.zeropage($10), size: 4)");
		expect(rewrapped).toEqual({
			type: "address",
			base: 0x10n,
			size: 4n,
			addrsize: 1,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
		expect(addr(".address(.zeropage($10), addrsize: .null)").addrsize).toBe(
			null,
		);
	});

	test(".zeropage/.absolute are addrsize sugar", () => {
		expect(addr(".zeropage($10)").addrsize).toBe(1);
		expect(addr(".absolute($10)").addrsize).toBe(2);
	});

	test("construction asserts the unsigned range", () => {
		expect(evalSrc(".zeropage($100)").reports).toEqual([
			"Address out of range - zeropage is $00-$FF",
		]);
		expect(evalSrc(".address($10000)").reports).toEqual([
			"Address out of range - the address space is $0000-$FFFF",
		]);
		expect(evalSrc(".address(0 - 1)").reports).toEqual([
			"Address out of range - the address space is $0000-$FFFF",
		]);
	});

	test("attribute keyword validation", () => {
		expect(evalSrc(".address(1, bank: 0)").reports[0]).toContain(
			'`.address` has no parameter "bank"',
		);
		expect(evalSrc(".address(1, addrsize: 4)").reports[0]).toContain(
			"`addrsize:` is 1 (zeropage), 2 (absolute), 3 (far), or `.null`",
		);
		expect(evalSrc(".address(1, size: 0 - 2)").reports[0]).toContain(
			"`size:` takes a non-negative integer or `.null`",
		);
	});

	test(".integer lowers; idempotent on integers", () => {
		expect(val(".integer(.address($0600))")).toBe(0x600n);
		expect(val(".integer(42)")).toBe(42n);
		expect(evalSrc('.integer("x")').reports[0]).toContain(
			"`.integer` takes an address or an integer",
		);
	});

	test(".sizeof getter; the rest read through .attributes", () => {
		expect(val(".sizeof(.address(0, size: 16))")).toBe(16n);
		expect(val(".sizeof(.address(0, size: .null)) = .null")).toBe(1n);
		expect(val(".attributes(.zeropage(0))::addrsize")).toBe(1n);
		expect(val(".attributes(.address(0))::addrsize = .null")).toBe(1n);
		expect(evalSrc(".sizeof(5)").reports[0]).toContain(
			"`.sizeof` takes an address",
		);
	});

	test("predicates answer the mark when marked, else the range (integers too)", () => {
		expect(val(".is_address(.address(0))")).toBe(1n);
		expect(val(".is_address(5)")).toBe(0n);
		expect(val(".is_zeropage(.zeropage($10))")).toBe(1n);
		expect(val(".is_zeropage(.address($10))")).toBe(1n); // unmarked: by range
		expect(val(".is_zeropage(.address($600))")).toBe(0n);
		expect(val(".is_absolute(.absolute($10))")).toBe(1n); // marked wins
		expect(val(".is_zeropage(.absolute($10))")).toBe(0n);
		expect(val(".is_absolute($600)")).toBe(1n); // a plain integer, by range
		expect(val(".is_zeropage($80)")).toBe(1n);
		expect(val('.is_zeropage("x")')).toBe(0n);
	});

	test("addr +/- int moves the place; size drops, addrsize rides", () => {
		expect(addr(".address($0600, size: 8) + 4")).toEqual({
			type: "address",
			base: 0x604n,
			size: null,
			addrsize: null,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
		expect(addr("4 + .absolute($0600)").addrsize).toBe(2);
		expect(addr(".address($0604) - 4").base).toBe(0x600n);
	});

	describe("addr +/- int", () => {
		test("the result must fit the result width", () => {
			expect(evalSrc(".zeropage($FF) + 1").reports).toEqual([
				"`+` leaves page zero - `+&` wraps within it, `.absolute()` widens",
			]);
			expect(evalSrc(".zeropage(0) - 1").reports).toEqual([
				"`-` leaves page zero - `-&` wraps within it, `.absolute()` widens",
			]);
			expect(evalSrc(".address($FFFF) + 2").reports).toEqual([
				"`+` leaves the 64K address space - `+&` wraps within it",
			]);
			expect(evalSrc(".address(2) - 5").reports).toEqual([
				"`-` leaves the 64K address space - `-&` wraps within it",
			]);
			expect(evalSrc("2 + .address($FFFF)").reports).toEqual([
				"`+` leaves the 64K address space - `+&` wraps within it",
			]);
		});

		test("the offset alone promotes a zeropage address to absolute", () => {
			const wide = addr(".zeropage($10) + 256");
			expect(wide.base).toBe(0x110n);
			expect(wide.addrsize).toBe(2);
			// ...and then the 64K rule applies to the promoted result.
			expect(evalSrc(".zeropage($10) - 300").reports).toEqual([
				"`-` leaves the 64K address space - `-&` wraps within it",
			]);
			// Within the zeropage range it stays zeropage.
			const narrow = addr(".zeropage($10) + 200 - 200");
			expect(narrow.base).toBe(0x10n);
			expect(narrow.addrsize).toBe(1);
			// Unmarked has the target's width: only a mark can leave page zero.
			const unmarked = addr(".address($20) + 300");
			expect(unmarked.base).toBe(0x14cn);
			expect(unmarked.addrsize).toBe(null);
		});

		test("the integer operand is range-checked as written", () => {
			expect(evalSrc(".zeropage($10) + 256").reports).toEqual([]);
			expect(evalSrc(".zeropage($10) + 65536").reports).toEqual([
				"An address offset is -32768..65535, got 65536",
			]);
			expect(evalSrc(".address($10) + 65536").reports).toEqual([
				"An address offset is -32768..65535, got 65536",
			]);
			expect(evalSrc(".address($10) + -32769").reports).toEqual([
				"An address offset is -32768..65535, got -32769",
			]);
			// `- 65535` is well-formed (the operand is in range) even though
			// the result then leaves the space; `+ -65535` is not.
			expect(evalSrc(".address($FFFF) - 65535").reports).toEqual([]);
			expect(evalSrc(".address($FFFF) + -65535").reports).toEqual([
				"An address offset is -32768..65535, got -65535",
			]);
		});

		test("`+&`/`-&` wrap within the result width, silently", () => {
			const zp = addr(".zeropage($FF) +& 1");
			expect(zp.base).toBe(0n);
			expect(zp.addrsize).toBe(1);
			expect(addr("1 +& .zeropage($FF)").base).toBe(0n);
			expect(addr(".zeropage(0) -& 1").base).toBe(0xffn);
			expect(addr(".address($FFFF) +& 2").base).toBe(1n);
			expect(addr(".address(2) -& 5").base).toBe(0xfffdn);
			// Promotion still happens from the offset, then the wider wrap.
			const wide = addr(".zeropage($FF) +& 256");
			expect(wide.base).toBe(0x1ffn);
			expect(wide.addrsize).toBe(2);
			// Same operand range rules.
			expect(evalSrc(".zeropage($10) +& 300").reports).toEqual([]);
			expect(evalSrc(".zeropage($10) +& 65536").reports).toEqual([
				"An address offset is -32768..65535, got 65536",
			]);
		});

		test("`addr -& addr` is the distance modulo the wider width", () => {
			expect(val(".zeropage($02) -& .zeropage($FE)")).toBe(4n);
			expect(val(".zeropage($FE) -& .zeropage($02)")).toBe(0xfcn);
			expect(val(".address($0100) -& .address($FFFF)")).toBe(0x101n);
			// A zeropage and an absolute side wrap at 64K.
			expect(val(".zeropage($02) -& .address($FFFF)")).toBe(3n);
			expect(evalSrc(".address(1) +& .address(2)").reports[0]).toContain(
				"Cannot add two addresses",
			);
		});

		test("the wrapping forms need an address", () => {
			expect(evalSrc("3 +& 4").reports).toEqual([
				"`+&` wraps an address within its width - integers have no width (`& $FF` masks one)",
			]);
			expect(evalSrc("3 -& .address(4)").reports).toEqual([
				"Cannot subtract an address from an integer - `.integer()` lowers deliberately",
			]);
		});
	});

	test("addr - addr is a signed distance", () => {
		expect(val(".address($0700) - .address($0600)")).toBe(256n);
		expect(val(".address($0600) - .address($0700)")).toBe(-256n);
	});

	test("addr + addr and int - addr are errors", () => {
		expect(evalSrc(".address(1) + .address(2)").reports[0]).toContain(
			"Cannot add two addresses",
		);
		// A literal left side adopts (`$2000 - *` is the fill idiom); only a
		// *symbolic* integer minus an address is the error.
		expect(val("5 - .address(1)")).toBe(4n);
		expect(
			evalSrc("N - .address(1)", { symbols: { N: 5n } }).reports[0],
		).toContain("Cannot subtract an address from an integer");
	});

	test("< and > extract bytes as integers", () => {
		expect(val("<.address($1234)")).toBe(0x34n);
		expect(val(">.address($1234)")).toBe(0x12n);
	});

	test("other operators error with the lowering hint", () => {
		expect(evalSrc(".address(1) * 2").reports[0]).toContain(
			"`*` is not defined on addresses",
		);
		expect(evalSrc(".address($1234) & $FF").reports[0]).toContain(
			"`&` is not defined on addresses",
		);
		expect(evalSrc("-.address(5)").reports[0]).toContain(
			"Unary `-` is not defined on addresses",
		);
	});

	test("addresses order among themselves; literals adopt", () => {
		expect(val(".address($0600) < .address($0700)")).toBe(1n);
		expect(val(".address($0600) >= .address($0700)")).toBe(0n);
		expect(val(".address($0600) < $0700")).toBe(1n);
		expect(val("$0500 <= .address($0600)")).toBe(1n);
	});

	test("a symbolic mixed comparison is a type error", () => {
		const { reports } = evalSrc(".address($0600) < N", {
			symbols: { N: 0x700n },
		});
		expect(reports[0]).toContain("Cannot compare an address with an integer");
	});

	test("equality: same place regardless of attributes; literals adopt", () => {
		expect(val(".address($10) = .zeropage($10)")).toBe(1n);
		expect(val(".address($10, size: 4) != .address($10)")).toBe(0n);
		// An all-literal side adopts (`.assert CIOV = $E456` works); a
		// symbolic integer is a different kind and compares unequal.
		expect(val(".address($10) = 16")).toBe(1n);
		expect(val("$0E != .address($10)")).toBe(1n);
		expect(evalSrc(".address($10) = N", { symbols: { N: 16n } }).value).toBe(
			0n,
		);
		expect(val(".address($10) = .null")).toBe(0n);
	});

	test("string concat with an address is a type error", () => {
		expect(evalSrc('"a" + .address(1)').reports[0]).toContain(
			"Cannot add a string and an address",
		);
	});
});

describe("address spaces", () => {
	const addr = (src: string, opts?: Opts) =>
		val(src, opts) as import("./value.ts").AddressValue;

	test("addrspace: defaults to 0, constructs, and copies-with-overrides", () => {
		expect(addr(".address($4000)").addrspace).toBe(0n);
		expect(addr(".address($4000, addrspace: 2)").addrspace).toBe(2n);
		expect(addr(".address($4000, addrspace: .null)").addrspace).toBe(null);
		// Re-wrapping keeps the space unless overridden.
		expect(
			addr(".address(.address($4000, addrspace: 2), size: 4)").addrspace,
		).toBe(2n);
		expect(
			addr(".address(.address($4000, addrspace: 2), addrspace: 3)").addrspace,
		).toBe(3n);
		expect(addr(".zeropage(.address($10, addrspace: 2))").addrspace).toBe(2n);
	});

	test("addrspace: takes an integer ID or .null", () => {
		expect(evalSrc('.address(1, addrspace: "x")').reports[0]).toContain(
			"`addrspace:` takes an integer ID or `.null`, not a string",
		);
		expect(evalSrc(".address(1, bank: 0)").reports[0]).toContain(
			'`.address` has no parameter "bank" - "base", "size", "addrsize", "addrspace", "readable", "writable"',
		);
	});

	test("addrspace reads through .attributes", () => {
		expect(val(".attributes(.address(0))::addrspace")).toBe(0n);
		expect(val(".attributes(.address(0, addrspace: 7))::addrspace")).toBe(7n);
		expect(
			val(".attributes(.address(0, addrspace: .null))::addrspace = .null"),
		).toBe(1n);
	});

	test("equality compares (space, base); .null is the wildcard", () => {
		const A = ".address($4000, addrspace: 1)";
		const B = ".address($4000, addrspace: 2)";
		const N = ".address($4000, addrspace: .null)";
		expect(val(`${A} = ${B}`)).toBe(0n);
		expect(val(`${A} != ${B}`)).toBe(1n);
		expect(val(`${A} = ${A}`)).toBe(1n);
		expect(val(`${A} = ${N}`)).toBe(1n);
		expect(val(`${N} = ${B}`)).toBe(1n);
		// A literal side is untyped and adopts - it has no space to disagree.
		expect(val(`${B} = $4000`)).toBe(1n);
	});

	test("+/- an integer preserves the space", () => {
		expect(addr(".address($4000, addrspace: 2) + 4").addrspace).toBe(2n);
		expect(addr("4 + .address($4000, addrspace: 2)").addrspace).toBe(2n);
		expect(addr(".address($4000, addrspace: 2) - 4").addrspace).toBe(2n);
	});

	test("distance and ordering across differing known spaces error", () => {
		const A = ".address($4000, addrspace: 1)";
		const B = ".address($4100, addrspace: 2)";
		const N = ".address($4100, addrspace: .null)";
		expect(evalSrc(`${B} - ${A}`).reports).toEqual([
			"Cannot take the distance between addresses in different address spaces (2 and 1) - `.integer()` lowers deliberately",
		]);
		expect(evalSrc(`${A} < ${B}`).reports).toEqual([
			"Cannot order addresses in different address spaces (1 and 2) - `.integer()` lowers deliberately",
		]);
		// Same space, or a wildcard side, measures normally; lowering escapes.
		expect(val(`${B} - .address($4000, addrspace: 2)`)).toBe(0x100n);
		expect(val(`${N} - ${A}`)).toBe(0x100n);
		expect(val(`${A} < ${N}`)).toBe(1n);
		expect(val(`.integer(${B}) - .integer(${A})`)).toBe(0x100n);
		// Literals adopt (no space of their own).
		expect(val(`$4200 - ${B}`)).toBe(0x100n);
		expect(val(`${A} < $5000`)).toBe(1n);
	});

	test("readable:/writable: flags default 1, take any integer by truth or .null", () => {
		expect(addr(".address($D01A)").readable).toBe(1);
		expect(addr(".address($D01A)").writable).toBe(1);
		const wo = addr(".address($D01A, readable: 0)");
		expect(wo.readable).toBe(0);
		expect(wo.writable).toBe(1);
		expect(addr(".address($C000, writable: 0, readable: 5)").writable).toBe(0);
		expect(addr(".address($C000, writable: 0, readable: 5)").readable).toBe(1);
		expect(addr(".address($C000, writable: .null)").writable).toBe(null);
		expect(evalSrc('.address(1, writable: "no")').reports[0]).toContain(
			"`writable:` takes an integer flag or `.null`, not a string",
		);
	});

	test("the flags ride +/- and copy-with-overrides", () => {
		expect(addr(".address($C000, writable: 0) + 4").writable).toBe(0);
		expect(addr(".address($C000, writable: 0) - 4").writable).toBe(0);
		expect(
			addr(".address(.address($C000, writable: 0), size: 4)").writable,
		).toBe(0);
		expect(
			addr(".address(.address($C000, writable: 0), writable: 1)").writable,
		).toBe(1);
	});

	test(".attributes returns every attribute as a dictionary", () => {
		expect(val(".attributes(.address($C000, size: 4, writable: 0))")).toEqual({
			type: "dict",
			entries: new Map<string, Value>([
				["size", 4n],
				["addrsize", { type: "null" }],
				["addrspace", 0n],
				["readable", 1n],
				["writable", 0n],
			]),
		});
		expect(val(".attributes(.zeropage($10))::addrsize")).toBe(1n);
		expect(val(".attributes(.address(0, size: .null))::size = .null")).toBe(1n);
		expect(evalSrc(".attributes(5)").reports[0]).toContain(
			"`.attributes` takes an address",
		);
	});

	test("< and > lower regardless of space", () => {
		expect(val("<.address($1234, addrspace: 5)")).toBe(0x34n);
		expect(val(">.address($1234, addrspace: 5)")).toBe(0x12n);
	});
});
