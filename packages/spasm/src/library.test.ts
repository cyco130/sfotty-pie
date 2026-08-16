import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { assemble } from "./assemble.ts";
import { createFileHost } from "./file-host.ts";

// End-to-end exercises of the shipped standard library.
const root = mkdtempSync(join(tmpdir(), "spasm-lib-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function build(source: string, target?: "atari") {
	const entry = join(root, `t${Math.abs(hash(source))}.spasm`);
	mkdirSync(root, { recursive: true });
	writeFileSync(entry, source);
	const result = await assemble(entry, createFileHost({ target }), { target });
	return {
		messages: result.diagnostics.map((d) => d.message),
		bytes: [...result.output],
		debug: result.debugInfo,
	};
}

function hash(s: string): number {
	let h = 0;
	for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
	return h;
}

test("spasm/branch: jne emits a plain branch in range", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/branch"\n.org $0600\nspin:\n\tjne spin\n',
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([0xd0, 0xfe]);
});

test("spasm/branch: jne inverts over a jmp out of range", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/branch"\n.org $0600\nfar:\n.res 200\n\tjne far\n',
	);
	expect(messages).toEqual([]);
	// beq +3 / jmp far
	expect(bytes.slice(200)).toEqual([0xf0, 0x03, 0x4c, 0x00, 0x06]);
});

test("spasm/branch: the whole j-family assembles both forms", async () => {
	const macros = ["jne", "jeq", "jcc", "jcs", "jmi", "jpl", "jvc", "jvs"];
	for (const m of macros) {
		const near = await build(
			`.import "spasm/branch"\n.org $0600\nspin:\n\t${m} spin\n`,
		);
		expect(near.messages).toEqual([]);
		expect(near.bytes).toHaveLength(2);
		const far = await build(
			`.import "spasm/branch"\n.org $0600\ntarget:\n.res 300\n\t${m} target\n`,
		);
		expect(far.messages).toEqual([]);
		expect(far.bytes.slice(300)).toHaveLength(5);
	}
});

test("spasm/branch: kne branches in range, with the flag assert", async () => {
	const { messages, bytes, debug } = await build(
		'.import "spasm/branch"\n.org $0600\nspin:\n\tkne spin\n',
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([0xd0, 0xfe]);
	// The known-flag claim, checked where the branch is.
	expect(debug.records).toHaveLength(1);
	expect(debug.records[0]!.kind).toBe("assert");
	expect(debug.records[0]!.address).toBe(0x600);
});

test("spasm/branch: kne is a plain jmp out of range, no assert", async () => {
	const { messages, bytes, debug } = await build(
		'.import "spasm/branch"\n.org $0600\nfar:\n.res 200\n\tkne far\n',
	);
	expect(messages).toEqual([]);
	expect(bytes.slice(200)).toEqual([0x4c, 0x00, 0x06]);
	expect(debug.records).toEqual([]);
});

test("spasm/branch: relaxation shrinks a forward branch that lands in range", async () => {
	// The target is a forward reference: pass 1 can't size it, later passes
	// settle on the short form.
	const { messages, bytes } = await build(
		'.import "spasm/branch"\n.org $0600\n\tjeq done\n\tnop\ndone:\n',
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([0xf0, 0x01, 0xea]);
});

test("spasm/branch: the compare aliases emit their branch forms", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/branch"\n.org $0600\nspin:\n' +
			"\tbge spin\n\tblt spin\n\tbnz spin\n\tbze spin\n",
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([0xb0, 0xfe, 0x90, 0xfc, 0xd0, 0xfa, 0xf0, 0xf8]);
});

test("spasm/branch: bgt and ble compose their two-branch forms", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/branch"\n.org $0600\nspin:\n\tbgt spin\n\tble spin\n',
	);
	expect(messages).toEqual([]);
	// bgt: beq :+ / bcs spin - ble: beq spin / bcc spin
	expect(bytes).toEqual([0xf0, 0x02, 0xb0, 0xfc, 0xf0, 0xfa, 0x90, 0xf8]);
});

test("spasm/branch: the compare j-forms relax both ways", async () => {
	for (const [m, near] of [
		["jge", [0xb0, 0xfe]],
		["jlt", [0x90, 0xfe]],
		["jgt", [0xf0, 0x02, 0xb0, 0xfc]],
		["jle", [0xf0, 0xfe, 0x90, 0xfc]],
		["jnz", [0xd0, 0xfe]],
		["jze", [0xf0, 0xfe]],
	] as const) {
		const short = await build(
			`.import "spasm/branch"\n.org $0600\nspin:\n\t${m} spin\n`,
		);
		expect(short.messages).toEqual([]);
		expect(short.bytes).toEqual([...near]);
		const far = await build(
			`.import "spasm/branch"\n.org $0600\ntarget:\n.res 300\n\t${m} target\n`,
		);
		expect(far.messages).toEqual([]);
		// Whatever the inverted skip costs, it ends in a jmp to the target.
		expect(far.bytes.slice(-3)).toEqual([0x4c, 0x00, 0x06]);
	}
});

test("spasm/branch: jgt out of range skips over the jmp correctly", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/branch"\n.org $0600\ntarget:\n.res 300\n\tjgt target\n\trts\n',
	);
	expect(messages).toEqual([]);
	// ble :+ (beq +5 / bcc +3) / jmp target / : rts
	expect(bytes.slice(300)).toEqual([
		0xf0, 0x05, 0x90, 0x03, 0x4c, 0x00, 0x06, 0x60,
	]);
});

// spasm/opcodes - the opcode table as data.

test("spasm/opcodes: mnemonic dicts keyed by mode", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/opcodes"\n' +
			".byte lda::immediate, lda::zeropage, lda::absolute, lda::zeropage_x_indexed\n" +
			".byte lda::absolute_x_indexed, lda::absolute_y_indexed, lda::x_indexed_indirect, lda::indirect_y_indexed\n" +
			".byte ldx::zeropage_y_indexed, jmp::indirect, bne::relative, asl::accumulator, nop::implied\n" +
			'.byte .has_key(lda, "implied"), .has_key(sta, "absolute")\n' +
			// A symbol named like a mnemonic does not disturb the instruction.
			"\tlda #lda::immediate\n",
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([
		0xa9, 0xa5, 0xad, 0xb5, 0xbd, 0xb9, 0xa1, 0xb1, 0xb6, 0x6c, 0xd0, 0x0a,
		0xea, 0, 1, 0xa9, 0xa9,
	]);
});

test("spasm/opcodes: the inverse list", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/opcodes"\n' +
			".assert .length(opcodes) = 256\n" +
			'.assert opcodes[$A9]::mnemonic = "lda" && opcodes[$A9]::mode = "immediate"\n' +
			'.assert opcodes[$00]::mnemonic = "brk" && opcodes[$00]::mode = "implied"\n' +
			'.assert opcodes[$0A]::mode = "accumulator" && opcodes[$D0]::mode = "relative"\n' +
			".assert opcodes[$02] = .null && opcodes[$FF] = .null\n" +
			// Round trip: every dict entry appears at its opcode.
			'.assert opcodes[lda::immediate]::mnemonic = "lda"\n' +
			".byte 1\n",
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([1]);
});
