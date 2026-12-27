export { assemble, type AssembleResult } from "./assemble.ts";
export { Codes, type Code } from "./codes.ts";
export type { Host } from "./loader.ts";
export type { Message, MessageNote } from "./parser.ts";
export { SEP, type Definition, type SymbolKind } from "./symbols.ts";
export type { ModuleScope, Reference } from "./scopes.ts";
export { DOT_KEYWORDS } from "./lexer.ts";
export {
	SIGNATURES,
	ADDRESS_ATTRIBUTE_PARAMS,
	SEGMENT_ATTRIBUTE_PARAMS,
	formatSignature,
	formatSignatureParts,
	type ParamSpec,
	type SignatureSpec,
} from "./signatures.ts";
export { scanExports, type ScannedExports } from "./scan-exports.ts";
export { BUILTIN_NAMES } from "./parser.ts";
export {
	ADDRESS_ATTRIBUTES,
	SEGMENT_ATTRIBUTES,
	evaluate,
	type EvalEnv,
	type SegmentInfo,
} from "./evaluate.ts";
export { parse } from "./parser.ts";
export { SourceFile } from "./source-file.ts";
export { OPCODES } from "./opcodes.ts";
export type { AddressValue, Value } from "./value.ts";
export {
	isTargetName,
	resolveTarget,
	TARGET_BY_EXTENSION,
	TARGETS,
	type AssembleOptions,
	type ResolvedTarget,
	type TargetName,
} from "./target.ts";
export { ENCODINGS, isEncoding, type Encoding } from "./text-encoding.ts";
export {
	mergeDebugInfo,
	type DebugInfo,
	type DebugRecord,
	type DebugItem,
	type DebugExpr,
	type DebugOp,
} from "./debug-info.ts";
export {
	docMarkdown,
	parseDocLines,
	type DocBlock,
	type DocSection,
} from "./docs.ts";
export { callContextAt, type CallContext } from "./call-context.ts";
export {
	listTests,
	TEST_HOSTS,
	type TestHostName,
	type TestSummary,
	type Expectation,
} from "./testing.ts";
export {
	assembleTest,
	expectationMet,
	matchExpectations,
} from "./test-build.ts";
export type {
	TestReport,
	TestReportSummary,
	TestFailure,
} from "./test-command.ts";
export { activeParameter } from "./signature.ts";
