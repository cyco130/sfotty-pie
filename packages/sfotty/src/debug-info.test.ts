import { describe, expect, test } from "vitest";
import { Sfotty } from "./sfotty.ts";
import {
	attachDebugInfo,
	evaluateDebugExpr,
	formatText,
	hexdumpLines,
	parseDebugInfo,
	type DebugInfo,
	type DebugTarget,
} from "./debug-info.ts";

// The machine-agnostic runtime on a flat-RAM target with a by-hand
// execute-observer registry (the Atari core's own tests exercise it through
// its MMU adapter; the CLI wires it the same way as here).
class FlatMachine implements DebugTarget {
	readonly ram = new Uint8Array(0x10000);
	readonly cpu = new Sfotty({
		read: (address: number) => this.ram[address & 0xffff]!,
		write: (address: number, value: number) => {
			this.ram[address & 0xffff] = value;
		},
	});
	readonly #observers = new Map<number, (() => void)[]>();
	peek = (address: number): number => this.ram[address & 0xffff]!;
	observeExecute(address: number, callback: () => void) {
		const list = this.#observers.get(address) ?? [];
		list.push(callback);
		this.#observers.set(address, list);
		return {
			remove: () => {
				const current = this.#observers.get(address) ?? [];
				const at = current.indexOf(callback);
				if (at >= 0) current.splice(at, 1);
			},
		};
	}
	fire(address: number): void {
		for (const callback of [...(this.#observers.get(address) ?? [])]) {
			callback();
		}
	}
	installed(address: number): number {
		return this.#observers.get(address)?.length ?? 0;
	}
}

const info: DebugInfo = {
	version: 1,
	files: ["t.spasm"],
	channels: ["io"],
	records: [
		{
			address: 0x400,
			kind: "trace",
			items: ["x = ", ["x"]],
			file: 0,
			line: 3,
			text: '.dbgtrace "x = ", .cpu::x',
		},
		{
			address: 0x402,
			kind: "assert",
			expr: ["=", ["x"], 1],
			items: ["x is ", ["x"]],
			file: 0,
			line: 5,
			channel: 0,
			text: ".dbgassert .cpu::x = 1",
		},
	],
};

describe("debug-info runtime", () => {
	test("traces log with their kind; a failing assert logs with kind assert", () => {
		const m = new FlatMachine();
		const log: [string, string][] = [];
		const controller = attachDebugInfo(m, info, (message, kind) =>
			log.push([message, kind]),
		);
		controller.traces("*");
		m.cpu.X = 3;
		m.fire(0x400);
		m.fire(0x402);
		expect(log).toEqual([
			["dbg t.spasm:3: x = $03", "trace"],
			[
				expect.stringContaining(
					"assert failed t.spasm:5: .dbgassert .cpu::x = 1\nx is $03",
				),
				"assert",
			],
		]);
		m.cpu.X = 1;
		log.length = 0;
		m.fire(0x402);
		expect(log).toEqual([]);
	});

	test("specs install and remove observers", () => {
		const m = new FlatMachine();
		const controller = attachDebugInfo(m, info, () => {});
		expect(m.installed(0x400)).toBe(0); // traces default off
		expect(m.installed(0x402)).toBe(1); // asserts default on
		controller.traces("*");
		expect(m.installed(0x400)).toBe(1);
		controller.asserts("-io");
		expect(m.installed(0x402)).toBe(0);
		controller.remove();
		expect(m.installed(0x400)).toBe(0);
	});

	test("expressions read the CPU and memory; hexdump uses the target's glyphs", () => {
		const m = new FlatMachine();
		m.ram[0x80] = 0x34;
		m.ram[0x81] = 0x12;
		m.cpu.A = 0x10;
		expect(evaluateDebugExpr(["+", ["a"], ["dpeek", 0x80]], m)).toBe(0x1244n);
		m.ram.set([0x41, 0x42, 0x00, 0x7f], 0x200);
		expect(hexdumpLines(m.peek, 0x200, 4)).toEqual([
			"0200  41 42 00 7f                                      |AB..|",
		]);
		expect(hexdumpLines(m.peek, 0x200, 2, "xy".padEnd(0x80, "z"))).toEqual([
			"0200  41 42                                            |zz|",
		]);
	});

	test("dump_text items render inline as quoted text; escapes without a glyph table", () => {
		const m = new FlatMachine();
		m.ram.set([0x48, 0x69, 0x0a, 0x22, 0x5c, 0x01, 0x9b], 0x300);
		const info: DebugInfo = {
			version: 1,
			files: ["t.spasm"],
			channels: [],
			records: [
				{
					address: 0x400,
					kind: "trace",
					items: ["s=", ["dump_text", 0x300, 7], " done"],
					file: 0,
					line: 1,
					text: "",
				},
			],
		};
		const log: string[] = [];
		const c = attachDebugInfo(m, info, (message) => log.push(message));
		c.traces("*");
		m.fire(0x400);
		expect(log).toEqual(['dbg t.spasm:1: s="Hi\\n\\"\\\\\\x01\\x9b" done']);
		// With a glyph table (an Atari's ATASCII), bytes map through it.
		expect(
			formatText(
				[0x41, 0x9b],
				"xy".padEnd(0x1b, "z") + "!" + "".padEnd(0x80 - 0x1c, "-"),
			),
		).toBe("-!");
	});

	test("dump_text stops before a terminator; unbounded size is capped", () => {
		const m = new FlatMachine();
		m.ram.set([0x48, 0x69, 0x00, 0x21], 0x300);
		const info: DebugInfo = {
			version: 1,
			files: ["t.spasm"],
			channels: [],
			records: [
				{
					address: 0x400,
					kind: "trace",
					items: [["dump_text", 0x300, -1, 0], "|", ["dump_text", 0x300, 1, 0]],
					file: 0,
					line: 1,
					text: "",
				},
			],
		};
		const log: string[] = [];
		const c = attachDebugInfo(m, info, (message) => log.push(message));
		c.traces("*");
		m.fire(0x400);
		expect(log).toEqual(['dbg t.spasm:1: "Hi"|"H"']);
	});

	test("parseDebugInfo rejects bad shapes", () => {
		expect(() => parseDebugInfo("nope")).toThrow(/Not JSON/);
		expect(() => parseDebugInfo('{"version":2}')).toThrow(/version/);
		expect(parseDebugInfo(JSON.stringify(info)).records).toHaveLength(2);
	});
});
