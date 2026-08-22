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
	type Statement,
	type StatementContent,
	type TestBlock,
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

/** Drop every test block (normal assembly). The dropped blocks stay on
 * the module (`testBlocks`): what they mention still counts as used for
 * the unused lints - a library's test is a legitimate user of its
 * imports and macros. */
export function stripTestBlocks(modules: readonly LoadedModule[]): void {
	for (const module of modules) {
		if (!module.statements.some((s) => s.content?.type === "test-block")) {
			continue;
		}
		const kept: Statement[] = [];
		for (const statement of module.statements) {
			if (statement.content?.type === "test-block") {
				(module.testBlocks ??= []).push(statement.content);
			} else {
				kept.push(statement);
			}
		}
		module.statements = kept;
	}
}

/**
 * Transform `module` for the selected test: the named block becomes the
 * exported routine, the others go. Returns the lifted expectations, or
 * undefined when no block has that name.
 */
export function selectTest(
	module: LoadedModule,
	name: string,
): Expectation[] | undefined {
	const statements: Statement[] = [];
	let expectations: Expectation[] | undefined;
	for (const statement of module.statements) {
		const content = statement.content;
		if (content?.type !== "test-block") {
			statements.push(statement);
			continue;
		}
		if (testName(content) !== name || expectations) continue;
		expectations = [];
		statements.push(...routineOf(content, module.id, expectations));
	}
	if (!expectations) return undefined;
	module.statements = statements;
	return expectations;
}

/** The block as a group holding the exported routine; `.expect`s lifted. */
function routineOf(
	block: TestBlock,
	moduleId: string,
	expectations: Expectation[],
): Statement[] {
	const at = (type: string, text: string, token: Token): Token =>
		({ type, text, start: token.start, end: token.end }) as Token;
	const plain = (content: StatementContent): Statement => ({
		type: "statement",
		labels: [],
		content,
		newline: null,
	});
	const head = block.testToken;
	const tail = block.endtestToken;
	const body: Statement[] = [];
	let pending: Expression | undefined;
	for (const statement of block.body) {
		if (statement.content?.type === "expect-directive") {
			pending = statement.content.message;
			continue;
		}
		if (pending) {
			const [start] = statementSpan(statement);
			const text =
				pending.type === "string"
					? decodeStringLiteral(pending.text, () => {})
					: undefined;
			if (text !== undefined) {
				expectations.push({
					text,
					file: moduleId,
					start: start || contentStart(statement),
					end: statement.newline?.start ?? contentStart(statement),
					at: getExpressionLocation(pending),
				});
			}
			pending = undefined;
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
	for (const value of Object.values(content)) {
		if (
			value &&
			typeof value === "object" &&
			"start" in value &&
			typeof (value as { start: unknown }).start === "number"
		) {
			return (value as { start: number }).start;
		}
	}
	return 0;
}

/** The synthetic entry for a test build: where the program starts, what
 * it calls, and how it tells the host it passed. */
export function testWrapperIdFor(moduleId: string, name: string): string {
	return `${moduleId}\0test:${name}`;
}

/** The wrapper for the sfotty CLI host: `rts` from the routine is a pass,
 * reported by writing 0 to the host's EXIT port. */
export function testWrapperSource(moduleId: string, host: "sfotty"): string {
	const quoted = JSON.stringify(moduleId);
	switch (host) {
		case "sfotty":
			return [
				`.import ${quoted} t`,
				".code",
				".export start:",
				`\tjsr t::${TEST_ROUTINE}`,
				"\tlda #0",
				"\tsta $0200",
				"",
			].join("\n");
	}
}
