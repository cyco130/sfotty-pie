import { Codes } from "./codes.ts";
import { bindArguments } from "./signature.ts";
import { SIGNATURES } from "./signatures.ts";
import {
	aKind,
	evaluate,
	isBlankArgument,
	isRuntimeValue,
	runtimeConstant,
	runtimeOperand,
	type EvalEnv,
} from "./evaluate.ts";
import type { Value } from "./value.ts";
import {
	getExpressionLocation,
	getExpressionOrigin,
	type RtAssert,
	type RtTrace,
	type Expression,
	type Statement,
} from "./parser.ts";
import type { SourceFile } from "./source-file.ts";

/**
 * The debug-info sidecar (`<artifact>.debug.json`): runtime debug records the
 * emulator fires at the committed opcode fetch of each record's address.
 *
 * Every static subexpression is folded at assembly time (the evaluator
 * builds run-time values as trees - see `RuntimeValue`), so what remains is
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
	/** `mark`: a `.rtmark` - the host stores `expr`'s value under `id`
	 * when execution passes; `["mark", id]` reads it. */
	kind: "trace" | "assert" | "mark";
	/** The assert condition, or the mark's captured expression. */
	expr?: DebugExpr;
	/** The mark's identity (its symbol key). */
	id?: string;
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
	/** The segment the directive sits in - which output root it belongs
	 * to is decided at render. */
	segment: string;
	kind: "trace" | "assert" | "mark";
	id?: string;
	expr?: DebugExpr;
	items: DebugItem[];
	file: string;
	/** The ambient channel name; "" = unnamed. */
	channel: string;
	start: number;
	end: number;
}

/**
 * Fold a `.rttrace`/`.rtassert` into a pending record at `location`.
 * Static subexpressions evaluate through `env` (strict, so undefined symbols
 * report like anywhere else); runtime terms become residual nodes. An
 * unresolved static part folds to a 0 placeholder - by the converged pass it
 * has either settled or been reported.
 */
export function collectDebugRecord(
	content: RtTrace | RtAssert,
	statement: Statement,
	env: EvalEnv,
	location: bigint,
	moduleId: string,
	channel: string,
	segment: string,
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
		if (content.type === "rtassert" && index === 0) {
			expr = foldDebugExpr(expression, env);
			continue;
		}
		const item = foldDebugItem(expression, env);
		if (item !== undefined) items.push(item);
	}
	// An assert with nothing to say announces what it wanted: spasm knows
	// the condition's shape, the host only its value.
	if (content.type === "rtassert" && items.length === 0 && content.list[0]) {
		items.push(...defaultAssertItems(content.list[0][0], env));
	}

	return {
		address: location,
		segment,
		kind: content.type === "rttrace" ? "trace" : "assert",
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
			...(record.id !== undefined && { id: record.id }),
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
 * Fold one debug item: a literal string passes through; `.rt::dump(addr[, size])`
 * and `.rt::dump_text(addr[, size])` (the bytes as a hex block / as a quoted
 * string) are legal here (and only here) - the size defaults to the
 * address's own (`.sizeof(addr)`: a `size:` attribute, a label's auto-run
 * size, a segment's `::run`) when the address is static and sized; anything
 * else evaluates like any expression, a run-time value contributing its
 * tree.
 */
function foldDebugItem(expr: Expression, env: EvalEnv): DebugItem | undefined {
	const inner = unwrapGroups(expr);
	if (
		inner.type === "builtin-call" &&
		(inner.nameToken.type === "dump" || inner.nameToken.type === "dump_text")
	) {
		const kind = inner.nameToken.type;
		// Arguments by the registry signature: `address`, `size`, and for
		// `.dump_text` the keyword-only `until:` (a terminator byte). Bound
		// here rather than by the generic keyword normalization, which
		// doesn't run for whole-item forms.
		const spec = SIGNATURES.get(kind)!;
		const bound = bindArguments(
			spec.params.map((p) => ({
				name: p.name,
				hasDefault: p.default !== undefined,
				keywordOnly: p.keywordOnly === true,
			})),
			inner.args.map((arg, i) => ({
				value: arg,
				name: inner.argNames[i] ?? undefined,
				span: getExpressionLocation(arg),
			})),
			`\`.rt::${kind}\``,
			getExpressionLocation(inner),
			(code, message, span) =>
				env.report(code, message, span, inner.nameToken.origin),
			undefined,
			isBlankArgument,
		);
		if (!bound) return undefined;
		const addressExpr = bound[0]!;
		const sizeExpr = bound[1];
		const untilExpr = kind === "dump_text" ? bound[2] : undefined;
		// `until:` - a byte value the text stops before; with it, `size:
		// .null` means unbounded (the runtime caps it).
		let until: DebugExpr | undefined;
		if (untilExpr !== undefined) {
			const value = evaluate(untilExpr, env);
			if (value === undefined) return undefined;
			if (typeof value !== "bigint" || value < 0n || value > 255n) {
				env.report(
					Codes.DumpSize,
					"`.rt::dump_text` `until:` is the terminator byte value (0..255), not an address",
					getExpressionLocation(untilExpr),
					getExpressionOrigin(untilExpr),
				);
				return undefined;
			}
			until = runtimeConstant(value);
		}
		const addressValue = evaluate(addressExpr, env);
		if (addressValue === undefined) return undefined; // strict-reported
		let size: DebugExpr;
		if (sizeExpr !== undefined) {
			const sizeValue = evaluate(sizeExpr, env);
			if (sizeValue === undefined) return undefined;
			if (typeof sizeValue === "object" && sizeValue.type === "null") {
				if (until === undefined) {
					env.report(
						Codes.DumpSize,
						`\`.rt::${kind}\` needs a size - \`.null\` (unbounded) is only allowed with \`until:\``,
						getExpressionLocation(sizeExpr),
						getExpressionOrigin(sizeExpr),
					);
					return undefined;
				}
				size = -1;
			} else {
				const tree = runtimeOperand(sizeValue, sizeExpr, env);
				if (tree === undefined) return undefined;
				size = tree;
			}
		} else {
			// No size: the address's own, when it is static and has one.
			const address =
				typeof addressValue === "object" && addressValue.type === "address"
					? addressValue
					: undefined;
			if (address === undefined || address.size === null) {
				env.report(
					Codes.DumpSize,
					isRuntimeValue(addressValue)
						? `\`.rt::${kind}\` needs a size for a run-time address - \`.rt::${kind}(addr, count)\``
						: `\`.rt::${kind}\` needs a size: the address has none - \`.rt::${kind}(addr, count)\`, or an address with \`size:\` / a label's run`,
					getExpressionLocation(addressExpr),
					getExpressionOrigin(addressExpr),
				);
				return undefined;
			}
			size = runtimeConstant(address.size);
		}
		const address = runtimeOperand(addressValue, addressExpr, env);
		if (address === undefined) return undefined;
		const item: DebugOp = [kind, address, size];
		if (until !== undefined) item.push(until);
		return item;
	}

	const value = evaluate(expr, env);
	if (value === undefined) return 0; // unresolved; strict-reported
	if (typeof value === "string") return value;
	if (typeof value === "bigint") return runtimeConstant(value);
	if (typeof value === "object" && value.type === "address") {
		return runtimeConstant(value.base);
	}
	if (isRuntimeValue(value)) return value.tree;
	env.report(
		Codes.DebugItemType,
		`A debug item must be an integer or a string, not ${aKind(value)}`,
		getExpressionLocation(expr),
		getExpressionOrigin(expr),
	);
	return undefined;
}

/**
 * Fold a numeric debug expression: evaluate it - a static expression is a
 * constant, one with run-time terms is its tree (the evaluator builds it).
 * Returns a 0 placeholder on error or unresolved (the diagnostic, if any,
 * has been reported).
 */
export function foldDebugExpr(expr: Expression, env: EvalEnv): DebugExpr {
	const value = evaluate(expr, env);
	if (value === undefined) return 0; // unresolved; strict-reported
	return runtimeOperand(value, expr, env) ?? 0;
}

/**
 * The announcement of a `.rtassert` written without items, from the
 * condition's shape: a flag or branch condition says which flag must be
 * set or clear (`.rt::cs` -> "`.rt::c` must be set"), a register that it
 * must be non-zero, a comparison names its sides as written and shows the
 * run-time side's value ("`.a` must be `5`, it is " + the value), anything
 * else falls back to "`<condition>` must hold". Text the host prints as is;
 * the value is a run-time item it evaluates.
 */
function defaultAssertItems(condition: Expression, env: EvalEnv): DebugItem[] {
	const written = (e: Expression): string | undefined => {
		if (e.type === "value-literal") return undefined;
		const source = env.sourceOf?.(getExpressionOrigin(e) ?? env.moduleId ?? "");
		if (source === undefined) return undefined;
		const [start, end] = getExpressionLocation(e);
		return source.slice(start, end);
	};
	const shown = (e: Expression, value: Value | undefined): string => {
		const text = written(e);
		if (text !== undefined) return `\`${text}\``;
		if (typeof value === "bigint") return `\`${value}\``;
		if (typeof value === "object" && value?.type === "address") {
			return `\`$${value.base.toString(16).toUpperCase()}\``;
		}
		return "the value";
	};
	const flag = (name: string, set: boolean): DebugItem[] => [
		`\`.rt::${name}\` must be ${set ? "set" : "clear"}`,
	];
	const cpuItems = (
		e: Expression,
		positive: boolean,
	): DebugItem[] | undefined => {
		if (e.type !== "rt-expression") return undefined;
		const name = e.member.text.toLowerCase();
		const condition = CPU_CONDITION_FLAGS[name];
		if (condition) return flag(condition.flag, condition.set === positive);
		if (CPU_FLAGS.has(name)) return flag(name, positive);
		return [
			`\`${written(e) ?? `.rt::${name}`}\` must be ${positive ? "non-zero" : "zero"}`,
		];
	};
	const expr = unwrapGroups(condition);
	const direct = cpuItems(expr, true);
	if (direct) return direct;
	if (expr.type === "prefix-expression" && expr.operator.type === "!") {
		const inner = unwrapGroups(expr.expression);
		const negated = cpuItems(inner, false);
		if (negated) return negated;
		return [`\`${written(inner) ?? "the condition"}\` must not hold`];
	}
	if (
		expr.type === "infix-expression" &&
		expr.operator.type in COMPARISON_VERBS
	) {
		const op = expr.operator.type as keyof typeof COMPARISON_VERBS;
		const lv = evaluate(expr.left, env);
		const rv = evaluate(expr.right, env);
		// The run-time side is the subject; a static left side swaps the
		// verb so the sentence still reads left to right.
		const swap = !isRuntimeValue(lv) && isRuntimeValue(rv);
		const [subjectExpr, subjectValue, otherExpr, otherValue] = swap
			? [expr.right, rv, expr.left, lv]
			: [expr.left, lv, expr.right, rv];
		const verb = swap
			? COMPARISON_VERBS[op].swapped
			: COMPARISON_VERBS[op].verb;
		const items: DebugItem[] = [
			`${shown(subjectExpr, subjectValue)} must ${verb} ${shown(otherExpr, otherValue)}, it is `,
		];
		const subjectTree =
			subjectValue === undefined
				? undefined
				: runtimeOperand(subjectValue, subjectExpr, env);
		if (subjectTree !== undefined) items.push(subjectTree);
		if (isRuntimeValue(otherValue) && otherValue !== undefined) {
			const otherTree = runtimeOperand(otherValue, otherExpr, env);
			if (otherTree !== undefined)
				items.push(` (${shown(otherExpr, otherValue)} is `, otherTree, ")");
		}
		return items;
	}
	return [`\`${written(expr) ?? "the condition"}\` must hold`];
}

const CPU_FLAGS: ReadonlySet<string> = new Set([
	"c",
	"z",
	"n",
	"v",
	"d",
	"i",
	"b",
]);
const CPU_CONDITION_FLAGS: Record<string, { flag: string; set: boolean }> = {
	eq: { flag: "z", set: true },
	ne: { flag: "z", set: false },
	cs: { flag: "c", set: true },
	cc: { flag: "c", set: false },
	mi: { flag: "n", set: true },
	pl: { flag: "n", set: false },
	vs: { flag: "v", set: true },
	vc: { flag: "v", set: false },
};
const COMPARISON_VERBS = {
	"=": { verb: "be", swapped: "be" },
	"!=": { verb: "not be", swapped: "not be" },
	"<": { verb: "be below", swapped: "be above" },
	"<=": { verb: "be at most", swapped: "be at least" },
	">": { verb: "be above", swapped: "be below" },
	">=": { verb: "be at least", swapped: "be at most" },
} as const;

function unwrapGroups(expr: Expression): Expression {
	while (expr.type === "grouped-expression") expr = expr.expression;
	return expr;
}
