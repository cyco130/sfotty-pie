import { describe, expect, test } from "vitest";
import { DOT_KEYWORDS } from "./lexer.ts";
import { BUILTIN_NAMES } from "./parser.ts";
import { ADDRESS_ATTRIBUTES, SEGMENT_ATTRIBUTES } from "./evaluate.ts";
import {
	ADDRESS_ATTRIBUTE_PARAMS,
	SEGMENT_ATTRIBUTE_PARAMS,
	SIGNATURES,
	formatSignature,
} from "./signatures.ts";

describe("the signature registry", () => {
	test("covers every directive keyword and builtin", () => {
		const missing = [...DOT_KEYWORDS, ...BUILTIN_NAMES].filter(
			(name) => !SIGNATURES.has(name),
		);
		expect(missing).toEqual([]);
	});

	test("its attribute tails are the assembler's", () => {
		expect(ADDRESS_ATTRIBUTE_PARAMS.map((p) => p.name)).toEqual([
			...ADDRESS_ATTRIBUTES,
		]);
		expect(SEGMENT_ATTRIBUTE_PARAMS.map((p) => p.name)).toEqual([
			...SEGMENT_ATTRIBUTES,
		]);
		expect(SIGNATURES.get("import")!.params.map((p) => p.name)).toEqual([
			"specifier",
			"segment_map",
		]);
	});

	test("renders signatures the way hover shows them", () => {
		expect(formatSignature(SIGNATURES.get("str")!)).toBe(
			".str(value, base = 10, min_length = 0)",
		);
		expect(formatSignature(SIGNATURES.get("slice")!)).toBe(
			".slice(list, start = 0, .kwonly end = .null, count = .null)",
		);
		expect(formatSignature(SIGNATURES.get("define_segment")!)).toBe(
			".define_segment name, .kwonly addrspace = 0, readable = 1, writable = 1, addrsize = 2",
		);
		expect(formatSignature(SIGNATURES.get("code")!)).toBe(".code");
	});
});
