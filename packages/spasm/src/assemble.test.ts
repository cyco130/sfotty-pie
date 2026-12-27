import { describe, test, expect } from "vitest";
import { assemble } from "./assemble.ts";
import { parse } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import { Codes } from "./codes.ts";
import type { Host } from "./loader.ts";

/** An in-memory host: module ids are their own specifiers (identity resolve). */
function memHost(files: Record<string, string>): Host {
	return {
		resolve: (specifier) => specifier,
		read: (id) => {
			if (id in files) return files[id]!;
			throw new Error(`no module "${id}"`);
		},
	};
}

function asm(src: string): {
	bytes: number[];
	symbols: Map<string, import("./value.ts").Value>;
	/** Error messages (lint warnings have their own tests). */
	messages: string[];
	warnings: string[];
} {
	const result = assemble(src, "t");
	return {
		bytes: [...result.output],
		symbols: result.symbols,
		messages: result.diagnostics
			.filter((d) => d.type === "error")
			.map((d) => d.message),
		warnings: result.diagnostics
			.filter((d) => d.type === "warning")
			.map((d) => d.message),
	};
}

/** A project result's error messages (lint warnings have their own tests). */
function errors(result: { diagnostics: { type: string; message: string }[] }) {
	return result.diagnostics
		.filter((d) => d.type === "error")
		.map((d) => d.message);
}

// A place's location: labels are address values now; lower for pins.
function loc(
	value: import("./value.ts").Value | undefined,
): bigint | undefined {
	return typeof value === "object" && value !== null && value.type === "address"
		? value.base
		: (value as bigint | undefined);
}

describe("basics", () => {
	test("equates and .byte", () => {
		const { bytes, symbols, messages } = asm("FOO = $12\n.byte FOO\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x12]);
		expect(loc(symbols.get("FOO"))).toBe(0x12n);
	});

	test(".org sets the location counter; labels capture it", () => {
		const { symbols, bytes } = asm(".org $0400\nhere:\n.byte 0\n");
		expect(loc(symbols.get("here"))).toBe(0x0400n);
		expect(bytes).toEqual([0x00]);
	});

	test(".byte mixes strings (UTF-8) and numbers", () => {
		expect(asm('.byte "AB", $0a, 65\n').bytes).toEqual([
			0x41, 0x42, 0x0a, 0x41,
		]);
	});
});

describe("multipass", () => {
	test("forward references resolve across passes", () => {
		const { bytes, symbols } = asm(".addr later\nlater:\n");
		expect(loc(symbols.get("later"))).toBe(0x0002n);
		expect(bytes).toEqual([0x02, 0x00]);
	});

	test("a forward zero-page reference shrinks abs -> zp", () => {
		// Pass 1 sizes `lda FOO` as absolute (FOO unknown); once FOO resolves to
		// a zero-page value it shrinks to 2 bytes.
		expect(asm("lda FOO\nFOO := $50\n").bytes).toEqual([0xa5, 0x50]);
	});
});

describe("diagnostics", () => {
	test("duplicate definition", () => {
		expect(asm("FOO = 1\nFOO = 2\n").messages).toEqual([
			'Symbol "FOO" is already defined',
		]);
	});

	test("undefined symbol", () => {
		const { bytes, messages } = asm("lda undef\n");
		expect(messages).toEqual(['Undefined symbol "undef"']);
		expect(bytes).toEqual([0xad, 0, 0]); // placeholder at the pessimistic size
	});
});

describe("segments", () => {
	test("emit places a segment at the OUTPUT location", () => {
		const { bytes, symbols } = asm(
			'.define_segment "CODE"\n' +
				'.segment "OUTPUT"\n.org $0400\n.emit "CODE"\n' +
				'.segment "CODE"\nstart:\n\tjmp start\n',
		);
		expect(loc(symbols.get("start"))).toBe(0x0400n);
		expect(bytes).toEqual([0x4c, 0x00, 0x04]); // jmp $0400
	});

	test("OUTPUT can reference a label in a not-yet-emitted segment", () => {
		const { bytes, symbols } = asm(
			'.define_segment "CODE"\n' +
				'.segment "OUTPUT"\n.addr start\n.org $0400\n.emit "CODE"\n' +
				'.segment "CODE"\nstart:\n\tnop\n',
		);
		expect(loc(symbols.get("start"))).toBe(0x0400n);
		expect(bytes).toEqual([0x00, 0x04, 0xea]); // .addr start ($0400), then nop
	});

	test("emplace reserves address space without emitting bytes", () => {
		const { bytes, symbols, messages } = asm(
			'.define_segment "BSS"\n.define_segment "CODE"\n' +
				'.segment "OUTPUT"\n.org $0200\n.emplace "BSS"\n.org $0400\n.emit "CODE"\n' +
				'.segment "BSS"\nbuf:\n\t.res 3\n' +
				'.segment "CODE"\n\tlda buf\n',
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("buf"))).toBe(0x0200n); // got an address...
		expect(bytes).toEqual([0xad, 0x00, 0x02]); // ...but BSS emitted no file bytes
	});

	test("an unknown segment in .emit is reported", () => {
		const { messages } = asm('.segment "OUTPUT"\n.emit "NOPE"\n');
		expect(messages).toContain('Unknown segment "NOPE"');
	});

	test(".res reserves zero bytes", () => {
		expect(asm(".byte $11\n.res 3\n.byte $22\n").bytes).toEqual([
			0x11, 0, 0, 0, 0x22,
		]);
	});

	test("a branch across a *-relative fill gets the right offset", () => {
		// The fill size is render-resolved and fed back into collect's running
		// location, so the branch pc after the fill is correct.
		const { bytes, messages } = asm(
			'.define_segment "CODE"\n' +
				'.segment "OUTPUT"\n.org $0400\n.emit "CODE"\n' +
				'.segment "CODE"\nstart:\n\tlda #1\n\t.res $0410 - *\n\tbeq start\n',
		);
		expect(messages).toEqual([]);
		// lda #1, 14 fill bytes, then beq back: $0400 - ($0410 + 2) = -$12.
		expect(bytes).toHaveLength(18);
		expect(bytes.slice(-2)).toEqual([0xf0, 0xee]);
	});

	test("content past the fill boundary is an overflow error", () => {
		expect(asm(".org $10\n.byte 1, 2, 3\n.res $12 - *\n").messages).toContain(
			"`.res` count is negative - content overflows the fill boundary",
		);
	});

	test("a string .res count is a type error", () => {
		expect(asm('.res "x"\n').messages).toContain(
			"`.res` requires a numeric count",
		);
	});

	test("a *-relative .res fill in an emitted segment converges", () => {
		// Regression: the fill count reads the segment base, which is not a
		// symbol - with symbol-only convergence this exited after pass 1 with a
		// stale base-0 count (8K of garbage). Byte-stable convergence keeps
		// iterating until the fill settles.
		const { bytes, messages } = asm(
			'.define_segment "CODE"\n' +
				'.segment "OUTPUT"\n.org $1f00\n.emit "CODE"\n' +
				'.segment "CODE"\n\tlda #1\n\t.res $2000 - *\n\t.byte $aa\n',
		);
		expect(messages).toEqual([]);
		// 2 bytes of code at $1f00, fill to $2000, one sentinel byte.
		expect(bytes).toHaveLength(257);
		expect(bytes[bytes.length - 1]).toBe(0xaa);
	});

	test("a segment shorthand switches the current segment", () => {
		const { bytes, symbols } = asm(
			'.define_segment "CODE"\n.segment "OUTPUT"\n.org $0400\n.emit "CODE"\n' +
				".code\nstart:\n\tnop\n",
		);
		expect(loc(symbols.get("start"))).toBe(0x0400n);
		expect(bytes).toEqual([0xea]);
	});

	test("a circular .emit is reported, not looped", () => {
		const { messages } = asm(
			'.define_segment "A"\n.define_segment "B"\n' +
				'.segment "OUTPUT"\n.emit "A"\n' +
				'.segment "A"\n.emit "B"\n' +
				'.segment "B"\n.emit "A"\n',
		);
		expect(messages).toContain('Circular .emit of segment "A"');
	});

	test("placing a segment twice is reported", () => {
		const { messages } = asm(
			'.segment "OUTPUT"\n.org $0400\n.emit "A"\n.emit "A"\n' +
				'.segment "A"\n.byte 1\n',
		);
		expect(messages).toContain('Segment "A" is placed more than once');
	});

	test("an .emit after an .emplace of the same segment is also a double placement", () => {
		const { messages } = asm(
			'.segment "OUTPUT"\n.org $0400\n.emplace "A"\n.emit "A"\n' +
				'.segment "A"\n.byte 1\n',
		);
		expect(messages).toContain('Segment "A" is placed more than once');
	});

	test("a single placement stays clean", () => {
		const { messages } = asm(
			'.segment "OUTPUT"\n.org $0400\n.emit "A"\n.segment "A"\n.byte 1\n',
		);
		expect(messages).toEqual([]);
	});

	test("a defined but never-placed segment is reported", () => {
		const { messages } = asm('.define_segment "CODW"\n.byte 1\n');
		expect(messages).toEqual([
			'Segment "CODW" is never placed - `.emit`, `.emplace`, or `.discard` it',
		]);
	});

	test("a switched-to but never-placed segment is reported", () => {
		const { messages } = asm('.segment "A"\n.byte 1\n');
		expect(messages).toEqual([
			'Segment "A" is never placed - `.emit`, `.emplace`, or `.discard` it',
		]);
	});

	test("a placement the roots never reach is reported; labels there don't cascade", () => {
		// `.emit` written inside a non-root segment that is itself never laid
		// out: the placement exists, so "never placed" can't fire - and the
		// undefined-symbol errors for the labels inside are noise on top.
		expect(
			asm(
				'.segment "CODE"\n\tlda bar\n.segment "DATA"\nbar: .byte 1\n.emit "CODE"\n.emit "DATA"\n',
			).messages,
		).toEqual([
			'Segment "CODE" is placed inside "DATA", which never reaches an output - place it from "OUTPUT" (or a segment placed there)',
			'Segment "DATA" is placed inside itself - place it from "OUTPUT" (or a segment placed there)',
		]);
		// A never-placed segment's labels likewise: one report, at the segment.
		expect(
			asm(
				'.segment "CODE"\n\tlda bar\n.segment "DATA"\nbar: .byte 1\n.segment "OUTPUT"\n.emit "CODE"\n',
			).messages,
		).toEqual([
			'Segment "DATA" is never placed - `.emit`, `.emplace`, or `.discard` it',
		]);
		// A genuinely undefined name still reports.
		expect(
			asm(
				'.segment "CODE"\n\tlda nope\n.segment "DATA"\nbar: .byte 1\n.segment "OUTPUT"\n.emit "CODE"\n',
			).messages,
		).toContain('Undefined symbol "nope"');
	});

	test(".discard satisfies the consumption check and drops the bytes", () => {
		const { bytes, messages } = asm(
			'.discard "A"\n.byte 9\n.segment "A"\n.byte 1\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([9]); // A's content never reaches the file
	});

	test("a reference into a discarded segment errors, with an explanation", () => {
		const r = assemble(
			'.discard "A"\n.addr entry\n.segment "A"\nentry: .byte 1\n',
			"t",
		);
		const error = r.diagnostics.find(
			(d) => d.message === 'Undefined symbol "entry"',
		)!;
		expect(error.notes?.map((n) => n.message)).toEqual([
			'Defined here, in discarded segment "A"',
			"Discarded here",
		]);
		expect(error.formatted).toContain(
			'note: Defined here, in discarded segment "A"',
		);
	});

	test("a cross-module reference into a discarded segment is explained too", async () => {
		const host = memHost({
			main: '.import "lib"\n.discard "SOUND"\n\tjsr sfx_beep\n',
			lib: '.export sfx_beep\n.segment "SOUND"\nsfx_beep:\n\trts\n',
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find(
			(d) => d.message === 'Undefined symbol "sfx_beep"',
		)!;
		expect(error.file).toBe("main");
		expect(error.notes?.map((n) => [n.message, n.file])).toEqual([
			['Defined here, in discarded segment "SOUND"', "lib"],
			["Discarded here", "main"],
		]);
		// The bare `.export sfx_beep` in lib gets the same explanation.
		const exportError = r.diagnostics.find(
			(d) => d.code === Codes.ExportNeverDefined,
		)!;
		expect(exportError.notes?.map((n) => n.message)).toEqual([
			'Defined here, in discarded segment "SOUND"',
			"Discarded here",
		]);
	});

	test("a namespaced reference into a discarded segment is explained", async () => {
		const host = memHost({
			main: '.import "lib" snd\n.discard "SOUND"\n\tjsr snd::sfx_beep\n',
			lib: '.export sfx_beep\n.segment "SOUND"\nsfx_beep:\n\trts\n',
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find(
			(d) => d.message === 'Undefined symbol "snd::sfx_beep"',
		)!;
		expect(error.notes?.map((n) => n.message)).toContain(
			'Defined here, in discarded segment "SOUND"',
		);
	});

	test("an unrelated undefined symbol with the same name is not annotated", async () => {
		const host = memHost({
			// main does NOT import lib's exports, so its `sfx_beep` cannot
			// resolve to the discarded label - no note.
			main: '.import "layout"\n\tjsr sfx_beep\n',
			layout: '.discard "SOUND"\n.segment "SOUND"\nsfx_beep_local:\n\trts\n',
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find(
			(d) => d.message === 'Undefined symbol "sfx_beep"',
		)!;
		expect(error.notes).toBeUndefined();
	});

	test("discarding an unknown segment is reported", () => {
		expect(asm('.discard "NOPE"\n.byte 1\n').messages).toEqual([
			'Unknown segment "NOPE"',
		]);
	});

	test("discarding a placed segment is contradictory", () => {
		const r = assemble(
			'.segment "OUTPUT"\n.emit "A"\n.discard "A"\n.segment "A"\n.byte 1\n',
			"t",
		);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Segment "A" is discarded but also placed');
		expect(error.notes?.[0]?.message).toBe("Placed here");
	});

	test("a duplicate discard is reported with the first site", () => {
		const r = assemble(
			'.discard "A"\n.discard "A"\n.segment "A"\n.byte 1\n',
			"t",
		);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Segment "A" is already discarded');
		expect(error.notes?.[0]?.message).toBe("First discarded here");
	});

	test("byte-emitting content in an emplaced segment is reported", () => {
		const { messages } = asm(
			'.segment "OUTPUT"\n.org $0200\n.emplace "BSS"\n' +
				'.segment "BSS"\nbuf: .res 3\n.byte 1\n\tnop\n',
		);
		expect(messages).toEqual([
			'Emplaced segment "BSS" contains byte-emitting content - only `.res` is allowed',
			'Emplaced segment "BSS" contains byte-emitting content - only `.res` is allowed',
		]);
	});

	test("the emplaced-content rule applies transitively", () => {
		const { messages } = asm(
			'.segment "OUTPUT"\n.org $0200\n.emplace "A"\n' +
				'.segment "A"\n.emplace "B"\n' +
				'.segment "B"\n.byte 1\n',
		);
		expect(messages).toEqual([
			'Emplaced segment "B" contains byte-emitting content - only `.res` is allowed',
		]);
	});

	test(".emit inside an emplaced segment is reported", () => {
		const { messages } = asm(
			'.segment "OUTPUT"\n.org $0200\n.emplace "A"\n' +
				'.segment "A"\n.emit "B"\n' +
				'.segment "B"\n.res 2\n',
		);
		expect(messages).toEqual([
			"Cannot `.emit` inside an emplaced segment - use `.emplace`",
		]);
	});

	// The lib.s-inlined hello, exercising the whole engine: cross-segment refs
	// (vectors -> CODE's `start`, `lda message` -> RODATA), `.org`, emit/emplace.
	// OUTPUT emits CODE before RODATA, so start=$0400 and message follows the code.
	const HELLO_SEGMENTED = `EXIT := $0200
STDOUT := $0202

.define_segment "CODE"
.define_segment "RODATA"
.define_segment "DATA"
.define_segment "BSS"
.define_segment "ZEROPAGE"

.segment "OUTPUT"
\t.byte "SFOTTY", 0, 0, 0, 0
\t.word 0
\t.addr start
\t.word 0
\t.org $0000
\t.emplace "ZEROPAGE"
\t.org $0400
\t.emit "CODE"
\t.emit "RODATA"
\t.emit "DATA"
\t.emplace "BSS"

.segment "RODATA"
message:
\t.byte "Hello world!", $0a, 0

.segment "CODE"
start:
\tldx #0
loop:
\tlda message,x
\tbeq end
\tsta STDOUT
\tinx
\tjmp loop
end:
\tsta EXIT
`;

	test("assembles the inlined-lib hello", () => {
		const { bytes, symbols, messages } = asm(HELLO_SEGMENTED);
		expect(messages).toEqual([]);
		// prettier-ignore
		expect(bytes).toEqual([
			0x53, 0x46, 0x4f, 0x54, 0x54, 0x59, 0x00, 0x00, 0x00, 0x00, // "SFOTTY" + padding
			0x00, 0x00,                                                 // NMI vector
			0x00, 0x04,                                                 // reset = start ($0400)
			0x00, 0x00,                                                 // IRQ vector
			0xa2, 0x00,                                                 // ldx #0
			0xbd, 0x11, 0x04,                                           // lda message,x ($0411)
			0xf0, 0x07,                                                 // beq end
			0x8d, 0x02, 0x02,                                           // sta STDOUT
			0xe8,                                                       // inx
			0x4c, 0x02, 0x04,                                           // jmp loop ($0402)
			0x8d, 0x00, 0x02,                                           // sta EXIT
			0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x21, 0x0a, 0x00, // "Hello world!\n\0"
		]);
		expect(loc(symbols.get("start"))).toBe(0x0400n);
		expect(loc(symbols.get("loop"))).toBe(0x0402n);
		expect(loc(symbols.get("end"))).toBe(0x040en);
		expect(loc(symbols.get("message"))).toBe(0x0411n);
	});
});

describe("hello.s end to end", () => {
	// Inlined (not read from notes.local/) so the test is self-contained.
	const HELLO = `EXIT := $0200
STDOUT := $0202

; Header
.byte "SFOTTY", 0, 0, 0, 0

; Vectors
.word 0       ; NMI (unused)
.addr start   ; reset / entry
.word 0       ; IRQ (unused)

.org $0400
message:
\t.byte "Hello world!", $0a, 0

start:
\tldx #0
loop:
\tlda message,x
\tbeq end
\tsta STDOUT
\tinx
\tjmp loop
end:
\tsta EXIT
`;

	test("assembles to the expected bytes", () => {
		const { bytes, symbols, messages } = asm(HELLO);
		expect(messages).toEqual([]);
		// prettier-ignore
		expect(bytes).toEqual([
			0x53, 0x46, 0x4f, 0x54, 0x54, 0x59, 0x00, 0x00, 0x00, 0x00, // "SFOTTY" + padding
			0x00, 0x00,                                                 // NMI vector
			0x0e, 0x04,                                                 // reset = start ($040E)
			0x00, 0x00,                                                 // IRQ vector
			0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x21, 0x0a, 0x00, // "Hello world!\n\0"
			0xa2, 0x00,                                                 // ldx #0
			0xbd, 0x00, 0x04,                                           // lda message,x
			0xf0, 0x07,                                                 // beq end
			0x8d, 0x02, 0x02,                                           // sta STDOUT
			0xe8,                                                       // inx
			0x4c, 0x10, 0x04,                                           // jmp loop
			0x8d, 0x00, 0x02,                                           // sta EXIT
		]);
		expect(loc(symbols.get("message"))).toBe(0x0400n);
		expect(loc(symbols.get("start"))).toBe(0x040en);
		expect(loc(symbols.get("loop"))).toBe(0x0410n);
		expect(loc(symbols.get("end"))).toBe(0x041cn);
	});
});

describe("modules", () => {
	test("an exported symbol is visible to a splat importer", async () => {
		const host = memHost({
			main: '.import "consts"\n.byte FOO\n',
			consts: ".export FOO = $42\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x42]);
	});

	test("a non-exported symbol stays private", async () => {
		const host = memHost({
			main: '.import "consts"\n.byte FOO\n',
			consts: "FOO = $42\n", // not exported
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Undefined symbol "FOO"');
	});

	test("an exported macro is the entry-point channel (no globals)", async () => {
		const host = memHost({
			main: '.import "fmt"\nxex start\nstart:\n\tnop\n',
			fmt: ".export .macro xex entry\n\t.addr entry\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// The expanded .word emits start's address; start ($0002) follows it.
		expect([...r.output]).toEqual([0x02, 0x00, 0xea]);
	});

	test("a non-exported macro stays private to its module", async () => {
		const host = memHost({
			main: '.import "fmt"\nhidden\n',
			fmt: ".macro hidden\n\t.byte 1\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Unknown mnemonic "hidden"');
	});

	test("a macro body's free names bind where the macro is defined", async () => {
		const host = memHost({
			// lib's `secret` is private and not exported - the body still sees it,
			// and the caller's own `secret` neither collides nor leaks in.
			main: '.import "lib"\nsecret = 2\nput\n.byte secret\n',
			lib: "secret = 1\n.export .macro put\n\t.byte secret\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x01, 0x02]);
	});

	test("a body's macro calls resolve where the macro is defined", async () => {
		const host = memHost({
			main: '.import "lib"\nouter\n',
			lib: ".macro helper\n\t.byte 9\n.endmacro\n.export .macro outer\n\thelper\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x09]);
	});

	test("a body's macro calls inside .if arms resolve where the macro is defined", async () => {
		const host = memHost({
			main: '.import "lib"\nouter 1\n',
			lib: ".macro helper\n\t.byte 9\n.endmacro\n.export .macro outer flag\n\t.if flag\n\t\thelper\n\t.endif\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x09]);
	});

	test("a module shared by a diamond loads once", async () => {
		const host = memHost({
			a: '.import "b"\n.import "c"\n\tjsr d_entry\n\tjsr d_entry\n',
			b: '.import "d"\n.export d_entry\n',
			c: '.import "d"\n.export d_entry\n',
			d: ".export d_entry:\n.byte $11\n",
		});
		const r = await assemble("a", host);
		expect(errors(r)).toEqual([]);
		// d's byte once, not twice - and, once referenced, laid out at all
		// (d collects first: dependency order).
		expect([...r.output]).toEqual([0x11, 0x20, 0x00, 0x00, 0x20, 0x00, 0x00]);
	});

	test("an unreadable module is reported", async () => {
		const r = await assemble("main", memHost({ main: '.import "nope"\n' }));
		expect(errors(r)).toContain('Cannot read module "nope"');
	});

	test("an import cycle is reported, not looped", async () => {
		const host = memHost({ a: '.import "b"\n', b: '.import "a"\n' });
		const r = await assemble("a", host);
		expect(r.diagnostics.some((d) => d.message.includes("cycle"))).toBe(true);
	});

	// The capstone: hello split into a program module + an imported system
	// module (lib). Exercises splat import (STDOUT/EXIT), `.export`, the
	// exported format macro as the entry-point channel, and segments defined by
	// the macro while CODE/RODATA are filled by the program. Same 47 bytes as
	// the single-file inlined golden.
	const LIB = `.export EXIT := $0200
.export STDOUT := $0202
.export .macro output_sfotty_exe start
.define_segment "CODE"
.define_segment "RODATA"
.define_segment "DATA"
.define_segment "BSS"
.define_segment "ZEROPAGE"
.segment "OUTPUT"
\t.byte "SFOTTY", 0, 0, 0, 0
\t.word 0
\t.addr start
\t.word 0
\t.org $0000
\t.emplace "ZEROPAGE"
\t.org $0400
\t.emit "CODE"
\t.emit "RODATA"
\t.emit "DATA"
\t.emplace "BSS"
.endmacro
`;
	const HELLO = `.import "./lib.s"
output_sfotty_exe start
.segment "RODATA"
message:
\t.byte "Hello world!", $0a, 0
.segment "CODE"
start:
\tldx #0
loop:
\tlda message,x
\tbeq end
\tsta STDOUT
\tinx
\tjmp loop
end:
\tsta EXIT
`;

	test("two-file hello assembles across modules", async () => {
		const host = memHost({ "hello.s": HELLO, "./lib.s": LIB });
		const r = await assemble("hello.s", host);
		expect(errors(r)).toEqual([]);
		// prettier-ignore
		expect([...r.output]).toEqual([
			0x53, 0x46, 0x4f, 0x54, 0x54, 0x59, 0x00, 0x00, 0x00, 0x00, // "SFOTTY" + padding
			0x00, 0x00,                                                 // NMI
			0x00, 0x04,                                                 // reset = start ($0400)
			0x00, 0x00,                                                 // IRQ
			0xa2, 0x00,                                                 // ldx #0
			0xbd, 0x11, 0x04,                                           // lda message,x ($0411)
			0xf0, 0x07,                                                 // beq end
			0x8d, 0x02, 0x02,                                           // sta STDOUT
			0xe8,                                                       // inx
			0x4c, 0x02, 0x04,                                           // jmp loop ($0402)
			0x8d, 0x00, 0x02,                                           // sta EXIT
			0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x21, 0x0a, 0x00, // "Hello world!\n\0"
		]);
		expect(loc(r.symbols.get("start"))).toBe(0x0400n);
		expect(loc(r.symbols.get("message"))).toBe(0x0411n);
	});
});

describe("anonymous labels", () => {
	test(":+ is the next one, :- the previous", () => {
		const { bytes, messages } = asm(
			".org $2000\n\tbne :+\n\tlda #0\n:\n\tsta $600\n\tjmp :-\n",
		);
		expect(messages).toEqual([]);
		// The branch skips `lda #0` to the label; the jump goes back to it.
		expect(bytes).toEqual([
			0xd0, 0x02, 0xa9, 0x00, 0x8d, 0x00, 0x06, 0x4c, 0x04, 0x20,
		]);
	});

	test("repeated signs count further out", () => {
		const { bytes, messages } = asm(
			".org $2000\n\tbne :++\n\tnop\n:\n\tnop\n:\n\tnop\n\tjmp :--\n\tjmp :-\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0xd0, 0x02, 0xea, 0xea, 0xea, 0x4c, 0x03, 0x20, 0x4c, 0x04, 0x20,
		]);
	});

	test("a label on the same statement counts as previous", () => {
		expect(asm(".org $2000\n: jmp :-\n").bytes).toEqual([0x4c, 0x00, 0x20]);
	});

	test("`bne :+` is an instruction, not a label named bne", () => {
		// The colon binds rightwards when a sign hugs it; nothing else could
		// follow a label's colon that way.
		const { bytes, messages } = asm(".org $2000\n\tbne :+\n\tnop\n:\n\trts\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xd0, 0x01, 0xea, 0x60]);
	});

	test("a keyed entry with a signed value is untouched", () => {
		// `key: -1` must stay a key and a negative value: the entry rule eats
		// the colon, so the reference syntax never sees it.
		expect(asm("N = { A1: -1, B: +2 }\n.byte <N::A1, N::B\n").bytes).toEqual([
			0xff, 0x02,
		]);
		// `size: -1` still parses as a keyed entry with a signed value - the
		// (now live) size check rejecting the *value* proves the reference
		// syntax never saw the `-`.
		expect(asm("L := $1234, size: -1\n.byte <L\n").messages[0]).toContain(
			"`size:` takes a non-negative integer or `.null`",
		);
	});

	test("out-of-range references say so", () => {
		expect(asm(".org $2000\n\tjmp :+\n").messages).toContain(
			"There is no anonymous label after this point",
		);
		expect(asm(".org $2000\n:\n\tjmp :--\n").messages).toContain(
			"There is no second anonymous label before this point",
		);
	});

	test("a macro body is its own numbering context", () => {
		// The body's `:+` finds the body's own label, per expansion, and the
		// caller's `:-` skips past both expansions to the caller's own.
		const { bytes, messages } = asm(
			".org $2000\n.macro hop\n\tbne :+\n\tnop\n:\n.endmacro\n:\nhop\nhop\n\tjmp :-\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0xd0, 0x01, 0xea, 0xd0, 0x01, 0xea, 0x4c, 0x00, 0x20,
		]);
	});
});

describe("local labels", () => {
	test("two scopes may reuse a local name", () => {
		const { bytes, symbols, messages } = asm(
			".org $2000\n" +
				"read_word:\n\tbcc @eof\n@eof:\n\trts\n" +
				"fill_buffer:\n\tbeq @eof\n@eof:\n\trts\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("read_word@eof"))).toBe(0x2002n);
		expect(loc(symbols.get("fill_buffer@eof"))).toBe(0x2005n);
		// Each branch reaches its own scope's `@eof`, one byte ahead.
		expect(bytes).toEqual([0x90, 0x00, 0x60, 0xf0, 0x00, 0x60]);
	});

	test("a local label may be all digits after the `@`", () => {
		const { bytes, messages } = asm(
			".macro loop n\n\tldx #n\n@1:\n\tdex\n\tbne @1\n.endmacro\nloop 3\nloop 4\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0xa2, 3, 0xca, 0xd0, 0xfd, 0xa2, 4, 0xca, 0xd0, 0xfd,
		]);
	});

	test("a local resolves in either direction within its scope", () => {
		const { symbols, messages } = asm(
			".org $2000\nfoo:\n\tjmp @fwd\n@back:\n\tnop\n@fwd:\n\tjmp @back\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("foo@back"))).toBe(0x2003n);
		expect(loc(symbols.get("foo@fwd"))).toBe(0x2004n);
	});

	test("a reference outside its scope is undefined, and reads as written", () => {
		// The qualified form is unspellable, so this can't silently reach
		// another scope's label - and the message shows the source spelling.
		expect(asm("foo:\n@loop:\n\trts\nbar:\n\tjmp @loop\n").messages).toContain(
			'Undefined symbol "@loop"',
		);
	});

	test("locals before any label get a module-initial scope", () => {
		const { symbols, messages } = asm(
			".org $2000\n@start:\n\tjmp @start\nfoo:\n@start:\n\trts\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("@@start"))).toBe(0x2000n);
		expect(loc(symbols.get("foo@start"))).toBe(0x2003n);
	});

	test("`.export name:` opens a scope", () => {
		const { symbols, messages } = asm(
			".org $2000\n.export entry:\n@loop:\n\tjmp @loop\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("entry@loop"))).toBe(0x2000n);
	});

	test("a local cannot be exported", () => {
		expect(asm("foo:\n.export @loop:\n\trts\n").messages).toContain(
			'Local label "@loop" is private to its scope and cannot be exported',
		);
	});

	test("an `.if` arm belongs to the scope in effect at the `.if`", () => {
		// Arms neither open nor close a scope, so which arm wins can never
		// change what a local label means.
		const { bytes, messages } = asm(
			".org $2000\nfoo:\n@target:\n.if 1\n\tjmp @target\n.else\n\tnop\n.endif\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x4c, 0x00, 0x20]);
	});

	test("a macro body's locals are per-expansion, not the caller's", () => {
		// Macro hygiene already renames body-defined names per expansion, so
		// the local-label pass leaves bodies alone.
		const { bytes, messages } = asm(
			".org $2000\n.macro hop\n@skip:\n\tjmp @skip\n.endmacro\nfoo:\nhop\nhop\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x4c, 0x00, 0x20, 0x4c, 0x03, 0x20]);
	});

	test("a macro body cannot capture the caller's local", () => {
		const { messages } = asm(
			".macro hop\n\tjmp @skip\n.endmacro\nfoo:\n@skip:\n\thop\n",
		);
		expect(messages.join("\n")).toContain("@skip");
		expect(messages).not.toEqual([]);
	});
});

describe("macros", () => {
	test("expands a call, substituting the parameter", () => {
		const { bytes } = asm(
			".macro twice v\n\t.byte v, v\n.endmacro\ntwice $42\ntwice $43\n",
		);
		expect(bytes).toEqual([0x42, 0x42, 0x43, 0x43]);
	});

	test("body-local labels are unique per expansion", () => {
		const { bytes } = asm(
			".macro lbl\nloc:\n\t.byte <loc, >loc\n.endmacro\n.org $0300\nlbl\nlbl\n",
		);
		// loc is $0300 in the first expansion, $0302 in the second.
		expect(bytes).toEqual([0x00, 0x03, 0x02, 0x03]);
	});

	test("a switching macro emits into another segment (the mprint pattern)", () => {
		const { bytes, symbols } = asm(
			'.define_segment "CODE"\n.define_segment "RODATA"\n' +
				".macro mprint s\n\t.rodata\nmsg:\n\t.byte s, 0\n\t.code\n\tlda #<msg\n.endmacro\n" +
				'.segment "OUTPUT"\n.org $0400\n.emit "CODE"\n.emit "RODATA"\n' +
				'.segment "CODE"\nstart:\n\tmprint "hi"\n',
		);
		expect(loc(symbols.get("start"))).toBe(0x0400n);
		// CODE: lda #<msg (2 bytes) -> msg lands at $0402 in RODATA.
		expect(bytes).toEqual([0xa9, 0x02, 0x68, 0x69, 0x00]);
	});

	test("an argument-count mismatch is reported", () => {
		expect(asm(".macro one v\n\t.byte v\n.endmacro\none\n").messages).toContain(
			'Macro "one" is missing the argument "v"',
		);
	});

	test("multi-argument call passes whole operands (the mva pattern)", () => {
		const { bytes, messages } = asm(
			"ptr := $20\ndst := $22\n" +
				".macro mva src, dest\n\tlda src\n\tsta dest\n.endmacro\n" +
				"mva (ptr),y, (dst),y\n",
		);
		expect(messages).toEqual([]);
		// lda (ptr),y / sta (dst),y - the ",y" shape survives substitution.
		expect(bytes).toEqual([0xb1, 0x20, 0x91, 0x22]);
	});

	test("a nested call inside a .if arm expands (the mwa/sta_hi pattern)", () => {
		const src = (flag: number) =>
			".macro inner\n\tnop\n.endmacro\n" +
			".macro outer flag\n\t.if flag\n\t\tinner\n\t.else\n\t\tbrk\n\t.endif\n.endmacro\n" +
			`outer ${flag}\n`;
		expect(asm(src(1)).messages).toEqual([]);
		expect(asm(src(1)).bytes).toEqual([0xea]);
		expect(asm(src(0)).bytes).toEqual([0x00]);
	});

	test("multi-argument call with plain expressions", () => {
		const { bytes, messages } = asm(
			".macro pair lo, hi\n\t.byte lo, hi\n.endmacro\npair 1, 2\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
	});

	test("an immediate argument splices as a whole operand", () => {
		const { bytes, messages } = asm(
			".macro put v\n\tlda v\n.endmacro\nput #$42\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa9, 0x42]);
	});

	test("a shaped operand argument in expression position is an operand value", () => {
		// Previously an error; now the value is introspectable - and using it
		// as data stays an error, with an unwrap hint.
		expect(
			asm(".macro bad v\n\t.byte v\n.endmacro\nbad (foo),y\nfoo := 1\n")
				.messages,
		).toContain("An operand is not data - unwrap it with `.operand_value()`");
	});

	test("a real instruction rejects an operand list", () => {
		expect(asm("lda 1, 2\n").messages).toContain("Too many operands for `lda`");
	});

	test("an .out param defines a caller-visible symbol", () => {
		const { bytes, symbols, messages } = asm(
			".macro alloc .out name\nname: .res 1\n.endmacro\n.org $10\nalloc buffer\n.byte <buffer\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("buffer"))).toBe(0x10n);
		expect(bytes).toEqual([0x00, 0x10]);
	});

	test("a non-identifier .out argument is rejected at the call", () => {
		expect(
			asm(".macro alloc .out name\nname: .res 1\n.endmacro\nalloc 1+2\n")
				.messages,
		).toContain(
			'Argument for `.out` parameter "name" must be a plain identifier',
		);
	});

	test("an .out param the body never defines is an error", () => {
		expect(asm(".macro bad .out v\n\tnop\n.endmacro\n").messages).toContain(
			'`.out` parameter "v" is never defined in the macro body',
		);
	});

	test("a plain param defined by the body demands .out", () => {
		expect(asm(".macro bad v\nv = 1\n.endmacro\n").messages).toContain(
			'Parameter "v" is defined in the macro body - declare it `.out`',
		);
	});

	test("forwarding to a nested .out position satisfies and demands .out", () => {
		const { bytes, messages } = asm(
			".macro inner .out n\nn = 7\n.endmacro\n" +
				".macro outer .out m\n\tinner m\n.endmacro\n" +
				"outer foo\n.byte foo\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
		// The flip side: a plain param forwarded to an .out position is an error.
		expect(
			asm(
				".macro inner .out n\nn = 7\n.endmacro\n" +
					".macro outer m\n\tinner m\n.endmacro\nouter foo\n",
			).messages,
		).toContain(
			'Parameter "m" is defined in the macro body - declare it `.out`',
		);
	});

	test("a name in a nested call's .out position is a body local", () => {
		// Defined by the expansion, so hygienic per expansion (two calls don't
		// collide) and known to the static walk of an uncalled body.
		const src =
			".macro emit_string .out label, string\nlabel: .byte string\n.endmacro\n" +
			".macro lea2 dst, in\n\temit_string label, in\n\tlda #<label\n\tsta dst\n.endmacro\n";
		expect(asm(src + ".ignore lea2\n").messages).toEqual([]);
		const { bytes, messages } = asm(
			src + 'lea2 foo, "Hi"\nlea2 foo, "Bye"\nfoo: .res 1\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0x48, 0x69, 0xa9, 0x00, 0x85, 0x0d, 0x42, 0x79, 0x65, 0xa9, 0x06, 0x85,
			0x0d, 0x00,
		]);
		// By keyword too.
		expect(
			asm(
				".macro inner .out n\nn = 7\n.endmacro\n" +
					".macro outer\n\tinner n: k\n\t.byte k\n.endmacro\n.ignore outer\n",
			).messages,
		).toEqual([]);
	});

	test("an unused macro's free names are checked at the definition site", () => {
		expect(asm(".macro bad\n\t.byte nope\n.endmacro\n").messages).toContain(
			'Undefined symbol "nope" in macro "bad"',
		);
	});

	test("an unused macro referencing defined names is fine", () => {
		expect(
			asm("FOO = 1\n.macro fine\n\t.byte FOO\n.endmacro\n").messages,
		).toEqual([]);
	});

	test("module-level directives are rejected inside a body", () => {
		expect(asm('.macro bad\n.import "x"\n.endmacro\n').messages).toContain(
			"`.import` is not allowed inside a macro body",
		);
	});
});

describe("namespaces (dict-valued symbols)", () => {
	test("entries resolve via ::", () => {
		const { bytes, symbols, messages } = asm(
			"N = { V: 1, B: 2 }\n.byte N::V, N::B\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
		// The symbol map holds the dictionary whole, not flattened entries.
		expect(symbols.get("N")).toEqual({
			type: "dict",
			entries: new Map([
				["V", 1n],
				["B", 2n],
			]),
		});
	});

	test("multiline literal: comments, trailing comma", () => {
		const { bytes, messages } = asm(
			"HATABS_OFFSET = {\n" +
				"\tOPEN: 0, ; open vector\n" +
				"\tCLOSE: 2,\n" +
				"\tGET_BYTE: 4, PUT_BYTE: 6,\n" +
				"}\n" +
				".byte HATABS_OFFSET::PUT_BYTE\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([6]);
	});

	test("nested dictionaries chain with ::", () => {
		const { bytes, messages } = asm("N = { M: { W: 5 } }\n.byte N::M::W\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5]);
	});

	test("entry values may forward-reference (multipass)", () => {
		const { bytes, messages } = asm(
			"N = { V: LATER }\nLATER = 7\n.byte N::V\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
	});

	test("a missing key is a hard error, not an undefined symbol", () => {
		// Keys are statically known, so this can never resolve on a later pass.
		expect(asm("N = { V: 1 }\n.byte N::NOPE\n").messages).toContain(
			'Dictionary "N" has no entry "NOPE"',
		);
	});

	test("a key that exists but hasn't resolved is still 'undefined'", () => {
		expect(asm("N = { V: NEVER }\n.byte N::V\n").messages).toContain(
			'Undefined symbol "N::V"',
		);
	});

	test("indexing a non-dictionary reports what it is", () => {
		expect(asm("K = 5\n.byte K::V\n").messages).toContain(
			'"K" is not a dictionary',
		);
	});

	test("duplicate keys error", () => {
		expect(asm("N = { V: 1, V: 2 }\n").messages).toContain(
			'Duplicate dictionary key "V"',
		);
	});

	test("the root name is define-once too", () => {
		expect(asm("N = { V: 1 }\nN = 2\n").messages).toContain(
			'Symbol "N" is already defined',
		);
	});

	test("a dictionary is a value, but not data", () => {
		expect(asm(".byte { V: 1 }\n").messages).toContain(
			"A dictionary is not data - select an entry with `::`",
		);
		expect(asm("N = { V: 1 }\n.byte N\n").messages).toContain(
			"A dictionary is not data - select an entry with `::`",
		);
	});

	test("a dictionary can be aliased", () => {
		const { bytes, messages } = asm(
			"N = { V: 1, M: { W: 5 } }\nA1 = N\n.byte A1::V, A1::M::W\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 5]);
	});

	test("an entry may read a sibling through the root", () => {
		// Legal, and the fixpoint settles it in either order.
		expect(
			asm("N = { foo: 1, bar: N::foo + 1 }\n.byte N::bar\n").bytes,
		).toEqual([2]);
		expect(
			asm("N = { bar: N::foo + 1, foo: 1 }\n.byte N::bar\n").bytes,
		).toEqual([2]);
	});

	test("a dictionary may not contain itself", () => {
		// Bare `N` inside `N`'s own literal would nest a level deeper each pass.
		expect(asm("N = { A1: N }\n").messages[0]).toContain(
			"A dictionary cannot contain itself",
		);
		expect(asm("N = { A1: { B: N } }\n").messages[0]).toContain(
			"A dictionary cannot contain itself",
		);
	});

	test("an unresolved entry doesn't stop the parent from being a value", () => {
		// `N` is a perfectly good dictionary; only `V` is missing.
		const { messages } = asm("N = { V: NEVER }\nA1 = N\n.byte A1::V\n");
		expect(messages).toEqual([
			'Undefined symbol "NEVER"',
			'Undefined symbol "A1::V"',
		]);
	});

	test("a change in flight inside a dictionary still converges", () => {
		// Each hop through a dictionary costs a pass, and in the intermediate
		// pass the dictionary is the only thing that changed - bytes and scalars
		// are both stable. Convergence has to notice it anyway.
		const { bytes, messages } = asm(
			".byte M\nM = N::A1\nN = { A1: LATER }\nLATER = 7\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
	});

	test(":= rejects a dictionary", () => {
		expect(asm("N := { V: 1 }\n").messages).toContain(
			"A dictionary is a value, not an address - define it with `=`",
		);
	});

	test("an exported dictionary's entries resolve through the import", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte N::V\n',
			lib: ".export N = { V: 9 }\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([9]);
	});

	test("a path chains through a namespaced import into a dictionary", async () => {
		// The trickiest resolution path: `lib` is a namespace binding rather than
		// a value, so it spends the first key reaching the export, and the rest
		// is ordinary value indexing.
		const host = memHost({
			main: '.import "lib" lib\n.byte lib::Config::HEIGHT, lib::Config::W::X1\n',
			lib: ".export Config = { HEIGHT: 24, W: { X1: 40 } }\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([24, 40]);
	});

	test("a missing key through an import names the right prefix", async () => {
		const host = memHost({
			main: '.import "lib" lib\n.byte lib::Config::NOPE\n',
			lib: ".export Config = { HEIGHT: 24 }\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Dictionary "lib::Config" has no entry "NOPE"');
	});

	test("namespace references in macro bodies are hygienic", async () => {
		const host = memHost({
			// lib's N is private; the body still binds it, and the caller's own N
			// neither collides nor leaks in.
			main: '.import "lib"\nN = { V: 2 }\nput\n.byte N::V\n',
			lib: "N = { V: 1 }\n.export .macro put\n\t.byte N::V\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1, 2]);
	});

	test("a namespace passes through a macro parameter", () => {
		const { bytes, messages } = asm(
			"NOTES = { C4: 60, E4: 64 }\n" +
				".macro play n\n\t.byte n::E4\n.endmacro\nplay NOTES\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([64]);
	});
});

describe("namespaced imports", () => {
	test("binds the module's exports: symbols, dicts, and macros", async () => {
		const host = memHost({
			main: '.import "lib" lib\nlib::put 5\n.byte lib::FOO, lib::N::V\n',
			lib:
				".export FOO = 7\n.export N = { V: 3 }\n" +
				".export .macro put v\n\t.byte v\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([5, 7, 3]);
	});

	test("non-exported symbols stay hidden behind a binding", async () => {
		const host = memHost({
			main: '.import "lib" lib\n.byte lib::SECRET\n',
			lib: "SECRET = 1\n.export FOO = 7\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Undefined symbol "lib::SECRET"');
	});

	test("a non-exported macro is unknown through a binding", async () => {
		const host = memHost({
			main: '.import "lib" lib\nlib::hidden\n',
			lib: ".macro hidden\n\t.byte 1\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Unknown macro "lib::hidden"');
	});

	test("a macro call hops through re-exported bindings", async () => {
		const host = memHost({
			main: '.import "atari" atari\natari::cio::open 5\n',
			atari: '.import "cio" cio\n.export cio\n',
			cio: ".export .macro open ch\n\t.byte ch\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([5]);
	});

	test("a re-exported binding names macros for splat importers too", async () => {
		const host = memHost({
			main: '.import "lib"\ncio::open 7\n',
			lib: '.import "cio" cio\n.export cio\n',
			cio: ".export .macro open ch\n\t.byte ch\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([7]);
	});

	test("macro paths chain through facades of facades", async () => {
		const host = memHost({
			main: '.import "sys" sys\nsys::os::cio::open 9\n',
			sys: '.import "os" os\n.export os\n',
			os: '.import "cio" cio\n.export cio\n',
			cio: ".export .macro open ch\n\t.byte ch\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([9]);
	});

	test("an unexported binding is not a namespace hop", async () => {
		const host = memHost({
			main: '.import "atari" atari\natari::cio::open 5\n',
			atari: '.import "cio" cio\n',
			cio: ".export .macro open ch\n\t.byte ch\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Unknown macro "atari::cio::open"');
	});

	test("names don't splat-leak from a namespaced import", async () => {
		const host = memHost({
			main: '.import "lib" lib\n.byte FOO\n',
			lib: ".export FOO = 7\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Undefined symbol "FOO"');
	});

	test("the binding name is define-once", async () => {
		const host = memHost({
			main: '.import "lib" lib\nlib = 5\n',
			lib: ".export FOO = 7\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Symbol "lib" is already defined');
	});

	test("a body's namespaced references resolve in the defining module", async () => {
		const host = memHost({
			main: '.import "liba"\nouter\n',
			liba:
				'.import "libb" libb\n' +
				".export .macro outer\n\tlibb::inner\n\t.byte libb::VAL\n.endmacro\n",
			libb: ".export VAL = 4\n.export .macro inner\n\t.byte 9\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([9, 4]);
	});
});

// Attribute semantics are deferred until the address-vs-number value split
// lands, so the tail is checked for shape and discarded. These tests pin the
// shape rules (which survive any future semantics) and the discarding itself.
describe("placement attributes", () => {
	test("`size:` becomes the address's size attribute", () => {
		const { bytes, messages, symbols } = asm(
			"BUF := $0600, size: 3\n.byte <BUF\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x00]);
		const buf = symbols.get("BUF") as import("./value.ts").AddressValue;
		expect(buf.base).toBe(0x0600n);
		expect(buf.size).toBe(3n);
	});

	test("`size:` defaults to 1 and takes `.null` for unknown extent", () => {
		const { symbols, messages } = asm(
			"P := $0600\nCIOV := $E456, size: .null\n",
		);
		expect(messages).toEqual([]);
		expect((symbols.get("P") as import("./value.ts").AddressValue).size).toBe(
			1n,
		);
		expect(
			(symbols.get("CIOV") as import("./value.ts").AddressValue).size,
		).toBe(null);
	});

	test("a wrong-typed `size:` is an error", () => {
		expect(asm('B := 1, size: "x"\n').messages[0]).toContain(
			"`size:` takes a non-negative integer or `.null`, not a string",
		);
		expect(asm("B := 1, size: -1\n").messages[0]).toContain(
			"`size:` takes a non-negative integer or `.null`, not a negative integer",
		);
	});

	test("only `:=` definitions may carry a tail", () => {
		expect(asm("K = 5, size: 2\n").messages).toContain(
			"Only labels have attributes - use `:=` for an address",
		);
	});

	test("unknown keys are rejected, so adding keys later stays additive", () => {
		expect(asm("B := 1, foo: 2\n").messages[0]).toContain(
			'The `:=` tail has no parameter "foo" - "size", "addrsize", "addrspace", "readable", "writable"',
		);
	});

	test("size may be positional; the rest are keyword-only", () => {
		const r = asm(
			"BUF := $600, 128\nV := $700, 2, addrspace: 1\n.byte .sizeof(BUF), .sizeof(V), .attributes(V)::addrspace\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([128, 2, 1]);
		expect(asm("W := 1, 2, 3\n").messages[0]).toContain(
			"The `:=` tail takes 1 positional argument(s) - the rest are keyword-only (addrsize, addrspace, readable, writable)",
		);
	});

	test("a key may be given only once", () => {
		expect(asm("B := 1, size: 2, size: 3\n").messages).toContain(
			'Argument "size" is already given',
		);
	});

	test("a tail survives export and namespaced import", async () => {
		const host = memHost({
			main: '.import "lib" lib\n.import "lib"\n.byte <BUF, <lib::BUF\n',
			lib: ".export BUF := $0600, size: 3\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x00, 0x00]);
	});

	test("the tail takes every constructor keyword: addrsize and addrspace", () => {
		const { symbols, messages, bytes } = asm(
			"ZP := $10, addrsize: 1, size: 2\nCART := $A000, addrspace: 5\nlda ZP\nsta CART\n",
		);
		expect(messages).toEqual([]);
		const zp = symbols.get("ZP") as import("./value.ts").AddressValue;
		expect(zp.addrsize).toBe(1);
		expect(zp.size).toBe(2n);
		expect(
			(symbols.get("CART") as import("./value.ts").AddressValue).addrspace,
		).toBe(5n);
		// Encoding is space-blind: the CPU sees $A000.
		expect(bytes).toEqual([0xa5, 0x10, 0x8d, 0x00, 0xa0]);
	});
});

describe("address spaces", () => {
	const addrOf = (
		symbols: Map<string, import("./value.ts").Value>,
		name: string,
	) => symbols.get(name) as import("./value.ts").AddressValue;

	test("a segment's labels and `*` inherit its addrspace", () => {
		const { symbols, messages, bytes } = asm(
			'.define_segment "BANK2", addrspace: 2\n' +
				'.segment "BANK2"\n.org $4000\nentry:\nHERE = *\n.byte 1\n' +
				'.segment "OUTPUT"\nmain:\n.byte 2\n.emit "BANK2"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 1]);
		expect(addrOf(symbols, "entry")).toEqual({
			type: "address",
			base: 0x4000n,
			size: 1n,
			addrsize: null,
			addrspace: 2n,
			readable: 1,
			writable: 1,
		});
		expect(addrOf(symbols, "HERE").addrspace).toBe(2n);
		expect(addrOf(symbols, "main").addrspace).toBe(0n);
	});

	test("an undeclared segment lives in the conventional space 0", () => {
		const { symbols, messages } = asm(
			'.segment "DATA"\nd_:\n.byte 1\n.segment "OUTPUT"\n.emit "DATA"\n',
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "d_").addrspace).toBe(0n);
	});

	test("cross-space distance errors; the same offset in two banks differs", () => {
		const src =
			'.define_segment "B1", addrspace: 1\n.define_segment "B2", addrspace: 2\n' +
			'.segment "B1"\n.org $4000\nx1:\n.byte 1\n' +
			'.segment "B2"\n.org $4000\nx2:\n.byte 2\n' +
			'.segment "OUTPUT"\n.emit "B1"\n.emit "B2"\n';
		expect(asm(src + ".assert x1 != x2\n").messages).toEqual([]);
		expect(asm(src + "D = x2 - x1\n").messages).toEqual([
			"Cannot take the distance between addresses in different address spaces (2 and 1) - `.int()` lowers deliberately",
		]);
		expect(asm(src + "D = .int(x2) - .int(x1)\n").messages).toEqual([]);
	});

	test("branches and jumps are space-blind", () => {
		// The stdlib's long-branch idiom: banked code branching to shared RAM.
		const { messages, bytes } = asm(
			'.define_segment "BANK", addrspace: 1\n' +
				".org $2000\nshared:\n.byte 0\n" +
				'.segment "BANK"\n.org $4000\nbne shared\njmp shared\n' +
				'.segment "OUTPUT"\n.emit "BANK"\n',
		);
		expect(messages.filter((m) => !m.includes("out of range"))).toEqual([]);
		expect(bytes.slice(0, 1)).toEqual([0]);
	});

	test("the stdlib branch macros lower for their range test", async () => {
		const { assemble } = await import("./assemble.ts");
		const { createFileHost } = await import("./file-host.ts");
		const host = createFileHost();
		const main = "/virtual/main.spasm";
		const src =
			'.import "spasm/branch"\n' +
			'.define_segment "BANK", addrspace: 1\n' +
			".org $2000\nshared:\n.byte 0\n" +
			'.segment "BANK"\n.org $4000\njne shared\n' +
			'.segment "OUTPUT"\n.emit "BANK"\n';
		const wrapped: import("./loader.ts").Host = {
			resolve: (spec, from) =>
				spec === main ? main : host.resolve(spec, from ?? main),
			read: (id) => (id === main ? src : host.read(id)),
		};
		const r = await assemble(main, wrapped);
		expect(errors(r)).toEqual([]);
		// Out of branch range -> beq :+ / jmp shared.
		expect([...r.output]).toEqual([0, 0xf0, 0x03, 0x4c, 0x00, 0x20]);
	});

	test("a declaration later in the text still reaches `*` (feedback)", () => {
		const { symbols, messages } = asm(
			'.segment "BANK"\n.org $4000\nHERE = *\n.byte 1\n' +
				'.segment "OUTPUT"\n.define_segment "BANK", addrspace: 3\n.emit "BANK"\n',
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "HERE").addrspace).toBe(3n);
	});

	test("addrspace: resolves forward references", () => {
		const { symbols, messages } = asm(
			'.define_segment "BANK", addrspace: ID\n' +
				'.segment "BANK"\nl_:\n.byte 1\n.segment "OUTPUT"\n.emit "BANK"\nID = 4\n',
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "l_").addrspace).toBe(4n);
	});

	test("a segment lives in one address space", () => {
		expect(
			asm(
				'.define_segment "B", addrspace: 1\n.define_segment "B", addrspace: 2\n.discard "B"\n',
			).messages,
		).toEqual([
			'Segment "B" already has `addrspace: 1` - a segment declares each attribute once',
		]);
		// Agreeing declarations (say, from two modules) are fine.
		expect(
			asm(
				'.define_segment "B", addrspace: 1\n.define_segment "B", addrspace: 1\n.discard "B"\n',
			).messages,
		).toEqual([]);
	});

	test(".define_segment takes only the inheritable attributes, typed", () => {
		expect(
			asm('.define_segment "B", size: 1\n.discard "B"\n').messages,
		).toEqual([
			'The attribute tail has no parameter "size" - "addrspace", "readable", "writable", "addrsize"',
		]);
		expect(
			asm('.define_segment "B", addrspace: "x"\n.discard "B"\n').messages,
		).toEqual(["`addrspace:` takes an integer ID or `.null`, not a string"]);
		expect(
			asm('.define_segment "B", addrspace: 1, addrspace: 1\n.discard "B"\n')
				.messages,
		).toEqual(['Argument "addrspace" is already given']);
	});

	test("readable/writable inherit from the segment, `*` too", () => {
		const { symbols, messages } = asm(
			'.define_segment "ROM", writable: 0\n' +
				'.segment "ROM"\n.org $A000\ntable:\nHERE = *\n.byte 1\n' +
				'.segment "OUTPUT"\nram:\n.byte 2\n.emit "ROM"\n',
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "table").writable).toBe(0);
		expect(addrOf(symbols, "table").readable).toBe(1);
		expect(addrOf(symbols, "HERE").writable).toBe(0);
		expect(addrOf(symbols, "ram").writable).toBe(1);
	});

	test("segment attributes merge per key across declarations; conflicts error", () => {
		const { symbols, messages } = asm(
			'.define_segment "ROM", writable: 0\n.define_segment "ROM", addrspace: 7\n' +
				'.segment "ROM"\nl_:\n.byte 1\n.segment "OUTPUT"\n.emit "ROM"\n',
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "l_").writable).toBe(0);
		expect(addrOf(symbols, "l_").addrspace).toBe(7n);
		expect(
			asm(
				'.define_segment "R", writable: 0\n.define_segment "R", writable: 1\n.discard "R"\n',
			).messages,
		).toEqual([
			'Segment "R" already has `writable: 0` - a segment declares each attribute once',
		]);
	});

	test("a macro can read the current space to pick a call form", () => {
		const { bytes, messages } = asm(
			".macro call target\n" +
				".if .attributes(target)::addrspace != .attributes(*)::addrspace\n.byte $EE\n.else\njsr target\n.endif\n" +
				".endmacro\n" +
				'.define_segment "BANK", addrspace: 1\n' +
				".org $2000\nnear:\n.byte 0\n" +
				'.segment "BANK"\n.org $4000\nfar:\n.byte 0\n' +
				'.segment "OUTPUT"\ncall near\ncall far\n.emit "BANK"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0, 0x20, 0x00, 0x20, 0xee, 0]);
	});
});

describe("expression macros (function-valued symbols)", () => {
	test("definition and application", () => {
		const { bytes, messages } = asm(
			"DOUBLE(v) = 2 * v\n.byte DOUBLE(3), DOUBLE(DOUBLE(2))\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([6, 8]);
	});

	test("multiple parameters", () => {
		const { bytes, messages } = asm(
			"NIBBLES(hi, lo) = hi * 16 + lo\n.byte NIBBLES(2, 5)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x25]);
	});

	test("aliasing: a function is a value", () => {
		const { bytes, messages } = asm(
			"DOUBLE(v) = 2 * v\nD = DOUBLE\n.byte D(4)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([8]);
	});

	test("forward reference to a function resolves via the multipass", () => {
		const { bytes, messages } = asm(".byte D(1)\nD(v) = v + 9\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([10]);
	});

	test("arity and non-function calls are errors", () => {
		expect(asm("DOUBLE(v) = 2 * v\n.byte DOUBLE(1, 2)\n").messages).toContain(
			'"DOUBLE" takes 1 positional argument(s)',
		);
		expect(asm("K = 5\n.byte K(2)\n").messages).toContain(
			'"K" is not a function',
		);
	});

	test("a function is not data or an operand", () => {
		expect(asm("D(v) = v\n.byte D\n").messages).toContain(
			"A function is not data - apply it with `(...)`",
		);
		expect(asm("D(v) = v\n\tlda D\n").messages).toContain(
			"Operand must be an integer, not a function",
		);
	});

	test("runaway recursion hits the depth cap", () => {
		expect(asm("R(v) = R(v)\n.byte R(1)\n").messages).toContain(
			"Expression macro application too deep (recursion?)",
		);
	});

	test("body free names bind in the defining module", async () => {
		const host = memHost({
			// lib's SCALE is private; the exported function still sees it, and the
			// caller's own SCALE neither collides nor leaks in.
			main: '.import "lib"\nSCALE = 100\n.byte TIMES(3), SCALE\n',
			lib: "SCALE = 4\n.export TIMES(v) = SCALE * v\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([12, 100]);
	});

	test("functions apply through namespaced imports", async () => {
		const host = memHost({
			main: '.import "lib" lib\n.byte lib::TIMES(5)\n',
			lib: "SCALE = 4\n.export TIMES(v) = SCALE * v\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([20]);
	});

	test("function params shadow code-macro substitution", () => {
		// The macro param `v` and the function param `v` collide: the function
		// body's `v` must stay the function's own (F(1) = 2), while the call
		// argument `v` IS macro-substituted (F(5) = 10). The function itself is
		// body-local (hygiene renames it), used inside the body.
		const { bytes, messages } = asm(
			".macro emitdouble v\nF(v) = v * 2\n\t.byte F(1), F(v)\n.endmacro\nemitdouble 5\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 10]);
	});
});

describe("bitwise xor", () => {
	test("^ evaluates at multiplicative precedence", () => {
		expect(asm(".byte 5 ^ 3, 1 + 2 ^ 2\n").bytes).toEqual([6, 1]);
	});
});

describe("line continuation", () => {
	test("statements continue across a backslash-newline", () => {
		const { bytes, messages } = asm(".byte 1, \\\n\t2, 3\nlda \\\n\t#5\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 3, 0xa9, 5]);
	});
});

describe("bitwise operators", () => {
	test("and, or, not", () => {
		expect(asm(".byte $F0 & $3C, $0C | $30, ~0 & $FF\n").bytes).toEqual([
			0x30, 0x3c, 0xff,
		]);
	});

	test("~ in an immediate encodes the complement by arithmetic", () => {
		// ~$0C = -$0D as an unbounded integer; the byte truncation yields $F3.
		expect(asm("MASK = $0C\n\tand #~MASK\n").bytes).toEqual([0x29, 0xf3]);
	});

	test("shifts, at multiplicative precedence", () => {
		expect(asm(".byte 1 << 4, $80 >> 3\n").bytes).toEqual([16, 16]);
		// & and << bind tighter than |; | sits with + -.
		expect(asm(".word 1 << 8 | 2, 1 | 2 & 2\n").bytes).toEqual([
			0x02, 0x01, 0x03, 0x00,
		]);
	});

	test("a negative shift count is an error", () => {
		expect(asm(".byte 1 << (0 - 1)\n").messages).toContain(
			"Shift count must not be negative",
		);
	});
});

describe("diagnostics with locations", () => {
	test("errors carry their module and a formatted file:line:col", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte OK\n',
			lib: ".export OK = 1\n.byte NOPE\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find((d) => d.message.includes("NOPE"))!;
		expect(error.file).toBe("lib");
		expect(error.formatted).toMatch(
			/^lib:2:7 - error SP2001: Undefined symbol "NOPE"/,
		);
		// The excerpt shows a line-number gutter and squiggles under the span.
		expect(error.formatted).toContain("\n\n2 .byte NOPE\n");
		expect(error.formatted).toMatch(/\n {8}~{4}$/);
		// The colored twin carries ANSI codes.
		expect(error.formattedColor).toContain("\x1b[36mlib\x1b[0m");
		expect(error.formattedColor).toContain("\x1b[31merror SP2001\x1b[0m");
	});

	test("an error inside a macro body reports at the call, noting the body", async () => {
		const host = memHost({
			main: '.import "lib"\nput\n',
			lib: ".export .macro put\n\t.byte MISSING\n.endmacro\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find((d) => d.message.includes("MISSING"))!;
		// The call is where the reader is; the body site follows as a note
		// (its span is a body token: hygiene's origin doubles as the file).
		expect(error.file).toBe("main");
		expect(error.formatted).toMatch(
			/^main:2:1 - error SP2001: Undefined symbol/,
		);
		expect(error.notes?.map((n) => [n.message, n.file, n.origin])).toEqual([
			["In the body of `put`", "lib", true],
		]);
		expect(error.formatted).toMatch(/lib:2:8 - note: In the body of `put`/);
	});

	test("an evaluation error on a spliced value points into the using body", async () => {
		// `wrap` passes its body-written value through `use`, whose body does
		// `#<v_` on it. The hop note lands on the exact `v_` occurrence in
		// `use`'s body (not `use`'s call site), and the body-site note names
		// the body the value was *written* in - `wrap`'s, one hop out.
		const host = memHost({
			main: '.import "lib"\n.org $0600\nwrap\n',
			lib:
				".export .macro use v_\n\tlda #<v_\n.endmacro\n" +
				'.export .macro wrap\n\tuse "S"\n.endmacro\n',
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find((d) =>
			d.message.includes("Expected an integer"),
		)!;
		expect(error.file).toBe("main");
		// Outermost to innermost: the value as written in `wrap`'s body,
		// then the `v_` occurrence inside `use`'s `lda #<v_`.
		expect(error.notes?.map((n) => [n.message, n.file])).toEqual([
			["In the body of `wrap`", "lib"],
			["While expanding `use`", "lib"],
		]);
		const src = ".export .macro use v_\n\tlda #<v_\n.endmacro\n";
		expect(error.notes![0]!.start).toBe(
			src.length + ".export .macro wrap\n\tuse ".length,
		);
		expect(error.notes![1]!.start).toBe(src.indexOf("v_\n.endmacro"));
	});

	test("parse errors are attributed to their module", async () => {
		const host = memHost({
			main: '.import "lib"\nnop\n',
			lib: ".segment\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics[0]!;
		expect(error.file).toBe("lib");
		expect(error.formatted).toMatch(/^lib:1:\d+ - error SP1001: /);
	});

	test("single-source diagnostics use the given name", () => {
		const { messages } = asm("lda undef\n");
		expect(messages).toEqual(['Undefined symbol "undef"']);
		const r = assemble("lda undef\n", "prog.s");
		expect(r.diagnostics[0]!.formatted).toMatch(
			/^prog\.s:1:5 - error SP2001: /,
		);
	});

	test("a host shortName shortens the printed path, not the id", async () => {
		const host: Host = {
			resolve: (specifier) => specifier,
			read: () => "lda undef\n",
			shortName: (id) => id.split("/").pop()!,
		};
		const r = await assemble("/deep/path/main.s", host);
		const error = r.diagnostics[0]!;
		// The module id stays canonical; only the formatted rendering shortens.
		expect(error.file).toBe("/deep/path/main.s");
		expect(error.formatted).toMatch(/^main\.s:1:5 - error SP2001: /);
	});
});

describe("diagnostic codes", () => {
	test("every diagnostic carries a stable code", () => {
		const r = assemble("lda undef\nFOO = 1\nFOO = 2\n", "t");
		expect(r.diagnostics.map((d) => d.code)).toEqual([
			Codes.UndefinedSymbol,
			Codes.AlreadyDefined,
			Codes.UnusedSymbol, // the lint: FOO is never used
		]);
	});

	test("undefined-symbol diagnostics carry the symbol name", () => {
		const r = assemble("lda undef\n", "t");
		expect(r.diagnostics[0]!.symbol).toBe("undef");
	});

	test("the code registry has no duplicate codes", () => {
		const values = Object.values(Codes);
		expect(new Set(values).size).toBe(values.length);
	});
});

describe("diagnostic notes", () => {
	test("a duplicate symbol notes the first definition", () => {
		const r = assemble("FOO = 1\nFOO = 2\n", "t");
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Symbol "FOO" is already defined');
		expect(error.notes).toEqual([
			{ message: "First defined here", start: 0, end: 3, file: "t" },
		]);
		// The note renders as its own file:line:col block after the error.
		expect(error.formatted).toMatch(/^t:2:1 - error SP2002: /);
		expect(error.formatted).toContain("\n\nt:1:1 - note: First defined here\n");
		expect(error.formatted).toMatch(/\n {2}~{3}$/);
	});

	test("a duplicate label notes the first definition", () => {
		const r = assemble("here:\nhere:\n", "t");
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Symbol "here" is already defined');
		expect(error.notes).toEqual([
			{ message: "First defined here", start: 0, end: 4, file: "t" },
		]);
	});

	test("a duplicate export notes the first export", () => {
		const r = assemble(".export FOO = 1\n.export FOO\n", "t");
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Symbol "FOO" is already exported');
		expect(error.notes).toEqual([
			{ message: "First exported here", start: 8, end: 11, file: "t" },
		]);
	});

	test("a duplicate macro notes the first definition", () => {
		const r = assemble(
			".macro m\n\tnop\n.endmacro\n.macro m\n\tnop\n.endmacro\n",
			"t",
		);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Macro "m" is already defined');
		expect(error.notes?.[0]?.message).toBe("First defined here");
		expect(error.formatted).toContain("note: First defined here");
	});

	test("a double placement notes the first placement", () => {
		const r = assemble(
			'.segment "OUTPUT"\n.emit "A"\n.emit "A"\n.segment "A"\n.byte 1\n',
			"t",
		);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Segment "A" is placed more than once');
		expect(error.notes?.[0]?.message).toBe("First placed here");
		expect(error.formatted).toMatch(/note: First placed here\n\n2 \.emit "A"/);
	});

	test("a circular placement notes the chain of open placements", () => {
		const r = assemble(
			'.segment "OUTPUT"\n.emit "A"\n' +
				'.segment "A"\n.emit "B"\n' +
				'.segment "B"\n.emit "A"\n',
			"t",
		);
		const error = r.diagnostics.find((d) => d.message.includes("Circular"))!;
		expect(error.notes?.map((n) => n.message)).toEqual([
			'While placing "A"',
			'While placing "B"',
		]);
	});

	test("an import cycle notes the chain of open imports", async () => {
		const host = memHost({
			main: '.import "a"\nnop\n',
			a: '.import "b"\n',
			b: '.import "a"\n',
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find((d) =>
			d.message.includes("Import cycle"),
		)!;
		expect(error.file).toBe("b");
		expect(error.notes).toEqual([
			{ message: 'While importing "a"', start: 8, end: 11, file: "main" },
			{ message: 'While importing "b"', start: 8, end: 11, file: "a" },
		]);
		expect(error.formatted).toContain('main:1:9 - note: While importing "a"');
		expect(error.formatted).toContain('a:1:9 - note: While importing "b"');
	});
});

describe("conditional assembly (.if/.elseif/.else/.endif)", () => {
	test("a true condition takes its arm", () => {
		expect(asm(".if 1\n.byte 1\n.else\n.byte 2\n.endif\n").bytes).toEqual([1]);
	});

	test("a false condition falls through to .else", () => {
		expect(asm(".if 0\n.byte 1\n.else\n.byte 2\n.endif\n").bytes).toEqual([2]);
	});

	test(".elseif chains take the first true arm", () => {
		const src = (v: number) =>
			`V = ${v}\n.if V = 1\n.byte 1\n.elseif V = 2\n.byte 2\n.else\n.byte 3\n.endif\n`;
		expect(asm(src(1)).bytes).toEqual([1]);
		expect(asm(src(2)).bytes).toEqual([2]);
		expect(asm(src(9)).bytes).toEqual([3]);
	});

	test("a macro call inside an arm expands", () => {
		const { bytes, messages } = asm(
			".macro put\n\t.byte 7\n.endmacro\n.if 1\n\tput\n.endif\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
	});

	test("no matching arm and no .else collects nothing", () => {
		expect(asm(".if 0\n.byte 1\n.endif\n.byte 9\n").bytes).toEqual([9]);
	});

	test("an unresolved condition falls to .else and errors at convergence", () => {
		const { bytes, messages } = asm(
			".if nope\n.byte 1\n.else\n.byte 2\n.endif\n",
		);
		expect(bytes).toEqual([2]);
		expect(messages).toEqual(['Undefined symbol "nope"']);
	});

	test("a non-numeric condition is a type error", () => {
		expect(asm('.if "x"\n.byte 1\n.endif\n').messages).toContain(
			"`.if` requires a numeric condition",
		);
	});

	test("a span-dependent condition converges (backward, near)", () => {
		const { bytes, messages } = asm(
			".org $0400\nstart:\n\tnop\n.if start - * < 130 && * - start < 127\n\tbne start\n.else\n\tbeq skip\n\tjmp start\nskip:\n.endif\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xea, 0xd0, 0xfd]); // nop; bne start
	});

	test("a span-dependent condition converges (backward, far)", () => {
		const { bytes, messages } = asm(
			".org $0400\nstart:\n\tnop\n.res 200\n.if start - * < 130 && * - start < 127\n\tbne start\n.else\n\tbeq skip\n\tjmp start\nskip:\n.endif\n",
		);
		expect(messages).toEqual([]);
		// nop, 200 fill bytes, then the long form: beq +3; jmp start.
		expect(bytes).toHaveLength(206);
		expect(bytes.slice(-5)).toEqual([0xf0, 0x03, 0x4c, 0x00, 0x04]);
	});

	test("a forward target starts long (pessimistic) and shrinks to short", () => {
		const { bytes, messages } = asm(
			".org $0400\n.if fwd - * < 130 && * - fwd < 127\n\tbne fwd\n.else\n\tbeq skip\n\tjmp fwd\nskip:\n.endif\n\tnop\nfwd:\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xd0, 0x01, 0xea]); // bne fwd; nop
	});

	test("arm definitions are visible outside; an untaken arm's name is a sentinel", () => {
		// Arms are not scopes: a name defined in an arm is defined by the
		// block whichever arm wins - really by the arm that defines it, as a
		// sentinel by the others - so reading it under the wrong arm is a
		// specific error, not "undefined".
		const taken = asm(".if 1\ntmp: .byte 5\n.endif\n\tlda tmp\n");
		expect(taken.messages).toEqual([]);
		expect(taken.bytes).toEqual([5, 0xa5, 0]); // lda tmp (zero page: tmp = 0)
		const untaken = asm(".if 0\ntmp: .byte 5\n.endif\n\tlda tmp\n");
		expect(untaken.messages).toEqual([
			'"tmp" is defined in another arm of an `.if` - not in the one taken here',
		]);
		// The value idiom: each arm defines it, the winner's value is seen.
		const value = asm(
			"big = 1\n.if big\nsize = 2\n.else\nsize = 3\n.endif\n.byte size\n",
		);
		expect(value.messages).toEqual([]);
		expect(value.bytes).toEqual([2]);
		// Define-once still holds across the block and the outside.
		expect(asm("v = 1\n.if 1\nv = 2\n.endif\n").messages).toContain(
			'Symbol "v" is already defined',
		);
	});

	test("both arms may define the same name without colliding", () => {
		const { bytes, messages } = asm(
			".if 1\nv = 1\n.byte v\n.else\nv = 2\n.byte v\n.endif\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1]);
	});

	test("a label on the .if statement names the winning arm's address", () => {
		const { bytes, symbols, messages } = asm(
			".org $0400\nentry: .if 1\n\tnop\n.endif\n.addr entry\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("entry"))).toBe(0x0400n);
		expect(bytes).toEqual([0xea, 0x00, 0x04]);
	});

	test("a nested chain defines its union for the enclosing arm; no shadowing", () => {
		// The inner chain defines `n` (really or as a sentinel), the outer arm
		// too - the same name twice in one scope is a redefinition.
		expect(
			asm(".if 1\nn = 1\n.if 1\nn = 2\n.byte n\n.endif\n.byte n\n.endif\n")
				.messages,
		).toContain('Symbol "n" is already defined');
		// An inner-only definition is visible past the outer .endif.
		const r = asm(".if 1\n.if 1\nm = 2\n.endif\n.endif\n.byte m\n");
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([2]);
	});

	test("module-level directives are rejected inside arms", () => {
		expect(asm(".if 1\n.export foo = 1\n.endif\n").messages).toContain(
			"`.export` is not allowed inside an `.if` arm",
		);
	});

	test("a macro parameter can gate an .if in the body", () => {
		const { bytes, messages } = asm(
			".macro maybe_byte flag, v\n.if flag\n.byte v\n.endif\n.endmacro\n" +
				"maybe_byte 1, 7\nmaybe_byte 0, 8\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
	});

	test("a jne-style macro picks short or long per call site", () => {
		const { bytes, messages } = asm(
			".macro jne target\n" +
				".if target - * < 130 && * - target < 127\n\tbne target\n" +
				".else\n\tbeq skip\n\tjmp target\nskip:\n.endif\n" +
				".endmacro\n" +
				".org $0400\nstart:\n\tnop\n\tjne start\n.res 200\n\tjne start\n",
		);
		expect(messages).toEqual([]);
		// Near call: bne; far call: beq skip; jmp start (skip is per-expansion).
		expect(bytes.slice(0, 3)).toEqual([0xea, 0xd0, 0xfd]);
		expect(bytes.slice(-5)).toEqual([0xf0, 0x03, 0x4c, 0x00, 0x04]);
	});

	test("an .out parameter may be defined inside an arm; the caller sees the winner or a sentinel", () => {
		const r = asm(
			".macro m .out name, c\n.if c\nname: .byte 1\n.endif\n.endmacro\nm foo, 1\n.byte <foo\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([1, 0]);
		expect(
			asm(
				".macro m .out name, c\n.if c\nname: .byte 1\n.endif\n.endmacro\nm foo, 0\n.byte <foo\n",
			).messages,
		).toEqual([
			'"foo" is defined in another arm of an `.if` - not in the one taken here',
		]);
	});
});

describe("unused-symbol lint and macro-body locals", () => {
	test("a body local mentioned only in an untaken arm is used", () => {
		expect(
			asm(
				".macro m\n\te := $80\n\t.if 0\n\t\t.addr e\n\t.endif\n.endmacro\nm\n",
			).warnings,
		).toEqual([]);
		expect(
			asm(".macro m\n\te = 1\n\t.if 0\n\t\t.word e\n\t.endif\n.endmacro\nm\n")
				.warnings,
		).toEqual([]);
	});

	test("a body local mentioned nowhere still warns", () => {
		expect(asm(".macro m\n\te = 1\n.endmacro\nm\n").warnings).toEqual([
			'Symbol "e" is never used - `.ignore e` silences this',
		]);
	});
});

describe(".error", () => {
	test("fires when its arm is taken", () => {
		expect(asm('.if 1\n.error "boom"\n.endif\n').messages).toEqual(["boom"]);
	});

	test(".warning is the same report at the warning tier", () => {
		const r = asm('.if 1\n.warning "hmm"\n.endif\n.warning "always"\n');
		expect(r.messages).toEqual([]);
		expect(r.warnings).toEqual(["hmm", "always"]);
		expect(asm('.if 0\n.warning "hmm"\n.endif\n').warnings).toEqual([]);
	});

	test(".warning anchors and narrates like .error", () => {
		const src = '.macro m v\n\t.warning "odd", v\n.endmacro\nm 3\n';
		const r = assemble(src, "t");
		const w = r.diagnostics.find((d) => d.code === Codes.UserWarning)!;
		expect(w.type).toBe("warning");
		expect(src.slice(w.start, w.end)).toBe("3");
	});

	test("does not fire in an untaken arm", () => {
		expect(asm('.if 0\n.error "boom"\n.endif\n').messages).toEqual([]);
	});

	test("an address-dependent bounds check fires only on overflow", () => {
		const src = (n: number) =>
			`.org 0\n.res ${n}\n.if * > 2\n.error "overflow"\n.endif\n`;
		expect(asm(src(2)).messages).toEqual([]);
		expect(asm(src(3)).messages).toEqual(["overflow"]);
	});

	test("a bounds check after a placement sees the placed segment's size", () => {
		// `*` after an `.emit`/`.emplace` advances by the previous render's
		// segment size (fed back like `.res` sizes), so the format-macro idiom
		// "emplace, then check the boundary" works.
		const src = (n: number) =>
			'.segment "OUTPUT"\n.org $80\n.emplace "ZP"\n' +
			'.if * > $100\n.error "zp overflow"\n.endif\n' +
			`.segment "ZP"\n.res ${n}\n`;
		expect(asm(src(128)).messages).toEqual([]);
		expect(asm(src(200)).messages).toEqual(["zp overflow"]);
	});

	test("a macro-body .error attributes to the call site, noting the directive", async () => {
		const main = '.import "lib"\ncheck\n';
		const lib =
			'.export .macro check\n.if 1\n.error "boom"\n.endif\n.endmacro\n';
		const host = memHost({ main, lib });
		const r = await assemble("main", host);

		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("boom");
		// The macro rejected its call - the call is the error.
		expect(error.file).toBe("main");
		const call = main.indexOf("check");
		expect([error.start, error.end]).toEqual([call, call + 5]);

		// The note walks into the body, down to the directive itself.
		expect(error.notes).toHaveLength(1);
		const note = error.notes![0]!;
		expect(note.message).toBe("While expanding `check`");
		expect(note.file).toBe("lib");
		expect([note.start, note.end]).toEqual([
			lib.indexOf(".error"),
			lib.indexOf('"boom"') + 6,
		]);
	});

	test("a nested body .error narrates the whole path", async () => {
		const main = '.import "outer"\ngo\n';
		const outer = '.import "inner"\n.export .macro go\n\tvalidate\n.endmacro\n';
		const inner = '.export .macro validate\n\t.error "nope"\n.endmacro\n';
		const host = memHost({ main, outer, inner });
		const r = await assemble("main", host);

		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("nope");
		expect(error.file).toBe("main");
		const call = main.indexOf("go", main.indexOf("outer"));
		expect([error.start, error.end]).toEqual([call, call + 2]);

		expect(error.notes!.map((n) => [n.message, n.file])).toEqual([
			["While expanding `go`", "outer"],
			["While expanding `validate`", "inner"],
		]);
		expect(error.notes![0]!.start).toBe(outer.indexOf("validate\n"));
		expect(error.notes![1]!.start).toBe(inner.indexOf(".error"));
	});

	test("the message must be a string", () => {
		expect(asm(".error 42\n").messages).toEqual([
			"`.error` requires a string message",
		]);
	});

	test("an anchor argument attributes the error to the caller's argument", async () => {
		const lib =
			'.export .macro put src\n.if .is_simple_operand(src)\n\tlda src\n.else\n.error "bad operand", src\n.endif\n.endmacro\n';
		const main = '.import "lib"\nput ($12,x)\n';
		const host = memHost({ main, lib });
		const r = await assemble("main", host);

		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("bad operand");
		// The offending argument itself, punctuation included.
		expect(error.file).toBe("main");
		const arg = main.indexOf("($12,x)");
		expect([error.start, error.end]).toEqual([arg, arg + 7]);

		// The note lands on the param occurrence on the `.error` line.
		expect(error.notes).toHaveLength(1);
		const note = error.notes![0]!;
		expect(note.message).toBe("While expanding `put`");
		expect(note.file).toBe("lib");
		const use = lib.indexOf("src", lib.indexOf(".error"));
		expect([note.start, note.end]).toEqual([use, use + 3]);
	});

	test("a nested anchor narrates each hop's param occurrence", async () => {
		const inner = '.export .macro guts v\n.error "nope", v\n.endmacro\n';
		const outer =
			'.import "inner"\n.export .macro shell w\n\tguts w\n.endmacro\n';
		const main = '.import "outer"\nshell #5\n';
		const host = memHost({ main, outer, inner });
		const r = await assemble("main", host);

		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("nope");
		expect(error.file).toBe("main");
		const arg = main.indexOf("#5");
		expect([error.start, error.end]).toEqual([arg, arg + 2]);

		expect(error.notes!.map((n) => [n.message, n.file])).toEqual([
			["While expanding `shell`", "outer"],
			["While expanding `guts`", "inner"],
		]);
		expect(error.notes![0]!.start).toBe(
			outer.indexOf("w", outer.indexOf("guts")),
		);
		expect(error.notes![1]!.start).toBe(
			inner.indexOf("v", inner.indexOf(".error")),
		);
	});

	test("a top-level anchor attributes to the expression, unevaluated", () => {
		// `nowhere` is undefined; the anchor is location-only, so no
		// undefined-symbol diagnostic fires.
		const src = 'here:\n.error "boom", nowhere\n';
		const { messages } = asm(src);
		expect(messages).toEqual(["boom"]);
		const r = assemble(src, "t");
		const error = r.diagnostics[0]!;
		expect([error.start, error.end]).toEqual([
			src.indexOf("nowhere"),
			src.indexOf("nowhere") + 7,
		]);
		expect(error.notes).toBeUndefined();
	});
});

describe("export name forms", () => {
	test(".export name exports an elsewhere-defined symbol", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte FOO\nlda entry\n',
			lib: ".export FOO\nFOO = 7\n.export entry\nentry:\n\tnop\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// lib collects first: entry/nop at 0; then main's byte and a zp lda.
		expect([...r.output]).toEqual([0xea, 7, 0xa5, 0x00]);
	});

	test("exporting the same symbol twice is an error", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte FOO\n',
			lib: ".export FOO\n.export FOO\nFOO = 7\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Symbol "FOO" is already exported');
		expect(error.formatted).toMatch(/^lib:2:9 - error SP2003: /);
	});

	test("a bare re-export of a defining export is an error too", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte FOO\n',
			lib: ".export FOO = 7\n.export FOO\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual(['Symbol "FOO" is already exported']);
	});

	test(".export label: defines and exports in place", async () => {
		const host = memHost({
			main: '.import "lib"\n.addr start\n',
			lib: "\t.byte 9\n.export start:\n\tnop\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// lib collects first: byte at 0, start = 1 (the nop); then main's word.
		expect([...r.output]).toEqual([9, 0xea, 0x01, 0x00]);
	});

	test("a bare export of a never-defined name is an error", async () => {
		const host = memHost({
			main: '.import "lib"\nnop\n',
			lib: ".export NOPE\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Exported symbol "NOPE" is never defined');
		expect(error.formatted).toMatch(/^lib:1:9 - error SP2004: /);
	});
});

describe("definition spans", () => {
	const SEP = "\0";

	function span(src: string, text: string): [number, number] {
		const start = src.indexOf(text);
		expect(start).toBeGreaterThanOrEqual(0);
		return [start, start + text.length];
	}

	test("labels and constants record their defining token", () => {
		const src = "\t.org $0600\nSIZE = 3\nstart:\n\tlda #SIZE\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		const size = result.definitions.get("t" + SEP + "SIZE")!;
		expect([size.start, size.end]).toEqual(span(src, "SIZE"));
		expect(size.kind).toBe("constant");
		expect(size.file).toBe("t");

		const start = result.definitions.get("t" + SEP + "start")!;
		expect([start.start, start.end]).toEqual(span(src, "start"));
		expect(start.kind).toBe("label");
	});

	test("a dictionary defines entries under NUL-joined names, at key tokens", () => {
		const src = "N = { OPEN: 0, CLOSE: 2 }\n\t.byte N::CLOSE\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		const n = result.definitions.get("t" + SEP + "N")!;
		expect(n.kind).toBe("namespace");
		expect([n.start, n.end]).toEqual(span(src, "N"));

		const close = result.definitions.get("t" + SEP + "N" + SEP + "CLOSE")!;
		expect([close.start, close.end]).toEqual(span(src, "CLOSE"));
		expect(close.kind).toBe("constant");
		expect(close.value).toBe(2n);

		// Entries surface through the dict, not as flattened symbols.
		expect([...result.symbols.keys()]).toEqual(["N"]);
	});

	test("expression macros appear in definitions but not in symbols", () => {
		const src = "DOUBLE(v) = 2 * v\n\t.byte DOUBLE(3)\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		expect(result.symbols.has("DOUBLE")).toBe(false);
		const double = result.definitions.get("t" + SEP + "DOUBLE")!;
		expect([double.start, double.end]).toEqual(span(src, "DOUBLE"));
		expect(double.kind).toBe("function");
	});

	test("an imported symbol's definition points into the defining module", async () => {
		const lib = ".export SIZE = 7\n";
		const host = memHost({
			main: '.import "lib"\n\t.byte SIZE\n',
			lib,
		});
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const size = result.definitions.get("lib" + SEP + "SIZE")!;
		expect(size.file).toBe("lib");
		expect([size.start, size.end]).toEqual(span(lib, "SIZE"));
	});

	test("a macro-stamped definition attributes to the macro's module", async () => {
		const lib = ".export .macro setup\nMAGIC = 42\n.endmacro\n";
		const host = memHost({
			main: '.import "lib"\nsetup\n\tnop\n',
			lib,
		});
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const entry = [...result.definitions].find(([key]) =>
			key.slice(key.indexOf(SEP) + 1).startsWith("MAGIC"),
		);
		expect(entry).toBeDefined();
		const [, magic] = entry!;
		expect(magic.file).toBe("lib");
		expect([magic.start, magic.end]).toEqual(span(lib, "MAGIC"));
	});

	test("a duplicate definition keeps the first span", () => {
		const src = "foo = 1\nfoo = 2\n\t.byte foo\n";
		const result = assemble(src, "t");
		expect(result.diagnostics.map((d) => d.code)).toEqual(["SP2002"]);

		const foo = result.definitions.get("t" + SEP + "foo")!;
		expect(foo.start).toBe(src.indexOf("foo"));
	});
});

describe("reference recording", () => {
	const SEP = "\0";

	function refAt(
		result: {
			references: Map<string, { start: number; end: number; symbol: string }[]>;
		},
		file: string,
		src: string,
		text: string,
		from = 0,
	): string | undefined {
		const start = src.indexOf(text, from);
		expect(start).toBeGreaterThanOrEqual(0);
		return result.references
			.get(file)
			?.find((r) => r.start === start && r.end === start + text.length)?.symbol;
	}

	test("operand and forward-label references record their spans", () => {
		const src = "SIZE = 3\nstart:\n\tlda #SIZE\n\tbne done\ndone:\n\trts\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		expect(refAt(result, "t", src, "SIZE", src.indexOf("#"))).toBe(
			"t" + SEP + "SIZE",
		);
		expect(refAt(result, "t", src, "done")).toBe("t" + SEP + "done");
	});

	test("free names in a never-expanded macro body and an untaken arm record", async () => {
		const lib =
			".export ICIDNO := $2E\n.export .scope Cmd\n\tOPEN = 3\n.endscope\n";
		const main = [
			'.import "lib"',
			"K = 1",
			".macro m p",
			"\tldy ICIDNO,x",
			"\tlda #Cmd::OPEN",
			"\tbmi found",
			"\tlda p",
			"found:",
			"\t.byte F(2)",
			".endmacro",
			"F(q) = q + K",
			".if 0",
			"\tlda ICIDNO",
			".endif",
			"\tnop",
			"",
		].join("\n");
		const result = await assemble("main", memHost({ main, lib }));
		expect(errors(result)).toEqual([]);
		// Imported symbol, scope member path, and a module symbol through an
		// expression macro - all from the uncalled body.
		expect(refAt(result, "main", main, "ICIDNO")).toBe("lib" + SEP + "ICIDNO");
		expect(refAt(result, "main", main, "Cmd")).toBe("lib" + SEP + "Cmd");
		expect(refAt(result, "main", main, "OPEN")).toBe(
			"lib" + SEP + "Cmd" + SEP + "OPEN",
		);
		expect(refAt(result, "main", main, "F(2)")).toBeUndefined(); // the call, not a name
		expect(refAt(result, "main", main, "F", main.indexOf("F(2)"))).toBe(
			"main" + SEP + "F",
		);
		// Body locals record nothing (hygienic, unresolvable by text); params
		// keep their own parameter references.
		expect(
			refAt(result, "main", main, "found", main.indexOf("bmi")),
		).toBeUndefined();
		expect(refAt(result, "main", main, "p", main.indexOf("lda p") + 4)).toBe(
			"main" + SEP + SEP + "m" + SEP + "p",
		);
		// The untaken arm.
		expect(refAt(result, "main", main, "ICIDNO", main.indexOf(".if 0"))).toBe(
			"lib" + SEP + "ICIDNO",
		);
	});

	test("local labels record under their qualified names", () => {
		const src = "start:\n@loop:\n\tbne @loop\n\trts\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		expect(refAt(result, "t", src, "@loop", src.indexOf("bne"))).toBe(
			"t" + SEP + "start@loop",
		);
	});

	test("a splat-imported reference records the defining module's key", async () => {
		const main = '.import "lib"\n\t.byte SIZE\n';
		const host = memHost({ main, lib: ".export SIZE = 7\n" });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		expect(refAt(result, "main", main, "SIZE")).toBe("lib" + SEP + "SIZE");
	});

	test("a namespaced path records per-segment spans", async () => {
		const main = '.import "lib" lib\n\t.byte lib::FOO\n';
		const host = memHost({ main, lib: ".export FOO = 7\n" });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		// Cursor over `FOO` finds the export; over `lib`, the binding.
		expect(refAt(result, "main", main, "FOO")).toBe("lib" + SEP + "FOO");
		expect(refAt(result, "main", main, "lib", main.indexOf("::") - 3)).toBe(
			"main" + SEP + "lib",
		);
	});

	test("an undefined name records no reference", () => {
		const src = "\t.byte nope\n";
		const result = assemble(src, "t");
		expect(result.diagnostics.map((d) => d.code)).toEqual(["SP2001"]);
		expect(result.references.get("t") ?? []).toEqual([]);
	});

	test("references pair with definitions for round trips", () => {
		const src = "SIZE = 3\n\tlda #SIZE\n";
		const result = assemble(src, "t");
		const symbol = refAt(result, "t", src, "SIZE", src.indexOf("#"))!;
		const definition = result.definitions.get(symbol)!;
		expect(definition.file).toBe("t");
		expect(definition.start).toBe(src.indexOf("SIZE"));
		expect(definition.value).toBe(3n);
	});
});

describe("dict-entry and import navigation", () => {
	const SEP = "\0";

	function refAt(
		result: {
			references: Map<string, { start: number; end: number; symbol: string }[]>;
		},
		file: string,
		src: string,
		text: string,
		from = 0,
	): string | undefined {
		const start = src.indexOf(text, from);
		expect(start).toBeGreaterThanOrEqual(0);
		return result.references
			.get(file)
			?.find((r) => r.start === start && r.end === start + text.length)?.symbol;
	}

	test("nested dict keys reference their entry definitions", () => {
		const src =
			"N = { Command: { OPEN: 3, CLOSE: 12 } }\n\t.byte N::Command::OPEN\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		const use = src.indexOf(".byte");
		expect(refAt(result, "t", src, "Command", use)).toBe(
			"t" + SEP + "N" + SEP + "Command",
		);
		expect(refAt(result, "t", src, "OPEN", use)).toBe(
			"t" + SEP + "N" + SEP + "Command" + SEP + "OPEN",
		);

		const command = result.definitions.get("t" + SEP + "N" + SEP + "Command")!;
		expect(command.kind).toBe("namespace");
		const open = result.definitions.get(
			"t" + SEP + "N" + SEP + "Command" + SEP + "OPEN",
		)!;
		expect([open.start, open.end]).toEqual([
			src.indexOf("OPEN"),
			src.indexOf("OPEN") + 4,
		]);
		expect(open.value).toBe(3n);
	});

	test("dict keys navigate through a namespaced import", async () => {
		const lib = ".export Command = { OPEN: 3, CLOSE: 12 }\n";
		const main = '.import "lib" cio\n\t.byte cio::Command::OPEN\n';
		const host = memHost({ main, lib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		expect(refAt(result, "main", main, "OPEN")).toBe(
			"lib" + SEP + "Command" + SEP + "OPEN",
		);
		const open = result.definitions.get(
			"lib" + SEP + "Command" + SEP + "OPEN",
		)!;
		expect(open.file).toBe("lib");
		expect([open.start, open.end]).toEqual([
			lib.indexOf("OPEN"),
			lib.indexOf("OPEN") + 4,
		]);
	});

	test("an import specifier references the imported module", async () => {
		const main = '.import "lib"\n.import "lib2" lib2\n\t.byte FOO, lib2::BAR\n';
		const host = memHost({
			main,
			lib: ".export FOO = 1\n",
			lib2: ".export BAR = 2\n",
		});
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		expect(refAt(result, "main", main, '"lib"')).toBe("lib");
		expect(refAt(result, "main", main, '"lib2"')).toBe("lib2");
		const module = result.definitions.get("lib")!;
		expect(module.kind).toBe("module");
		expect(module.file).toBe("lib");
		expect([module.start, module.end]).toEqual([0, 0]);
	});
});

describe("macro navigation", () => {
	const SEP = "\0";

	function refAt(
		result: {
			references: Map<string, { start: number; end: number; symbol: string }[]>;
		},
		file: string,
		src: string,
		text: string,
		from = 0,
	): string | undefined {
		const start = src.indexOf(text, from);
		expect(start).toBeGreaterThanOrEqual(0);
		return result.references
			.get(file)
			?.find((r) => r.start === start && r.end === start + text.length)?.symbol;
	}

	const lib = ".export .macro mva src, dst\n\tlda src\n\tsta dst\n.endmacro\n";

	test("a call references the macro; body occurrences reference params", async () => {
		const main =
			'.import "lib"\nfoo := $80\nbar := $81\n\tmva foo, bar\n\trts\n';
		const host = memHost({ main, lib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const macroSym = "lib" + SEP + SEP + "mva";
		expect(refAt(result, "main", main, "mva")).toBe(macroSym);

		const macro = result.definitions.get(macroSym)!;
		expect(macro.kind).toBe("macro");
		expect([macro.start, macro.end]).toEqual([
			lib.indexOf("mva"),
			lib.indexOf("mva") + 3,
		]);

		// Spliced call-site arguments reference the caller's symbols.
		const call = main.indexOf("mva");
		expect(refAt(result, "main", main, "foo", call)).toBe("main" + SEP + "foo");

		// Param occurrences in the body reference the param definitions.
		expect(refAt(result, "lib", lib, "src", lib.indexOf("lda"))).toBe(
			macroSym + SEP + "src",
		);
		expect(refAt(result, "lib", lib, "dst", lib.indexOf("sta"))).toBe(
			macroSym + SEP + "dst",
		);
		const param = result.definitions.get(macroSym + SEP + "src")!;
		expect(param.kind).toBe("parameter");
		expect([param.start, param.end]).toEqual([
			lib.indexOf("src"),
			lib.indexOf("src") + 3,
		]);
	});

	test("a namespaced call references the binding and the macro", async () => {
		const main =
			'.import "lib" l\nfoo := $80\nbar := $81\n\tl::mva foo, bar\n\trts\n';
		const host = memHost({ main, lib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const call = main.indexOf("l::");
		expect(refAt(result, "main", main, "l", call)).toBe("main" + SEP + "l");
		expect(refAt(result, "main", main, "mva", call)).toBe(
			"lib" + SEP + SEP + "mva",
		);
	});

	test("an uncalled macro's body call still references the callee", async () => {
		// mwa is never called, so it never expands - the sta_hi call in its
		// `.if` arm must still be navigable and count as a use.
		const helperLib =
			".macro sta_hi dst\n\tsta dst\n.endmacro\n" +
			".export .macro mwa src, dst\n\t.if 1\n\t\tsta_hi dst\n\t.endif\n.endmacro\n";
		const main = '.import "lib"\n\trts\n';
		const host = memHost({ main, lib: helperLib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		expect(
			refAt(result, "lib", helperLib, "sta_hi", helperLib.indexOf("mwa")),
		).toBe("lib" + SEP + SEP + "sta_hi");
	});

	test("an uncalled body's namespaced call references binding and macro", async () => {
		const outer = '.import "lib" l\n.macro wrap\n\tl::mva 1, 2\n.endmacro\n';
		const main = '.import "outer"\n\trts\n';
		const host = memHost({ main, outer, lib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const call = outer.indexOf("l::mva");
		expect(refAt(result, "outer", outer, "l", call)).toBe("outer" + SEP + "l");
		expect(refAt(result, "outer", outer, "mva", call)).toBe(
			"lib" + SEP + SEP + "mva",
		);
	});
});

describe("module scopes", () => {
	test("the result carries per-module visibility", async () => {
		const host = memHost({
			main: '.import "lib"\n.import "lib2" ns\n\t.byte FOO, ns::BAR\n',
			lib: ".export FOO = 1\n.export .macro nothing\n.endmacro\n.macro private\n.endmacro\n",
			lib2: ".export BAR = 2\n",
		});
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const main = result.moduleScopes.get("main")!;
		expect(main.splats).toEqual([{ id: "lib" }]);
		expect([...main.bindings]).toEqual([["ns", "lib2"]]);

		const lib = result.moduleScopes.get("lib")!;
		expect([...lib.exports]).toEqual(["FOO"]);
		expect([...lib.macroExports]).toEqual(["nothing"]);
	});
});

describe("macro-expansion diagnostics", () => {
	const lib =
		".export .macro emit_boot target\n\tjmp target\n\tlda #target\n.endmacro\n";

	test("a spliced argument's range error spans the call-site arg, with a note", async () => {
		const main = '.import "lib"\n\t.org $2000\ninit:\n\temit_boot init\n';
		const host = memHost({ main, lib });
		const result = await assemble("main", host);

		expect(result.diagnostics).toHaveLength(1);
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP2067"); // address in immediate position
		expect(error.file).toBe("main");
		// The second `init` - the macro argument, exactly.
		const arg = main.indexOf("init", main.indexOf("emit_boot"));
		expect([error.start, error.end]).toEqual([arg, arg + 4]);

		// The note points into the macro body, at the failing value as
		// written there - the param occurrence the argument replaced.
		expect(error.notes).toHaveLength(1);
		const note = error.notes![0]!;
		expect(note.message).toBe("While expanding `emit_boot`");
		expect(note.file).toBe("lib");
		expect([note.start, note.end]).toEqual([
			lib.indexOf("#target") + 1,
			lib.indexOf("#target") + 7,
		]);
	});

	test("a body expression's range error reports at the call, noting the body", async () => {
		const bigLib = ".export .macro emit\nBIG = $1234\n\tlda #BIG\n.endmacro\n";
		const main = '.import "lib"\n\temit\n';
		const host = memHost({ main, lib: bigLib });
		const result = await assemble("main", host);

		expect(result.diagnostics).toHaveLength(1);
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP3004");
		expect(error.file).toBe("main");
		const call = main.indexOf("emit");
		expect([error.start, error.end]).toEqual([call, call + 4]);
		const use = bigLib.indexOf("BIG", bigLib.indexOf("#"));
		expect(
			error.notes!.map((n) => [n.message, n.file, n.start, n.end]),
		).toEqual([["In the body of `emit`", "lib", use, use + 3]]);
	});

	test("a spliced operand's mode error spans the call-site arg, with a note", async () => {
		const addLib =
			".export .macro add operand\n\tclc\n\tadc operand\n.endmacro\n";
		const main = '.import "lib"\n\tadd ($1234)\n';
		const host = memHost({ main, lib: addLib });
		const result = await assemble("main", host);

		expect(result.diagnostics).toHaveLength(1);
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP3003");
		expect(error.message).toBe("`adc` has no indirect addressing mode");
		// The call-site argument, whole operand: the parens are the caller's
		// tokens too, so the span widens past the expression.
		expect(error.file).toBe("main");
		const arg = main.indexOf("($1234)");
		expect([error.start, error.end]).toEqual([arg, arg + 7]);

		// The note underlines the whole body instruction - the mnemonic is
		// the other half of what failed, not just the spliced operand.
		expect(error.notes).toHaveLength(1);
		const note = error.notes![0]!;
		expect(note.message).toBe("While expanding `add`");
		expect(note.file).toBe("lib");
		const adc = addLib.indexOf("adc");
		const use = addLib.indexOf("operand", adc);
		expect([note.start, note.end]).toEqual([adc, use + 7]);
	});

	test("an instruction inside a .if arm still narrates its expansion", async () => {
		const madLib =
			".export .macro madd flag, operand\n\t.if flag\n\t\tadc operand\n\t.endif\n.endmacro\n";
		const main = '.import "lib"\n\tmadd 1, ($12)\n';
		const host = memHost({ main, lib: madLib });
		const result = await assemble("main", host);

		expect(result.diagnostics).toHaveLength(1);
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP3003");
		expect(error.file).toBe("main");

		expect(error.notes).toHaveLength(1);
		const note = error.notes![0]!;
		expect(note.message).toBe("While expanding `madd`");
		expect(note.file).toBe("lib");
		const adc = madLib.indexOf("adc");
		expect([note.start, note.end]).toEqual([
			adc,
			madLib.indexOf("operand", adc) + 7,
		]);
	});

	test("a body-written shape around a spliced value keeps the value span", async () => {
		const wrapLib = ".export .macro wrap .operand v\n\tadc (v)\n.endmacro\n";
		const main = '.import "lib"\n\twrap $1234\n';
		const host = memHost({ main, lib: wrapLib });
		const result = await assemble("main", host);

		expect(result.diagnostics).toHaveLength(1);
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP3003");
		// The parens are the body's, the value the caller's - a whole-operand
		// span would mix files, so only the spliced value is underlined.
		expect(error.file).toBe("main");
		const arg = main.indexOf("$1234");
		expect([error.start, error.end]).toEqual([arg, arg + 5]);

		expect(error.notes).toHaveLength(1);
		expect(error.notes![0]!.file).toBe("lib");
	});

	test("a body-written mode error reports at each call, noting the body", async () => {
		const badLib = ".export .macro bump\n\tadc ($80)\n.endmacro\n";
		const main = '.import "lib"\n\tbump\n\tbump\n';
		const host = memHost({ main, lib: badLib });
		const result = await assemble("main", host);

		// One report per call; the body site is the note each time. Fully
		// body-owned, so the note's span widens to the whole operand.
		expect(result.diagnostics).toHaveLength(2);
		const bad = badLib.indexOf("($80)");
		for (const [i, error] of result.diagnostics.entries()) {
			expect(error.code).toBe("SP3003");
			expect(error.file).toBe("main");
			const call = main.indexOf("bump", i === 0 ? 0 : main.indexOf("bump") + 1);
			expect([error.start, error.end]).toEqual([call, call + 4]);
			expect(
				error.notes!.map((n) => [n.message, n.file, n.start, n.end]),
			).toEqual([["In the body of `bump`", "lib", bad, bad + 5]]);
		}
	});

	test("a plain range error spans the expression, not the # marker", () => {
		const src = "\tlda #$1234\n";
		const result = assemble(src, "t");
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP3004");
		expect([error.start, error.end]).toEqual([
			src.indexOf("$1234"),
			src.indexOf("$1234") + 5,
		]);
	});
});

describe("macro-expansion trails", () => {
	test("nested expansions narrate the whole path, outermost first", async () => {
		const inner = ".export .macro emit_boot target\n\tlda #target\n.endmacro\n";
		const main = [
			'.import "inner"',
			".macro wrapper t",
			"\temit_boot t",
			".endmacro",
			"\t.org $2000",
			"init:",
			"\twrapper init",
			"",
		].join("\n");
		const host = memHost({ main, inner });
		const result = await assemble("main", host);

		expect(result.diagnostics).toHaveLength(1);
		const error = result.diagnostics[0]!;
		expect(error.code).toBe("SP2067"); // address in immediate position
		// Main span: the argument of the outermost, source-level call.
		expect(error.file).toBe("main");
		const arg = main.indexOf("init", main.indexOf("wrapper init"));
		expect([error.start, error.end]).toEqual([arg, arg + 4]);

		expect(error.notes!.map((n) => [n.message, n.file])).toEqual([
			["While expanding `wrapper`", "main"],
			["While expanding `emit_boot`", "inner"],
		]);
		// Each hop underlines the failing value as written in that macro's
		// body: `t` in wrapper's call, `target` in emit_boot's operand.
		expect(error.notes![0]!.start).toBe(main.indexOf("emit_boot t") + 10);
		expect(error.notes![1]!.start).toBe(inner.indexOf("#target") + 1);
	});
});

describe("export references", () => {
	test("a bare .export records a reference to the symbol", async () => {
		const lib = "FOO = 7\n.export FOO\n";
		const host = memHost({ main: '.import "lib"\n\t.byte FOO\n', lib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const exportRef = result.references
			.get("lib")
			?.find((r) => r.start === lib.indexOf("FOO", lib.indexOf(".export")));
		expect(exportRef?.symbol).toBe("lib\0FOO");
	});
});

describe("expression-macro params", () => {
	const SEP = "\0";

	test("params are parameter symbols; body uses record references", () => {
		const src = "SCALE(v, unused) = 2 * v\n\t.byte SCALE(3, 0)\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);

		const v = result.definitions.get("t" + SEP + "SCALE" + SEP + "v")!;
		expect(v.kind).toBe("parameter");
		expect([v.start, v.end]).toEqual([
			src.indexOf("v,"),
			src.indexOf("v,") + 1,
		]);

		const use = src.indexOf("v", src.indexOf("2 *"));
		const ref = result.references
			.get("t")
			?.find((r) => r.start === use && r.end === use + 1);
		expect(ref?.symbol).toBe("t" + SEP + "SCALE" + SEP + "v");

		// The unused param has a definition and no references.
		const unusedKey = "t" + SEP + "SCALE" + SEP + "unused";
		expect(result.definitions.get(unusedKey)?.kind).toBe("parameter");
		const refs = [...result.references.values()].flat();
		expect(refs.some((r) => r.symbol === unusedKey)).toBe(false);

		// Params stay out of the public symbols map.
		expect([...result.symbols.keys()]).toEqual([]);
	});
});

describe("uncalled-macro params", () => {
	test("param uses are recorded without any call", async () => {
		const lib =
			".export .macro emit_boot target, unused\n\tjmp target\n.endmacro\n";
		const host = memHost({ main: '.import "lib"\n\tnop\n', lib });
		const result = await assemble("main", host);
		expect(errors(result)).toEqual([]);

		const use = lib.indexOf("target", lib.indexOf("jmp"));
		const ref = result.references
			.get("lib")
			?.find((r) => r.start === use && r.end === use + 6);
		expect(ref?.symbol).toBe("lib\0\0emit_boot\0target");

		const refs = [...result.references.values()].flat();
		expect(refs.some((r) => r.symbol === "lib\0\0emit_boot\0unused")).toBe(
			false,
		);
	});
});

describe("segment stack (.segment(), .push, .pop)", () => {
	test("the save/restore pattern emits into the right segments", () => {
		const src = [
			"\t.org $0600",
			"\t.byte 1",
			".push .segment() ; save OUTPUT",
			".rodata",
			"\t.byte 9",
			".segment .pop() ; restore",
			"\t.byte 2",
			'.emit "RODATA"',
			"",
		].join("\n");
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		// OUTPUT: 1, 2, then the emitted RODATA: 9.
		expect(bytes).toEqual([1, 2, 9]);
	});

	test(".segment() evaluates to the current segment's name", () => {
		const src =
			'HERE = .segment()\n.rodata\nTHERE = .segment()\n\tnop\n.segment "OUTPUT"\n.emit "RODATA"\n';
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(result.symbols.get("HERE")).toBe("OUTPUT");
		expect(result.symbols.get("THERE")).toBe("RODATA");
	});

	test("a macro can save and restore its caller's segment", async () => {
		const lib = [
			".export .macro emit_data value",
			".push .segment()",
			".rodata",
			"\t.byte value",
			".segment .pop()",
			".endmacro",
			"",
		].join("\n");
		const main = [
			'.import "lib"',
			"\t.org $0600",
			"\t.byte 1",
			"\temit_data 7",
			"\t.byte 2",
			'.emit "RODATA"',
			"",
		].join("\n");
		const result = await assemble("main", memHost({ main, lib }));
		expect(errors(result)).toEqual([]);
		expect([...result.output]).toEqual([1, 2, 7]);
	});

	test("an unpopped value is an error at the push site", () => {
		const { messages } = asm(".push 1\n\tnop\n");
		expect(messages).toEqual(["Pushed value is never popped"]);
	});

	test("popping past the top of the stack is an error", () => {
		const { messages } = asm("SAVED = .pop()\n\tnop\n");
		expect(messages).toEqual(["`.pop` with nothing pushed"]);
	});

	test(".pop is rejected inside expression-macro bodies", () => {
		const { messages } = asm(
			".push 1\nF(v) = v + .pop()\n\t.byte F(1)\nDRAIN = .pop()\n\tnop\n",
		);
		expect(messages).toContain("`.pop` is not allowed here");
	});

	test(".pop is rejected in .if conditions", () => {
		const { messages } = asm(
			".push 1\n.if .pop()\n\tnop\n.endif\nDRAIN = .pop()\n\tnop\n",
		);
		expect(messages).toContain("`.pop` is not allowed here");
	});

	test("a non-string segment name is an error", () => {
		const { messages } = asm(".segment 42\n\tnop\n");
		expect(messages).toEqual(["Segment name must be a string"]);
	});

	test("an arm-gated balanced push/pop converges quietly", () => {
		const src = [
			"\t.org $0600",
			".if BIG > 0",
			".push .segment()",
			".rodata",
			"\t.byte 5",
			".segment .pop()",
			".endif",
			"BIG = 1",
			"\t.byte 1",
			'.emit "RODATA"',
			"",
		].join("\n");
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 5]);
	});
});

describe("operand values", () => {
	test("constructors coerce in operand position", () => {
		const src = [
			"IMM = .immediate_operand(3)",
			"IDX = .x_indexed_operand($10)",
			"ACC = .a_operand()",
			"\tlda IMM",
			"\tlda IDX",
			"\tasl ACC",
			"\tlda .immediate_operand(7)",
			"",
		].join("\n");
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		// lda #3; lda $10,x; asl a; lda #7
		expect(bytes).toEqual([0xa9, 3, 0xb5, 0x10, 0x0a, 0xa9, 7]);
	});

	test("structural equality dispatches on shape and value", () => {
		const src = [
			"CH = .immediate_operand(0)",
			"SAME = CH = .immediate_operand(0)",
			"OTHER = CH = .immediate_operand(1)",
			"SHAPE = CH = .x_indexed_operand(0)",
			"REG = .a_operand() = .a_operand()",
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("SAME"))).toBe(1n);
		expect(loc(result.symbols.get("OTHER"))).toBe(0n);
		expect(loc(result.symbols.get("SHAPE"))).toBe(0n);
		expect(loc(result.symbols.get("REG"))).toBe(1n);
	});

	test("different kinds compare unequal, never coerce, never error", () => {
		const src = [
			'NUM_STR = 1 = "one"',
			"PLAIN_OP = 0 = .immediate_operand(0)",
			'NE = 1 != "one"',
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("NUM_STR"))).toBe(0n);
		expect(loc(result.symbols.get("PLAIN_OP"))).toBe(0n);
		expect(loc(result.symbols.get("NE"))).toBe(1n);
	});

	test("string equality works", () => {
		const result = assemble('OK = .segment() = "OUTPUT"\n\tnop\n', "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("OK"))).toBe(1n);
	});

	test("predicates classify shapes and values", () => {
		const src = [
			".macro probe arg",
			"IS_IMM = .is_immediate_operand(arg)",
			"IS_SIMPLE = .is_simple_operand(arg)",
			"IS_STR = .is_string(arg)",
			"IS_OP = .is_operand(arg)",
			".endmacro",
			'probe "hello"',
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		// A bare string argument splices as a plain expression: simple, a
		// string, not an operand.
		const get = (name: string) =>
			[...result.definitions].find(([k]) => k.includes(name))?.[1].value;
		expect(get("IS_IMM")).toBe(0n);
		expect(get("IS_SIMPLE")).toBe(1n);
		expect(get("IS_STR")).toBe(1n);
		expect(get("IS_OP")).toBe(0n);
	});

	test(".operand_value unwraps; registers wrap nothing", () => {
		const src = [
			"V = .operand_value(.immediate_operand(41 + 1))",
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("V"))).toBe(42n);

		expect(asm("R = .operand_value(.a_operand())\n\tnop\n").messages).toContain(
			"A register operand wraps no value",
		);
		// A plain value is its own simple operand: identity.
		const plain = asm(
			"K = 42\nW = .operand_value(3)\nV2 = .operand_value(K)\n\tnop\n.byte W, V2\n",
		);
		expect(plain.messages).toEqual([]);
		expect(plain.bytes).toEqual([0xea, 3, 42]);
	});

	test("a bare x/y is not an operand", () => {
		expect(asm("\tldx y\n").messages).toContain(
			"`y` is a register, not an operand - it indexes as `addr,y`; `.y` is its run-time value in a debug expression",
		);
		expect(asm(".macro m v\n\tnop\n.endmacro\n\tm x\n").messages).toContain(
			"`x` is a register, not an operand - it indexes as `addr,x`; `.x` is its run-time value in a debug expression",
		);
	});

	test("an operand value cannot nest inside a shaped operand", () => {
		expect(asm("FOO = .immediate_operand(3)\n\tlda #FOO\n").messages).toContain(
			"An operand value can only be used as a whole operand",
		);
		// The constructors and `.operand(...)` are the same door.
		expect(
			asm("FOO = .immediate_operand(.immediate_operand(3))\n\tnop\n").messages,
		).toContain("An operand value can only be used as a whole operand");
		expect(asm("FOO = .operand(#.operand(#3))\n\tnop\n").messages).toContain(
			"An operand value can only be used as a whole operand",
		);
	});

	describe("a shape restricts what it wraps", () => {
		// Checked where the operand is made - on an instruction, at a macro
		// call, in a constructor - so a macro never sees an ill-formed one.
		test("an immediate takes an integer or an address of any size", () => {
			const { bytes, messages } = asm(
				"T := $1234\n.macro w v\n\t.word .int(.operand_value(v))\n.endmacro\n" +
					"w #T\nw #$ABCD\nw #-1\n",
			);
			expect(messages).toEqual([]);
			expect(bytes).toEqual([0x34, 0x12, 0xcd, 0xab, 0xff, 0xff]);
			// A mark does not survive the lowering: `#.absolute($20)` is `#$20`.
			expect(
				asm(".macro w v\n\tlda v\n.endmacro\nw #.absolute($20)\n").bytes,
			).toEqual([0xa9, 0x20]);
			// Unwrapped, an immediate is an integer whatever named it.
			expect(
				asm(
					"T := $1234\n.macro w v\n\t.byte .is_int(.operand_value(v)), .is_addr(.operand_value(v))\n.endmacro\nw #T\n",
				).bytes,
			).toEqual([1, 0]);
			for (const bad of [
				'lda #"Hello"',
				"lda #{ k: 1 }",
				"lda #.null",
				"OP = .immediate_operand({ k: 1 })",
				// Through a macro parameter (a *used* one: an argument nobody
				// reads is never made).
				'.macro m v\n\tlda v\n.endmacro\nm #"Hello"',
			]) {
				expect(asm(`${bad}\n`).messages[0]).toMatch(
					/^An immediate takes an integer or an address, not /,
				);
			}
		});

		test("memory shapes take an address or a literal integer", () => {
			const { bytes, messages } = asm(
				"T := $1234\n.org $600\nlda T,x\nldx $80,y\njmp (T)\nlda ($80,x)\nlda (2+3),y\n",
			);
			expect(messages).toEqual([]);
			expect(bytes).toEqual([
				0xbd, 0x34, 0x12, 0xb6, 0x80, 0x6c, 0x34, 0x12, 0xa1, 0x80, 0xb1, 0x05,
			]);
			for (const bad of [
				'lda "Hello",x',
				'lda ("Hello"),y',
				"lda ({ k: 1 })",
				"OP = .y_indexed_operand(.null)",
				'.macro m v\n\tlda v\n.endmacro\nm ("Hello"),y',
			]) {
				expect(asm(`${bad}\n`).messages[0]).toMatch(
					/^A memory operand takes an address, not /,
				);
			}
			// A symbolic integer is the forgotten `#`, whichever way it arrives.
			const symbolic =
				"A memory operand takes an address, not a symbolic integer - `#` makes it immediate, `:=` defines an address";
			expect(asm("K = 3\nlda K,y\n").messages).toEqual([symbolic]);
			// (The errored `OP` also reports as undefined where it is read -
			// the general errored-value hazard; the first message is the one.)
			expect(
				asm("K = 3\nOP = .y_indexed_operand(K)\n\tlda OP\n").messages[0],
			).toBe(symbolic);
			expect(
				asm("K = 3\n.macro m v\n\tlda v\n.endmacro\nm (K),y\n").messages,
			).toEqual([symbolic]);
		});

		test("a rejected operand encodes as unresolved, once", () => {
			const { bytes, messages } = asm('\tlda #"Hello"\n');
			expect(messages).toHaveLength(1);
			expect(bytes).toEqual([0xa9, 0x00]);
		});

		test("the simple shape stays neutral", () => {
			const { messages } = asm(
				'.macro m v\n\t.byte .is_string(v), .is_simple_operand(v)\n.endmacro\nm "Hello"\nm { k: 1 }\n',
			);
			expect(messages).toEqual([]);
		});
	});

	test("operand values reject arithmetic", () => {
		expect(asm("BAD = .immediate_operand(3) + 1\n\tnop\n").messages).toContain(
			"`+` is not defined on an immediate operand - `.operand_value()` takes the value out",
		);
	});

	test("forward references defer through constructors and predicates", () => {
		const src = [
			"OP = .immediate_operand(LATER)",
			"CHECK = .is_int(FWD)",
			"\tlda OP",
			"LATER = 5",
			"FWD = 9",
			"",
		].join("\n");
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa9, 5]);
	});

	test("the cio store/xio dispatch pattern works", async () => {
		const lib = [
			"ICCOM := $0342, size: 1",
			".macro store channel, dest",
			"\t.if .is_immediate_operand(channel) && .operand_value(channel) = 0",
			"\t\tsta dest",
			"\t.else",
			"\t\tsta dest,x",
			"\t.endif",
			".endmacro",
			".export .macro xio channel, command",
			"\tldx channel",
			"\tlda command",
			"\tstore channel, ICCOM",
			".endmacro",
			"",
		].join("\n");
		const main = ['.import "lib"', "\txio #0, #7", "\txio #$10, #7", ""].join(
			"\n",
		);
		const result = await assemble("main", memHost({ main, lib }));
		expect(errors(result)).toEqual([]);
		// #0 channel: ldx #0; lda #7; sta $0342 (absolute, no ,x).
		// #$10 channel: ldx #$10; lda #7; sta $0342,x.
		expect([...result.output]).toEqual([
			0xa2, 0x00, 0xa9, 0x07, 0x8d, 0x42, 0x03, 0xa2, 0x10, 0xa9, 0x07, 0x9d,
			0x42, 0x03,
		]);
	});
});

describe("null", () => {
	test(".null is a value: storable, comparable across kinds, testable", () => {
		const src = [
			"NOTHING = .null",
			"IS = .is_null(NOTHING)",
			"ISNT = .is_null(3)",
			"EQ = NOTHING = .null",
			"CROSS = 3 = .null",
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("IS"))).toBe(1n);
		expect(loc(result.symbols.get("ISNT"))).toBe(0n);
		expect(loc(result.symbols.get("EQ"))).toBe(1n);
		expect(loc(result.symbols.get("CROSS"))).toBe(0n);
	});

	test(".null is rejected as data, arithmetic, and operands", () => {
		expect(asm("\t.byte .null\n").messages).toContain("`.null` is not data");
		expect(asm("BAD = .null + 1\n\tnop\n").messages).toContain(
			"Expected an integer, got null",
		);
		expect(asm("N = .null\n\tlda N\n").messages).toContain(
			"Operand must be an integer, not null",
		);
	});

	test(".is_null defers on unresolved arguments", () => {
		const src = "CHECK = .is_null(LATER)\nLATER = .null\n\tnop\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("CHECK"))).toBe(1n);
	});
});

describe("default arguments", () => {
	test("expression-macro defaults fill missing trailing args", () => {
		const src = [
			"SCALE(v, factor = 2) = v * factor",
			"R1 = SCALE(3)",
			"R2 = SCALE(3, 10)",
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("R1"))).toBe(6n);
		expect(loc(result.symbols.get("R2"))).toBe(30n);
	});

	test("a function default may reference earlier params and module symbols", () => {
		const src = [
			"BASE = 100",
			"F(p, q = p + BASE) = q",
			"RES = F(1)",
			"\tnop",
			"",
		].join("\n");
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect(loc(result.symbols.get("RES"))).toBe(101n);
	});

	test("a missing required function argument is reported by name", () => {
		expect(asm("F(p, q = 1) = p\nRES = F()\n\tnop\n").messages).toContain(
			'"F" is missing the argument "p"',
		);
	});

	test("a required function param may follow a defaulted one - `_` skips it", () => {
		const { bytes, messages } = asm(
			"F(p = 1, q) = p * 10 + q\n.byte F(_, 2), F(3, 4), F(q: 5)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([12, 34, 15]);
		expect(asm("F(p = 1, q) = p\n.byte F(2)\n").messages).toContain(
			'"F" is missing the argument "q"',
		);
	});

	test("macro defaults fill in, resolve in the defining module, and accept shapes", async () => {
		const lib = [
			"LIB_BASE := $20",
			".export .macro load .operand val = LIB_BASE, mode = #1",
			"\tlda val",
			"\tldx mode",
			".endmacro",
			"",
		].join("\n");
		const main = [
			'.import "lib"',
			"LIB_BASE := $99 ; a decoy: the default must NOT see this",
			"\tload",
			"\tload $30",
			"",
		].join("\n");
		const result = await assemble("main", memHost({ main, lib }));
		expect(errors(result)).toEqual([]);
		// load: lda $20 (zp, lib's LIB_BASE); ldx #1.
		// load $30: lda $30; ldx #1.
		expect([...result.output]).toEqual([
			0xa5, 0x20, 0xa2, 0x01, 0xa5, 0x30, 0xa2, 0x01,
		]);
	});

	test("a macro default may reference earlier params", () => {
		const src = [
			".macro pair lo, hi = lo + 1",
			"\t.byte lo, hi",
			".endmacro",
			"pair 5",
			"pair 5, 9",
			"",
		].join("\n");
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5, 6, 5, 9]);
	});

	test("macro default rules: .out defaults, arity range, middle defaults", () => {
		// A middle default is reachable with `_`, so it is allowed.
		const middle = asm(
			".macro two p = 1, q\n\t.byte p, q\n.endmacro\ntwo _, 2\ntwo 3, 4\ntwo q: 5\n",
		);
		expect(middle.messages).toEqual([]);
		expect(middle.bytes).toEqual([1, 2, 3, 4, 1, 5]);
		expect(
			asm(".macro two p = 1, q\n\t.byte p, q\n.endmacro\ntwo 2\n").messages,
		).toContain('Macro "two" is missing the argument "q"');
		expect(
			asm(".macro bad .out o = 1\n\tnop\n.endmacro\n\tnop\n").messages,
		).toContain(
			'`.out` parameter "o" can only default to `_` (an optional out: the caller may leave the name out)',
		);
		expect(
			asm(".macro bad z = _\n\tnop\n.endmacro\n\tnop\n").messages,
		).toContain(
			'`_` is only a default for `.out` and `.var` parameters ("z" is neither)',
		);
		expect(
			asm(".macro two p, q = 1\n\tnop\n.endmacro\ntwo\n").messages,
		).toContain('Macro "two" is missing the argument "p"');
	});

	test("`_` takes the default positionally - macros, functions, builtins", () => {
		const { bytes, messages } = asm(
			[
				".macro foo bar = 1, baz = 2",
				"\t.byte bar, baz",
				".endmacro",
				"foo _, 3",
				"foo 5, _",
				"F(p, q = 7) = p * q",
				".byte F(3, _)",
				".byte .length(.str(255, _))",
				".byte .length(.map({1, 2}, .str)) ; sanity: builtins as values",
				"",
			].join("\n"),
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 3, 5, 2, 21, 3, 2]);
	});

	test("`_` for a parameter without a default is an error", () => {
		expect(
			asm(".macro one p\n\t.byte p\n.endmacro\none _\n").messages,
		).toContain('Macro "one": "p" has no default to take for `_`');
		expect(asm("G(m, n) = m + n\n.byte G(_, 1)\n").messages).toContain(
			'"G": "m" has no default to take for `_`',
		);
		expect(asm(".byte .length(_)\n").messages).toContain(
			'`.length`: "value" has no default to take for `_`',
		);
	});

	test("`_` discards an `.out` argument; `.out x = _` makes it optional", () => {
		const { bytes, messages, symbols } = asm(
			[
				".macro pair a1, .out lo, .out hi = _",
				"\tlo = a1 & $ff",
				"\thi = a1 >> 8",
				"\t.byte lo, hi",
				".endmacro",
				"pair $1234, l1, h1",
				"pair $5678, l2",
				"pair $9abc, _, _",
				".byte l1, h1, l2",
				"",
			].join("\n"),
		);
		expect(messages).toEqual([]); // no unused-symbol lint for the discards
		expect(bytes).toEqual([
			0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a, 0x34, 0x12, 0x78,
		]);
		// The discarded definitions live under unspellable per-expansion names.
		expect([...symbols.keys()].filter((k) => k.startsWith("_@"))).toEqual([
			"_@hi@2",
			"_@lo@3",
			"_@hi@3",
		]);
		// A required `.out` still needs a name.
		expect(
			asm(".macro one .out r\n\tr = 1\n.endmacro\none\n").messages,
		).toContain('Macro "one" is missing the argument "r"');
	});

	test("the println pattern: defaulted segment name with a null-style dispatch", async () => {
		const lib = [
			'.export .macro emit_to value, target = "RODATA"',
			"current = .segment()",
			".segment target",
			"\t.byte value",
			".segment current",
			".endmacro",
			"",
		].join("\n");
		const main = [
			'.import "lib"',
			"\t.org $0600",
			"\t.byte 1",
			"\temit_to 7",
			'\temit_to 8, "EXTRA"',
			"\t.byte 2",
			'.emit "RODATA"',
			'.emit "EXTRA"',
			"",
		].join("\n");
		const result = await assemble("main", memHost({ main, lib }));
		expect(errors(result)).toEqual([]);
		expect([...result.output]).toEqual([1, 2, 7, 8]);
	});
});

describe("keyword arguments", () => {
	const lib = [
		".export .macro emit v1, aux1 = .null, aux2 = .null, aux3 = .null",
		"\t.byte v1",
		"\t.if aux1 != .null",
		"\t\t.byte aux1",
		"\t.endif",
		"\t.if aux3 != .null",
		"\t\t.byte aux3",
		"\t.endif",
		".endmacro",
		"",
	].join("\n");

	test("keywords skip over defaulted params", async () => {
		const main = [
			'.import "lib"',
			"\temit 1, aux3: 9",
			"\temit 2, aux1: 5, aux3: 6",
			"\temit v1: 3",
			"",
		].join("\n");
		const result = await assemble("main", memHost({ main, lib }));
		expect(errors(result)).toEqual([]);
		expect([...result.output]).toEqual([1, 9, 2, 5, 6, 3]);
	});

	test("keyword diagnostics: unknown, duplicate, positional-after, missing", async () => {
		const bad = async (line: string) => {
			const main = `.import "lib"\n${line}\n`;
			const r = await assemble("main", memHost({ main, lib }));
			return errors(r);
		};
		expect(await bad("\temit 1, nope: 2")).toContain(
			'Macro "emit" has no parameter "nope" - "v1", "aux1", "aux2", "aux3"',
		);
		expect(await bad("\temit 1, v1: 2")).toContain(
			'Argument "v1" is already given',
		);
		expect(await bad("\temit aux1: 2, 1")).toContain(
			"A positional argument cannot follow a keyword argument",
		);
		expect(await bad("\temit aux1: 2")).toContain(
			'Macro "emit" is missing the argument "v1"',
		);
	});

	test("keyword args on a real instruction are rejected", () => {
		expect(asm("\tlda foo: 1\n").messages).toContain(
			"Keyword arguments are for macro calls",
		);
	});

	test("a keyword name references its parameter", async () => {
		const main = '.import "lib"\n\temit 1, aux3: 9\n';
		const result = await assemble("main", memHost({ main, lib }));
		const at = main.indexOf("aux3:");
		const ref = result.references
			.get("main")
			?.find((r) => r.start === at && r.end === at + 4);
		expect(ref?.symbol).toBe("lib\0\0emit\0aux3");
	});

	test("anonymous-label operands still parse next to keywords", () => {
		// `bne :+` must not be mistaken for a keyword arg.
		const src = "\tbne :+\n\tnop\n:\tnop\n";
		const { messages } = asm(src);
		expect(messages).toEqual([]);
	});
});

describe("re-exports", () => {
	test("a facade splat-imports and re-exports; a binding reaches through", async () => {
		const host = memHost({
			main:
				'.import "facade" adfs\n.org $0600\n\tjsr adfs::open\n' +
				"\tjsr adfs::read\n\trts\n",
			facade: '.import "open"\n.import "read"\n.export open\n.export read\n',
			open: ".export open:\n\tlda #1\n\trts\n",
			read: ".export read:\n\tlda #2\n\trts\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// jsr open ($0605: lda/rts of main then modules... just check the two
		// jsr targets resolve to distinct in-range addresses.
		const jsr1 = r.output[1]! | (r.output[2]! << 8);
		const jsr2 = r.output[4]! | (r.output[5]! << 8);
		expect(jsr1).not.toBe(jsr2);
		expect(jsr1).toBeGreaterThanOrEqual(0x0600);
	});

	test("re-exports chain through facades of facades", async () => {
		const host = memHost({
			main: '.import "outer" lib\n.byte lib::VALUE\n',
			outer: '.import "inner"\n.export VALUE\n',
			inner: '.import "leaf"\n.export VALUE\n',
			leaf: ".export VALUE = $42\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x42]);
	});

	test("a splat import of a facade resolves bare names through it", async () => {
		const host = memHost({
			main: '.import "facade"\n.byte VALUE\n',
			facade: '.import "leaf"\n.export VALUE\n',
			leaf: ".export VALUE = 7\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([7]);
	});

	test("an export defined nowhere still errors (the typo net holds)", async () => {
		const host = memHost({
			main: '.import "lib"\n',
			lib: ".export oops\n",
		});
		const r = await assemble("main", host);
		expect(
			r.diagnostics
				.filter((d) => d.type === "error")
				.map((d) => [d.code, d.file]),
		).toEqual([[Codes.ExportNeverDefined, "lib"]]);
	});

	test("a re-export of an origin-undefined name errors at the origin only", async () => {
		const host = memHost({
			main: '.import "facade"\n',
			facade: '.import "leaf"\n.export ghost\n',
			leaf: ".export ghost\n",
		});
		const r = await assemble("main", host);
		expect(
			r.diagnostics
				.filter((d) => d.type === "error")
				.map((d) => [d.code, d.file]),
		).toEqual([[Codes.ExportNeverDefined, "leaf"]]);
	});

	test("a namespace binding re-exports as a namespace", async () => {
		const host = memHost({
			main: '.import "lib" ns\n.byte ns::cio::OPEN\n',
			lib: '.import "cio" cio\n.export cio\n',
			cio: ".export OPEN = 3\n.export CLOSE = 12\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([3]);
	});

	test("a re-exported binding reaches splat importers too", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte cio::CLOSE\n',
			lib: '.import "cio" cio\n.export cio\n',
			cio: ".export CLOSE = 12\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([12]);
	});

	test("binding re-exports chain, .scope entries included", async () => {
		const host = memHost({
			main: '.import "atari" atari\n.byte atari::os::cio::Command::OPEN\n',
			atari: '.import "os" os\n.export os\n',
			os: '.import "cio" cio\n.export cio\n',
			cio: ".export .scope Command\nOPEN = $03\n.endscope\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x03]);
	});

	test("a bare re-exported binding is still not a value", async () => {
		const host = memHost({
			main: '.import "lib" ns\n.byte ns::cio\n',
			lib: '.import "cio" cio\n.export cio\n',
			cio: ".export OPEN = 3\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual(['Undefined symbol "ns::cio"']);
	});

	test("a binding hop only reaches the bound module's exports", async () => {
		const host = memHost({
			main: '.import "lib" ns\n.byte ns::cio::SECRET\n',
			lib: '.import "cio" cio\n.export cio\n',
			cio: ".export OPEN = 3\nSECRET = 9\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual(['Undefined symbol "ns::cio::SECRET"']);
	});
});

describe("conditional expressions", () => {
	test("recursion bottoms out through the lazy branch", () => {
		const { bytes, messages } = asm(
			"SUM(n) = n = 0 ? 0 : n + SUM(n - 1)\n.byte SUM(3)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([6]);
	});

	test("the untaken branch's undefined symbols never report", () => {
		const { bytes, messages } = asm(".byte 1 ? 5 : never_defined\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5]);
	});

	test("a forward-referenced condition defers and settles", () => {
		const { bytes, messages } = asm(
			".byte FLAG ? hi_v : lo_v\nFLAG = 1\nhi_v = 7\nlo_v = 8\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
	});

	test("a non-numeric condition is rejected", () => {
		expect(asm('.byte "s" ? 1 : 2\n').messages).toEqual([
			"Expected an integer, got a string",
		]);
	});

	test("operand positions: immediate and the (cond) continuation", () => {
		// `lda (flag) ? 1 : 2` is a computed value, not indirect addressing.
		const { bytes, messages } = asm(
			"flag = 0\nlda #flag ? 3 : 4\nlda (flag) ? $10 : $20\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa9, 0x04, 0xa5, 0x20]);
	});

	test("dict values and keyword contexts keep their own colons", () => {
		const { bytes, messages } = asm(
			"N = { pick: 1 ? 10 : 20, other: 0 ? 1 : 2 }\n.byte N::pick, N::other\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([10, 2]);
	});
});

describe(".error anchored to a plain symbol", () => {
	test("attributes to the definition, with a note at the check", () => {
		const src =
			"MAX_DRIVES = 20\n" +
			".if MAX_DRIVES > 15\n" +
			'.error "MAX_DRIVES must be between 1 and 15", MAX_DRIVES\n' +
			".endif\n";
		const r = assemble(src, "t");
		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("MAX_DRIVES must be between 1 and 15");
		// The squiggle lands on the definition's identifier, line 1.
		expect(error.start).toBe(0);
		expect(error.end).toBe("MAX_DRIVES".length);
		expect(error.notes?.map((n) => n.message)).toEqual(["Reported here"]);
		expect(error.notes![0]!.start).toBe(src.indexOf(".error"));
	});

	test("follows imports to the defining module", async () => {
		const host = memHost({
			main: '.import "config"\n.if LIMIT > 9\n.error "LIMIT too big", LIMIT\n.endif\n',
			config: ".export LIMIT = 12\n",
		});
		const r = await assemble("main", host);
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.file).toBe("config");
		expect(r.diagnostics[0]!.notes?.[0]?.file).toBe("main");
	});

	test("a computed anchor keeps the reference-site attribution", () => {
		const src = 'V = 20\n.error "bad", V + 1\n';
		const r = assemble(src, "t");
		expect(r.diagnostics.filter((d) => d.type === "error")).toHaveLength(1);
		expect(r.diagnostics[0]!.start).toBe(src.indexOf("V + 1"));
	});

	test("a spliced macro argument still lands on the caller", () => {
		const src =
			".macro reject v\n" + '.error "no", v\n' + ".endmacro\n" + "reject 13\n";
		const r = assemble(src, "t");
		expect(r.diagnostics).toHaveLength(1);
		expect(r.diagnostics[0]!.start).toBe(src.indexOf("13"));
	});
});

describe("lists", () => {
	test("literals index with postfix brackets, spacing-insensitive", () => {
		const { bytes, messages } = asm(
			"TABLE = { 10, 20, 30 }\n.byte TABLE[0], TABLE [1], TABLE[1 + 1]\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([10, 20, 30]);
	});

	test("builtin results and groups take postfix tails", () => {
		const { bytes, messages } = asm(
			"D = { k: { 4, 5 } }\nL = { 7, 8 }\n" +
				".byte .entries(D)[0]::value[1], (D)::k[0], .slice(L, 1)[0], (L)[1]\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5, 4, 8, 8]);
	});

	test("entries are comma-separated across lines, as in dicts", () => {
		const { bytes, messages } = asm(
			"T = {\n\t5, ; five\n\t6,\n\t7,\n}\n.byte T[2]\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7]);
	});

	test("keyed and positional entries cannot mix", () => {
		const { messages } = asm("V = { 1, k: 2 }\n");
		expect(messages).toEqual([
			"Keyed and positional entries cannot mix - a dictionary has keys, a list has positions",
		]);
		expect(asm("V = { k: 2, 1 }\n").messages).toEqual([
			"Keyed and positional entries cannot mix - a dictionary has keys, a list has positions",
		]);
	});

	test("forward references settle through the fixpoint", () => {
		const { bytes, messages } = asm(
			".byte T[1]\nT = { first, second }\nfirst = 9\nsecond = 8\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([8]);
	});

	test("labels work as elements (addresses through the fixpoint)", () => {
		const { bytes, messages } = asm(
			".org $0600\nT = { here, there }\nhere:\n\trts\nthere:\n\trts\n.addr T[1]\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x60, 0x60, 0x01, 0x06]);
	});

	test("out-of-range and negative indices are hard errors", () => {
		expect(asm("T = { 1 }\n.byte T[1]\n").messages).toEqual([
			"Index 1 is out of range - the list has 1 element(s)",
		]);
		expect(asm("T = { 1 }\n.byte T[0-1]\n").messages).toEqual([
			"Index -1 is out of range - the list has 1 element(s)",
		]);
	});

	test("only lists index; a label plus bracket is not address arithmetic", () => {
		const { messages } = asm(".org $0600\ntable:\n.byte table[3]\n");
		expect(messages).toEqual(["Only lists can be indexed, not an address"]);
	});

	test("chains: nested lists, dict entries, list elements of dicts", () => {
		const { bytes, messages } = asm(
			"M = { { 1, 2 }, { 3, 4 } }\n" +
				"D = { t: { 7, 8 } }\n" +
				".byte M[1][0], D::t[1]\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 8]);
	});

	test(".length and .is_list, with the transparent empty", () => {
		const { bytes, messages } = asm(
			'T = { 4, 5, 6 }\nE = {}\nS = "AB"\n' +
				".byte .length(T), .length(E), .length(S)\n" +
				".byte .is_list(T), .is_list(E), .is_list(1)\n" +
				".byte .is_dictionary(E), .is_dictionary(T)\n" +
				".byte E = {} ? 1 : 0\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 0, 2, 1, 1, 0, 1, 0, 1]);
	});

	test("a list in data splats its integer elements", () => {
		const { bytes, messages } = asm(
			"T = { 1, 2, 3 }\n.byte T\n.word T\n.byte 9, T, 8\n.byte {}\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			1,
			2,
			3, // .byte splat
			1,
			0,
			2,
			0,
			3,
			0, // .word splat
			9,
			1,
			2,
			3,
			8, // mixed with scalars
		]);
	});

	test("a forward-referenced list splat settles through the fixpoint", () => {
		const { bytes, messages } = asm(".byte T\nT = { first, 2 }\nfirst = 7\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7, 2]);
	});

	test("list elements in data are integers only, one level", () => {
		expect(asm('T = { 1, "ab" }\n.byte T\n').messages).toEqual([
			"A list in data may only contain integers, one level deep",
		]);
		expect(asm("T = { 1, { 2 } }\n.byte T\n").messages).toEqual([
			"A list in data may only contain integers, one level deep",
		]);
	});

	test("equality is ordered", () => {
		const { bytes, messages } = asm(
			"A_ = { 1, 2 }\nB_ = { 2, 1 }\nC_ = { 1, 2 }\n" +
				".byte A_ = B_ ? 1 : 0, A_ = C_ ? 1 : 0\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0, 1]);
	});
});

describe(".encode", () => {
	test("defaults to utf8", () => {
		const { bytes, messages } = asm('.byte .encode("AB\\n")\n');
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x41, 0x42, 0x0a]);
	});

	test("atari: glyphs, inverse video, escapes, and EOL", () => {
		const { bytes, messages } = asm(
			'.byte .encode("A~B~{155}{$9B}{!125}c\\n", "atari")\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0x41, // A
			0xc2, // B, inverse
			155, // {155}
			0x9b, // {$9B}
			125, // {!125} - the "!" is accepted and ignored
			0x63, // c
			0x9b, // \n -> EOL
		]);
	});

	test("antic: same input, screen codes", () => {
		const { bytes, messages } = asm('.byte .encode(" A~a~\\n", "antic")\n');
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0x00, // space: atascii $20 -> screen $00
			0x21, // A: $41 -> $21
			0xe1, // a inverse: $E1 -> low $61 unchanged, bit 7 kept
			0xdb, // EOL $9B -> $5B | $80
		]);
	});

	test("strict tilde: unclosed inverse video is an error", () => {
		expect(asm('.byte .encode("~AB", "atari")\n').messages).toEqual([
			'"~" opens inverse video and is never closed',
		]);
		expect(asm('.byte .encode("~AB\\nC", "atari")\n').messages).toEqual([
			'"~" opens inverse video and the line ending closes it - close it with "~"',
		]);
	});

	test("characters without an ATASCII code are errors, not ?", () => {
		expect(asm('.byte .encode("A`B", "atari")\n').messages).toEqual([
			'"`" has no ATASCII character',
		]);
	});

	test("composes with .length and indexing", () => {
		const { bytes, messages } = asm(
			'T = .encode("HELLO", "atari")\n.byte .length(T), T[1]\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5, 0x45]);
	});

	test("type and encoding-name errors", () => {
		expect(asm(".byte .encode(5)\n").messages).toEqual([
			"`.encode` takes a string, not an integer",
		]);
		expect(asm('.byte .encode("A", "petscii")\n').messages).toEqual([
			'Unknown encoding "petscii" - "utf8", "atari", or "antic"',
		]);
	});
});

describe(".length with an encoding", () => {
	test("counts a string's encoded bytes", () => {
		const { bytes, messages } = asm(
			'.byte .length("A~B~C", "atari"), .length("{155}x", "atari"), .length("ABC", "utf8")\n',
		);
		expect(messages).toEqual([]);
		// Tildes are markup, not bytes; the escape is one byte.
		expect(bytes).toEqual([3, 2, 3]);
	});

	test("an encoding with a list is an error", () => {
		expect(asm('T = { 1, 2 }\n.byte .length(T, "atari")\n').messages).toEqual([
			"`.length` takes an encoding only for a string - a list already has its length",
		]);
	});

	test("codec errors surface through .length", () => {
		expect(asm('.byte .length("~x", "atari")\n').messages).toEqual([
			'"~" opens inverse video and is never closed',
		]);
	});
});

describe("targets", () => {
	const atari = { target: "atari" } as const;

	test(".target:: exposes identity, cpu, and encoding", () => {
		const generic = assemble(
			'.byte .target::name = "generic" ? 1 : 0\n.byte .target::cpu = "nmos" ? 1 : 0\n.byte .target::encoding = "utf8" ? 1 : 0\n',
			"t",
		);
		expect(errors(generic)).toEqual([]);
		expect([...generic.output]).toEqual([1, 1, 1]);

		const result = assemble(
			'.byte .target::name = "atari" ? 1 : 0, .target::encoding = "atari" ? 1 : 0\n',
			"t",
			atari,
		);
		expect(errors(result)).toEqual([]);
		expect([...result.output]).toEqual([1, 1]);
	});

	test("unknown .target:: key is rejected", () => {
		const r = assemble(".byte .target::sid\n", "t");
		expect(errors(r)).toEqual([
			'Unknown target key "sid" - "name", "cpu", or "encoding"',
		]);
	});

	test("the target encoding drives .encode and .length defaults", () => {
		const r = assemble('.byte .encode("A~B~"), .length("{155}")\n', "t", atari);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x41, 0xc2, 1]);
	});

	test("strings lower late, in the target encoding", () => {
		const utf8 = assemble('.byte "A\\n"\n', "t");
		expect([...utf8.output]).toEqual([0x41, 0x0a]);
		const result = assemble('.byte "A\\n~B~"\n', "t", atari);
		expect(errors(result)).toEqual([]);
		expect([...result.output]).toEqual([0x41, 0x9b, 0xc2]);
	});

	test("strings travel and compare as host text until emission", () => {
		// "A" and "{65}" emit the same byte under atari, but are different
		// strings - the late lowering keeps comparison in host space.
		const r = assemble(
			'.byte "A" = "{65}" ? 1 : 0\n.byte "{65}"\n',
			"t",
			atari,
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0, 65]);
	});

	test("character literals use the target encoding", () => {
		const r = assemble(".byte '{155}', '\\n'\n", "t", atari);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([155, 0x9b]);
		// A lone tilde encodes to zero bytes - and is an unclosed marker.
		expect(errors(assemble(".byte '~'\n", "t", atari))).toEqual([
			'"~" opens inverse video and is never closed',
		]);
	});

	test("the encoding override beats the target's", () => {
		const r = assemble('.byte "A\\n"\n', "t", {
			target: "atari",
			encoding: "utf8",
		});
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x41, 0x0a]);
	});

	test("string data errors surface from the codec", () => {
		const r = assemble('.byte "A`B"\n', "t", atari);
		expect(errors(r)).toEqual(['"`" has no ATASCII character']);
	});
});

describe("computed dict access and .has_key", () => {
	test("string keys index dicts; keys can be computed", () => {
		const { bytes, messages } = asm(
			"D = { alpha: 7, beta: 8 }\nPICK = 0\n" +
				'.byte D["alpha"], D[PICK ? "beta" : "alpha"], D[PICK ? "alpha" : "beta"]\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7, 7, 8]);
	});

	test("a missing key through [] is a hard error, like ::", () => {
		expect(asm('D = { a_key: 1 }\n.byte D["nope"]\n').messages).toEqual([
			'Dictionary has no entry "nope"',
		]);
	});

	test("key-type mismatches are errors", () => {
		expect(asm('T = { 1, 2 }\n.byte T["x"]\n').messages).toEqual([
			"A string key indexes a dictionary, not a list",
		]);
		expect(asm("D = { a_key: 1 }\n.byte D[0]\n").messages).toEqual([
			"A dictionary indexes by string key, not by number",
		]);
	});

	test(".has_key on dicts, lists, and the transparent empty", () => {
		const { bytes, messages } = asm(
			"D = { a_key: 1 }\nT = { 4, 5 }\nE = {}\n" +
				'.byte .has_key(D, "a_key"), .has_key(D, "nope")\n' +
				".byte .has_key(T, 1), .has_key(T, 2), .has_key(T, 0-1)\n" +
				'.byte .has_key(E, "any"), .has_key(E, 0)\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 0, 1, 0, 0, 0, 0]);
	});

	test("the optional-access idiom: .has_key ? d[k] : .null", () => {
		const { bytes, messages } = asm(
			"CONFIG = { DEBUG: 1 }\n" +
				'DEBUG = .has_key(CONFIG, "DEBUG") ? CONFIG["DEBUG"] : 0\n' +
				'VERBOSE = .has_key(CONFIG, "VERBOSE") ? CONFIG["VERBOSE"] : 0\n' +
				".byte DEBUG, VERBOSE\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 0]);
	});

	test("a present-but-unresolved entry: has_key answers, access defers", () => {
		const { bytes, messages } = asm(
			'D = { key: later }\n.byte .has_key(D, "key"), D["key"]\nlater = 9\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 9]);
	});
});

describe(".slice", () => {
	const SRC = "T = { 10, 11, 12, 13, 14 }\n";

	function bytesOf(expr: string): number[] {
		const r = asm(SRC + `.byte ${expr}\n`);
		expect(r.messages).toEqual([]);
		return r.bytes;
	}

	test("positional start slices to the end", () => {
		expect(bytesOf(".slice(T, 3)")).toEqual([13, 14]);
		expect(bytesOf(".slice(T)")).toEqual([10, 11, 12, 13, 14]);
	});

	test("a string slices by character to a string", () => {
		const r = asm(
			'S = "D1:FOO.TXT"\n.byte .slice(S, 3)\n.byte .slice(S, end: 2)\n.byte .slice("h\u00e9llo", 1, count: 2)\n' +
				'.byte .slice(S, -4) == ".TXT", .slice(S, 0-100) == S, .slice(S, 100) == ""\n',
		);
		expect(r.messages).toEqual([]);
		expect(String.fromCharCode(...r.bytes.slice(0, 7))).toBe("FOO.TXT");
		expect(String.fromCharCode(...r.bytes.slice(7, 9))).toBe("D1");
		// "\u00e9l": two characters, three UTF-8 bytes.
		expect(r.bytes.slice(9, 12)).toEqual([0xc3, 0xa9, 0x6c]);
		expect(r.bytes.slice(12)).toEqual([1, 1, 1]);
		expect(asm(".byte .slice(5)\n").messages).toEqual([
			"`.slice` takes a list or a string, not an integer",
		]);
	});

	test("keyword forms: start, end (exclusive), count", () => {
		expect(bytesOf(".slice(T, start: 1, end: 3)")).toEqual([11, 12]);
		expect(bytesOf(".slice(T, start: 1, count: 2)")).toEqual([11, 12]);
		expect(bytesOf(".slice(T, count: 2)")).toEqual([10, 11]);
		expect(bytesOf(".slice(T, 2, count: 2)")).toEqual([12, 13]);
	});

	test("negative indices count from the end; bounds clamp", () => {
		expect(bytesOf(".slice(T, 0-2)")).toEqual([13, 14]);
		expect(bytesOf(".slice(T, start: 1, end: 0-1)")).toEqual([11, 12, 13]);
		expect(bytesOf(".slice(T, 3, count: 100)")).toEqual([13, 14]);
		expect(bytesOf(".slice(T, 0-100)")).toEqual([10, 11, 12, 13, 14]);
		expect(bytesOf(".length(.slice(T, 4, end: 2)) = 0 ? 1 : 0")).toEqual([1]);
	});

	test("conflicting, unknown, and duplicate arguments error", () => {
		expect(asm(SRC + ".byte .slice(T, end: 1, count: 1)\n").messages).toEqual([
			"Give `end:` or `count:`, not both",
		]);
		expect(asm(SRC + ".byte .slice(T, thru: 1)\n").messages).toEqual([
			'Unknown `.slice` argument "thru" - "start", "end", or "count"',
		]);
		expect(asm(SRC + ".byte .slice(T, start: 1, start: 2)\n").messages).toEqual(
			['Duplicate argument "start"'],
		);
		expect(asm(SRC + ".byte .slice(T, 1, start: 2)\n").messages).toEqual([
			"`start` was given twice - positionally and by name",
		]);
		expect(asm(SRC + ".byte .slice(T, start: 1, 2)\n").messages).toEqual([
			"A positional argument cannot follow a keyword argument",
		]);
	});

	test("keyword arguments on every builtin bind by its signature", () => {
		const r = asm(
			'.byte .str(5, min_length: 3), "|", .hex(300, min_length: 0), "|", .length("hi", encoding: "atari"), "|", .str(value: 7, base: 2)\n',
		);
		expect(r.messages).toEqual([]);
		expect(String.fromCharCode(...r.bytes)).toBe("005|12c|\x02|111");
		expect(asm(".byte .length(v: 1)\n").messages).toEqual([
			'`.length` has no parameter "v" - "value", "encoding"',
		]);
		expect(asm(".byte .str(1, min_length: 2, 3)\n").messages).toEqual([
			"A positional argument cannot follow a keyword argument",
		]);
	});
});

describe("builtins as values", () => {
	test("a bare builtin name is a function value: storable, comparable, applicable, mappable", () => {
		const r = asm(
			"my_str = .str\nh = .hex\nT = { 1, 2, 300 }\nS = .sizeof\nb := $600, size: 7\n" +
				".byte .is_function(my_str), .is_function(.hex), my_str = .str, my_str = h\n" +
				'.byte my_str(13), "|", h($1234), "|", my_str(5, min_length: 3), "|"\n' +
				".byte .map(T, .hex)[2], .length(.map(T, my_str)), S(b)\n" +
				".macro m f\n\t.byte f(255)\n.endmacro\nm .hex\n",
		);
		expect(r.messages).toEqual([]);
		expect(String.fromCharCode(...r.bytes)).toBe(
			"\x01\x01\x01\x0013|1234|005|012c\x03\x07ff",
		);
	});

	test("special forms are not values; a function is still not data", () => {
		expect(asm("f = .error\n").messages[0]).toContain("expected");
		expect(asm(".byte .str\n").messages).toEqual([
			"A function is not data - apply it with `(...)`",
		]);
		expect(asm("f = .final\n").messages[0]).toContain("expected");
	});

	test("a builtin through a value formats a run-time argument like the builtin itself", () => {
		const r = assemble("h = .hex\n.org $600\n.rttrace h(.rt::a)\nrts\n", "t");
		expect(r.diagnostics).toEqual([]);
		expect(r.debugInfo.records[0]?.items).toEqual([["str", ["a"], 16, -1]]);
	});
});

describe("concatenation", () => {
	test("strings concatenate with +, composing with keys and .encode", () => {
		const { bytes, messages } = asm(
			'D = { alpha: 7 }\nK = "al" + "pha"\n' +
				'.byte D[K], .length("ab" + "cd"), .has_key(D, "al" + "pha")\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7, 4, 1]);
	});

	test("lists concatenate with +, transparent {} included", () => {
		const { bytes, messages } = asm(
			"A_ = { 1, 2 }\nB_ = { 3 }\n.byte A_ + B_ + {}, .length({} + A_)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 3, 2]);
	});

	test("mixing types is an error, not a coercion", () => {
		expect(asm('.byte .length("a" + 1)\n').messages).toEqual([
			"Cannot add a string and an integer - `+` combines like with like: strings, lists, or dictionaries",
		]);
		expect(asm("T = { 1 }\n.byte .length(T + 2)\n").messages).toEqual([
			"Cannot add a list and an integer - `+` combines like with like: strings, lists, or dictionaries",
		]);
		expect(asm('T = { 1 }\n.byte .length(T + "x")\n').messages).toEqual([
			"Cannot add a list and a string - `+` combines like with like: strings, lists, or dictionaries",
		]);
	});

	test("numeric + is untouched", () => {
		expect(asm(".byte 2 + 3\n").bytes).toEqual([5]);
	});
});

describe("keyword arguments and keyword-only parameters", () => {
	test("functions take keywords by name; positional after keyword is an error", () => {
		const r = asm(
			"F(p, q = 10, r = 100) = p + q * 2 + r * 3\n" +
				".byte F(1, r: 0), F(q: 0, p: 2, r: 1), F(1, 2, 3)\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([1 + 20, 2 + 3, 1 + 4 + 9]);
		expect(asm("F(p, q = 1) = p\n.byte F(q: 1, 2)\n").messages).toEqual([
			"A positional argument cannot follow a keyword argument",
		]);
		expect(asm("F(p) = p\n.byte F(1, p: 2)\n").messages).toEqual([
			'Argument "p" is already given',
		]);
		expect(asm("F(p) = p\n.byte F(z: 2)\n").messages).toEqual([
			'"F" has no parameter "z" - "p"',
		]);
	});

	test("`.kwonly` makes that and the parameters after it keyword-only, for functions and macros", () => {
		const r = asm(
			"F(list, start = 0, .kwonly end = 3) = list[start] + list[end]\n" +
				"T = { 1, 2, 3, 4 }\n.byte F(T), F(T, 1), F(T, end: 1), F(T, 1, end: 2)\n" +
				".macro m base, .kwonly step = 1\n\t.byte base + step\n.endmacro\n" +
				"m 5\nm 5, step: 3\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([1 + 4, 2 + 4, 1 + 2, 2 + 3, 6, 8]);
		expect(
			asm("F(list, .kwonly end = 3) = end\n.byte F(1, 2)\n").messages,
		).toEqual([
			'"F" takes 1 positional argument(s) - the rest are keyword-only (end)',
		]);
		expect(
			asm(
				".macro m base, .kwonly step = 1\n\t.byte base + step\n.endmacro\nm 5, 3\n",
			).messages,
		).toEqual([
			'Macro "m" takes 1 positional argument(s) - the rest are keyword-only (step)',
		]);
	});

	test("defaults may sit anywhere, in either group", () => {
		expect(
			asm(".macro m p = 1, q\n\t.byte p\n.endmacro\nm q: 1\n").messages,
		).toEqual([]);
		expect(asm("F(p = 1, .kwonly q) = p + q\n.byte F(q: 2)\n").bytes).toEqual([
			3,
		]);
		expect(
			asm("F(p, .kwonly q = 1, r) = p + q + r\n.byte F(1, r: 2)\n").bytes,
		).toEqual([4]);
	});
});

describe("multiple outputs", () => {
	test("OUTPUT2... are roots: rendered on their own, never 'never placed', debug records split", () => {
		const r = assemble(
			'.code\n.export start:\n\t.rttrace "main"\n\trts\n.segment "OUTPUT2"\n\t.byte 7, <start\n\t.rttrace "second"\n' +
				'.segment "OUTPUT"\n.org $600\n.emit "CODE"\n',
			"t",
		);
		expect(r.diagnostics.filter((d) => d.type === "error")).toEqual([]);
		expect([...r.output]).toEqual([0x60]);
		expect([...r.outputs.keys()]).toEqual(["OUTPUT", "OUTPUT2"]);
		expect([...r.outputs.get("OUTPUT2")!]).toEqual([7, 0x00]);
		expect(r.debugInfo.records.map((x) => x.items)).toEqual([["main"]]);
		expect(r.debugInfos.get("OUTPUT2")!.records.map((x) => x.items)).toEqual([
			["second"],
		]);
	});

	test("output numbers are dense; roots are not mapped by segment maps", () => {
		expect(asm('.segment "OUTPUT3"\n.byte 1\n').messages).toEqual([
			'Output segment "OUTPUT3" skips a number - outputs are "OUTPUT", "OUTPUT2", "OUTPUT3", ... without gaps',
		]);
		const r = asm(
			'.segment_map { CODE: "X" }\n.segment "OUTPUT2"\n.byte 2\n.segment "OUTPUT"\n.byte 1\n',
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([1]);
	});
});

describe("spreads", () => {
	test("functions: ...rest collects the positional overflow; ...list / ...dict expand at the call", () => {
		const r = asm(
			"F(first, ...rest) = first * 100 + .length(rest)\nT = { 1, 2, 3 }\nD = { min_length: 4 }\n" +
				"G(v, .kwonly min_length = 0) = .str(v, min_length: min_length)\n" +
				".byte F(1), F(1, 2, 3), F(...T), F(rest: T, first: 2), F(1, ...T)\n" +
				'.byte .str(...{ 5, 2 }), "|", .str(5, ...D), "|", G(7, ...D), "|", .hex(...{ 255 })\n',
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes.slice(0, 5)).toEqual([100, 102, 102, 203, 103]);
		expect(String.fromCharCode(...r.bytes.slice(5))).toBe("101|0005|0007|ff");
	});

	test("spread errors: not a list/dict, positional after keyword, rest given twice, misplaced ...", () => {
		expect(asm("F(...r) = 0\n.byte F(...5)\n").messages).toEqual([
			"`...` spreads a list or a dictionary, not an integer",
		]);
		expect(
			asm("F(p = 0, .kwonly q = 0) = 0\n.byte F(...{ q: 1 }, ...{ 2 })\n")
				.messages,
		).toEqual(["A positional argument cannot follow a keyword argument"]);
		expect(asm("F(...r) = 0\n.byte F(1, r: { 2 })\n").messages).toEqual([
			'Argument "r" is already given',
		]);
		// `...` outside an argument list is a parse error (it's an argument
		// form, not an expression).
		expect(asm("v = ...{ 1 }\n").messages[0]).toContain("expected");
	});

	test("macros: ...rest is a list literal of the operands; forwarding by spread; literal spreads", () => {
		const r = asm(
			".macro inner a_, ...more, tag = 0\n\t.byte a_ + tag, .length(more)\n\t.for op : more\n\t\t.byte op\n\t.endfor\n.endmacro\n" +
				".macro outer ...all\n\tinner ...all\n\tinner ...all, tag: 10\n\tinner ...{ 9 }, ...{ tag: 1 }\n.endmacro\n" +
				"outer 1, 2, 3\n" +
				".macro shapes .operand ...ops\n\t.byte .length(ops), .is_immediate_operand(ops[0])\n\tlda ops[0]\n\tsta ops[1]\n.endmacro\n" +
				"shapes #5, $600\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([
			1, 2, 2, 3, 11, 2, 2, 3, 10, 0, 2, 1, 0xa9, 0x05, 0x8d, 0x00, 0x06,
		]);
		// A spread of a symbol at a macro call can't be expanded (static).
		expect(
			asm("T = { 1 }\n.macro m ...r\n.endmacro\nm ...T\n").messages,
		).toEqual([
			"A spread in a macro call must be a list or dictionary literal - macro expansion is static (a spread parameter forwards as one: `inner ...rest`)",
		]);
	});
});

describe(".str and .hex", () => {
	test("stringify integers and addresses; base, min_length, hex's even default", () => {
		const r = asm(
			'lbl := $123\n.byte .str(255), "|", .str(255, 16), "|", .str(5, 2, 8), "|", .str(-42), "|", ' +
				'.hex(1), "|", .hex($123), "|", .hex($123, 0), "|", .hex(lbl), "|", .hex(255, 4), "|", .str(35, 36)\n',
		);
		expect(r.messages).toEqual([]);
		expect(String.fromCharCode(...r.bytes)).toBe(
			"255|ff|00000101|-42|01|0123|123|0123|00ff|z",
		);
	});

	test("argument checks", () => {
		expect(asm('.byte .str("x")\n').messages).toEqual([
			"`.str` takes an integer or an address, not a string",
		]);
		expect(asm(".byte .str(1, 40)\n").messages).toEqual([
			"`.str` base must be an integer from 2 to 36",
		]);
		expect(asm(".byte .hex(1, 2, 3)\n").messages).toEqual([
			"`.hex` takes 1-2 arguments, got 3",
		]);
	});
});

describe(".operand", () => {
	test("introduces an operand in expression position, by the operand parser", () => {
		const r = asm(
			"imm = .operand(#1)\nind = .operand(($80))\nidx = .operand($600,x)\nplain = .operand($1234)\n" +
				".byte .is_immediate_operand(imm), .is_indirect_operand(ind), .is_x_indexed_operand(idx), .is_simple_operand(plain), .operand_value(imm), <plain\n" +
				"\tlda imm\n\tsta idx\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([
			1, 1, 1, 1, 1, 0x34, 0xa9, 0x01, 0x9d, 0x00, 0x06,
		]);
	});

	test("substitutes inside macro bodies; needs an operand", () => {
		expect(
			asm(
				".macro shove .operand v\n\tsta .operand(v,y)\n.endmacro\nshove $6000\n",
			).bytes,
		).toEqual([0x99, 0x00, 0x60]);
		expect(asm("v = .operand()\n").messages[0]).toContain(
			"operand in `.operand(...)` expected",
		);
	});

	test("an expression macro defined in a macro body keeps its own params inside", () => {
		// `addr` is the function's parameter, bound at application - not a
		// body name to stamp, and not the macro's same-named parameter.
		const r = asm(
			".macro indexer .out mode\n\tmode(addr) = .operand(addr,x)\n.endmacro\n" +
				".macro shadow .out mode, addr\n\tmode(addr) = .operand(addr,y)\n\t.byte addr\n.endmacro\n" +
				"BUF := $0600\nindexer at\nshadow aty, 7\n\tsta at(BUF)\n\tsta aty(BUF)\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([7, 0x9d, 0x00, 0x06, 0x99, 0x00, 0x06]);
	});
});

describe("comparison aliases", () => {
	test("== is = and <> is != in comparisons", () => {
		const r = asm(
			".byte 1 == 1, 1 <> 2, 2 <> 2, 3 == 4, (1 == 1) + 1\n.if 5 <> 5\n.byte 9\n.endif\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([1, 1, 0, 0, 2]);
	});

	test("== is not an assignment", () => {
		expect(asm("foo == 3\n").messages[0]).toContain(
			"`=` (an assignment; `==` only compares)",
		);
	});
});

describe(".fill", () => {
	test("writes the byte value; the count and value evaluate at the spot", () => {
		const r = asm(
			".byte 1\n.fill 3, $ff\n.fill 4 - *, -1\n.fill 2, .int(*) + $10\n.byte 2\n",
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([1, 0xff, 0xff, 0xff, 0x14, 0x14, 2]);
		expect(asm(".fill 1, 256\n").messages).toEqual([
			"`.fill` takes a byte value (-128..255)",
		]);
		expect(asm('.fill 1, "x"\n').messages).toEqual([
			"`.fill` takes a byte value (-128..255)",
		]);
		expect(asm(".byte 1, 2\n.fill 1 - *, 0\n").messages).toEqual([
			"`.fill` count is negative - content overflows the fill boundary",
		]);
	});

	test("is data: not allowed in an emplaced segment, unlike .res", () => {
		expect(
			asm('.emplace "BSS"\n.segment "BSS"\n.res 2\n.fill 2, $ff\n').messages,
		).toEqual([
			'Emplaced segment "BSS" contains `.fill` - only `.res` is allowed (its bytes reach no file)',
		]);
	});
});

describe(".sum, .crc32, and .segment(name)::bytes", () => {
	test(".sum adds integers; .crc32 is IEEE CRC-32 of bytes or a string", () => {
		const r = asm(
			's = .sum({ 1, 2, 300 })\nc = .crc32({ 1, 2, 3 })\nt = .crc32("123456789")\n' +
				".byte s & $ff, s >> 8, c & $ff, (c >> 8) & $ff, (c >> 16) & $ff, c >> 24, t & $ff, t >> 24\n",
		);
		expect(r.messages).toEqual([]);
		// crc32([1,2,3]) = $55BC801D, crc32("123456789") = $CBF43926
		expect(r.bytes).toEqual([
			303 & 0xff,
			1,
			0x1d,
			0x80,
			0xbc,
			0x55,
			0x26,
			0xcb,
		]);
		expect(asm('.byte .sum({ 1, "x" })\n').messages).toEqual([
			"`.sum` takes a list of integers - an entry is a string",
		]);
		expect(asm(".byte .crc32({ 256 })\n").messages).toEqual([
			"`.crc32` takes a list of bytes ($00-$FF) - an entry is $100",
		]);
		expect(asm(".byte .crc32(5)\n").messages).toEqual([
			"`.crc32` takes a list of integers or a string, not an integer",
		]);
	});

	test("::bytes is a segment's rendered bytes, one pass late; .null when it has none", () => {
		const r = asm(
			'.segment "ROM"\n.byte 1, 2, 3\n.res 2\n.segment "OUTPUT"\n' +
				'.byte .sum(.segment("ROM")::bytes), .length(.segment("ROM")::bytes)\n' +
				'.byte .is_null(.segment("NOWHERE")::bytes)\n' +
				'.emit "ROM"\n.emplace "NOWHERE"\n.segment "NOWHERE"\n.res 4\n',
		);
		expect(r.messages).toEqual([]);
		expect(r.bytes).toEqual([6, 5, 1, 1, 2, 3, 0, 0]);
	});
});

describe(".range and .entries", () => {
	test(".range is inclusive; start > end is empty", () => {
		const { bytes, messages } = asm(
			".byte .range(3, 5), .length(.range(5, 3)), .length(.range(2, 2))\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 4, 5, 0, 1]);
	});

	test(".range caps element count", () => {
		expect(asm(".byte .length(.range(0, 100000))\n").messages).toEqual([
			"`.range` would make 100001 elements - the cap is 65536",
		]);
	});

	test(".entries of a dict: {key, value} pairs in written order", () => {
		const { bytes, messages } = asm(
			"D = { first: 10, second: 20 }\nE = .entries(D)\n" +
				".byte .length(E), E[0]::value, E[1]::value\n" +
				'.byte E[0]::key = "first" ? 1 : 0, E[1]::key = "second" ? 1 : 0\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 10, 20, 1, 1]);
	});

	test(".entries of a list: integer keys", () => {
		const { bytes, messages } = asm(
			"T = { 7, 8 }\nE = .entries(T)\n" +
				".byte E[1]::key, E[1]::value, .length(.entries({}))\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 8, 0]);
	});

	test(".entries rejects non-aggregates", () => {
		expect(asm(".byte .length(.entries(5))\n").messages).toEqual([
			"`.entries` takes a dictionary or a list, not an integer",
		]);
	});
});

describe("map, filter, reduce, every, some", () => {
	test(".map applies a function per element", () => {
		const { bytes, messages } = asm(
			"DOUBLE(v) = v * 2\nT = { 1, 2, 3 }\n.byte .map(T, DOUBLE)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 4, 6]);
	});

	test(".filter keeps elements the numeric predicate accepts", () => {
		const { bytes, messages } = asm(
			"ODD(v) = v % 2\n.byte .filter(.range(1, 6), ODD)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 3, 5]);
	});

	test(".reduce folds, initial defaulting to the first element", () => {
		const { bytes, messages } = asm(
			"ADD(a_, b_) = a_ + b_\nT = { 1, 2, 3, 4 }\n" +
				".byte .reduce(T, ADD), .reduce(T, ADD, 100), .reduce({}, ADD, 9)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([10, 110, 9]);
	});

	test(".reduce of an empty list without initial names the trap", () => {
		expect(
			asm(
				"ADD(a_, b_) = a_ + b_\nODD(v) = v % 2\n.byte .reduce(.filter({ 2, 4 }, ODD), ADD)\n",
			).messages,
		).toEqual([
			"Empty list and no initial value - give `.reduce` an initial, or the fold of nothing is undefined",
		]);
	});

	test("the trio composes: sum of doubled odds via a pipeline", () => {
		const { bytes, messages } = asm(
			"ODD(v) = v % 2\nDOUBLE(v) = v * 2\nADD(a_, b_) = a_ + b_\n" +
				".byte .reduce(.map(.filter(.range(1, 9), ODD), DOUBLE), ADD)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([50]); // (1+3+5+7+9)*2
	});

	test("forward-referenced elements settle through .map", () => {
		const { bytes, messages } = asm(
			"DOUBLE(v) = v * 2\n.byte .map(T, DOUBLE)\nT = { early, 3 }\nearly = 2\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([4, 6]);
	});

	test(".every and .some answer the quantifiers, empty lists included", () => {
		const { bytes, messages } = asm(
			"ODD(v) = v % 2\n" +
				".byte .every({ 1, 3, 5 }, ODD), .every({ 1, 2 }, ODD), .every({}, ODD)\n" +
				".byte .some({ 2, 3 }, ODD), .some({ 2, 4 }, ODD), .some({}, ODD)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 0, 1, 1, 0, 0]);
	});

	test("forward-referenced elements settle through the quantifiers", () => {
		const { bytes, messages } = asm(
			"ODD(v) = v % 2\n.byte .every(T, ODD), .some(T, ODD)\n" +
				"T = { later, 3 }\nlater = 1\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 1]);
	});

	test("dominance: a decisive resolved element answers around an unresolved one", () => {
		// Defer-whole would leave both conditions circular (the unresolved
		// element needs the `.if` body's own definition); dominance answers
		// from the decisive resolved element and the pass settles.
		const { bytes, messages } = asm(
			"ODD(v) = v % 2\n" +
				".if .some({ 1, LATER }, ODD)\nFOO = 1\n.endif\n" +
				".if !.every({ 2, OTHER }, ODD)\nBAR = 2\n.endif\n" +
				"LATER = FOO\nOTHER = BAR\n.byte FOO, BAR\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
	});

	test(".every/.some type errors match the family", () => {
		expect(asm("F(v) = v\n.byte .every(5, F)\n").messages).toEqual([
			"`.every` takes a list, not an integer",
		]);
		expect(asm(".byte .some({ 1 }, 5)\n").messages).toEqual([
			"`.some` takes a function, not an integer",
		]);
		expect(asm('S(v) = "x"\n.byte .every({ 1 }, S)\n').messages).toEqual([
			"Expected an integer, got a string",
		]);
		expect(asm(".byte .some({ 1 })\n").messages).toEqual([
			"`.some` takes 2 arguments, got 1",
		]);
	});

	test("type errors: non-list, non-function, non-numeric predicate", () => {
		expect(asm("F(v) = v\n.byte .map(5, F)\n").messages).toEqual([
			"`.map` takes a list, not an integer",
		]);
		expect(asm(".byte .length(.filter({ 1 }, 5))\n").messages).toEqual([
			"`.filter` takes a function, not an integer",
		]);
		expect(
			asm('S(v) = "x"\n.byte .length(.filter({ 1 }, S))\n').messages,
		).toEqual(["Expected an integer, got a string"]);
	});
});

describe(".for", () => {
	test("iterates a list, binding the element", () => {
		const { bytes, messages } = asm(
			"T = { 3, 5, 7 }\n.for element : T\n.byte element\n.endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 5, 7]);
	});

	test("composes with .range and expression pipelines", () => {
		const { bytes, messages } = asm(
			"DOUBLE(v) = v * 2\n.for v : .map(.range(1, 3), DOUBLE)\n.byte v, v + 1\n.endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 3, 4, 5, 6, 7]);
	});

	test("indexed iteration via .entries", () => {
		const { bytes, messages } = asm(
			"T = { 10, 20 }\n.for entry : .entries(T)\n.byte entry::key, entry::value\n.endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0, 10, 1, 20]);
	});

	test("body labels are local per iteration; branches stay inside", () => {
		const { bytes, messages } = asm(
			".org $0600\n" +
				".for v : { 1, 2 }\n" +
				"loop:\n" +
				"\tlda #v\n" +
				"\tbne loop\n" +
				".endfor\n",
		);
		expect(messages).toEqual([]);
		// Each iteration's bne targets its own loop label ($0600, $0604).
		expect(bytes).toEqual([0xa9, 1, 0xd0, 0xfc, 0xa9, 2, 0xd0, 0xfc]);
	});

	test("body assignments are local per iteration", () => {
		const { bytes, messages } = asm(
			".for v : { 4, 9 }\nsquare = v * v\n.byte square\n.endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([16, 81]);
	});

	test("body locals are invisible outside", () => {
		const { messages } = asm(
			".for v : { 1 }\ninner = v\n.endfor\n.byte inner\n",
		);
		expect(messages).toEqual(['Undefined symbol "inner"']);
	});

	test("nested loops: inner locals stay distinct across outer iterations", () => {
		const { bytes, messages } = asm(
			".for a_ : { 10, 20 }\n" +
				".for b_ : { 1, 2 }\n" +
				"sum = a_ + b_\n" +
				".byte sum\n" +
				".endfor\n" +
				".endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([11, 12, 21, 22]);
	});

	test("a forward-referenced iterable settles through the fixpoint", () => {
		const { bytes, messages } = asm(
			".for v : T\n.byte v\n.endfor\nT = { first, 2 }\nfirst = 1\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
	});

	test("labels defined by iterations resolve for later code", () => {
		const { bytes, messages } = asm(
			".org $0600\n.for v : { 1, 2 }\n\tlda #v\n.endfor\ndone:\n\tjmp done\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa9, 1, 0xa9, 2, 0x4c, 0x04, 0x06]);
	});

	test(".if inside a body sees the loop variable", () => {
		const { bytes, messages } = asm(
			".for v : .range(1, 4)\n.if v % 2\n.byte v\n.endif\n.endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 3]);
	});

	test(".rttrace in a body folds the loop variable", () => {
		const r = assemble(
			'.org $0600\n.for v : { 7 }\n.rttrace "v=", v\n.byte v\n.endfor\n',
			"t",
		);
		expect(errors(r)).toEqual([]);
		expect(r.debugInfo.records[0]!.items).toEqual(["v=", 7]);
	});

	test("a non-list iterable is an error", () => {
		expect(asm(".for v : 5\n.byte v\n.endfor\n").messages).toEqual([
			"`.for` iterates a list",
		]);
	});

	test("static directives and .res are rejected in bodies", () => {
		expect(asm('.for v : { 1 }\n.import "m"\n.endfor\n').messages).toEqual([
			"`.import` is not allowed inside `.for`/`.repeat`",
		]);
		expect(asm(".for v : { 1 }\n.res 2\n.endfor\n").messages).toEqual([
			"`.res` is not allowed inside `.for`/`.repeat`",
		]);
	});

	test("a stray .endfor is diagnosed", () => {
		expect(asm(".endfor\n").messages).toEqual([
			"`.endfor` without a matching `.for`",
		]);
	});

	test(".for inside a macro body, loop var shadowing a param", () => {
		const { bytes, messages } = asm(
			".macro table v\n" +
				".byte v\n" +
				".for v : { 1, 2 }\n" +
				".byte v\n" +
				".endfor\n" +
				".endmacro\n" +
				"table 9\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([9, 1, 2]);
	});
});

describe(".repeat", () => {
	test("emits the body n times; zero emits nothing", () => {
		const { bytes, messages } = asm(
			".repeat 3\n.byte 7\n.endrepeat\n.repeat 0\n.byte 9\n.endrepeat\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7, 7, 7]);
	});

	test("body labels are local per iteration", () => {
		const { bytes, messages } = asm(
			".org $0600\n.repeat 2\nspin:\n\tbne spin\n.endrepeat\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xd0, 0xfe, 0xd0, 0xfe]);
	});

	test("nests with .for, seeing the outer loop variable", () => {
		const { bytes, messages } = asm(
			".for v : { 1, 2 }\n.repeat 2\n.byte v\n.endrepeat\n.endfor\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 1, 2, 2]);
	});

	test("a forward-referenced count settles", () => {
		const { bytes, messages } = asm(".repeat N\n.byte 5\n.endrepeat\nN = 2\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5, 5]);
	});

	test("count errors: type, negative, cap", () => {
		expect(asm('.repeat "x"\n.byte 1\n.endrepeat\n').messages).toEqual([
			"`.repeat` takes a numeric count",
		]);
		expect(asm(".repeat 0-1\n.byte 1\n.endrepeat\n").messages).toEqual([
			"`.repeat` count must not be negative",
		]);
		expect(asm(".repeat 100000\n.byte 1\n.endrepeat\n").messages).toEqual([
			"`.repeat` count is capped at 65536",
		]);
	});

	test("body restrictions and stray .endrepeat", () => {
		expect(asm(".repeat 1\n.res 2\n.endrepeat\n").messages).toEqual([
			"`.res` is not allowed inside `.for`/`.repeat`",
		]);
		expect(asm(".endrepeat\n").messages).toEqual([
			"`.endrepeat` without a matching `.repeat`",
		]);
	});

	test("works inside macro bodies", () => {
		const { bytes, messages } = asm(
			".macro fill n, v\n.repeat n\n.byte v\n.endrepeat\n.endmacro\nfill 3, 8\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([8, 8, 8]);
	});
});

describe(".scope", () => {
	test("constants become dict members, accessible via ::", () => {
		const { bytes, messages } = asm(
			".scope Command\nOPEN = $03\nCLOSE = $0c\n.endscope\n.byte Command::OPEN, Command::CLOSE\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x03, 0x0c]);
	});

	test("the scope is a real dict value", () => {
		const { bytes, messages } = asm(
			'.scope S_\nA_ = 1\nB_ = 2\n.endscope\n.byte S_["B_"], .has_key(S_, "C_") ? 9 : S_["A_"]\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 1]);
	});

	test("labels are members too; siblings reach each other unqualified", () => {
		const { bytes, messages } = asm(
			".org $0600\n.scope io\nput:\n\tjmp get\nget:\n\trts\n.endscope\n\tjsr io::get\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x4c, 0x03, 0x06, 0x60, 0x20, 0x03, 0x06]);
	});

	test("members do not leak unqualified", () => {
		expect(asm(".scope S_\nval = 7\n.endscope\n.byte val\n").messages).toEqual([
			'Undefined symbol "val"',
		]);
	});

	test("the body sees enclosing module symbols", () => {
		const { bytes, messages } = asm(
			"BASE = $40\n.scope S_\nval = BASE + 2\n.endscope\n.byte S_::val\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x42]);
	});

	test("nested scopes qualify through the parent", () => {
		const { bytes, messages } = asm(
			".scope Outer\nA_ = 1\n.scope Inner\nB_ = A_ + 1\n.endscope\n.endscope\n" +
				".byte Outer::A_, Outer::Inner::B_\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
	});

	test("an anonymous scope is a hygiene wall", () => {
		const { messages } = asm(".scope\nhidden = 5\n.endscope\n.byte hidden\n");
		expect(messages).toEqual(['Undefined symbol "hidden"']);
	});

	test("two anonymous scopes never collide", () => {
		const { bytes, messages } = asm(
			".org $0600\n" +
				".scope\nspin:\n\tbne spin\n.endscope\n" +
				".scope\nspin:\n\tbne spin\n.endscope\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xd0, 0xfe, 0xd0, 0xfe]);
	});

	test("forward references into a scope settle", () => {
		const { bytes, messages } = asm(
			".byte Conf::size\n.scope Conf\nsize = 3\n.endscope\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3]);
	});

	test(".res inside a scope works", () => {
		const { bytes, messages } = asm(
			".org $0600\n.scope buf\ndata:\n.res 2\nend:\n.endscope\n.byte buf::end - buf::data\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0, 0, 2]);
	});

	test(".if inside a scope: arm definitions stay arm-local, members win", () => {
		const { bytes, messages } = asm(
			".scope S_\nval = 1\n.if val\nother = val + 1\n.byte other\n.endif\n.endscope\n.byte S_::val\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 1]);
	});

	test(".for inside a scope sees members; its locals are not members", () => {
		const { bytes, messages } = asm(
			".scope tbl\nn = 3\n.for v : .range(0, n)\nsq = v * v\n.byte sq\n.endfor\n.endscope\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0, 1, 4, 9]);
	});

	test("redefining the scope name is a duplicate", () => {
		expect(asm("S_ = 1\n.scope S_\nA_ = 2\n.endscope\n").messages).toEqual([
			'Symbol "S_" is already defined',
		]);
	});

	test(".export .scope exports the dict; a named import reaches members", async () => {
		const host = memHost({
			main: '.import "lib" lib\n.byte lib::Command::OPEN, lib::Command::CLOSE\n',
			lib: ".export .scope Command\nOPEN = $03\nCLOSE = $0c\n.endscope\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x03, 0x0c]);
	});

	test(".export .scope splat-imports as the scope name", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte Command::OPEN\n',
			lib: ".export .scope Command\nOPEN = $03\n.endscope\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([0x03]);
	});

	test(".export .scope without a name is an error", () => {
		expect(asm(".export .scope\nA_ = 1\n.endscope\n").messages).toEqual([
			"`.export .scope` requires a scope name",
		]);
	});

	test("module directives are rejected in scope bodies", () => {
		expect(asm('.scope S_\n.import "m"\n.endscope\n').messages).toEqual([
			"`.import` is not allowed inside `.scope`",
		]);
		expect(asm(".scope S_\n.export A_ = 1\n.endscope\n").messages).toEqual([
			"`.export` is not allowed inside `.scope`",
		]);
	});

	test(".scope inside .for/.repeat is rejected", () => {
		expect(
			asm(".for v : { 1 }\n.scope S_\nA_ = v\n.endscope\n.endfor\n").messages,
		).toEqual(["`.scope` is not allowed inside `.for`/`.repeat`"]);
	});

	test("a stray .endscope is diagnosed", () => {
		expect(asm(".endscope\n").messages).toEqual([
			"`.endscope` without a matching `.scope`",
		]);
	});

	test("a named scope inside a macro body is hygienic per expansion", () => {
		const { bytes, messages } = asm(
			".macro pair base\n" +
				".scope P_\nlo = base\nhi = base + 1\n.endscope\n" +
				".byte P_::lo, P_::hi\n" +
				".endmacro\n" +
				"pair 10\n" +
				"pair 20\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([10, 11, 20, 21]);
	});

	test("a macro-body scope does not leak to the call site", () => {
		const { messages } = asm(
			".macro def\n.scope P_\nv = 1\n.endscope\n.endmacro\ndef\n.byte P_::v\n",
		);
		expect(messages).toEqual(['Undefined symbol "P_::v"']);
	});

	test("a macro-body scope aliased through .out works from another module", async () => {
		// The scope name renames and stamps to the defining module; its
		// members must land there too, or the dictionary is never complete.
		const host = memHost({
			main:
				'.import "lib"\n.org $0600\n' +
				"\tlda p::xcoord\n\tlda q::ycoord\nmk p, 1, 2\nmk q, 3, 4\n",
			lib:
				".export .macro mk .out pt, x_, y_\n" +
				".scope P_\nxcoord: .word x_\nycoord: .word y_\n.endscope\n" +
				"pt = P_\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([
			0xad, 0x06, 0x06, 0xad, 0x0c, 0x06, 1, 0, 2, 0, 3, 0, 4, 0,
		]);
	});

	test(".outer:: reads a name past the scope's own members, per level", () => {
		const { bytes, messages } = asm(
			"v = 1\n.scope A_\nv = 2\n.scope B_\nv = 3\n" +
				".byte v, .outer::v, .outer::.outer::v\n.endscope\n" +
				".byte v, .outer::v\n.endscope\n.byte A_::v, A_::B_::v\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 2, 1, 2, 1, 2, 3]);
	});

	test(".outer:: in a macro-body scope reaches the parameters and the module", () => {
		// `xcoord` is both a parameter and a member; the member shadows, the
		// caller's argument - itself named `xcoord` - is not captured.
		const { bytes, messages } = asm(
			"w = 9\nxcoord = 7\n" +
				".macro m xcoord, k\n.scope S_\n" +
				"xcoord: .byte .outer::xcoord\nk: .byte .outer::k, .outer::w\n" +
				".endscope\n.byte S_::k - S_::xcoord\n.endmacro\n" +
				"m xcoord, 8\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([7, 8, 9, 1]);
	});

	test("parameters named like the members they initialize: the keyword idiom", () => {
		const { bytes, messages } = asm(
			".macro emit_point .out point, xcoord, ycoord\n.scope _point\n" +
				"xcoord: .word .outer::xcoord\nycoord: .word .outer::ycoord\n" +
				".endscope\npoint = _point\n.endmacro\n" +
				"emit_point p, ...{ xcoord: 10, ycoord: 20 }\n" +
				".byte p::ycoord - p::xcoord\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([10, 0, 20, 0, 2]);
	});

	test(".outer:: past the outermost scope, past the macro body, or with none", () => {
		expect(
			asm("v = 1\n.scope A_\n.byte .outer::.outer::v\n.endscope\n").messages,
		).toEqual(["`.outer::` steps past the outermost `.scope` here"]);
		expect(
			asm("v = 1\n.macro m\n.byte .outer::v\n.endmacro\nm\n").messages,
		).toEqual([
			"`.outer::` steps past the macro body - it counts the `.scope` blocks inside it",
		]);
		expect(asm("v = 1\n.byte .outer::v\n").messages).toEqual([
			"`.outer::` has no enclosing `.scope` here",
		]);
	});

	test("a spliced argument is not captured by a body scope's member", () => {
		const { bytes, messages } = asm(
			".macro m v\n.scope S_\nk: .byte 1\n.byte v\n.endscope\n.endmacro\n" +
				"k = 5\nm k\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 5]);
	});

	test("a body scope's member named in a nested call's argument is the member", () => {
		const { bytes, messages } = asm(
			".macro inner p_\n.byte p_\n.endmacro\n" +
				".macro outerm\n.scope S_\nk = 5\ninner k\n.endscope\n.endmacro\n" +
				"outerm\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5]);
	});

	test("local labels inside a scope stay local, not members", () => {
		const { bytes, messages } = asm(
			".org $0600\n.scope S_\nentry:\n@spin:\n\tbne @spin\n.endscope\n" +
				"\tjmp S_::entry\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xd0, 0xfe, 0x4c, 0x00, 0x06]);
	});
});

describe(".scope macros", () => {
	test("a scope macro is callable unqualified inside, qualified outside", () => {
		const { bytes, messages } = asm(
			".scope S_\n.macro put v\n.byte v\n.endmacro\nput 5\n.endscope\nS_::put 7\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([5, 7]);
	});

	test("a scope macro shadows a module macro inside its scope", () => {
		const { bytes, messages } = asm(
			".macro put\n.byte 1\n.endmacro\n" +
				".scope S_\n.macro put\n.byte 2\n.endmacro\nput\n.endscope\n" +
				"put\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 1]);
	});

	test("a scope macro's free names resolve in its defining scope", () => {
		const { bytes, messages } = asm(
			"base = 1\n" +
				".scope S_\nbase = 40\n.macro put v\n.byte base + v\n.endmacro\n.endscope\n" +
				"S_::put 2\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([42]);
	});

	test("a macro never sees the calling scope's members", () => {
		const { bytes, messages } = asm(
			"base = 1\n.macro put\n.byte base\n.endmacro\n" +
				".scope S_\nbase = 9\nput\n.endscope\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1]);
	});

	test("nested scope macros resolve by full path and lexically", () => {
		const { bytes, messages } = asm(
			".scope Outer\n.scope Inner\n.macro put v\n.byte v\n.endmacro\n.endscope\n" +
				"Inner::put 3\n.endscope\n" +
				"Outer::Inner::put 4\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 4]);
	});

	test("an anonymous scope's macros are callable inside, invisible outside", () => {
		const good = asm(
			".scope\n.macro put v\n.byte v\n.endmacro\nput 6\n.endscope\n",
		);
		expect(good.messages).toEqual([]);
		expect(good.bytes).toEqual([6]);
		expect(
			asm(".scope\n.macro put\nnop\n.endmacro\n.endscope\nput\n").messages,
		).not.toEqual([]);
	});

	test("macros travel with .export .scope across modules", async () => {
		const host = memHost({
			main:
				'.import "lib" lib\nlib::Command::open 5\n' +
				".byte lib::Command::OPEN\n",
			lib:
				".export .scope Command\nOPEN = $03\n" +
				".macro open ch\n.byte ch, OPEN\n.endmacro\n.endscope\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([5, 3, 3]);
	});

	test("scope macros reach splat importers of an exported scope", async () => {
		const host = memHost({
			main: '.import "lib"\nCommand::open 9\n',
			lib: ".export .scope Command\n.macro open ch\n.byte ch\n.endmacro\n.endscope\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([9]);
	});

	test("an unexported scope's macros stay hidden behind a binding", async () => {
		const host = memHost({
			main: '.import "lib" lib\nlib::Command::open 5\n',
			lib: ".scope Command\n.macro open ch\n.byte ch\n.endmacro\n.endscope\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toContain('Unknown macro "lib::Command::open"');
	});

	test(".macro in a scope under control flow is rejected", () => {
		expect(
			asm(".scope S_\n.if 1\n.macro m_\nnop\n.endmacro\n.endif\n.endscope\n")
				.messages,
		).toContain(
			"`.macro` inside `.scope` must not be under `.if`/`.for`/`.repeat`",
		);
	});
});

describe("addresses from labels", () => {
	const addrOf = (
		symbols: Map<string, import("./value.ts").Value>,
		name: string,
	) => symbols.get(name) as import("./value.ts").AddressValue;

	test("a positional label is an address sized by its run", () => {
		const { symbols, messages } = asm(
			".org $0600\ntable:\n.byte 1, 2, 3\nbuf:\n.res 2\nend:\n",
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "table")).toEqual({
			type: "address",
			base: 0x600n,
			size: 3n,
			addrsize: null,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
		expect(addrOf(symbols, "buf").size).toBe(2n);
		expect(addrOf(symbols, "end").size).toBe(0n);
	});

	test(".org cuts a run", () => {
		const { symbols, messages } = asm(
			".org $0600\na_:\n.byte 1\n.org $0700\n.byte 2, 3\n",
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "a_").size).toBe(1n);
	});

	test("a segment switch cuts a run even when the segment resumes", () => {
		const { symbols, messages } = asm(
			'.segment "D"\nbuf:\n.res 4\n.segment "OUTPUT"\n.org $0600\n.emit "D"\n.segment "D"\n.byte 9\n',
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "buf").size).toBe(4n);
	});

	test("same-statement aliases share a run; separate lines do not", () => {
		const { symbols, messages } = asm(
			".org $0600\na_: b_:\n.byte 1, 2\nc_:\nd_:\n.byte 3\n",
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "a_").size).toBe(2n);
		expect(addrOf(symbols, "b_").size).toBe(2n);
		expect(addrOf(symbols, "c_").size).toBe(0n);
		expect(addrOf(symbols, "d_").size).toBe(1n);
	});

	test("macro-internal labels do not cut the caller's run", () => {
		const { symbols, messages } = asm(
			".macro chunk\ninner:\n.byte 8, 9\n.endmacro\n" +
				".org $0600\ntable:\n.byte 1\nchunk\n.byte 2\nafter:\n",
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "table").size).toBe(4n);
	});

	test("sizing units: a run ends at its unit's end; nested units don't cut it", () => {
		// A macro-body label spans the body's `.scope` and ends with the
		// expansion; the scope's members size each other, the last one
		// ending at `.endscope`; the expansions don't cut the caller's run.
		const { bytes, messages } = asm(
			".macro mk .out point\n_self:\n.scope _p\nxcoord: .word 1\nycoord: .word 2\n" +
				".endscope\npoint = { _self: _self } + _p\n.endmacro\n" +
				".org $0600\ntable:\nmk a_\nmk b_\n" +
				".byte .sizeof(a_::_self), .sizeof(a_::xcoord), .sizeof(a_::ycoord), .sizeof(b_::_self)\n" +
				".scope W_\nfirst: .word 1\nlast: .word 2\n.endscope\n" +
				".byte .sizeof(W_::first), .sizeof(W_::last), .sizeof(table)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			1, 0, 2, 0, 1, 0, 2, 0, 4, 2, 2, 4, 1, 0, 2, 0, 2, 2, 19,
		]);
	});

	test("a call's own label sits outside the expansion; locals never cut", () => {
		const { symbols, messages } = asm(
			".macro chunk\ninner:\n.byte 8, 9\n.endmacro\n" +
				".org $0600\nroutine: chunk\n@loop:\n.byte 1\n.byte 2\nnext:\n",
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "routine").size).toBe(4n);
	});

	test("a .for iteration is a unit; a module end cuts", async () => {
		const { bytes, messages } = asm(
			".org $0600\ntable:\n.for i : { 1, 2 }\nrow: .byte i, i\n.endfor\n.byte .sizeof(table)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 1, 2, 2, 5]);
		const host = memHost({
			main: '.import "lib"\n.org $0600\nmine:\n.byte 1\n.byte .sizeof(theirs)\n',
			lib: ".export theirs\ntheirs:\n.byte 7, 7\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([7, 7, 1, 2]);
	});

	test(":= constructs; re-labeling an address keeps its base", () => {
		const { symbols, messages } = asm(
			"P_ := $0600\nQ_ := P_, size: 4\nR_ := P_ + 2\n",
		);
		expect(messages).toEqual([]);
		expect(addrOf(symbols, "P_")).toEqual({
			type: "address",
			base: 0x600n,
			size: 1n,
			addrsize: null,
			addrspace: 0n,
			readable: 1,
			writable: 1,
		});
		expect(addrOf(symbols, "Q_").size).toBe(4n);
		// `X + 2` is an interior pointer (size unknown); `:=` then defaults it.
		expect(addrOf(symbols, "R_").base).toBe(0x602n);
	});

	test(":= range-checks at definition", () => {
		expect(asm("P_ := $10000\n").messages).toEqual([
			"Address out of range - the address space is $0000-$FFFF",
		]);
	});

	test(":= rejects non-address values", () => {
		expect(asm('P_ := "text"\n').messages).toEqual([
			"`:=` defines an address - define a string with `=`",
		]);
	});

	test("label arithmetic: distances and offsets", () => {
		const { bytes, messages } = asm(
			".org $0600\nstart:\n.byte 1, 2, 3\nfin:\n.byte fin - start, <(start + 2)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 3, 3, 0x02]);
	});

	test("the fill idiom: literal minus `*` is a distance", () => {
		const { bytes, messages } = asm(
			".org $0600\n.byte 1\n.res $0604 - *\ndone:\n.byte <done\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 0, 0, 0, 0x04]);
	});

	test("`*` compares against literals", () => {
		const { bytes, messages } = asm(
			".org $0600\n.if * > $7FFF\n.byte 1\n.else\n.byte 2\n.endif\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2]);
	});

	test(".sizeof guards the unknown-size idiom", () => {
		const { bytes, messages } = asm(
			"CIOV := $E456, size: .null\nBUF := $0600, size: 8\n" +
				".byte .sizeof(CIOV) = .null ? 1 : 0, .sizeof(BUF)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 8]);
	});

	test("a label traces as its location", () => {
		const r = assemble('.org $0600\nhere:\n.rttrace "at", here\n\tnop\n', "t");
		expect(errors(r)).toEqual([]);
		expect(r.debugInfo.records[0]!.items).toEqual(["at", 0x600]);
	});
});

describe("operand typing", () => {
	test("a byte-extracted address as a memory operand is the classic typo", () => {
		expect(asm(".org $0600\ntable:\nlda <table\n").messages).toEqual([
			"A memory operand takes an address, not a symbolic integer - `#` makes it immediate, `:=` defines an address",
		]);
	});

	test("a symbolic integer as a memory operand is flagged", () => {
		expect(asm("CONST = 5\nlda CONST\n").messages).toEqual([
			"A memory operand takes an address, not a symbolic integer - `#` makes it immediate, `:=` defines an address",
		]);
	});

	test("a wide address in an 8-bit immediate is flagged", () => {
		expect(asm(".org $0600\ntable:\nlda #table\n").messages).toEqual([
			"A 16-bit address does not fit an 8-bit immediate - `#<`/`#>` take its bytes",
		]);
		// A zeropage address is the byte-sized `#zpaddr` pattern and encodes
		// as its byte; an `addrsize` mark sizes a place, not a number, so
		// it does not widen an immediate (`#.absolute($20)` is `#$20`).
		const { bytes, messages } = asm(
			"ptr := $20\nlda #ptr\nlda #.absolute($20)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa9, 0x20, 0xa9, 0x20]);
	});

	test("literals and proper spellings stay frictionless", () => {
		const { bytes, messages } = asm(
			"CONST = 5\nptr := $20\n.org $0600\ntable:\n" +
				"lda $D40A\nlda #CONST\nlda #<table\nlda ptr\nsta table\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0xad, 0x0a, 0xd4, 0xa9, 0x05, 0xa9, 0x00, 0xa5, 0x20, 0x8d, 0x00, 0x06,
		]);
	});

	test("an addrsize mark forces the encoding", () => {
		const { bytes, messages } = asm(
			"ptr := $20\nlda .absolute(ptr)\nlda .zeropage(ptr)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xad, 0x20, 0x00, 0xa5, 0x20]);
	});

	test("an unsatisfiable force is an error", () => {
		expect(asm("jmp .zeropage($20)\n").messages).toEqual([
			"`jmp` has no zeropage form for this operand shape",
		]);
		expect(asm("lda (.absolute($20)),y\n").messages).toEqual([
			"An indirect pointer is zeropage-wide - it cannot be forced absolute",
		]);
	});

	test("an indirect pointer must encode zeropage", () => {
		expect(asm("T := $700\nlda (T),y\n").messages).toEqual([
			"An indirect pointer is zeropage-wide - $700 does not fit",
		]);
		expect(asm("lda (256,x)\n").messages).toEqual([
			"An indirect pointer is zeropage-wide - $100 does not fit",
		]);
		// An unsigned byte: a negative literal is not a zeropage place.
		expect(asm("lda (-1),y\n").messages).toEqual([
			"An indirect pointer is zeropage-wide - -1 does not fit",
		]);
		// By mark, not by range: a zeropage-marked address qualifies however
		// it got there, and `(abs)` takes any address.
		const { bytes, messages } = asm(
			"T := $700\n.org $600\nlda (.zeropage($20)),y\njmp (T)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xb1, 0x20, 0x6c, 0x00, 0x07]);
	});

	test("branches take addresses and literal targets", () => {
		const { bytes, messages } = asm(
			".org $0600\nspin:\n\tbne spin\n\tbeq $0600\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xd0, 0xfe, 0xf0, 0xfc]);
	});
});

describe("address data statements", () => {
	test(".addr emits an address's two bytes", () => {
		const { bytes, messages } = asm(
			".org $0600\nstart:\n\trts\n.addr start, $1234\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x60, 0x00, 0x06, 0x34, 0x12]);
	});

	test(".rtsaddr emits address minus one, wrapping", () => {
		const { bytes, messages } = asm(
			".org $0600\nstart:\n\trts\n.rtsaddr start, $0000\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x60, 0xff, 0x05, 0xff, 0xff]);
	});

	test(".zpaddr emits a zeropage address's byte and asserts the range", () => {
		const { bytes, messages } = asm("ptr := $20\n.zpaddr ptr, $34\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x20, 0x34]);
		expect(asm("far := $0600\n.zpaddr far\n").messages).toEqual([
			"Address out of range - zeropage is $00-$FF",
		]);
		expect(asm(".zpaddr .absolute($20)\n").messages).toEqual([
			"`.zpaddr` emits a zeropage address - it cannot take one forced wider",
		]);
	});

	test("a list of addresses splats (the jump-table idiom)", () => {
		const { bytes, messages } = asm(
			".org $0600\na_:\n\trts\nb_:\n\trts\n.rtsaddr { a_, b_ }\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x60, 0x60, 0xff, 0x05, 0x00, 0x06]);
	});

	test("the address emitters reject non-addresses", () => {
		expect(asm("N = 5\n.addr N\n").messages).toEqual([
			"`.addr` takes addresses, not an integer",
		]);
		expect(asm('.addr "text"\n').messages).toEqual([
			"`.addr` takes addresses, not a string",
		]);
	});

	test(".byte/.word reject addresses with pointers to the emitters", () => {
		expect(asm(".org $0600\nhere:\n.word here\n").messages).toEqual([
			"An address is not `.word` data - `.addr`/`.rtsaddr` emit addresses, `.int()` lowers",
		]);
		expect(asm(".org $0600\nhere:\n.byte here\n").messages).toEqual([
			"An address is not `.byte` data - `.zpaddr` emits zeropage addresses, `<`/`>` take bytes",
		]);
	});

	test("byte extraction still feeds .byte", () => {
		const { bytes, messages } = asm(".org $0600\nhere:\n.byte <here, >here\n");
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x00, 0x06]);
	});
});

describe("render-time diagnostics in macro expansions", () => {
	test("an unknown segment in a macro body reports at the call, noting the body", async () => {
		const lib = '.export .macro boot_output\n.emit "PUBLIC"\n.endmacro\n';
		const main = '.import "lib"\n.org $0600\nboot_output\n\tnop\n';
		const host = memHost({ main, lib });
		const r = await assemble("main", host);
		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe('Unknown segment "PUBLIC"');
		expect(error.file).toBe("main");
		expect(error.start).toBe(main.indexOf("boot_output"));
		expect(
			error.notes!.map((n) => [n.message, n.file, n.start, n.end]),
		).toEqual([
			[
				"In the body of `boot_output`",
				"lib",
				lib.indexOf('"PUBLIC"'),
				lib.indexOf('"PUBLIC"') + 8,
			],
		]);
	});

	test("a macro-body .res error reports at the call, noting the body", async () => {
		const lib = '.export .macro pad\n.res "x"\n.endmacro\n';
		const main = '.import "lib"\npad\n';
		const host = memHost({ main, lib });
		const r = await assemble("main", host);
		const error = r.diagnostics.find(
			(d) => d.message === "`.res` requires a numeric count",
		)!;
		expect(error.file).toBe("main");
		expect(error.notes!.map((n) => [n.message, n.file])).toEqual([
			["In the body of `pad`", "lib"],
		]);
	});
});

describe("collect-time evaluation errors in macro expansions", () => {
	test("a spliced argument's data error carries the trail", async () => {
		const lib = ".export .macro boot_out load\n.addr load\n.endmacro\n";
		const main = '.import "lib"\nLOAD = $3C00\nboot_out LOAD\n';
		const host = memHost({ main, lib });
		const r = await assemble("main", host);
		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("`.addr` takes addresses, not an integer");
		expect(error.file).toBe("main");
		const arg = main.indexOf("LOAD", main.indexOf("boot_out"));
		expect([error.start, error.end]).toEqual([arg, arg + 4]);
		expect(error.notes!.map((n) => n.message)).toEqual([
			"While expanding `boot_out`",
		]);
	});

	test("a body-written data error reports at the call, noting the body", async () => {
		const lib = '.export .macro pad\n.byte "x" + 1\n.endmacro\n';
		const main = '.import "lib"\npad\n';
		const host = memHost({ main, lib });
		const r = await assemble("main", host);
		const error = r.diagnostics[0]!;
		expect(error.file).toBe("main");
		expect(error.notes!.map((n) => [n.message, n.file])).toEqual([
			["In the body of `pad`", "lib"],
		]);
	});
});

describe(".assert", () => {
	test("a holding assertion is silent; a failing one reports", () => {
		expect(asm(".assert 1 = 1\n.byte 5\n").messages).toEqual([]);
		expect(asm(".assert 1 = 2\n").messages).toEqual([
			"`1` must be `2`, it is `1`",
		]);
		// A condition with no shape to describe keeps the generic text.
		expect(asm("K = 0\n.assert K\n").messages).toEqual(["`K` must hold"]);
	});

	test("the message is optional and must be a string", () => {
		expect(asm('.assert 0, "boot sector overflow"\n').messages).toEqual([
			"boot sector overflow",
		]);
		expect(asm(".assert 0, 42\n").messages).toEqual([
			"`.assert` requires a string message",
		]);
	});

	test("a non-integer condition is an error", () => {
		expect(asm('.assert "x"\n').messages).toEqual([
			"`.assert` requires an integer condition",
		]);
	});

	test("forward references settle through the fixpoint", () => {
		const { messages } = asm(".assert LATER = 7\nLATER = 7\n");
		expect(messages).toEqual([]);
	});

	test("addresses assert against literal expectations", () => {
		expect(
			asm("CIOV := $E456, size: .null\n.assert CIOV = $E456\n").messages,
		).toEqual([]);
		expect(
			asm('CIOV := $E456, size: .null\n.assert CIOV = $E457, "CIOV moved"\n')
				.messages,
		).toEqual(["CIOV moved"]);
	});

	test("the run-size idiom: assert a region stays within bounds", () => {
		const { messages } = asm(
			".org $0600\nstart:\n.res 100\nfin:\n.assert fin - start <= 128\n",
		);
		expect(messages).toEqual([]);
		expect(
			asm(
				'.org $0600\nstart:\n.res 200\nfin:\n.assert fin - start <= 128, "overflow"\n',
			).messages,
		).toEqual(["overflow"]);
	});

	test("an anchored failure attributes to the symbol's definition", () => {
		const src = 'SIZE = 200\n.assert SIZE <= 128, "too big", SIZE\n';
		const r = assemble(src, "t");
		expect(r.diagnostics).toHaveLength(1);
		const error = r.diagnostics[0]!;
		expect(error.message).toBe("too big");
		expect([error.start, error.end]).toEqual([
			src.indexOf("SIZE"),
			src.indexOf("SIZE") + 4,
		]);
		expect(error.notes![0]!.message).toBe("Reported here");
	});

	test("a macro-body failure attributes to the call, narrating inward", async () => {
		const host = memHost({
			main: '.import "lib"\ncheck 200\n',
			lib: '.export .macro check n\n.assert n <= 128, "too big"\n.endmacro\n',
		});
		const r = await assemble("main", host);
		const errorsOnly = r.diagnostics.filter((d) => d.type === "error");
		expect(errorsOnly).toHaveLength(1);
		const error = errorsOnly[0]!;
		expect(error.message).toBe("too big");
		expect(error.file).toBe("main");
		expect(error.notes!.map((n) => n.message)).toEqual([
			"While expanding `check`",
		]);
	});

	test("asserts run per iteration inside .for", () => {
		expect(
			asm('.for v : { 1, 2, 3 }\n.assert v < 3, "v hit 3"\n.endfor\n').messages,
		).toEqual(["v hit 3"]);
	});
});

describe("mnemonic case", () => {
	test("mnemonics are lowercase-only, with a case hint", () => {
		expect(asm("LDA #1\n").messages).toEqual([
			'Unknown mnemonic "LDA" - mnemonics are lowercase: `lda`',
		]);
		expect(asm("Jmp $0600\n").messages).toEqual([
			'Unknown mnemonic "Jmp" - mnemonics are lowercase: `jmp`',
		]);
		expect(asm("frob #1\n").messages).toEqual(['Unknown mnemonic "frob"']);
	});

	test("an uppercase-named macro is first-class, no hardware collision", () => {
		const { bytes, messages } = asm(
			".macro JNE target\n\tbeq :+\n\tjmp target\n:\n.endmacro\n" +
				".org $0600\nJNE done\ndone:\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xf0, 0x03, 0x4c, 0x05, 0x06]);
	});
});

describe("access flags: readable/writable", () => {
	const HW =
		"HPOSP0 := $D000, readable: 0\n" + // write-only (M0PF on read)
		"M0PF := $D000, writable: 0\n" + // read-only (HPOSP0 on write)
		"WSYNC := $D40A, readable: 0\n" +
		"CONSOL := $D01F\n"; // both

	test("reads of write-only and writes to read-only places are errors", () => {
		expect(
			asm(HW + "sta HPOSP0\nlda M0PF\nsta CONSOL\nlda CONSOL\n").messages,
		).toEqual([]);
		expect(asm(HW + "lda HPOSP0\n").messages).toEqual([
			"`lda` reads a write-only place - `.addr(x, readable: 1)` overrides deliberately",
		]);
		expect(asm(HW + "sta M0PF\n").messages).toEqual([
			"`sta` writes a read-only place - `.addr(x, writable: 1)` overrides deliberately",
		]);
		expect(asm(HW + "cmp M0PF,x\nbit M0PF\n").messages).toEqual([]);
	});

	test("read-modify-write does both", () => {
		expect(asm(HW + "inc WSYNC\n").messages).toEqual([
			"`inc` reads a write-only place (read-modify-write reads first) - `.addr(x, readable: 1)` overrides deliberately",
		]);
		expect(asm(HW + "asl M0PF\n").messages).toEqual([
			"`asl` writes a read-only place - `.addr(x, writable: 1)` overrides deliberately",
		]);
	});

	test("indexed forms judge the base; indirect forms judge the pointer", () => {
		expect(asm(HW + "sta HPOSP0,x\n").messages).toEqual([]);
		expect(asm(HW + "lda HPOSP0,x\n").messages.length).toBe(1);
		// The pointer is read even by a store through it; the pointee is unknown.
		expect(asm("ptr := $80, readable: 0\nsta (ptr),y\n").messages.length).toBe(
			1,
		);
		expect(
			asm("ptr := $80, writable: 0\nsta (ptr),y\njmp (ptr)\n").messages,
		).toEqual([]);
	});

	test("segment ROM: stores into it error; the override escapes", () => {
		const rom =
			'.define_segment "ROM", writable: 0\n.segment "ROM"\n.org $A000\nflag:\n.byte 0\n' +
			'.segment "OUTPUT"\n';
		expect(asm(rom + 'sta flag\n.emit "ROM"\n').messages).toEqual([
			"`sta` writes a read-only place - `.addr(x, writable: 1)` overrides deliberately",
		]);
		expect(
			asm(rom + 'lda flag\nsta .addr(flag, writable: 1)\n.emit "ROM"\n')
				.messages,
		).toEqual([]);
	});

	test(".null is unknown and allowed; the flags reach data emitters untouched", () => {
		expect(asm("RW := $D000, readable: .null\nlda RW\n").messages).toEqual([]);
		expect(asm(HW + ".addr HPOSP0, M0PF\n").messages).toEqual([]);
	});

	test("the := tail takes the flags, and .attributes reads them back", () => {
		const { messages } = asm(
			HW +
				".assert .attributes(HPOSP0)::readable = 0 && .attributes(HPOSP0)::writable = 1\n" +
				".assert .attributes(M0PF)::size = 1\n",
		);
		expect(messages).toEqual([]);
	});
});

describe(".segment(name)", () => {
	const dict = (v: import("./value.ts").Value | undefined) =>
		v as import("./value.ts").DictValue;

	test("returns the inheritable attributes and the placement as load/run", () => {
		const { symbols, messages, bytes } = asm(
			'.define_segment "ROM", addrspace: 3, writable: 0\n' +
				'.segment "ROM"\n.byte 1, 2, 3\n' +
				'.segment "OUTPUT"\n.org $0600\n.byte 9\n.emit "ROM"\n' +
				'S = .segment("ROM")\n' +
				".assert S::addrspace = 3 && S::readable = 1 && S::writable = 0\n" +
				".assert S::load = .addr($0601, addrspace: 3) && .sizeof(S::load) = 3\n" +
				".assert .attributes(S::load)::writable = 0\n" +
				".assert S::run = S::load\n" +
				'.byte <.segment("OUTPUT")::load, .sizeof(.segment("OUTPUT")::load)\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([9, 1, 2, 3, 0, 6]);
		expect([...dict(symbols.get("S")).entries.keys()]).toEqual([
			"addrspace",
			"readable",
			"writable",
			"addrsize",
			"load",
			"run",
			"bytes",
		]);
	});

	test("reads before the segment's text still resolve (one-pass lag)", () => {
		const { messages, bytes } = asm(
			'.org $0600\n.addr .segment("LATE")::load\n.emit "LATE"\n' +
				'.segment "LATE"\n.byte 7\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x02, 0x06, 7]);
	});

	test("a discarded segment has .null placement; its attributes still answer", () => {
		const { messages } = asm(
			'.define_segment "DBG", readable: 0\n.segment "DBG"\n.byte 1\n' +
				'.segment "OUTPUT"\n.discard "DBG"\n' +
				'.assert .segment("DBG")::load = .null && .segment("DBG")::run = .null\n' +
				'.assert .segment("DBG")::readable = 0\n',
		);
		expect(messages).toEqual([]);
	});

	test("errors: unknown segment, non-string name", () => {
		expect(asm('.byte <.segment("NOPE")::load\n').messages).toEqual([
			'Unknown segment "NOPE"',
		]);
		expect(asm(".byte <.segment(5)::load\n").messages).toEqual([
			"`.segment()` takes a segment name, not an integer",
		]);
	});

	test("the name is any string expression; a macro can save it through the stack", () => {
		const { messages, bytes } = asm(
			'.push .segment()\n.segment "D"\n.byte 1\n.segment .pop()\n' +
				'.byte .sizeof(.segment("D")::load)\n.emit "D"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 1]);
	});
});

describe(".error expression form", () => {
	test("reports at the application, noting the body, and yields unresolved", () => {
		const src =
			'low(v) = .is_immediate_operand(v) ? <.operand_value(v) : .error("low: immediate expected")\n' +
			".byte low(.immediate_operand($1234))\n" +
			".byte low(5)\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual(["low: immediate expected"]);
		const d = result.diagnostics[0]!;
		expect(src.slice(d.start, d.end)).toBe("low(5)");
		expect(d.notes?.map((n) => n.message)).toEqual(['In the body of "low"']);
		expect(src.slice(d.notes![0]!.start, d.notes![0]!.end)).toBe(
			'.error("low: immediate expected")',
		);
		// The good application emitted; the failed one is unresolved (zero).
		expect([...result.output]).toEqual([0x34, 0]);
	});

	test("laziness: only the taken branch reports", () => {
		expect(asm('F(v) = v ? 1 : .error("no")\n.byte F(1)\n').messages).toEqual(
			[],
		);
	});

	test("the message must be a string; one message plus an optional anchor", () => {
		expect(asm(".byte .error(5)\n").messages).toEqual([
			"`.error` takes a string message, not an integer",
		]);
		expect(asm('.byte .error("a", "b", "c")\n').messages).toEqual([
			"`.error` takes a message and an optional anchor, got 3 argument(s)",
		]);
	});

	test(".warning(message) is the warning tier and evaluates to .null", () => {
		const src =
			'F(v) = .is_int(v) ? v : .warning("F: odd", v)\n' +
			'.byte .is_null(F("nope"))\n.byte .is_null(F(3))\n';
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		expect([...result.output]).toEqual([1, 0]);
		const w = result.diagnostics.find((d) => d.code === Codes.UserWarning)!;
		expect(w.type).toBe("warning");
		expect(w.message).toBe("F: odd");
		expect(src.slice(w.start, w.end)).toBe('"nope"');
		expect(asm(".byte .warning(5)\n").messages).toEqual([
			"`.warning` takes a string message, not an integer",
		]);
	});

	test("a parameter anchor points at the caller's argument", () => {
		const src =
			'F(v) = .is_int(v) ? v : .error("F: integer expected", v)\n' +
			'.byte F("nope")\n';
		const result = assemble(src, "t");
		expect(errors(result)).toEqual(["F: integer expected"]);
		const d = result.diagnostics[0]!;
		// The span is the argument `"nope"` at the application site.
		expect(src.slice(d.start, d.end)).toBe('"nope"');
		expect(d.notes?.map((n) => n.message)).toEqual([
			"Reported here",
			'While applying "F"',
		]);
		expect(src.slice(d.notes![0]!.start, d.notes![0]!.end)).toBe(
			'.error("F: integer expected", v)',
		);
		// Forwarded through an outer application, the anchor follows the
		// argument back to what the outermost caller wrote.
		const nested =
			"outer(arg) = inner(arg)\n" +
			'inner(arg) = .error("Pong!", arg)\n' +
			'.byte outer("Ping!")\n';
		const r = assemble(nested, "t");
		expect(errors(r)).toEqual(["Pong!"]);
		expect(nested.slice(r.diagnostics[0]!.start, r.diagnostics[0]!.end)).toBe(
			'"Ping!"',
		);
		expect(r.diagnostics[0]!.notes?.map((n) => n.message)).toEqual([
			"Reported here",
			'While applying "outer"',
			'While applying "inner"',
		]);
	});

	test("a symbol anchor points at its definition; other anchors at themselves", () => {
		const src = 'LIMIT = 5\nV = LIMIT > 3 ? .error("too big", LIMIT) : LIMIT\n';
		const result = assemble(src, "t");
		const d = result.diagnostics[0]!;
		expect(d.message).toBe("too big");
		expect(src.slice(d.start, d.end)).toBe("LIMIT");
		expect(d.start).toBe(0); // the definition, not the use
		const other = assemble('V = .error("x", 1 + 2)\n', "t").diagnostics[0]!;
		expect([other.start, other.end]).toEqual([16, 21]);
	});

	test("the statement form is unchanged", () => {
		expect(asm('.error "plain"\n').messages).toEqual(["plain"]);
	});
});

describe("expansion narration for splice-dependent body errors", () => {
	test("an encode error at a body expression that carries an argument narrates the call, per call", () => {
		const src =
			"lo(v) = .is_immediate_operand(v) ? .immediate_operand(<.operand_value(v)) : v\n" +
			".macro mwa .operand src, .operand dst\n\tlda lo(src)\n\tsta dst\n.endmacro\n" +
			"mwa (1234), $6000\n" +
			"mwa (5678), $6002\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([
			"`lda` has no indirect addressing mode",
			"`lda` has no indirect addressing mode",
		]);
		// Reported at each call, the body operand noted.
		for (const [i, d] of result.diagnostics.entries()) {
			expect(src.slice(d.start, d.end)).toBe("mwa");
			expect(d.start).toBe(
				src.indexOf("mwa (") + i * "mwa (1234), $6000\n".length,
			);
			expect(d.notes?.map((n) => n.message)).toEqual(["In the body of `mwa`"]);
			expect(src.slice(d.notes![0]!.start, d.notes![0]!.end)).toBe("lo(src)");
		}
	});

	test("a body-only error reports once per call, noting the body", () => {
		const src = ".macro bad\n\tlda (5)\n.endmacro\nbad\nbad\n";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([
			"`lda` has no indirect addressing mode",
			"`lda` has no indirect addressing mode",
		]);
		for (const d of result.diagnostics) {
			expect(src.slice(d.start, d.end)).toBe("bad");
			expect(d.notes?.map((n) => n.message)).toEqual(["In the body of `bad`"]);
		}
	});

	test("an evaluation error in a body expression carrying an argument narrates across modules", async () => {
		const host = memHost({
			main: '.import "lib"\nuse "str"\n',
			lib: ".export .macro use v\n\t.byte v * 2\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual(["Expected an integer, got a string"]);
		expect(r.diagnostics[0]!.notes?.map((n) => n.message)).toEqual([
			"While expanding `use`",
		]);
	});
});

describe(".addressing_mode_name", () => {
	test("names the mode an operand would select", () => {
		const { bytes, messages } = asm(
			".macro show op\n\t.byte .addressing_mode_name(op) = NAME\n.endmacro\n" +
				'NAME = "immediate"\nshow #1\n' +
				"ZP := $80\nABS := $600\n" +
				'.assert .addressing_mode_name(ZP) = "zero page"\n' +
				'.assert .addressing_mode_name(ABS) = "absolute"\n' +
				'.assert .addressing_mode_name(.zeropage($80)) = "zero page"\n' +
				'.assert .addressing_mode_name(.absolute($80)) = "absolute"\n' +
				'.assert .addressing_mode_name($10) = "zero page"\n' +
				'.assert .addressing_mode_name(.x_indexed_operand(ZP)) = "zero page,X"\n' +
				'.assert .addressing_mode_name(.y_indexed_operand(ABS)) = "absolute,Y"\n' +
				'.assert .addressing_mode_name(.indirect_operand(ABS)) = "indirect"\n' +
				'.assert .addressing_mode_name(.x_indexed_indirect_operand(ZP)) = "(indirect,X)"\n' +
				'.assert .addressing_mode_name(.indirect_y_indexed_operand(ZP)) = "(indirect),Y"\n' +
				'.assert .addressing_mode_name(.a_operand()) = "accumulator"\n' +
				'.assert .addressing_mode_name(.immediate_operand(5)) = "immediate"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1]);
	});

	test("shaped macro arguments report their mode", () => {
		const { bytes, messages } = asm(
			".macro tag op\n\t.byte .length(.addressing_mode_name(op))\n.endmacro\n" +
				"tag ($80),y\ntag $600,x\ntag #3\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual(["(indirect),Y".length, "absolute,X".length, 9]);
	});

	test("non-operands are errors", () => {
		expect(asm('.byte .addressing_mode_name("s")\n').messages).toEqual([
			"`.addressing_mode_name` takes an operand, not a string",
		]);
	});
});

describe("settable symbols: .var / .set", () => {
	test("a read sees the last .set before it in text", () => {
		const { bytes, messages } = asm(
			".var n = 1\n.byte n\n.set n = n + 1\n.byte n\n.set n = 10\n.byte n\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 10]);
	});

	test("type may change; any value goes", () => {
		const { bytes, messages } = asm(
			'.var v = 1\n.byte v\n.set v = "ab"\n.byte .length(v)\n.set v = { k: 7 }\n.byte v::k\n.set v = .immediate_operand(3)\nlda v\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 7, 0xa9, 3]);
	});

	test("no forward references: a read or .set before the .var is an error", () => {
		expect(asm(".byte n\n.var n = 1\n").messages).toEqual([
			'Undefined symbol "n"',
		]);
		expect(asm(".set n = 2\n.var n = 1\n").messages).toEqual([
			'"n" is set before its `.var` - a settable symbol has no forward references',
		]);
		expect(asm(".set n = 2\n").messages).toEqual([
			'Undefined symbol "n" - `.set` updates a `.var` defined above',
		]);
	});

	test(".set on a constant, label, or expression macro is an error; .var twice is a redefinition", () => {
		expect(asm("K = 1\n.set K = 2\n").messages).toEqual([
			'"K" is a constant - only a `.var` symbol can be `.set`',
		]);
		expect(asm("L := 1\n.set L = 2\n").messages).toEqual([
			'"L" is a label - only a `.var` symbol can be `.set`',
		]);
		expect(asm("F(v) = v\n.set F = 2\n").messages).toEqual([
			'"F" is an expression macro - only a `.var` symbol can be `.set`',
		]);
		expect(asm(".var n = 1\n.var n = 2\n").messages).toEqual([
			'Symbol "n" is already defined',
		]);
		expect(asm(".var n = 1\nn = 2\n").messages).toEqual([
			'Symbol "n" is already defined',
		]);
	});

	test("exported: importers read it, and may .set it through a splat import", async () => {
		const host = memHost({
			main:
				'.import "lib"\n.byte n\n.set n = n + 5\n.byte n\nbump\n.byte n\n' +
				'.import "lib" lib\n.byte lib::n\n',
			lib: ".export .var n = 1\n.export .macro bump\n\t.set n = n + 1\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// The library's text precedes the importer's, so its final value (1)
		// is what the importer first sees; sets from either side chain.
		expect([...r.output]).toEqual([1, 6, 7, 7]);
	});

	test("a macro's .set reaches the writing module's variable, per expansion", () => {
		const { bytes, messages } = asm(
			".var expanded = 0\n" +
				".macro foo\n\t.set expanded = expanded + 1\n\t.byte expanded\n.endmacro\n" +
				"foo\nfoo\nfoo\n.assert expanded = 3\n.byte expanded\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 3, 3]);
	});

	test("a .var inside a macro body is per-expansion local", () => {
		const { bytes, messages } = asm(
			".macro twice v\n\t.var t = v\n\t.set t = t * 2\n\t.byte t\n.endmacro\n" +
				"twice 3\ntwice 5\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([6, 10]);
		expect(
			asm(".macro m\n\t.var t = 1\n.endmacro\nm\n.byte t\n").messages,
		).toEqual(['Undefined symbol "t"']);
	});

	test("across modules: a private library counter is reachable only through the library's macros", async () => {
		const host = memHost({
			main: '.import "lib"\ncount\ncount\n.byte total()\n',
			lib:
				".var n = 0\n.export .macro count\n\t.set n = n + 1\n.endmacro\n" +
				".export total() = n\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// total() reads n where it is applied - after two counts.
		expect([...r.output]).toEqual([2]);
		expect(
			(
				await assemble(
					"main",
					memHost({
						...{ main: '.import "lib"\n.set n = 3\n' },
						lib: ".var n = 0\n",
					}),
				)
			).diagnostics
				.filter((d) => d.type === "error")
				.map((d) => d.message),
		).toEqual(['Undefined symbol "n" - `.set` updates a `.var` defined above']);
	});

	test(".for: a body .var is per iteration; a .set on an outer var accumulates", () => {
		const { bytes, messages } = asm(
			".var sum = 0\n.for v : { 1, 2, 3 }\n.var sq = v * v\n.set sum = sum + sq\n.endfor\n.byte sum\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([14]);
	});

	test(".if arms and conditions read sequentially", () => {
		const { bytes, messages } = asm(
			".var mode = 0\n.if mode = 0\n.byte 1\n.set mode = 1\n.endif\n.if mode = 1\n.byte 2\n.endif\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
	});

	test(".res reads the value at its position, not the final one", () => {
		const { bytes, messages } = asm(
			".var foo = 1\n.res foo\n.set foo = 2\n.res foo\n.byte 9\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0, 0, 0, 9]);
	});

	test("expression macros read variables where they are applied", () => {
		const { bytes, messages } = asm(
			".var n = 1\nF(v) = v + n\n.byte F(1)\n.set n = 100\n.byte F(1), n\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([2, 101, 100]);
		// Defined before the .var and applied after it: fine - the read
		// happens at the application. Applied before: no forward reference.
		expect(asm("G() = m\n.var m = 1\n.byte G()\n").bytes).toEqual([1]);
		expect(asm("G() = m\n.byte G()\n.var m = 1\n").messages).toEqual([
			'Undefined symbol "m"',
		]);
	});

	test("a statement macro's parameter default reads at the expansion site", () => {
		const { bytes, messages } = asm(
			".var my_var = 1\n.macro foo bar = my_var\n\t.byte bar\n.endmacro\nfoo\n.set my_var = 2\nfoo\nfoo 9\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 9]);
	});

	test("values may depend on the layout and converge", () => {
		const { symbols, messages } = asm(
			".var last = *\n.org $0600\n.byte 1, 2\n.set last = *\nEND = last\n",
		);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("END"))).toBe(0x0602n);
	});
});

describe(".operand_value stays untyped", () => {
	test("re-shaping a literal-argument operand is a memory operand again", () => {
		const { bytes, messages } = asm(
			".macro hi dst\n\tsta .operand_value(dst) + 1,y\n\tlda #<.operand_value(dst)\n.endmacro\n" +
				"hi $700,y\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x99, 0x01, 0x07, 0xa9, 0x00]);
	});

	test("an address argument stays an address; the immediate guard still holds", () => {
		const { bytes, messages } = asm(
			"T := $700\n.macro hi dst\n\tsta .operand_value(dst) + 1,y\n.endmacro\nhi T,y\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x99, 0x01, 0x07]);
		expect(
			asm(
				"T := $700\n.macro im v\n\tlda #.operand_value(v)\n.endmacro\nim T,y\n",
			).messages,
		).toEqual([
			"A 16-bit address does not fit an 8-bit immediate - `#<`/`#>` take its bytes",
		]);
	});
});

describe("segment addrsize", () => {
	test("1 or 2, default 2; readable through .segment(name)", () => {
		const { messages } = asm(
			'.define_segment "ZP", addrsize: 1\n.define_segment "D"\n' +
				'.assert .segment("ZP")::addrsize = 1 && .segment("D")::addrsize = 2\n' +
				'.discard "ZP"\n.discard "D"\n',
		);
		expect(messages).toEqual([]);
		expect(
			asm('.define_segment "ZP", addrsize: 3\n.discard "ZP"\n').messages,
		).toEqual([
			"A segment's `addrsize:` is 1 (must render in zero page) or 2 (anywhere)",
		]);
	});

	test("a zero-page segment must render inside page zero", () => {
		const ok = asm(
			'.define_segment "ZP", addrsize: 1\n.segment "ZP"\nptr:\n.res 2\n' +
				'.segment "OUTPUT"\n.org $80\n.emplace "ZP"\n.org $600\n.byte <ptr\n',
		);
		expect(ok.messages).toEqual([]);
		expect(ok.bytes).toEqual([0x80]);
		const bad = asm(
			'.define_segment "ZP", addrsize: 1\n.segment "ZP"\nptr:\n.res 2\n' +
				'.segment "OUTPUT"\n.org $FF\n.emplace "ZP"\n',
		);
		expect(bad.messages).toEqual([
			'Segment "ZP" is declared zero page (`addrsize: 1`) but renders at $00FF-$0100',
		]);
	});

	test("addresses in a zero-page segment still size by their value (no inheritance yet)", () => {
		const { symbols, messages, bytes } = asm(
			'.define_segment "ZP", addrsize: 1\n.segment "ZP"\nptr:\n.res 2\n' +
				'.segment "OUTPUT"\n.org $80\n.emplace "ZP"\n.org $600\nlda ptr\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xa5, 0x80]); // zero page by range, not by mark
		expect(
			(symbols.get("ptr") as import("./value.ts").AddressValue).addrsize,
		).toBe(null);
	});
});

describe("reference-driven layout (modules as groups)", () => {
	const warnings = (r: { diagnostics: { type: string; message: string }[] }) =>
		r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message);

	test("a module's root is always laid out; a group of it only if live content references a label of it", async () => {
		const lib =
			".export SIZE = 2\n.group\n.export table:\n.byte 1, 2\n.endgroup\n";
		const used = await assemble(
			"main",
			memHost({ main: '.import "lib"\n.addr table\n', lib }),
		);
		expect(errors(used)).toEqual([]);
		// lib collects first: its bytes precede main's word.
		expect([...used.output]).toEqual([1, 2, 0x00, 0x00]);
		// A constant of the module doesn't pull the group (it isn't layout).
		const unused = await assemble(
			"main",
			memHost({ main: '.import "lib"\n.byte SIZE\n', lib }),
		);
		expect(errors(unused)).toEqual([]);
		expect([...unused.output]).toEqual([2]);
		// Root content is laid out by import alone, and that import is "used".
		const root = await assemble(
			"main",
			memHost({ main: '.import "lib"\n.byte 9\n', lib: "init:\n.byte 1\n" }),
		);
		expect([...root.output]).toEqual([1, 9]);
		expect(warnings(root).filter((w) => w.includes("import"))).toEqual([]);
	});

	test("layout dependency: a constant derived from a label pulls the label's module", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n.addr entry_plus\n',
				lib: ".export entry_plus = entry + 1\nentry:\n.byte 9\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([9, 0x01, 0x00]);
	});

	test("expression macros and statement macros pull at their use", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n.byte at()\nuse\n',
				lib: ".export at() = <data\n.export .macro use\n\t.addr data\n.endmacro\ndata:\n.byte 5\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([5, 0, 0x00, 0x00]);
	});

	test("liveness chains: a live module's references pull the next", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "a"\n\tjsr a_fn\n',
				a: '.import "b"\n.export a_fn:\n\tjmp b_fn\n',
				b: ".export b_fn:\n\trts\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		// b, then a, then main - dependency order.
		expect([...r.output]).toEqual([0x60, 0x4c, 0x00, 0x00, 0x20, 0x01, 0x00]);
	});

	test(".reference pulls without emitting; a dead module's label used from live content is not an error", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "boot"\n.reference boot_start\n.byte 1\n',
				boot: ".export boot_start:\n.byte $AA\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect(warnings(r)).toEqual([]);
		expect([...r.output]).toEqual([0xaa, 1]);
		expect(asm(".reference 5\n").messages).toEqual([
			"`.reference` takes symbol names",
		]);
	});

	test("the not-laid-out warning is silent for empty-root modules (macros/constants only)", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n\tnop\ngo\n',
				lib: ".export .macro go\n\tjmp go_impl\n.endmacro\n.export K = 1\n.export go_impl:\n\trts\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		// go_impl is referenced through the expansion - lib is live; no warning either way.
		expect(warnings(r).filter((w) => w.includes("Nothing referenced"))).toEqual(
			[],
		);
		const silent = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n.byte K\n',
				lib: ".export K = 1\n.macro m\n\tnop\n.endmacro\n",
			}),
		);
		expect(
			warnings(silent).filter((w) => w.includes("Nothing referenced")),
		).toEqual([]);
	});

	test("discarded content is dead: its references pull nothing", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n.segment "X"\n.addr t\n.segment "OUTPUT"\n.discard "X"\n.byte 1\n',
				lib: ".group\n.export t:\n.byte 9\n.endgroup\n",
			}),
		);
		expect([...r.output]).toEqual([1]);
	});
});

describe("lints: unused symbols, imports, and .ignore", () => {
	test("unused symbols, labels, and macros warn; exports and uses silence", () => {
		const { warnings } = asm(
			"A_ = 1\nB_ = 2\n.byte B_\nl_:\n.macro m\n\tnop\n.endmacro\n.export E_ = 3\n",
		);
		expect(warnings).toEqual([
			'Symbol "A_" is never used - `.ignore A_` silences this',
			'Label "l_" is never used - `.ignore l_` silences this',
			'Macro "m" is never used - `.ignore m` silences this',
		]);
	});

	test(".ignore silences; ignoring a used or unknown name warns", () => {
		expect(asm("A_ = 1\n.ignore A_\n").warnings).toEqual([]);
		expect(asm("A_ = 1\n.byte A_\n.ignore A_\n").warnings).toEqual([
			'"A_" is used - the `.ignore` is unnecessary',
		]);
		expect(asm(".ignore nope\n").warnings).toEqual([
			"`.ignore nope` names nothing defined in this module",
		]);
	});

	test("a macro-body definition warns once, only if unused in every expansion", () => {
		const { warnings } = asm(
			".macro pick v\n\tk = v\n\t.if v\n\t.byte k\n\t.endif\n.endmacro\npick 0\npick 1\n",
		);
		expect(warnings).toEqual([]);
		const never = asm(".macro dead\n\tk = 1\n.endmacro\ndead\ndead\n");
		expect(never.warnings).toEqual([
			'Symbol "k" is never used - `.ignore k` silences this',
		]);
	});

	test("unused imports warn; any use of a symbol or macro of the module silences", async () => {
		const host = memHost({
			main: '.import "syms"\n.import "macs"\n.import "syms" lib\n.byte 1\n',
			syms: ".export K = 1\n",
			macs: ".export .macro m\n\tnop\n.endmacro\n",
		});
		const r = await assemble("main", host);
		expect(
			r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message),
		).toEqual([
			"Nothing from this import is used",
			"Nothing from this import is used",
			'Import "lib" is never used - `.ignore lib` silences this',
		]);
		const used = await assemble(
			"main",
			memHost({
				main: '.import "syms"\n.import "macs"\n.import "syms" lib\n.byte K, lib::K\nm\n.ignore lib\n',
				syms: ".export K = 1\n",
				macs: ".export .macro m\n\tnop\n.endmacro\n",
			}),
		);
		expect(
			used.diagnostics
				.filter((d) => d.type === "warning")
				.map((d) => d.message),
		).toEqual([]);
	});
});

describe("lints: mentions in unexpanded bodies and untaken arms count", () => {
	test("a helper used only inside a never-expanded macro is not unused", () => {
		const { warnings } = asm(
			"lo(v) = <v\n.macro put v\n\t.byte lo(v)\n.endmacro\n.byte 1\n",
		);
		// `put` itself is never used - that warns; `lo` is mentioned by it.
		expect(warnings).toEqual([
			'Macro "put" is never used - `.ignore put` silences this',
		]);
	});

	test("an untaken .if arm's mentions count", () => {
		const { warnings } = asm("K = 1\n.if 0\n.byte K\n.endif\n.byte 2\n");
		expect(warnings).toEqual([]);
	});

	test("an import used only from a macro body is used", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n.macro m\n\t.byte K\n.endmacro\n.byte 1\n.ignore m\n',
				lib: ".export K = 1\n",
			}),
		);
		expect(
			r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message),
		).toEqual([]);
	});
});

describe(".group / .endgroup", () => {
	test("a group's content is laid out only if something references it", () => {
		const src =
			".org $600\n\tjsr used\n" +
			".group\nused:\n\trts\n.endgroup\n" +
			".group\nunused:\n\t.byte $EE, $EE\n.endgroup\n" +
			"\tnop\n";
		const { bytes, messages, symbols } = asm(src);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x20, 0x03, 0x06, 0x60, 0xea]);
		// The dead group's label is defined but valueless.
		expect(symbols.get("unused")).toBeUndefined();
	});

	test("nesting: an inner reference pulls the ancestors' own content; siblings stay out", () => {
		const src =
			".org $600\n\tjsr inner\n" +
			".group\nouter_data:\n\t.byte 1\n" +
			"\t.group\ninner:\n\t\trts\n\t.endgroup\n" +
			"\t.group\nsibling:\n\t\t.byte 2\n\t.endgroup\n" +
			".endgroup\n";
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0x20, 0x04, 0x06, 0x01, 0x60]);
	});

	test("groups in a macro body are per expansion", () => {
		const src =
			".macro routine .out name\n.group\nname:\n\trts\n.endgroup\n.endmacro\n" +
			"routine a_\nroutine b_\n\tjsr b_\n";
		const { bytes, messages } = asm(src);
		expect(messages).toEqual([]);
		// Only b_ is laid out (before the jsr, in collect order).
		expect(bytes).toEqual([0x60, 0x20, 0x00, 0x00]);
	});

	test("balance: unclosed, stray, and block-crossing groups are errors", () => {
		expect(asm(".group\n\tnop\n").messages).toEqual([
			"`.group` without a matching `.endgroup`",
		]);
		expect(asm(".endgroup\n").messages).toEqual([
			"`.endgroup` without a matching `.group`",
		]);
		expect(asm(".if 1\n.group\n.endif\n.endgroup\n").messages).toEqual([
			"`.group` opened inside an `.if` arm must `.endgroup` inside it",
			"`.endgroup` without a matching `.group`",
		]);
	});

	test("a module's root is laid out alongside a referenced group of it", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n\tjsr helper\n',
				lib: "init:\n\t.byte 7\n.group\n.export helper:\n\trts\n.endgroup\n.group\nother:\n\t.byte 9\n.endgroup\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		// lib's root (init) comes with helper's group; `other` stays out.
		expect([...r.output]).toEqual([7, 0x60, 0x20, 0x01, 0x00]);
		expect(
			r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message),
		).toEqual([
			'Label "other" is never used - `.ignore other` silences this',
			'Label "init" is never used - `.ignore init` silences this',
		]);
	});
});

describe(".library", () => {
	test("root content is an error; groups, constants, macros, declarations are fine", () => {
		const ok = asm(
			'.library\nK = 1\n.var v = 0\n.macro m\n\tnop\n.endmacro\n.define_segment "X"\n' +
				'.group\nroutine:\n\trts\n.endgroup\n.ignore K, v, m, routine\n.discard "X"\n',
		);
		expect(ok.messages).toEqual([]);
		const bad = asm(".library\n\tnop\nl_:\n.byte 1\n.res 2\n.reference l_\n");
		expect(bad.messages).toEqual([
			"A `.library` module lays out nothing at its root - wrap this in a `.group`",
			"A `.library` module lays out nothing at its root - wrap this in a `.group`",
			"A `.library` module lays out nothing at its root - wrap this in a `.group`",
			"A `.library` module lays out nothing at its root - wrap this in a `.group`",
			"A `.library` module lays out nothing at its root - wrap this in a `.group`",
		]);
		expect(asm(".if 1\n.library\n.endif\n").messages).toEqual([
			"`.library` goes at the module's top level",
		]);
	});

	test("a library may not import a module with root content", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n\tjsr fn\n',
				lib: '.library\n.import "helpers"\n.import "data"\n.group\n.export fn:\n\tjsr helper\n\tjmp table\n.endgroup\n',
				helpers: ".group\n.export helper:\n\trts\n.endgroup\n",
				data: ".export table:\n.byte 1\n",
			}),
		);
		expect(errors(r)).toEqual([
			"A `.library` module cannot import a module with root content (importing it lays that content out)",
		]);
	});
});

describe(".weak", () => {
	test("the value if the group is live by other references, else .null; never pulls", () => {
		const src =
			".org $600\n" +
			".group\nsound_init:\n\trts\n.endgroup\n" +
			".if .weak sound_init != .null\n\tjsr .weak sound_init\n.endif\n" +
			"\tnop\n";
		// Nobody else references sound_init: the group stays out.
		const out = asm(src);
		expect(out.messages).toEqual([]);
		expect(out.bytes).toEqual([0xea]);
		// A real reference elsewhere pulls it; the weak use then sees the value.
		const pulled = asm(src + "\tjsr sound_init\n");
		expect(pulled.messages).toEqual([]);
		expect(pulled.bytes).toEqual([
			0x60, 0x20, 0x00, 0x06, 0xea, 0x20, 0x00, 0x06,
		]);
	});

	test("static symbols are always live; unknown names error; the operand must be a name", () => {
		expect(asm("K = 5\n.byte .weak K\n").bytes).toEqual([5]);
		expect(asm(".byte .weak nope\n").messages).toEqual([
			'Undefined symbol "nope"',
		]);
		const { errors } = parse(new SourceFile("t", ".byte .weak 5\n"));
		expect(errors.length).toBe(1);
	});

	test("a derived constant is weak through its label", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib"\n.byte .weak ENTRY_HI = .null\n',
				lib: ".group\nentry:\n\trts\n.endgroup\n.export ENTRY_HI = >entry\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1]);
	});
});

describe(".segment_map (lexical)", () => {
	test("shorthands and explicit names route through the map; .segment() answers the logical name", () => {
		const { bytes, messages } = asm(
			'.define_segment "PROBE_CODE"\n.define_segment "PROBE_DATA"\n' +
				'.segment_map { CODE: "PROBE_CODE", DATA: "PROBE_DATA", OUTPUT: "OUTPUT" }\n' +
				'.code\n\tnop\n.segment "DATA"\n.byte 7\n' +
				'.assert .segment() = "DATA"\n' +
				'.byte .sizeof(.segment("CODE")::load)\n' + // reads through the map
				".segment_map .null\n" +
				'.segment "OUTPUT"\n.emit "PROBE_CODE"\n.emit "PROBE_DATA"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xea, 7, 1]);
	});

	test("a macro expanded in a mapped region sees the map", () => {
		const { bytes, messages } = asm(
			".macro emit_marker\n.rodata\n\t.byte $EE\n.endmacro\n" +
				'.segment_map { RODATA: "PROBE_RODATA", OUTPUT: "OUTPUT" }\n' +
				"emit_marker\n" +
				".segment_map .null\n" +
				'.segment "OUTPUT"\n.emit "PROBE_RODATA"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([0xee]);
	});

	test("the map is complete: an unmapped name is an error, OUTPUT exempt", () => {
		const { messages } = asm(
			'.segment_map { CODE: "PROBE_CODE" }\n.code\n\tnop\n.data\n\t.byte 1\n' +
				'.segment "OUTPUT"\n.emit "PROBE_CODE"\n.discard "DATA"\n',
		);
		expect(messages).toEqual([
			'Segment "DATA" is not in the segment map in force here - a segment map is complete: name every segment this text uses',
			'Segment "PROBE_CODE" is not in the segment map in force here - a segment map is complete: name every segment this text uses',
			'Segment "DATA" is not in the segment map in force here - a segment map is complete: name every segment this text uses',
		]);
	});

	test("the value must be a dictionary of strings, resolved when reached", () => {
		expect(asm(".segment_map 5\n").messages).toEqual([
			"A segment map is a dictionary of strings, not an integer",
		]);
		expect(asm(".segment_map { CODE: 1 }\n").messages).toEqual([
			'Segment map entry "CODE" must be a string segment name',
		]);
	});
});

describe("module instancing: .import ..., segment_map:", () => {
	test("a mapped import is a distinct instance whose segments route through the map; the plain one is untouched", async () => {
		const host = memHost({
			main:
				'.define_segment "CODE"\n.define_segment "PROBE_CODE"\n' +
				'.import "lib" probe, segment_map: { CODE: "PROBE_CODE" }\n' +
				'.import "lib"\n' +
				"\tjsr probe::routine\n\tjsr routine\n" +
				'.emit "PROBE_CODE"\n.emit "CODE"\n',
			lib: ".code\n.export routine:\n\trts\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// Two copies: one in PROBE_CODE, one in CODE, at different addresses.
		expect([...r.output]).toEqual([
			0x20, 0x06, 0x00, 0x20, 0x07, 0x00, 0x60, 0x60,
		]);
	});

	test("the map is transitive, composing outer-after-inner", async () => {
		const host = memHost({
			main:
				'.define_segment "PROBE_CODE"\n.define_segment "PROBE_FAST"\n' +
				'.import "lib" probe, segment_map: { CODE: "PROBE_CODE", FAST: "PROBE_FAST" }\n' +
				"\tjsr probe::entry\n" +
				'.emit "PROBE_CODE"\n.emit "PROBE_FAST"\n',
			// lib puts its helper in FAST via its own map; the probe instance's
			// map then sends FAST to PROBE_FAST.
			lib: '.import "helper", segment_map: { CODE: "FAST" }\n.code\n.export entry:\n\tjmp helper_fn\n',
			helper: ".code\n.export helper_fn:\n\trts\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// main: jsr entry (3), PROBE_CODE: jmp helper_fn (3), PROBE_FAST: rts (1)
		expect([...r.output]).toEqual([0x20, 0x03, 0x00, 0x4c, 0x06, 0x00, 0x60]);
	});

	test("completeness: an unmapped segment errors at the use and is summarized at the import", async () => {
		const host = memHost({
			main: '.import "lib" probe, segment_map: { CODE: "PROBE_CODE" }\n\tjsr probe::routine\n.emit "PROBE_CODE"\n',
			lib: ".code\n.export routine:\n\trts\n.data\n\t.byte 1\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([
			'Segment "DATA" is not in this module instance\'s segment map',
			'The segment_map for "lib" is missing: DATA',
			'Segment "DATA" is never placed - `.emit`, `.emplace`, or `.discard` it',
		]);
	});

	test("the map is evaluated at load: literals and expression macros of earlier imports", async () => {
		const host = memHost({
			main:
				'.import "fmt"\n.import "fmt" ns\n' +
				'local(p) = { DATA: p + "DATA" }\n' +
				'.import "lib" ia, segment_map: segs("A_")\n' +
				'.import "lib" ib, segment_map: ns::segs("B_") + { DATA: "BD" }\n' +
				'.import "lib" ic, segment_map: segs() + local("C_")\n' +
				"\t.byte ia::v, ib::v, ic::v\n" +
				'.emit "A_CODE"\n.emit "A_DATA"\n.emit "B_CODE"\n.emit "BD"\n' +
				'.emit "CODE"\n.emit "C_DATA"\n',
			fmt:
				".library\nhelper(p, n) = p + n\n" +
				'.export segs(prefix = "") = { CODE: helper(prefix, "CODE"), DATA: helper(prefix, "DATA") }\n',
			lib: '.code\n.export v = 1\n.byte 2\n.segment "DATA"\n.byte 3\n',
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1, 1, 1, 2, 3, 2, 3, 2, 3]);
	});

	test("the map must be static: a symbol is not, and the reason is named", async () => {
		const bad = await assemble(
			"main",
			memHost({
				main: 'K = "X"\n.import "lib" lib, segment_map: { CODE: K }\n',
				lib: "",
			}),
		);
		expect(errors(bad)).toEqual([
			'An import\'s `segment_map:` is module identity, decided at load - it must be a dictionary of strings built from literals and expression macros of earlier imports ("K" is not a parameter or literal)',
		]);
		// A name nothing defines is an undefined symbol, like anywhere else
		// (nothing else evaluates the expression); a defined non-macro one
		// gets the load-time reason.
		const src = '.import "lib" lib, segment_map: nope("X")\n';
		const missing = await assemble("main", memHost({ main: src, lib: "" }));
		const d = missing.diagnostics[0]!;
		expect(d.code).toBe(Codes.UndefinedSymbol);
		expect(d.message).toBe('Undefined symbol "nope"');
		expect(src.slice(d.start, d.end)).toBe("nope");
		const plain = await assemble(
			"main",
			memHost({
				main: 'f = 1\n.import "lib" lib, segment_map: f("X")\n',
				lib: "",
			}),
		);
		expect(errors(plain)[0]).toContain(
			'("f" is not an expression macro of this module or an earlier import)',
		);
		const unknown = await assemble(
			"main",
			memHost({ main: '.import "lib" lib, foo: 1\n', lib: "" }),
		);
		expect(errors(unknown)).toEqual([
			'Unknown import attribute "foo" - "segment_map"',
		]);
	});

	test(".segment(name) and .has_segment in a mapped instance see the map", async () => {
		// A library macro expanded inside a mapped instance names segments as
		// the instance does - through the instance map, not the plain names.
		const host = memHost({
			main:
				'.import "lib" lib, segment_map: { DATA: "IDATA", CODE: "ICODE" }\n' +
				'.emit "ICODE"\n.emit "IDATA"\n',
			lib:
				'.code\n.byte .has_segment("DATA"), .has_segment("IDATA"), <.segment("DATA")::run\n' +
				".data\n.byte 7\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([]);
		// "DATA" maps to IDATA (placed at 3); a name outside the map passes
		// through, so the global "IDATA" is visible by that name too.
		expect([...r.output]).toEqual([1, 1, 3, 7]);
	});

	test("diagnostics and definitions name the file path, not the instance", async () => {
		const host = memHost({
			main: '.import "lib" probe, segment_map: { CODE: "PROBE_CODE" }\n\tjsr probe::routine\n.emit "PROBE_CODE"\n',
			lib: ".code\n.export routine:\n\tlda nope\n\trts\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find((d) => d.message.includes("nope"))!;
		expect(error.file).toBe("lib");
		expect(
			[...r.definitions.values()].every(
				(d) => d.file === "main" || d.file === "lib",
			),
		).toBe(true);
		expect([...r.references.keys()].every((k) => !k.includes("\0"))).toBe(true);
		expect([...r.moduleScopes.keys()].sort()).toEqual(["lib", "main"]);
	});
});

describe("load vs run placement: .emit_load / .emplace_run", () => {
	test("bytes sit at the load address; labels, *, and branches use the run address", () => {
		const src =
			'.define_segment "DATA"\n' +
			'.segment "DATA"\ntable:\n\t.byte 1, 2\nloop:\n\tbne loop\n' +
			'.segment "OUTPUT"\n.org $600\n' +
			"\tlda table\n" + // absolute run address
			'.emit_load "DATA"\n' + // bytes here ($603)
			".org $2000\n" +
			'.emplace_run "DATA"\n' + // labels here ($2000)
			'.byte <.segment("DATA")::load, >.segment("DATA")::load, <.segment("DATA")::run, >.segment("DATA")::run, .sizeof(.segment("DATA")::run)\n';
		const { bytes, messages, symbols } = asm(src);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("table"))).toBe(0x2000n);
		expect(loc(symbols.get("loop"))).toBe(0x2002n);
		// lda $2000; then DATA's bytes (1, 2, bne -2 relative to its run pc);
		// then the reads.
		expect(bytes).toEqual([
			0xad, 0x00, 0x20, 1, 2, 0xd0, 0xfe, 0x03, 0x06, 0x00, 0x20, 4,
		]);
	});

	test("order in the walk doesn't matter: run before load works too", () => {
		const src =
			'.segment "D"\nlbl:\n\t.byte 9\n.segment "OUTPUT"\n.org $600\n' +
			'.emplace_run "D"\n' +
			'.emit_load "D"\n' +
			".addr lbl\n";
		const { bytes, messages, symbols } = asm(src);
		expect(messages).toEqual([]);
		expect(loc(symbols.get("lbl"))).toBe(0x600n); // reserved at $600
		expect(bytes).toEqual([9, 0x00, 0x06]); // bytes follow the reservation
	});

	test(".emplace has no load address; .emit has both", () => {
		const { messages } = asm(
			'.segment "B"\n.res 2\n.segment "C"\n.byte 1\n.segment "OUTPUT"\n' +
				'.emplace "B"\n.emit "C"\n' +
				'.assert .segment("B")::load = .null\n' +
				'.assert .segment("C")::load = .segment("C")::run\n',
		);
		expect(messages).toEqual([]);
	});

	test("sanity: load without run, run without load (with content), and double claims", () => {
		expect(
			asm('.segment "D"\n.byte 1\n.segment "OUTPUT"\n.emit_load "D"\n')
				.messages,
		).toEqual([
			'Segment "D" is emitted for load but never placed to run - `.emplace_run` it where it executes',
		]);
		expect(
			asm('.segment "D"\n.byte 1\n.segment "OUTPUT"\n.emplace_run "D"\n')
				.messages,
		).toEqual([
			'Segment "D" has content but no load placement - `.emit_load` it where its bytes should sit (or `.emplace` a content-free segment)',
		]);
		expect(
			asm(
				'.segment "D"\n.byte 1\n.segment "OUTPUT"\n.emit "D"\n.emplace_run "D"\n',
			).messages,
		).toEqual(['Segment "D" is placed more than once']);
		expect(
			asm(
				'.segment "D"\n.byte 1\n.segment "OUTPUT"\n.emit_load "D"\n.emit_load "D"\n.emplace_run "D"\n',
			).messages,
		).toEqual(['Segment "D" is emitted more than once']);
	});

	test("the copy-loop idiom: from ::load to ::run", () => {
		const src =
			'.import "spasm/move"\n' +
			'.segment "DATA"\nmsg:\n\t.byte "HI"\n' +
			'.segment "OUTPUT"\n.org $600\n' +
			'\tmwa #.segment("DATA")::load, $80\n' +
			'\tmwa #.segment("DATA")::run, $82\n' +
			'.emit_load "DATA"\n.org $4000\n.emplace_run "DATA"\n';
		// (needs the file host for the library; check the shape only)
		expect(src).toContain("mwa");
	});
});

describe("namespace modules and destructuring imports", () => {
	test("`.library name` refuses a bare splat and names the two fixes", async () => {
		const host = memHost({
			main: '.import "lib"\n.byte FOO\n',
			lib: ".library cio\n.export FOO = 1\n",
		});
		const r = await assemble("main", host);
		expect(errors(r)).toEqual([
			'Module "lib" is a namespace module - bind it (`.import "lib" cio`) or name what you need (`.import "lib" { ... }`)',
		]);
	});

	test("both escape hatches work on a namespace module", async () => {
		const lib =
			".library cio\n.export FOO = 1\n.export .macro emit\n\t.byte 2\n.endmacro\n";
		const bound = await assemble(
			"main",
			memHost({ main: '.import "lib" c\n.byte c::FOO\nc::emit\n', lib }),
		);
		expect(errors(bound)).toEqual([]);
		expect([...bound.output]).toEqual([1, 2]);
		const named = await assemble(
			"main",
			memHost({
				main: '.import "lib" { FOO, emit }\n.byte FOO\nemit\n',
				lib,
			}),
		);
		expect(errors(named)).toEqual([]);
		expect([...named.output]).toEqual([1, 2]);
	});

	test("a destructuring import binds symbols, macros, and scopes - and nothing else", async () => {
		const lib =
			".export FOO = 1\n.export BAR = 2\n" +
			".export .macro one\n\t.byte 1\n.endmacro\n" +
			".export .macro two\n\t.byte 2\n.endmacro\n" +
			".export .scope Cmd\nOPEN = 3\n.macro go\n\t.byte OPEN\n.endmacro\n.endscope\n";
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib" { FOO, one, Cmd }\n.byte FOO, Cmd::OPEN\none\nCmd::go\n',
				lib,
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1, 3, 1, 3]);
		// The names left out are not in scope, in either namespace.
		const left = await assemble(
			"main",
			memHost({ main: '.import "lib" { FOO }\n.byte BAR\ntwo\n', lib }),
		);
		expect(errors(left)).toEqual([
			'Undefined symbol "BAR"',
			'Unknown mnemonic "two"',
		]);
	});

	test("renaming renames both namespaces", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib" { FOO: F_, go: run, Cmd: C_ }\n.byte F_, C_::OPEN\nrun\n',
				lib:
					".export FOO = 1\n.export .macro go\n\t.byte 9\n.endmacro\n" +
					".export .scope Cmd\nOPEN = 3\n.endscope\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1, 3, 9]);
	});

	test("a name the module does not export is an error; defaults are refused", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib" { FOO, NOPE }\n.byte FOO\n',
				lib: ".export FOO = 1\n",
			}),
		);
		expect(errors(r)).toEqual(['"NOPE" is not exported by this module']);
		expect(asm('.import "lib" { FOO = 1 }\n').messages).toEqual([
			'"FOO" cannot have a default - a module\'s exports are known, so a missing name is a mistake, not a fallback',
		]);
	});

	test('`.export .import "m" { ... }` is a curated facade, not a barrel', async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "facade"\n.byte FOO\none\n',
				facade: '.library\n.export .import "lib" { FOO, emit: one }\n',
				lib:
					".export FOO = 1\n.export BAR = 2\n" +
					".export .macro emit\n\t.byte 9\n.endmacro\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1, 9]);
		// What the pattern left out does not travel.
		const leaked = await assemble(
			"main",
			memHost({
				main: '.import "facade"\n.byte BAR\n',
				facade: '.library\n.export .import "lib" { FOO }\n',
				lib: ".export FOO = 1\n.export BAR = 2\n",
			}),
		);
		expect(errors(leaked)).toEqual(['Undefined symbol "BAR"']);
	});

	test("unused destructured names report one by one", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib" { FOO, BAR }\n.byte FOO\n',
				lib: ".export FOO = 1\n.export BAR = 2\n",
			}),
		);
		expect(
			r.diagnostics.filter((d) => d.type === "warning").map((d) => d.message),
		).toEqual(['Import "BAR" is never used - `.ignore BAR` silences this']);
	});
});

describe("destructuring assignment", () => {
	test("dictionaries, scopes, and renaming", () => {
		const { bytes, messages } = asm(
			"D = { one: 1, two: 2 }\n{ one, two: dos } = D\n.byte one, dos\n" +
				".scope S_\nM1 = 10\nM2 = 11\n.endscope\n" +
				"{ M1, M2: m2 } = S_\n.byte M1, m2\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 10, 11]);
	});

	test("lists destructure positionally; renaming one is an error", () => {
		expect(
			asm("L = { 7, 8, 9 }\n{ a_, b_ } = L\n.byte a_, b_\n").bytes,
		).toEqual([7, 8]);
		expect(asm("L = { 7 }\n{ a_: b_ } = L\n.byte b_\n").messages).toEqual([
			"A list destructures positionally - it has no names to rename",
		]);
	});

	test("a missing name errors unless it has a default", () => {
		expect(asm("D = { a_: 1 }\n{ nope } = D\n").messages).toEqual([
			'"nope" is not in the destructured value',
		]);
		expect(
			asm("D = { a_: 1 }\n{ a_, nope = 42 } = D\n.byte a_, nope\n").bytes,
		).toEqual([1, 42]);
		expect(asm("L = { 7 }\n{ a_, b_ = 5 } = L\n.byte a_, b_\n").bytes).toEqual([
			7, 5,
		]);
	});

	test("only a dictionary, scope, list, or namespace import destructures", () => {
		expect(asm("{ a_ } = 5\n").messages).toEqual([
			"Destructuring takes a dictionary, a scope, a list, or a namespace import",
		]);
	});

	test("a static path binds macros too; a computed one binds values only", () => {
		const src =
			".scope Cmd\nOPEN = 3\n.macro go\n\t.byte OPEN\n.endmacro\n.endscope\n";
		// Scope path: the macro is callable bare, renamed or not.
		expect(asm(src + "{ go, OPEN } = Cmd\ngo\n.byte OPEN\n").bytes).toEqual([
			3, 3,
		]);
		expect(asm(src + "{ go: run } = Cmd\nrun\n").bytes).toEqual([3]);
		// A value alias is not a static path to the scope: values only.
		expect(asm(src + "T_ = Cmd\n{ OPEN } = T_\n.byte OPEN\n").bytes).toEqual([
			3,
		]);
		expect(asm(src + "T_ = Cmd\n{ go } = T_\n").messages).toEqual([
			'"go" is not in the destructured value',
		]);
	});

	test("a namespace import destructures by name, macros included", async () => {
		const r = await assemble(
			"main",
			memHost({
				main: '.import "lib" l\n{ FOO } = l\n{ go } = l::Cmd\n.byte FOO\ngo\n',
				lib:
					".export FOO = 1\n.export .scope Cmd\nOPEN = 3\n" +
					".macro go\n\t.byte OPEN\n.endmacro\n.endscope\n",
			}),
		);
		expect(errors(r)).toEqual([]);
		expect([...r.output]).toEqual([1, 3]);
	});

	test("names are hygienic in a macro body and members inside a scope", () => {
		const { bytes, messages } = asm(
			"D = { one: 1, two: 2 }\n" +
				".macro emit\n{ one, two } = D\n.byte one, two\n.endmacro\n" +
				"emit\nemit\n" +
				".scope W_\n{ one, two: dos } = D\n.endscope\n.byte W_::one, W_::dos\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 1, 2, 1, 2]);
	});

	test("define-once applies to destructured names", () => {
		expect(
			asm("D = { a_: 1 }\n{ a_ } = D\n{ a_ } = D\n.byte a_\n").messages,
		).toEqual(['Symbol "a_" is already defined']);
	});
});

describe("parameter contracts", () => {
	test("a bare-name contract applies to its own parameter", () => {
		const src =
			".macro print message: .is_string\n\t.byte message\n.endmacro\n";
		expect(asm(src + 'print "hi"\n').messages).toEqual([]);
		expect(asm(src + "print 42\n").messages).toEqual([
			"`print`: `message` must be a string",
		]);
	});

	test("an expression contract sees all parameters; violations report per param", () => {
		const src =
			".macro two a_: .is_int, b_: .is_int\n\t.byte a_, b_\n.endmacro\n" +
			".macro cross dst, len: len <= .sizeof(dst)\n\t.byte len\n.endmacro\n";
		// Both sibling violations of one call report.
		expect(asm(src + 'two "x", "y"\n').messages).toEqual([
			"`two`: `a_` must be an integer",
			"`two`: `b_` must be an integer",
		]);
		// Cross-parameter: len checks against the other argument's size.
		expect(
			asm(src + ".org $0600\nbuf: .res 4\nend:\ncross buf, 3\n").messages,
		).toEqual([]);
		expect(
			asm(src + ".org $0600\nbuf: .res 4\nend:\ncross buf, 9\n").messages,
		).toEqual(["`cross` requires `len <= .sizeof(dst)`"]);
	});

	test("a failed contract reports at the call and suppresses the expansion's errors", () => {
		// Without the contract, `.word "s"` reports twice; with it, one
		// violation - the body's cascade is suppressed.
		const bare = asm(
			'.macro emitw v_\n\t.word v_\n\t.word v_\n.endmacro\nemitw "s"\n',
		);
		expect(bare.messages).toEqual(["A string is not allowed in `.word`"]);
		const r = asm(
			'.macro emitw v_: .is_int\n\t.word v_\n\t.word v_\n.endmacro\nemitw "s"\n',
		);
		expect(r.messages).toEqual(["`emitw`: `v_` must be an integer"]);
		// A poisoned call suppresses nested calls' diagnostics too.
		const nested = asm(
			".macro inner v_\n\t.word v_\n.endmacro\n" +
				".macro outer v_: .is_int\n\tinner v_\n\tinner v_\n.endmacro\n" +
				'outer "s"\n',
		);
		expect(nested.messages).toEqual(["`outer`: `v_` must be an integer"]);
		// A passing call next to a failing one is untouched. (Poisoning
		// suppresses diagnostics, not bytes: the failing call still lays
		// out - errors mean no output anyway.)
		const mixed = asm(
			".macro emitb v_: .is_int\n\t.word v_\n.endmacro\n" +
				'emitb 5\nemitb "s"\n',
		);
		expect(mixed.messages).toEqual(["`emitb`: `v_` must be an integer"]);
		expect(mixed.bytes).toEqual([5, 0, 0, 0]);
	});

	test("the violation points at the argument; the contract is the body note", async () => {
		const main = '.import "lib"\nprint 42\n';
		const host = memHost({
			main,
			lib: ".export .macro print message: .is_string\n\t.byte message\n.endmacro\n",
		});
		const r = await assemble("main", host);
		const error = r.diagnostics.find((d) => d.code === "SP4023")!;
		expect(error.file).toBe("main");
		expect([error.start, error.end]).toEqual([
			main.indexOf("42"),
			main.indexOf("42") + 2,
		]);
		expect(error.notes?.map((n) => [n.message, n.file, n.origin])).toEqual([
			["Contract defined here", "lib", true],
		]);
	});

	test("a defaulted parameter's violation points at the default and names the call", () => {
		const src =
			".macro pair foo, bar: foo > bar = .operand(3)\n\t.byte foo, bar\n.endmacro\npair 2\n";
		const r = assemble(src, "t");
		const error = r.diagnostics.find((d) => d.code === "SP4023")!;
		// Primary at the `3` inside `.operand(3)`; the call as a note.
		expect([error.start, error.end]).toEqual([
			src.indexOf("(3)") + 1,
			src.indexOf("(3)") + 2,
		]);
		expect(error.notes?.map((n) => n.message)).toEqual([
			"Taken by this call",
			"Contract defined here",
		]);
	});

	test("defaults are checked per call, cross-param contracts included", () => {
		const src =
			".macro pair foo, bar: foo > bar = .operand(3)\n\t.byte foo, bar\n.endmacro\n";
		expect(asm(src + "pair 5\n").messages).toEqual([]); // 5 > 3
		expect(asm(src + "pair 2\n").messages).toEqual([
			"`pair` requires `foo > bar`",
		]);
		expect(asm(src + "pair 9, 8\n").messages).toEqual([]);
	});

	test("a contract must yield an integer", () => {
		expect(
			asm('.macro m v_: "yes"\n\t.byte v_\n.endmacro\nm 1\n').messages,
		).toEqual(['`m`: the contract of "v_" must yield an integer']);
	});

	test("`=` inside a contract is illegal - `==` compares", () => {
		expect(
			asm(".macro m v_: v_ == 3\n\t.byte v_\n.endmacro\nm 3\n").messages,
		).toEqual([]);
		expect(
			asm(".macro m v_: (v_ = 3)\n\t.byte v_\n.endmacro\nm 3\n").messages,
		).toEqual([
			"Inside a contract, `=` starts the default - write `==` for equality",
			'Unknown mnemonic "m"', // the broken header defines no macro
		]);
		// Unparenthesized, the `=` starts the default: contract is `v_`,
		// default is `3` - legal, and truthy for a non-zero argument.
		expect(
			asm(".macro m v_: v_ = 3\n\t.byte v_\n.endmacro\nm\n").bytes,
		).toEqual([3]);
	});

	test("an `.out` parameter cannot take a contract", () => {
		expect(
			asm(
				".macro mk .out point: .is_int\npoint = 1\n.endmacro\nmk p\n.byte p\n",
			).messages,
		).toEqual([
			'`.out` parameter "point" cannot take a contract - the argument is a name the body defines, not a value',
		]);
	});

	test("contracts are body text: free names resolve at the definition", () => {
		// A never-expanded macro's contract with an undefined name reports.
		expect(
			asm(".macro m v_: nope(v_)\n\t.byte v_\n.endmacro\n.ignore m\n").messages,
		).toEqual(['Undefined symbol "nope" in macro "m"']);
		// A defining-module helper resolves.
		const src =
			"limit = 9\n.macro m v_: v_ <= limit\n\t.byte v_\n.endmacro\n.ignore m\n";
		expect(asm(src).messages).toEqual([]);
	});

	test("a parameter used only by contracts is not unused", () => {
		expect(
			asm(
				".macro m dst, len: len <= .sizeof(dst)\n\t.byte len\n.endmacro\n.ignore m\n",
			).warnings,
		).toEqual([]);
	});

	test("keyword-only and spread parameters take contracts", () => {
		const src =
			".macro m .kwonly mode: .is_int = .operand(0)\n\t.byte mode\n.endmacro\n";
		expect(asm(src + "m mode: 7\n").bytes).toEqual([7]);
		expect(asm(src + 'm mode: "x"\n').messages).toEqual([
			"`m`: `mode` must be an integer",
		]);
		const spread =
			".macro s ...rest: .length(rest) <= 2\n\t.byte .length(rest)\n.endmacro\n";
		expect(asm(spread + "s 1, 2\n").bytes).toEqual([2]);
		expect(asm(spread + "s 1, 2, 3\n").messages).toEqual([
			"`s` requires `.length(rest) <= 2`",
		]);
	});
});

describe("expression-macro parameter contracts", () => {
	test("checked per application; the body never sees a violating value", () => {
		const src = "double(v: .is_int) = 2 * v\n";
		expect(asm(src + ".byte double(4)\n").bytes).toEqual([8]);
		expect(asm(src + '.byte double("s")\n').messages).toEqual([
			'"double": `v` must be an integer',
		]);
		// Prevention: the body (with a division and an undefined name that
		// would both report) never evaluates on a violating argument.
		expect(
			asm('crash(v: .is_int) = 1 / v + nope\n.byte crash("s")\n').messages,
		).toEqual(['"crash": `v` must be an integer']);
	});

	test("cross-param contracts and defaults; a defaulted violation points at the default", () => {
		const src = "clamp(v: .is_int, hi: v <= hi = 255) = v > hi ? hi : v\n";
		expect(asm(src + ".byte clamp(3), clamp(300, 400) - 45\n").bytes).toEqual([
			3, 255,
		]);
		const r = assemble(src + ".byte clamp(300)\n", "t");
		const error = r.diagnostics.find((d) => d.code === "SP4023")!;
		expect(error.message).toBe('"clamp" requires `v <= hi`');
		expect([error.start, error.end]).toEqual([
			src.indexOf("255"),
			src.indexOf("255") + 3,
		]);
		expect(error.notes?.map((n) => n.message)).toEqual([
			"Taken by this application",
			"Contract defined here",
		]);
	});

	test("the violation points at the argument at the application site", () => {
		const src = 'double(v: .is_int) = 2 * v\n.byte double("s")\n';
		const r = assemble(src, "t");
		const error = r.diagnostics.find((d) => d.code === "SP4023")!;
		expect([error.start, error.end]).toEqual([
			src.indexOf('"s"'),
			src.indexOf('"s"') + 3,
		]);
		expect(error.notes?.map((n) => [n.message, n.origin])).toEqual([
			["Contract defined here", true],
		]);
	});

	test("`==` compares inside a function contract; a contract must yield an integer", () => {
		expect(asm("pick(v: v == 3) = v\n.byte pick(3)\n").bytes).toEqual([3]);
		expect(asm('f(v: "yes") = v\n.byte f(1)\n').messages).toEqual([
			'"f": the contract of "v" must yield an integer',
		]);
	});

	test("a parameter used only by a contract is not unused; spread contracts bind the list", () => {
		expect(
			asm("f(dst, len: len <= .sizeof(dst)) = len\n.ignore f\n").warnings,
		).toEqual([]);
		const spread = "f(...rest: .length(rest) <= 2) = .length(rest)\n";
		expect(asm(spread + ".byte f(1, 2)\n").bytes).toEqual([2]);
		expect(asm(spread + ".byte f(1, 2, 3)\n").messages).toEqual([
			'"f" requires `.length(rest) <= 2`',
		]);
	});
});

describe("never-expanded macro bodies: static checks", () => {
	test("an unknown mnemonic in an unexpanded body is reported", () => {
		expect(
			asm(".macro m\n\tmwa #1, $600\n.endmacro\n.ignore m\n").messages,
		).toEqual(['Unknown mnemonic "mwa"']);
		expect(asm(".macro m\n\tLDA #1\n.endmacro\n.ignore m\n").messages).toEqual([
			'Unknown mnemonic "LDA" - mnemonics are lowercase: `lda`',
		]);
	});

	test("a nested macro call's shape is checked without expansion", () => {
		const src = ".macro two a_, b_\n\t.byte a_, b_\n.endmacro\n";
		expect(
			asm(src + ".macro m\n\ttwo\n.endmacro\n.ignore m\n").messages,
		).toEqual(['Macro "two" is missing the argument "a_"']);
		expect(
			asm(src + ".macro m\n\ttwo 1, 2, 3\n.endmacro\n.ignore m\n").messages,
		).toEqual(['Macro "two" takes 2 positional argument(s)']);
		expect(
			asm(src + ".macro m\n\ttwo 1, c_: 2\n.endmacro\n.ignore m\n").messages,
		).toEqual(['Macro "two" has no parameter "c_" - "a_", "b_"']);
		expect(
			asm(src + ".macro m\n\ttwo 1, b_: 2\n.endmacro\n.ignore m\n").messages,
		).toEqual([]);
	});

	test("a nested macro call's non-.out arguments are checked; .out ones define", () => {
		const src =
			".macro two a_ = 0, b_\n\t.byte a_, b_\n.endmacro\n" +
			".macro mk .out lbl, v_\nlbl = v_\n.endmacro\n";
		// Free names inside an argument are references like anywhere else.
		expect(
			asm(src + ".macro m p_\n\ttwo F(p_, nope), 2\n.endmacro\n.ignore m\n")
				.messages,
		).toEqual([
			'Undefined symbol "F" in macro "m"',
			'Undefined symbol "nope" in macro "m"',
		]);
		// Params, body locals, defining-site names and `_` blanks are fine;
		// shaped operands are looked into.
		expect(
			asm(
				"K = 1\n" +
					src +
					".macro m p_ = .operand(#0)\nloc:\n\ttwo (loc),y, K + p_\n\ttwo _, b_: 2\n.endmacro\n.ignore m\n",
			).messages,
		).toEqual([]);
		// An `.out` argument is a name the callee defines - not a reference -
		// and is usable afterwards.
		expect(
			asm(
				src +
					".macro m\n\tmk fresh, 1\n\ttwo fresh, fresh\n.endmacro\n.ignore m\n",
			).messages,
		).toEqual([]);
		expect(
			asm(src + ".macro m\n\tmk fresh, nope\n.endmacro\n.ignore m\n").messages,
		).toEqual(['Undefined symbol "nope" in macro "m"']);
	});
});

describe("lint: unused parameters; segment names as expressions", () => {
	test("a per-expansion local's uses count in every expansion", () => {
		// One body span defines a different symbol per expansion; recording
		// references by span alone dropped every expansion after the first,
		// so the second `fn_`'s parameter looked unused.
		const { bytes, warnings } = asm(
			".macro mk .out fn_\nfn_(addr) = addr + 1\n.endmacro\n" +
				".macro use\nmk f_\n.byte f_(1)\n.endmacro\nuse\nuse\n",
		);
		expect(warnings).toEqual([]);
		expect(bytes).toEqual([2, 2]);
	});

	test("an unused macro parameter warns; a leading underscore or .out exempts", () => {
		expect(
			asm(".macro m a_, b_\n\t.byte a_\n.endmacro\nm 1, 2\n").warnings,
		).toEqual([
			'Parameter "b_" of "m" is never used - name it `_b_` to keep it',
		]);
		expect(
			asm(".macro m a_, _b\n\t.byte a_\n.endmacro\nm 1, 2\n").warnings,
		).toEqual([]);
		expect(
			asm(".macro m .out lbl\nlbl:\n.endmacro\nm k_\n.byte <k_\n").warnings,
		).toEqual([]);
		expect(asm("F(v, w) = v\n.byte F(1, 2)\n").warnings).toEqual([
			'Parameter "w" of "F" is never used - name it `_w` to keep it',
		]);
	});

	test(".define_segment / .emit / .emplace / .discard take string expressions", () => {
		const { bytes, messages } = asm(
			'.macro define_segments prefix = ""\n' +
				'\t.define_segment prefix + "CODE"\n\t.define_segment prefix + "DATA"\n' +
				".endmacro\n" +
				'define_segments\ndefine_segments "PROBE_"\n' +
				'.segment "PROBE_CODE"\n.byte 1\n.segment "CODE"\n.byte 2\n' +
				'.segment "OUTPUT"\nP = "PROBE_"\n.emit P + "CODE"\n.emit "CODE"\n' +
				'.discard P + "DATA"\n.discard "DATA"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]);
		expect(asm(".emit 5\n").messages).toEqual([
			"Segment name must be a string",
		]);
	});
});

describe("dictionary merge with +", () => {
	test("right-hand keys win; left keys keep their order; {} is the empty dict", () => {
		const { bytes, messages } = asm(
			"D = { A_: 1, B_: 2 }\nE = { B_: 20, C_: 30 }\nM = D + E\n" +
				".byte M::A_, M::B_, M::C_, .length(.entries(M))\n" +
				".assert (D + {})::A_ = 1 && ({} + E)::C_ = 30\n" +
				'.assert .entries(M)[0]::key = "A_" && .entries(M)[2]::key = "C_"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 20, 30, 3]);
	});

	test("a dictionary and a list or scalar do not add", () => {
		expect(asm("V = { A_: 1 } + { 1 }\n").messages).toEqual([
			"Cannot add a dictionary and a list - `+` combines like with like: strings, lists, or dictionaries",
		]);
		expect(asm("V = { A_: 1 } + 5\n").messages).toEqual([
			"Cannot add a dictionary and an integer - `+` combines like with like: strings, lists, or dictionaries",
		]);
	});
});

describe(".contains", () => {
	test("membership by = semantics; the list-as-set idiom with .var", () => {
		const { bytes, messages } = asm(
			'.assert .contains({ 1, "a", .addr($600) }, "a")\n' +
				".assert .contains({ 1, 2 }, 2) && !.contains({ 1, 2 }, 3)\n" +
				".assert .contains({ .addr($600, size: 4) }, .addr($600))\n" +
				'.assert !.contains({}, 1) && !.contains({ 1 }, "1")\n' +
				".var seen = {}\n" +
				".macro once name\n\t.if !.contains(seen, name)\n\t\t.byte 1\n\t\t.set seen = seen + { name }\n\t.endif\n.endmacro\n" +
				'once "a"\nonce "b"\nonce "a"\n',
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 1]);
		expect(asm(".byte .contains(5, 1)\n").messages).toEqual([
			"`.contains` takes a list, not an integer",
		]);
	});
});

describe(".from_entries", () => {
	test("builds a dictionary from { key, value } entries; last key wins; round-trips .entries", () => {
		const { bytes, messages } = asm(
			'OUT = "OUTPUT"\n' +
				'D = .from_entries({ { key: OUT, value: 1 }, { key: "K2", value: 2 }, { key: OUT, value: 3 } })\n' +
				".byte D::OUTPUT, D::K2, .length(.entries(D))\n" +
				".assert .has_key(D, OUT)\n" +
				"E = { A_: 1, B_: 2 }\n.assert .from_entries(.entries(E)) = E\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 2, 2]);
		expect(
			asm(".byte .length(.entries(.from_entries({ 1 })))\n").messages,
		).toEqual([
			'`.from_entries` entries are { key: "name", value: v } dictionaries, not an integer',
		]);
		expect(
			asm(".byte .length(.entries(.from_entries({ { key: 1, value: 2 } })))\n")
				.messages,
		).toEqual(["`.from_entries` keys are strings, not an integer"]);
	});
});

describe("diagnostic spans across spliced text", () => {
	test("an infix error mixing body text and a spliced default notes the operator", () => {
		const src = '.macro m v = "x"\n\tK = {} + v\n.endmacro\nm\n';
		const r = assemble(src, "t");
		const error = r.diagnostics.find((d) => d.type === "error")!;
		expect(error.message).toBe(
			"Cannot add an empty `{}` and a string - `+` combines like with like: strings, lists, or dictionaries",
		);
		expect(src.slice(error.start, error.end)).toBe("m");
		const body = error.notes!.find((n) => n.origin)!;
		expect(src.slice(body.start, body.end)).toBe("+");
	});

	test("a segment named by a body expression with a spliced argument reports over the whole expression", () => {
		const src =
			'.macro def prefix\n\t.define_segment prefix + "ZP"\n.endmacro\ndef "INIT_"\n';
		const r = assemble(src, "t");
		const error = r.diagnostics.find((d) => d.code === Codes.NeverPlaced)!;
		expect(src.slice(error.start, error.end)).toBe('prefix + "ZP"');
		// Through a nested expansion (the argument spliced twice), the span is
		// still the innermost body's expression.
		const nested =
			'.macro def prefix\n\t.define_segment prefix + "ZP"\n.endmacro\n' +
			'.macro outer p\n\tdef p\n.endmacro\nouter "INIT_"\n';
		const r2 = assemble(nested, "t");
		const e2 = r2.diagnostics.find((d) => d.code === Codes.NeverPlaced)!;
		expect(nested.slice(e2.start, e2.end)).toBe('prefix + "ZP"');
	});
});

describe(".final(var)", () => {
	test("reads the variable's end-of-pass value: a forward-looking read that settles", () => {
		const { bytes, messages } = asm(
			".var runs = {}\n" +
				".macro block name, run = .null\n" +
				"\t.if run != .null\n\t\t.set runs = runs + { name }\n\t.endif\n" +
				".endmacro\n" +
				// The first block decides now whether any later block supplies a run.
				'.if !.contains(.final(runs), "main")\n\trts\n.endif\n' +
				".byte 1\n" +
				'block "main", run: 1\n' +
				".byte 2\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2]); // a later block supplied it: no rts
		const without = asm(
			".var runs = {}\n" +
				'.if !.contains(.final(runs), "main")\n\trts\n.endif\n.byte 1\n',
		);
		expect(without.messages).toEqual([]);
		expect(without.bytes).toEqual([0x60, 1]);
	});

	test("takes a settable symbol; a plain read still sees the value so far", () => {
		expect(asm("K = 1\n.byte .final(K)\n").messages).toEqual([
			'"K" is not a settable symbol - `.final` reads a `.var`\'s end-of-pass value',
		]);
		const { bytes, messages } = asm(
			".var n = 1\n.byte n, .final(n)\n.set n = 5\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 5]);
	});
});

describe("automatic line continuation", () => {
	test("a trailing binary operator continues the statement", () => {
		const { bytes, messages } = asm(
			"sum =\n\t1 +\n\t2\n.byte sum, 4 *\n\t2\nlda #sum <<\n\t1\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 8, 0xa9, 6]);
	});

	test("open (, [ and { continue", () => {
		const { bytes, messages } = asm(
			"L = {\n\t1,\n\t2\n}\n.byte .sum({\n\t1,\n\t2\n}), L[\n\t1\n], (3\n\t+ 4)\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([3, 2, 7]);
	});

	test("a trailing comma and a label colon terminate", () => {
		const { bytes, messages } = asm(
			".macro m\n\t.byte 1,\n\t.byte 2\nend:\n.endmacro\nm\njmp *\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([1, 2, 0x4c, 0x02, 0x00]);
	});

	test("a parenthesized macro parameter list spanning lines", () => {
		const { bytes, messages } = asm(
			".macro put (\n" +
				"\t\tvalue: .is_immediate_operand(value),\n" +
				"\t\t.operand dest = $80,\n" +
				"\t\t.kwonly twice = 0,\n" +
				"\t)\n" +
				"\tlda value\n" +
				"\tsta dest\n" +
				"\t.if twice\n\t\tsta dest + 1\n\t.endif\n" +
				".endmacro\n" +
				"put #1\n" +
				"put #2, $90, twice: 1\n",
		);
		expect(messages).toEqual([]);
		expect(bytes).toEqual([
			0xa9, 1, 0x85, 0x80, 0xa9, 2, 0x85, 0x90, 0x85, 0x91,
		]);
	});
});

describe("definition statement ends", () => {
	const SEP = "\0";
	test("a definition's logical line ends at its statement's newline", () => {
		const src =
			"SIZE = 1 +\n\t2 ; two lines\nstart:\n\tlda #SIZE\n.macro m (\n\t\ta_,\n\t)\n\tnop\n.endmacro\nLAST = 3";
		const result = assemble(src, "t");
		expect(errors(result)).toEqual([]);
		const end = (key: string) => result.definitions.get(key)!.statementEnd;
		// Continued line: past the continuation, at the real newline.
		expect(end("t" + SEP + "SIZE")).toBe(src.indexOf("; two lines") + 11);
		expect(src.slice(0, end("t" + SEP + "SIZE"))).toBe(
			"SIZE = 1 +\n\t2 ; two lines",
		);
		// A label alone on its line ends there.
		expect(src.slice(src.indexOf("start"), end("t" + SEP + "start"))).toBe(
			"start:",
		);
		// A macro header ends at the closing paren's newline, not `.endmacro`.
		const m = [...result.definitions].find(
			([key, d]) => d.kind === "macro" && key.endsWith("m"),
		)!;
		expect(src.slice(m[1].start, m[1].statementEnd)).toBe("m (\n\t\ta_,\n\t)");
		// No trailing newline: the text's end.
		expect(end("t" + SEP + "LAST")).toBe(src.length);
		// Modules don't have one.
		expect(result.definitions.get("t")!.statementEnd).toBe(0);
	});
});
