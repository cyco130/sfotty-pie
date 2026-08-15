import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { assemble } from "./assemble.ts";
import { createFileHost } from "./file-host.ts";

// End-to-end exercises of the shipped standard library.
const root = mkdtempSync(join(tmpdir(), "spasm-lib-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function build(source: string) {
	const entry = join(root, `t${Math.abs(hash(source))}.spasm`);
	mkdirSync(root, { recursive: true });
	writeFileSync(entry, source);
	const result = await assemble(entry, createFileHost());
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
