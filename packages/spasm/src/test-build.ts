// Building one `.test` block as a program - shared by `spasm test` and the
// language server (which builds the open file's blocks for diagnostics).
// The transform itself lives in testing.ts.
import { assemble, type AssembleResult } from "./assemble.ts";
import { wrappingHost } from "./default-output.ts";
import type { Host } from "./loader.ts";
import type { Message } from "./parser.ts";
import type { AssembleOptions } from "./target.ts";
import { Codes } from "./codes.ts";
import { parse } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import {
	blankedSource,
	mockModuleIdFor,
	testMocks,
	testWrapperIdFor,
	testWrapperSource,
	type Expectation,
	type MockSpec,
	type TestHostName,
} from "./testing.ts";

/**
 * Assemble the test block `name` of the module `file` (an id the host
 * resolves) as its own program: the test host's wrapper is the entry, the
 * block is the module's exported routine. `options.target` is the code's
 * target (its encoding, `.target::name`, library prefixes); `testHost` is
 * the machine the program is laid out for and run on - `host` must let
 * the wrapper reach that machine's output module (`FileHostOptions.
 * extraLibraries` with `TEST_HOSTS[testHost].library`). `result.
 * expectations` are the block's `.expect`s, for `expectationMet`.
 */
export async function assembleTest(
	file: string,
	name: string,
	host: Host,
	options: Omit<AssembleOptions, "test"> = {},
	testHost: TestHostName = "sfotty",
): Promise<AssembleResult> {
	// The mocks come from the parse alone, ahead of loading: the loader
	// resolves imports, and a mock is a resolution.
	const source = await host.read(file);
	const mocks = testMocks(
		parse(new SourceFile(file, source)).module.statements,
		name,
	);
	const {
		host: mocked,
		failures,
		applied,
	} = await mockingHost(host, file, source, mocks);
	const wrapperId = testWrapperIdFor(file, name);
	const result = await assemble(
		wrapperId,
		wrappingHost(
			mocked,
			wrapperId,
			testWrapperSource(file, testHost),
			file,
			"(test wrapper)",
		),
		// The project's default-output format (spasm.jsonc's `format`) is
		// for its entries; the wrapper lays itself out for the test host.
		{
			...options,
			format: undefined,
			explicitFormat: false,
			test: { module: file, name },
		},
	);
	// A mock nothing imported replaced nothing - say so, it is usually a
	// misspelt specifier.
	for (const { fake, spec, at } of applied) {
		if (result.moduleScopes.has(fake)) continue;
		failures.push({
			type: "warning",
			code: Codes.MockUnused,
			message: `\`.mock "${spec}"\` replaced nothing: no module in this build imports it`,
			start: at[0],
			end: at[1],
			file,
		});
	}
	// The injected messages format like the assembler's own.
	const sourceFile = new SourceFile(file, source, host.shortName?.(file));
	for (const message of failures) {
		const render = (color: boolean) =>
			sourceFile.formatMessage(
				message.start,
				message.end,
				message.type,
				message.code,
				message.message,
				{ showLine: true, color },
			);
		message.formatted = render(false);
		message.formattedColor = render(true);
	}
	result.diagnostics.unshift(...failures);
	return result;
}

/**
 * A host applying module mocks: what a mocked specifier resolves to is
 * served by its replacement for every importer but the replacement
 * itself (so a fake can import the real module and re-export parts of
 * it); inline mocks are synthetic modules reading as the enclosing file
 * with the rest blanked. A mock whose specs fail to resolve is reported
 * and skipped.
 */
async function mockingHost(
	host: Host,
	file: string,
	source: string,
	mocks: readonly MockSpec[],
): Promise<{
	host: Host;
	failures: Message[];
	applied: { spec: string; fake: string; at: readonly [number, number] }[];
}> {
	const applied: {
		spec: string;
		fake: string;
		at: readonly [number, number];
	}[] = [];
	const replacements = new Map<string, string>(); // real id -> fake id
	const inline = new Map<string, string>(); // fake id -> source
	const fakeIds = new Set<string>();
	const failures: Message[] = [];
	for (const mock of mocks) {
		try {
			const real = await host.resolve(mock.spec, file);
			const fake =
				mock.replacement.kind === "file"
					? await host.resolve(mock.replacement.spec, file)
					: mockModuleIdFor(file, mock.spec);
			if (mock.replacement.kind === "inline") {
				inline.set(
					fake,
					blankedSource(source, mock.replacement.start, mock.replacement.end),
				);
			}
			replacements.set(real, fake);
			fakeIds.add(fake);
			applied.push({ spec: mock.spec, fake, at: mock.at });
		} catch (error) {
			failures.push({
				type: "error",
				code: Codes.MockUnresolved,
				message: `\`.mock "${mock.spec}"\`: ${error instanceof Error ? error.message : String(error)}`,
				start: mock.at[0],
				end: mock.at[1],
				file,
			});
		}
	}
	if (replacements.size === 0) return { host, failures, applied };
	return {
		failures,
		applied,
		host: {
			async resolve(specifier, fromId) {
				// An inline fake sits in its file: relative imports are the
				// file's. Imports made from a fake see the real module.
				const fromFake = fakeIds.has(fromId);
				const real = await host.resolve(
					specifier,
					inline.has(fromId) ? file : fromId,
				);
				return fromFake ? real : (replacements.get(real) ?? real);
			},
			read(id) {
				return inline.get(id) ?? host.read(id);
			},
			shortName(id) {
				const at = inline.has(id) ? file : id;
				return host.shortName?.(at) ?? at;
			},
		},
	};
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
