import { describe, expect, test } from "vitest";
import { assemble } from "./assemble.ts";
import { formatSignature } from "./signatures.ts";
import { docMarkdown, parseDocLines } from "./docs.ts";
import { SEP } from "./symbols.ts";

describe("doc block parsing", () => {
	test("summary, body paragraphs, and @key: sections", () => {
		const block = parseDocLines([
			"Opens an IOCB channel.",
			"",
			"Second paragraph,",
			"continued.",
			"",
			"@in:",
			"- `x`: channel * 16",
			"@out: Y = status",
			"@clobbers: A, X, Y",
		]);
		expect(block.summary).toBe("Opens an IOCB channel.");
		expect(block.body).toEqual(["Second paragraph,", "continued."]);
		expect(block.sections).toEqual([
			{ key: "in", lines: ["- `x`: channel * 16"] },
			{ key: "out", lines: ["Y = status"] },
			{ key: "clobbers", lines: ["A, X, Y"] },
		]);
		expect(docMarkdown(block)).toEqual([
			"Opens an IOCB channel.",
			"",
			"Second paragraph,",
			"continued.",
			"",
			"**In**",
			"",
			"- `x`: channel * 16",
			"",
			"**Out**",
			"",
			"Y = status",
			"",
			"**Clobbers**",
			"",
			"A, X, Y",
		]);
	});

	test("a section can come before the summary; unknown keys are kept", () => {
		const block = parseDocLines(["@see: elsewhere", "The summary."]);
		expect(block.summary).toBe("");
		expect(block.sections).toEqual([
			{ key: "see", lines: ["elsewhere", "The summary."] },
		]);
	});
});

describe("doc extraction", () => {
	const k = (...parts: string[]) => parts.join(SEP);

	test(";; blocks document labels, constants, scopes, and .export forms", () => {
		const src = [
			";; The module doc.",
			";; Two lines.",
			"",
			";; A size.",
			"SIZE = 3",
			"",
			"; not a doc comment",
			"OTHER = 4",
			";; Documented",
			"; but this plain line ends the run",
			"GAP = 5",
			";; Exported label",
			".export start:",
			"\tnop",
			";; The routine.",
			";;",
			";; @clobbers: A",
			"",
			"routine:",
			"\trts",
			";; A scope.",
			".scope Names",
			"\t;; Inner.",
			"\tINNER = 1",
			".endscope",
			"",
		].join("\n");
		const r = assemble(src, "t");
		expect(r.diagnostics.filter((d) => d.type === "error")).toEqual([]);
		expect(r.docs.get("t")?.summary).toBe("The module doc. Two lines.");
		expect(r.docs.get(k("t", "SIZE"))?.summary).toBe("A size.");
		expect(r.docs.has(k("t", "OTHER"))).toBe(false);
		expect(r.docs.has(k("t", "GAP"))).toBe(false);
		expect(r.docs.get(k("t", "start"))?.summary).toBe("Exported label");
		const routine = r.docs.get(k("t", "routine"))!;
		expect(routine.summary).toBe("The routine.");
		expect(routine.sections).toEqual([{ key: "clobbers", lines: ["A"] }]);
		expect(r.docs.get(k("t", "Names"))?.summary).toBe("A scope.");
		expect(r.docs.get(k("t", "Names", "INNER"))?.summary).toBe("Inner.");
	});

	test("a macro's signature: docs, parameter docs in both positions, contracts, defaults", () => {
		const src = [
			";; Opens a channel.",
			";;",
			";; @out: Y = status",
			".export .macro open (",
			"\t\tchannel: is_channel(channel) = .null, ; Pass `_` if in X",
			"\t\t; Pass `_` if already set",
			"\t\tmode: .is_immediate_operand(mode) = #0,",
			"\t\tspec, ; An address",
			"\t\t...rest, ; The rest",
			"\t\t.kwonly append_eol = .null, ; Append EOL",
			"\t)",
			"\tnop",
			".endmacro",
			"is_channel(v) = 1",
			"",
		].join("\n");
		const r = assemble(src, "t");
		expect(r.diagnostics.filter((d) => d.type === "error")).toEqual([]);
		const key = [...r.signatures.keys()].find((key) => key.endsWith("open"))!;
		const spec = r.signatures.get(key)!;
		expect(spec.kind).toBe("macro");
		expect(spec.doc).toBe("Opens a channel.");
		expect(spec.sections).toEqual([{ key: "out", lines: ["Y = status"] }]);
		expect(spec.params).toEqual([
			{
				name: "channel",
				contract: "is_channel(channel)",
				default: ".null",
				doc: "Pass `_` if in X",
			},
			{
				name: "mode",
				contract: ".is_immediate_operand(mode)",
				default: "#0",
				doc: "Pass `_` if already set",
			},
			{ name: "spec", doc: "An address" },
			{ name: "rest", spread: true, doc: "The rest" },
			{
				name: "append_eol",
				keywordOnly: true,
				default: ".null",
				doc: "Append EOL",
			},
		]);
		expect(formatSignature(spec)).toBe(
			"open channel = .null, mode = #0, spec, ...rest, .kwonly append_eol = .null",
		);
		// Parameter docs are also reachable under the parameter's own key.
		expect(r.docs.get(key + SEP + "spec")?.summary).toBe("An address");
		// The macro's own doc block, under its key.
		expect(r.docs.get(key)?.summary).toBe("Opens a channel.");
	});

	test("the bare macro form: a trailing comment documents the last parameter", () => {
		const src = ".macro mva src, dest ; the destination\n\tnop\n.endmacro\n";
		const r = assemble(src, "t");
		const spec = [...r.signatures.values()].find((s) => s.name === "mva")!;
		expect(spec.doc).toBe("");
		expect(spec.params).toEqual([
			{ name: "src" },
			{ name: "dest", doc: "the destination" },
		]);
		expect(formatSignature(spec)).toBe("mva src, dest");
	});

	test("a function's signature mirrors a macro's", () => {
		const src = [
			";; Sum of two integers.",
			"sum(",
			"\tfoo: .is_integer(foo), ; First term",
			"\t; Second term",
			"\tbar: .is_integer(bar) = 0,",
			") = foo + bar",
			".byte sum(1, 2)",
			"",
		].join("\n");
		const r = assemble(src, "t");
		expect(r.diagnostics.filter((d) => d.type === "error")).toEqual([]);
		expect([...r.output]).toEqual([3]);
		const spec = r.signatures.get(k("t", "sum"))!;
		expect(spec.kind).toBe("function");
		expect(spec.doc).toBe("Sum of two integers.");
		expect(spec.params).toEqual([
			{ name: "foo", contract: ".is_integer(foo)", doc: "First term" },
			{
				name: "bar",
				contract: ".is_integer(bar)",
				default: "0",
				doc: "Second term",
			},
		]);
		expect(formatSignature(spec)).toBe("sum(foo, bar = 0)");
		expect(r.docs.get(k("t", "sum", "bar"))?.summary).toBe("Second term");
	});

	test("one blank line may separate the block from its definition; two may not", () => {
		const r = assemble(";; One.\n\nA1 = 1\n;; Two.\n\n\nB1 = 2\n", "t");
		expect(r.docs.get(k("t", "A1"))?.summary).toBe("One.");
		expect(r.docs.has(k("t", "B1"))).toBe(false);
	});
});
