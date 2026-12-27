// Regenerate the generated standard-library modules (run by `pnpm build`):
// lib/spasm/version.spasm carries the package version, so guest code can gate
// on `.assert spasm::MAJOR >= 1`; lib/spasm/opcodes.spasm is the opcode table
// as data (mnemonic -> mode -> opcode, and the inverse); lib/spasm/fits.spasm
// is one operand-fit predicate per mnemonic over that table. Committed for
// checkout-time tests; this keeps them in sync with package.json and the
// generated OPCODES table.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ACCESS, OPCODES, type Mode } from "./opcodes.ts";

const packageJson = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };
const version = packageJson.version;
const [major, minor, patch] = version.split(".").map(Number);

const source = `; The spasm version module - generated from package.json by
; generate-library.ts, do not edit. \`.import "spasm" spasm\` then
; \`spasm::VERSION\` etc.; gate with \`.assert spasm::MAJOR >= 1, "..."\`.

.library

.export VERSION = "${version}"
.export MAJOR = ${major}
.export MINOR = ${minor}
.export PATCH = ${patch}
`;

mkdirSync(new URL("../lib/spasm/", import.meta.url), { recursive: true });
writeFileSync(new URL("../lib/spasm/version.spasm", import.meta.url), source);
process.stdout.write(`Wrote lib/spasm/version.spasm (${version})\n`);

// spasm/opcodes: one exported dictionary per mnemonic, keyed by addressing
// mode, plus the inverse `opcodes` list (256 entries: `{ mnemonic, mode }` or
// `.null` where no documented opcode exists). Mode names follow the
// `is_..._operand` builtins where the operand shape decides the mode, and
// split by width where it doesn't (`zeropage`/`absolute`, and the indexed
// pairs); the shapeless modes are `implied`, `accumulator`, `relative`.
const MODE_NAMES: Record<Mode, string> = {
	imp: "implied",
	acc: "accumulator",
	imm: "immediate",
	zpg: "zeropage",
	zpx: "zeropage_x_indexed",
	zpy: "zeropage_y_indexed",
	abs: "absolute",
	abx: "absolute_x_indexed",
	aby: "absolute_y_indexed",
	rel: "relative",
	ind: "indirect",
	inx: "x_indexed_indirect",
	iny: "indirect_y_indexed",
};
const hex = (n: number) => "$" + n.toString(16).toUpperCase().padStart(2, "0");

const inverse: (string | null)[] = new Array<string | null>(256).fill(null);
const dicts: string[] = [];
for (const [mnemonic, modes] of Object.entries(OPCODES)) {
	const name = mnemonic.toLowerCase();
	const entries = (Object.entries(modes) as [Mode, number][])
		.sort((a, b) => a[1] - b[1])
		.map(([mode, opcode]) => {
			inverse[opcode] = `{ mnemonic: "${name}", mode: "${MODE_NAMES[mode]}" }`;
			return `\t${MODE_NAMES[mode]}: ${hex(opcode)},`;
		});
	dicts.push(`.export ${name} = {\n${entries.join("\n")}\n}`);
}
const opcodesSource = `; The 6502 opcode table as data - generated from the OPCODES table by
; generate-library.ts, do not edit. Documented NMOS opcodes only.
;
; One dictionary per mnemonic, keyed by addressing mode: \`lda::immediate\` is
; $A9. Mode names follow the \`is_..._operand\` builtins where the operand's
; shape decides the mode (immediate, indirect, x_indexed_indirect,
; indirect_y_indexed) and split by width where a simple or indexed operand
; can go either way (zeropage/absolute, zeropage_x_indexed/absolute_x_indexed,
; zeropage_y_indexed/absolute_y_indexed); the shapeless modes are implied,
; accumulator, and relative. \`.has_key(lda, "immediate")\` asks whether a
; form exists.
;
; \`opcodes\` is the inverse: a 256-entry list where \`opcodes[$A9]\` is
; \`{ mnemonic: "lda", mode: "immediate" }\`, and \`.null\` where no documented
; opcode exists (undocumented opcodes will fill in later).

.library

${dicts.join("\n\n")}

.export opcodes = {
${inverse.map((entry, i) => `\t${entry ?? ".null"}, ; ${hex(i)}`).join("\n")}
}
`;
writeFileSync(
	new URL("../lib/spasm/opcodes.spasm", import.meta.url),
	opcodesSource,
);
process.stdout.write(
	`Wrote lib/spasm/opcodes.spasm (${dicts.length} mnemonics, ${inverse.filter(Boolean).length} opcodes)\n`,
);

// spasm/fits: one predicate per mnemonic, over the table above -
// `fits::lda(op)` answers whether `op` could be handed to `lda`, which is
// what a parameter contract wants: `.macro load src: fits::lda`. The
// generation is what makes partial application unnecessary - each one-liner
// closes over its own dictionary.
const mnemonics = Object.keys(OPCODES)
	.map((mnemonic) => mnemonic.toLowerCase())
	.sort();
const fitsSource = `; Operand-fit predicates per mnemonic - generated from the OPCODES table by
; generate-library.ts, do not edit. One predicate per instruction, over
; \`spasm/opcodes\`' dictionaries and \`spasm/operands\`' \`operand_fits\`.
;
; Written for parameter contracts: \`.macro load .operand src: fits::lda\` accepts
; exactly the operands \`lda\` has a mode for, with the value kinds and the
; sizes those modes leave no choice about (an immediate is one byte; the
; zero-page indirections have no wide form), and a place the instruction
; may access that way (\`fits::lda\` wants readable, \`fits::sta\` writable,
; \`fits::inc\` both - unknown counts as allowed, as for the encoder).
; Zeropage-vs-absolute width and a branch's reach stay the encoder's business.
; A failing contract reports "must be an operand usable with 'lda'" - the
; mnemonic's modes are the manual's business, not the message's.
;
; \`.import "spasm/fits" fits\` then \`fits::lda\`; a namespace module, so the
; names never land in your scope by accident.

.library fits

.import "spasm/opcodes" table
.import "spasm/operands" { operand_fits }

${mnemonics
	.map(
		(name) =>
			`.export ${name}(op) = operand_fits(table::${name}, op, "${ACCESS[name.toUpperCase()] ?? "read"}") || .expect("an operand usable with '${name}'")`,
	)
	.join("\n")}
`;
writeFileSync(new URL("../lib/spasm/fits.spasm", import.meta.url), fitsSource);
process.stdout.write(
	`Wrote lib/spasm/fits.spasm (${mnemonics.length} predicates)\n`,
);
