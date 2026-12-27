import { Codes } from "./codes.ts";
import type { DebugExpr, DebugOp } from "./debug-info.ts";
import { bindArguments, type Actual } from "./signature.ts";
import { SIGNATURES } from "./signatures.ts";
import type { Token } from "./lexer.ts";
import {
	getExpressionLocation,
	getExpressionOrigin,
	mixedSources,
	type BuiltinCall,
	type BuiltinName,
	type Expression,
	type InfixExpression,
	type MemberExpression,
	type MessageNote,
	type Operand,
	type PrefixExpression,
	type SegmentExpression,
	type ExpansionSite,
} from "./parser.ts";
import { SEP } from "./symbols.ts";
import { TARGETS, type ResolvedTarget } from "./target.ts";
import { encodeText, isEncoding, type Encoding } from "./text-encoding.ts";
import {
	decodeStringLiteral,
	isEqual,
	NULL,
	type AddressValue,
	type BuiltinFunctionValue,
	type DictValue,
	type FunctionValue,
	type ListValue,
	type OperandShape,
	type OperandValue,
	type RuntimeValue,
	type UniqueValue,
	type Value,
} from "./value.ts";

export interface EvalEnv {
	/**
	 * Look up a symbol; `undefined` means "not resolved (yet)". `origin`, when
	 * present, is the module the identifier lexically binds to (stamped by macro
	 * expansion); otherwise the name resolves in the containing module. `span`
	 * is the referencing token's span (a `::` path resolves per segment, each
	 * with its own token's span) - the assemble env records it for reference
	 * tracking; plain evaluation ignores it.
	 */
	resolve(
		name: string,
		origin?: string,
		span?: readonly [number, number],
	): Value | undefined;
	/** The module unstamped tokens belong to - what a `file`-less report
	 * attributes to. Optional for plain evaluation contexts. */
	moduleId?: string;
	/** Where a symbol (possibly a `SEP`-joined path) is defined, for
	 * `.error(msg, anchor)`'s definition anchoring. Optional. */
	definitionOf?: (
		name: string,
		origin?: string,
	) => { start: number; end: number; file?: string } | undefined;
	/** Inside an expression-macro application: each given parameter's
	 * argument expression at the application site, for `.error(msg, param)`
	 * to point at the caller's argument. */
	argumentSites?: ReadonlyMap<
		string,
		{ span: readonly [number, number]; file?: string }
	>;
	/** Value of `*` (the location counter), or `undefined` outside a section. */
	locationCounter: bigint | undefined;
	/** The attributes `*` inherits from the current segment (`addrspace:`,
	 * `readable:`, `writable:`). Absent = the defaults (space 0, r/w). */
	locationAttributes?: SegmentAttributes;
	/**
	 * Report a hard error (type mismatch, divide-by-zero, bad escape). `file`
	 * overrides the module the span refers into - hygiene-stamped tokens point
	 * into their defining module's source. `options.symbol` carries the
	 * qualified symbol name on symbol-related diagnostics.
	 */
	report(
		code: string,
		message: string,
		span: readonly [number, number],
		file?: string,
		options?: {
			notes?: MessageNote[];
			symbol?: string;
			warning?: boolean;
			/** The span is a deliberately chosen site (an `.error` anchor):
			 * narration must not relocate the diagnostic to the call. */
			anchored?: boolean;
			/** The expansion trail of the failing statement, for contract
			 * poisoning (see assemble's per-pass reporter). */
			trail?: readonly ExpansionSite[];
			/** A contract check's own call site, exempt from suppression. */
			contractSite?: ExpansionSite;
			/** The diagnostic carries its own complete location story:
			 * narration wrappers must not prepend hops. */
			bare?: true;
		},
	): void;
	/**
	 * When set, an unresolved symbol is reported as undefined. The assemble loop
	 * turns this on so the final (converged) pass flags genuinely-missing names,
	 * while leaving it off for plain evaluation (where unresolved just defers).
	 */
	strict?: boolean;
	/**
	 * With `strict`: whether a name that is *defined* but has no value counts
	 * as undefined (default true). Content that isn't laid out (a dead
	 * module) evaluates with this off - its labels are valueless by design,
	 * and only genuinely unknown names should report there.
	 */
	unresolvedIsError?: boolean;
	/** Whether a name is defined (structurally, any value state), for the
	 * `unresolvedIsError` distinction. Absent = unknown, treated as not. */
	isDefined?: (name: string, origin?: string) => boolean;
	/** Whether a name is bound to a value whose computation already reported
	 * an error (a function parameter given a failing argument): reading it
	 * yields unresolved *silently* - the error was the report. */
	isErrored?: (name: string, origin?: string) => boolean;
	/** The location counter at a macro expansion's call, by the expansion's
	 * id - what a `*` written in that call's arguments means. */
	anchorLocation?: (anchor: number) => bigint | undefined;
	/**
	 * Set while a contract evaluates: the proposition the expression just
	 * evaluated asserts (see `Reason`), written by the predicates, `.expect`,
	 * and the connectives - what a failed contract is reported with.
	 */
	reasonSlot?: { value: Reason | undefined; lastSubject?: string };
	/** This pass's memo of macro-argument cells (see `ArgumentExpression`):
	 * a resolved argument evaluates once per pass however many times its
	 * parameter occurs. Absent = no memo (evaluate each time). */
	argumentCells?: Map<string, Value>;
	/** A module's source text, for diagnostics that quote an expression as
	 * written (`.is_one_of`'s alternatives). */
	sourceOf?: (moduleId: string) => string | undefined;
	/** Whether the name resolves to an `.if` arm's sentinel - defined by
	 * another arm of the chain than the one taken. */
	isSentinel?: (name: string, origin?: string) => boolean;
	/**
	 * `.final(var)` support: a settable symbol's value at the *end* of the
	 * previous pass - the forward-looking read ("will any later `.set`
	 * ..."), settled by the fixpoint. `undefined` on the first pass, or for
	 * a name that isn't a variable (the hook reports).
	 */
	finalValue?: (
		name: string,
		origin: string | undefined,
		span: readonly [number, number],
	) => Value | undefined;
	/**
	 * `.weak sym` support: the symbol's value if the groups it depends on
	 * are live by other references, `.null` if not, `undefined` while
	 * unresolved - without counting as a reference that pulls. Absent where
	 * there is no layout context (reported as an error).
	 */
	weak?: (
		name: string,
		origin: string | undefined,
		span: readonly [number, number],
	) => Value | undefined;
	/** Function-application nesting depth, for the recursion cap. */
	depth?: number;
	/**
	 * The effective target (`.target::`, and the default encoding for
	 * `.encode`/`.length`, `'c'` literals, and string data). Absent = the
	 * generic target (plain evaluation contexts).
	 */
	target?: ResolvedTarget;
	/**
	 * `.segment()` support: the current segment's name at this evaluation
	 * point. Absent where there is no segment context (reported as an error).
	 */
	currentSegment?: () => string;
	/**
	 * `.segment(name)` support: a segment's declared attributes and, once
	 * rendered, where it landed. `undefined` = no such segment (reported).
	 * `load`/`run` are `undefined` while unplaced (settles), `null` when the
	 * segment is discarded (it has no address, definitely).
	 */
	segmentInfo?: (name: string) => SegmentInfo | undefined;
	/**
	 * `.rtchannel()` support: the ambient debug channel at this evaluation
	 * point. Absent where there is no collect context (reported as an error).
	 */
	currentDebugChannel?: () => string;
	/**
	 * `.pop` support: pop the module's value stack; an `undefined` result
	 * means the stack was empty (the evaluator reports it). Absent where
	 * `.pop` is banned - expression-macro bodies (pure, evaluated per
	 * application), `.if` conditions (later arms evaluate only when earlier
	 * ones fail, so the pop count would depend on arm selection), and
	 * render-time `.res` counts (the collect-time stack is gone).
	 */
	popValue?: () => { value: Value | undefined } | undefined;
}

const MAX_APPLICATION_DEPTH = 64;
const MAX_DICT_DEPTH = 16;

/**
 * Evaluate an expression. Returns `undefined` if any part is unresolved (a
 * not-yet-defined symbol) or an error made it uncomputable - callers tell the
 * two apart by whether `report` fired. Reports may fire on non-final passes;
 * the assemble loop keeps only the final settled pass's diagnostics.
 */
export function evaluate(expr: Expression, env: EvalEnv): Value | undefined {
	switch (expr.type) {
		case "decimal":
			return BigInt(expr.text.replace(/_/g, ""));
		case "hexadecimal":
			return BigInt("0x" + expr.text.slice(1).replace(/_/g, ""));
		case "binary":
			return BigInt("0b" + expr.text.slice(1).replace(/_/g, ""));
		case "string":
			return decodeStringLiteral(expr.text, (escape) =>
				env.report(
					Codes.UnknownEscape,
					`Unknown escape sequence "\\${escape}"`,
					getExpressionLocation(expr),
				),
			);
		case "character": {
			const decoded = decodeStringLiteral(expr.text, (escape) =>
				env.report(
					Codes.UnknownEscape,
					`Unknown escape sequence "\\${escape}"`,
					getExpressionLocation(expr),
				),
			);
			// A character literal is a single byte in the target encoding, so
			// multi-byte chars fail - and so does markup that encodes to zero
			// bytes (a lone `~` under "atari"), while `'{155}'` is one byte.
			const { bytes, errors } = encodeText(
				decoded,
				(env.target ?? TARGETS.generic).encoding,
			);
			for (const error of errors) {
				env.report(Codes.EncodeError, error, getExpressionLocation(expr));
			}
			if (errors.length > 0) return undefined;
			if (bytes.length !== 1) {
				env.report(
					Codes.CharacterNotSingleByte,
					"A character literal must be a single byte",
					getExpressionLocation(expr),
					getExpressionOrigin(expr),
				);
				return undefined;
			}
			return BigInt(bytes[0]!);
		}
		case "identifier": {
			const value = env.resolve(expr.text, expr.origin, [expr.start, expr.end]);
			if (
				value === undefined &&
				env.strict &&
				!env.isErrored?.(expr.text, expr.origin)
			) {
				if (env.isSentinel?.(expr.text, expr.origin)) {
					env.report(
						Codes.ArmSentinelRead,
						`"${expr.text}" is defined in another arm of an \`.if\` - not in the one taken here`,
						getExpressionLocation(expr),
						expr.origin,
						{ symbol: expr.text },
					);
				} else if (
					env.unresolvedIsError !== false ||
					!env.isDefined?.(expr.text, expr.origin)
				) {
					env.report(
						Codes.UndefinedSymbol,
						`Undefined symbol "${expr.text}"`,
						getExpressionLocation(expr),
						expr.origin,
						{ symbol: expr.text },
					);
				}
			}
			return value;
		}
		case "*": {
			// The location counter is a *place*: an unmarked, byte-sized
			// address in the current segment's space. (Internal callers thread
			// `locationCounter` as a bigint; only the language-level `*` wraps
			// it in the address type.) A `*` passed as a macro argument is the
			// counter at the call, not at the body statement it landed in.
			const counter =
				expr.anchor !== undefined
					? env.anchorLocation?.(expr.anchor)
					: env.locationCounter;
			if (counter === undefined) return undefined;
			return {
				type: "address",
				base: wrapBase(counter, addressSpace(null)),
				size: 1n,
				addrsize: null,
				addrspace: env.locationAttributes?.addrspace ?? 0n,
				readable: env.locationAttributes?.readable ?? 1,
				writable: env.locationAttributes?.writable ?? 1,
			};
		}
		case "weak-expression": {
			// The operand is a symbol path (the parser checked); resolve it
			// through the weak hook, which answers `.null` for a dead group.
			let inner = expr.expression;
			while (inner.type === "grouped-expression") inner = inner.expression;
			let name: string;
			let origin: string | undefined;
			if (inner.type === "identifier") {
				name = inner.text;
				origin = inner.origin;
			} else if (inner.type === "member-expression") {
				const path = flattenPath(inner);
				if (!path) {
					env.report(
						Codes.WeakOperand,
						"`.weak` takes a symbol name",
						getExpressionLocation(expr),
						getExpressionOrigin(expr),
					);
					return undefined;
				}
				name = [path.root.text, ...path.keys].join(SEP);
				origin = path.root.origin;
			} else {
				return undefined; // unreachable - the parser rejects
			}
			if (!env.weak) {
				env.report(
					Codes.WeakOperand,
					"`.weak` is not available here",
					getExpressionLocation(expr),
					expr.weakToken.origin,
				);
				return undefined;
			}
			return env.weak(name, origin, getExpressionLocation(inner));
		}
		case "segment-expression": {
			if (expr.argument) return segmentValue(expr, expr.argument, env);
			if (!env.currentSegment) {
				env.report(
					Codes.NoCurrentSegment,
					"`.segment()` is not available here",
					getExpressionLocation(expr),
					expr.segmentToken.origin,
				);
				return undefined;
			}
			return env.currentSegment();
		}
		case "target-expression": {
			const target = env.target ?? TARGETS.generic;
			switch (expr.member.text.toLowerCase()) {
				case "name":
					return target.name;
				case "cpu":
					return target.cpu;
				case "encoding":
					return target.encoding;
				default:
					env.report(
						Codes.UnknownTargetKey,
						`Unknown target key "${expr.member.text}" - "name", "cpu", or "encoding"`,
						getExpressionLocation(expr),
						expr.keywordToken.origin,
					);
					return undefined;
			}
		}
		case "rtchannel-expression": {
			if (!env.currentDebugChannel) {
				env.report(
					Codes.NoDebugChannel,
					"`.rtchannel()` is not available here",
					getExpressionLocation(expr),
					expr.keywordToken.origin,
				);
				return undefined;
			}
			return env.currentDebugChannel();
		}
		case "argument": {
			// A macro argument, by value: once per pass, then promoted for
			// the position it was passed to. Unresolved is not memoized (it
			// may resolve later in the pass, and a strict context must get
			// to report it).
			const memo = env.argumentCells?.get(expr.cell);
			if (memo !== undefined) return memo;
			const raw = evaluate(expr.expression, env);
			if (raw === undefined) return undefined;
			const promoted = promoteArgument(raw, expr);
			env.argumentCells?.set(expr.cell, promoted);
			return promoted;
		}
		case "operand-literal": {
			// Synthesized by macro substitution for a shaped argument in
			// expression position; a simple operand never gets here (its
			// expression splices directly).
			const operand = expr.operand;
			if (operand.type === "simple-operand") {
				return evaluate(operand.expression, env);
			}
			const shape = operandShape(operand)!;
			if (operand.type === "accumulator-operand")
				return { type: "operand", shape };
			const value = evaluate(operand.expression, env);
			if (!checkOperandValue(shape, value, operand.expression, env)) {
				return undefined;
			}
			// A memory shape's all-literal integer is a place (the writer
			// wrote an operand); an immediate's address is a number.
			const inner =
				shape === "immediate"
					? immediateValue(shape, value)
					: value === undefined
						? value
						: literalPlace(value, operand.expression);
			return { type: "operand", shape, value: inner };
		}
		case "null-literal":
			return NULL;
		case "with-expression": {
			// `Dict::(body)`: the body evaluates with the dictionary's entries
			// as its whole name space - no outer scope, no hygiene.
			const object = evaluate(expr.object, env);
			if (object === undefined) return undefined;
			if (typeof object !== "object" || object.type !== "dict") {
				env.report(
					Codes.WithRequiresDict,
					`\`::(...)\` needs a dictionary or scope on its left, not ${aKind(object)}`,
					getExpressionLocation(expr.object),
					getExpressionOrigin(expr.object),
				);
				return undefined;
			}
			const display = writtenAs(expr.object, env) ?? "the dictionary";
			const missing = new Set<string>();
			const inner: EvalEnv = {
				...env,
				resolve: (name, _origin, span) => {
					if (object.entries.has(name)) return object.entries.get(name);
					// A path's qualified spellings (`a::b` tried as one key) are
					// not members; the path indexes from its root itself.
					if (name.includes(SEP)) return undefined;
					if (!missing.has(name)) {
						missing.add(name);
						env.report(
							Codes.NoSuchMember,
							`\`${display}\` has no member "${name}" - inside \`::(...)\` every name is a member`,
							span ?? getExpressionLocation(expr.body),
							getExpressionOrigin(expr.body),
						);
					}
					return undefined;
				},
				isDefined: (name) => object.entries.has(name),
				isErrored: (name) => missing.has(name),
				isSentinel: () => false,
				argumentSites: undefined,
			};
			return evaluate(expr.body, inner);
		}
		case "builtin-reference":
			// A builtin as a value: interned per name, so identity comparisons
			// (convergence, `=`) hold across passes.
			return builtinFunction(expr.nameToken.type);
		case "spread-expression":
			env.report(
				Codes.SpreadPosition,
				"`...` spreads an argument - it can only appear as a whole argument of a call",
				getExpressionLocation(expr),
				expr.spreadToken.origin,
			);
			return undefined;
		case "value-literal":
			return expr.value;
		// Runtime terms: the emulator's business, meaningless at assembly
		// time. The `.rt*` directives never route their expressions through
		// here (they fold, see debug-info.ts), so reaching one is a staging
		// error - a runtime term outside a debug directive.
		// Lowered away by the scope passes wherever a `.scope` encloses it;
		// reaching here means it was written with nothing to step out of.
		case "outer-expression":
			env.report(
				Codes.OuterBeyondScopes,
				"`.outer::` has no enclosing `.scope` here",
				getExpressionLocation(expr),
				expr.outerToken.origin,
			);
			return undefined;
		case "rt-expression": {
			// A register, flag, or condition: a run-time value - the leaf of a
			// tree only the debug directives consume.
			const name = expr.member.text.toLowerCase();
			if (RT_KEYS.has(name)) return runtime([name]);
			const condition = RT_CONDITIONS[name];
			if (condition) return runtime(condition);
			env.report(
				Codes.UnknownRtKey,
				`Unknown run-time term "${expr.member.text}" - a register (a/x/y/s/p/pc), ` +
					`a flag (n/z/c/v/d/i/b), a condition (eq/ne/cs/cc/mi/pl/vs/vc), a counter (cycles/clocks), or byte/word/int/uint/bytes/text`,
				getExpressionLocation(expr),
				expr.rtToken.origin,
			);
			return undefined;
		}
		case "builtin-call":
			return evaluateBuiltin(expr, env);
		case "pop-expression": {
			if (!env.popValue) {
				env.report(
					Codes.PopNotAllowed,
					"`.pop` is not allowed here",
					getExpressionLocation(expr),
					expr.popToken.origin,
				);
				return undefined;
			}
			const popped = env.popValue();
			if (!popped) {
				env.report(
					Codes.PopEmpty,
					"`.pop` with nothing pushed",
					getExpressionLocation(expr),
					expr.popToken.origin,
				);
				return undefined;
			}
			return popped.value;
		}
		case "grouped-expression":
			return evaluate(expr.expression, env);
		case "prefix-expression":
			return prefix(expr, env);
		case "infix-expression":
			return infix(expr, env);
		case "conditional-expression": {
			// Lazy: only the taken branch evaluates - the untaken branch's
			// undefined symbols don't defer and its errors don't fire, which
			// is what lets a recursive expression macro bottom out. Selection
			// re-decides per pass, like `.if` arms.
			const conditionValue = evaluate(expr.condition, env);
			if (conditionValue === undefined) return undefined;
			// A run-time condition: both arms are in the tree (either may
			// run); the emulator takes only the chosen one, lazily.
			if (isRuntimeValue(conditionValue)) {
				const thenValue = evaluate(expr.thenExpression, env);
				const elseValue = evaluate(expr.elseExpression, env);
				if (thenValue === undefined || elseValue === undefined) {
					return undefined;
				}
				const thenTree = runtimeOperand(thenValue, expr.thenExpression, env);
				const elseTree = runtimeOperand(elseValue, expr.elseExpression, env);
				if (thenTree === undefined || elseTree === undefined) return undefined;
				return runtime(["?", conditionValue.tree, thenTree, elseTree]);
			}
			const condition = asNumber(conditionValue, expr.condition, env);
			if (condition === undefined) return undefined;
			// A condition selects, it doesn't assert: the taken arm's own
			// proposition is the contract reason, not the condition's claim.
			if (env.reasonSlot) env.reasonSlot.value = undefined;
			return evaluate(
				condition !== 0n ? expr.thenExpression : expr.elseExpression,
				env,
			);
		}
		case "member-expression": {
			// A path: `N::key`, chaining for nested dictionaries. The root's
			// hygiene origin applies to the whole path.
			const path = flattenPath(expr);
			if (!path) {
				// Not a name path (`E[0]::key`, `F(x)::key`): value-directed
				// access - evaluate the object, index the member key into it.
				const object = evaluate(expr.object, env);
				if (object === undefined) return undefined;
				if (typeof object !== "object" || object.type !== "dict") {
					env.report(
						Codes.ScopeResolutionOnValue,
						"`::` requires a dictionary or an imported module on its left",
						getExpressionLocation(expr),
						getExpressionOrigin(expr),
					);
					return undefined;
				}
				const key = expr.member.text;
				if (!object.entries.has(key)) {
					env.report(Codes.NoSuchDictKey, `Dictionary has no entry "${key}"`, [
						expr.member.start,
						expr.member.end,
					]);
					return undefined;
				}
				return object.entries.get(key);
			}
			return resolvePath(path, getExpressionLocation(expr), env);
		}
		case "call-expression": {
			const fn = evaluate(expr.callee, env);
			if (fn === undefined) return undefined; // unresolved; strict reported
			if (typeof fn !== "object" || fn.type !== "function") {
				env.report(
					Codes.NotAFunction,
					`${calleeName(expr.callee)} is not a function`,
					getExpressionLocation(expr.callee),
					getExpressionOrigin(expr.callee),
				);
				return undefined;
			}
			// Eager arguments, evaluated in the caller's scope; spreads expand
			// (a list's elements as positionals, a dictionary's entries as
			// keywords); keywords bind by name (the shared binder).
			const actuals = evaluateActuals(expr.args, expr.argNames, env);
			if (!actuals) return undefined;
			const result = applyFunction(
				fn,
				actuals,
				env,
				getExpressionLocation(expr),
				calleeName(expr.callee),
				getExpressionOrigin(expr) ?? env.moduleId,
			);
			// A predicate's subject is what it was applied to: the call's first
			// argument as written, not the body's parameter.
			if (env.reasonSlot?.value && expr.args[0]) {
				const subject = writtenAs(expr.args[0], env);
				if (subject !== undefined) {
					env.reasonSlot.value = { ...env.reasonSlot.value, subject };
					env.reasonSlot.lastSubject = subject;
				}
			}
			return result;
		}
		case "list-literal": {
			// Like a dictionary: an unresolved item is `undefined` inside an
			// otherwise good list - the aggregate is a value even when a child
			// isn't yet, and the fixpoint settles the entries.
			const list: ListValue = {
				type: "list",
				entries: expr.items.map(([item]) => evaluate(item, env)),
			};
			if (aggregateDepth(list) > MAX_DICT_DEPTH) {
				env.report(
					Codes.DictionaryTooDeep,
					"Aggregate nested too deeply - a cyclic definition?",
					getExpressionLocation(expr),
					getExpressionOrigin(expr),
				);
				return undefined;
			}
			return list;
		}
		case "index-expression": {
			// Computed access, dispatched by key type: a number indexes a
			// list, a string keys a dictionary (`::` stays the static-name
			// accessor). A missing key / out-of-range index is a hard error
			// either way - `.has_key` is the guard, and the lazy ternary
			// makes `.has_key(d, k) ? d[k] : .null` the optional-access idiom.
			const object = evaluate(expr.object, env);
			const index = evaluate(expr.index, env);
			if (object === undefined || index === undefined) return undefined;

			if (typeof index === "string") {
				if (typeof object !== "object" || object.type !== "dict") {
					env.report(
						Codes.IndexType,
						`A string key indexes a dictionary, not ${aKind(object)}`,
						getExpressionLocation(expr.object),
						getExpressionOrigin(expr.object),
					);
					return undefined;
				}
				if (!object.entries.has(index)) {
					env.report(
						Codes.NoSuchDictKey,
						`Dictionary has no entry "${index}"`,
						getExpressionLocation(expr.index),
						getExpressionOrigin(expr.index),
					);
					return undefined;
				}
				return object.entries.get(index);
			}

			if (typeof index !== "bigint") {
				env.report(
					Codes.IndexType,
					`An index must be an integer (list) or a string (dictionary), not ${index === undefined ? "undefined" : aKind(index)}`,
					getExpressionLocation(expr.index),
					getExpressionOrigin(expr.index),
				);
				return undefined;
			}
			const entries = listEntries(object);
			if (entries === undefined) {
				// A non-empty dict with a numeric index gets its own message.
				if (typeof object === "object" && object.type === "dict") {
					env.report(
						Codes.IndexType,
						"A dictionary indexes by string key, not by number",
						getExpressionLocation(expr.index),
						getExpressionOrigin(expr.index),
					);
					return undefined;
				}
				env.report(
					Codes.NotAList,
					`Only lists can be indexed, not ${aKind(object)}`,
					getExpressionLocation(expr.object),
					getExpressionOrigin(expr.object),
				);
				return undefined;
			}
			if (index < 0n || index >= BigInt(entries.length)) {
				env.report(
					Codes.ListIndexOutOfRange,
					`Index ${index} is out of range - the list has ${entries.length} element(s)`,
					getExpressionLocation(expr.index),
					getExpressionOrigin(expr.index),
				);
				return undefined;
			}
			return entries[Number(index)];
		}
		case "dict-literal": {
			// Entries are held inline, so an entry that doesn't resolve this pass
			// is `undefined` inside an otherwise perfectly good dictionary - the
			// parent is a value even when a child isn't yet.
			const entries = new Map<string, Value | undefined>();
			for (const entry of expr.entries) {
				const key = entry.key.text;
				if (entries.has(key)) {
					env.report(
						Codes.DuplicateDictKey,
						`Duplicate dictionary key "${key}"`,
						[entry.key.start, entry.key.end],
					);
					continue; // the first entry wins
				}
				entries.set(key, evaluate(entry.value, env));
			}
			const dict: DictValue = { type: "dict", entries };
			// A backstop for definitions that nest one level deeper every pass -
			// mutual bare references (`N = { A: M }`, `M = { B: N }`), which the
			// self-reference check can't see because neither literal names itself.
			if (aggregateDepth(dict) > MAX_DICT_DEPTH) {
				env.report(
					Codes.DictionaryTooDeep,
					"Dictionary nested too deeply - a cyclic definition?",
					getExpressionLocation(expr),
					getExpressionOrigin(expr),
				);
				return undefined;
			}
			return dict;
		}
	}
}

/**
 * Apply a function value to already-evaluated arguments - call expressions
 * and the higher-order builtins (`.map`/`.filter`/`.reduce`) both funnel
 * here. Missing trailing arguments take their defaults, evaluated through
 * the *inner* env: free names resolve in the defining module (lexical
 * hygiene), and a default may reference earlier params (bindings fill left
 * to right). `display` names the callee in diagnostics.
 */
/** An actual argument's payload for `applyFunction`: the value (possibly
 * unresolved) and where it was written. */
interface ArgumentPayload {
	value: Value | undefined;
	site?: { span: readonly [number, number]; file?: string };
	/** Evaluating the argument reported an error: the parameter binds as
	 * errored, and the body reading it stays silent. */
	errored?: true;
	/** The argument was written as all-literal text (an `.operand`
	 * parameter promotes such an integer to a place). */
	literal?: true;
	/** `_`: takes the slot, gives nothing - the parameter's default. */
	blank?: true;
}

/** `_` written as an argument. */
export function isBlankArgument(expression: Expression): boolean {
	return expression.type === "identifier" && expression.text === "_";
}

/**
 * Evaluate a call's argument expressions into actuals, expanding spreads:
 * `...list` contributes its elements as positionals, `...dict` its entries
 * as keywords (in dictionary order); a spread of anything else is an error.
 * An unresolved spread makes the whole call unresolved.
 */
function evaluateActuals(
	args: readonly Expression[],
	argNames: readonly (Token<"identifier"> | undefined)[] | undefined,
	env: EvalEnv,
): Actual<ArgumentPayload>[] | undefined {
	const actuals: Actual<ArgumentPayload>[] = [];
	for (const [i, arg] of args.entries()) {
		const span = getExpressionLocation(arg);
		const file = getExpressionOrigin(arg) ?? env.moduleId;
		if (arg.type === "spread-expression") {
			const spread = evaluate(arg.expression, env);
			if (spread === undefined) return undefined;
			const items = listEntries(spread);
			if (items !== undefined) {
				for (const item of items) {
					actuals.push({ value: { value: item, site: { span, file } }, span });
				}
				continue;
			}
			if (typeof spread === "object" && spread.type === "dict") {
				for (const [key, item] of spread.entries) {
					actuals.push({
						value: { value: item, site: { span, file } },
						name: { ...arg.spreadToken, type: "identifier", text: key },
						span,
					});
				}
				continue;
			}
			env.report(
				Codes.SpreadType,
				`\`...\` spreads a list or a dictionary, not ${aKind(spread)}`,
				span,
				file,
			);
			return undefined;
		}
		if (isBlankArgument(arg)) {
			actuals.push({
				value: { value: undefined, site: { span, file }, blank: true },
				name: argNames?.[i] ?? undefined,
				span,
			});
			continue;
		}
		// An argument that is itself a parameter of the enclosing application
		// forwards that parameter's site: `outer(v) = inner(v)` lets
		// `inner`'s `.error(msg, param)` point at what `outer`'s caller
		// wrote, the way a macro argument's anchor follows the splice chain.
		let site: { span: readonly [number, number]; file?: string } = {
			span,
			file,
		};
		if (arg.type === "identifier" && arg.origin === undefined) {
			site = env.argumentSites?.get(arg.text) ?? site;
		}
		let errored = false;
		const value = evaluate(arg, {
			...env,
			report: (code, message, reportSpan, file, options) => {
				if (!options?.warning) errored = true;
				env.report(code, message, reportSpan, file, options);
			},
		});
		actuals.push({
			value: {
				value,
				site,
				...(errored ? { errored: true as const } : {}),
				...(allLiterals(arg) ? { literal: true as const } : {}),
			},
			name: argNames?.[i] ?? undefined,
			span,
		});
	}
	return actuals;
}

/** Apply with positional values only (the list builtins' callbacks). */
function applyPositional(
	fn: FunctionValue,
	args: readonly (Value | undefined)[],
	env: EvalEnv,
	span: readonly [number, number],
	display: string,
): Value | undefined {
	return applyFunction(
		fn,
		args.map((value) => ({ value: { value }, span })),
		env,
		span,
		display,
	);
}

/**
 * Rewrite a builtin call with keyword arguments into positional order per
 * the registry signature. Returns undefined after reporting (unknown or
 * duplicate keyword, positional after keyword, a skipped optional whose
 * default isn't a literal).
 */
function normalizeBuiltinKeywords(
	expr: BuiltinCall,
	env: EvalEnv,
	span: readonly [number, number],
	origin: string | undefined,
): BuiltinCall | undefined {
	const spec = SIGNATURES.get(expr.nameToken.type);
	if (!spec || spec.kind !== "builtin") {
		const named = expr.argNames.find((argName) => argName !== undefined)!;
		env.report(
			Codes.BuiltinKeywords,
			`\`.${expr.nameToken.type}\` takes no keyword arguments`,
			[named.start, named.end],
			origin,
		);
		return undefined;
	}
	const provided = bindArguments(
		spec.params.map((p) => ({
			name: p.name,
			hasDefault: p.default !== undefined,
			keywordOnly: p.keywordOnly === true,
		})),
		expr.args.map((arg, i) => ({
			value: arg,
			name: expr.argNames[i] ?? undefined,
			span: getExpressionLocation(arg),
		})),
		`\`.${expr.nameToken.type}\``,
		span,
		(code, message, reportSpan) =>
			env.report(code, message, reportSpan, origin),
		undefined,
		isBlankArgument,
	);
	if (!provided) return undefined;
	// Positional order; trailing absences drop off (the builtin's own
	// defaults), a middle absence takes the registry default when literal.
	let last = provided.length - 1;
	while (last >= 0 && provided[last] === undefined) last--;
	const args: Expression[] = [];
	for (let i = 0; i <= last; i++) {
		const given = provided[i];
		if (given !== undefined) {
			args.push(given);
			continue;
		}
		const text = spec.params[i]!.default ?? "";
		const literal = literalDefault(text, span, origin);
		if (!literal) {
			env.report(
				Codes.MissingArg,
				`\`.${expr.nameToken.type}\`: give "${spec.params[i]!.name}" too when a later argument is given by keyword (its default, ${text || "none"}, isn't a literal)`,
				span,
				origin,
			);
			return undefined;
		}
		args.push(literal);
	}
	return { ...expr, args, argNames: args.map(() => undefined) };
}

/** A registry default as an expression: an integer or `.null`. */
function literalDefault(
	text: string,
	span: readonly [number, number],
	origin: string | undefined,
): Expression | undefined {
	const token = { start: span[0], end: span[1], origin };
	if (text === ".null") {
		return {
			type: "null-literal",
			nullToken: { ...token, type: "null", text: ".null" },
		};
	}
	if (/^-?\d+$/.test(text)) {
		const negative = text.startsWith("-");
		const digits: Expression = {
			...token,
			type: "decimal",
			text: negative ? text.slice(1) : text,
		} as Expression;
		return negative
			? {
					type: "prefix-expression",
					operator: { ...token, type: "-", text: "-" },
					expression: digits,
				}
			: digits;
	}
	if (/^\$[0-9a-fA-F]+$/.test(text)) {
		return { ...token, type: "hexadecimal", text } as Expression;
	}
	return undefined;
}

/** The builtin function values, one per name (identity matters). */
const BUILTIN_FUNCTIONS = new Map<string, BuiltinFunctionValue>();
export function builtinFunction(name: string): BuiltinFunctionValue {
	let value = BUILTIN_FUNCTIONS.get(name);
	if (!value) {
		value = { type: "function", builtin: name };
		BUILTIN_FUNCTIONS.set(name, value);
	}
	return value;
}

function applyFunction(
	fn: FunctionValue,
	actuals: readonly Actual<ArgumentPayload>[],
	env: EvalEnv,
	span: readonly [number, number],
	display: string,
	applicationFile?: string,
): Value | undefined {
	if (fn.builtin !== undefined) {
		// A builtin applied through a value: the arguments are values
		// already, so hand the builtin a synthetic call whose arguments are
		// value literals (their spans kept for diagnostics) - the builtin's
		// own arity/type checks and keyword handling apply unchanged.
		const nameToken = {
			type: fn.builtin,
			text: "." + fn.builtin,
			start: span[0],
			end: span[1],
			origin: applicationFile,
		} as Token<BuiltinName>;
		const call: BuiltinCall = {
			type: "builtin-call",
			nameToken,
			openingBracketToken: { ...nameToken, type: "(", text: "(" },
			args: actuals.map(
				(actual): Expression =>
					actual.value.blank
						? {
								type: "identifier",
								text: "_",
								start: actual.span[0],
								end: actual.span[1],
								origin: actual.value.site?.file,
							}
						: {
								type: "value-literal",
								value: actual.value.value,
								start: actual.span[0],
								end: actual.span[1],
								origin: actual.value.site?.file,
							},
			),
			argNames: actuals.map((actual) => actual.name),
			closingBracketToken: { ...nameToken, type: ")", text: ")" },
		};
		return evaluate(call, env);
	}
	const provided = bindArguments(
		fn.params.map((name, i) => ({
			name,
			hasDefault: fn.defaults[i] !== undefined,
			keywordOnly: fn.keywordOnly[i] === true,
			spread: fn.spread[i] === true,
		})),
		actuals,
		display,
		span,
		(code, message, reportSpan) =>
			env.report(code, message, reportSpan, applicationFile),
		(items) => ({
			value: {
				type: "list" as const,
				entries: items.map((item) => item.value),
			},
		}),
		(payload) => payload.blank === true,
	);
	if (!provided) return undefined;
	const depth = (env.depth ?? 0) + 1;
	if (depth > MAX_APPLICATION_DEPTH) {
		env.report(
			Codes.ApplicationTooDeep,
			"Expression macro application too deep (recursion?)",
			span,
		);
		return undefined;
	}
	// Params shadow via the bindings overlay; the body's free names default
	// to the defining module by forcing the origin.
	const bindings = new Map<string, Value | undefined>();
	const sites = new Map<
		string,
		{ span: readonly [number, number]; file?: string }
	>();
	const errored = new Set<string>();
	fn.params.forEach((param, i) => {
		const site = provided[i]?.site;
		if (site) sites.set(param, site);
		if (provided[i]?.errored) errored.add(param);
	});
	const inner: EvalEnv = {
		definitionOf: env.definitionOf,
		argumentSites: sites,
		resolve: (name, origin, refSpan) =>
			origin === undefined && bindings.has(name)
				? bindings.get(name)
				: env.resolve(name, origin ?? fn.moduleId, refSpan),
		moduleId: fn.moduleId,
		locationCounter: env.locationCounter,
		anchorLocation: env.anchorLocation,
		argumentCells: env.argumentCells,
		sourceOf: env.sourceOf,
		locationAttributes: env.locationAttributes,
		// Body diagnostics narrate the application, innermost first - the
		// body's span alone doesn't say which use of the macro tripped it.
		report: (code, message, reportSpan, file, options) =>
			env.report(code, message, reportSpan, file ?? fn.moduleId, {
				...options,
				// Outer hops first: this application wraps whatever the body
				// reports (including inner applications' own hop notes).
				notes: options?.bare
					? options.notes
					: [
							{
								message: `While applying ${display}`,
								start: span[0],
								end: span[1],
								file: applicationFile,
								hop: display,
							},
							...(options?.notes ?? []),
						],
			}),
		strict: env.strict,
		unresolvedIsError: env.unresolvedIsError,
		// A parameter is a defined name (so a definition's lenient evaluation
		// stays quiet about an unresolved one), and an errored one is silent
		// everywhere - its argument was the report.
		isDefined: (name, origin) =>
			(origin === undefined && bindings.has(name)) ||
			(env.isDefined?.(name, origin) ?? false),
		isErrored: (name, origin) =>
			(origin === undefined && errored.has(name)) ||
			(env.isErrored?.(name, origin) ?? false),
		isSentinel: env.isSentinel,
		weak: env.weak,
		finalValue: env.finalValue,
		depth,
		// `.segment()`/`.rtchannel()`/`.target::` read ambient state like
		// `*`; `.pop` is deliberately NOT forwarded - bodies are pure and
		// evaluate once per application.
		currentSegment: env.currentSegment,
		segmentInfo: env.segmentInfo,
		currentDebugChannel: env.currentDebugChannel,
		target: env.target,
		// A body's last predicate is the application's claim (`is_byte(v)`
		// in a contract reports what failed inside).
		reasonSlot: env.reasonSlot,
	};
	fn.params.forEach((param, i) => {
		const given = provided[i];
		bindings.set(
			param,
			given !== undefined ? given.value : evaluate(fn.defaults[i]!, inner),
		);
	});
	// `.operand` parameters: a bare all-literal integer (the argument as
	// written, or the default) is a place, as an instruction would read it.
	// Before the contracts, which see the place.
	for (const [i, param] of fn.params.entries()) {
		if (!fn.operand[i]) continue;
		const value = bindings.get(param);
		const given = provided[i];
		const literal =
			given !== undefined
				? given.literal === true
				: allLiterals(fn.defaults[i]!);
		if (
			typeof value === "bigint" &&
			literal &&
			value >= 0n &&
			value <= 0xffffn
		) {
			bindings.set(param, {
				type: "address",
				base: value,
				size: null,
				addrsize: null,
				addrspace: 0n,
				readable: 1,
				writable: 1,
			});
		}
	}
	// Parameter contracts, checked before the body evaluates - a violation
	// reports at the offending argument (or the default the application
	// took) and the body never runs on the garbage value. An unresolved
	// contract defers like anything else. (Unlike a macro's, prevention is
	// sound here: an undefined result is just "unresolved this pass".)
	for (const [i, contract] of (fn.contracts ?? []).entries()) {
		if (!contract) continue;
		const slot: { value: Reason | undefined } = { value: undefined };
		const value = evaluate(contract.expression, { ...inner, reasonSlot: slot });
		if (value === undefined) return undefined;
		if (typeof value === "bigint" && value !== 0n) continue;
		const message =
			typeof value === "bigint"
				? slot.value
					? `${display}: \`${fn.params[i]}\` ${formatReason(slot.value)}`
					: contract.text
						? `${display} requires \`${contract.text}\``
						: `${display} requires "${fn.params[i]}" to satisfy its contract`
				: `${display}: the contract of "${fn.params[i]}" must yield an integer`;
		const contractAt = getExpressionLocation(contract.expression);
		const contractNote = {
			message: "Contract defined here",
			start: contractAt[0],
			end: contractAt[1],
			file: fn.moduleId,
			origin: true as const,
		};
		const meaningNotes = (slot.value ? reasonNotes(slot.value) : []).map(
			(message) => ({
				message,
				start: contractAt[0],
				end: contractAt[1],
				file: fn.moduleId,
			}),
		);
		const argSite = provided[i]?.site;
		// No application trail: the argument's own site (or, for a taken
		// default, the default plus the one locating note) says it all.
		if (argSite) {
			env.report(Codes.ContractViolated, message, argSite.span, argSite.file, {
				anchored: true,
				bare: true,
				notes: [...meaningNotes, contractNote],
			});
		} else {
			const at = provided[i] ? span : getExpressionLocation(fn.defaults[i]!);
			env.report(Codes.ContractViolated, message, at, fn.moduleId, {
				anchored: true,
				bare: true,
				notes: [
					{
						message: "Taken by this application",
						start: span[0],
						end: span[1],
						file: applicationFile,
					},
					...meaningNotes,
					contractNote,
				],
			});
		}
		return undefined;
	}
	if (inner.reasonSlot) inner.reasonSlot.value = undefined;
	return evaluate(fn.body, inner);
}

/** Constructor builtin -> the shape it makes; register shapes take no value. */
const CONSTRUCTOR_SHAPES: Record<string, OperandShape> = {
	a_operand: "a",
	immediate_operand: "immediate",
	x_indexed_operand: "x_indexed",
	y_indexed_operand: "y_indexed",
	indirect_operand: "indirect",
	x_indexed_indirect_operand: "x_indexed_indirect",
	indirect_y_indexed_operand: "indirect_y_indexed",
};

/** Shape predicate -> the shape it tests. */
const PREDICATE_SHAPES: Record<string, OperandShape> = {
	is_a_operand: "a",
	is_immediate_operand: "immediate",
	is_x_indexed_operand: "x_indexed",
	is_y_indexed_operand: "y_indexed",
	is_indirect_operand: "indirect",
	is_x_indexed_indirect_operand: "x_indexed_indirect",
	is_indirect_y_indexed_operand: "indirect_y_indexed",
};

const REGISTER_SHAPES: ReadonlySet<string> = new Set(["a"]);

/**
 * What a contract expression asserts, for the report when it fails: the
 * predicates claim a kind ("a string"), `.expect` a phrase, `||`/`&&`/`!`
 * combine. Formatted as "must be ..." at the report; anything without a
 * reason (a bare comparison) falls back to the contract's text.
 */
export type Reason = (
	| { kind: "is"; what: string }
	/** `.expect`'s wording; `explain` = name the alternatives beside it. */
	| { kind: "text"; text: string; explain?: true }
	| { kind: "not"; reason: Reason }
	| { kind: "or"; reasons: readonly Reason[] }
	| { kind: "and"; reasons: readonly Reason[] }
	/** A sub-tree under a name (`.claim`, or `.expect` closing an `||`
	 * chain): the message says the name, a note says what it means. */
	| { kind: "named"; what: string; reason: Reason }
) & {
	/** What the proposition is about, as written (`b` in `.is_int(b)`) -
	 * kept through the connectives while every side agrees. A contract has
	 * its parameter; a bare `.assert` uses this. */
	subject?: string;
};

/** The message's wording: "must (not) be ...", named sub-trees by name. */
export function formatReason(reason: Reason): string {
	return reason.kind === "not"
		? `must not be ${reasonBody(reason.reason)}`
		: `must be ${reasonBody(reason)}`;
}

/** One note per named sub-tree, outermost first: what the name means. */
export function reasonNotes(reason: Reason): string[] {
	const notes: string[] = [];
	const walk = (r: Reason): void => {
		switch (r.kind) {
			case "named":
				notes.push(`'${r.what}' means ${reasonBody(r.reason)}`);
				walk(r.reason);
				return;
			case "not":
				walk(r.reason);
				return;
			case "or":
			case "and":
				r.reasons.forEach(walk);
				return;
			default:
				return;
		}
	};
	walk(reason);
	return notes;
}

function reasonBody(reason: Reason): string {
	const body = (r: Reason): string => {
		switch (r.kind) {
			case "is":
				return r.what;
			case "text":
				return r.text;
			case "named":
				return r.what;
			case "not":
				return `not ${group(r.reason)}`;
			case "or":
				return list(r.reasons.map(group), "or");
			case "and":
				return list(r.reasons.map(group), "and");
		}
	};
	// English list grammar: "a", "a or b", "a, b, or c".
	const list = (items: readonly string[], word: string): string =>
		items.length <= 2
			? items.join(` ${word} `)
			: `${items.slice(0, -1).join(", ")}, ${word} ${items.at(-1)}`;
	const group = (r: Reason): string =>
		r.kind === "or" || r.kind === "and" ? `(${body(r)})` : body(r);
	return body(reason);
}

/** `A || B` where both failed: "A or B" - except that an explicit
 * `.expect(...)` is the author's own wording: it *names* the alternatives
 * beside it (the message says the name, a note spells them out), and a
 * side with no reason (a bare comparison) is left unsaid rather than
 * blocking the other's. */
function orReason(
	left: Reason | undefined,
	right: Reason | undefined,
): Reason | undefined {
	const text =
		right?.kind === "text" ? right : left?.kind === "text" ? left : undefined;
	if (text) {
		// The authored wording stands alone; with `explain: 1` it names the
		// other side, which becomes the note. Only on the *right* (`A ||
		// .expect(...)`: "A, else this") does it speak for a side with no
		// reason of its own - on the left it cannot stand for a bare
		// condition after it, so the chain has no reason at all.
		const other = text === right ? left : right;
		if (text === left && !other) return undefined;
		return text.explain && other
			? {
					kind: "named",
					what: text.text,
					reason: other,
					subject: other.subject,
				}
			: { ...text, subject: other?.subject ?? text.subject };
	}
	if (left && right) return combineReasons("or", left, right);
	return left ?? right;
}

/** The `explain:` flag of `.expect`/`.claim` (absent = 0): a boolean, or
 * `undefined` when unresolved or not an integer (reported). */
function explainFlag(
	expr: Expression | undefined,
	env: EvalEnv,
): boolean | undefined {
	if (expr === undefined) return false;
	const value = evaluate(expr, env);
	if (value === undefined) return undefined;
	if (typeof value !== "bigint") {
		env.report(
			Codes.ExpectedNumber,
			`\`explain:\` takes an integer, not ${aKind(value)}`,
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}
	return value !== 0n;
}

/** `A or B` / `A and B`, flattening a same-kind side: a chain of `||`
 * combines left to right, and "(a or b) or c" is just "a or b or c". */
function combineReasons(
	kind: "or" | "and",
	left: Reason,
	right: Reason,
): Reason {
	const flat = (r: Reason): readonly Reason[] =>
		r.kind === kind ? r.reasons : [r];
	return {
		kind,
		reasons: [...flat(left), ...flat(right)],
		subject: sharedSubject(left, right),
	};
}

/** A predicate's answer, claiming what it tested for (contract reasons). */
function claim(
	env: EvalEnv,
	what: string,
	result: bigint,
	subject?: string,
): bigint {
	if (env.reasonSlot) {
		env.reasonSlot.value = { kind: "is", what, subject };
		if (subject !== undefined) env.reasonSlot.lastSubject = subject;
	}
	return result;
}

/**
 * What a failed `.assert` wanted, from the condition's shape when no
 * predicate left a reason: a comparison names its sides as written and the
 * value it got ("`n` must be above `0`, it is `-3`"), a negation "must not
 * hold", anything else "must hold". Undefined when the condition cannot be
 * quoted (no source text).
 */
export function describeFailedCondition(
	condition: Expression,
	env: EvalEnv,
): string | undefined {
	let expr = condition;
	while (expr.type === "grouped-expression") expr = expr.expression;
	const shown = (e: Expression, value: Value | undefined): string => {
		const text = writtenAs(e, env);
		if (text !== undefined) return `\`${text}\``;
		return value === undefined ? "the value" : `\`${formatStatic(value)}\``;
	};
	if (expr.type === "infix-expression" && expr.operator.type in FAILED_VERBS) {
		const verb = FAILED_VERBS[expr.operator.type as keyof typeof FAILED_VERBS];
		const lv = evaluate(expr.left, env);
		const rv = evaluate(expr.right, env);
		const got = lv === undefined ? "" : `, it is \`${formatStatic(lv)}\``;
		return `${shown(expr.left, lv)} must ${verb} ${shown(expr.right, rv)}${got}`;
	}
	if (expr.type === "prefix-expression" && expr.operator.type === "!") {
		let operand = expr.expression;
		while (operand.type === "grouped-expression") operand = operand.expression;
		const inner = writtenAs(operand, env);
		return inner === undefined ? undefined : `\`${inner}\` must not hold`;
	}
	const text = writtenAs(expr, env);
	return text === undefined ? undefined : `\`${text}\` must hold`;
}

const FAILED_VERBS = {
	"=": "be",
	"!=": "not be",
	"<": "be below",
	"<=": "be at most",
	">": "be above",
	">=": "be at least",
} as const;

/** A static value for a diagnostic: integers in decimal, addresses in hex,
 * strings quoted, the rest by kind. */
function formatStatic(value: Value): string {
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "string") return JSON.stringify(value);
	if (isAddressValue(value)) return `$${value.base.toString(16).toUpperCase()}`;
	if (typeof value === "object" && value.type === "unique") {
		return `.unique("${value.name}")`;
	}
	return aKind(value);
}

/** An expression as written, for a reason's subject; undefined without
 * source text (a value spliced in with none). */
function writtenAs(expr: Expression, env: EvalEnv): string | undefined {
	if (expr.type === "value-literal") return undefined;
	const source = env.sourceOf?.(
		getExpressionOrigin(expr) ?? env.moduleId ?? "",
	);
	if (source === undefined) return undefined;
	const [start, end] = getExpressionLocation(expr);
	return source.slice(start, end);
}

/** The subject two combined sides share, if they agree. */
function sharedSubject(
	a: Reason | undefined,
	b: Reason | undefined,
): string | undefined {
	return a?.subject !== undefined && a.subject === b?.subject
		? a.subject
		: undefined;
}

const SHAPE_CLAIMS: Record<OperandShape, string> = {
	a: "an accumulator operand",
	immediate: "an '#immediate' operand",
	x_indexed: "an 'indexed,x' operand",
	y_indexed: "an 'indexed,y' operand",
	indirect: "an indirect operand",
	x_indexed_indirect: "an '(indirect,x)' operand",
	indirect_y_indexed: "an '(indirect),y' operand",
};

function isOperand(value: Value): value is OperandValue {
	return typeof value === "object" && value.type === "operand";
}

/**
 * An immediate's value is a number, whatever named it: `#label` immediates
 * the address's *measure* (the word a `mwa` moves), so construction lowers
 * an address to its integer as `.int()` would, and an `addrsize` mark
 * does not survive (`#.absolute($20)` is `#$20`). Width for immediates is a
 * property integers do not carry yet; when relocation brings symbolic
 * bases, it arrives on integers (derived from the base's segment), not by
 * keeping addresses inside immediates.
 */
function immediateValue(
	shape: OperandShape,
	value: Value | undefined,
): Value | undefined {
	return shape === "immediate" && value !== undefined && isAddressValue(value)
		? value.base
		: value;
}

/** The shape an operand's syntax selects; `null` for a simple operand,
 * which has no shape of its own (a plain value already is one). */
export function operandShape(operand: Operand): OperandShape | null {
	switch (operand.type) {
		case "simple-operand":
			return null;
		case "accumulator-operand":
			return "a";
		case "immediate-operand":
			return "immediate";
		case "indexed-operand":
			return operand.register.text.toLowerCase() === "x"
				? "x_indexed"
				: "y_indexed";
		case "indirect-operand":
			return "indirect";
		case "indexed-indirect-operand":
			return "x_indexed_indirect";
		case "indirect-indexed-operand":
			return "indirect_y_indexed";
	}
}

/**
 * What a shape may wrap - checked where the operand is *made* (a shaped
 * operand written on an instruction or a macro call, `.operand(#x)`, the
 * `.xxx_operand(x)` constructors), so an operand value is well-formed
 * wherever it travels and the encoder only has widths left to judge. A
 * simple operand is the neutral shape and accepts anything (its rules are
 * the encoder's). Immediates take an integer of any size or an address
 * (`#label` is the word-sized immediate a `mwa` wants). Memory shapes take
 * an address, or an all-literal integer (untyped, it adopts address-ness);
 * a symbolic integer is the `#`-forgotten typo. The indirect pointers are
 * zeropage-wide: the address must *encode* zeropage (its mark if any, else
 * its range), a literal must fit a byte. Strings, dictionaries, lists,
 * functions, null, and other operands go nowhere - `print #"hi"` is spelled
 * `print "hi"`; a string has no address until it is emitted.
 *
 * Returns `true` when `value` is acceptable (or still unresolved - the
 * fixpoint will bring it back), `false` after reporting.
 */
export function checkOperandValue(
	shape: OperandShape,
	value: Value | undefined,
	expr: Expression,
	env: EvalEnv,
): boolean {
	if (value === undefined) return true;
	if (shape === "a") return true;
	const span = getExpressionLocation(expr);
	const file = getExpressionOrigin(expr);
	if (isOperand(value)) {
		env.report(
			Codes.OperandWholeOnly,
			"An operand value can only be used as a whole operand",
			span,
			file,
		);
		return false;
	}
	const isInteger = typeof value === "bigint";
	const isAddress = isAddressValue(value);
	if (shape === "immediate") {
		if (isInteger || isAddress) return true;
		env.report(
			Codes.ImmediateType,
			`An immediate takes an integer or an address, not ${aKind(value)}`,
			span,
			file,
		);
		return false;
	}
	if (!isInteger && !isAddress) {
		env.report(
			Codes.MemoryOperandType,
			`A memory operand takes an address, not ${aKind(value)}`,
			span,
			file,
		);
		return false;
	}
	if (isInteger && !allLiterals(expr)) {
		env.report(
			Codes.IntegerOperand,
			"A memory operand takes an address, not a symbolic integer - `#` makes it immediate, `:=` defines an address",
			span,
			file,
		);
		return false;
	}
	if (shape === "x_indexed_indirect" || shape === "indirect_y_indexed") {
		if (effectiveAddrsize(value) !== 1) {
			const base = isAddress ? value.base : (value as bigint);
			env.report(
				isAddress && value.addrsize === 2
					? Codes.ForcedModeUnavailable
					: Codes.PointerNotZeropage,
				isAddress && value.addrsize === 2
					? "An indirect pointer is zeropage-wide - it cannot be forced absolute"
					: `An indirect pointer is zeropage-wide - ${base < 0n ? base : `$${base.toString(16).toUpperCase()}`} does not fit`,
				span,
				file,
			);
			return false;
		}
	}
	return true;
}

/**
 * Evaluate an operand/value builtin. Predicates defer (return `undefined`)
 * while their argument is unresolved - a forward-referenced constant may
 * resolve to any kind of value, an operand included, so nothing can be
 * answered early; the fixpoint settles it like everything else.
 */
function evaluateBuiltin(
	expr: Extract<Expression, { type: "builtin-call" }>,
	env: EvalEnv,
): Value | undefined {
	const name = expr.nameToken.type;
	const span = getExpressionLocation(expr);
	const origin = expr.nameToken.origin;
	// The memory reads are run-time values (trees) like the registers.
	// `.rt::byte(p)` / `.rt::word(p)` read one / two bytes unsigned;
	// `.rt::int(p[, size])` / `.rt::uint(p[, size])` read `size` bytes
	// little-endian, signed / unsigned, the size defaulting to the address's
	// own (`size:`, a label's run) when it has one.
	if (
		name === "rt_byte" ||
		name === "rt_word" ||
		name === "rt_int" ||
		name === "rt_uint"
	) {
		return rtRead(name, expr, env);
	}
	// `.rt::bytes(p, n)` / `.rt::text(p, n[, until: b])`: run-time blobs.
	if (name === "rt_bytes" || name === "rt_text") {
		return rtBlob(name, expr, env);
	}
	// Spread arguments (`...list`, `...dict`): expand to value literals, then
	// carry on as a plain call (the special forms above never get here with
	// spreads - they take expressions, and a spread has none to give).
	if (expr.args.some((arg) => arg.type === "spread-expression")) {
		const actuals = evaluateActuals(expr.args, expr.argNames, env);
		if (!actuals) return undefined;
		return evaluate(
			{
				...expr,
				args: actuals.map(
					(actual): Expression =>
						actual.value.blank
							? {
									type: "identifier",
									text: "_",
									start: actual.span[0],
									end: actual.span[1],
									origin: actual.value.site?.file,
								}
							: {
									type: "value-literal",
									value: actual.value.value,
									start: actual.span[0],
									end: actual.span[1],
									origin: actual.value.site?.file,
								},
				),
				argNames: actuals.map((actual) => actual.name),
			},
			env,
		);
	}
	// Keyword arguments (`name: value`): `.slice` and `.addr` handle
	// their own; every other builtin binds them by its registry signature -
	// the one binding rule - into positional order (argument *expressions*
	// are reordered, so laziness holds; a skipped optional in the middle
	// takes its registry default when that is a literal).
	if (
		name !== "slice" &&
		name !== "addr" &&
		(expr.argNames.some((argName) => argName !== undefined) ||
			expr.args.some(isBlankArgument))
	) {
		const normalized = normalizeBuiltinKeywords(expr, env, span, origin);
		if (!normalized) return undefined;
		return evaluate(normalized, env);
	}

	// `.slice(list, start?)` with keyword-only `start:`/`end:`/`count:`.
	// `end:` is exclusive ("until"); `count:` sidesteps the fencepost
	// entirely; the two are mutually exclusive. Negative `start`/`end` count
	// from the end. Bounds *clamp* - a slice denotes a range, not an element,
	// so "first ten (or fewer)" just works; element access stays strict.
	if (name === "slice") {
		const named = new Map<string, Expression>();
		const positional: Expression[] = [];
		let bad = false;
		for (const [i, argExpr] of expr.args.entries()) {
			const nameToken = expr.argNames[i];
			if (nameToken === undefined) {
				if (named.size > 0) {
					env.report(
						Codes.BuiltinKeywords,
						"A positional argument cannot follow a keyword argument",
						getExpressionLocation(argExpr),
						origin,
					);
					bad = true;
					continue;
				}
				positional.push(argExpr);
				continue;
			}
			const key = nameToken.text;
			if (key !== "start" && key !== "end" && key !== "count") {
				env.report(
					Codes.BuiltinKeywords,
					`Unknown \`.slice\` argument "${key}" - "start", "end", or "count"`,
					[nameToken.start, nameToken.end],
					origin,
				);
				bad = true;
				continue;
			}
			if (named.has(key)) {
				env.report(
					Codes.BuiltinKeywords,
					`Duplicate argument "${key}"`,
					[nameToken.start, nameToken.end],
					origin,
				);
				bad = true;
				continue;
			}
			named.set(key, argExpr);
		}
		if (positional.length === 0 || positional.length > 2) {
			env.report(
				Codes.BuiltinArity,
				"`.slice` takes a list and an optional positional `start`",
				span,
				origin,
			);
			return undefined;
		}
		if (positional.length === 2 && named.has("start")) {
			env.report(
				Codes.BuiltinKeywords,
				"`start` was given twice - positionally and by name",
				span,
				origin,
			);
			return undefined;
		}
		if (named.has("end") && named.has("count")) {
			env.report(
				Codes.BuiltinKeywords,
				"Give `end:` or `count:`, not both",
				span,
				origin,
			);
			return undefined;
		}
		if (bad) return undefined;

		const object = evaluate(positional[0]!, env);
		if (object === undefined) return undefined;
		// A string slices by character (code point) to a string; a list by
		// element to a list - same bounds rules.
		const chars = typeof object === "string" ? [...object] : undefined;
		const entries = chars ?? listEntries(object);
		if (entries === undefined) {
			env.report(
				Codes.SliceType,
				`\`.slice\` takes a list or a string, not ${aKind(object)}`,
				getExpressionLocation(positional[0]!),
				origin,
			);
			return undefined;
		}

		const startExpr = positional[1] ?? named.get("start");
		const endExpr = named.get("end");
		const countExpr = named.get("count");
		let start = 0n;
		if (startExpr !== undefined) {
			const value = asNumber(evaluate(startExpr, env), startExpr, env);
			if (value === undefined) return undefined;
			start = value;
		}
		const len = BigInt(entries.length);
		const fromEnd = (value: bigint): bigint =>
			value < 0n ? len + value : value;
		const clamp = (value: bigint, lo: bigint): bigint =>
			value < lo ? lo : value > len ? len : value;
		const begin = clamp(fromEnd(start), 0n);
		let end = len;
		if (countExpr !== undefined) {
			const count = asNumber(evaluate(countExpr, env), countExpr, env);
			if (count === undefined) return undefined;
			if (count < 0n) {
				env.report(
					Codes.SliceType,
					"`count:` must not be negative",
					getExpressionLocation(countExpr),
					origin,
				);
				return undefined;
			}
			end = begin + count;
		} else if (endExpr !== undefined) {
			const value = asNumber(evaluate(endExpr, env), endExpr, env);
			if (value === undefined) return undefined;
			end = fromEnd(value);
		}
		const taken = entries.slice(Number(begin), Number(clamp(end, begin)));
		if (chars) return (taken as string[]).join("");
		return { type: "list", entries: taken as Value[] };
	}

	// `.error(message)` - the expression form of the directive, for
	// expression macros (`.is_x(v) ? ... : .error("bad argument")`): reports
	// the message where it stands (narrated to the application site) and
	// evaluates to unresolved, so nothing downstream pretends to have a value.
	// `.warning(message)` is the same at the warning tier; it evaluates to
	// `.null` (a warning is not fatal, so the expression still has a value).
	if (name === "error" || name === "warning") {
		const warning = name === "warning" || undefined;
		const result = warning ? NULL : undefined;
		if (expr.args.length < 1 || expr.args.length > 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.${name}\` takes a message and an optional anchor, got ${expr.args.length} argument(s)`,
				span,
				origin,
			);
			return undefined;
		}
		const message = evaluate(expr.args[0]!, env);
		if (message === undefined) return undefined;
		if (typeof message !== "string") {
			env.report(
				Codes.ErrorMessageType,
				`\`.${name}\` takes a string message, not ${aKind(message)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		// The optional anchor, mirroring the statement form: a parameter of
		// the enclosing expression macro attributes the error to the caller's
		// argument (the spliced-argument rule); any other symbol to its
		// definition; anything else to the anchor expression itself. The
		// `.error` gets a "Reported here" note.
		const anchor = expr.args[1];
		if (anchor) {
			const site = anchorSite(anchor, env);
			env.report(
				warning ? Codes.UserWarning : Codes.UserError,
				message,
				site.span,
				site.file,
				{
					notes: [
						{
							message: "Reported here",
							start: span[0],
							end: span[1],
							file: origin ?? env.moduleId,
						},
					],
					warning,
					anchored: true,
				},
			);
			return result;
		}
		env.report(
			warning ? Codes.UserWarning : Codes.UserError,
			message,
			span,
			origin,
			{
				warning,
			},
		);
		return result;
	}

	// `.addr(x, size:, addrsize:, addrspace:)` - the address constructor.
	// On an integer it constructs fresh; on an address it copies-with-
	// overrides. The attribute keyword table (`ADDRESS_ATTRIBUTES`) is
	// deliberately open: `meta:` is reserved to join it.
	if (name === "addr") {
		// The one binding rule: `base` positional, the attributes keyword-only
		// (the registry's `ADDRESS_ATTRIBUTE_PARAMS`), unknown/duplicate/
		// positional-after-keyword errors from the shared binder. Nothing is
		// evaluated until bound (a missing attribute means "not given").
		const spec = SIGNATURES.get("addr")!;
		const provided = bindArguments(
			spec.params.map((p) => ({
				name: p.name,
				hasDefault: p.default !== undefined,
				keywordOnly: p.keywordOnly === true,
			})),
			expr.args.map((arg, i) => ({
				value: arg,
				name: expr.argNames[i] ?? undefined,
				span: getExpressionLocation(arg),
			})),
			"`.addr`",
			span,
			(code, message, reportSpan) =>
				env.report(code, message, reportSpan, origin),
			undefined,
			isBlankArgument,
		);
		if (!provided) return undefined;
		const named = new Map<AddressAttributeKey, Expression>();
		spec.params.forEach((param, i) => {
			const given = provided[i];
			if (i > 0 && given !== undefined) {
				named.set(param.name as AddressAttributeKey, given);
			}
		});
		const positional = [provided[0]!];
		const attributes = evaluateAddressAttributes(named, env, origin);
		if (attributes === undefined) return undefined;
		const base = evaluate(positional[0]!, env);
		if (base === undefined) return undefined;
		return constructAddress(base, attributes, "`.addr`", span, env);
	}

	// The higher-order family, exercising first-class functions: `.map(list,
	// fn)`, `.filter(list, fn)` (numeric predicate), `.reduce(list, fn,
	// initial?)` (initial defaults to the first element), and the
	// quantifiers `.every`/`.some` (numeric predicate, 1/0). Element-wise
	// deferral: `.map` carries unresolved elements through; `.filter` and
	// `.reduce` defer whole (their shape/result depends on every element);
	// `.every`/`.some` answer by dominance - a resolved element that decides
	// the verdict decides it while other elements are still unresolved,
	// which is sound per pass and lets expressions settle earlier.
	if (
		name === "map" ||
		name === "filter" ||
		name === "reduce" ||
		name === "every" ||
		name === "some"
	) {
		const arityOk =
			name === "reduce"
				? expr.args.length === 2 || expr.args.length === 3
				: expr.args.length === 2;
		if (!arityOk) {
			env.report(
				Codes.BuiltinArity,
				`\`.${name}\` takes ${name === "reduce" ? "2-3" : "2"} arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const object = evaluate(expr.args[0]!, env);
		const fnValue = evaluate(expr.args[1]!, env);
		if (object === undefined || fnValue === undefined) return undefined;
		const entries = listEntries(object);
		if (entries === undefined) {
			env.report(
				Codes.NotAList,
				`\`.${name}\` takes a list, not ${aKind(object)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		if (typeof fnValue !== "object" || fnValue.type !== "function") {
			env.report(
				Codes.NotAFunction,
				`\`.${name}\` takes a function, not ${aKind(fnValue)}`,
				getExpressionLocation(expr.args[1]!),
				origin,
			);
			return undefined;
		}
		const display = `\`.${name}\`'s function`;

		if (name === "map") {
			return {
				type: "list",
				entries: entries.map((element) =>
					element === undefined
						? undefined
						: applyPositional(fnValue, [element], env, span, display),
				),
			};
		}

		if (name === "filter") {
			const kept: (Value | undefined)[] = [];
			for (const element of entries) {
				if (element === undefined) return undefined;
				const verdict = applyPositional(fnValue, [element], env, span, display);
				if (verdict === undefined) return undefined;
				const numeric = asNumber(verdict, expr.args[1]!, env);
				if (numeric === undefined) return undefined;
				if (numeric !== 0n) kept.push(element);
			}
			return { type: "list", entries: kept };
		}

		if (name === "every" || name === "some") {
			let settled = true;
			for (const element of entries) {
				if (element === undefined) {
					settled = false;
					continue;
				}
				const verdict = applyPositional(fnValue, [element], env, span, display);
				if (verdict === undefined) {
					settled = false;
					continue;
				}
				const numeric = asNumber(verdict, expr.args[1]!, env);
				if (numeric === undefined) return undefined;
				if (name === "some" ? numeric !== 0n : numeric === 0n)
					return name === "some" ? 1n : 0n;
			}
			return settled ? (name === "some" ? 0n : 1n) : undefined;
		}

		// reduce
		let accumulator: Value | undefined;
		let first = 0;
		if (expr.args.length === 3) {
			accumulator = evaluate(expr.args[2]!, env);
		} else {
			if (entries.length === 0) {
				env.report(
					Codes.ReduceEmpty,
					"Empty list and no initial value - give `.reduce` an initial, or the fold of nothing is undefined",
					span,
					origin,
				);
				return undefined;
			}
			accumulator = entries[0];
			first = 1;
		}
		if (accumulator === undefined) return undefined;
		for (let i = first; i < entries.length; i++) {
			const element = entries[i];
			if (element === undefined) return undefined;
			accumulator = applyPositional(
				fnValue,
				[accumulator, element],
				env,
				span,
				display,
			);
			if (accumulator === undefined) return undefined;
		}
		return accumulator;
	}

	// `.range(start, end)` - the inclusive integer sequence ({3, 4, 5} for
	// (3, 5)); start > end yields the empty list (reversal is spelled, never
	// implied). Capped: arbitrary-precision bounds meet finite memory.
	if (name === "range") {
		if (expr.args.length !== 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.range\` takes 2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const start = asNumber(evaluate(expr.args[0]!, env), expr.args[0]!, env);
		const end = asNumber(evaluate(expr.args[1]!, env), expr.args[1]!, env);
		if (start === undefined || end === undefined) return undefined;
		if (end - start >= 65536n) {
			env.report(
				Codes.RangeTooLarge,
				`\`.range\` would make ${end - start + 1n} elements - the cap is 65536`,
				span,
				origin,
			);
			return undefined;
		}
		const entries: Value[] = [];
		for (let value = start; value <= end; value++) entries.push(value);
		return { type: "list", entries };
	}

	// `.encode(str, encoding?)`: host text to a byte list. The default is
	// "utf8" for now; the plan is a target encoding settable from the command
	// line, with string literals lowered at the last step (see notes).
	if (name === "encode") {
		if (expr.args.length < 1 || expr.args.length > 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.encode\` takes 1-2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const text = evaluate(expr.args[0]!, env);
		if (text === undefined) return undefined;
		if (typeof text !== "string") {
			env.report(
				Codes.EncodeType,
				`\`.encode\` takes a string, not ${aKind(text)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		let encoding: Encoding = (env.target ?? TARGETS.generic).encoding;
		if (expr.args[1] !== undefined) {
			const named = evaluate(expr.args[1], env);
			if (named === undefined) return undefined;
			if (typeof named !== "string" || !isEncoding(named)) {
				env.report(
					Codes.UnknownEncoding,
					`Unknown encoding${typeof named === "string" ? ` "${named}"` : ""} - "utf8", "atari", or "antic"`,
					getExpressionLocation(expr.args[1]),
					origin,
				);
				return undefined;
			}
			encoding = named;
		}
		const { bytes, errors } = encodeText(text, encoding);
		if (errors.length > 0) {
			for (const error of errors) {
				env.report(Codes.EncodeError, error, span, origin);
			}
			return undefined;
		}
		return { type: "list", entries: bytes.map(BigInt) };
	}

	// `.length(v, encoding?)`: a list's element count, or a string's *encoded*
	// byte count - its emitted size, matching what `.byte` produces (the
	// buffer-reservation use). The encoding argument is for strings only
	// (a list already has its length) and defaults to "utf8" for now, like
	// `.encode` - both will default to the target encoding.
	if (name === "length") {
		if (expr.args.length < 1 || expr.args.length > 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.length\` takes 1-2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const value = evaluate(expr.args[0]!, env);
		if (value === undefined) return undefined;
		let encoding: Encoding | undefined;
		if (expr.args[1] !== undefined) {
			const named = evaluate(expr.args[1], env);
			if (named === undefined) return undefined;
			if (typeof named !== "string" || !isEncoding(named)) {
				env.report(
					Codes.UnknownEncoding,
					`Unknown encoding${typeof named === "string" ? ` "${named}"` : ""} - "utf8", "atari", or "antic"`,
					getExpressionLocation(expr.args[1]),
					origin,
				);
				return undefined;
			}
			encoding = named;
		}
		const entries = listEntries(value);
		if (entries !== undefined) {
			if (encoding !== undefined) {
				env.report(
					Codes.LengthType,
					"`.length` takes an encoding only for a string - a list already has its length",
					getExpressionLocation(expr.args[1]!),
					origin,
				);
				return undefined;
			}
			return BigInt(entries.length);
		}
		if (typeof value === "string") {
			const { bytes, errors } = encodeText(
				value,
				encoding ?? (env.target ?? TARGETS.generic).encoding,
			);
			if (errors.length > 0) {
				for (const error of errors) {
					env.report(Codes.EncodeError, error, span, origin);
				}
				return undefined;
			}
			return BigInt(bytes.length);
		}
		env.report(
			Codes.LengthType,
			`\`.length\` takes a list or a string, not ${aKind(value)}`,
			span,
			origin,
		);
		return undefined;
	}

	// `.has_key(aggregate, key)`: 1/0 - does the dictionary have the string
	// key / is the numeric index inside the list? The guard for computed
	// access: `.has_key(d, k) ? d[k] : .null` is the optional-access idiom
	// (the lazy ternary never evaluates the missing branch). A present but
	// still-unresolved entry answers 1 - the key exists, its value defers.
	// `.from_entries(list)`: the inverse of `.entries` - a dictionary from a
	// list of `{ key: "name", value: v }` dicts (any string key; a repeated
	// key takes the last value, like a `+` merge). Data-driven dictionary
	// construction; the result is an ordinary, statically-keyed dictionary.
	// `.has_segment(name)`: 1/0 - is there a segment of that name (declared,
	// used, or known from the previous pass)? The guard for library code that
	// handles a format's segments only when the format lays them out
	// (`.has_segment("WDATA") ? ... `); `.segment(name)` on an unknown name
	// is an error.
	if (name === "has_segment") {
		if (expr.args.length < 1 || expr.args.length > 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.has_segment\` takes 1-2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		// `declared: 1` - only a `.define_segment`ed name counts, not one
		// merely used (a macro's own `.segment segment` would otherwise
		// satisfy the check it guards). Keyword binding is the generic
		// builtin normalization's; here it is simply the second argument.
		let declaredOnly = false;
		if (expr.args.length === 2) {
			const flag = evaluate(expr.args[1]!, env);
			if (flag === undefined) return undefined;
			const number = asNumber(flag, expr.args[1]!, env);
			if (number === undefined) return undefined;
			declaredOnly = number !== 0n;
		}
		const value = evaluate(expr.args[0]!, env);
		if (value === undefined) return undefined;
		if (typeof value !== "string") {
			env.report(
				Codes.SegmentNameType,
				`\`.has_segment\` takes a segment name, not ${aKind(value)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		if (!env.segmentInfo) {
			env.report(
				Codes.NoCurrentSegment,
				"`.has_segment` is not available here",
				span,
				origin,
			);
			return undefined;
		}
		const info = env.segmentInfo(value);
		if (info === undefined) return 0n;
		return declaredOnly && !info.declared ? 0n : 1n;
	}

	// `.sum(list)`: the integers of a list added up (a segment's bytes, say -
	// the `.car` header carries a 32-bit sum). `.crc32(list | string)`:
	// the IEEE CRC-32 (zlib/PNG polynomial, reflected, init and final xor
	// $FFFFFFFF) of the bytes: a list's integers ($00-$FF each) or a string's
	// encoded bytes. Native folds - a checksum over an image is exactly what
	// `.reduce` through an expression macro shouldn't be asked to do.
	// `.str(value, base = 10, min_length = 0)`: an integer or address as
	// text, in `base` (2..36), zero-padded on the left to `min_length`; a
	// negative integer gets a leading `-`. `.hex(value, min_length?)`: base
	// 16, `min_length` defaulting to the even length at or above the digits
	// (`.hex(1)` = "01", `.hex($123)` = "0123"); an explicit 0 drops the
	// padding. Assembly-time stringification - `.rt::text` is the run-time
	// memory reader, unrelated.
	if (name === "str" || name === "hex") {
		const maxArgs = name === "str" ? 3 : 2;
		if (expr.args.length < 1 || expr.args.length > maxArgs) {
			env.report(
				Codes.BuiltinArity,
				`\`.${name}\` takes 1-${maxArgs} arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const value = evaluate(expr.args[0]!, env);
		if (value === undefined) return undefined;
		let number: bigint | undefined;
		let tree: DebugOp | undefined; // a run-time value: the host formats
		if (typeof value === "bigint") number = value;
		else if (isAddressValue(value)) number = value.base;
		else if (isRuntimeValue(value) && !value.text && !value.blob) {
			tree = value.tree;
		} else {
			env.report(
				Codes.StrArgument,
				`\`.${name}\` takes an integer or an address, not ${aKind(value)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		const integerArg = (
			index: number,
			what: string,
			low: bigint,
			high: bigint,
		): bigint | undefined | null => {
			const arg = expr.args[index];
			if (arg === undefined) return null; // absent
			const v = evaluate(arg, env);
			if (v === undefined) return undefined;
			if (typeof v !== "bigint" || v < low || v > high) {
				env.report(
					Codes.StrArgument,
					`\`.${name}\` ${what} must be an integer from ${low} to ${high}`,
					getExpressionLocation(arg),
					origin,
				);
				return undefined;
			}
			return v;
		};
		let base = 16n;
		if (name === "str") {
			const b = integerArg(1, "base", 2n, 36n);
			if (b === undefined) return undefined;
			if (b !== null) base = b;
			else base = 10n;
		}
		const minLength = integerArg(
			name === "str" ? 2 : 1,
			"min_length",
			0n,
			65536n,
		);
		if (minLength === undefined) return undefined;
		if (tree !== undefined) {
			// `["str", expr, base, min_length]`; -1 = `.hex`'s even default.
			return runtimeText([
				"str",
				tree,
				Number(base),
				minLength !== null ? Number(minLength) : name === "hex" ? -1 : 0,
			]);
		}
		const negative = number! < 0n;
		let digits = (negative ? -number! : number!).toString(Number(base));
		let pad = 0;
		if (minLength !== null) pad = Number(minLength);
		else if (name === "hex") pad = digits.length + (digits.length % 2);
		if (digits.length < pad) digits = digits.padStart(pad, "0");
		return (negative ? "-" : "") + digits;
	}

	if (name === "sum" || name === "crc32") {
		if (expr.args.length !== 1) {
			env.report(
				Codes.BuiltinArity,
				`\`.${name}\` takes 1 argument, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const value = evaluate(expr.args[0]!, env);
		if (value === undefined) return undefined;
		// Over run-time bytes: a run-time integer the host computes.
		if (isRuntimeValue(value) && value.blob) return runtime([name, value.tree]);
		let bytes: number[] | undefined;
		if (name === "crc32" && typeof value === "string") {
			const encoded = encodeText(
				value,
				(env.target ?? TARGETS.generic).encoding,
			);
			if (encoded.errors.length > 0) {
				for (const error of encoded.errors) {
					env.report(Codes.EncodeError, error, span, origin);
				}
				return undefined;
			}
			bytes = [...encoded.bytes];
		} else {
			const items = listEntries(value);
			if (items === undefined) {
				env.report(
					Codes.ByteListType,
					`\`.${name}\` takes a list of integers${name === "crc32" ? " or a string" : ""}, not ${aKind(value)}`,
					getExpressionLocation(expr.args[0]!),
					origin,
				);
				return undefined;
			}
			if (name === "sum") {
				let total = 0n;
				for (const item of items) {
					if (item === undefined) return undefined;
					if (typeof item !== "bigint") {
						env.report(
							Codes.ByteListType,
							`\`.sum\` takes a list of integers - an entry is ${aKind(item)}`,
							getExpressionLocation(expr.args[0]!),
							origin,
						);
						return undefined;
					}
					total += item;
				}
				return total;
			}
			bytes = [];
			for (const item of items) {
				if (item === undefined) return undefined;
				if (typeof item !== "bigint" || item < 0n || item > 255n) {
					env.report(
						Codes.ByteListType,
						`\`.crc32\` takes a list of bytes ($00-$FF) - an entry is ${typeof item === "bigint" ? `$${item.toString(16)}` : aKind(item)}`,
						getExpressionLocation(expr.args[0]!),
						origin,
					);
					return undefined;
				}
				bytes.push(Number(item));
			}
		}
		return BigInt(crc32(bytes));
	}

	if (name === "from_entries") {
		if (expr.args.length !== 1) {
			env.report(
				Codes.BuiltinArity,
				`\`.from_entries\` takes 1 argument, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const list = evaluate(expr.args[0]!, env);
		if (list === undefined) return undefined;
		const items = listEntries(list);
		if (items === undefined) {
			env.report(
				Codes.NotAList,
				`\`.from_entries\` takes a list of { key, value } entries, not ${aKind(list)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		const entries = new Map<string, Value | undefined>();
		for (const item of items) {
			if (item === undefined) return undefined; // settles later
			const key =
				typeof item === "object" && item.type === "dict"
					? item.entries.get("key")
					: undefined;
			if (
				typeof item !== "object" ||
				item.type !== "dict" ||
				!item.entries.has("key") ||
				!item.entries.has("value")
			) {
				env.report(
					Codes.EntriesType,
					`\`.from_entries\` entries are { key: "name", value: v } dictionaries, not ${aKind(item)}`,
					getExpressionLocation(expr.args[0]!),
					origin,
				);
				return undefined;
			}
			if (key === undefined) return undefined; // key unresolved; settles
			if (typeof key !== "string") {
				env.report(
					Codes.EntriesType,
					`\`.from_entries\` keys are strings, not ${aKind(key)}`,
					getExpressionLocation(expr.args[0]!),
					origin,
				);
				return undefined;
			}
			entries.set(key, item.entries.get("value"));
		}
		return { type: "dict", entries };
	}

	// `.final(var)`: the variable's end-of-pass value (previous pass's).
	if (name === "final") {
		if (expr.args.length !== 1) {
			env.report(
				Codes.BuiltinArity,
				`\`.final\` takes 1 argument, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		let inner = expr.args[0]!;
		while (inner.type === "grouped-expression") inner = inner.expression;
		if (inner.type !== "identifier") {
			env.report(
				Codes.FinalOperand,
				"`.final` takes a settable symbol's name",
				getExpressionLocation(inner),
				getExpressionOrigin(inner) ?? origin,
			);
			return undefined;
		}
		if (!env.finalValue) {
			env.report(
				Codes.FinalOperand,
				"`.final` is not available here",
				span,
				origin,
			);
			return undefined;
		}
		return env.finalValue(inner.text, inner.origin, [inner.start, inner.end]);
	}

	// `.contains(list, value)`: membership by `=` semantics (structural
	// equality, cross-kind unequal, addresses by place) - the list-as-set
	// idiom (`.if !.contains(seen, name)` / `.set seen = seen + { name }`).
	if (name === "contains") {
		if (expr.args.length !== 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.contains\` takes 2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const list = evaluate(expr.args[0]!, env);
		const needle = evaluate(expr.args[1]!, env);
		if (list === undefined || needle === undefined) return undefined;
		const entries = listEntries(list);
		if (entries === undefined) {
			env.report(
				Codes.NotAList,
				`\`.contains\` takes a list, not ${aKind(list)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		for (const entry of entries) {
			if (entry === undefined) return undefined; // settles later
			if (valuesEqual(entry, needle)) return 1n;
		}
		return 0n;
	}

	if (name === "has_key") {
		if (expr.args.length !== 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.has_key\` takes 2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const object = evaluate(expr.args[0]!, env);
		const key = evaluate(expr.args[1]!, env);
		if (object === undefined || key === undefined) return undefined;
		if (typeof key === "string") {
			const emptyList =
				typeof object === "object" &&
				object.type === "list" &&
				object.entries.length === 0;
			if (
				(typeof object !== "object" || object.type !== "dict") &&
				!emptyList
			) {
				env.report(
					Codes.HasKeyType,
					`A string key tests a dictionary, not ${aKind(object)}`,
					getExpressionLocation(expr.args[0]!),
					origin,
				);
				return undefined;
			}
			return typeof object === "object" &&
				object.type === "dict" &&
				object.entries.has(key)
				? 1n
				: 0n;
		}
		if (typeof key === "bigint") {
			const entries = listEntries(object);
			if (entries === undefined) {
				env.report(
					Codes.HasKeyType,
					typeof object === "object" && object.type === "dict"
						? "A dictionary's keys are strings"
						: `Only lists and dictionaries have keys, not ${aKind(object)}`,
					getExpressionLocation(expr.args[0]!),
					origin,
				);
				return undefined;
			}
			return key >= 0n && key < BigInt(entries.length) ? 1n : 0n;
		}
		env.report(
			Codes.HasKeyType,
			`\`.has_key\` takes a string or numeric key, not ${aKind(key)}`,
			getExpressionLocation(expr.args[1]!),
			origin,
		);
		return undefined;
	}

	const constructed = CONSTRUCTOR_SHAPES[name];
	// `.is_one_of(value, ...alternatives)`: `==` against each; as a contract
	// it claims the alternatives as written ("must be `1`, `2`, or `3`").
	if (name === "is_one_of") {
		if (expr.args.length < 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.is_one_of\` takes a value and at least one alternative, got ${expr.args.length} argument(s)`,
				span,
				origin,
			);
			return undefined;
		}
		const subject = evaluate(expr.args[0]!, env);
		if (subject === undefined) return undefined;
		let found = false;
		const texts: Reason[] = [];
		for (const alternative of expr.args.slice(1)) {
			const candidate = evaluate(alternative, env);
			if (candidate === undefined) return undefined;
			if (
				!found &&
				equalByOperator(subject, candidate, expr.args[0]!, alternative)
			) {
				found = true;
			}
			texts.push({
				kind: "text",
				text: alternativeText(alternative, candidate, env),
			});
		}
		if (env.reasonSlot) {
			const subject = writtenAs(expr.args[0]!, env);
			env.reasonSlot.value =
				texts.length === 1
					? { ...texts[0]!, subject }
					: { kind: "or", reasons: texts, subject };
			if (subject !== undefined) env.reasonSlot.lastSubject = subject;
		}
		return found ? 1n : 0n;
	}
	// `.expect(what[, explain: 1])`: always 0, and in a contract the reason
	// it failed - its own wording, or (`explain`) a name for the
	// alternatives beside it.
	if (name === "expect") {
		if (expr.args.length !== 1 && expr.args.length !== 2) {
			env.report(
				Codes.BuiltinArity,
				`\`.expect\` takes 1 argument, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const explain = explainFlag(expr.args[1], env);
		if (explain === undefined) return undefined;
		const what = evaluate(expr.args[0]!, env);
		if (what === undefined) return undefined;
		if (typeof what !== "string") {
			env.report(
				Codes.StrArgument,
				`\`.expect\` takes a string - what the contract wanted - not ${aKind(what)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		if (env.reasonSlot) {
			// The subject of what came before in the chain, when the chain
			// itself lost it (`.is_int(n) && n % 2 == 0 || .expect("even")`).
			const subject = env.reasonSlot.lastSubject;
			env.reasonSlot.value = explain
				? { kind: "text", text: what, explain: true, subject }
				: { kind: "text", text: what, subject };
		}
		return 0n;
	}
	// `.claim(what, value)`: the value, asserting `what` for a contract's
	// report whichever way it goes (`.expect(what)` is `.claim(what, 0)`).
	if (name === "claim") {
		if (expr.args.length !== 2 && expr.args.length !== 3) {
			env.report(
				Codes.BuiltinArity,
				`\`.claim\` takes 2 arguments, got ${expr.args.length}`,
				span,
				origin,
			);
			return undefined;
		}
		const explain = explainFlag(expr.args[2], env);
		if (explain === undefined) return undefined;
		const what = evaluate(expr.args[0]!, env);
		if (what === undefined) return undefined;
		if (typeof what !== "string") {
			env.report(
				Codes.StrArgument,
				`\`.claim\` takes a string first - what the value asserts - not ${aKind(what)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		}
		if (env.reasonSlot) env.reasonSlot.value = undefined;
		const asserted = evaluate(expr.args[1]!, env);
		// A claim combines like a builtin's ("a byte or an address"); with
		// `explain: 1` it names what it wraps - the value's own reason
		// becomes the note.
		if (env.reasonSlot) {
			const inner = env.reasonSlot.value;
			const subject = inner?.subject ?? writtenAs(expr.args[1]!, env);
			env.reasonSlot.value =
				explain && inner
					? { kind: "named", what, reason: inner, subject }
					: { kind: "is", what, subject };
		}
		return asserted;
	}

	const arity =
		constructed !== undefined && REGISTER_SHAPES.has(constructed) ? 0 : 1;
	if (expr.args.length !== arity) {
		env.report(
			Codes.BuiltinArity,
			`\`.${name}\` takes ${arity} argument(s), got ${expr.args.length}`,
			span,
			origin,
		);
		return undefined;
	}

	// Constructors.
	if (constructed !== undefined) {
		if (REGISTER_SHAPES.has(constructed)) {
			return { type: "operand", shape: constructed };
		}
		const wrapped = evaluate(expr.args[0]!, env);
		if (!checkOperandValue(constructed, wrapped, expr.args[0]!, env)) {
			return undefined;
		}
		return {
			type: "operand",
			shape: constructed,
			value: immediateValue(constructed, wrapped),
		};
	}

	const value = evaluate(expr.args[0]!, env);
	if (value === undefined) return undefined; // defer with the argument
	// The predicates' subject, for reasons: the argument as written.
	const subject = env.reasonSlot ? writtenAs(expr.args[0]!, env) : undefined;

	const tested = PREDICATE_SHAPES[name];
	if (tested !== undefined) {
		return claim(
			env,
			SHAPE_CLAIMS[tested],
			isOperand(value) && value.shape === tested ? 1n : 0n,
			subject,
		);
	}

	switch (name) {
		case "is_simple_operand":
			// A plain value already is the simple operand; only shaped
			// arguments arrive as operand values.
			return claim(
				env,
				"a simple operand",
				isOperand(value) ? 0n : 1n,
				subject,
			);
		case "is_int":
			return claim(
				env,
				"an integer",
				typeof value === "bigint" ? 1n : 0n,
				subject,
			);
		case "is_string":
			return claim(
				env,
				"a string",
				typeof value === "string" ? 1n : 0n,
				subject,
			);
		case "is_addr":
			return claim(env, "an address", isAddressValue(value) ? 1n : 0n, subject);
		// "Would it encode as zero page / absolute?": the mark when there is
		// one (`.zeropage(x)`, `addrsize:`), else the range - the encoder's
		// own decision. An integer (an untyped literal, `.operand_value` of a
		// literal operand) answers by range too. `.attributes(x)::addrsize`
		// still exposes the raw mark (`.null` = unmarked).
		case "is_zeropage":
			return claim(
				env,
				"a zeropage address",
				effectiveAddrsize(value) === 1 ? 1n : 0n,
				subject,
			);
		case "is_absolute":
			return claim(
				env,
				"an absolute address",
				effectiveAddrsize(value) === 2 ? 1n : 0n,
				subject,
			);
		// `.zeropage(x)`/`.absolute(x)`: sugar for `.addr(x, addrsize: N)`.
		case "zeropage":
			return constructAddress(value, { addrsize: 1 }, "`.zeropage`", span, env);
		case "absolute":
			return constructAddress(value, { addrsize: 2 }, "`.absolute`", span, env);
		// `.int(addr)` deliberately lowers a place to its measure;
		// idempotent on integers so generic code can normalize.
		case "int":
			if (typeof value === "bigint") return value;
			if (isAddressValue(value)) return value.base;
			env.report(
				Codes.IntegerType,
				`\`.int\` takes an address or an integer, not ${aKind(value)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		case "sizeof":
			if (isAddressValue(value)) return value.size ?? NULL;
			env.report(
				Codes.SizeofType,
				`\`.sizeof\` takes an address, not ${aKind(value)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		// `.attributes(addr)`: every attribute as a dictionary - the one
		// introspection door that scales. `.sizeof` (ca65's name) and the
		// mark predicates are the only per-attribute conveniences.
		case "attributes":
			if (isAddressValue(value)) {
				const nullable = (v: bigint | number | null): Value =>
					v === null ? NULL : BigInt(v);
				return {
					type: "dict",
					entries: new Map<string, Value>([
						["size", nullable(value.size)],
						["addrsize", nullable(value.addrsize)],
						["addrspace", nullable(value.addrspace)],
						["readable", nullable(value.readable)],
						["writable", nullable(value.writable)],
					]),
				};
			}
			env.report(
				Codes.AttributesType,
				`\`.attributes\` takes an address, not ${aKind(value)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		// The transparent empty: `{}` satisfies both aggregate predicates
		// vacuously, whichever representation it carries.
		case "is_dictionary":
			return claim(
				env,
				"a dictionary",
				typeof value === "object" &&
					(value.type === "dict" ||
						(value.type === "list" && value.entries.length === 0))
					? 1n
					: 0n,
				subject,
			);
		case "is_list":
			return claim(
				env,
				"a list",
				typeof value === "object" &&
					(value.type === "list" ||
						(value.type === "dict" && value.entries.size === 0))
					? 1n
					: 0n,
				subject,
			);
		// `.entries(aggregate)` - a list of `{ key, value }` dictionaries:
		// string keys for a dict (literal/insertion order - note dict
		// *equality* is order-insensitive, but entries iterate as written),
		// integer indices for a list. This is how `.for` gets an index:
		// `.for entry = .entries(list)` with `entry::key`/`entry::value`.
		case "entries": {
			const pair = (key: Value, entryValue: Value | undefined): Value => ({
				type: "dict",
				entries: new Map([
					["key", key],
					["value", entryValue],
				]),
			});
			if (typeof value === "object" && value.type === "dict") {
				if (value.entries.size > 0) {
					return {
						type: "list",
						entries: [...value.entries].map(([key, entryValue]) =>
							pair(key, entryValue),
						),
					};
				}
				return { type: "list", entries: [] }; // the transparent empty
			}
			const listed = listEntries(value);
			if (listed !== undefined) {
				return {
					type: "list",
					entries: listed.map((entryValue, i) => pair(BigInt(i), entryValue)),
				};
			}
			env.report(
				Codes.EntriesType,
				`\`.entries\` takes a dictionary or a list, not ${aKind(value)}`,
				span,
				origin,
			);
			return undefined;
		}
		case "is_function":
			return claim(
				env,
				"a function",
				typeof value === "object" && value.type === "function" ? 1n : 0n,
				subject,
			);
		case "is_operand":
			return claim(env, "an operand", isOperand(value) ? 1n : 0n, subject);
		case "is_null":
			return claim(
				env,
				"`.null`",
				typeof value === "object" && value.type === "null" ? 1n : 0n,
				subject,
			);
		case "name_of":
			if (typeof value === "object" && value.type === "unique")
				return value.name;
			env.report(
				Codes.StrArgument,
				`\`.name_of\` takes a unique value, not ${aKind(value)}`,
				getExpressionLocation(expr.args[0]!),
				origin,
			);
			return undefined;
		case "is_unique":
			return claim(
				env,
				"a unique value",
				typeof value === "object" && value.type === "unique" ? 1n : 0n,
				subject,
			);
		// `.unique(name)`: a value equal only to itself - the same one for
		// this occurrence every pass (its identity is the site), a new one
		// per macro expansion the occurrence was cloned into.
		case "unique": {
			if (typeof value !== "string") {
				env.report(
					Codes.StrArgument,
					`\`.unique\` takes a name (a string, for diagnostics), not ${aKind(value)}`,
					getExpressionLocation(expr.args[0]!),
					origin,
				);
				return undefined;
			}
			const unique: UniqueValue = {
				type: "unique",
				id: `${origin ?? env.moduleId ?? ""}:${expr.nameToken.start}${expr.expansion !== undefined ? `@${expr.expansion}` : ""}`,
				name: value,
			};
			return unique;
		}
		// `.addressing_mode_name(operand)`: the mode an operand would select,
		// spelled the way diagnostics spell modes ("(indirect,X)", "zero
		// page,Y", ...). Shape decides for most; a simple or indexed operand
		// is zero page or absolute by its value - a mark forces, an unmarked
		// place or integer goes by range (unresolved -> unresolved). Without
		// an instruction there is no "relative" or "implied": a branch's
		// target is a simple operand here.
		case "addressing_mode_name": {
			const shape = isOperand(value) ? value.shape : "simple";
			const inner = isOperand(value) ? value.value : value;
			const width = (): "zero page" | "absolute" | undefined => {
				if (inner === undefined) return undefined;
				if (isAddressValue(inner)) {
					if (inner.addrsize === 1) return "zero page";
					if (inner.addrsize === 2) return "absolute";
					return inner.base < 0x100n ? "zero page" : "absolute";
				}
				if (typeof inner === "bigint") {
					return inner >= 0n && inner < 0x100n ? "zero page" : "absolute";
				}
				env.report(
					Codes.OperandType,
					`\`.addressing_mode_name\` takes an operand, not ${aKind(inner)}`,
					getExpressionLocation(expr.args[0]!),
					// An unstamped argument (a caller's spliced register, say) lives
					// in the collecting module, not the builtin's file.
					getExpressionOrigin(expr.args[0]!) ?? env.moduleId ?? origin,
				);
				return undefined;
			};
			switch (shape) {
				case "a":
					return "accumulator";
				case "immediate":
					return "immediate";
				case "indirect":
					return "indirect";
				case "x_indexed_indirect":
					return "(indirect,X)";
				case "indirect_y_indexed":
					return "(indirect),Y";
				case "x_indexed":
				case "y_indexed": {
					const w = width();
					return w === undefined
						? undefined
						: `${w},${shape === "x_indexed" ? "X" : "Y"}`;
				}
				case "simple":
					return width();
			}
			break;
		}
		case "operand_value": {
			// A plain value already is the simple operand (what
			// `.is_simple_operand` says too): identity - so a macro unwraps
			// every argument the same way, `#<.operand_value(in)`.
			if (!isOperand(value)) return value;
			if (REGISTER_SHAPES.has(value.shape)) {
				env.report(
					Codes.OperandValueOfRegister,
					"A register operand wraps no value",
					span,
					origin,
				);
				return undefined;
			}
			return value.value;
		}
		default:
			return undefined;
	}
}

/**
 * Resolve a path (`A::B::C`) in two steps: find the value its root names, then
 * index the remaining keys into it.
 *
 * The root is either a symbol in scope - normally a dictionary - or a
 * *namespace binding* (`.import "m" lib`), which is not itself a value and
 * so spends the first key reaching an export of the bound module. Everything
 * after that is ordinary value indexing, which is what lets a dictionary
 * exported by an imported module chain (`lib::N::V`).
 */
function resolvePath(
	path: FlatPath,
	span: readonly [number, number],
	env: EvalEnv,
): Value | undefined {
	const origin = path.root.origin;
	// `prefixes`: every spelling tried for the root (the root alone, then
	// with leading keys spent as namespace segments). Defined-but-unresolved
	// at any of them means the path is *unresolved*, not undefined - which
	// is what dead code tolerates (`point::member` with `point` a dead
	// group's scope alias, the same way a bare dead label reads).
	const reportUndefined = (display: string, prefixes: readonly string[]) => {
		if (
			env.strict &&
			!prefixes.some((p) => env.isErrored?.(p, origin)) &&
			(env.unresolvedIsError !== false ||
				!prefixes.some((p) => env.isDefined?.(p, origin)))
		) {
			env.report(
				Codes.UndefinedSymbol,
				`Undefined symbol "${display}"`,
				span,
				origin,
				{
					symbol: path.qualified,
				},
			);
		}
	};

	// Each resolve passes its own token's span (root alone, then one key at a
	// time), so reference records stay per-segment: on `lib::N::KEY` the
	// cursor over `lib` finds the binding, over `N` the export, over `KEY`
	// the dictionary entry.
	let value = env.resolve(path.root.text, origin, [
		path.root.start,
		path.root.end,
	]);
	let index = 0;
	let written = path.root.text;
	let seen = path.root.text;
	if (value === undefined) {
		// Not a value in scope; try the namespace-binding reading, spending
		// as many leading keys as it takes to reach a value: a re-exported
		// binding makes intermediate segments namespaces too
		// (`ns::cio::OPEN`), and a namespace is never itself a value. (A
		// root that is defined but merely unresolved this pass also lands
		// here, and gets the same "undefined" answer it would have got
		// anyway.)
		const tried = [written];
		while (value === undefined && index < path.keys.length) {
			const token = path.keyTokens[index]!;
			written += SEP + path.keys[index]!;
			seen += "::" + path.keys[index]!;
			value = env.resolve(written, origin, [token.start, token.end]);
			tried.push(written);
			index++;
		}
		if (value === undefined) {
			reportUndefined(seen, tried);
			return undefined;
		}
	}

	for (; index < path.keys.length; index++) {
		const key = path.keys[index]!;
		const token = path.keyTokens[index]!;
		if (typeof value !== "object" || value.type !== "dict") {
			env.report(
				Codes.NotADictionary,
				`"${seen}" is not a dictionary`,
				span,
				origin,
			);
			return undefined;
		}
		// Keys are statically known, so a missing one is a hard error rather
		// than something that might still resolve on a later pass.
		if (!value.entries.has(key)) {
			env.report(
				Codes.NoSuchDictKey,
				`Dictionary "${seen}" has no entry "${key}"`,
				span,
				origin,
			);
			return undefined;
		}
		written += SEP + key;
		// Purely for reference recording: dict literals define their entries
		// as table symbols under qualified names, so when this path is backed
		// by one, the key's span records against it. The traversal value stays
		// the inline entry (dicts reached through non-symbol routes have no
		// table backing, and record nothing).
		env.resolve(written, origin, [token.start, token.end]);
		value = value.entries.get(key);
		seen += "::" + key;
		if (value === undefined) {
			reportUndefined(seen, [written]); // present, but not resolved (yet)
			return undefined;
		}
	}
	return value;
}

// Nesting depth of an aggregate value (1 for a flat one) - dictionaries and
// lists both count, so mutually-nesting definitions of either kind hit the
// cap instead of deepening forever.
function aggregateDepth(value: Value | undefined): number {
	if (typeof value !== "object") return 0;
	const children =
		value.type === "dict"
			? value.entries.values()
			: value.type === "list"
				? value.entries
				: undefined;
	if (children === undefined) return 0;
	let deepest = 0;
	for (const entry of children) {
		const depth = aggregateDepth(entry);
		if (depth > deepest) deepest = depth;
	}
	return deepest + 1;
}

/** A value's list entries: a list's own, or the transparent empty `{}`'s
 *  (an empty dictionary is the empty list too); undefined = not a list. */
/** The width a value would encode at: its mark, else by range (1 for
 * $00-$FF, 2 otherwise); undefined for a non-address, non-integer. */
function effectiveAddrsize(value: Value): 1 | 2 | 3 | undefined {
	if (isAddressValue(value)) {
		if (value.addrsize !== null) return value.addrsize;
		return value.base >= 0n && value.base < 0x100n ? 1 : 2;
	}
	if (typeof value === "bigint") return value >= 0n && value < 0x100n ? 1 : 2;
	return undefined;
}

/** IEEE CRC-32 (the zlib/PNG polynomial $EDB88320, reflected). */
function crc32(bytes: readonly number[]): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let i = 0; i < 8; i++) {
			crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function listEntries(value: Value): readonly (Value | undefined)[] | undefined {
	if (typeof value !== "object") return undefined;
	if (value.type === "list") return value.entries;
	if (value.type === "dict" && value.entries.size === 0) return [];
	return undefined;
}

interface FlatPath {
	root: Token<"identifier">;
	/** The keys after the root - always at least one. */
	keys: readonly string[];
	/** The keys' tokens, parallel to `keys` (for per-segment spans). */
	keyTokens: readonly Token<"identifier">[];
	qualified: string;
	display: string;
}

// Flatten `A::B::C` to its root identifier and its keys; undefined when the
// path doesn't bottom out at an identifier.
function flattenPath(expr: MemberExpression): FlatPath | undefined {
	const keyTokens: Token<"identifier">[] = [expr.member];
	let object = expr.object;
	while (object.type === "member-expression") {
		keyTokens.unshift(object.member);
		object = object.object;
	}
	if (object.type !== "identifier") return undefined;
	const keys = keyTokens.map((token) => token.text);
	return {
		root: object,
		keys,
		keyTokens,
		qualified: [object.text, ...keys].join(SEP),
		display: [object.text, ...keys].join("::"),
	};
}

// A short display name for a callee in diagnostics.
function calleeName(callee: Expression): string {
	if (callee.type === "identifier") return `"${callee.text}"`;
	if (callee.type === "member-expression") {
		const path = flattenPath(callee);
		if (path) return `"${path.display}"`;
	}
	return "The expression";
}

/** The `=` operator's notion of equality: structural, cross-kind unequal,
 * addresses by (space, base). */
function valuesEqual(a: Value, b: Value): boolean {
	if (isAddressValue(a) && isAddressValue(b)) {
		return a.base === b.base && sameSpace(a, b);
	}
	return isEqual(a, b);
}

function isDict(value: Value | undefined): value is DictValue {
	return (
		typeof value === "object" &&
		value !== null &&
		value.type === "dict" &&
		value.entries.size > 0
	);
}
/** The transparent empty aggregate, `{}` - an empty dict or empty list. */
function isEmpty(value: Value | undefined): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		((value.type === "dict" && value.entries.size === 0) ||
			(value.type === "list" && value.entries.length === 0))
	);
}

function isAddressValue(value: Value | undefined): value is AddressValue {
	return (
		typeof value === "object" && value !== null && value.type === "address"
	);
}

/** The space an address with this mark lives in. Unmarked addresses live in
 * the target CPU's space - 64K for the whole 6502 family today; per-target
 * once the 65816 lands. */
function addressSpace(addrsize: 1 | 2 | 3 | null): bigint {
	return addrsize === null ? 0x10000n : 1n << (8n * BigInt(addrsize));
}

/** Whether two addresses may be compared/measured against each other: same
 * address space, or either unknown (`.null` is the wildcard). */
function sameSpace(a: AddressValue, b: AddressValue): boolean {
	return (
		a.addrspace === null || b.addrspace === null || a.addrspace === b.addrspace
	);
}

function reportCrossSpace(
	verb: string,
	l: AddressValue,
	r: AddressValue,
	expr: InfixExpression,
	env: EvalEnv,
): void {
	env.report(
		Codes.AddressSpaceMismatch,
		`Cannot ${verb} addresses in different address spaces (${l.addrspace} and ${r.addrspace}) - \`.int()\` lowers deliberately`,
		getExpressionLocation(expr),
		getExpressionOrigin(expr),
	);
}

// The location counter wraps in the target's space (the bus has nothing
// beyond it); address *arithmetic* has its own rules in `addressOffset`.
function wrapBase(base: bigint, space: bigint): bigint {
	return ((base % space) + space) % space;
}

/**
 * `addr + int`, `addr - int`, and their wrapping forms `+&`/`-&`. Rules
 * chosen so the static case behaves exactly as the symbolic one will once
 * relocation brings bases the assembler cannot see:
 *
 * - The integer operand (as written, after the operator) must be within
 *   `-32768..65535` - the 16-bit target's range, until tribytes.
 * - The result's width is the larger of the address's and the one the
 *   integer needs (`-128..255` fits a byte) - `zp + 2` stays zeropage,
 *   `zp + 256` is absolute. The offset alone decides, so it is decided at
 *   assembly time either way.
 * - `+`/`-`: the result must fit that width, else an error - at assembly
 *   time here, at link time for a symbolic base (a byte fixup's value is
 *   range-checked; nothing can promote it any more by then).
 * - `+&`/`-&`: the result is reduced modulo the width's space, never a
 *   diagnostic. Macros over zeropage tables meet this all the time.
 *
 * An unmarked address has the target's width (16 bits today), so only a
 * *marked* zeropage address can leave page zero. The mark, the space, and
 * the access flags ride along (they describe the region; an interior
 * pointer is still in it); `size` drops to null - re-wrap to re-attribute.
 */
function addressOffset(
	addr: AddressValue,
	offset: bigint,
	subtract: boolean,
	wrap: boolean,
	expr: InfixExpression,
	env: EvalEnv,
): AddressValue | undefined {
	const addrWidth = addr.addrsize ?? 2;
	if (offset < -32768n || offset > 65535n) {
		env.report(
			Codes.AddressOffsetRange,
			`An address offset is -32768..65535, got ${offset}`,
			infixErrorLocation(expr),
			infixErrorOrigin(expr),
		);
		return undefined;
	}
	const offsetWidth = offset < -128n || offset > 255n ? 2 : 1;
	const width = addrWidth > offsetWidth ? addrWidth : offsetWidth;
	const space = 1n << (8n * BigInt(width));
	const raw = subtract ? addr.base - offset : addr.base + offset;
	let base = raw;
	if (wrap) {
		base = ((raw % space) + space) % space;
	} else if (raw < 0n || raw >= space) {
		const op = expr.operator.type;
		env.report(
			Codes.AddressOverflow,
			`\`${op}\` leaves ${width === 1 ? "page zero" : "the 64K address space"} - \`${op}&\` wraps within it${width === 1 ? ", `.absolute()` widens" : ""}`,
			infixErrorLocation(expr),
			infixErrorOrigin(expr),
		);
		return undefined;
	}
	return {
		type: "address",
		base,
		size: null,
		// Unmarked stays unmarked (its width is the target's anyway); a
		// marked address keeps its mark or is promoted by the offset.
		addrsize: addr.addrsize === null ? null : width === 1 ? 1 : 2,
		addrspace: addr.addrspace,
		readable: addr.readable,
		writable: addr.writable,
	};
}

function compareOrder(
	op: "<" | ">" | "<=" | ">=",
	l: bigint,
	r: bigint,
): bigint {
	switch (op) {
		case "<":
			return l < r ? 1n : 0n;
		case ">":
			return l > r ? 1n : 0n;
		case "<=":
			return l <= r ? 1n : 0n;
		case ">=":
			return l >= r ? 1n : 0n;
	}
}

/** Where `.error(msg, anchor)` points: see the call site's comment. */
function anchorSite(
	anchor: Expression,
	env: EvalEnv,
): { span: readonly [number, number]; file?: string } {
	let inner = anchor;
	while (inner.type === "grouped-expression") inner = inner.expression;
	if (inner.type === "identifier" && inner.origin === undefined) {
		const site = env.argumentSites?.get(inner.text);
		if (site) return site;
	}
	let name: string | undefined;
	let origin: string | undefined;
	if (inner.type === "identifier") {
		name = inner.text;
		origin = inner.origin;
	} else if (inner.type === "member-expression") {
		const keys: string[] = [];
		let object: Expression = inner;
		while (object.type === "member-expression") {
			keys.unshift(object.member.text);
			object = object.object;
		}
		if (object.type === "identifier") {
			name = [object.text, ...keys].join(SEP);
			origin = object.origin;
		}
	}
	if (name !== undefined) {
		const definition = env.definitionOf?.(name, origin ?? env.moduleId);
		if (definition) {
			return {
				span: [definition.start, definition.end],
				file: definition.file,
			};
		}
	}
	return {
		span: getExpressionLocation(anchor),
		file: getExpressionOrigin(anchor) ?? env.moduleId,
	};
}

/** What `.segment(name)` reads: declared attributes plus placement. */
export interface SegmentInfo {
	attributes: SegmentAttributes;
	/** Whether the name was *declared* (`.define_segment`, this pass or the
	 * previous), as opposed to merely used (`.segment "X"` creates a name).
	 * `.has_segment(n, declared: 1)` reads it. */
	declared: boolean;
	/** Rendered *run* base (where labels point) and byte size; `undefined`
	 * = not placed (yet), `null` = discarded (never placed, by decision). */
	base: bigint | null | undefined;
	size: bigint | null | undefined;
	/** Rendered *load* base (where the bytes sit): `undefined` = not placed
	 * (yet), `null` = no bytes anywhere (`.emplace`d, or discarded). */
	loadBase: bigint | null | undefined;
	/** The rendered bytes (previous pass): `undefined` = not rendered (yet),
	 * `null` = none anywhere (`.emplace`d, or discarded). */
	bytes: readonly number[] | null | undefined;
}

/**
 * `.segment(name)`: the segment's attributes as a dictionary -
 * `{ addrspace, readable, writable, addrsize, load, run }`. `run` is where
 * the code expects to execute (labels, `*`); `load` is where its bytes sit
 * in the file's image - the same address under `.emit`, different under
 * `.emit_load`/`.emplace_run`, `.null` for a run-only `.emplace`. Both are
 * `.addr(base, size: rendered size)` carrying the segment's inheritable
 * attributes; a discarded segment has `.null` for both; an unplaced one has
 * them unresolved (the entries settle when render places it).
 */
function segmentValue(
	expr: SegmentExpression,
	argument: Expression,
	env: EvalEnv,
): Value | undefined {
	const name = evaluate(argument, env);
	if (name === undefined) return undefined;
	if (typeof name !== "string") {
		env.report(
			Codes.SegmentNameType,
			`\`.segment()\` takes a segment name, not ${aKind(name)}`,
			getExpressionLocation(argument),
			getExpressionOrigin(argument),
		);
		return undefined;
	}
	if (!env.segmentInfo) {
		env.report(
			Codes.NoCurrentSegment,
			"`.segment(name)` is not available here",
			getExpressionLocation(expr),
			expr.segmentToken.origin,
		);
		return undefined;
	}
	const info = env.segmentInfo(name);
	if (!info) {
		env.report(
			Codes.UnknownSegment,
			`Unknown segment "${name}"`,
			getExpressionLocation(argument),
			getExpressionOrigin(argument),
		);
		return undefined;
	}
	const { attributes } = info;
	const nullable = (v: bigint | number | null): Value =>
		v === null ? NULL : BigInt(v);
	const placeAt = (base: bigint | null | undefined): Value | undefined => {
		if (base === null || info.size === null) return NULL;
		if (base === undefined || info.size === undefined) return undefined;
		return {
			type: "address",
			base: wrapBase(base, addressSpace(null)),
			size: info.size,
			addrsize: null,
			addrspace: attributes.addrspace ?? 0n,
			readable: attributes.readable ?? 1,
			writable: attributes.writable ?? 1,
		};
	};
	const run = placeAt(info.base);
	const load = placeAt(info.loadBase);
	// The bytes: a list, one pass late like the placement (an unresolved
	// list, not a list of unresolveds, until then).
	const bytes: Value | undefined =
		info.bytes === null || info.loadBase === null
			? NULL
			: info.bytes === undefined
				? undefined
				: { type: "list", entries: info.bytes.map((b) => BigInt(b)) };
	return {
		type: "dict",
		entries: new Map<string, Value | undefined>([
			["addrspace", nullable(attributes.addrspace ?? 0n)],
			["readable", nullable(attributes.readable ?? 1)],
			["writable", nullable(attributes.writable ?? 1)],
			["addrsize", nullable(attributes.addrsize ?? 2)],
			["load", load],
			["run", run],
			["bytes", bytes],
		]),
	};
}

/**
 * The address attribute keywords, shared by the `.addr()` constructor,
 * the `:=` attribute tail, and `.define_segment` (which takes `addrspace`
 * only). Table-driven so reserved keys (`meta:`) slot in.
 */
export const ADDRESS_ATTRIBUTES = [
	"size",
	"addrsize",
	"addrspace",
	"readable",
	"writable",
] as const;
/** The attributes a segment may declare: the inheritable ones (its labels
 * and `*` take `addrspace`/`readable`/`writable`), plus `addrsize` - today
 * a placement *constraint* (1 = the segment must render inside zero page,
 * 2 = anywhere; default 2), not yet inherited by its addresses, which still
 * size by their actual values (that inheritance arrives with relocatable
 * segments). Everything but the per-object `size`. */
export const SEGMENT_ATTRIBUTES = [
	"addrspace",
	"readable",
	"writable",
	"addrsize",
] as const;
export type SegmentAttributeKey = (typeof SEGMENT_ATTRIBUTES)[number];
export type SegmentAttributes = Pick<AddressAttributes, SegmentAttributeKey>;
export type AddressAttributeKey = (typeof ADDRESS_ATTRIBUTES)[number];
/** The keyword list as a diagnostic tail: `"size", "addrsize", or ...`. */
export const ADDRESS_ATTRIBUTE_LIST = ADDRESS_ATTRIBUTES.map(
	(k, i, all) => (i === all.length - 1 ? "or " : "") + `"${k}"`,
).join(", ");

export function isAddressAttributeKey(key: string): key is AddressAttributeKey {
	return (ADDRESS_ATTRIBUTES as readonly string[]).includes(key);
}

/** Evaluated address attributes; a missing key means "not given" (the
 * constructor defaults or inherits it). */
export interface AddressAttributes {
	size?: bigint | null;
	addrsize?: 1 | 2 | 3 | null;
	addrspace?: bigint | null;
	readable?: 0 | 1 | null;
	writable?: 0 | 1 | null;
}

/**
 * Evaluate a set of address attribute expressions (keys already validated).
 * Returns `undefined` when any is unresolved (settles later) or wrong-typed
 * (reported) - either way the address can't be built this pass.
 */
export function evaluateAddressAttributes(
	given: ReadonlyMap<AddressAttributeKey, Expression>,
	env: EvalEnv,
	origin?: string,
): AddressAttributes | undefined {
	const result: AddressAttributes = {};
	for (const [key, expr] of given) {
		const value = evaluate(expr, env);
		if (value === undefined) return undefined;
		const isNull = typeof value === "object" && value.type === "null";
		switch (key) {
			case "size":
				if (isNull) result.size = null;
				else if (typeof value === "bigint" && value >= 0n) result.size = value;
				else {
					env.report(
						Codes.AddressCtorType,
						`\`size:\` takes a non-negative integer or \`.null\`, not ${typeof value === "bigint" ? "a negative integer" : aKind(value)}`,
						getExpressionLocation(expr),
						origin,
					);
					return undefined;
				}
				break;
			case "addrsize":
				if (isNull) result.addrsize = null;
				else if (value === 1n || value === 2n || value === 3n) {
					result.addrsize = Number(value) as 1 | 2 | 3;
				} else {
					env.report(
						Codes.AddressCtorType,
						"`addrsize:` is 1 (zeropage), 2 (absolute), 3 (far), or `.null`",
						getExpressionLocation(expr),
						origin,
					);
					return undefined;
				}
				break;
			case "addrspace":
				if (isNull) result.addrspace = null;
				else if (typeof value === "bigint") result.addrspace = value;
				else {
					env.report(
						Codes.AddressCtorType,
						`\`addrspace:\` takes an integer ID or \`.null\`, not ${aKind(value)}`,
						getExpressionLocation(expr),
						origin,
					);
					return undefined;
				}
				break;
			case "readable":
			case "writable":
				// A flag: any integer, by truth; `.null` = unknown (allowed).
				if (isNull) result[key] = null;
				else if (typeof value === "bigint") result[key] = value === 0n ? 0 : 1;
				else {
					env.report(
						Codes.AddressCtorType,
						`\`${key}:\` takes an integer flag or \`.null\`, not ${aKind(value)}`,
						getExpressionLocation(expr),
						origin,
					);
					return undefined;
				}
				break;
		}
	}
	return result;
}

/**
 * Build an address from an integer (fresh: size defaults to 1, addrsize to
 * unmarked, addrspace to 0) or another address (copy-with-overrides).
 * Construction *asserts* the unsigned range - only arithmetic wraps.
 */
export function constructAddress(
	value: Value,
	attributes: AddressAttributes,
	display: string,
	span: readonly [number, number],
	env: EvalEnv,
	origin?: string,
): Value | undefined {
	let base: bigint;
	let finalSize: bigint | null = 1n;
	let finalAddrsize: 1 | 2 | 3 | null = null;
	let finalAddrspace: bigint | null = 0n;
	let finalReadable: 0 | 1 | null = 1;
	let finalWritable: 0 | 1 | null = 1;
	if (typeof value === "bigint") {
		base = value;
	} else if (isAddressValue(value)) {
		base = value.base;
		finalSize = value.size;
		finalAddrsize = value.addrsize;
		finalAddrspace = value.addrspace;
		finalReadable = value.readable;
		finalWritable = value.writable;
	} else {
		env.report(
			Codes.AddressCtorType,
			`${display} takes an integer or an address, not ${aKind(value)}`,
			span,
			origin,
		);
		return undefined;
	}
	if (attributes.size !== undefined) finalSize = attributes.size;
	if (attributes.addrsize !== undefined) finalAddrsize = attributes.addrsize;
	if (attributes.addrspace !== undefined) {
		finalAddrspace = attributes.addrspace;
	}
	if (attributes.readable !== undefined) finalReadable = attributes.readable;
	if (attributes.writable !== undefined) finalWritable = attributes.writable;
	const space = addressSpace(finalAddrsize);
	if (base < 0n || base >= space) {
		const range =
			finalAddrsize === 1
				? "zeropage is $00-$FF"
				: finalAddrsize === 3
					? "far addresses are $000000-$FFFFFF"
					: "the address space is $0000-$FFFF";
		env.report(
			Codes.AddressRange,
			`Address out of range - ${range}`,
			span,
			origin,
		);
		return undefined;
	}
	return {
		type: "address",
		base,
		size: finalSize,
		addrsize: finalAddrsize,
		addrspace: finalAddrspace,
		readable: finalReadable,
		writable: finalWritable,
	};
}

/**
 * Whether an expression is built only from literals. An all-literal
 * expression is "untyped": in a mixed comparison with an address it adopts
 * address-ness (`.if * > $7FFF` stays frictionless) - only *symbolic*
 * integers are type errors, and the fix for those is spelled `:=`.
 */
export function allLiterals(expr: Expression): boolean {
	switch (expr.type) {
		case "decimal":
		case "hexadecimal":
		case "binary":
		case "character":
			return true;
		case "grouped-expression":
			return allLiterals(expr.expression);
		case "prefix-expression":
			return allLiterals(expr.expression);
		case "infix-expression":
			return allLiterals(expr.left) && allLiterals(expr.right);
		case "conditional-expression":
			// The condition only *selects* - the value comes from the arms,
			// so a ternary over literal arms stays untyped even when the
			// condition is symbolic (`lda (flag) ? $10 : $20`).
			return (
				allLiterals(expr.thenExpression) && allLiterals(expr.elseExpression)
			);
		default:
			// A macro argument (`argument`) is not literal text: its value is
			// what it is - promoted to a place where the position said so
			// (a memory shape, an `.operand` parameter), an integer otherwise.
			return false;
	}
}

/** An all-literal integer written as a memory operand is a place: an
 * unmarked address in the conventional space, as `lda 1234` reads it. */
function literalPlace(value: Value, expr: Expression): Value {
	return typeof value === "bigint" &&
		value >= 0n &&
		value <= 0xffffn &&
		allLiterals(expr)
		? {
				type: "address",
				base: value,
				size: null,
				addrsize: null,
				addrspace: 0n,
				readable: 1,
				writable: 1,
			}
		: value;
}

/**
 * The promotion a macro argument gets for the position it was passed to
 * (see `ArgumentExpression`): an all-literal integer passed as a memory
 * operand is a place, as `lda 1234` would make it - an unmarked address
 * in the conventional space; a spread parameter's list promotes each item
 * the same way; anything else is itself.
 */
function promoteArgument(
	value: Value,
	node: Extract<Expression, { type: "argument" }>,
): Value {
	if (node.promote === "value") return literalPlace(value, node.expression);
	if (node.promote === "items") {
		const items =
			node.expression.type === "list-literal" ? node.expression.items : [];
		const entries = listEntries(value);
		if (entries === undefined) return value;
		return {
			type: "list",
			entries: entries.map((entry, i) => {
				const expr = items[i]?.[0];
				return entry !== undefined && expr !== undefined
					? literalPlace(entry, expr)
					: entry;
			}),
		};
	}
	return value;
}

/** Coerce an evaluated operand to a number, reporting if it isn't one. */
/** The value's kind, for type-mismatch messages and equality. */
function kindOfValue(
	value: Value,
):
	| "integer"
	| "string"
	| "function"
	| "dictionary"
	| "list"
	| "operand"
	| "address"
	| "runtime"
	| "unique"
	| "null" {
	if (typeof value === "bigint") return "integer";
	if (typeof value === "object" && value.type === "runtime") return "runtime";
	if (typeof value === "object" && value.type === "unique") return "unique";
	if (typeof value === "string") return "string";
	if (value.type === "function") return "function";
	if (value.type === "dict") return "dictionary";
	if (value.type === "list") return "list";
	if (value.type === "address") return "address";
	if (value.type === "null") return "null";
	return "operand";
}

/** The kind with its article, for prose messages. */
export function aKind(value: Value): string {
	const kind = kindOfValue(value);
	// The transparent `{}` is both the empty dictionary and the empty list;
	// naming it one of them misleads (`{} + "x"` is not a merge attempt).
	if (isEmpty(value)) return "an empty `{}`";
	if (kind === "operand") return "an operand";
	if (kind === "runtime") {
		const rt = value as RuntimeValue;
		return rt.text
			? "a run-time string"
			: rt.blob
				? `run-time ${rt.blob}`
				: "a run-time expression";
	}
	if (kind === "unique")
		return `the unique value \`${(value as UniqueValue).name}\``;
	if (kind === "address") return "an address";
	if (kind === "integer") return "an integer";
	if (kind === "null") return "null";
	return `a ${kind}`;
}

function asNumber(
	value: Value | undefined,
	expr: Expression,
	env: EvalEnv,
): bigint | undefined {
	if (typeof value === "string") {
		env.report(
			Codes.ExpectedNumber,
			"Expected an integer, got a string",
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}
	if (typeof value === "object") {
		if (value.type === "runtime") {
			if (value.text || value.blob) return reportRuntimeText(expr, env);
			env.report(
				Codes.RuntimeOnlyTerm,
				"The expression has run-time terms (a register, `.rt::byte`) - only `.rttrace`/`.rtassert` can evaluate it",
				getExpressionLocation(expr),
				getExpressionOrigin(expr),
			);
			return undefined;
		}
		env.report(
			Codes.ExpectedNumber,
			`Expected an integer, got ${aKind(value)}`,
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}
	return value; // bigint | undefined
}

// ---- Run-time values -----------------------------------------------------

// Registers and flags share one flat key set; each serializes as its own
// zero-arg operator. `b` is the CPU's internal B latch (the value a pushed
// status byte would carry), not a real register bit.
// `cycles`: CPU cycles executed since reset (DMA-halted cycles excluded);
// `clocks`: machine clock cycles elapsed, halts included - what a frame or
// scan-line budget counts. A host without the counter errors at the record.
const RT_KEYS: ReadonlySet<string> = new Set(
	["a", "x", "y", "s", "p", "pc"]
		.concat(["n", "z", "c", "v", "d", "i", "b"])
		.concat(["cycles", "clocks"]),
);

// Branch-mnemonic condition codes, as flag aliases (`.rt::eq` is what BEQ
// would take) - pure sugar over the flag operators, so the run-time
// evaluator never sees them.
const RT_CONDITIONS: Record<string, DebugOp> = {
	eq: ["z"],
	ne: ["not", ["z"]],
	cs: ["c"],
	cc: ["not", ["c"]],
	mi: ["n"],
	pl: ["not", ["n"]],
	vs: ["v"],
	vc: ["not", ["v"]],
};

export function runtime(tree: DebugOp): RuntimeValue {
	return { type: "runtime", tree };
}

/** The display name of a run-time function's internal builtin name. */
function rtDisplay(name: string): string {
	return `.rt::${name.replace(/^rt_/, "")}`;
}

/** `.rt::byte/word/int/uint` - a run-time integer read from memory. */
function rtRead(
	name: "rt_byte" | "rt_word" | "rt_int" | "rt_uint",
	expr: Extract<Expression, { type: "builtin-call" }>,
	env: EvalEnv,
): Value | undefined {
	const span = getExpressionLocation(expr);
	const origin = expr.nameToken.origin;
	const fixed = name === "rt_byte" ? 1n : name === "rt_word" ? 2n : undefined;
	const maxArgs = fixed === undefined ? 2 : 1;
	if (expr.args.length < 1 || expr.args.length > maxArgs) {
		env.report(
			Codes.BuiltinArity,
			`\`${rtDisplay(name)}\` takes ${maxArgs === 1 ? "1 argument" : "1-2 arguments"}, got ${expr.args.length}`,
			span,
			origin,
		);
		return undefined;
	}
	const addressValue = evaluate(expr.args[0]!, env);
	if (addressValue === undefined) return undefined;
	let size = fixed;
	if (size === undefined) {
		const sizeExpr = expr.args[1];
		if (sizeExpr !== undefined) {
			const sizeValue = evaluate(sizeExpr, env);
			if (sizeValue === undefined) return undefined;
			if (typeof sizeValue !== "bigint" || sizeValue < 1n || sizeValue > 8n) {
				env.report(
					Codes.ReadSize,
					`\`${rtDisplay(name)}\` size must be an integer from 1 to 8 bytes`,
					getExpressionLocation(sizeExpr),
					getExpressionOrigin(sizeExpr),
				);
				return undefined;
			}
			size = sizeValue;
		} else if (isAddressValue(addressValue) && addressValue.size !== null) {
			size = addressValue.size;
		} else {
			env.report(
				Codes.ReadSize,
				isRuntimeValue(addressValue)
					? `\`${rtDisplay(name)}\` needs a size for a run-time address - \`${rtDisplay(name)}(addr, size)\``
					: `\`${rtDisplay(name)}\` needs a size: the address has none - \`${rtDisplay(name)}(addr, size)\`, or an address with \`size:\` / a label's run`,
				getExpressionLocation(expr.args[0]!),
				getExpressionOrigin(expr.args[0]!),
			);
			return undefined;
		}
	}
	const address = runtimeOperand(addressValue, expr.args[0]!, env);
	if (address === undefined) return undefined;
	return runtime([name === "rt_int" ? "int" : "uint", address, Number(size)]);
}

/** `.rt::bytes(p, n)` / `.rt::text(p, n[, until: b])` - a run-time blob:
 * the size defaults to the address's own; `.null` with `until:` is
 * unbounded (the host caps it). */
function rtBlob(
	name: "rt_bytes" | "rt_text",
	expr: Extract<Expression, { type: "builtin-call" }>,
	env: EvalEnv,
): Value | undefined {
	const kind = name === "rt_bytes" ? "bytes" : "text";
	const shown = rtDisplay(name);
	const spec = SIGNATURES.get(name)!;
	const bound = bindArguments(
		spec.params.map((p) => ({
			name: p.name,
			hasDefault: p.default !== undefined,
			keywordOnly: p.keywordOnly === true,
		})),
		expr.args.map((arg, i) => ({
			value: arg,
			name: expr.argNames[i] ?? undefined,
			span: getExpressionLocation(arg),
		})),
		`\`${shown}\``,
		getExpressionLocation(expr),
		(code, message, span) =>
			env.report(code, message, span, expr.nameToken.origin),
		undefined,
		isBlankArgument,
	);
	if (!bound) return undefined;
	const addressExpr = bound[0]!;
	const sizeExpr = bound[1];
	const untilExpr = kind === "text" ? bound[2] : undefined;
	let until: DebugExpr | undefined;
	if (untilExpr !== undefined) {
		const value = evaluate(untilExpr, env);
		if (value === undefined) return undefined;
		if (typeof value !== "bigint" || value < 0n || value > 255n) {
			env.report(
				Codes.DumpSize,
				`\`${shown}\` \`until:\` is the terminator byte value (0..255), not an address`,
				getExpressionLocation(untilExpr),
				getExpressionOrigin(untilExpr),
			);
			return undefined;
		}
		until = runtimeConstant(value);
	}
	const addressValue = evaluate(addressExpr, env);
	if (addressValue === undefined) return undefined;
	let size: DebugExpr;
	if (sizeExpr !== undefined) {
		const sizeValue = evaluate(sizeExpr, env);
		if (sizeValue === undefined) return undefined;
		if (typeof sizeValue === "object" && sizeValue.type === "null") {
			if (until === undefined) {
				env.report(
					Codes.DumpSize,
					`\`${shown}\` needs a size - \`.null\` (unbounded) is only allowed with \`until:\``,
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
	} else if (isAddressValue(addressValue) && addressValue.size !== null) {
		size = runtimeConstant(addressValue.size);
	} else {
		env.report(
			Codes.DumpSize,
			isRuntimeValue(addressValue)
				? `\`${shown}\` needs a size for a run-time address - \`${shown}(addr, count)\``
				: `\`${shown}\` needs a size: the address has none - \`${shown}(addr, count)\`, or an address with \`size:\` / a label's run`,
			getExpressionLocation(addressExpr),
			getExpressionOrigin(addressExpr),
		);
		return undefined;
	}
	const address = runtimeOperand(addressValue, addressExpr, env);
	if (address === undefined) return undefined;
	const tree: DebugOp = [kind, address, size];
	if (until !== undefined) tree.push(until);
	return { type: "runtime", tree, blob: kind };
}

/** A static value as the other side of a blob comparison: a byte list or
 * a string (encoded through the target encoding) folds to a constant
 * blob; a run-time value contributes its tree. */
function blobOperand(
	value: Value,
	expr: Expression,
	env: EvalEnv,
): DebugExpr | undefined {
	if (isRuntimeValue(value)) {
		return value.text ? reportRuntimeText(expr, env) : value.tree;
	}
	let bytes: number[] | undefined;
	if (typeof value === "string") {
		const encoded = encodeText(value, (env.target ?? TARGETS.generic).encoding);
		if (encoded.errors.length > 0) {
			for (const error of encoded.errors) {
				env.report(
					Codes.EncodeError,
					error,
					getExpressionLocation(expr),
					getExpressionOrigin(expr),
				);
			}
			return undefined;
		}
		bytes = [...encoded.bytes];
	} else {
		const items = listEntries(value);
		if (items !== undefined) {
			bytes = [];
			for (const item of items) {
				if (item === undefined) return undefined;
				if (typeof item !== "bigint" || item < -128n || item > 255n) {
					env.report(
						Codes.ByteListType,
						"Bytes compare against a list of byte values (-128..255) or a string",
						getExpressionLocation(expr),
						getExpressionOrigin(expr),
					);
					return undefined;
				}
				bytes.push(Number(item & 0xffn));
			}
		}
	}
	if (bytes === undefined) {
		env.report(
			Codes.BlobOperator,
			`Run-time bytes compare against bytes: another \`.rt::bytes\`/\`.rt::text\`, a mark, a byte list, or a string - not ${aKind(value)}`,
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}
	return ["lit", ...bytes];
}

/** A run-time string: text the host formats when the record fires. */
function runtimeText(tree: DebugOp): RuntimeValue {
	return { type: "runtime", tree, text: true };
}

/** Report a run-time string used as a number (arithmetic, `.rt::byte`,
 * an assert condition); only an item position takes one. */
function reportRuntimeText(expr: Expression, env: EvalEnv): undefined {
	env.report(
		Codes.RuntimeText,
		"A run-time string or bytes value (`.str`/`.hex` of a run-time value, `.rt::bytes`, `.rt::text`) is not a number - it can be a `.rttrace`/`.rtassert` item, and bytes compare with `==`/`!=`",
		getExpressionLocation(expr),
		getExpressionOrigin(expr),
	);
	return undefined;
}

export function isRuntimeValue(
	value: Value | undefined,
): value is RuntimeValue {
	return (
		typeof value === "object" && value !== null && value.type === "runtime"
	);
}

/** A constant in the sidecar's form: exact as a JSON number, or a
 * decimal-string node past JSON's exact-integer range. */
export function runtimeConstant(value: bigint): DebugExpr {
	if (
		value >= BigInt(Number.MIN_SAFE_INTEGER) &&
		value <= BigInt(Number.MAX_SAFE_INTEGER)
	) {
		return Number(value);
	}
	return ["num", value.toString()];
}

/**
 * A value as an operand of a run-time tree: an integer is a constant, an
 * address lowers to its base (`.rt::byte(label)` reads the place), a run-time
 * value contributes its tree. Anything else is the usual type error.
 */
export function runtimeOperand(
	value: Value | undefined,
	expr: Expression,
	env: EvalEnv,
): DebugExpr | undefined {
	if (value === undefined) return undefined;
	if (isRuntimeValue(value)) {
		return value.text || value.blob ? reportRuntimeText(expr, env) : value.tree;
	}
	if (isAddressValue(value)) return runtimeConstant(value.base);
	const number = asNumber(value, expr, env);
	return number === undefined ? undefined : runtimeConstant(number);
}

/** An infix operation with a run-time side: the tree, with the operator
 * under the name the emulator's evaluator knows (spasm's own). */
function runtimeInfix(
	op: InfixExpression["operator"]["type"],
	lv: Value,
	rv: Value,
	expr: InfixExpression,
	env: EvalEnv,
): Value | undefined {
	if (op === "+&" || op === "-&") {
		env.report(
			Codes.WrapRequiresAddress,
			`\`${op}\` wraps an address within its width - a run-time term has none`,
			infixErrorLocation(expr),
			infixErrorOrigin(expr),
		);
		return undefined;
	}
	// Blobs: equality only, against bytes of some kind.
	const lb = isRuntimeValue(lv) && lv.blob !== undefined;
	const rb = isRuntimeValue(rv) && rv.blob !== undefined;
	if (lb || rb) {
		if (op !== "=" && op !== "!=") {
			env.report(
				Codes.BlobOperator,
				`Run-time bytes (\`.rt::bytes\`/\`.rt::text\`) compare with \`==\` and \`!=\` only - not \`${op}\``,
				infixErrorLocation(expr),
				infixErrorOrigin(expr),
			);
			return undefined;
		}
		const l = blobOperand(lv, expr.left, env);
		const r = blobOperand(rv, expr.right, env);
		if (l === undefined || r === undefined) return undefined;
		return runtime([op, l, r]);
	}
	const l = runtimeOperand(lv, expr.left, env);
	const r = runtimeOperand(rv, expr.right, env);
	if (l === undefined || r === undefined) return undefined;
	return runtime([op, l, r]);
}

function prefix(expr: PrefixExpression, env: EvalEnv): Value | undefined {
	// `!` negates the operand's contract proposition too.
	const slot = expr.operator.type === "!" ? env.reasonSlot : undefined;
	if (slot) slot.value = undefined;
	const value = evaluate(expr.expression, env);
	if (value === undefined) return undefined;
	if (isOperand(value)) {
		env.report(
			Codes.OperandOperator,
			`Unary \`${expr.operator.type}\` is not defined on operands - \`.operand_value()\` takes the value out`,
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}
	if (isRuntimeValue(value)) {
		switch (expr.operator.type) {
			case "+":
				return value;
			case "-":
				return runtime(["neg", value.tree]);
			case "<":
				return runtime(["lo", value.tree]);
			case ">":
				return runtime(["hi", value.tree]);
			case "!":
				return runtime(["not", value.tree]);
			case "~":
				return runtime(["cpl", value.tree]);
		}
	}
	if (isAddressValue(value)) {
		// `<`/`>` are the blessed extractors, and they *lower*: a byte of an
		// address is a measure, not a place. Everything else must lower
		// explicitly.
		switch (expr.operator.type) {
			case "<":
				return value.base & 0xffn;
			case ">":
				return (value.base >> 8n) & 0xffn;
			default:
				env.report(
					Codes.AddressOperator,
					`Unary \`${expr.operator.type}\` is not defined on addresses - use \`<\`/\`>\` to take bytes, or \`.int()\` to lower deliberately`,
					getExpressionLocation(expr),
					getExpressionOrigin(expr),
				);
				return undefined;
		}
	}
	const v = asNumber(value, expr.expression, env);
	if (v === undefined) return undefined;
	switch (expr.operator.type) {
		case "+":
			return v;
		case "-":
			return -v;
		case "<":
			return v & 0xffn; // low byte
		case ">":
			return (v >> 8n) & 0xffn; // high byte
		case "!":
			if (slot) {
				slot.value = slot.value && {
					kind: "not",
					reason: slot.value,
					subject: slot.value.subject,
				};
			}
			return v === 0n ? 1n : 0n;
		case "~":
			// Arbitrary-precision complement: ~$0C is -$0D, and the byte/word
			// truncation does the right thing ($F3) by arithmetic.
			return ~v;
	}
}

// An infix *type* error is about the operation: when a side was spliced in
// by macro expansion (the expression's written span then covers the body's
// parameter occurrence too), the operator alone is the honest anchor.
function infixErrorLocation(expr: InfixExpression): readonly [number, number] {
	return mixedSources(expr)
		? [expr.operator.start, expr.operator.end]
		: getExpressionLocation(expr);
}
function infixErrorOrigin(expr: InfixExpression): string | undefined {
	return mixedSources(expr) ? expr.operator.origin : getExpressionOrigin(expr);
}

/**
 * Operators with an operand value on a side. An *indexed* operand
 * (`base,x`/`base,y`) has one arithmetic: its base's. `I + n`/`I - n` (and
 * the wrapping forms) move the base by the address-offset rules and keep
 * the shape - `sta dst + 1` in a word-move body works for a simple and an
 * indexed `dst` alike, overflow errors included. Two operands of the *same*
 * shape subtract to their bases' distance and order by their bases (same
 * space); shapes that differ, or an operand against a plain address, are
 * errors - `.operand_value()` takes the places out for anything else. Two
 * places never add. Every other operator, and every other shape (the
 * immediate, the indirect pointers, the accumulator), is an error: there is
 * nothing an operator could mean there that `.operand_value()` doesn't say
 * more clearly. (`=`/`!=` never get here - they are structural.)
 */
function operandInfix(
	op: InfixExpression["operator"]["type"],
	lv: Value,
	rv: Value,
	expr: InfixExpression,
	env: EvalEnv,
): Value | undefined {
	const fail = (code: string, message: string): undefined => {
		env.report(code, message, infixErrorLocation(expr), infixErrorOrigin(expr));
		return undefined;
	};
	const indexed = (v: Value): v is OperandValue & { value: AddressValue } =>
		isOperand(v) &&
		(v.shape === "x_indexed" || v.shape === "y_indexed") &&
		isAddressValue(v.value);
	const arithmetic = op === "+" || op === "-" || op === "+&" || op === "-&";
	const ordering = op === "<" || op === ">" || op === "<=" || op === ">=";
	if (!arithmetic && !ordering) {
		return fail(
			Codes.OperandOperator,
			`\`${op}\` is not defined on operands - \`.operand_value()\` takes the value out`,
		);
	}
	const li = indexed(lv);
	const ri = indexed(rv);
	if ((isOperand(lv) && !li) || (isOperand(rv) && !ri)) {
		const odd = isOperand(lv) && !li ? lv : (rv as OperandValue);
		return fail(
			Codes.OperandOperator,
			`\`${op}\` is not defined on ${odd.shape === "immediate" ? "an immediate" : odd.shape === "a" ? "the accumulator" : "an indirect"} operand - \`.operand_value()\` takes the value out`,
		);
	}
	// Indexed with an integer: the base moves, the shape stays; an order
	// against an integer means nothing (as for addresses).
	if ((li && typeof rv === "bigint") || (ri && typeof lv === "bigint")) {
		if (ordering) {
			return fail(
				Codes.AddressOperator,
				"Cannot order a place against an integer - `.int()` lowers deliberately",
			);
		}
	}
	if (li && typeof rv === "bigint") {
		const moved = addressOffset(
			lv.value,
			rv,
			op === "-" || op === "-&",
			op === "+&" || op === "-&",
			expr,
			env,
		);
		return moved && { type: "operand", shape: lv.shape, value: moved };
	}
	if (ri && typeof lv === "bigint" && (op === "+" || op === "+&")) {
		const moved = addressOffset(rv.value, lv, false, op === "+&", expr, env);
		return moved && { type: "operand", shape: rv.shape, value: moved };
	}
	if (ri && typeof lv === "bigint") {
		return fail(
			Codes.AddressOperator,
			"Cannot subtract a place from an integer - `.int()` lowers deliberately",
		);
	}
	// Two places: same shape only, and never added.
	if (li && ri) {
		if (op === "+" || op === "+&") {
			return fail(
				Codes.AddressAddAddress,
				"Cannot add two places - only distances (`-`, `-&`) combine them",
			);
		}
		if (lv.shape !== rv.shape) {
			return fail(
				Codes.OperandShapeMismatch,
				`Cannot ${ordering ? "order" : "subtract"} operands of different shapes - \`.operand_value()\` takes the places out`,
			);
		}
		if (!sameSpace(lv.value, rv.value)) {
			reportCrossSpace(
				ordering ? "order" : "take the distance between",
				lv.value,
				rv.value,
				expr,
				env,
			);
			return undefined;
		}
		if (ordering) return compareOrder(op, lv.value.base, rv.value.base);
		if (op === "-") return lv.value.base - rv.value.base;
		const width = Math.max(lv.value.addrsize ?? 2, rv.value.addrsize ?? 2);
		const space = 1n << (8n * BigInt(width));
		return (((lv.value.base - rv.value.base) % space) + space) % space;
	}
	// An indexed operand against a plain address (or a string, a list...).
	const other = li ? rv : lv;
	if (isAddressValue(other)) {
		return fail(
			Codes.OperandShapeMismatch,
			`Cannot ${op === "+" || op === "+&" ? "add" : ordering ? "order" : "subtract"} an indexed operand ${op === "+" || op === "+&" ? "and" : ordering ? "against" : "and"} a plain address - \`.operand_value()\` takes the place out`,
		);
	}
	return fail(
		Codes.OperandOperator,
		`\`${op}\` takes an integer${ordering ? "" : " or an operand of the same shape"} here, not ${aKind(other)}`,
	);
}

/**
 * `=`'s equality. Two addresses are the same place if their (space, base)
 * agree - the same window offset in different banks is a different place,
 * an unknown (`.null`) space is compatible with any; size/addrsize are
 * metadata, and `.if * = start` must not care how `start` was sized. (The
 * fixpoint's `isEqual` stays fully structural.) An all-literal side is
 * untyped and adopts, so `.assert CIOV = $E456` asks the question it looks
 * like it asks; a *symbolic* integer stays a different kind and compares
 * unequal, like any other cross-kind equality.
 */
function equalByOperator(
	lv: Value,
	rv: Value,
	leftExpr: Expression,
	rightExpr: Expression,
): boolean {
	if (isAddressValue(lv) && isAddressValue(rv)) {
		return lv.base === rv.base && sameSpace(lv, rv);
	}
	if (isAddressValue(lv) && typeof rv === "bigint" && allLiterals(rightExpr)) {
		return lv.base === rv;
	}
	if (isAddressValue(rv) && typeof lv === "bigint" && allLiterals(leftExpr)) {
		return rv.base === lv;
	}
	return isEqual(lv, rv);
}

/** An `.is_one_of` alternative as the report quotes it: a string literal
 * as its value in double quotes, anything else as written, in backticks
 * (a spread-in value, which has no text, by its value). */
function alternativeText(expr: Expression, value: Value, env: EvalEnv): string {
	if (expr.type === "string" && typeof value === "string") {
		return JSON.stringify(value);
	}
	if (expr.type !== "value-literal") {
		const source = env.sourceOf?.(
			getExpressionOrigin(expr) ?? env.moduleId ?? "",
		);
		if (source !== undefined) {
			const [start, end] = getExpressionLocation(expr);
			return `\`${source.slice(start, end)}\``;
		}
	}
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "bigint") return `\`${value}\``;
	if (isAddressValue(value)) {
		return `\`$${value.base.toString(16).toUpperCase()}\``;
	}
	if (typeof value === "object" && value.type === "unique") {
		return `\`.unique("${value.name}")\``;
	}
	return aKind(value);
}

function infix(expr: InfixExpression, env: EvalEnv): Value | undefined {
	const op = expr.operator.type;

	// Logical operators short-circuit, so they can resolve even when the right
	// side can't (e.g. `0 && forward_ref`).
	if (op === "&&" || op === "||") {
		if (env.reasonSlot) env.reasonSlot.value = undefined;
		const lv = evaluate(expr.left, env);
		if (lv === undefined) return undefined;
		if (isRuntimeValue(lv)) {
			const rv = evaluate(expr.right, env);
			if (rv === undefined) return undefined;
			return runtimeInfix(op, lv, rv, expr, env);
		}
		const l = asNumber(lv, expr.left, env);
		if (l === undefined) return undefined;
		// Contract reasons: the side that decided carries the proposition
		// (short-circuit: its reason stands); both sides evaluated combine.
		const slot = env.reasonSlot;
		const pl = slot?.value;
		if (op === "&&" && l === 0n) return 0n;
		if (op === "||" && l !== 0n) return 1n;
		if (slot) slot.value = undefined;
		const rv = evaluate(expr.right, env);
		if (rv === undefined) return undefined;
		if (isRuntimeValue(rv)) return runtimeInfix(op, lv, rv, expr, env);
		const r = asNumber(rv, expr.right, env);
		if (r === undefined) return undefined;
		if (slot) {
			const pr = slot.value;
			slot.value =
				r === 0n
					? op === "&&"
						? pr // `A && B`, B failed: B's reason
						: orReason(pl, pr) // `A || B`, both failed
					: op === "&&"
						? pl && pr
							? combineReasons("and", pl, pr) // both held
							: undefined
						: pr; // `A || B`, B held
		}
		return r === 0n ? 0n : 1n;
	}

	// Equality is structural, works for every value kind (strings, operand
	// values, dictionaries, null; functions by identity), and never coerces:
	// values of different kinds are simply unequal. That is what makes
	// `channel = .immediate_operand(0)` a total dispatch over
	// dynamically-kinded macro arguments, and `foo = .null` a presence test.
	if (op === "=" || op === "!=") {
		const lv = evaluate(expr.left, env);
		const rv = evaluate(expr.right, env);
		if (lv === undefined || rv === undefined) return undefined;
		// A run-time side makes a run-time comparison (`.a = 3` in an assert).
		if (isRuntimeValue(lv) || isRuntimeValue(rv)) {
			return runtimeInfix(op, lv, rv, expr, env);
		}
		return (op === "=") === equalByOperator(lv, rv, expr.left, expr.right)
			? 1n
			: 0n;
	}

	// `+` also concatenates - strings with strings, lists with lists (the
	// transparent `{}` counts as an empty list). Same-type only: mixing a
	// string or list with anything else is an error, never a coercion.
	if (op === "+") {
		const lv = evaluate(expr.left, env);
		const rv = evaluate(expr.right, env);
		if (lv === undefined || rv === undefined) return undefined;
		if (isRuntimeValue(lv) || isRuntimeValue(rv)) {
			// The common slip: a message joined to a run-time value.
			if (typeof lv === "string" || typeof rv === "string") {
				env.report(
					Codes.ConcatType,
					"Cannot join a string and a run-time value with `+` - make the value its own `.rttrace`/`.rtassert` item (`.str(value)` formats it)",
					infixErrorLocation(expr),
					infixErrorOrigin(expr),
				);
				return undefined;
			}
			return runtimeInfix(op, lv, rv, expr, env);
		}
		if (isOperand(lv) || isOperand(rv)) {
			return operandInfix(op, lv, rv, expr, env);
		}
		if (typeof lv === "string" || typeof rv === "string") {
			if (typeof lv !== "string" || typeof rv !== "string") {
				env.report(
					Codes.ConcatType,
					`Cannot add ${aKind(lv)} and ${aKind(rv)} - \`+\` combines like with like: strings, lists, or dictionaries`,
					infixErrorLocation(expr),
					infixErrorOrigin(expr),
				);
				return undefined;
			}
			return lv + rv;
		}
		// Dictionaries merge, the right side's keys winning (JS spread:
		// `defaults + overrides`); the transparent `{}` merges as empty.
		const lDict = isDict(lv);
		const rDict = isDict(rv);
		if ((lDict && rDict) || (lDict && isEmpty(rv)) || (rDict && isEmpty(lv))) {
			const entries = new Map<string, Value | undefined>();
			if (lDict) for (const [k, v] of lv.entries) entries.set(k, v);
			if (rDict) for (const [k, v] of rv.entries) entries.set(k, v);
			return { type: "dict", entries };
		}
		if (lDict || rDict) {
			env.report(
				Codes.ConcatType,
				`Cannot add ${aKind(lv)} and ${aKind(rv)} - \`+\` combines like with like: strings, lists, or dictionaries`,
				infixErrorLocation(expr),
				infixErrorOrigin(expr),
			);
			return undefined;
		}
		const lList = listEntries(lv);
		const rList = listEntries(rv);
		if (lList !== undefined || rList !== undefined) {
			if (lList === undefined || rList === undefined) {
				env.report(
					Codes.ConcatType,
					`Cannot add ${aKind(lv)} and ${aKind(rv)} - \`+\` combines like with like: strings, lists, or dictionaries`,
					infixErrorLocation(expr),
					infixErrorOrigin(expr),
				);
				return undefined;
			}
			return { type: "list", entries: [...lList, ...rList] };
		}
		if (isAddressValue(lv) || isAddressValue(rv)) {
			if (isAddressValue(lv) && isAddressValue(rv)) {
				env.report(
					Codes.AddressAddAddress,
					"Cannot add two addresses - only distances (`-`) combine places",
					infixErrorLocation(expr),
					infixErrorOrigin(expr),
				);
				return undefined;
			}
			const addr = isAddressValue(lv) ? lv : (rv as AddressValue);
			const otherValue = isAddressValue(lv) ? rv : lv;
			const otherExpr = isAddressValue(lv) ? expr.right : expr.left;
			const offset = asNumber(otherValue, otherExpr, env);
			if (offset === undefined) return undefined;
			return addressOffset(addr, offset, false, false, expr, env);
		}
		const lNum = asNumber(lv, expr.left, env);
		const rNum = asNumber(rv, expr.right, env);
		if (lNum === undefined || rNum === undefined) return undefined;
		return lNum + rNum;
	}

	// The wrapping forms exist for addresses only - an integer has no width
	// to wrap in. `addr -& addr` is the distance modulo the wider side's
	// space (a ring's `head -& tail`).
	if (op === "+&" || op === "-&") {
		const lv = evaluate(expr.left, env);
		const rv = evaluate(expr.right, env);
		if (lv === undefined || rv === undefined) return undefined;
		if (isOperand(lv) || isOperand(rv)) {
			return operandInfix(op, lv, rv, expr, env);
		}
		if (isAddressValue(lv) && isAddressValue(rv)) {
			if (op === "+&") {
				env.report(
					Codes.AddressAddAddress,
					"Cannot add two addresses - only distances (`-`, `-&`) combine places",
					infixErrorLocation(expr),
					infixErrorOrigin(expr),
				);
				return undefined;
			}
			if (!sameSpace(lv, rv)) {
				reportCrossSpace("take the distance between", lv, rv, expr, env);
				return undefined;
			}
			const width = Math.max(lv.addrsize ?? 2, rv.addrsize ?? 2);
			const space = 1n << (8n * BigInt(width));
			return (((lv.base - rv.base) % space) + space) % space;
		}
		if (isAddressValue(lv) || (op === "+&" && isAddressValue(rv))) {
			const addr = isAddressValue(lv) ? lv : (rv as AddressValue);
			const otherValue = isAddressValue(lv) ? rv : lv;
			const otherExpr = isAddressValue(lv) ? expr.right : expr.left;
			const offset = asNumber(otherValue, otherExpr, env);
			if (offset === undefined) return undefined;
			return addressOffset(addr, offset, op === "-&", true, expr, env);
		}
		env.report(
			isAddressValue(rv) ? Codes.AddressOperator : Codes.WrapRequiresAddress,
			isAddressValue(rv)
				? "Cannot subtract an address from an integer - `.int()` lowers deliberately"
				: `\`${op}\` wraps an address within its width - integers have no width (\`& $FF\` masks one)`,
			infixErrorLocation(expr),
			infixErrorOrigin(expr),
		);
		return undefined;
	}

	const lv = evaluate(expr.left, env);
	const rv = evaluate(expr.right, env);
	if (lv === undefined || rv === undefined) return undefined;

	if (isRuntimeValue(lv) || isRuntimeValue(rv)) {
		return runtimeInfix(op, lv, rv, expr, env);
	}
	if (isOperand(lv) || isOperand(rv)) {
		return operandInfix(op, lv, rv, expr, env);
	}

	if (isAddressValue(lv) || isAddressValue(rv)) {
		if (op === "-") {
			// `addr - addr` is a distance (signed integer) - meaningful only
			// within one address space; `addr - int` moves the place,
			// wrapping in its space.
			if (isAddressValue(lv) && isAddressValue(rv)) {
				if (!sameSpace(lv, rv)) {
					reportCrossSpace("take the distance between", lv, rv, expr, env);
					return undefined;
				}
				return lv.base - rv.base;
			}
			if (isAddressValue(lv)) {
				const offset = asNumber(rv, expr.right, env);
				if (offset === undefined) return undefined;
				return addressOffset(lv, offset, true, false, expr, env);
			}
			// An all-literal left side is untyped and adopts address-ness:
			// `$2000 - *` is the classic fill-to-boundary distance.
			if (typeof lv === "bigint" && allLiterals(expr.left)) {
				return lv - (rv as AddressValue).base;
			}
			env.report(
				Codes.AddressOperator,
				"Cannot subtract an address from an integer - `.int()` lowers deliberately",
				infixErrorLocation(expr),
				infixErrorOrigin(expr),
			);
			return undefined;
		}
		if (op === "<" || op === ">" || op === "<=" || op === ">=") {
			// Addresses order among themselves (within one address space); a
			// mixed comparison is a type error unless the other side is an
			// all-literal expression, which is untyped and adopts address-ness
			// (`.if * > $7FFF`).
			if (isAddressValue(lv) && isAddressValue(rv)) {
				if (!sameSpace(lv, rv)) {
					reportCrossSpace("order", lv, rv, expr, env);
					return undefined;
				}
				return compareOrder(op, lv.base, rv.base);
			}
			const addr = isAddressValue(lv) ? lv : (rv as AddressValue);
			const otherValue = isAddressValue(lv) ? rv : lv;
			const otherExpr = isAddressValue(lv) ? expr.right : expr.left;
			if (typeof otherValue === "bigint" && allLiterals(otherExpr)) {
				return isAddressValue(lv)
					? compareOrder(op, lv.base, otherValue)
					: compareOrder(op, otherValue, addr.base);
			}
			env.report(
				Codes.AddressComparison,
				`Cannot compare an address with ${aKind(otherValue)} - literals compare directly, and \`.int()\` lowers deliberately`,
				infixErrorLocation(expr),
				infixErrorOrigin(expr),
			);
			return undefined;
		}
		env.report(
			Codes.AddressOperator,
			`\`${op}\` is not defined on addresses - use \`<\`/\`>\` to take bytes, or \`.int()\` to lower deliberately`,
			getExpressionLocation(expr),
			getExpressionOrigin(expr),
		);
		return undefined;
	}

	const l = asNumber(lv, expr.left, env);
	const r = asNumber(rv, expr.right, env);
	if (l === undefined || r === undefined) return undefined;

	switch (op) {
		case "*":
			return l * r;
		case "^":
			return l ^ r;
		case "&":
			return l & r;
		case "|":
			return l | r;
		case "<<":
		case ">>":
			if (r < 0n) {
				env.report(
					Codes.NegativeShift,
					"Shift count must not be negative",
					getExpressionLocation(expr.right),
					getExpressionOrigin(expr.right),
				);
				return undefined;
			}
			return op === "<<" ? l << r : l >> r;
		case "/":
		case "%":
			if (r === 0n) {
				env.report(
					Codes.DivisionByZero,
					op === "/" ? "Division by zero" : "Modulo by zero",
					getExpressionLocation(expr.right),
					getExpressionOrigin(expr.right),
				);
				return undefined;
			}
			return op === "/" ? l / r : l % r;
		case "-":
			return l - r;
		case "<":
			return l < r ? 1n : 0n;
		case ">":
			return l > r ? 1n : 0n;
		case "<=":
			return l <= r ? 1n : 0n;
		case ">=":
			return l >= r ? 1n : 0n;
	}
}
