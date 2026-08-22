// Building one `.test` block as a program - shared by `spasm test` and the
// language server (which builds the open file's blocks for diagnostics).
// The transform itself lives in testing.ts.
import { assemble, type AssembleResult } from "./assemble.ts";
import { wrappingHost } from "./default-output.ts";
import type { Host } from "./loader.ts";
import type { Message } from "./parser.ts";
import type { AssembleOptions } from "./target.ts";
import {
	testWrapperIdFor,
	testWrapperSource,
	type Expectation,
} from "./testing.ts";

/**
 * Assemble the test block `name` of the module `file` (an id the host
 * resolves) as its own program: the host wrapper is the entry, the block
 * is the module's exported routine. `result.expectations` are the block's
 * `.expect`s, for `expectationMet`.
 */
export function assembleTest(
	file: string,
	name: string,
	host: Host,
	options: Omit<AssembleOptions, "test"> = {},
): Promise<AssembleResult> {
	const wrapperId = testWrapperIdFor(file, name);
	return assemble(
		wrapperId,
		wrappingHost(
			host,
			wrapperId,
			testWrapperSource(file, "sfotty"),
			file,
			"(test wrapper)",
		),
		{ ...options, test: { module: file, name } },
	);
}

/** A diagnostic meets an expectation when it sits in the expected
 * statement's file and span and its message contains the text. */
export function expectationMet(d: Message, e: Expectation): boolean {
	return (
		d.file === e.file &&
		d.start < e.end &&
		d.end > e.start &&
		d.message.includes(e.text)
	);
}

/**
 * Check a test build's diagnostics against its expectations: each
 * expectation claims the first diagnostic meeting it. Returns what no
 * expectation claimed, and the expectations nothing met.
 */
export function matchExpectations(result: AssembleResult): {
	unclaimed: Message[];
	unmet: Expectation[];
} {
	const unclaimed = new Set(result.diagnostics);
	const unmet: Expectation[] = [];
	for (const expectation of result.expectations) {
		const met = [...unclaimed].find((d) => expectationMet(d, expectation));
		if (met) unclaimed.delete(met);
		else unmet.push(expectation);
	}
	return { unclaimed: [...unclaimed], unmet };
}
