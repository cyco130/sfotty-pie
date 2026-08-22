import { describe, test, expect } from "vitest";
import { Sfotty } from "@sfotty-pie/sfotty";
import { assemble } from "@sfotty-pie/spasm";
import {
	attachDebugInfo,
	evaluateDebugExpr,
	formatDebugValue,
	parseDebugInfo,
	type DebugInfo,
	type DebugTarget,
} from "./debug-info.ts";

// A minimal DebugTarget: flat RAM, a real CPU for the register file, and an
// observeExecute registry fired by hand - the trap semantics themselves are
// the MMU's tests' business.
class FakeMachine implements DebugTarget {
	readonly ram = new Uint8Array(0x10000);
	readonly cpu = new Sfotty({
		read: (address: number) => this.ram[address & 0xffff]!,
		write: (address: number, value: number) => {
			this.ram[address & 0xffff] = value;
		},
	});
	readonly #observers = new Map<number, ((address: number) => void)[]>();

	readonly mmu = {
		observeExecute: (address: number, fn: (address: number) => void) => {
			const list = this.#observers.get(address) ?? [];
			list.push(fn);
			this.#observers.set(address, list);
			return {
				remove: () => {
					const current = this.#observers.get(address) ?? [];
					const index = current.indexOf(fn);
					if (index >= 0) current.splice(index, 1);
				},
			};
		},
		read: (address: number) => this.ram[address & 0xffff]!,
	};

	/** Fire the observers registered at `address`, newest-first like the real
	 *  MMU's LIFO trap order (over a copy - one may disarm itself mid-fire). */
	step(address: number): void {
		for (const fn of [...(this.#observers.get(address) ?? [])].reverse()) {
			fn(address);
		}
	}

	observerCount(): number {
		let count = 0;
		for (const list of this.#observers.values()) count += list.length;
		return count;
	}
}

/** Assemble a source (atari target, like every real caller) and return its
 *  (must-be-clean) debug info. */
function debugInfoOf(source: string): DebugInfo {
	const result = assemble(source, "t.s", { target: "atari" });
	expect(result.diagnostics).toEqual([]);
	return result.debugInfo as DebugInfo;
}

describe("evaluateDebugExpr", () => {
	test("registers, flags, peeks, and arithmetic", () => {
		const machine = new FakeMachine();
		machine.cpu.A = 0x1f;
		machine.cpu.X = 2;
		machine.cpu.zFlag = true;
		machine.ram[0x80] = 0x34;
		machine.ram[0x81] = 0x12;

		expect(evaluateDebugExpr(["a"], machine)).toBe(0x1fn);
		expect(evaluateDebugExpr(["z"], machine)).toBe(1n);
		expect(evaluateDebugExpr(["n"], machine)).toBe(0n);
		expect(evaluateDebugExpr(["uint", 0x80, 1], machine)).toBe(0x34n);
		expect(evaluateDebugExpr(["uint", 0x80, 2], machine)).toBe(0x1234n);
		expect(evaluateDebugExpr(["+", ["a"], 1], machine)).toBe(0x20n);
		expect(evaluateDebugExpr(["lo", ["uint", 0x80, 2]], machine)).toBe(0x34n);
		expect(evaluateDebugExpr(["hi", ["uint", 0x80, 2]], machine)).toBe(0x12n);
		expect(evaluateDebugExpr(["=", ["x"], 2], machine)).toBe(1n);
		expect(evaluateDebugExpr(["num", "18446744073709551616"], machine)).toBe(
			1n << 64n,
		);
	});

	test("a word read wraps at the address-space edge", () => {
		const machine = new FakeMachine();
		machine.ram[0xffff] = 0x34;
		machine.ram[0x0000] = 0x12;
		expect(evaluateDebugExpr(["uint", 0xffff, 2], machine)).toBe(0x1234n);
	});

	test("short-circuits like the assembler", () => {
		const machine = new FakeMachine();
		// The right side would throw (division by zero) if evaluated.
		expect(evaluateDebugExpr(["&&", 0, ["/", 1, 0]], machine)).toBe(0n);
		expect(evaluateDebugExpr(["||", 1, ["/", 1, 0]], machine)).toBe(1n);
		expect(() => evaluateDebugExpr(["/", 1, 0], machine)).toThrow(
			"Division by zero",
		);
	});
});

describe("formatDebugValue", () => {
	test("hex everywhere, byte/word widths, negatives", () => {
		expect(formatDebugValue(0x1fn)).toBe("$1f");
		expect(formatDebugValue(0n)).toBe("$00");
		expect(formatDebugValue(0x0602n)).toBe("$0602");
		expect(formatDebugValue(0x12345n)).toBe("$12345");
		expect(formatDebugValue(-1n)).toBe("-$01");
	});
});

describe("attachDebugInfo", () => {
	test("traces are off by default; a spec lights them up", () => {
		const machine = new FakeMachine();
		machine.cpu.A = 0x1f;
		machine.ram[0x80] = 7;
		const info = debugInfoOf(
			'vx = $80\n.org $0600\nlda #$1f\n.rttrace "a=", .a, " vx=", .rt::byte(vx)\nrts\n',
		);
		const logged: string[] = [];
		const debug = attachDebugInfo(machine, info, (m) => logged.push(m));

		expect(machine.observerCount()).toBe(0); // default: no trace observers
		machine.step(0x0602);
		expect(logged).toEqual([]);

		debug.traces("*");
		machine.step(0x0602);
		expect(logged).toEqual(["dbg t.s:4: a=$1f vx=$07"]);
	});

	test("records sharing an address fire in sidecar order", () => {
		// Adjacent directives with no code between bind to the same address;
		// per-record observers would run them newest-first (the MMU's LIFO).
		const machine = new FakeMachine();
		const info = debugInfoOf(
			'.org $0600\n.rttrace "one"\n.rttrace "two"\nrts\n',
		);
		const logged: string[] = [];
		attachDebugInfo(machine, info, (m) => logged.push(m)).traces("*");

		machine.step(0x0600);
		expect(logged).toEqual(["dbg t.s:2: one", "dbg t.s:3: two"]);
	});

	test("channel globs, last-match-wins, and @file:line atoms", () => {
		const machine = new FakeMachine();
		const info = debugInfoOf(
			".org $0600\n" +
				'.rtchannel "sio:read"\n.rttrace "read"\nrts\n' +
				'.rtchannel "sio:hot"\n.rttrace "hot"\nrts\n' +
				'.rtchannel ""\n.rttrace "plain"\nrts\n',
		);
		const logged: string[] = [];
		const debug = attachDebugInfo(machine, info, (m) => logged.push(m));
		const stepAll = () => {
			machine.step(0x0600);
			machine.step(0x0601);
			machine.step(0x0602);
		};

		debug.traces("sio:*,-sio:hot");
		stepAll();
		expect(logged).toEqual(["dbg t.s:3: read"]);

		// Last match wins: re-enable inside the disabled subtree.
		logged.length = 0;
		debug.traces("-sio:*,sio:hot");
		stepAll();
		expect(logged).toEqual(["dbg t.s:6: hot"]);

		// The unnamed channel matches * and can be cut back out by file:line.
		logged.length = 0;
		debug.traces("*,-@t.s:9");
		stepAll();
		expect(logged).toEqual(["dbg t.s:3: read", "dbg t.s:6: hot"]);
	});

	test("asserts default on, disable by spec, pinned ignores specs", () => {
		const machine = new FakeMachine();
		const info = debugInfoOf(
			".org $0600\n" +
				'.rtchannel "fs"\n.rtassert 0, "fs fail"\nrts\n' +
				'.rtchannel "!boot"\n.rttrace "pinned"\nrts\n',
		);
		const logged: string[] = [];
		const debug = attachDebugInfo(machine, info, (m) => logged.push(m));

		// The pinned trace fires with the default (empty) trace spec.
		machine.step(0x0601);
		expect(logged).toEqual(["dbg t.s:6: pinned"]);

		// The assert is on by default...
		logged.length = 0;
		machine.step(0x0600);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain("assert failed t.s:3");

		// ...off under a matching negative spec, and pinned stays immune.
		logged.length = 0;
		debug.asserts("-fs*");
		debug.traces("-*");
		machine.step(0x0600);
		machine.step(0x0601);
		expect(logged).toEqual(["dbg t.s:6: pinned"]);
	});

	test("assert stays silent when true, announces when false", () => {
		const machine = new FakeMachine();
		machine.cpu.X = 5;
		const info = debugInfoOf(
			'.org $0600\n.rtassert .x = 5, "x was ", .x\nrts\n',
		);
		const logged: string[] = [];
		attachDebugInfo(machine, info, (m) => logged.push(m));

		machine.step(0x0600);
		expect(logged).toEqual([]);

		machine.cpu.X = 6;
		machine.step(0x0600);
		expect(logged).toHaveLength(1);
		const lines = logged[0]!.split("\n");
		expect(lines[0]).toBe(
			'assert failed t.s:2: .rtassert .x = 5, "x was ", .x',
		);
		expect(lines[1]).toBe("x was $06");
		expect(lines[2]).toContain("0600"); // the CPU status line
	});

	test("bytes render as hex rows", () => {
		const machine = new FakeMachine();
		for (let i = 0; i < 20; i++) machine.ram[0x0400 + i] = i;
		const info = debugInfoOf(
			'buf = $0400\n.org $0600\n.rttrace "buffer:", .rt::bytes(buf, 20)\nrts\n',
		);
		const logged: string[] = [];
		attachDebugInfo(machine, info, (m) => logged.push(m)).traces("*");

		machine.step(0x0600);
		expect(logged).toEqual([
			"dbg t.s:3: buffer:\n" +
				"0400  00 01 02 03 04 05 06 07  08 09 0a 0b 0c 0d 0e 0f " +
				"|♥├▕┘┤┐╱╲◢▗◣▝▘▔▁▖|\n" +
				"0410  10 11 12 13 " +
				" ".repeat(37) +
				"|♣┌─┼|",
		]);
	});

	test("a malformed record logs once and disarms", () => {
		const machine = new FakeMachine();
		const info: DebugInfo = {
			version: 1,
			files: ["t.s"],
			channels: [],
			records: [
				{
					address: 0x0600,
					kind: "trace",
					items: [["bogus-op", 1]],
					file: 0,
					line: 1,
					text: ".rttrace ???",
				},
			],
		};
		const logged: string[] = [];
		attachDebugInfo(machine, info, (m) => logged.push(m)).traces("*");

		machine.step(0x0600);
		machine.step(0x0600);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain("disarmed");
		expect(machine.observerCount()).toBe(0);
	});

	test("spec changes install and remove observers; remove() detaches all", () => {
		const machine = new FakeMachine();
		const info = debugInfoOf(
			'.org $0600\n.rttrace "one"\nrts\n.rttrace "two"\n',
		);
		const logged: string[] = [];
		const debug = attachDebugInfo(machine, info, (m) => logged.push(m));
		expect(machine.observerCount()).toBe(0); // traces default off

		debug.traces("*");
		expect(machine.observerCount()).toBe(2);
		debug.traces("");
		expect(machine.observerCount()).toBe(0); // fast path restored

		debug.traces("*");
		debug.remove();
		expect(machine.observerCount()).toBe(0);
		machine.step(0x0600);
		expect(logged).toEqual([]);
	});

	test("list() shows specs and per-record state", () => {
		const machine = new FakeMachine();
		const info = debugInfoOf(
			'.rtchannel "sio"\n.org $0600\n.rttrace "x"\n.rtassert 1\nrts\n',
		);
		const debug = attachDebugInfo(machine, info, () => {});
		debug.traces("sio");
		const lines = debug.list();
		expect(lines[0]).toContain('traces spec: "sio"');
		expect(lines[1]).toContain("asserts spec:");
		expect(lines[2]).toContain("[on ] trace");
		expect(lines[2]).toContain("sio");
		expect(lines[2]).toContain("t.s:3");
		expect(lines[3]).toContain("[on ] assert");
	});
});

describe("parseDebugInfo", () => {
	test("round-trips assembled output", () => {
		const info = debugInfoOf('.org $0600\n.rttrace "hi"\nrts\n');
		const parsed = parseDebugInfo(JSON.stringify(info));
		expect(parsed).toEqual(info);
	});

	test("rejects garbage with a reason", () => {
		expect(() => parseDebugInfo("not json")).toThrow("Not JSON");
		expect(() => parseDebugInfo("{}")).toThrow("version");
		expect(() => parseDebugInfo('{"version":1}')).toThrow("files");
		expect(() => parseDebugInfo('{"version":1,"files":[]}')).toThrow(
			"channels",
		);
		expect(() =>
			parseDebugInfo('{"version":1,"files":[],"channels":[]}'),
		).toThrow("records");
		expect(() =>
			parseDebugInfo(
				'{"version":1,"files":[],"channels":[],"records":[{"address":"x"}]}',
			),
		).toThrow("Malformed");
		// Indices past their tables are malformed, not crashes at fire time.
		expect(() =>
			parseDebugInfo(
				'{"version":1,"files":["t.s"],"channels":[],"records":[{"address":1,"kind":"trace","items":[],"file":1,"line":1,"text":""}]}',
			),
		).toThrow("Malformed");
		expect(() =>
			parseDebugInfo(
				'{"version":1,"files":["t.s"],"channels":[],"records":[{"address":1,"kind":"trace","items":[],"file":0,"channel":0,"line":1,"text":""}]}',
			),
		).toThrow("Malformed");
	});
});

describe("conditional operator", () => {
	test("lazy: only the taken branch evaluates", () => {
		const machine = new FakeMachine();
		machine.cpu.zFlag = true;
		expect(evaluateDebugExpr(["?", ["z"], 1, ["/", 1, 0]], machine)).toBe(1n);
		machine.cpu.zFlag = false;
		expect(evaluateDebugExpr(["?", ["z"], ["/", 1, 0], 2], machine)).toBe(2n);
	});
});

describe("<= and >=", () => {
	test("evaluate against live state", () => {
		const machine = new FakeMachine();
		machine.cpu.X = 5;
		expect(evaluateDebugExpr(["<=", ["x"], 5], machine)).toBe(1n);
		expect(evaluateDebugExpr(["<=", ["x"], 4], machine)).toBe(0n);
		expect(evaluateDebugExpr([">=", ["x"], 5], machine)).toBe(1n);
		expect(evaluateDebugExpr([">=", ["x"], 6], machine)).toBe(0n);
	});
});
