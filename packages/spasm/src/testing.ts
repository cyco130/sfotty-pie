// `.test` blocks and `spasm test` (see TestBlock in parser.ts).
//
// Normal assembly strips every test block at the door - parsed, so syntax
// errors surface, and otherwise as if absent. A test build selects one
// block: its module is transformed in place - the block becomes a `.group`
// holding an exported routine `__spasm_test__` (the body, then `rts`) -
// and a synthetic host wrapper module (`testWrapperSource`) becomes the
// entry: it imports the module, calls the routine, and exits through the
// host's convention. The default output then lays the wrapper out as an
// ordinary program of the target. `.expect` statements in the body are
// lifted out into `Expectation`s for the runner to match against the
// diagnostics.
import type { Token } from "./lexer.ts";
import {
	getExpressionLocation,
	type Expression,
	type MockBlock,
	type MockDirective,
	type Statement,
	type StatementContent,
	type TestBlock,
	type TestContent,
} from "./parser.ts";
import type { LoadedModule } from "./loader.ts";
import { statementSpan } from "./macros.ts";
import { decodeStringLiteral } from "./value.ts";

/** The routine a test block becomes, exported from its module. */
export const TEST_ROUTINE = "__spasm_test__";

/** A `.expect "text"` lifted out of a test body: the statement right after
 * it must raise a diagnostic containing `text`. */
export interface Expectation {
	text: string;
	file: string;
	/** The next statement's span (its first token through its end). */
	start: number;
	end: number;
	/** The `.expect` itself, for "nothing raised here" reports. */
	at: readonly [number, number];
}

/** A test block as listed by the runner: name, static-ness, position. */
export interface TestSummary {
	name: string;
	static: boolean;
	/** The `cycles:` budget, when the block gives one. */
	cycles?: number;
	span: readonly [number, number];
}

/** The test blocks at a module's root, in order. */
export function listTests(statements: readonly Statement[]): TestSummary[] {
	const out: TestSummary[] = [];
	for (const statement of statements) {
		const content = statement.content;
		if (content?.type !== "test-block") continue;
		out.push({
			name: testName(content),
			static: isStaticTest(content),
			...(content.cyclesToken && {
				cycles: Number(content.cyclesToken.text.replace(/_/g, "")),
			}),
			span: [content.testToken.start, content.endtestToken.end],
		});
	}
	return out;
}

function testName(block: TestBlock): string {
	return decodeStringLiteral(block.nameToken.text, () => {});
}

/** `static: 1` - decided on the literal text: a test's static-ness must be
 * known before anything is assembled. */
function isStaticTest(block: TestBlock): boolean {
	const expr = block.staticExpression;
	if (!expr) return false;
	return !(expr.type === "decimal" && expr.text.replace(/_/g, "") === "0");
}

/** Whether a statement is test-only content (see `TestContent`). */
function testContentOf(statement: Statement): TestContent | undefined {
	const content = statement.content;
	switch (content?.type) {
		case "test-block":
		case "fixture-block":
		case "hook-block":
		case "mock-directive":
		case "mock-block":
			return content;
		default:
			return undefined;
	}
}

/** Drop every test-only container (normal assembly). The dropped content
 * stays on the module (`testContent`): what it mentions still counts as
 * used for the unused lints - a library's tests are a legitimate user of
 * its imports and macros. */
export function stripTestBlocks(modules: readonly LoadedModule[]): void {
	for (const module of modules) {
		if (!module.statements.some((s) => testContentOf(s))) continue;
		const kept: Statement[] = [];
		for (const statement of module.statements) {
			const content = testContentOf(statement);
			if (content) (module.testContent ??= []).push(content);
			else kept.push(statement);
		}
		module.statements = kept;
	}
}

/** A module mock in force for a test: the specifier to replace and the
 * replacement - a specifier of its own, or an inline body's span. */
export interface MockSpec {
	spec: string;
	/** The `.mock` statement's span, for diagnostics. */
	at: readonly [number, number];
	replacement:
		| { kind: "file"; spec: string }
		| { kind: "inline"; start: number; end: number };
}

/**
 * The module mocks a test build applies: the file's root mocks, then the
 * named block's own, a block's mock of a spec overriding a root one.
 * Known from the parse alone - the test host needs them before loading.
 */
export function testMocks(
	statements: readonly Statement[],
	name: string,
): MockSpec[] {
	const bySpec = new Map<string, MockSpec>();
	const add = (content: MockDirective | MockBlock): void => {
		const spec = decodeStringLiteral(content.specToken.text, () => {});
		bySpec.set(spec, {
			spec,
			at: [content.mockToken.start, content.specToken.end],
			replacement:
				content.type === "mock-directive"
					? {
							kind: "file",
							spec: decodeStringLiteral(
								content.replacementToken.text,
								() => {},
							),
						}
					: { kind: "inline", start: content.bodyStart, end: content.bodyEnd },
		});
	};
	const visit = (list: readonly Statement[]): void => {
		for (const statement of list) {
			const content = statement.content;
			if (
				content?.type === "mock-directive" ||
				content?.type === "mock-block"
			) {
				add(content);
			}
		}
	};
	visit(statements);
	for (const statement of statements) {
		const content = statement.content;
		if (content?.type === "test-block" && testName(content) === name) {
			visit(content.body);
			break;
		}
	}
	return [...bySpec.values()];
}

/** The synthetic id of an inline mock module. */
export function mockModuleIdFor(moduleId: string, spec: string): string {
	return `${moduleId}\0mock:${spec}`;
}

/** An inline mock's source: the enclosing file with everything outside the
 * body blanked to spaces (newlines kept), so offsets and lines survive. */
export function blankedSource(
	source: string,
	start: number,
	end: number,
): string {
	const blank = (text: string): string => text.replace(/[^\n]/g, " ");
	return (
		blank(source.slice(0, start)) +
		source.slice(start, end) +
		blank(source.slice(end))
	);
}

/**
 * Transform `module` for the selected test: the named block becomes the
 * exported routine (the file's `.setup` bodies before it, `.teardown`
 * bodies after), every `.fixture` a `.group`, and the other test-only
 * content goes (mocks are the host's business, see `testMocks`). Returns
 * the lifted expectations, or undefined when no block has that name.
 */
export function selectTest(
	module: LoadedModule,
	name: string,
): Expectation[] | undefined {
	const statements: Statement[] = [];
	let expectations: Expectation[] | undefined;
	const setup: Statement[] = [];
	const teardown: Statement[] = [];
	let selected: TestBlock | undefined;
	for (const statement of module.statements) {
		const content = statement.content;
		if (content?.type === "hook-block") {
			(content.keywordToken.type === "setup" ? setup : teardown).push(
				...content.body,
			);
		} else if (content?.type === "test-block" && !selected) {
			if (testName(content) === name) selected = content;
		}
	}
	if (!selected) return undefined;
	for (const statement of module.statements) {
		const content = statement.content;
		switch (content?.type) {
			case "test-block":
				if (content === selected) {
					expectations = [];
					statements.push(
						...routineOf(content, module.id, expectations, setup, teardown),
					);
				} else {
					statements.push(statement); // stripped next; its mentions count
				}
				break;
			case "fixture-block":
				statements.push(
					...groupOf(content.body, content.fixtureToken, content.endToken),
				);
				break;
			default:
				// Hooks and mocks were consumed above (hooks spliced into the
				// routine, mocks the host's business); they pass through to be
				// stripped, so the unused lints see what they mention.
				statements.push(statement);
		}
	}
	module.statements = statements;
	return expectations;
}

const tokenAt = (type: string, text: string, token: Token): Token =>
	({ type, text, start: token.start, end: token.end }) as Token;
const plainStatement = (content: StatementContent): Statement => ({
	type: "statement",
	labels: [],
	content,
	newline: null,
});

/** A block statement's end (`.endif`, `.endfor`, ...): an expectation on
 * a block covers everything inside it. */
function blockEnd(statement: Statement): number | undefined {
	const content = statement.content;
	switch (content?.type) {
		case "if-block":
			return content.endifToken.end;
		case "for-block":
			return content.endforToken.end;
		case "repeat-block":
			return content.endrepeatToken.end;
		case "scope-block":
			return content.endscopeToken.end;
		default:
			return undefined;
	}
}

/** A body as a `.group` ... `.endgroup` (a fixture in a test build),
 * starting in `.code` like a test body - a library's root has no segment
 * selected, and a fixture's bytes must not land ahead of the program. */
function groupOf(
	body: readonly Statement[],
	head: Token,
	tail: Token,
): Statement[] {
	return [
		plainStatement({
			type: "group",
			groupToken: tokenAt("group", ".group", head) as Token<"group">,
		}),
		plainStatement({
			type: "segment-shorthand",
			keyword: tokenAt("code", ".code", head) as Token<"code">,
		}),
		...body,
		plainStatement({
			type: "endgroup",
			endgroupToken: tokenAt(
				"endgroup",
				".endgroup",
				tail,
			) as Token<"endgroup">,
		}),
	];
}

/** The block as a group holding the exported routine; `.expect`s lifted. */
function routineOf(
	block: TestBlock,
	moduleId: string,
	expectations: Expectation[],
	setup: readonly Statement[],
	teardown: readonly Statement[],
): Statement[] {
	const at = tokenAt;
	const plain = plainStatement;
	const head = block.testToken;
	const tail = block.endtestToken;
	const body: Statement[] = [];
	// Consecutive `.expect`s stack: one statement may raise several
	// diagnostics, each claimed by its own expectation.
	let pending: Expression[] = [];
	for (const statement of [...setup, ...block.body, ...teardown]) {
		const kind = statement.content?.type;
		if (kind === "mock-directive" || kind === "mock-block") continue;
		if (statement.content?.type === "expect-directive") {
			pending.push(statement.content.message);
			continue;
		}
		if (pending.length) {
			const [start] = statementSpan(statement);
			for (const message of pending) {
				const text =
					message.type === "string"
						? decodeStringLiteral(message.text, () => {})
						: undefined;
				if (text === undefined) continue;
				expectations.push({
					text,
					file: moduleId,
					start: start || contentStart(statement),
					end:
						blockEnd(statement) ??
						statement.newline?.start ??
						contentStart(statement),
					at: getExpressionLocation(message),
				});
			}
			pending = [];
		}
		body.push(statement);
	}
	return [
		plain({
			type: "group",
			groupToken: at("group", ".group", head) as Token<"group">,
		}),
		plain({
			type: "segment-shorthand",
			keyword: at("code", ".code", head) as Token<"code">,
		}),
		plain({
			type: "export",
			exportToken: at("export", ".export", head) as Token<"export">,
			content: null,
			nameToken: at(
				"identifier",
				TEST_ROUTINE,
				block.nameToken,
			) as Token<"identifier">,
			definesLabel: true,
		}),
		...body,
		plain({
			type: "instruction",
			mnemonic: at("identifier", "rts", tail) as Token<"identifier">,
			operands: [],
		}),
		plain({
			type: "endgroup",
			endgroupToken: at("endgroup", ".endgroup", tail) as Token<"endgroup">,
		}),
	];
}

/** Where a label-less statement's content starts, for an expectation's
 * anchor: the first token the runner can point at. */
function contentStart(statement: Statement): number {
	const content = statement.content;
	if (!content) return 0;
	if (content.type === "if-block") return content.arms[0]!.keyword.start;
	// The earliest token among the content's fields (a block's closer is a
	// field too, and field order is not source order).
	let earliest = Infinity;
	for (const value of Object.values(content)) {
		if (
			value &&
			typeof value === "object" &&
			"start" in value &&
			typeof (value as { start: unknown }).start === "number"
		) {
			earliest = Math.min(earliest, (value as { start: number }).start);
		}
	}
	return earliest === Infinity ? 0 : earliest;
}

/** The synthetic entry for a test build: where the program starts, what
 * it calls, and how it tells the host it passed. */
export function testWrapperIdFor(moduleId: string, name: string): string {
	return `${moduleId}\0test:${name}`;
}

/**
 * The machines a test can run on. A test host is separate from the target
 * the code under test assembles for (encoding, `.target::name`, library
 * prefixes - the project's, from spasm.jsonc or `-t`): the host decides
 * the wrapper, the output format, and one more library prefix the build
 * can see. Only the Sfotty Pie CLI today.
 */
export const TEST_HOSTS = {
	sfotty: {
		/** The standard-library prefix the host's modules live under. */
		library: "sfotty",
		/** The output module and macro laying a program out for the host. */
		output: "sfotty/output/sp65",
		macro: "output_sp65",
		/** The image's file extension. */
		extension: "sp65",
	},
} as const;

export type TestHostName = keyof typeof TEST_HOSTS;

/** The wrapper for the sfotty CLI host: `rts` from the routine is a pass,
 * reported by writing 0 to the host's EXIT port. The wrapper lays itself
 * out with the host's output macro, so the target's default output (an
 * xex under atari, say) never enters into it. */
export function testWrapperSource(
	moduleId: string,
	host: TestHostName,
): string {
	const quoted = JSON.stringify(moduleId);
	const { output, macro } = TEST_HOSTS[host];
	switch (host) {
		case "sfotty":
			return [
				`.import ${quoted} t`,
				`.import ${JSON.stringify(output)}`,
				".code",
				"start:",
				`\tjsr t::${TEST_ROUTINE}`,
				"\tlda #0",
				"\tsta $0200",
				`${macro} start`,
				"",
			].join("\n");
	}
}
