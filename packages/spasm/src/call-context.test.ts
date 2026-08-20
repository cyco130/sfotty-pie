import { describe, expect, test } from "vitest";
import { callContextAt } from "./call-context.ts";
import { activeParameter } from "./signature.ts";
import { formatSignatureParts } from "./signatures.ts";

/** The context at `|` in `src` (the bar is removed). */
function at(src: string) {
	const offset = src.indexOf("|");
	return callContextAt(src.slice(0, offset) + src.slice(offset + 1), offset);
}

describe("callContextAt", () => {
	test("a macro call: positionals, blanks, keywords", () => {
		expect(at("\topen |")).toMatchObject({
			kind: "macro",
			callee: "open",
			positionals: 0,
			afterKeyword: false,
		});
		expect(at("\topen _, #4, |")).toMatchObject({ positionals: 2 });
		expect(at("\topen _, #4, bu|f")).toMatchObject({ positionals: 2 });
		expect(at("\topen _, mode: #4, |")).toMatchObject({
			positionals: 1,
			afterKeyword: true,
		});
		expect(at("\topen _, mode: |")).toMatchObject({
			positionals: 1,
			keyword: "mode",
		});
		expect(at("\topen _, mode: #4 |")).toMatchObject({
			keyword: "mode",
			given: ["mode"],
			argumentTokens: 3,
		});
		expect(at("\topen _, mode: #4, |")).toMatchObject({
			given: ["mode"],
			argumentTokens: 0,
		});
	});

	test("labels, namespaced callees, and register suffixes", () => {
		expect(at("loop: cio::open #1, |")).toMatchObject({
			callee: "cio::open",
			positionals: 1,
		});
		expect(at("mva buf, x, |")).toMatchObject({ positionals: 1 });
		expect(at("mva (ptr), y, #|")).toMatchObject({ positionals: 1 });
		expect(at("lda foo, |")).toMatchObject({ callee: "lda", positionals: 1 });
	});

	test("function and builtin calls, nested in a macro call", () => {
		expect(at("\tmva #sum(1, |")).toMatchObject({
			kind: "function",
			callee: "sum",
			positionals: 1,
		});
		expect(at("\tmva #sum(1, 2), |")).toMatchObject({
			kind: "macro",
			callee: "mva",
			positionals: 1,
		});
		expect(at("\t.byte .str(255, |")).toMatchObject({
			kind: "builtin",
			callee: ".str",
			positionals: 1,
		});
		expect(at("X = ns::F(a, b: |")).toMatchObject({
			kind: "function",
			callee: "ns::F",
			keyword: "b",
		});
	});

	test("brackets and ternaries inside an argument don't split it", () => {
		expect(at("\tput {1, 2}, (3 + 4), |")).toMatchObject({ positionals: 2 });
		expect(at("\tput L[1], c ? a : b, |")).toMatchObject({ positionals: 2 });
		const ternary = at("\tput c ? a : |");
		expect(ternary?.positionals).toBe(0);
		expect(ternary?.keyword).toBeUndefined();
	});

	test("continued statements are one call", () => {
		expect(at("\topen _,\n\t\t#4,\n\t\t|")).toBeUndefined(); // comma ends the line
		expect(at("\t.byte sum(1 +\n\t\t2, |")).toMatchObject({
			callee: "sum",
			positionals: 1,
		});
		expect(at("X = F(\n\t\ta,\n\t\tb, |")).toMatchObject({ positionals: 2 });
	});

	test("not a call: definitions, comments, a bare `(` after the head", () => {
		expect(at("sum(a, |")).toMatchObject({ callee: "sum" }); // typing a def reads as a call
		expect(at("X = |")).toBeUndefined();
		expect(at("\topen _ ; comment |")).toBeUndefined();
		expect(at("\tmva (|")).toMatchObject({ callee: "mva", positionals: 0 });
		expect(at("\t.byte 1, |")).toBeUndefined();
	});

	test("a previous incomplete statement doesn't swallow this one", () => {
		// `lda #` ends its line (a prefix is not a binary operator)...
		expect(at("lda #\n\topen _, |")).toMatchObject({
			callee: "open",
			positionals: 1,
		});
		// ...but an unclosed bracket continues it, by the bracket rule.
		expect(at("lda (\n\topen _, |")).toMatchObject({ callee: "lda" });
	});
});

describe("activeParameter", () => {
	const formals = [
		{ name: "a" },
		{ name: "b" },
		{ name: "k", keywordOnly: true },
	];
	test("positionals map in order, keywords by name, past the end nothing", () => {
		expect(activeParameter(formals, { positionals: 0 })).toBe(0);
		expect(activeParameter(formals, { positionals: 1 })).toBe(1);
		expect(activeParameter(formals, { positionals: 2 })).toBeUndefined();
		expect(activeParameter(formals, { positionals: 0, keyword: "k" })).toBe(2);
		expect(
			activeParameter(formals, { positionals: 0, keyword: "zz" }),
		).toBeUndefined();
	});

	test("past the positionals, a spread takes everything", () => {
		const spread = [{ name: "a" }, { name: "rest", spread: true as const }];
		expect(activeParameter(spread, { positionals: 0 })).toBe(0);
		expect(activeParameter(spread, { positionals: 1 })).toBe(1);
		expect(activeParameter(spread, { positionals: 5 })).toBe(1);
	});
});

describe("formatSignatureParts", () => {
	test("parameter ranges cover the shown parameter, not the .kwonly marker", () => {
		const { label, params } = formatSignatureParts({
			name: "open",
			kind: "macro",
			doc: "",
			params: [
				{ name: "channel", default: ".null" },
				{ name: "spec" },
				{ name: "append_eol", keywordOnly: true, default: ".null" },
			],
		});
		expect(label).toBe(
			"open channel = .null, spec, .kwonly append_eol = .null",
		);
		expect(params.map(([s, e]) => label.slice(s, e))).toEqual([
			"channel = .null",
			"spec",
			"append_eol = .null",
		]);
		const fn = formatSignatureParts({
			name: "sum",
			kind: "function",
			doc: "",
			params: [{ name: "a" }, { name: "b", default: "0" }],
		});
		expect(fn.label).toBe("sum(a, b = 0)");
		expect(fn.params.map(([s, e]) => fn.label.slice(s, e))).toEqual([
			"a",
			"b = 0",
		]);
	});
});
