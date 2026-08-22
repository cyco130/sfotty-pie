import { describe, test, expect } from "vitest";
import { assemble } from "./assemble.ts";
import { mergeDebugInfo, type DebugInfo } from "./debug-info.ts";

function asm(src: string): {
	bytes: number[];
	messages: string[];
	debug: DebugInfo;
} {
	const result = assemble(src, "t");
	return {
		bytes: [...result.output],
		messages: result.diagnostics
			.filter((d) => d.type === "error")
			.map((d) => d.message),
		debug: result.debugInfo,
	};
}

describe(".rttrace", () => {
	test(".peek/.dpeek take label addresses", () => {
		const { messages, debug } = asm(
			'.org $0600\nflag:\n.byte 0\n.rttrace "flag=", .rt::peek(flag), .rt::dpeek(flag + 1)\nrts\n',
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			"flag=",
			["peek", 0x600],
			["dpeek", 0x601],
		]);
	});

	test("binds to the location counter and emits no bytes", () => {
		const { bytes, messages, debug } = asm(
			'.org $0600\nlda #1\n.rttrace "here"\nrts\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa9, 0x01, 0x60]);
		expect(debug.version).toBe(1);
		expect(debug.files).toEqual(["t"]);
		expect(debug.records).toEqual([
			{
				address: 0x0602,
				kind: "trace",
				items: ["here"],
				file: 0,
				line: 3,
				text: '.rttrace "here"',
			},
		]);
	});

	test("static expressions fold to constants; labels resolve forward", () => {
		const { messages, debug } = asm(
			'.org $0600\n.rttrace "at ", later + 1\nlater: rts\n',
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual(["at ", 0x0601]);
	});

	test("registers, flags, peeks, and operators fold to residuals", () => {
		const { messages, debug } = asm(
			"vx = $80\n" +
				".org $0600\n" +
				".rttrace .a, .X, .rt::pc, .rt::z, .rt::b, .rt::peek(vx), .rt::dpeek(vx + 1), .a + 1\n" +
				"rts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			["a"],
			["x"],
			["pc"],
			["z"],
			["b"],
			["peek", 0x80],
			["dpeek", 0x81],
			["+", ["a"], 1],
		]);
	});

	test(".dump is a whole item with explicit size", () => {
		const { messages, debug } = asm(
			"buf = $0400\n.org $0600\n.rttrace .rt::dump(buf, 16)\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([["dump", 0x0400, 16]]);
	});

	test(".dump's size defaults to the address's own", () => {
		const { messages, debug } = asm(
			"buf := $0400, size: 16\n.org $0600\ntbl: .byte 1, 2, 3\nend:\n" +
				".rttrace .rt::dump(buf), .rt::dump(tbl), .rt::dump(buf + 2, 3)\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			["dump", 0x0400, 16],
			["dump", 0x0600, 3],
			["dump", 0x0402, 3],
		]);
		expect(asm(".org $0600\n.rttrace .rt::dump($700)\nrts\n").messages).toEqual(
			[
				"`.rt::dump` needs a size: the address has none - `.rt::dump(addr, count)`, or an address with `size:` / a label's run",
			],
		);
		expect(
			asm(".org $0600\n.rttrace .rt::dump(.rt::x)\nrts\n").messages,
		).toEqual([
			"`.rt::dump` needs a size for a run-time address - `.rt::dump(addr, count)`",
		]);
	});

	test(".dump_text is .dump's text twin", () => {
		const { messages, debug } = asm(
			"msg := $0400, size: 5\n.org $0600\n.rttrace .rt::dump_text(msg), .rt::dump_text($500, 2)\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			["dump_text", 0x0400, 5],
			["dump_text", 0x0500, 2],
		]);
		expect(
			asm(".org $0600\n.rttrace .rt::dump_text($400, 1) + 1\nrts\n").messages,
		).toEqual([
			"`.rt::dump_text` is a whole `.rttrace` item, not a value - it can't appear inside an expression",
		]);
	});

	test(".dump_text until: - a terminator; size .null only with it; not an address", () => {
		const { messages, debug } = asm(
			"zs := $0400, size: 6\n.org $0600\n.rttrace .rt::dump_text(zs, until: 0), .rt::dump_text($500, .null, until: $9B), .rt::dump_text(zs, 2, until: 0)\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			["dump_text", 0x0400, 6, 0],
			["dump_text", 0x0500, -1, 0x9b],
			["dump_text", 0x0400, 2, 0],
		]);
		expect(
			asm(".org $0600\n.rttrace .rt::dump_text($700, .null)\nrts\n").messages,
		).toEqual([
			"`.rt::dump_text` needs a size - `.null` (unbounded) is only allowed with `until:`",
		]);
		expect(
			asm(
				"lbl := $700\n.org $0600\n.rttrace .rt::dump_text($700, until: lbl)\nrts\n",
			).messages,
		).toEqual([
			"`.rt::dump_text` `until:` is the terminator byte value (0..255), not an address",
		]);
	});

	test(".dump inside an expression is rejected", () => {
		const { messages } = asm(
			".org $0600\n.rttrace .rt::dump($400, 1) + 1\nrts\n",
		);
		expect(messages).toEqual([
			"`.rt::dump` is a whole `.rttrace` item, not a value - it can't appear inside an expression",
		]);
	});

	test("condition codes fold as flag aliases", () => {
		const { messages, debug } = asm(
			".org $0600\n.rttrace .rt::eq, .rt::ne, .rt::cs, .rt::pl\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			["z"],
			["not", ["z"]],
			["c"],
			["not", ["n"]],
		]);
	});

	test("unknown .rt:: key is rejected", () => {
		const { messages } = asm(".org $0600\n.rttrace .rt::q\nrts\n");
		expect(messages).toEqual([
			'Unknown run-time term "q" - a register (a/x/y/s/p/pc), a flag ' +
				"(n/z/c/v/d/i/b), a condition (eq/ne/cs/cc/mi/pl/vs/vc), a " +
				"counter (cycles/clocks), or peek/dpeek/dump/dump_text",
		]);
	});

	test("an expression-macro application inlines: runtime arguments and runtime bodies", () => {
		// A runtime argument threads through the body...
		const arg = asm(
			"DOUBLE(v) = v * 2\n.org $0600\n.rttrace DOUBLE(.a)\nrts\n",
		);
		expect(arg.messages).toEqual([]);
		expect(arg.debug.records[0]!.items).toEqual([["*", ["a"], 2]]);
		// ...and a body may carry runtime terms of its own - the runtime
		// helper: an effective address for an indexed operand.
		const body = asm(
			'ea_x(base) = base + .rt::x\nT := $0600\n.org $0600\n.rtassert ea_x(T) != $0601, "clobber"\nrts\n',
		);
		expect(body.messages).toEqual([]);
		expect(body.debug.records[0]!.expr).toEqual([
			"!=",
			["+", 0x600, ["x"]],
			0x601,
		]);
		// Static parts of the body still fold through the parameter's value;
		// nested applications and defaults work.
		const nested = asm(
			"HALF(v) = v / 2\nQ(v, w = 4) = HALF(v) + w + .rt::y\n.org $0600\n.rttrace Q(8)\nrts\n",
		);
		expect(nested.messages).toEqual([]);
		expect(nested.debug.records[0]!.items).toEqual([["+", 8, ["y"]]]);
	});

	test("a run-time value is a value: aggregates hold it, items reject the aggregate", () => {
		// `.length` of a list holding a run-time value is static.
		const ok = asm(".org $0600\n.rttrace .length({ .a, 2 })\nrts\n");
		expect(ok.messages).toEqual([]);
		expect(ok.debug.records[0]!.items).toEqual([2]);
		const { messages } = asm(".org $0600\n.rttrace { .a, 2 }\nrts\n");
		expect(messages).toEqual([
			"A debug item must be an integer or a string, not a list",
		]);
	});

	test("a static expression-macro call still folds", () => {
		const { messages, debug } = asm(
			"DOUBLE(v) = v * 2\n.org $0600\n.rttrace .rt::peek(DOUBLE($40))\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([["peek", 0x80]]);
	});
});

describe(".rtassert", () => {
	test("first element is the condition, the rest are items", () => {
		const { messages, debug } = asm(
			'sp = $90\n.org $0600\n.rtassert .rt::peek(sp) = .rt::s, "imbalance at ", .rt::pc\nrts\n',
		);
		expect(messages).toEqual([]);
		expect(debug.files).toEqual(["t"]);
		expect(debug.records).toEqual([
			{
				address: 0x0600,
				kind: "assert",
				expr: ["=", ["peek", 0x90], ["s"]],
				items: ["imbalance at ", ["pc"]],
				file: 0,
				line: 3,
				text: '.rtassert .rt::peek(sp) = .rt::s, "imbalance at ", .rt::pc',
			},
		]);
	});

	test("a constant condition is legal (a poor man's .dbgbreak)", () => {
		const { messages, debug } = asm('.org $0600\n.rtassert 0, "stop"\nrts\n');
		expect(messages).toEqual([]);
		expect(debug.records[0]!.expr).toBe(0);
	});
});

describe("staging", () => {
	test("run-time values are rejected by every assembly-time consumer", () => {
		expect(asm(".byte .rt::peek($80)\n").messages).toEqual([
			"A run-time expression is not data - only `.rttrace`/`.rtassert` evaluate it",
		]);
		expect(asm("lda #.a\n").messages).toEqual([
			"An immediate takes an integer or an address, not a run-time expression",
		]);
		expect(asm(".if .a\nnop\n.endif\n").messages).toEqual([
			"`.if` requires a numeric condition",
		]);
		expect(asm(".byte .slice({ 1, 2, 3 }, .a)\n").messages).toEqual([
			"The expression has run-time terms (a register, `.rt::peek`) - only `.rttrace`/`.rtassert` can evaluate it",
		]);
		// A definition may hold one; it is the use that decides.
		const held = asm("FOO = .rt::pc + 1\n.org $600\n.rttrace FOO\n.byte FOO\n");
		expect(held.messages).toEqual([
			"A run-time expression is not data - only `.rttrace`/`.rtassert` evaluate it",
		]);
		expect(held.debug.records[0]!.items).toEqual([["+", ["pc"], 1]]);
		// Bare registers are operand syntax, not values.
		expect(asm("lda #a\n").messages).toEqual([
			"`a` is a register, not a value - `.a` is its run-time value in a debug expression; as a name write `a_`",
		]);
	});
});

describe("macros", () => {
	test("a body directive substitutes params and records the body line", () => {
		const { messages, debug } = asm(
			".macro watch addr\n" +
				'.rttrace "w=", .rt::peek(addr)\n' +
				".endmacro\n" +
				".org $0600\n" +
				"watch $1234\n" +
				"rts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records).toHaveLength(1);
		expect(debug.records[0]).toMatchObject({
			address: 0x0600,
			items: ["w=", ["peek", 0x1234]],
			line: 2,
			text: '.rttrace "w=", .rt::peek(addr)',
		});
	});
});

describe("mergeDebugInfo", () => {
	test("concatenates record lists, deduplicating shared file paths", () => {
		const one = asm('.org $0600\n.rttrace "one"\nrts\n').debug;
		const two = asm('.org $0700\n.rttrace "two"\nrts\n').debug;
		const merged = mergeDebugInfo([one, two]);
		expect(merged.version).toBe(1);
		expect(merged.records.map((r) => r.address)).toEqual([0x0600, 0x0700]);
		// Both assembled as "t": one shared files entry, both records on it.
		expect(merged.files).toEqual(["t"]);
		expect(merged.records.map((r) => r.file)).toEqual([0, 0]);
	});

	test("remaps file and channel indices into the merged tables", () => {
		const record = (
			file: number,
			channel?: number,
		): DebugInfo["records"][number] => ({
			address: 0x0600,
			kind: "trace",
			items: [],
			file,
			...(channel !== undefined && { channel }),
			line: 1,
			text: "",
		});
		const merged = mergeDebugInfo([
			{
				version: 1,
				files: ["boot.s"],
				channels: ["sio"],
				records: [record(0, 0)],
			},
			{
				version: 1,
				files: ["dos.s", "boot.s"],
				channels: ["fs", "sio"],
				records: [record(0, 0), record(1, 1), record(1)],
			},
		]);
		expect(merged.files).toEqual(["boot.s", "dos.s"]);
		expect(merged.records.map((r) => r.file)).toEqual([0, 1, 0, 0]);
		expect(merged.channels).toEqual(["sio", "fs"]);
		expect(merged.records.map((r) => r.channel)).toEqual([0, 1, 0, undefined]);
	});

	test("rejects unknown versions", () => {
		const bad = {
			version: 2,
			files: [],
			channels: [],
			records: [],
		} as unknown as DebugInfo;
		expect(() => mergeDebugInfo([bad])).toThrow("version 2");
	});
});

describe(".rtchannel", () => {
	test('sets the ambient channel; "" returns to unnamed', () => {
		const { messages, debug } = asm(
			".org $0600\n" +
				'.rttrace "before"\n' +
				'.rtchannel "sio:read"\n' +
				'.rttrace "during"\n' +
				'.rtchannel ""\n' +
				'.rttrace "after"\n' +
				"rts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.channels).toEqual(["sio:read"]);
		expect(debug.records.map((r) => r.channel)).toEqual([
			undefined,
			0,
			undefined,
		]);
	});

	test("pinned names keep their ! prefix", () => {
		const { messages, debug } = asm(
			'.rtchannel "!boot:fatal"\n.org $0600\n.rttrace "x"\nrts\n',
		);
		expect(messages).toEqual([]);
		expect(debug.channels).toEqual(["!boot:fatal"]);
		expect(debug.records[0]!.channel).toBe(0);
	});

	test(".rtchannel() reads the ambient channel (push/pop restore)", () => {
		const { messages, debug } = asm(
			'.rtchannel "outer"\n' +
				".push .rtchannel()\n" +
				'.rtchannel "inner"\n' +
				".org $0600\n" +
				'.rttrace "in"\n' +
				".rtchannel .pop()\n" +
				'.rttrace "out"\n' +
				"rts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.channels).toEqual(["inner", "outer"]);
		expect(debug.records.map((r) => r.channel)).toEqual([0, 1]);
	});

	test("a non-string channel name is rejected", () => {
		const { messages } = asm(".rtchannel 5\n");
		expect(messages).toEqual(["`.rtchannel` requires a string name"]);
	});
});

describe("conditional expressions in debug records", () => {
	test("a runtime conditional folds to a lazy ternary node", () => {
		const { messages, debug } = asm(
			"vx = $80\n.org $0600\n.rttrace .rt::eq ? .rt::peek(vx) : .x\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([
			["?", ["z"], ["peek", 0x80], ["x"]],
		]);
	});

	test("a static conditional folds to its taken branch", () => {
		const { messages, debug } = asm(
			".org $0600\n.rttrace 1 ? $11 : $22, .rt::peek(0 ? 1 : 2)\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.items).toEqual([0x11, ["peek", 2]]);
	});
});

describe("<= and >= in debug records", () => {
	test("serialize like the other comparisons", () => {
		const { messages, debug } = asm(
			".org $0600\n.rtassert .x <= 5\n.rtassert .a >= $10\nrts\n",
		);
		expect(messages).toEqual([]);
		expect(debug.records[0]!.expr).toEqual(["<=", ["x"], 5]);
		expect(debug.records[1]!.expr).toEqual([">=", ["a"], 0x10]);
	});
});
