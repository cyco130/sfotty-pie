import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { assemble } from "./assemble.ts";
import { createFileHost } from "./file-host.ts";

// End-to-end exercises of the shipped standard library.
const root = mkdtempSync(join(tmpdir(), "spasm-lib-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function build(
	source: string,
	target?: "atari",
	options: {
		format?: string | false;
		explicitFormat?: boolean;
		lenientDefaultOutput?: boolean;
	} = {},
) {
	const entry = join(root, `t${Math.abs(hash(source))}.spasm`);
	mkdirSync(root, { recursive: true });
	writeFileSync(entry, source);
	const result = await assemble(entry, createFileHost({ target }), {
		target,
		...options,
	});
	return {
		messages: result.diagnostics
			.filter((d) => d.type === "error")
			.map((d) => d.message),
		diagnostics: result.diagnostics,
		bytes: [...result.output],
		debug: result.debugInfo,
		sources: result.sources,
		source,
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

// spasm/move - byte and word moves through A/X/Y.

test("spasm/move: mva/mvx/mvy pass operands through", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/move"\nmva #1, $D01F\nmvx $600,y, $80\nmvy $80,x, $700\n',
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([
		0xa9, 0x01, 0x8d, 0x1f, 0xd0, 0xbe, 0x00, 0x06, 0x86, 0x80, 0xb4, 0x80,
		0x8c, 0x00, 0x07,
	]);
});

test("spasm/move: mwa handles every documented shape pair", async () => {
	const cases: [string, number[]][] = [
		[
			"mwa #$1234, $700",
			[0xa9, 0x34, 0x8d, 0x00, 0x07, 0xa9, 0x12, 0x8d, 0x01, 0x07],
		],
		[
			"mwa $600, $700",
			[0xad, 0x00, 0x06, 0x8d, 0x00, 0x07, 0xad, 0x01, 0x06, 0x8d, 0x01, 0x07],
		],
		[
			"mwa $600,x, $700,y",
			[0xbd, 0x00, 0x06, 0x99, 0x00, 0x07, 0xbd, 0x01, 0x06, 0x99, 0x01, 0x07],
		],
		[
			"mwa $600,y, $80",
			[0xb9, 0x00, 0x06, 0x85, 0x80, 0xb9, 0x01, 0x06, 0x85, 0x81],
		],
		// An immediate with equal halves loads once.
		["mwa #$2828, $700", [0xa9, 0x28, 0x8d, 0x00, 0x07, 0x8d, 0x01, 0x07]],
	];
	for (const [line, expected] of cases) {
		const { messages, bytes } = await build(`.import "spasm/move"\n${line}\n`);
		expect(messages, line).toEqual([]);
		expect(bytes, line).toEqual(expected);
	}
});

test("spasm/move: the indirect shapes are rejected at the argument", async () => {
	// Word moves take simple operands only: an indirect shape would need
	// pointer bumps or an index increment to reach the high byte - clobbers
	// a "move" must not have. `lea` covers reading a pointer's target.
	const srcMessage =
		"`mwa`: `src` must be a word-sized source operand that can be read without clobbering anything";
	const dstMessage =
		"`mwa`: `dst` must be a word-sized destination operand that can be written to without clobbering anything";
	const cases: [string, string[]][] = [
		["mwa ($80),y, $700", [srcMessage]],
		["mwa ($80,x), $700", [srcMessage]],
		["mwa ($80), $700", [srcMessage]],
		["mwa #$1234, ($80,x)", [dstMessage]],
		["mwa $600, ($90),y", [dstMessage]],
		["mwa ($80),y, ($90),y", [srcMessage, dstMessage]],
	];
	for (const [line, expected] of cases) {
		const { messages } = await build(`.import "spasm/move"\n${line}\n`);
		expect(messages, line).toEqual(expected);
	}
});

test("spasm/move: mwa rejects shapes it has no mode for, at the argument", async () => {
	const { messages } = await build('.import "spasm/move"\nmwa #1, #2\n');
	expect(messages).toEqual([
		"`mwa`: `dst` must be a word-sized destination operand that can be written to without clobbering anything",
	]);
});

test("spasm/move: mwx/mwy - the X and Y word moves", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/move"\nmwx #$1234, $80\nmwx $600,y, $80\nmwy #$1234, $700\nmwy $600,x, $80,x\nmwx $600, $700\n',
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([
		0xa2, 0x34, 0x86, 0x80, 0xa2, 0x12, 0x86, 0x81, 0xbe, 0x00, 0x06, 0x86,
		0x80, 0xbe, 0x01, 0x06, 0x86, 0x81, 0xa0, 0x34, 0x8c, 0x00, 0x07, 0xa0,
		0x12, 0x8c, 0x01, 0x07, 0xbc, 0x00, 0x06, 0x94, 0x80, 0xbc, 0x01, 0x06,
		0x94, 0x81, 0xae, 0x00, 0x06, 0x8e, 0x00, 0x07, 0xae, 0x01, 0x06, 0x8e,
		0x01, 0x07,
	]);
	expect(
		(await build('.import "spasm/move"\nmwy #1, ($80),y\n')).messages,
	).toEqual([
		"`mwy`: `dst` must be a word-sized destination operand that can be written to without clobbering anything",
	]);
});

test("spasm/move: a high byte that loses its mode is rejected at the argument", async () => {
	// stx has zero page,Y but no absolute,Y: an unmarked base at $FF puts the
	// high byte at $0100, out of stx's reach. The contract catches it at the
	// call instead of the encoder erroring mid-expansion. sty mirrors with X.
	expect(
		(await build('.import "spasm/move"\nmwx $80, 255,y\n')).messages,
	).toEqual([
		"`mwx`: `dst` must be an operand usable at its high byte (`+& 1`) too",
	]);
	expect(
		(await build('.import "spasm/move"\nmwy $80, 255,x\n')).messages,
	).toEqual([
		"`mwy`: `dst` must be an operand usable at its high byte (`+& 1`) too",
	]);
	// The same base is fine where the mnemonic keeps a mode at $0100.
	const ok = await build('.import "spasm/move"\nmwx $80, 255\nmwy $80, 255\n');
	expect(ok.messages).toEqual([]);
});

const STRADDLE_WARNING =
	"the low byte is zero page indexed (the 6502 wraps the index within page zero) but the high byte at $0100 is absolute indexed - the halves address different words unless the index is 0; `.absolute()` on the base keeps both halves unwrapped, `.zeropage()` wraps both";

test("spasm/move: an unmarked $FF base under wrapping zero-page indexing warns", async () => {
	const warnings = (r: Awaited<ReturnType<typeof build>>) =>
		r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message);
	// zero page,X wraps within page zero on the CPU; the absolute,X high byte
	// at $0100 does not - the halves only agree when the index is zero.
	const r = await build('.import "spasm/move"\nmwa 255,x, $2000\n');
	expect(r.messages).toEqual([]);
	expect(warnings(r)).toEqual([STRADDLE_WARNING]);
	expect(r.bytes).toEqual([
		0xb5, 0xff, 0x8d, 0x00, 0x20, 0xbd, 0x00, 0x01, 0x8d, 0x01, 0x20,
	]);
	// mwx/mwy index zero page through the other register.
	expect(
		warnings(await build('.import "spasm/move"\nmwx 255,y, $2000\n')),
	).toEqual([STRADDLE_WARNING]);
	expect(
		warnings(await build('.import "spasm/move"\nmwy 255,x, $2000\n')),
	).toEqual([STRADDLE_WARNING]);
	// Coherent forms stay quiet: lda/sta have no zero page,Y so a $FF,y word
	// encodes both halves absolute, and a marked zero-page base wraps both
	// halves within the page (a deliberate ring).
	const quiet = await build(
		'.import "spasm/move"\nmwa 255,y, $2000\nmwa #1, 255,y\nmwa .zeropage(255),x, $2000\nmwx .zeropage(255),y, $2000\n',
	);
	expect(quiet.messages).toEqual([]);
	expect(warnings(quiet)).toEqual([]);
});

test("spasm/move: lea materializes each shape's effective address", async () => {
	const cases: [string, number[]][] = [
		// A static address is two immediate stores...
		["lea $1234, $90", [0xa9, 0x34, 0x85, 0x90, 0xa9, 0x12, 0x85, 0x91]],
		// ...and equal halves load once.
		["lea $2828, $90", [0xa9, 0x28, 0x85, 0x90, 0x85, 0x91]],
		// A zero page base wraps within page zero through X (as zp,x
		// instructions do): no carry, high byte a constant 0.
		[
			"lea $80,x, $90",
			[0x8a, 0x18, 0x69, 0x80, 0x85, 0x90, 0xa9, 0x00, 0x85, 0x91],
		],
		// An absolute base carries.
		[
			"lea $600,x, $90",
			[0x8a, 0x18, 0x69, 0x00, 0x85, 0x90, 0xa9, 0x06, 0x69, 0x00, 0x85, 0x91],
		],
		// The mark forces the carry for a page-zero value.
		[
			"lea .absolute($80),x, $90",
			[0x8a, 0x18, 0x69, 0x80, 0x85, 0x90, 0xa9, 0x00, 0x69, 0x00, 0x85, 0x91],
		],
		// Y always carries (lda/sta index zero page through X only).
		[
			"lea $80,y, $90",
			[0x98, 0x18, 0x69, 0x80, 0x85, 0x90, 0xa9, 0x00, 0x69, 0x00, 0x85, 0x91],
		],
		// A zero page pointer dereferences p and p + 1...
		["lea ($80), $90", [0xa5, 0x80, 0x85, 0x90, 0xa5, 0x81, 0x85, 0x91]],
		// ...an absolute pointer (the jmp-style shape) reads linearly...
		[
			"lea ($600), $90",
			[0xad, 0x00, 0x06, 0x85, 0x90, 0xad, 0x01, 0x06, 0x85, 0x91],
		],
		// ...and (p,x) wraps the high pointer byte the way the CPU does.
		["lea ($ff,x), $90", [0xb5, 0xff, 0x85, 0x90, 0xb5, 0x00, 0x85, 0x91]],
		[
			"lea ($80),y, $90",
			[0x98, 0x18, 0x65, 0x80, 0x85, 0x90, 0xa5, 0x81, 0x69, 0x00, 0x85, 0x91],
		],
		[
			"lea $1234, $700",
			[0xa9, 0x34, 0x8d, 0x00, 0x07, 0xa9, 0x12, 0x8d, 0x01, 0x07],
		],
	];
	for (const [line, expected] of cases) {
		const { messages, bytes } = await build(`.import "spasm/move"\n${line}\n`);
		expect(messages, line).toEqual([]);
		expect(bytes, line).toEqual(expected);
	}
});

test("spasm/move: lea rejects operands without an effective address", async () => {
	for (const line of ["lea #5, $90", "lea a, $90", 'lea "hi", $90']) {
		expect(
			(await build(`.import "spasm/move"\n${line}\n`)).messages,
			line,
		).toEqual([
			"`lea`: `src` must be an operand with an effective address - a memory or indirect shape",
		]);
	}
	expect((await build('.import "spasm/move"\nlea $80, #5\n')).messages).toEqual(
		[
			"`lea`: `dst` must be a word-sized destination operand that can be written to without clobbering anything",
		],
	);
});

const PTR_SEAM_WARNING =
	"the pointer sits at unmarked $FF: dereferencing reads its high byte from $00 (the CPU wraps indirection within page zero) but word stores like `mwa` put it at $0100 - `.zeropage()` on the pointer makes the page-zero ring explicit";

test("spasm/move: lea warns on the unmarked-$FF pointer seam", async () => {
	const warnings = (r: Awaited<ReturnType<typeof build>>) =>
		r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message);
	// mwa would store this pointer's high byte at $0100; the CPU dereferences
	// it from $00.
	expect(
		warnings(await build('.import "spasm/move"\nlea ($ff), $90\n')),
	).toEqual([PTR_SEAM_WARNING]);
	expect(
		warnings(await build('.import "spasm/move"\nlea ($ff),y, $90\n')),
	).toEqual([PTR_SEAM_WARNING]);
	// The marked ring wraps on both sides, and an absolute pointer never
	// wraps; (p,x) moves the pointer by X at run time, so $FF is not special.
	const quiet = await build(
		'.import "spasm/move"\nlea (.zeropage($ff)), $90\nlea ($600), $90\nlea ($ff,x), $90\n',
	);
	expect(quiet.messages).toEqual([]);
	expect(warnings(quiet)).toEqual([]);
	// The destination is an ordinary word store, sharing mwa's straddle
	// warning.
	expect(
		warnings(await build('.import "spasm/move"\nlea $1234, 255,x\n')),
	).toEqual([STRADDLE_WARNING]);
});

// The default output: an entry that lays nothing out gets the target's
// format applied, its exports as the output macro's arguments.
test("default output: atari wraps in output_xex, exports are the arguments", async () => {
	const r = await build(
		".code\n.export start:\n\tlda #1\n\trts\n.export load := $3000\n.export init:\n\trts\n",
		"atari",
	);
	expect(r.messages).toEqual([]);
	expect(r.bytes).toEqual([
		0xff, 0xff, 0x00, 0x30, 0x03, 0x30, 0xa9, 0x01, 0x60, 0x60, 0xe0, 0x02,
		0xe3, 0x02, 0x00, 0x30, 0x03, 0x30,
	]);
});

test("default output: no exports is a run-less xex; generic is a raw image", async () => {
	const xex = await build(".code\n\tnop\n", "atari");
	expect(xex.messages).toEqual([]);
	expect(xex.bytes).toEqual([0xff, 0xff, 0x00, 0x20, 0x01, 0x20, 0x60, 0xea]);
	const bin = await build(".code\n.export start:\n\tnop\n.data\n.byte 9\n");
	expect(bin.messages).toEqual([]);
	expect(bin.bytes).toEqual([0xea, 9]);
});

test("default output: an entry that lays itself out, or never leaves OUTPUT, is untouched", async () => {
	const own = await build(
		'.code\n\tnop\n.segment "OUTPUT"\n.emit "CODE"\n',
		"atari",
	);
	expect(own.messages).toEqual([]);
	expect(own.bytes).toEqual([0xea]);
	const plain = await build("\tnop\n.byte 1\n", "atari");
	expect(plain.bytes).toEqual([0xea, 1]);
	// An explicit format against an entry that lays itself out is an error.
	const explicit = await build(
		'.code\n\tnop\n.segment "OUTPUT"\n.emit "CODE"\n',
		"atari",
		{
			format: "xex",
			explicitFormat: true,
		},
	);
	expect(explicit.messages).toEqual([
		'Format "xex" has no effect: the entry lays out its own output (the default output only applies to an entry that emits no segments itself)',
	]);
	// `format: false` never wraps (tooling).
	const off = await build(".code\n\tnop\n", "atari", { format: false });
	expect(off.messages[0]).toContain("never placed");
});

test("default output: unmapped exports are errors at the export; lenient skips them", async () => {
	const src = ".code\n.export strat:\n\trts\n.export .macro m\n.endmacro\n";
	const r = await build(src, "atari");
	expect(r.messages).toEqual([
		'Export "strat" is not a parameter of `output_xex` (start, init, load, zp_start, prefix, output, no_rts) - the default output passes an entry\'s exports as its arguments; call the output macro yourself to keep other exports',
		'Exported macro "m" has no consumer: the entry gets the default output, which passes its exports to `output_xex` (start, init, load, zp_start, prefix, output, no_rts) - call the output macro yourself to keep other exports',
	]);
	const d = r.diagnostics[0]!;
	expect(src.slice(d.start, d.end)).toBe("strat");
	const lenient = await build(src, "atari", { lenientDefaultOutput: true });
	expect(lenient.messages).toEqual([]);
	expect(lenient.bytes).toEqual([
		0xff, 0xff, 0x00, 0x20, 0x01, 0x20, 0x60, 0x60,
	]);
});

test("default output: a `.library` entry is never wrapped - it lays out nothing", async () => {
	// Its groups are dead (nothing imports it), its exports are an API: no
	// "nothing to emit", no unmapped-export errors, an empty output.
	const src =
		'.library\n.group\n.code\n.export foo\nfoo: rts\n.rodata\n.export bar\nbar: .byte 1\n.endgroup\n.export .macro m\n.segment "X"\n.byte 1\n.endmacro\n';
	const r = await build(src, "atari");
	expect(r.messages).toEqual([]);
	expect(r.bytes).toEqual([]);
	const explicit = await build(src, "atari", {
		format: "xex",
		explicitFormat: true,
	});
	expect(explicit.messages).toEqual([
		'Format "xex" has no effect: the entry is a `.library`, which lays out nothing',
	]);
});

test("a dead group's segment switch conjures no segment for what follows", async () => {
	// `.code` inside the (dead) group leaves the current segment name
	// behind; a later definition reads `*`'s attributes there - which must
	// not create a "CODE" segment nobody places.
	const r = await build(
		".library\n.group\n.code\nfoo: rts\n.endgroup\nK = 1\n.export K\n",
		"atari",
	);
	expect(r.messages).toEqual([]);
});

test("default output: `format` picks a format the target knows; a wrapper-side error is reattributed", async () => {
	const bin = await build(".code\n\tnop\n", "atari", { format: "bin" });
	expect(bin.messages).toEqual([]);
	expect(bin.bytes).toEqual([0xea]);
	const bad = await build(".code\n\tnop\n", "atari", { format: "prg" });
	expect(bad.messages[0]).toBe(
		'No default output format "prg" for target "atari" (xex, car, rom, bin) - call an output macro yourself',
	);
	// A diagnostic anchored at a wrapper argument lands on the entry's export.
	const typed = await build('.code\n.export start = "x"\n', "atari");
	expect(typed.messages).toEqual(["`.addr` takes addresses, not a string"]);
	const d = typed.diagnostics.find((x) => x.type === "error")!;
	expect(typed.source.slice(d.start, d.end)).toBe("start");
	expect(d.formatted).toContain(".export start");
	// A raw image's `start` must lie inside the image.
	const outside = await build(".code\n.export start = .addr($9000)\n\tnop\n");
	expect(outside.messages).toEqual(["output_bin: start is outside the image"]);
});

test("atari/output/car: an 8K cartridge with CART header, ROM-stored DATA, and the boot trailer", async () => {
	const src =
		'.import "spasm/mem"\n.code\n.export init:\n' +
		'\tcopy_block .segment("DATA")::load, .segment("DATA")::run, .sizeof(.segment("DATA")::run), unroll: 1\n\trts\n' +
		".export start:\n\trts\n.data\ncounter: .byte 5\n";
	const car = await build(src, "atari", { format: "car" });
	expect(car.messages).toEqual([]);
	const rom = car.bytes.slice(16);
	expect(rom.length).toBe(8192);
	// "CART", type 1 (BE), 32-bit sum of the ROM (BE), 4 reserved.
	expect(car.bytes.slice(0, 8)).toEqual([0x43, 0x41, 0x52, 0x54, 0, 0, 0, 1]);
	const sum = rom.reduce((a, b) => a + b, 0);
	expect(car.bytes.slice(8, 16)).toEqual([
		sum >>> 24,
		(sum >>> 16) & 0xff,
		(sum >>> 8) & 0xff,
		sum & 0xff,
		0,
		0,
		0,
		0,
	]);
	// init at $A000: the user's copy (sub-page loop from the DATA load address
	// to $0700), rts; start at $A00E; trailer: start, 0, option 4, init.
	expect(rom.slice(0, 2)).toEqual([0xa2, 0x00]); // ldx #0
	expect(rom.slice(5, 8)).toEqual([0x9d, 0x00, 0x07]); // sta $0700,x
	expect(rom[13]).toBe(0x60); // rts
	expect(rom.slice(8192 - 6)).toEqual([0x0e, 0xa0, 0x00, 0x04, 0x00, 0xa0]);
	// Without `init`, the init vector is an rts (start copies, like BASIC).
	const noInit = await build(
		".code\n.export start:\n\trts\n.data\n.byte 5\n",
		"atari",
		{ format: "car" },
	);
	expect(noInit.messages).toEqual([]);
	expect(noInit.diagnostics.filter((d) => d.type === "warning")).toEqual([]);
	const nrom = noInit.bytes.slice(16);
	expect(nrom.slice(8192 - 6)).toEqual([0x01, 0xa0, 0x00, 0x04, 0x00, 0xa0]);
	expect(nrom[0]).toBe(0x60); // the init vector's rts
	// The raw flavor is the same image without the header; 16K uses type 2 at $8000.
	const raw = await build(src, "atari", { format: "rom" });
	expect(raw.bytes).toEqual(rom);
	const k16 = await build(
		".code\n.export start:\n\trts\n.export size = 16\n",
		"atari",
		{
			format: "car",
		},
	);
	expect(k16.messages).toEqual([]);
	expect(k16.bytes.length).toBe(16 + 16384);
	expect(k16.bytes[7]).toBe(2);
	expect(k16.bytes.slice(16 + 16384 - 6, 16 + 16384 - 4)).toEqual([0x01, 0x80]); // run vector: start, past the init rts
});

test("spasm/mem: copy_block and zero_block shapes", async () => {
	// Writable code (RWCODE, bin at $200): SMC page loop; unrolled; ptr-lent.
	const r = await build(
		'.import "spasm/mem"\n.segment "RWCODE"\n.export start:\n' +
			"\tcopy_block $2000, $3000, 602\n" +
			"\tzero_block $4000, 300\n" +
			"\tcopy_block $2000, $3000, 10\n" +
			"\tcopy_block $2000, $3000, 602, unroll: 1\n" +
			"\tcopy_block $2000, $3000, 602, ptr: $80\n" +
			"\tcopy_block $2000, $3000, 10, unroll: 1\n",
	);
	expect(r.messages).toEqual([]);
	const b = r.bytes;
	// SMC: lda #>src / sta hi / lda #>dst / sta hi / ldy #2 / ldx #0 / lda src,x
	expect(b.slice(0, 2)).toEqual([0xa9, 0x20]);
	expect(b.slice(10, 17)).toEqual([0xa0, 0x02, 0xa2, 0x00, 0xbd, 0x00, 0x20]);
	// The patched high byte is the lda operand's ($0210) - sta $0210.
	expect(b.slice(2, 5)).toEqual([0x8d, 0x10, 0x02]);
	// Partial page after the page loop: lda $2200,x ... cpx #$5a.
	expect(b.slice(32, 35)).toEqual([0xbd, 0x00, 0x22]);
	expect(b.slice(39, 41)).toEqual([0xe0, 0x5a]);
	// Read-only code without ptr and more than a page: an error.
	const ro = await build(
		'.import "spasm/mem"\n.code\n.export init:\n\tcopy_block $A100, $700, 600\n\trts\n',
		"atari",
		{ format: "car" },
	);
	expect(ro.messages).toEqual([
		"copy_block: a multi-page copy from read-only code needs `ptr:` (4 zero-page bytes) or `unroll: 1`",
	]);
});

test("spasm/segments: init_cold/warm/segments do exactly the format's work", async () => {
	// A cartridge: DATA+RWCODE and ZPDATA+ZPCODE contiguous -> one copy each;
	// BSS/ZPBSS zeroed; the warm set separately.
	const body =
		".export start:\n\trts\n" +
		'.data\n.byte 5\n.segment "RWCODE"\n\tnop\n.segment "WDATA"\n.byte 9\n' +
		'.segment "ZPDATA"\n.byte 3\n.segment "ZPCODE"\n\tnop\n.segment "WZPDATA"\n.byte 7\n' +
		'.bss\n.res 3\n.segment "WBSS"\n.res 5\n.segment "ZPBSS"\n.res 2\n';
	const split = await build(
		'.import "atari/os"\n.import "spasm/branch"\n.import "spasm/segments"\n' +
			".code\n.export init:\n\tlda WARMST\n\tjne warm\n\tinit_cold_segments unroll: 1\n" +
			"warm:\n\tinit_warm_segments unroll: 1\n\trts\n" +
			body,
		"atari",
		{ format: "car" },
	);
	expect(split.messages).toEqual([]);
	const rom = split.bytes.slice(16);
	// lda WARMST; bne warm; copy 2 (DATA+RWCODE) -> $0700; copy 2
	// (ZPDATA+ZPCODE) -> $80; zero 3 at $0703; zero 2 at $83; warm: copy 1
	// -> $0702; copy 1 -> $82; zero 5 at $0706; rts.
	expect(rom.slice(0, 4)).toEqual([0xa5, 0x08, 0xd0, 0x30]);
	expect(rom.slice(9, 12)).toEqual([0x9d, 0x00, 0x07]);
	expect(rom.slice(13, 15)).toEqual([0xe0, 0x02]); // the merged pair
	expect(rom.slice(0x16, 0x18)).toEqual([0x95, 0x80]);
	expect(rom.slice(0x21, 0x24)).toEqual([0x9d, 0x03, 0x07]); // BSS
	expect(rom.slice(0x2d, 0x2f)).toEqual([0x95, 0x83]); // ZPBSS
	expect(rom.slice(0x39, 0x3c)).toEqual([0x9d, 0x02, 0x07]); // WDATA home
	expect(rom.slice(0x51, 0x54)).toEqual([0x9d, 0x06, 0x07]); // WBSS
	expect(rom[0x59]).toBe(0x60);
	// Merged: DATA+RWCODE+WDATA one copy of 3, the zero-page trio one of 3,
	// BSS+WBSS one clear of 8, ZPBSS+WZPBSS one of 2.
	const merged = await build(
		'.import "spasm/segments"\n.code\n.export init:\n\tinit_segments unroll: 1\n\trts\n' +
			body,
		"atari",
		{ format: "car" },
	);
	expect(merged.messages).toEqual([]);
	const m = merged.bytes.slice(16);
	expect(m.slice(9, 11)).toEqual([0xe0, 0x03]);
	expect(m.slice(0x1d, 0x22)).toEqual([0x9d, 0x03, 0x07, 0xe8, 0xe0]);
	expect(m[0x22]).toBe(8);
	// Nothing to do -> nothing emitted (an xex's DATA loads in place).
	const xex = await build(
		'.import "spasm/segments"\n.code\n.export start:\n\tinit_cold_segments\n\tinit_warm_segments\n\tinit_segments\n\trts\n.data\n.byte 1\n',
		"atari",
	);
	expect(xex.messages).toEqual([]);
	expect(xex.bytes.slice(6, 8)).toEqual([0x60, 0x01]); // rts, then DATA
});

test("result.sources lists every file read (no synthetic modules)", async () => {
	const r = await build(
		'.import "spasm/mem"\n.code\n.export start:\n\trts\n',
		"atari",
	);
	const names = r.sources;
	expect(names.some((p) => p.endsWith("/spasm/mem.spasm"))).toBe(true);
	expect(names.some((p) => p.endsWith("/atari/output/xex.spasm"))).toBe(true);
	expect(names.every((p) => !p.includes("\0"))).toBe(true);
});

test("liveness reaches a dead group's scope members through an alias of the scope", async () => {
	// `T = S_` / `T::m` must pull the group like the static `S_::m` would;
	// and when nothing pulls it, the path reads as unresolved, not undefined.
	const lib = join(root, "alias-lib.spasm");
	mkdirSync(root, { recursive: true });
	writeFileSync(
		lib,
		".library\n.group\n.rodata\n.scope S_\nm: .byte 2\n.endscope\n" +
			"T = S_\n.export e = T::m\nuse = T::m\n.ignore use\n.endgroup\n",
	);
	const live = await build(
		'.import "./alias-lib.spasm"\n.code\nstart:\n\tlda e\n\trts\n.export start\n',
		"atari",
	);
	expect(live.messages).toEqual([]);
	// lda $2004; rts; then the group's byte.
	expect(live.bytes.slice(6, 11)).toEqual([0xad, 0x04, 0x20, 0x60, 2]);
	const dead = await build(
		'.import "./alias-lib.spasm"\n.code\nstart:\n\trts\n.export start\n',
		"atari",
	);
	expect(dead.messages).toEqual([]);
});

test("spasm/fits: one predicate per mnemonic, over the opcode table", async () => {
	const build = async (macros: string, calls: string) => {
		const entry = join(root, "fits.spasm");
		mkdirSync(root, { recursive: true });
		writeFileSync(
			entry,
			'.import "spasm/fits" fits\n' +
				macros +
				".org $0600\ntarget: .byte 7\nzp := $80\n" +
				calls,
		);
		const r = await assemble(entry, createFileHost());
		return r.diagnostics
			.filter((d) => d.type === "error")
			.map((d) => d.message);
	};
	const load = ".macro load .operand src: fits::lda\n\tlda src\n.endmacro\n";
	// Every mode `lda` has, with value kinds and the sizes its modes fix.
	expect(
		await build(
			load,
			"\tload #5\n\tload #-1\n\tload target\n\tload $0611\n" +
				"\tload target,x\n\tload target,y\n\tload (zp,x)\n\tload (zp),y\n",
		),
	).toEqual([]);
	// `#label` (a wide address in a byte immediate), a mode `lda` lacks, the
	// accumulator, and an out-of-byte immediate.
	expect(
		await build(
			load,
			"\tload #target\n\tload (target)\n\tload a\n\tload #256\n",
		),
	).toEqual(
		Array(4).fill("`load`: `src` must be an operand usable with 'lda'"),
	);
	// A wide indirection pointer never reaches the contract: the shape
	// rejects it at the call. (The rejected argument is unresolved inside
	// the contract, which then also reports its parameter as undefined -
	// the general errored-argument hazard, not something to assert on.)
	expect((await build(load, "\tload (1000),y\n"))[0]).toBe(
		"An indirect pointer is zeropage-wide - $3E8 does not fit",
	);
	// It generalizes from each mnemonic's own keys: `stx` has zeropage,y but
	// no absolute,y; `asl` takes the accumulator; `jmp` takes `(abs)`;
	// branches take an address but no immediate.
	expect(
		await build(
			".macro stx_ .operand v: fits::stx\n\tstx v\n.endmacro\n" +
				".macro shift .operand v: fits::asl\n\tasl v\n.endmacro\n" +
				".macro jump .operand t: fits::jmp\n\tjmp t\n.endmacro\n",
			"\tstx_ zp,y\n\tshift a\n\tshift target\n\tjump (target)\n\tjump target\n",
		),
	).toEqual([]);
	expect(
		await build(
			".macro stx_ .operand v: fits::stx\n\tstx v\n.endmacro\n" +
				".macro shift .operand v: fits::asl\n\tasl v\n.endmacro\n" +
				".macro branch .operand t: fits::bne\n\tbne t\n.endmacro\n",
			"\tstx_ target,y\n\tshift #1\n\tbranch #1\n",
		),
	).toEqual([
		// One wording per mnemonic - the modes are the manual's business.
		"`stx_`: `v` must be an operand usable with 'stx'",
		"`shift`: `v` must be an operand usable with 'asl'",
		"`branch`: `t` must be an operand usable with 'bne'",
	]);
});

test("spasm/emit: bytes emits into RODATA and yields the label", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/emit" emit\n.org $0600\n\tlda msg\n\trts\n' +
			'\temit::bytes msg, bytes: "Hi"\n',
	);
	expect(messages).toEqual([]);
	// lda msg (RODATA sits at $0200 in the default output), rts, the data.
	expect(bytes).toEqual([0xad, 0x00, 0x02, 0x60, 0x48, 0x69]);
});

test("spasm/emit: words, addrs, and the split_words tables", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/emit" emit\n.org $0600\nmain:\n\trts\n' +
			"\temit::words wtab, words: { $1234, 40000 }\n" +
			"\temit::addrs atab, addrs: { main, main + 1 }\n" +
			"\temit::split_words lo_t, hi_t, words: { main, $1234 }\n",
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([
		0x60, // rts
		0x34,
		0x12,
		0x40,
		0x9c, // wtab: $1234, 40000
		0x00,
		0x06,
		0x01,
		0x06, // atab: main, main + 1
		0x00,
		0x34, // lo_t
		0x06,
		0x12, // hi_t
	]);
});

test("spasm/emit: the instruction flow continues around an emit", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/emit" emit\n.org $0600\n\tlda #1\n' +
			'\temit::bytes t, bytes: { 9 }, segment: "DATA"\n\tlda #2\n\trts\n',
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([0xa9, 0x01, 0xa9, 0x02, 0x60, 0x09]);
});

test("spasm/emit: sources settle through forward references", async () => {
	const { messages, bytes } = await build(
		'.import "spasm/emit" emit\n.org $0600\n\trts\n' +
			"\temit::words w, words: { main }\nmain = $10\n",
	);
	expect(messages).toEqual([]);
	expect(bytes).toEqual([0x60, 0x10, 0x00]);
});

test("spasm/emit: contracts reject bad sources at the call", async () => {
	const overflow = await build(
		'.import "spasm/emit" emit\n.org $0600\n' +
			"\temit::bytes t, bytes: { 1, 300 }\n\trts\n",
	);
	expect(overflow.messages).toEqual([
		"`bytes`: `bytes` must be a string or a list of bytes",
	]);
	// `words` is integer words only - an address table is `addrs`'s job.
	const addressed = await build(
		'.import "spasm/emit" emit\n.org $0600\nmain:\n\trts\n' +
			"\temit::words w, words: { main }\n",
	);
	expect(addressed.messages).toEqual([
		"`words`: `words` must be a list of words",
	]);
	// And `addrs` is addresses only - a list element has no literal form
	// to adopt, so an integer stays an integer.
	const literal = await build(
		'.import "spasm/emit" emit\n.org $0600\n' +
			"\temit::addrs t, addrs: { $0600 }\n\trts\n",
	);
	expect(literal.messages).toEqual([
		"`addrs`: `addrs` must be a list of addresses",
	]);
});

test("spasm/emit: the current segment is rejected as a target", async () => {
	const { messages } = await build(
		'.import "spasm/emit" emit\n.org $0600\n\trts\n.rodata\n' +
			"\temit::bytes t, bytes: { 1 }\n",
	);
	expect(messages).toEqual([
		"`bytes`: `segment` must be a valid segment name other than the current segment",
	]);
});

test("spasm/emit: an unknown target segment fails the contract alone", async () => {
	// The never-placed lint on the poisoned name is an echo of the contract
	// failure and stays suppressed with the rest of the expansion.
	const { messages } = await build(
		'.import "spasm/emit" emit\n.org $0600\n' +
			'\temit::bytes t, bytes: { 1 }, segment: "NOPE"\n\trts\n',
	);
	expect(messages).toEqual([
		"`bytes`: `segment` must be a valid segment name other than the current segment",
	]);
});
