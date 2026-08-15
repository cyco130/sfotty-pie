import { Codes } from "./codes.ts";
import { evaluate, type EvalEnv } from "./evaluate.ts";
import {
	getExpressionLocation,
	getExpressionOrigin,
	type DbgAssert,
	type DbgTrace,
	type Expression,
	type Statement,
} from "./parser.ts";
import type { SourceFile } from "./source-file.ts";

/**
 * The debug-info sidecar (`<artifact>.debug.json`): runtime debug records the
 * emulator fires at the committed opcode fetch of each record's address.
 *
 * Every static subexpression is folded at assembly time, so what remains is
 * constants, operators, and runtime accessors, and no symbol table is needed
 * to evaluate a record. The one cross-record table is `files` (source paths
 * repeat heavily, records index into it), which is why
 * {@link mergeDebugInfo} concatenates records but remaps their file indices.
 */
export interface DebugInfo {
	version: 1;
	/** Source file paths; records reference them by index. */
	files: string[];
	/**
	 * Debug channel names; records reference them by index (absent = the
	 * unnamed channel). Colon-separated hierarchies (`sio:read`); a `!`
	 * prefix marks the channel pinned always-on.
	 */
	channels: string[];
	records: DebugRecord[];
}

export interface DebugRecord {
	/** The run address the record binds to (the `*` at the directive). */
	address: number;
	kind: "trace" | "assert";
	/** The assert condition; absent on trace records. */
	expr?: DebugExpr;
	/** Trace items / assert announcement items, in order. */
	items: DebugItem[];
	/** Index into {@link DebugInfo.files}. */
	file: number;
	/** Index into {@link DebugInfo.channels}; absent = the unnamed channel. */
	channel?: number;
	line: number;
	/** The directive as written (one source line). */
	text: string;
	/**
	 * Address-space id, reserved for the banking/copied-code fix (the XL/XE
	 * address-space convention). Absent = the linear main-RAM continuum.
	 */
	space?: number;
}

/** A literal string, or an expression to evaluate and print. */
export type DebugItem = string | DebugExpr;

/**
 * A folded debug expression: a bare number is a constant, an array is an
 * operation - `["op", ...operands]`, Lisp-style. Registers and flags are
 * zero-arg operators named directly (`["a"]`, `["pc"]`, `["z"]` - the 6502
 * fixes the set, so no `reg`/`flag` grouping tag is needed). Operand strings
 * only appear where the operator expects a name (`["host", "antic",
 * "vcount"]`, `["num", "<decimal>"]` for constants past JSON's exact-integer
 * range).
 */
export type DebugExpr = number | DebugOp;
export type DebugOp = [op: string, ...args: (DebugExpr | string)[]];

/**
 * Merge debug infos into one - a version check, record-list concatenation,
 * and a rebuild of the shared `files` and `channels` tables (each record's
 * indices are remapped; identical entries dedupe). For build scripts
 * composing one image from several assemblies (a boot record and a DOS file
 * into one ATR, say).
 */
export function mergeDebugInfo(infos: readonly DebugInfo[]): DebugInfo {
	for (const info of infos) {
		if (info.version !== 1) {
			throw new Error(`Unsupported debug info version ${String(info.version)}`);
		}
	}
	const files = makeTable();
	const channels = makeTable();
	const records = infos.flatMap((info) =>
		info.records.map((record) => {
			const file = files.indexOf(info.files[record.file] ?? "?");
			const channel =
				record.channel === undefined
					? undefined
					: channels.indexOf(info.channels[record.channel] ?? "?");
			return file === record.file && channel === record.channel
				? record
				: {
						...record,
						file,
						...(channel !== undefined && { channel }),
					};
		}),
	);
	return {
		version: 1,
		files: files.entries,
		channels: channels.entries,
		records,
	};
}

/** A dedup table: entries in first-appearance order, indexed by content. */
function makeTable(): {
	entries: string[];
	indexOf: (name: string) => number;
} {
	const entries: string[] = [];
	const indices = new Map<string, number>();
	return {
		entries,
		indexOf: (name) => {
			let index = indices.get(name);
			if (index === undefined) {
				index = entries.length;
				entries.push(name);
				indices.set(name, index);
			}
			return index;
		},
	};
}

/**
 * A record collected during a pass, before source locations resolve - spans
 * still as byte offsets into `file`. Rebuilt every pass (collect replays);
 * only the converged pass's records reach {@link finalizeDebugInfo}.
 */
export interface PendingDebugRecord {
	address: bigint;
	kind: "trace" | "assert";
	expr?: DebugExpr;
	items: DebugItem[];
	file: string;
	/** The ambient channel name; "" = unnamed. */
	channel: string;
	start: number;
	end: number;
}

/**
 * Fold a `.dbgtrace`/`.dbgassert` into a pending record at `location`.
 * Static subexpressions evaluate through `env` (strict, so undefined symbols
 * report like anywhere else); runtime terms become residual nodes. An
 * unresolved static part folds to a 0 placeholder - by the converged pass it
 * has either settled or been reported.
 */
export function collectDebugRecord(
	content: DbgTrace | DbgAssert,
	statement: Statement,
	env: EvalEnv,
	location: bigint,
	moduleId: string,
	channel: string,
): PendingDebugRecord {
	const keyword = content.keywordToken;
	const file = keyword.origin ?? moduleId;
	// The directive as written: keyword through end of line, in the keyword's
	// file (a macro-body directive slices the macro source - param names and
	// all, which is the honest rendition of what fires). The newline token's
	// leading trivia start trims a trailing comment when the lexer attached
	// one there.
	const newline = statement.newline;
	const end = newline
		? (newline.before?.[0]?.start ?? newline.start)
		: keyword.end;

	const items: DebugItem[] = [];
	let expr: DebugExpr | undefined;
	for (const [index, [expression]] of content.list.entries()) {
		if (content.type === "dbgassert" && index === 0) {
			expr = foldDebugExpr(expression, env);
			continue;
		}
		const item = foldDebugItem(expression, env);
		if (item !== undefined) items.push(item);
	}

	return {
		address: location,
		kind: content.type === "dbgtrace" ? "trace" : "assert",
		...(expr !== undefined && { expr }),
		items,
		file,
		channel,
		start: keyword.start,
		end: Math.max(end, keyword.end),
	};
}

/** Resolve pending records' spans to file/line/text via the source files,
 *  deduplicating paths and channel names into the shared tables. */
export function finalizeDebugInfo(
	pending: readonly PendingDebugRecord[],
	sourceFiles: ReadonlyMap<string, SourceFile>,
): DebugInfo {
	const files = makeTable();
	const channels = makeTable();
	const records = pending.map((record) => {
		const sourceFile = sourceFiles.get(record.file);
		return {
			address: Number(record.address),
			kind: record.kind,
			...(record.expr !== undefined && { expr: record.expr }),
			items: record.items,
			file: files.indexOf(sourceFile?.shortName ?? record.file),
			...(record.channel !== "" && {
				channel: channels.indexOf(record.channel),
			}),
			line: sourceFile?.getLocation(record.start, record.end).startLine ?? 0,
			text: (
				sourceFile?.source.slice(record.start, record.end) ?? ""
			).trimEnd(),
		};
	});
	return {
		version: 1,
		files: files.entries,
		channels: channels.entries,
		records,
	};
}

/**
 * Fold one debug item: a literal string passes through, `.dump(addr, size)`
 * is legal here (and only here), anything else folds as an expression.
 */
function foldDebugItem(expr: Expression, env: EvalEnv): DebugItem | undefined {
	const inner = unwrapGroups(expr);
	if (inner.type === "builtin-call" && inner.nameToken.type === "dump") {
		if (inner.args.length !== 2) {
			env.report(
				Codes.BuiltinArity,
				"`.dump` takes 2 arguments (address, size)",
				getExpressionLocation(inner),
				inner.nameToken.origin,
			);
			return undefined;
		}
		return [
			"dump",
			foldDebugExpr(inner.args[0]!, env),
			foldDebugExpr(inner.args[1]!, env),
		];
	}

	if (!containsRuntime(expr)) {
		const value = evaluate(expr, env);
		if (value === undefined) return 0; // unresolved; strict-reported
		if (typeof value === "string") return value;
		if (typeof value === "bigint") return constant(value);
		if (typeof value === "object" && value.type === "address") {
			return constant(value.base);
		}
		env.report(
			Codes.DebugItemType,
			"A debug item must be an integer or a string",
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}

	return foldDebugExpr(expr, env);
}

/**
 * Fold a numeric debug expression: evaluate every runtime-free subtree,
 * build residual nodes around the runtime terms. Returns a 0 placeholder on
 * error or unresolved (the diagnostic, if any, has been reported).
 */
function foldDebugExpr(expr: Expression, env: EvalEnv): DebugExpr {
	if (!containsRuntime(expr)) {
		const value = evaluate(expr, env);
		if (value === undefined) return 0; // unresolved; strict-reported
		// An address lowers to its base: `.peek(label)` reads the place.
		if (typeof value === "object" && value.type === "address") {
			return constant(value.base);
		}
		if (typeof value !== "bigint") {
			env.report(
				Codes.ExpectedNumber,
				"Expected an integer in a debug expression",
				getExpressionLocation(expr),
				getExpressionOrigin(expr),
			);
			return 0;
		}
		return constant(value);
	}

	switch (expr.type) {
		case "grouped-expression":
			return foldDebugExpr(expr.expression, env);
		case "prefix-expression": {
			const operand = foldDebugExpr(expr.expression, env);
			switch (expr.operator.type) {
				case "+":
					return operand;
				case "-":
					return ["neg", operand];
				case "<":
					return ["lo", operand];
				case ">":
					return ["hi", operand];
				case "!":
					return ["not", operand];
				case "~":
					return ["cpl", operand];
			}
			break;
		}
		case "infix-expression":
			return [
				expr.operator.type,
				foldDebugExpr(expr.left, env),
				foldDebugExpr(expr.right, env),
			];
		case "conditional-expression":
			// Runtime-conditional: both branches fold (either may run); the
			// emulator's evaluator takes only the chosen one, lazily.
			return [
				"?",
				foldDebugExpr(expr.condition, env),
				foldDebugExpr(expr.thenExpression, env),
				foldDebugExpr(expr.elseExpression, env),
			];
		case "register-expression":
			return [expr.token.text.toLowerCase()];
		case "cpu-expression": {
			const name = expr.member.text.toLowerCase();
			if (CPU_KEYS.has(name)) return [name];
			const condition = CPU_CONDITIONS[name];
			if (condition) return condition;
			env.report(
				Codes.UnknownCpuKey,
				`Unknown CPU key "${expr.member.text}" - a register (a/x/y/s/p/pc), ` +
					`a flag (n/z/c/v/d/i/b), or a condition (eq/ne/cs/cc/mi/pl/vs/vc)`,
				getExpressionLocation(expr),
				expr.cpuToken.origin,
			);
			return 0;
		}
		case "builtin-call": {
			const name = expr.nameToken.type;
			if (name === "peek" || name === "dpeek") {
				if (expr.args.length !== 1) {
					env.report(
						Codes.BuiltinArity,
						`\`.${name}\` takes 1 argument, got ${expr.args.length}`,
						getExpressionLocation(expr),
						expr.nameToken.origin,
					);
					return 0;
				}
				return [name, foldDebugExpr(expr.args[0]!, env)];
			}
			if (name === "dump") {
				env.report(
					Codes.DumpPosition,
					"`.dump` is a whole trace item, not a value - it can't appear inside an expression",
					getExpressionLocation(expr),
					expr.nameToken.origin,
				);
				return 0;
			}
			break;
		}
	}

	// A runtime term buried in a construct folding can't see through (an
	// expression-macro call's arguments, a dictionary, an operand builtin).
	env.report(
		Codes.RuntimeInStaticConstruct,
		"Runtime terms can only appear under operators, `.peek`/`.dpeek`, and grouping - not inside calls or other constructs",
		getExpressionLocation(expr),
		getExpressionOrigin(expr),
	);
	return 0;
}

// Registers and flags share one flat key set; each serializes as its own
// zero-arg operator. `b` is the CPU's internal B latch (the value a pushed
// status byte would carry), not a real register bit.
const CPU_KEYS: ReadonlySet<string> = new Set(
	["a", "x", "y", "s", "p", "pc"].concat(["n", "z", "c", "v", "d", "i", "b"]),
);

// Branch-mnemonic condition codes, folded as flag aliases (`.cpu::eq` is
// what BEQ would take) - pure sugar over the flag operators, so the runtime
// evaluator never sees them.
const CPU_CONDITIONS: Record<string, DebugExpr> = {
	eq: ["z"],
	ne: ["not", ["z"]],
	cs: ["c"],
	cc: ["not", ["c"]],
	mi: ["n"],
	pl: ["not", ["n"]],
	vs: ["v"],
	vc: ["not", ["v"]],
};

/** A folded constant: exact as a JSON number, or a decimal-string node. */
function constant(value: bigint): DebugExpr {
	if (
		value >= BigInt(Number.MIN_SAFE_INTEGER) &&
		value <= BigInt(Number.MAX_SAFE_INTEGER)
	) {
		return Number(value);
	}
	return ["num", value.toString()];
}

function unwrapGroups(expr: Expression): Expression {
	while (expr.type === "grouped-expression") expr = expr.expression;
	return expr;
}

/** Does the expression contain a runtime term (register, `.cpu::`, memory)? */
function containsRuntime(expr: Expression): boolean {
	switch (expr.type) {
		case "cpu-expression":
		case "register-expression":
			return true;
		case "builtin-call":
			return (
				expr.nameToken.type === "peek" ||
				expr.nameToken.type === "dpeek" ||
				expr.nameToken.type === "dump" ||
				expr.args.some(containsRuntime)
			);
		case "grouped-expression":
		case "prefix-expression":
			return containsRuntime(expr.expression);
		case "infix-expression":
			return containsRuntime(expr.left) || containsRuntime(expr.right);
		case "conditional-expression":
			return (
				containsRuntime(expr.condition) ||
				containsRuntime(expr.thenExpression) ||
				containsRuntime(expr.elseExpression)
			);
		case "member-expression":
			return containsRuntime(expr.object);
		case "call-expression":
			return containsRuntime(expr.callee) || expr.args.some(containsRuntime);
		case "dict-literal":
			return expr.entries.some((entry) => containsRuntime(entry.value));
		case "list-literal":
			return expr.items.some(([item]) => containsRuntime(item));
		case "index-expression":
			return containsRuntime(expr.object) || containsRuntime(expr.index);
		case "operand-literal":
			return (
				expr.operand.type !== "accumulator-operand" &&
				expr.operand.type !== "register-operand" &&
				containsRuntime(expr.operand.expression)
			);
		default:
			return false;
	}
}
