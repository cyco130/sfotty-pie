import { Codes } from "./codes.ts";
import { OPCODES, type Mode } from "./opcodes.ts";
import {
	getExpressionLocation,
	getExpressionOrigin,
	getOperandLocation,
	getOperandPunctuationTokens,
	type Expression,
	type Instruction,
	type Operand,
} from "./parser.ts";
import type {
	AddressValue,
	OperandShape,
	OperandValue,
	Value,
} from "./value.ts";
import { allLiterals } from "./evaluate.ts";

export interface EncodeContext {
	/** Address of this instruction's first byte, for relative branch offsets. */
	location: bigint | undefined;
	report(
		code: string,
		message: string,
		span: readonly [number, number],
		file?: string,
		options?: {
			/**
			 * The error is about the whole instruction, not just the operand
			 * value - expansion-path notes underline the instruction as
			 * written in the macro body, mnemonic included.
			 */
			instruction?: boolean;
		},
	): void;
}

const OPERAND_BYTES: Record<Mode, number> = {
	imp: 0,
	acc: 0,
	imm: 1,
	zpg: 1,
	zpx: 1,
	zpy: 1,
	inx: 1,
	iny: 1,
	rel: 1,
	abs: 2,
	abx: 2,
	aby: 2,
	ind: 2,
};

const MODE_NAMES: Record<Mode, string> = {
	imp: "implied",
	acc: "accumulator",
	imm: "immediate",
	zpg: "zero page",
	zpx: "zero page,X",
	zpy: "zero page,Y",
	inx: "(indirect,X)",
	iny: "(indirect),Y",
	rel: "relative",
	abs: "absolute",
	abx: "absolute,X",
	aby: "absolute,Y",
	ind: "indirect",
};

type Modes = Partial<Record<Mode, number>>;

/**
 * How an instruction touches its memory operand, for the `readable`/
 * `writable` address attributes: stores write, read-modify-write does both,
 * jumps/branches fetch (a read), and everything else reads. Indirect
 * operands are judged on the pointer they name (the pointee is unknown);
 * immediates and accumulator/implied forms touch no memory operand.
 */
type Access = "read" | "write" | "rmw";
const ACCESS: Record<string, Access> = {
	STA: "write",
	STX: "write",
	STY: "write",
	INC: "rmw",
	DEC: "rmw",
	ASL: "rmw",
	LSR: "rmw",
	ROL: "rmw",
	ROR: "rmw",
};

/**
 * Encode one instruction to its bytes. `operandValue` is the pre-evaluated
 * operand expression (undefined when there's no operand, or it's unresolved
 * this pass). An unresolved operand yields zero placeholders of the correct
 * (pessimistic) length so the size is stable across passes; hard errors are
 * reported and yield `[]` or best-effort bytes.
 */
export function encodeInstruction(
	instruction: Instruction,
	operandValue: Value | undefined,
	context: EncodeContext,
): number[] {
	const { mnemonic, operands } = instruction;
	const name = mnemonic.text.toUpperCase();
	// How diagnostics spell the instruction: the mnemonic as written, quoted.
	const display = `\`${mnemonic.text}\``;
	// Mnemonics are lowercase-only: the hardware vocabulary stays out of the
	// case-variant space, so a user macro like `jne` is exactly as
	// first-class as the built-in set.
	const modes =
		mnemonic.text === mnemonic.text.toLowerCase() ? OPCODES[name] : undefined;
	const nameSpan: readonly [number, number] = [mnemonic.start, mnemonic.end];

	if (!modes) {
		const caseHint =
			OPCODES[name] !== undefined
				? ` - mnemonics are lowercase: \`${mnemonic.text.toLowerCase()}\``
				: "";
		context.report(
			Codes.UnknownMnemonic,
			`Unknown mnemonic "${mnemonic.text}"${caseHint}`,
			nameSpan,
			mnemonic.origin,
		);
		return [];
	}

	// Keyword arguments are macro-call syntax.
	const keyword = instruction.argNames?.find((name) => name !== undefined);
	if (keyword) {
		context.report(
			Codes.KeywordArgsOnInstruction,
			"Keyword arguments are for macro calls",
			[keyword.start, keyword.end],
			keyword.origin ?? mnemonic.origin,
		);
		return [];
	}

	// Operand lists exist for macro calls; a real instruction takes at most one.
	if (operands.length > 1) {
		const second = expressionOf(operands[1]!);
		context.report(
			Codes.TooManyOperands,
			`Too many operands for ${display}`,
			getOperandLocation(operands[1]!),
			second ? getExpressionOrigin(second) : mnemonic.origin,
		);
		return [];
	}
	const operand = operands[0] ?? null;

	// Value errors span the operand's *expression* and attribute to the file
	// its tokens come from: in a macro-expanded instruction the expression may
	// be a spliced call-site argument (caller's file) or a body expression
	// (macro's file) - either way, span and file must come from the same
	// tokens, and the surrounding operand punctuation (`#`, `(`) may not.
	const expression = expressionOf(operand);
	const span = expression
		? getExpressionLocation(expression)
		: operand
			? getOperandLocation(operand)
			: nameSpan;
	const file = expression ? getExpressionOrigin(expression) : mnemonic.origin;

	// A bare `x`/`y` never encodes - registers are macro-argument currency.
	if (operand?.type === "register-operand") {
		context.report(
			Codes.NoRegisterOperand,
			"No instruction takes a register operand",
			getOperandLocation(operand),
			operand.registerToken.origin ?? mnemonic.origin,
		);
		return [];
	}

	// Operand-value coercion: a *simple* operand whose value is an operand
	// value becomes that operand, shape and all - `lda foo` with
	// `foo = .immediate_operand(3)` is `lda #3`. Inside a shaped operand
	// (`lda #foo`) an operand value cannot nest.
	let mode: Mode;
	let value = operandValue;
	const coerced =
		operand?.type === "simple-operand" && isOperandValue(operandValue)
			? operandValue
			: null;
	if (coerced) {
		if (coerced.shape === "x" || coerced.shape === "y") {
			context.report(
				Codes.NoRegisterOperand,
				"No instruction takes a register operand",
				span,
				file,
			);
			return [];
		}
		value = coerced.value;
		mode = modeForShape(coerced.shape, value, modes);
	} else {
		mode = resolveMode(operand, operandValue, modes);
	}

	const opcode = modes[mode];
	if (opcode === undefined) {
		// The mode is the operand's property, so the error carries the
		// operand's span and file - in a macro expansion a spliced argument
		// attributes this to the call site, where the shape was written.
		// Widen to the whole operand (punctuation included) only when its
		// tokens agree with the expression on a file; a body-written shape
		// around a spliced value keeps the expression span, since a
		// mixed-file span indexes nonsense.
		const uniform =
			operand !== null &&
			expression !== null &&
			getOperandPunctuationTokens(operand).every((t) => t.origin === file);
		context.report(
			Codes.NoSuchAddressingMode,
			`${display} has no ${MODE_NAMES[mode]} addressing mode`,
			uniform ? getOperandLocation(operand) : span,
			file,
			{ instruction: true },
		);
		return [];
	}

	// The width rules. A shaped operand's *kind* was settled where it was
	// made (`checkOperandValue`); what is left is whether the value fits the
	// form the instruction has. An address rides in an immediate as its
	// word (`#label` for a `mwa`), so the 8-bit immediate only takes one
	// whose *value* fits - by range alone: an `addrsize` mark sizes a place,
	// and an immediate is a number, so `#.absolute($20)` is `#$20` here as
	// it is when lowered into an operand value. (Integers that arrive
	// lowered answer to the byte-range check below.)
	if (mode === "imm" && isAddress(value)) {
		if (value.base < 0n || value.base > 0xffn) {
			context.report(
				Codes.AddressInImmediate,
				"A 16-bit address does not fit an 8-bit immediate - `#<`/`#>` take its bytes",
				span,
				file,
			);
			return [opcode, ...new Array<number>(OPERAND_BYTES[mode]).fill(0)];
		}
	}
	// The simple shape is the neutral one, so its typing rule lives here: a
	// memory operand wants an address (or an all-literal expression, which
	// is untyped and adopts); a symbolic integer is the `#`-forgotten typo.
	// Only *resolved* values are checked - an unresolved operand settles on
	// a later pass. Coerced operand values were checked when wrapped.
	if (!coerced && value !== undefined && expression !== null) {
		if (
			mode !== "imm" &&
			mode !== "acc" &&
			mode !== "imp" &&
			typeof value === "bigint" &&
			!allLiterals(expression)
		) {
			context.report(
				Codes.IntegerOperand,
				"A memory operand takes an address, not a symbolic integer - `#` makes it immediate, `:=` defines an address",
				span,
				file,
			);
			return [opcode, ...new Array<number>(OPERAND_BYTES[mode]).fill(0)];
		}
		// An addrsize mark must be satisfiable: forced zeropage needs a
		// zeropage form. (The indirect pointers' zeropage-only rule is the
		// shape's, checked where the operand is made.)
		if (isAddress(value) && value.addrsize === 1) {
			if (mode === "abs" || mode === "abx" || mode === "aby") {
				context.report(
					Codes.ForcedModeUnavailable,
					`${display} has no zeropage form for this operand shape`,
					span,
					file,
				);
			}
		}
	}

	// The access flags: a memory operand naming a place that says it can't
	// be read (a write-only register) or written (ROM, a read-only register).
	// Coerced operand values are judged too - the place is the place however
	// it was wrapped. Indirect forms read the *pointer* they name; the
	// pointer itself is only ever read here (`sta (ptr),y` writes elsewhere).
	if (isAddress(value) && mode !== "imm" && mode !== "acc" && mode !== "imp") {
		const indirect = mode === "ind" || mode === "inx" || mode === "iny";
		const access = indirect ? "read" : (ACCESS[name] ?? "read");
		if (value.readable === 0 && access !== "write") {
			context.report(
				Codes.ReadFromWriteOnly,
				`${display} reads a write-only place${access === "rmw" ? " (read-modify-write reads first)" : ""} - \`.address(x, readable: 1)\` overrides deliberately`,
				span,
				file,
			);
		}
		if (value.writable === 0 && access !== "read") {
			context.report(
				Codes.WriteToReadOnly,
				`${display} writes a read-only place - \`.address(x, writable: 1)\` overrides deliberately`,
				span,
				file,
			);
		}
	}

	return [opcode, ...encodeOperand(mode, value, span, file, context)];
}

function isAddress(value: Value | undefined): value is AddressValue {
	return (
		typeof value === "object" && value !== null && value.type === "address"
	);
}

function isOperandValue(value: Value | undefined): value is OperandValue {
	return (
		typeof value === "object" && value !== null && value.type === "operand"
	);
}

/** The mode a coerced operand value selects (register shapes are handled by
 * the caller; `a` maps to the accumulator mode). */
function modeForShape(
	shape: OperandShape,
	value: Value | undefined,
	modes: Modes,
): Mode {
	switch (shape) {
		case "a":
			return "acc";
		case "immediate":
			return "imm";
		case "x_indexed":
			return sized(value, "zpx", "abx", modes);
		case "y_indexed":
			return sized(value, "zpy", "aby", modes);
		case "indirect":
			return "ind";
		case "x_indexed_indirect":
			return "inx";
		case "indirect_y_indexed":
			return "iny";
		default:
			return "imp"; // x/y - unreachable, rejected by the caller
	}
}

function expressionOf(operand: Operand | null): Expression | null {
	if (operand === null) return null;
	if (operand.type === "accumulator-operand") return null;
	if (operand.type === "register-operand") return null;
	return operand.expression;
}

function resolveMode(
	operand: Operand | null,
	value: Value | undefined,
	modes: Modes,
): Mode {
	if (operand === null) {
		// A bare shift (ASL/LSR/ROL/ROR) with no operand means accumulator.
		if (modes.imp !== undefined) return "imp";
		if (modes.acc !== undefined) return "acc";
		return "imp"; // no implied form - reported by the caller
	}

	switch (operand.type) {
		case "accumulator-operand":
			return "acc";
		case "register-operand":
			return "imp"; // unreachable - rejected before mode resolution
		case "immediate-operand":
			return "imm";
		case "indirect-operand":
			return "ind";
		case "indexed-indirect-operand":
			return "inx";
		case "indirect-indexed-operand":
			return "iny";
		case "simple-operand":
			if (modes.rel !== undefined) return "rel"; // a branch
			return sized(value, "zpg", "abs", modes);
		case "indexed-operand":
			return operand.register.text.toLowerCase() === "x"
				? sized(value, "zpx", "abx", modes)
				: sized(value, "zpy", "aby", modes);
	}
}

/** Pick the zero-page mode if the value provably fits it, else absolute. A
 * marked address (`addrsize`) forces its encoding; unmarked resolves by
 * range, like a plain integer. */
function sized(
	value: Value | undefined,
	zp: Mode,
	abs: Mode,
	modes: Modes,
): Mode {
	let scalar = value;
	if (typeof value === "object" && value.type === "address") {
		if (value.addrsize === 1 && modes[zp] !== undefined) return zp;
		if (value.addrsize === 2) return abs;
		scalar = value.base;
	}
	if (
		typeof scalar === "bigint" &&
		scalar >= 0n &&
		scalar <= 0xffn &&
		modes[zp] !== undefined
	) {
		return zp;
	}
	return abs;
}

function encodeOperand(
	mode: Mode,
	value: Value | undefined,
	span: readonly [number, number],
	file: string | undefined,
	context: EncodeContext,
): number[] {
	const size = OPERAND_BYTES[mode];
	if (size === 0) return [];

	if (value === undefined) return new Array<number>(size).fill(0); // unresolved
	// An address lowers to its base here - the place is the operand.
	if (typeof value === "object" && value.type === "address") {
		value = value.base;
	}
	if (typeof value !== "bigint") {
		const kind =
			typeof value === "string"
				? "a string"
				: value.type === "dict"
					? "a dictionary"
					: value.type === "operand"
						? "an operand value"
						: value.type === "null"
							? "null"
							: "a function";
		context.report(
			Codes.OperandType,
			`Operand must be an integer, not ${kind}`,
			span,
			file,
		);
		return new Array<number>(size).fill(0);
	}

	// Every mode but the immediate names a *place*: a negative integer is
	// not one, and wrapping would have to guess a width (`lda -1` - $FF or
	// $FFFF?). Immediates keep their byte-encoding latitude (`#-1` = $FF).
	if (mode !== "imm" && value < 0n) {
		context.report(
			Codes.NegativeAddress,
			`A negative integer is not an address - write the place you mean (${value} would be $${(value & 0xffn).toString(16).toUpperCase()} as zero page, $${(value & 0xffffn).toString(16).toUpperCase()} as absolute)`,
			span,
			file,
		);
		return new Array<number>(size).fill(0);
	}
	if (mode === "rel") return [branchByte(value, span, file, context)];
	if (size === 1) return [byte(value, span, file, context)];
	const w = word(value, span, file, context);
	return [w & 0xff, (w >> 8) & 0xff];
}

function byte(
	value: bigint,
	span: readonly [number, number],
	file: string | undefined,
	context: EncodeContext,
): number {
	if (value < -128n || value > 255n) {
		context.report(
			Codes.ByteOutOfRange,
			`Byte value out of range: ${value}`,
			span,
			file,
		);
	}
	return Number(value & 0xffn);
}

function word(
	value: bigint,
	span: readonly [number, number],
	file: string | undefined,
	context: EncodeContext,
): number {
	if (value < -32768n || value > 65535n) {
		context.report(
			Codes.WordOutOfRange,
			`Word value out of range: ${value}`,
			span,
			file,
		);
	}
	return Number(value & 0xffffn);
}

function branchByte(
	target: bigint,
	span: readonly [number, number],
	file: string | undefined,
	context: EncodeContext,
): number {
	if (context.location === undefined) return 0; // offset not computable yet
	const offset = target - (context.location + 2n);
	if (offset < -128n || offset > 127n) {
		context.report(
			Codes.BranchOutOfRange,
			`Branch target out of range (${offset} bytes)`,
			span,
			file,
		);
		return 0;
	}
	return Number(offset & 0xffn);
}
