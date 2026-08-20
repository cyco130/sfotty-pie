import { Codes } from "./codes.ts";
import { bindArguments } from "./signature.ts";
import { SIGNATURES } from "./signatures.ts";
import { evaluate, isBlankArgument, type EvalEnv } from "./evaluate.ts";
import type { Value } from "./value.ts";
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
	/** The segment the directive sits in - which output root it belongs
	 * to is decided at render. */
	segment: string;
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
	const ctx: FoldContext = { env };
	for (const [index, [expression]] of content.list.entries()) {
		if (content.type === "dbgassert" && index === 0) {
			expr = foldDebugExpr(expression, ctx);
			continue;
		}
		const item = foldDebugItem(expression, ctx);
		if (item !== undefined) items.push(item);
	}

	return {
		address: location,
		segment,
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
 * Fold one debug item: a literal string passes through, `.dump(addr[, size])`
 * and `.dump_text(addr[, size])` (the bytes as a hex block / as a quoted
 * string) are legal here (and only here) - the size defaults to the address's own
 * (`.sizeof(addr)`: a `size:` attribute, a label's auto-run size, a
 * segment's `::run`) when the address is static and sized - anything else
 * folds as an expression.
 */
function foldDebugItem(
	expr: Expression,
	ctx: FoldContext,
): DebugItem | undefined {
	const { env } = ctx;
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
			`\`.${kind}\``,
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
					"`.dump_text` `until:` is the terminator byte value (0..255), not an address",
					getExpressionLocation(untilExpr),
					getExpressionOrigin(untilExpr),
				);
				return undefined;
			}
			until = constant(value);
		}
		let size: DebugExpr;
		if (sizeExpr !== undefined) {
			const sizeValue = containsRuntime(sizeExpr, ctx)
				? undefined
				: evaluate(sizeExpr, env);
			if (
				sizeValue !== undefined &&
				typeof sizeValue === "object" &&
				sizeValue.type === "null"
			) {
				if (until === undefined) {
					env.report(
						Codes.DumpSize,
						`\`.${kind}\` needs a size - \`.null\` (unbounded) is only allowed with \`until:\``,
						getExpressionLocation(sizeExpr),
						getExpressionOrigin(sizeExpr),
					);
					return undefined;
				}
				size = -1;
			} else {
				size = foldDebugExpr(sizeExpr, ctx);
			}
		} else {
			// No size: the address's own, when it is static and has one.
			const value = containsRuntime(addressExpr, ctx)
				? undefined
				: evaluate(addressExpr, env);
			if (value === undefined && !containsRuntime(addressExpr, ctx)) {
				return undefined; // unresolved; strict-reported
			}
			const address =
				typeof value === "object" && value.type === "address"
					? value
					: undefined;
			if (address === undefined || address.size === null) {
				env.report(
					Codes.DumpSize,
					value === undefined
						? `\`.${kind}\` needs a size for a run-time address - \`.${kind}(addr, count)\``
						: `\`.${kind}\` needs a size: the address has none - \`.${kind}(addr, count)\`, or an address with \`size:\` / a label's run`,
					getExpressionLocation(addressExpr),
					getExpressionOrigin(addressExpr),
				);
				return undefined;
			}
			size = constant(address.size);
		}
		const item: DebugOp = [kind, foldDebugExpr(addressExpr, ctx), size];
		if (until !== undefined) item.push(until);
		return item;
	}

	if (!containsRuntime(expr, ctx)) {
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

	return foldDebugExpr(expr, ctx);
}

/**
 * The folding context: the evaluation env for static subtrees, and - inside
 * an inlined expression-macro application - the parameters bound to their
 * argument expressions (each with the context it was written in), so a
 * body's `x + .cpu::x` folds with the caller's argument tree in `x`'s place.
 */
interface FoldContext {
	env: EvalEnv;
	params?: ReadonlyMap<string, { expr: Expression; ctx: FoldContext }>;
	depth?: number;
}

/**
 * Fold a numeric debug expression: evaluate every runtime-free subtree,
 * build residual nodes around the runtime terms. Returns a 0 placeholder on
 * error or unresolved (the diagnostic, if any, has been reported).
 */
function foldDebugExpr(expr: Expression, ctx: FoldContext): DebugExpr {
	const { env } = ctx;
	if (!containsRuntime(expr, ctx)) {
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
		// A bound parameter: the caller's argument, folded where it was
		// written (only runtime-carrying ones get here - static ones took the
		// evaluate path above through the env's binding).
		case "identifier": {
			const bound = expr.origin === undefined && ctx.params?.get(expr.text);
			if (bound) return foldDebugExpr(bound.expr, bound.ctx);
			break;
		}
		case "call-expression":
			return foldApplication(expr, ctx);
		case "grouped-expression":
			return foldDebugExpr(expr.expression, ctx);
		case "prefix-expression": {
			const operand = foldDebugExpr(expr.expression, ctx);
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
			// `+&`/`-&` wrap within an *address's* width; a run-time term is a
			// plain number, so the form has nothing to wrap in.
			if (expr.operator.type === "+&" || expr.operator.type === "-&") {
				env.report(
					Codes.WrapRequiresAddress,
					`\`${expr.operator.type}\` wraps an address within its width - a run-time term has none`,
					getExpressionLocation(expr),
					getExpressionOrigin(expr),
				);
				return 0;
			}
			return [
				expr.operator.type,
				foldDebugExpr(expr.left, ctx),
				foldDebugExpr(expr.right, ctx),
			];
		case "conditional-expression": {
			// A static condition selects at fold time - only the taken branch
			// folds, as it would evaluate (a helper can dispatch on an operand's
			// shape and read `.dpeek(.operand_value(op))` in one branch only).
			// A runtime condition: both branches fold (either may run); the
			// emulator's evaluator takes only the chosen one, lazily.
			if (!containsRuntime(expr.condition, ctx)) {
				const condition = evaluate(expr.condition, env);
				if (condition === undefined) return 0;
				if (typeof condition !== "bigint") {
					env.report(
						Codes.IfConditionType,
						"A condition must be an integer",
						getExpressionLocation(expr.condition),
						getExpressionOrigin(expr.condition),
					);
					return 0;
				}
				return foldDebugExpr(
					condition !== 0n ? expr.thenExpression : expr.elseExpression,
					ctx,
				);
			}
			return [
				"?",
				foldDebugExpr(expr.condition, ctx),
				foldDebugExpr(expr.thenExpression, ctx),
				foldDebugExpr(expr.elseExpression, ctx),
			];
		}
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
				return [name, foldDebugExpr(expr.args[0]!, ctx)];
			}
			if (name === "dump" || name === "dump_text") {
				env.report(
					Codes.DumpPosition,
					`\`.${name}\` is a whole trace item, not a value - it can't appear inside an expression`,
					getExpressionLocation(expr),
					expr.nameToken.origin,
				);
				return 0;
			}
			break;
		}
	}

	// A runtime term buried in a construct folding can't see through (a
	// dictionary, an operand builtin, a builtin's argument).
	env.report(
		Codes.RuntimeInStaticConstruct,
		"Runtime terms can only appear under operators, `.peek`/`.dpeek`, grouping, and expression-macro applications - not inside other constructs",
		getExpressionLocation(expr),
		getExpressionOrigin(expr),
	);
	return 0;
}

const MAX_INLINE_DEPTH = 64;

/**
 * An expression-macro application in a debug expression is *inlined*: the
 * body folds with each parameter bound to its argument expression (folded
 * in the caller's context, so runtime terms in arguments pass through) -
 * which lets a body carry runtime terms of its own (`ea_x(b) = b + .cpu::x`).
 * Static parts of the body still evaluate through an env that binds the
 * parameters to their argument *values*, exactly like an ordinary
 * application; defaults fill in from the definition.
 */
function foldApplication(
	expr: Extract<Expression, { type: "call-expression" }>,
	ctx: FoldContext,
): DebugExpr {
	const { env } = ctx;
	const fn = evaluate(expr.callee, env);
	if (fn === undefined) return 0; // unresolved; strict-reported
	if (typeof fn !== "object" || fn.type !== "function") {
		env.report(
			Codes.NotAFunction,
			"The expression is not a function",
			getExpressionLocation(expr.callee),
			getExpressionOrigin(expr.callee),
		);
		return 0;
	}
	if (fn.builtin !== undefined) {
		// A builtin through a value has no body to inline; with static
		// arguments the whole call folded to a constant before reaching
		// here, so what's left has run-time terms it can't take.
		env.report(
			Codes.RuntimeInStaticConstruct,
			`\`.${fn.builtin}\` applied through a value can't take run-time arguments`,
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return 0;
	}
	const depth = (ctx.depth ?? 0) + 1;
	if (depth > MAX_INLINE_DEPTH) {
		env.report(
			Codes.ApplicationTooDeep,
			"Expression-macro application nests too deeply",
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return 0;
	}
	// Bind like a plain application (the shared binder: positionals, then
	// keywords by name), but to argument *expressions*.
	if (expr.args.some((arg) => arg.type === "spread-expression")) {
		env.report(
			Codes.SpreadPosition,
			"A spread argument can't be inlined into a debug expression - spell the arguments out",
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return 0;
	}
	const provided = bindArguments(
		fn.params.map((name, i) => ({
			name,
			hasDefault: fn.defaults[i] !== undefined,
			keywordOnly: fn.keywordOnly[i] === true,
			spread: fn.spread[i] === true,
		})),
		expr.args.map((arg, i) => ({
			value: arg,
			name: expr.argNames?.[i] ?? undefined,
			span: getExpressionLocation(arg),
		})),
		"The expression macro",
		getExpressionLocation(expr),
		(code, message, span) =>
			env.report(code, message, span, getExpressionOrigin(expr)),
		// The rest parameter: a list literal of the overflow expressions.
		(items): Expression => {
			const at = getExpressionLocation(expr);
			const token = {
				start: at[0],
				end: at[1],
				origin: getExpressionOrigin(expr),
			};
			return {
				type: "list-literal",
				openingBraceToken: { ...token, type: "{", text: "{" },
				items: items.map((item) => [item, undefined]),
				closingBraceToken: { ...token, type: "}", text: "}" },
			} as Expression;
		},
		isBlankArgument,
	);
	if (!provided) return 0;
	// The body's context: params bound to argument expressions (in the
	// caller's context) or defaults (in the body's own), and a static env
	// that resolves params to their values and everything else in the
	// writing module - the same lexical rule as a plain application.
	const bodyCtx: FoldContext = { env, depth };
	const params = new Map<string, { expr: Expression; ctx: FoldContext }>();
	fn.params.forEach((param, i) => {
		const arg = provided[i];
		if (arg) params.set(param, { expr: arg, ctx });
		else if (fn.defaults[i]) {
			params.set(param, { expr: fn.defaults[i]!, ctx: bodyCtx });
		}
	});
	const staticValues = new Map<string, Value | undefined>();
	const bodyEnv: EvalEnv = {
		...env,
		resolve: (name, origin, span) => {
			if (origin === undefined && params.has(name)) {
				if (!staticValues.has(name)) {
					const bound = params.get(name)!;
					staticValues.set(name, evaluate(bound.expr, bound.ctx.env));
				}
				return staticValues.get(name);
			}
			return env.resolve(name, origin ?? fn.moduleId, span);
		},
		moduleId: fn.moduleId,
	};
	bodyCtx.env = bodyEnv;
	bodyCtx.params = params;
	return foldDebugExpr(fn.body, bodyCtx);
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

/** Does the expression contain a runtime term (register, `.cpu::`, memory) -
 * directly, through a bound parameter's argument, or through an
 * expression-macro application whose body or arguments carry one? */
function containsRuntime(expr: Expression, ctx: FoldContext): boolean {
	const inner = (e: Expression) => containsRuntime(e, ctx);
	switch (expr.type) {
		case "cpu-expression":
		case "register-expression":
			return true;
		case "identifier": {
			const bound = expr.origin === undefined && ctx.params?.get(expr.text);
			return bound ? containsRuntime(bound.expr, bound.ctx) : false;
		}
		case "call-expression": {
			if (expr.args.some(inner)) return true;
			// A peek at the callee: the fold proper reports.
			const fn = evaluate(expr.callee, {
				...ctx.env,
				report: () => {},
				strict: false,
			});
			if (
				typeof fn !== "object" ||
				fn === null ||
				fn.type !== "function" ||
				fn.builtin !== undefined
			) {
				return false;
			}
			// The body's own runtime terms (a bare param there is covered by
			// the arguments check above).
			return (
				(ctx.depth ?? 0) < MAX_INLINE_DEPTH &&
				containsRuntime(fn.body, { env: ctx.env, depth: (ctx.depth ?? 0) + 1 })
			);
		}
		case "builtin-call":
			return (
				expr.nameToken.type === "peek" ||
				expr.nameToken.type === "dpeek" ||
				expr.nameToken.type === "dump" ||
				expr.nameToken.type === "dump_text" ||
				expr.args.some(inner)
			);
		case "grouped-expression":
		case "prefix-expression":
			return inner(expr.expression);
		case "infix-expression":
			return inner(expr.left) || inner(expr.right);
		case "conditional-expression":
			return (
				inner(expr.condition) ||
				inner(expr.thenExpression) ||
				inner(expr.elseExpression)
			);
		case "member-expression":
			return inner(expr.object);
		case "dict-literal":
			return expr.entries.some((entry) => inner(entry.value));
		case "list-literal":
			return expr.items.some(([item]) => inner(item));
		case "index-expression":
			return inner(expr.object) || inner(expr.index);
		case "operand-literal":
			return (
				expr.operand.type !== "accumulator-operand" &&
				expr.operand.type !== "register-operand" &&
				inner(expr.operand.expression)
			);
		default:
			return false;
	}
}
