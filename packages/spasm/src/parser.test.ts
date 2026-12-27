import { describe, test, expect } from "vitest";
import { parse } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import type {
	Byte,
	Expression,
	Operand,
	Statement,
	StatementContent,
} from "./parser.ts";

// Serialize the AST back to a source-like form, with grouping shown as [ ... ]
// and infix nesting fully parenthesized, so precedence/shape is visible in tests.
function expr(e: Expression): string {
	switch (e.type) {
		case "infix-expression":
			return `(${expr(e.left)} ${e.operator.text} ${expr(e.right)})`;
		case "prefix-expression":
			return `${e.operator.text}${expr(e.expression)}`;
		case "grouped-expression":
			return `[${expr(e.expression)}]`;
		case "member-expression":
			return `${expr(e.object)}::${e.member.text}`;
		case "dict-literal":
			return `{${e.entries
				.map((entry) => `${entry.key.text}: ${expr(entry.value)}`)
				.join(", ")}}`;
		case "call-expression":
			return `${expr(e.callee)}(${e.args.map(expr).join(", ")})`;
		case "segment-expression":
			return ".segment()";
		case "pop-expression":
			return ".pop()";
		case "null-literal":
			return ".null";
		case "builtin-call":
			return `.${e.nameToken.type}(${e.args.map(expr).join(", ")})`;
		case "operand-literal":
			return `<${operand(e.operand)}>`;
		case "rt-expression":
			return `.rt::${e.member.text}`;
		case "outer-expression":
			return `${".outer::".repeat(e.levels)}${e.name.text}`;
		case "rtchannel-expression":
			return ".rtchannel()";
		case "conditional-expression":
			return `(${expr(e.condition)} ? ${expr(e.thenExpression)} : ${expr(e.elseExpression)})`;
		case "list-literal":
			return `{${e.items.map(([item]) => expr(item)).join(", ")}}`;
		case "index-expression":
			return `${expr(e.object)}[${expr(e.index)}]`;
		case "target-expression":
			return `.target::${e.member.text}`;
		case "weak-expression":
			return `.weak ${expr(e.expression)}`;
		case "builtin-reference":
			return `.${e.nameToken.type}`;
		case "spread-expression":
			return `...${expr(e.expression)}`;
		case "value-literal":
			return "<value>";
		case "argument":
			return `cell(${expr(e.expression)})`;
		case "with-expression":
			return `${expr(e.object)}::(${expr(e.body)})`;
		default:
			return e.text;
	}
}

function operand(o: Operand): string {
	switch (o.type) {
		case "accumulator-operand":
			return o.accumulatorToken.text;
		case "immediate-operand":
			return `#${expr(o.expression)}`;
		case "simple-operand":
			return expr(o.expression);
		case "indexed-operand":
			return `${expr(o.expression)},${o.register.text}`;
		case "indirect-operand":
			return `(${expr(o.expression)})`;
		case "indexed-indirect-operand":
			return `(${expr(o.expression)},${o.register.text})`;
		case "indirect-indexed-operand":
			return `(${expr(o.expression)}),${o.register.text}`;
	}
}

function list(items: Byte["list"]): string {
	return items.map(([e, comma]) => expr(e) + (comma ? "," : "")).join(" ");
}

function content(c: StatementContent): string {
	switch (c.type) {
		case "contract-check": // synthesized at expansion, never parsed
			return "<contract-check>";
		case "argument-touch": // synthesized at expansion, never parsed
			return "<argument-touch>";
		case "test-block":
			return `.test ${c.nameToken.text}${c.staticExpression ? ", static: " + expr(c.staticExpression) : ""} / ${c.body.length} statements`;
		case "expect-directive":
			return `.expect ${expr(c.message)}`;
		case "fixture-block":
			return `.fixture / ${c.body.length} statements`;
		case "hook-block":
			return `.${c.keywordToken.type} / ${c.body.length} statements`;
		case "mock-directive":
			return `.mock ${c.specToken.text}, ${c.replacementToken.text}`;
		case "mock-block":
			return `.mock ${c.specToken.text} / ${c.body.length} statements`;
		case "destructure":
			return `{ ${c.names
				.map(
					(n) =>
						n.nameToken.text +
						(n.localToken ? `: ${n.localToken.text}` : "") +
						(n.defaultExpression ? ` = ${expr(n.defaultExpression)}` : ""),
				)
				.join(", ")} } = ${expr(c.expression)}`;
		case "instruction": {
			const head = [c.mnemonic, ...(c.memberTokens ?? [])]
				.map((t) => t.text)
				.join("::");
			return c.operands.length
				? `${head} ${c.operands.map(operand).join(", ")}`
				: head;
		}
		case "set":
			return `.set ${c.identifier.text} = ${expr(c.expression)}`;
		case "reference":
		case "ignore":
			return `.${c.type} ${list(c.list)}`;
		case "group":
			return ".group";
		case "endgroup":
			return ".endgroup";
		case "arm-sentinel":
			return `<sentinel ${c.names.map((n) => n.text).join(", ")}>`;
		case "library":
			return ".library";
		case "segment-map":
			return `.segment_map ${expr(c.expression)}`;
		case "assignment":
			return `${c.varToken ? ".var " : ""}${c.identifier.text}${
				c.params ? `(${c.params.map((p) => p.nameToken.text).join(", ")})` : ""
			} ${c.operatorToken.text} ${expr(c.expression)}${c.attributes
				.map((a) =>
					a.key ? `, ${a.key.text}: ${expr(a.value)}` : `, ${expr(a.value)}`,
				)
				.join("")}`;
		case "org":
			return `.org ${expr(c.expression)}`;
		case "push":
			return `.push ${expr(c.expression)}`;
		case "byte":
			return `.byte ${list(c.list)}`;
		case "word":
			return `.word ${list(c.list)}`;
		case "addr-data":
			return `.${c.keywordToken.type} ${list(c.list)}`;
		case "define-segment":
			return `.define_segment ${expr(c.name)}`;
		case "segment":
			return `.segment ${expr(c.expression)}`;
		case "emit":
			return `.emit ${expr(c.name)}`;
		case "emplace":
			return `.emplace ${expr(c.name)}`;
		case "discard":
			return `.discard ${expr(c.name)}`;
		case "import":
			return (
				`.import ${c.specToken.text}` +
				(c.binding ? ` ${c.binding.text}` : "") +
				(c.names
					? ` { ${c.names
							.map(
								(n) =>
									n.nameToken.text +
									(n.localToken ? `: ${n.localToken.text}` : ""),
							)
							.join(", ")} }`
					: "")
			);
		case "export":
			return c.nameToken
				? `.export ${c.nameToken.text}${c.definesLabel ? ":" : ""}`
				: `.export ${content(c.content!)}`;
		case "res":
			return `.res ${expr(c.count)}`;
		case "segment-shorthand":
			return c.keyword.text;
		case "macro":
			return `.macro ${c.nameToken.text}${c.params
				.map((p) => ` ${p.outToken ? ".out " : ""}${p.nameToken.text}`)
				.join("")}`;
		case "if-block":
			return (
				c.arms
					.map(
						(arm) =>
							`.${arm.keyword.type}${arm.condition ? ` ${expr(arm.condition)}` : ""} [${arm.body
								.map(stmt)
								.join("; ")}]`,
					)
					.join(" ") + " .endif"
			);
		case "error-directive":
			return `.error ${expr(c.message)}`;
		case "assert-directive":
			return `.assert ${expr(c.condition)}${c.message ? `, ${expr(c.message)}` : ""}${c.anchor ? `, ${expr(c.anchor)}` : ""}`;
		case "rttrace":
			return `.rttrace ${list(c.list)}`;
		case "rtassert":
			return `.rtassert ${list(c.list)}`;
		case "rtchannel":
			return `.rtchannel ${expr(c.expression)}`;
		case "for-block":
			return `.for ${c.nameToken.text} : ${expr(c.iterable)} [${c.body
				.map(stmt)
				.join("; ")}] .endfor`;
		case "repeat-block":
			return `.repeat ${expr(c.count)} [${c.body
				.map(stmt)
				.join("; ")}] .endrepeat`;
		case "scope-block":
			return `.scope${c.nameToken ? ` ${c.nameToken.text}` : ""} [${c.body
				.map(stmt)
				.join("; ")}] .endscope`;
	}
}

function stmt(s: Statement): string {
	const labels = s.labels.map((l) => `${l.identifier.text}:`).join(" ");
	const body = s.content ? content(s.content) : "";
	return [labels, body].filter((x) => x).join(" ");
}

/** Parse, assert no errors, and return the statements. */
function parseOk(src: string): Statement[] {
	const { module, errors } = parse(new SourceFile("t", src));
	expect(errors).toEqual([]);
	return module.statements;
}

/** Parse and dump each statement to its source-like form (no-error path). */
function dump(src: string): string[] {
	return parseOk(src).map(stmt);
}

describe("statements", () => {
	test("labels (single, multiple, label-only line)", () => {
		expect(dump("foo:\nbar: baz: nop")).toEqual(["foo:", "bar: baz: nop"]);
	});

	test("assignment with = (constant) and := (label)", () => {
		expect(dump("FOO = $1234")).toEqual(["FOO = $1234"]);
		expect(dump("EXIT := $0200")).toEqual(["EXIT := $0200"]);
		const [s] = parseOk("EXIT := $0200");
		expect(s!.content).toMatchObject({ operatorToken: { type: ":=" } });
	});

	test("blank lines are empty statements", () => {
		expect(dump("\n\nnop\n")).toEqual(["", "", "nop"]);
	});

	test("a final line needs no trailing newline", () => {
		const [s] = parseOk("nop");
		expect(s!.newline).toBeNull();
	});
});

describe("operands", () => {
	test("every addressing form", () => {
		expect(
			dump(
				[
					"nop", // implied
					"asl a", // accumulator
					"lda #$10", // immediate
					"lda $1234", // absolute / simple
					"lda $12,x", // indexed X
					"lda $12,y", // indexed Y
					"jmp (foo)", // indirect
					"lda (foo,x)", // indexed-indirect
					"lda (foo),y", // indirect-indexed
					"lda (foo),x", // grouped value, absolute X (NOT indirect)
					"jmp (sym + 2) * 2", // grouped value with a tail
					"jmp (sym + 2) * 2, x", // grouped value with a tail, indexed
				].join("\n"),
			),
		).toEqual([
			"nop",
			"asl a",
			"lda #$10",
			"lda $1234",
			"lda $12,x",
			"lda $12,y",
			"jmp (foo)",
			"lda (foo,x)",
			"lda (foo),y",
			"lda [foo],x",
			"jmp ([(sym + 2)] * 2)",
			"jmp ([(sym + 2)] * 2),x",
		]);
	});

	test("operand lists: a comma before a non-register separates operands", () => {
		expect(dump("mva (src),y, (dest),y")).toEqual(["mva (src),y, (dest),y"]);
		expect(dump("pair 1, 2, #3")).toEqual(["pair 1, 2, #3"]);
	});
});

describe("expression precedence and associativity", () => {
	test("multiplicative binds tighter than additive", () => {
		expect(dump("lda #p + q * r")).toEqual(["lda #(p + (q * r))"]);
		expect(dump("lda #p * q + r")).toEqual(["lda #((p * q) + r)"]);
	});

	test("&& binds tighter than ||", () => {
		expect(dump("lda #p && q || r")).toEqual(["lda #((p && q) || r)"]);
		expect(dump("lda #p || q && r")).toEqual(["lda #(p || (q && r))"]);
	});

	test("comparison binds looser than additive", () => {
		expect(dump("lda #p = q + r")).toEqual(["lda #(p = (q + r))"]);
	});

	test("binary operators are left-associative", () => {
		expect(dump("lda #p - q - r")).toEqual(["lda #((p - q) - r)"]);
	});

	test("grouping overrides precedence", () => {
		expect(dump("lda #(p + q) * r")).toEqual(["lda #([(p + q)] * r)"]);
	});

	test("prefix operators", () => {
		expect(dump("lda #<foo")).toEqual(["lda #<foo"]);
		expect(dump("lda #-1")).toEqual(["lda #-1"]);
	});

	test("primaries: identifier, decimal, hex, string, location counter", () => {
		expect(dump("FOO = 42")).toEqual(["FOO = 42"]);
		expect(dump("FOO = $2a")).toEqual(["FOO = $2a"]);
		expect(dump('FOO = "hi"')).toEqual(['FOO = "hi"']);
		expect(dump("FOO = *")).toEqual(["FOO = *"]);
	});
});

describe("directives", () => {
	test("org", () => {
		expect(dump(".org $0400")).toEqual([".org $0400"]);
	});

	test("byte / word lists", () => {
		expect(dump('.byte "hi", $0a, 0')).toEqual(['.byte "hi", $0a, 0']);
		expect(dump(".word foo, bar")).toEqual([".word foo, bar"]);
	});

	test("segment directives", () => {
		expect(dump('.define_segment "CODE"')).toEqual(['.define_segment "CODE"']);
		expect(dump('.segment "CODE"')).toEqual(['.segment "CODE"']);
		expect(dump('.emit "CODE"')).toEqual(['.emit "CODE"']);
		expect(dump('.emplace "BSS"')).toEqual(['.emplace "BSS"']);
	});

	test("a segment directive takes any name expression", () => {
		// A bare identifier is a symbol-valued name; `.pop` restores a saved
		// one; a missing expression is the parse error.
		expect(dump('.segment "X"')).toEqual(['.segment "X"']);
		expect(dump(".segment CODE")).toEqual([".segment CODE"]);
		expect(dump(".segment .pop()")).toEqual([".segment .pop()"]);
		const { errors } = parse(new SourceFile("t", ".segment\n"));
		expect(errors).toHaveLength(1);
	});

	test("the segment stack forms parse", () => {
		expect(dump(".push .segment()")).toEqual([".push .segment()"]);
		expect(dump(".push 1 + 2")).toEqual([".push (1 + 2)"]);
		expect(dump(".byte .pop()")).toEqual([".byte .pop()"]);
	});

	test("module directives", () => {
		expect(dump('.import "./lib.s"')).toEqual(['.import "./lib.s"']);
		expect(dump('.import "./lib.s" lib')).toEqual(['.import "./lib.s" lib']);
		expect(dump("gfx::draw 1, 2")).toEqual(["gfx::draw 1, 2"]);
		expect(dump(".export EXIT := $0200")).toEqual([".export EXIT := $0200"]);
		expect(dump(".export start")).toEqual([".export start"]);
		expect(dump(".export start:")).toEqual([".export start:"]);
		expect(dump(".export .macro output_sfotty_exe start\n.endmacro")).toEqual([
			".export .macro output_sfotty_exe start",
		]);
	});

	test("scope resolution with ::", () => {
		expect(dump("lda #foo::bar")).toEqual(["lda #foo::bar"]);
	});

	test("expression macros: definition, application, xor", () => {
		expect(dump("DOUBLE(v) = 2 * v")).toEqual(["DOUBLE(v) = (2 * v)"]);
		expect(dump("NIBBLES(hi, lo) = hi * 16 + lo")).toEqual([
			"NIBBLES(hi, lo) = ((hi * 16) + lo)",
		]);
		expect(dump(".byte lib::F(1, DOUBLE(2))")).toEqual([
			".byte lib::F(1, DOUBLE(2))",
		]);
		expect(dump(".byte a2 ^ 3")).toEqual([".byte (a2 ^ 3)"]);
	});

	test("bitwise operators and the << vs < < distinction", () => {
		expect(dump("lda #p & q | r")).toEqual(["lda #((p & q) | r)"]);
		expect(dump("lda #p << q")).toEqual(["lda #(p << q)"]);
		// A space separates a comparison from a low-byte prefix; without it,
		// the shift lexes greedily.
		expect(dump("lda #p < <q")).toEqual(["lda #(p < <q)"]);
		expect(dump("lda #~p")).toEqual(["lda #~p"]);
	});

	test("attribute tails still parse (the values are discarded later)", () => {
		expect(dump("BUF := $0600, size: 3")).toEqual(["BUF := $0600, size: 3"]);
	});

	test("dictionary literals", () => {
		expect(dump("N = {OPEN: 0, CLOSE: 2}")).toEqual([
			"N = {OPEN: 0, CLOSE: 2}",
		]);
		expect(dump("lda #NOTES::A4")).toEqual(["lda #NOTES::A4"]);
		// Braces continue across lines; entries need commas (a trailing one
		// is accepted).
		expect(dump("N = {\nC4: 1, ; comment\nB: 2,\n}")).toEqual([
			"N = {C4: 1, B: 2}",
		]);
		// Register names are reserved as keys, like everywhere else - a future
		// namespace-splat must be able to turn any key into a bare symbol.
		expect(
			parse(new SourceFile("t", "N = { A: 1 }\n")).errors,
		).not.toHaveLength(0);
	});

	test(".res and segment shorthands", () => {
		expect(dump(".res 2")).toEqual([".res 2"]);
		expect(dump(".code")).toEqual([".code"]);
		expect(dump(".rodata")).toEqual([".rodata"]);
		expect(dump(".zeropage")).toEqual([".zeropage"]);
	});

	test("macro definition with params and a body", () => {
		const [s] = parseOk(
			".macro mprint str\n\t.rodata\n\t.byte str, 0\n.endmacro\n",
		);
		const m = s!.content;
		expect(m?.type).toBe("macro");
		if (m?.type === "macro") {
			expect(m.nameToken.text).toBe("mprint");
			expect(m.params.map((p) => p.nameToken.text)).toEqual(["str"]);
			expect(m.body).toHaveLength(2); // .rodata, .byte
		}
	});

	test("macro params separate with commas (juxtaposition is an error)", () => {
		const [s] = parseOk(".macro mva src, dest\n.endmacro\n");
		const m = s!.content;
		expect(m?.type).toBe("macro");
		if (m?.type === "macro") {
			expect(m.params.map((p) => p.nameToken.text)).toEqual(["src", "dest"]);
		}
		const { errors } = parse(
			new SourceFile("t", ".macro mva src dest\n.endmacro\n"),
		);
		expect(errors.length).toBeGreaterThan(0);
	});

	test("expression lists require commas between items", () => {
		// Juxtaposition was never planned; it must not silently parse.
		const { errors } = parse(new SourceFile("t", ".byte 1 2\n"));
		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]!.message).toContain("Newline");
	});

	test(".out marks a parameter", () => {
		expect(dump(".macro m init, load, .out sectors\n.endmacro")).toEqual([
			".macro m init load .out sectors",
		]);
		const [s] = parseOk(".macro m p, .out q\n.endmacro\n");
		const m = s!.content;
		if (m?.type === "macro") {
			expect(m.params.map((p) => !!p.outToken)).toEqual([false, true]);
		}
	});

	test("trailing comma is accepted and preserved", () => {
		const [s] = parseOk(".byte 1,");
		const c = s!.content;
		expect(c?.type).toBe("byte");
		if (c?.type === "byte") {
			expect(c.list).toHaveLength(1);
			expect(c.list[0]![1]).toBeDefined(); // the trailing comma token
		}
		expect(dump(".byte 1,")).toEqual([".byte 1,"]);
	});
});

describe(".if blocks and .error", () => {
	test("arms with .elseif and .else", () => {
		expect(
			dump(".if c\nnop\n.elseif d\n.byte 1\n.else\n.byte 2\n.endif"),
		).toEqual([".if c [nop] .elseif d [.byte 1] .else [.byte 2] .endif"]);
	});

	test("nested blocks consume their own .endif", () => {
		expect(dump(".if c\n.if d\nnop\n.endif\n.endif")).toEqual([
			".if c [.if d [nop] .endif] .endif",
		]);
	});

	test("a label may sit on the .if statement", () => {
		expect(dump("entry: .if c\nnop\n.endif")).toEqual([
			"entry: .if c [nop] .endif",
		]);
	});

	test(".error takes an expression", () => {
		expect(dump('.error "boom"')).toEqual(['.error "boom"']);
	});

	test("a stray .endif is reported", () => {
		const { errors } = parse(new SourceFile("t", ".endif\n"));
		expect(errors[0]!.message).toBe("`.endif` without a matching `.if`");
	});

	test(".elseif after .else is rejected", () => {
		const { errors } = parse(
			new SourceFile("t", ".if c\n.else\n.elseif d\n.endif\n"),
		);
		expect(errors[0]!.message).toBe('".endif" (".else" is final) expected');
	});

	test("an unterminated .if is reported at EOF", () => {
		const { errors } = parse(new SourceFile("t", ".if c\nnop\n"));
		expect(errors[0]!.message).toBe('".endif" expected');
	});
});

describe("error recovery", () => {
	test("a bad line is reported and parsing recovers on the next", () => {
		// A trailing `#` is a prefix, not a binary operator, so the line ends
		// there and the error lands on it - not one line downstream.
		const { module, errors } = parse(new SourceFile("t", "lda #\nnop\n"));
		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toBe("Expression expected");
		expect(module.statements.map(stmt)).toEqual(["nop"]);
	});

	test("an unclosed bracket continues the statement (the bracket rule)", () => {
		// Deliberate: inside `(` the next line is part of the statement, so
		// `nop` is read as the operand and the missing `)` is what's reported.
		const { module, errors } = parse(new SourceFile("t", "lda (\nnop\n"));
		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toBe(") expected");
		expect(module.statements).toEqual([]);
	});

	test("recovery can run to EOF (final line, no newline)", () => {
		const { module, errors } = parse(new SourceFile("t", "lda ("));
		expect(errors).toHaveLength(1);
		expect(module.statements).toEqual([]);
	});
});

describe("trivia (formatter raw material)", () => {
	test("comments are captured as trivia on the surrounding tokens", () => {
		const [s] = parseOk("nop ; trailing\n");
		const c = s!.content;
		expect(c?.type).toBe("instruction");
		if (c?.type === "instruction") {
			const after = c.mnemonic.after ?? [];
			expect(
				after.some((t) => t.type === "comment" && t.text === "; trailing"),
			).toBe(true);
		}
	});
});

describe("error recovery inside blocks", () => {
	test("a bad line inside .if/.macro is skipped; the block structure survives", () => {
		const { errors, module } = parse(
			new SourceFile(
				"t",
				".macro m\n\t.if 1\n\t\t.set v = v + x, x\n\t.endif\n.endmacro\nK = 1\n",
			),
		);
		expect(errors.map((e) => e.message)).toEqual([
			"`x` is a register, not a value - `.x` is its run-time value in a debug expression; as a name write `x_`",
		]);
		// The macro parsed as one statement, followed by the assignment.
		expect(module.statements.map((s) => s.content?.type)).toEqual([
			"macro",
			"assignment",
		]);
	});

	test("a register name where a name goes is named as such", () => {
		const { errors } = parse(
			new SourceFile("t", ".macro m p, x\nnop\n.endmacro\n"),
		);
		expect(errors.map((e) => e.message)).toEqual([
			"`x` is a register name and cannot be used as a name - write `x_` or a longer name",
		]);
		expect(
			parse(new SourceFile("t", ".for a : { 1 }\n")).errors.map(
				(e) => e.message,
			),
		).toEqual([
			"`a` is a register name and cannot be used as a name - write `a_` or a longer name",
		]);
	});

	test("a broken macro header skips the body - one error, not the body at top level", () => {
		const { errors, module } = parse(
			new SourceFile(
				"t",
				".macro m .out p, y\n\txcoord: .word y\n.endmacro\nK = 1\n",
			),
		);
		expect(errors.map((e) => e.message)).toEqual([
			"`y` is a register name and cannot be used as a name - write `y_` or a longer name",
		]);
		expect(module.statements.map((s) => s.content?.type)).toEqual([
			"assignment",
		]);
	});
});

describe("automatic line continuation", () => {
	test("a line ending with a binary operator continues", () => {
		expect(dump("V = 1 +\n\t2\nnop")).toEqual(["V = (1 + 2)", "nop"]);
		expect(dump("V = B &&\n\tC ||\n\tD")).toEqual(["V = ((B && C) || D)"]);
		expect(dump("V = B <<\n\t2")).toEqual(["V = (B << 2)"]);
		expect(dump("lda #FOO::\n\tBAR")).toEqual(["lda #FOO::BAR"]);
	});

	test("`=` counts even though it is a definition, not an expression", () => {
		expect(dump("sum =\n\tfirst +\n\tsecond")).toEqual([
			"sum = (first + second)",
		]);
	});

	test("the ternary continues after both `?` and its infix `:`", () => {
		expect(dump("V = C ?\n\t1 :\n\t2")).toEqual(["V = (C ? 1 : 2)"]);
	});

	test("inside ( and [ newlines are blanks", () => {
		expect(dump("V = (1\n\t+ 2\n)")).toEqual(["V = [(1 + 2)]"]);
		expect(dump("V = L[\n\t1\n]")).toEqual(["V = L[1]"]);
		expect(dump("lda (\n\t$80\n), y")).toEqual(["lda ($80),y"]);
	});

	test("inside {} too - entries need commas, trailing or leading", () => {
		expect(dump("V = .sum({\n\t1,\n\t2,\n})")).toEqual(["V = .sum({1, 2})"]);
		expect(dump("V = { 1\n\t, 2\n}")).toEqual(["V = {1, 2}"]);
		const { errors } = parse(new SourceFile("t", "V = {\n\t1\n\t2\n}\n"));
		expect(errors.map((e) => e.message)).toEqual(['"," or "}" expected']);
	});

	test("a trailing comma terminates: it is a separator, not an operator", () => {
		expect(dump(".byte 1,\n.byte 2")).toEqual([".byte 1,", ".byte 2"]);
		expect(dump(".word 1, 2,\nnop")).toEqual([".word 1, 2,", "nop"]);
	});

	test("a label's colon terminates", () => {
		expect(dump("end:\nnop")).toEqual(["end:", "nop"]);
		const [m] = parseOk(".macro m\nend:\n.endmacro\n");
		expect(m!.content?.type).toBe("macro");
	});

	test("prefix-position operators terminate: `jmp *`, `bne :-`, `lda #<`", () => {
		expect(dump("jmp *\nnop")).toEqual(["jmp *", "nop"]);
		expect(dump("bne :-\nnop")).toEqual(["bne :-", "nop"]);
		expect(parse(new SourceFile("t", "V = -\nnop\n")).errors).toHaveLength(1);
		expect(dump("lda #5\njmp *\nnop")).toEqual(["lda #5", "jmp *", "nop"]);
	});

	test("`*` as the program counter versus multiplication", () => {
		expect(dump("V = 2 *\n\t3")).toEqual(["V = (2 * 3)"]);
		expect(dump("V = * +\n\t1")).toEqual(["V = (* + 1)"]);
	});

	test("an unclassified trailing token terminates (fails in place)", () => {
		const { errors } = parse(new SourceFile("t", ".byte\n.byte 1\n"));
		expect(errors).toHaveLength(1);
		expect(errors[0]!.start).toBeLessThan(6);
		const r = parse(new SourceFile("t", "lda #~\nnop\n"));
		expect(r.errors).toHaveLength(1);
		expect(r.module.statements.map(stmt)).toEqual(["nop"]);
	});

	test("the absorbed newline is kept as trivia", () => {
		const [s] = parseOk("V = 1 +\n\t2\n");
		const c = s!.content;
		expect(c?.type).toBe("assignment");
		if (c?.type === "assignment" && c.expression.type === "infix-expression") {
			const after = c.expression.operator.after ?? [];
			expect(after.some((t) => t.type === "newline")).toBe(true);
		}
	});

	test("backslash continuation still works", () => {
		expect(dump(".byte 1, \\ ; six\n\t2")).toEqual([".byte 1, 2"]);
	});
});

describe("parenthesized macro parameter lists", () => {
	function params(src: string) {
		const [m] = parseOk(src);
		const c = m!.content?.type === "export" ? m!.content.content : m!.content;
		if (c?.type !== "macro") throw new Error("expected a macro definition");
		return c;
	}

	test("a multi-line list with contracts, defaults, .kwonly and a trailing comma", () => {
		const m = params(
			".export .macro open (\n" +
				"\t\tchannel: is_channel = .null,\n" +
				"\t\tmode: fits::lda,\n" +
				"\t\tsecondary_mode: fits::lda = .operand(#0),\n" +
				"\t\tspec,\n" +
				"\t\t.kwonly append_eol = .null,\n" +
				"\t)\n" +
				"\tnop\n" +
				".endmacro\n",
		);
		expect(m.params.map((p) => p.nameToken.text)).toEqual([
			"channel",
			"mode",
			"secondary_mode",
			"spec",
			"append_eol",
		]);
		expect(m.params.map((p) => !!p.contract)).toEqual([
			true,
			true,
			true,
			false,
			false,
		]);
		expect(m.params.map((p) => !!p.defaultOperand)).toEqual([
			true,
			false,
			true,
			false,
			true,
		]);
		expect(m.params[4]!.keywordOnly).toBe(true);
		expect(m.parens?.[0].type).toBe("(");
		expect(m.parens?.[1].type).toBe(")");
		expect(m.body.map(stmt)).toEqual(["nop"]);
	});

	test("the bare form is unchanged", () => {
		const m = params(".macro mva src, dest\n\tnop\n.endmacro\n");
		expect(m.params.map((p) => p.nameToken.text)).toEqual(["src", "dest"]);
		expect(m.parens).toBeUndefined();
	});

	test("an empty list and a one-line list", () => {
		expect(params(".macro m ()\n.endmacro\n").params).toEqual([]);
		expect(
			params(".macro m (a_, ...rest)\n.endmacro\n").params.map((p) => [
				p.nameToken.text,
				!!p.spread,
			]),
		).toEqual([
			["a_", false],
			["rest", true],
		]);
	});

	test("a missing `)` is reported on the header and the body is skipped", () => {
		const { errors, module } = parse(
			new SourceFile("t", ".macro m (a_, b_\n\tnop\n.endmacro\nnop\n"),
		);
		expect(errors.map((e) => e.message)).toEqual([") expected"]);
		expect(module.statements.map(stmt)).toEqual(["nop"]);
	});

	test("call sites are untouched: `m (1)` is a grouped argument", () => {
		expect(dump("m (1)\nm (1), y")).toEqual(["m (1)", "m (1),y"]);
	});
});
