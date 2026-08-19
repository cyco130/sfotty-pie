// The one argument binder: every callable thing - statement macros,
// expression macros (functions), and in time builtins and directives -
// declares *formals* and is called with *actuals*, and this module maps the
// one onto the other with one set of rules and one set of diagnostics.
//
// Formals: every parameter is named; a parameter may have a default; the
// list may hold a `...` marker after which parameters are keyword-only
// (they can't be filled positionally). Within each of the two groups
// (positional-capable, keyword-only) a parameter without a default may not
// follow one with a default - middle defaults are banned. A `...name`
// spread parameter collects the positional overflow as a list (nameable by
// keyword to pass a list directly; implicitly empty); parameters after it
// are keyword-only.
//
// Actuals: a positional prefix, then keywords (`name: value`); a positional
// after a keyword is an error. Positionals bind left to right onto the
// positional-capable parameters (more than there are is an arity error);
// each keyword names a parameter not yet filled (unknown or already-filled
// names are errors); what's left takes its default, or is missing.
import type { Token } from "./lexer.ts";
import { Codes } from "./codes.ts";

/** A formal parameter, as the binder sees it. */
export interface Formal {
	name: string;
	/** Whether the parameter has a default (the value itself is the
	 * caller's business - operands for macros, expressions for functions). */
	hasDefault: boolean;
	/** After the `...` marker: fillable by keyword only. */
	keywordOnly: boolean;
	/** `...name`: collects the positional overflow (as a list); nameable by
	 * keyword to pass a list directly; implicitly defaults to empty. */
	spread?: boolean;
}

/** An actual argument: the payload, and the keyword when given as one. */
export interface Actual<T> {
	value: T;
	name?: Token<"identifier">;
	/** For diagnostics. */
	span: readonly [number, number];
}

export type BindReporter = (
	code: string,
	message: string,
	span: readonly [number, number],
) => void;

/**
 * Bind actuals to formals. Returns the payload per formal (undefined = take
 * the default), or undefined after reporting. `what` names the callee in
 * messages (`Macro "foo"`, `Function "F"`); `callSpan` is where a missing
 * argument is reported.
 */
export function bindArguments<T>(
	formals: readonly Formal[],
	actuals: readonly Actual<T>[],
	what: string,
	callSpan: readonly [number, number],
	report: BindReporter,
	/** Folds the positional overflow into the spread parameter's payload;
	 * required when a formal is a spread. */
	makeList?: (items: T[]) => T,
	/** A blank actual (`_`): takes the slot but provides nothing - the
	 * parameter's default (an `.out` parameter's discard). */
	isBlank?: (value: T) => boolean,
): (T | undefined)[] | undefined {
	const provided: (T | undefined)[] = formals.map(() => undefined);
	const index = new Map(formals.map((f, i) => [f.name, i] as const));
	const spreadAt = formals.findIndex((f) => f.spread === true);
	const overflow: T[] = [];
	// Positional-capable = before the spread (or all non-keyword-only).
	const positionalCount =
		spreadAt >= 0 ? spreadAt : formals.filter((f) => !f.keywordOnly).length;
	let positional = 0;
	let sawKeyword = false;
	const blanked = new Set<number>();
	for (const actual of actuals) {
		if (!actual.name && isBlank?.(actual.value)) {
			// `_`: the slot is taken, nothing is given.
			if (sawKeyword) {
				report(
					Codes.PositionalAfterKeyword,
					"A positional argument cannot follow a keyword argument",
					actual.span,
				);
				return undefined;
			}
			if (positional >= positionalCount) {
				report(
					Codes.MacroArity,
					`${what} takes ${positionalCount} positional argument(s)`,
					actual.span,
				);
				return undefined;
			}
			blanked.add(positional++);
			continue;
		}
		if (!actual.name) {
			if (sawKeyword) {
				report(
					Codes.PositionalAfterKeyword,
					"A positional argument cannot follow a keyword argument",
					actual.span,
				);
				return undefined;
			}
			if (positional >= positionalCount && spreadAt >= 0) {
				overflow.push(actual.value);
				continue;
			}
			if (positional >= positionalCount) {
				report(
					Codes.MacroArity,
					`${what} takes ${positionalCount} positional argument(s)${
						positionalCount < formals.length
							? ` - the rest are keyword-only (${formals
									.filter((f) => f.keywordOnly)
									.map((f) => f.name)
									.join(", ")})`
							: ""
					}`,
					actual.span,
				);
				return undefined;
			}
			provided[positional++] = actual.value;
			continue;
		}
		sawKeyword = true;
		const at = index.get(actual.name.text);
		if (at === undefined) {
			report(
				Codes.UnknownKeywordArg,
				`${what} has no parameter "${actual.name.text}" - ${formals
					.map((f) => `"${f.name}"`)
					.join(", ")}`,
				[actual.name.start, actual.name.end],
			);
			return undefined;
		}
		if (
			provided[at] !== undefined ||
			blanked.has(at) ||
			(at === spreadAt && overflow.length)
		) {
			report(
				Codes.DuplicateArg,
				`Argument "${actual.name.text}" is already given`,
				[actual.name.start, actual.name.end],
			);
			return undefined;
		}
		provided[at] = actual.value;
	}
	if (spreadAt >= 0 && provided[spreadAt] === undefined) {
		provided[spreadAt] = makeList!(overflow);
	}
	for (const [i, formal] of formals.entries()) {
		if (provided[i] === undefined && !formal.hasDefault) {
			report(
				Codes.MissingArg,
				blanked.has(i)
					? `${what}: "${formal.name}" has no default to take for \`_\``
					: `${what} is missing the argument "${formal.name}"`,
				callSpan,
			);
			return undefined;
		}
	}
	return provided;
}

/**
 * Validate a formal list at definition: a parameter without a default may
 * not follow one with a default within its group. Returns the offending
 * parameter's index, or -1.
 */
export function defaultOrderViolation(formals: readonly Formal[]): number {
	let sawDefault = false;
	let group: boolean | undefined;
	for (const [i, formal] of formals.entries()) {
		if (formal.keywordOnly !== group) {
			group = formal.keywordOnly;
			sawDefault = false;
		}
		if (formal.spread) continue; // implicit default; its own thing
		if (formal.hasDefault) sawDefault = true;
		else if (sawDefault) return i;
	}
	return -1;
}
