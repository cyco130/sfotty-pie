import { Codes } from "./codes.ts";
import {
	foldDebugExpr,
	collectDebugRecord,
	finalizeDebugInfo,
	type DebugInfo,
	type PendingDebugRecord,
} from "./debug-info.ts";
import { encodeInstruction } from "./encode.ts";
import {
	runtime,
	aKind,
	allLiterals,
	checkOperandValue,
	constructAddress,
	evaluate,
	evaluateAddressAttributes,
	describeFailedCondition,
	formatReason,
	operandShape,
	reasonNotes,
	type Reason,
	SEGMENT_ATTRIBUTES,
	isBlankArgument,
	type AddressAttributeKey,
	type EvalEnv,
	type SegmentAttributeKey,
	type SegmentAttributes,
	type SegmentInfo,
} from "./evaluate.ts";
import { render, Segment, type Item } from "./layout.ts";
import { selectTest, stripTestBlocks, type Expectation } from "./testing.ts";
import { loadModules, type Host, type LoadedModule } from "./loader.ts";
import {
	directNames,
	expandModules,
	isBareNameContract,
	sugaredContract,
	macroKey,
	visitContentExpressions,
	visitExpression,
	resolveAnonymousLabels,
	scopeIfArms,
	scopeLocalLabels,
	scopeScopes,
	type MacroNav,
} from "./macros.ts";
import { Scopes, type ModuleScope, type Reference } from "./scopes.ts";
import {
	forEachIdentifier,
	getExpressionLocation,
	getExpressionOrigin,
	parse,
	type Assignment,
	type Attribute,
	type DictLiteral,
	type Expression,
	type IfArm,
	type IfBlock,
	type Message,
	type MessageNote,
	type Operand,
	type ScopeBlock,
	type Statement,
	type StatementContent,
	type ExpansionSite,
	getExpressionAnchorToken,
	ANONYMOUS_LABEL,
} from "./parser.ts";
import type { SubstitutionSite, Token } from "./lexer.ts";
import { bindArguments } from "./signature.ts";
import { ADDRESS_ATTRIBUTE_PARAMS, type SignatureSpec } from "./signatures.ts";
import {
	extractDocs,
	functionSignature,
	macroSignature,
	moduleDoc,
	type DocBlock,
} from "./docs.ts";
import {
	exportSites,
	exportedMacroParams,
	formatMacro,
	needsDefaultOutput,
	reattributeWrapper,
	reportUnmappedExport,
	wrapperIdFor,
	wrapperSource,
	wrappingHost,
} from "./default-output.ts";
import { SourceFile } from "./source-file.ts";
import {
	resolveTarget,
	TARGETS,
	type AssembleOptions,
	type ResolvedTarget,
} from "./target.ts";
import { encodeText } from "./text-encoding.ts";
import { SEP, type Definition } from "./symbols.ts";
import {
	decodeStringLiteral,
	isEqual,
	NULL,
	type DictValue,
	type FunctionValue,
	type Value,
} from "./value.ts";

export interface AssembleResult {
	/** The first output file's bytes (root segment `OUTPUT`). */
	output: Uint8Array;
	/** Every output file's bytes, by root: `OUTPUT`, `OUTPUT2`, ... (a program
	 * writes several by using those segments; the CLI maps them to its
	 * `-o` files in order). */
	outputs: Map<string, Uint8Array>;
	/** The debug sidecar per output (`debugInfo` is `OUTPUT`'s). */
	debugInfos: Map<string, DebugInfo>;
	symbols: Map<string, Value>;
	/**
	 * Every symbol's definition site, keyed by qualified name (module NUL
	 * name, dictionary paths NUL-joined further - the `Message.symbol`
	 * spelling). Unlike `symbols`, includes unresolved and function-valued
	 * symbols, and covers all modules, not just the entry.
	 */
	definitions: Map<string, Definition>;
	/**
	 * Every documented definition's `;;` doc block, keyed like `definitions`
	 * (macro and function parameters included, under their parameter keys;
	 * a module's doc under the module id).
	 */
	docs: Map<string, DocBlock>;
	/**
	 * Every user macro's and function's signature - parameters with contract
	 * and default source text, docs attached - keyed like `definitions`. The
	 * builtin registry (`SIGNATURES`) has the same shape.
	 */
	signatures: Map<string, SignatureSpec>;
	/**
	 * Every resolved symbol reference of the converged pass, per file:
	 * referencing span -> qualified name (a `definitions` key). Powers
	 * position-to-definition queries and find-references.
	 */
	references: Map<string, Reference[]>;
	/** Per-module visibility (imports and export sets), for scope-aware
	 * tooling like completion. */
	moduleScopes: Map<string, ModuleScope>;
	diagnostics: Message[];
	/** A test build's lifted `.expect`s (see testing.ts); empty otherwise. */
	expectations: Expectation[];
	/** Runtime debug records (`.rttrace`/`.rtassert`), for the sidecar. */
	debugInfo: DebugInfo;
	/** Every segment of the converged pass: declared attributes and where it
	 * landed (what `.segment(name)` reads), for tooling. */
	segments: Map<string, SegmentInfo>;
	/** Every source file the build read, by path, in load order (the entry
	 * first; library modules included) - what the outputs depend on. */
	sources: string[];
}

type Reporter = (
	code: string,
	message: string,
	span: readonly [number, number],
	file?: string,
	options?: {
		notes?: MessageNote[];
		symbol?: string;
		warning?: boolean;
		/** The span is a deliberately chosen site (an `.error` anchor, a
		 * caller's argument): narration must not relocate it to the call. */
		anchored?: boolean;
		/** The expansion trail of the statement the diagnostic came from -
		 * contract poisoning suppresses by it (see the per-pass reporter). */
		trail?: readonly ExpansionSite[];
		/** Set while a contract check evaluates: its own call's site, exempt
		 * from suppression so sibling checks of one call all report. */
		contractSite?: ExpansionSite;
		/** The diagnostic carries its own complete location story: narration
		 * wrappers must not prepend expansion/application hops. */
		bare?: true;
		/** The symbol whose definition was evaluating (see `Message.definer`). */
		definer?: string;
	},
) => void;

/** Report the directives a `.for` body may not contain. */
function rejectInForBodies(
	modules: readonly LoadedModule[],
	report: Reporter,
): void {
	for (const module of modules) {
		const walk = (
			statements: readonly Statement[],
			insideFor: boolean,
		): void => {
			for (const statement of statements) {
				const content = statement.content;
				if (!content) continue;
				if (insideFor) {
					const keyword =
						content.type === "import"
							? content.importToken
							: content.type === "export"
								? content.exportToken
								: content.type === "macro"
									? content.macroToken
									: content.type === "res"
										? content.resToken
										: content.type === "scope-block"
											? content.scopeToken
											: undefined;
					if (keyword) {
						report(
							Codes.DirectiveInForBody,
							`\`.${content.type === "scope-block" ? "scope" : content.type}\` is not allowed inside \`.for\`/\`.repeat\``,
							[keyword.start, keyword.end],
							keyword.origin ?? module.id,
						);
						continue;
					}
				}
				if (content.type === "if-block") {
					for (const arm of content.arms) walk(arm.body, insideFor);
				}
				if (content.type === "for-block") walk(content.body, true);
				if (content.type === "repeat-block") walk(content.body, true);
				if (content.type === "scope-block") walk(content.body, insideFor);
			}
		};
		walk(module.statements, false);
	}
}

/**
 * Report the directives a `.scope` body may not contain: `.import` and
 * `.export` always (a scope is not a module boundary), `.macro` only when
 * the scope sits under `.if`/`.for`/`.repeat` (a macro is static; a
 * conditional or repeated definition site is meaningless). Runs before macro
 * expansion, while `.macro` statements are still in the stream; scopes
 * written inside macro *bodies* are covered by `checkBody`'s blanket ban on
 * these directives there.
 */
/**
 * `.library name` declares a *namespace module*: importers bind it under a
 * name (`.import "atari/cio" cio`) or take an explicit list
 * (`.import "atari/cio" { open }`). A bare splat would dump the whole API
 * into the importer's scope, which is exactly what the declaration says not
 * to do - so it is an error, with the canonical spelling in the message.
 */
function rejectNamespaceSplats(
	modules: readonly LoadedModule[],
	report: Reporter,
): void {
	const namespaceNames = new Map<string, string>();
	for (const module of modules) {
		for (const statement of module.statements) {
			const content = statement.content;
			if (content?.type === "library" && content.nameToken) {
				namespaceNames.set(module.id, content.nameToken.text);
			}
		}
	}
	if (!namespaceNames.size) return;
	for (const module of modules) {
		for (const record of module.imports) {
			if (record.binding !== null || record.only) continue;
			const name = namespaceNames.get(record.id);
			if (name === undefined) continue;
			const spec = module.sourceFile.source.slice(
				record.span[0],
				record.span[1],
			);
			report(
				Codes.NamespaceModuleSplat,
				`Module ${spec} is a namespace module - bind it (\`.import ${spec} ${name}\`) or name what you need (\`.import ${spec} { ... }\`)`,
				record.span,
				module.id,
			);
		}
	}
}

function rejectInScopeBodies(
	modules: readonly LoadedModule[],
	report: Reporter,
): void {
	for (const module of modules) {
		const walk = (
			statements: readonly Statement[],
			insideScope: boolean,
			underControl: boolean,
		): void => {
			for (const statement of statements) {
				const content = statement.content;
				if (!content) continue;
				if (insideScope) {
					const keyword =
						content.type === "import"
							? content.importToken
							: content.type === "export"
								? content.exportToken
								: content.type === "macro" && underControl
									? content.macroToken
									: undefined;
					if (keyword) {
						report(
							Codes.DirectiveInScope,
							content.type === "macro"
								? "`.macro` inside `.scope` must not be under `.if`/`.for`/`.repeat`"
								: `\`.${content.type}\` is not allowed inside \`.scope\``,
							[keyword.start, keyword.end],
							keyword.origin ?? module.id,
						);
						continue;
					}
				}
				if (content.type === "if-block") {
					for (const arm of content.arms) walk(arm.body, insideScope, true);
				}
				if (content.type === "for-block" || content.type === "repeat-block") {
					walk(content.body, insideScope, true);
				}
				if (content.type === "scope-block") {
					walk(content.body, true, underControl);
				}
				if (
					content.type === "export" &&
					content.content?.type === "scope-block"
				) {
					walk(content.content.body, true, underControl);
				}
			}
		};
		walk(module.statements, false, false);
	}
}

/** A "previously ..." note pointing at `span` in `file`. */
function noteAt(
	message: string,
	span: readonly [number, number],
	file: string,
): MessageNote {
	return { message, start: span[0], end: span[1], file };
}

/**
 * "While expanding" notes for a diagnostic in a macro expansion, outermost
 * hop first. Each hop underlines the failing value *as written in that
 * macro's body* - the splice occurrence the value passed through (the
 * chain aligns with the innermost hops) - falling back to the hop's call
 * site when the value didn't pass through it; a hop that would just repeat
 * the error's own span is dropped. `instruction` widens the innermost
 * hop's note to start at the given mnemonic position (body coordinates),
 * for errors about the whole instruction rather than the operand value.
 */
function expansionNotes(
	trail: readonly ExpansionSite[],
	splices: readonly SubstitutionSite[],
	span: readonly [number, number],
	file: string,
	instruction?: { start: number; bodyFile: string | undefined },
	asHops = true,
): MessageNote[] {
	const hops = [...trail].reverse();
	const notes: MessageNote[] = [];
	for (let i = 0; i < hops.length; i++) {
		const splice = splices[i - (hops.length - splices.length)];
		let at: SubstitutionSite = splice ?? hops[i]!;
		if (
			instruction &&
			i === hops.length - 1 &&
			splice !== undefined &&
			splice.file === instruction.bodyFile
		) {
			at = { file: splice.file, start: instruction.start, end: splice.end };
		}
		if (at.file === file && at.start === span[0] && at.end === span[1]) {
			continue;
		}
		notes.push({
			...noteAt(
				`While expanding \`${hops[i]!.macro}\``,
				[at.start, at.end],
				at.file,
			),
			...(asHops ? { hop: `\`${hops[i]!.macro}\`` } : {}),
			...(splice !== undefined && { spliced: true as const }),
		});
	}
	return notes;
}

// Function values interned per definition site (see defineAssignment).
const functionValues = new WeakMap<Assignment, FunctionValue>();

/**
 * Assemble a single source string (no module imports). Synchronous - there is
 * no `Host` to consult, so nothing async can happen.
 */
export function assemble(
	source: string,
	name?: string,
	options?: AssembleOptions,
): AssembleResult;
/**
 * Assemble a project rooted at `entry`, reaching other modules through `host`.
 * Asynchronous: the host (the only I/O) is consulted upfront while loading the
 * module graph; everything after that is the synchronous core.
 */
export function assemble(
	entry: string,
	host: Host,
	options?: AssembleOptions,
): Promise<AssembleResult>;
export function assemble(
	sourceOrEntry: string,
	nameOrHost: string | Host = "input",
	options?: AssembleOptions,
): AssembleResult | Promise<AssembleResult> {
	if (typeof nameOrHost === "object") {
		return assembleProject(sourceOrEntry, nameOrHost, options);
	}
	// Single source: one module with no imports, assembled synchronously.
	const name = nameOrHost;
	const diagnostics: Message[] = [];
	const sourceFile = new SourceFile(name, sourceOrEntry);
	const { module, errors, lineBreaks } = parse(sourceFile);
	for (const error of errors) error.file = name;
	diagnostics.push(...errors);
	const modules: LoadedModule[] = [
		{
			id: name,
			path: name,
			sourceFile,
			statements: module.statements,
			lineBreaks,
			imports: [],
		},
	];
	return assembleModules(modules, name, diagnostics, options);
}

async function assembleProject(
	entryId: string,
	host: Host,
	options?: AssembleOptions,
): Promise<AssembleResult> {
	const loadDiagnostics: Message[] = [];
	const modules = await loadModules(entryId, host, loadDiagnostics);
	const entry = modules.find((m) => m.id === entryId);
	if (
		options?.format === false ||
		!entry ||
		loadDiagnostics.some((d) => d.type === "error")
	) {
		return assembleModules(modules, entryId, loadDiagnostics, options);
	}
	// A `.library` entry lays out nothing by declaration (its groups are
	// dead until something imports and uses them), so there is nothing to
	// wrap - and its exports are an API, not output arguments.
	const library = entry.statements.some((s) => s.content?.type === "library");
	if (library || !needsDefaultOutput(modules)) {
		if (options?.explicitFormat && options.format) {
			// An explicit format against an entry that lays itself out (or a
			// library, which lays out nothing) would be ignored - say so.
			loadDiagnostics.push({
				type: "error",
				code: Codes.FormatIgnored,
				start: 0,
				end: 0,
				message: library
					? `Format "${options.format}" has no effect: the entry is a \`.library\`, which lays out nothing`
					: `Format "${options.format}" has no effect: the entry lays out its own output (the default output only applies to an entry that emits no segments itself)`,
				file: entryId,
			});
		}
		return assembleModules(modules, entryId, loadDiagnostics, options);
	}

	// The default output: nothing in the closure lays segments out, so wrap
	// the entry in the format's output call (see default-output.ts).
	const target = resolveTarget(options);
	const format = options?.format ?? target.defaultFormat;
	const spec = target.formats[format];
	const macro = formatMacro(format);
	if (spec === undefined) {
		loadDiagnostics.push({
			type: "error",
			code: Codes.NoDefaultOutput,
			start: 0,
			end: 0,
			message: `No default output format "${format}" for target "${target.name}" (${Object.keys(target.formats).join(", ")}) - call an output macro yourself`,
			file: entryId,
		});
		return assembleModules(modules, entryId, loadDiagnostics, options);
	}
	// The format library's macro parameters are the schema for the entry's
	// exports; the library is read once ahead to check them.
	let libraryId: string | undefined;
	try {
		libraryId = await host.resolve(spec, entryId);
	} catch {
		/* reported by the wrapper's own import below */
	}
	let params: string[] | undefined;
	if (libraryId !== undefined) {
		try {
			const source = await host.read(libraryId);
			const { module, lineBreaks } = parse(new SourceFile(libraryId, source));
			params = exportedMacroParams(
				{
					id: libraryId,
					path: libraryId,
					sourceFile: new SourceFile(libraryId, source),
					statements: module.statements,
					lineBreaks,
					imports: [],
				},
				macro,
			);
		} catch {
			/* likewise */
		}
	}
	const passed: string[] = [];
	const exportSpans = new Map<string, readonly [number, number]>();
	for (const site of exportSites(entry)) {
		if (params && !site.macro && params.includes(site.name)) {
			if (!passed.includes(site.name)) passed.push(site.name);
			if (!exportSpans.has(site.name)) exportSpans.set(site.name, site.span);
		} else if (params && !options?.lenientDefaultOutput) {
			reportUnmappedExport(loadDiagnostics, entryId, site, macro, params);
		}
	}
	const wrapperId = wrapperIdFor(entryId);
	const { source, argumentSpans } = wrapperSource(entryId, spec, macro, passed);
	const wrapped = await loadModules(
		wrapperId,
		wrappingHost(host, wrapperId, source, entryId),
		loadDiagnostics,
	);
	return assembleModules(wrapped, wrapperId, loadDiagnostics, {
		...options,
		wrapper: { id: wrapperId, entryId, macro, argumentSpans, exportSpans },
	});
}

/**
 * The synchronous core: expand macros, then run the multipass collect->render
 * loop over the (already loaded) modules. `priorDiagnostics` are the load/parse
 * diagnostics gathered before this point.
 */
function assembleModules(
	loaded: readonly LoadedModule[],
	entryId: string,
	priorDiagnostics: Message[],
	options?: AssembleOptions,
): AssembleResult {
	const target = resolveTarget(options);
	// A test build: the selected block becomes its module's exported routine
	// (see testing.ts); then every test block is stripped - parsed and
	// otherwise absent. Here, the one funnel: the default-output wrapper
	// reloads the modules, so an earlier transform would be lost.
	let expectations: Expectation[] = [];
	if (options?.test) {
		const under = loaded.find((m) => m.id === options.test!.module);
		const lifted = under && selectTest(under, options.test.name);
		if (lifted) {
			expectations = lifted;
		} else {
			priorDiagnostics.push({
				type: "error",
				code: Codes.NoSuchTest,
				start: 0,
				end: 0,
				message: `No test block named "${options.test.name}"`,
				file: options.test.module,
			});
		}
	}
	stripTestBlocks(loaded);
	// Macro expansion is static and runs once, before the multipass.
	const expandReport: Reporter = (code, message, span, file, options) => {
		priorDiagnostics.push({
			type: "error",
			code,
			start: span[0],
			end: span[1],
			message,
			file,
			notes: options?.notes,
			symbol: options?.symbol,
		});
	};
	// Anonymous labels are numbered first: they're positional, so they have to
	// be resolved while the statement stream is still exactly what was written.
	resolveAnonymousLabels(loaded, expandReport);
	// Local labels resolve next, while the stream still reflects what was
	// written: qualifying `@name` before expansion keeps macro hygiene and
	// local scoping from reaching into each other.
	scopeLocalLabels(loaded, expandReport);
	// `.scope` body restrictions are checked pre-expansion, while `.macro`
	// statements are still in the stream.
	rejectInScopeBodies(loaded, expandReport);
	// `.library name` modules refuse bare splat imports.
	rejectNamespaceSplats(loaded, expandReport);
	// Qualify written `.scope`s (static, run-once): members rename to their
	// dict-entry table spelling *before* expansion, so scope-body macros
	// collect with final names and spliced macro bodies land in
	// already-qualified scopes (no capture of the calling scope's members).
	const scopeCounter = { n: 0 };
	scopeScopes(loaded, expandReport, scopeCounter);
	const macroNav: MacroNav = {
		definitions: new Map(),
		references: new Map(),
		exports: new Map(),
	};
	const modules = expandModules(loaded, expandReport, scopeCounter, macroNav);
	// Arm-scope `.if` blocks (also a static, run-once step): names defined
	// inside arms become arm-local so the outside-visible definition set stays
	// pass-invariant while arm selection iterates.
	scopeIfArms(modules, expandReport);
	// `.for` body restrictions: the static-layer directives can't repeat per
	// iteration, and `.res` re-evaluates at render, where the iteration
	// scope is gone.
	rejectInForBodies(modules, expandReport);
	// Second scope-qualification run: reaches the scopes macro expansion
	// spliced in (already-qualified blocks are skipped).
	scopeScopes(modules, expandReport, scopeCounter);

	const scopes = new Scopes(modules);
	// A destructuring import names exports: a name the module exports in
	// neither namespace is a mistake (structural - export sets never change
	// across passes, so this belongs here, not in the pass loop).
	for (const module of modules) {
		for (const record of module.imports) {
			if (!record.only) continue;
			for (const [local, exported] of record.only) {
				if (
					scopes.isExported(record.id, exported) ||
					(macroNav.exports.get(record.id)?.has(exported) ?? false)
				) {
					continue;
				}
				expandReport(
					Codes.ImportNameNotExported,
					`"${exported}" is not exported by this module`,
					record.onlySpans?.get(local) ?? record.span,
					module.id,
					{ symbol: exported },
				);
			}
		}
	}
	let output: number[] = [];
	let outputs = new Map<string, number[]>();
	let rootOf = new Map<string, string>();
	let diagnostics: Message[] = [];
	// Definers of problems that were reported already (dedup'd repeats);
	// see the errored-definitions closure after the loop.
	let erroredDefiners = new Set<string>();
	let debugRecords: PendingDebugRecord[] = [];
	let bases = new Map<string, bigint>(); // segment run bases from the previous render
	let loadBases = new Map<string, bigint | null>(); // and load bases
	let resSizes = new Map<string, bigint>(); // `res` sizes from the previous render
	let sizes = new Map<string, bigint>(); // segment sizes from the previous render
	// declared segment attributes from the previous collect
	let segmentAttributes = new Map<string, SegmentAttributes>();
	// The previous pass's end-of-pass variable table, for `.final(var)`.
	let finalVariables: ReadonlyMap<string, Value | undefined> = new Map();
	// Reference-driven layout: every module's root content is laid out
	// (importing it is the ask); `.group`s inside come alive as live content
	// references their labels (sticky across passes).
	const liveness = new Liveness(modules.map((m) => m.id));
	// the previous pass's segment names and discards, for `.segment(name)`
	let previousSegments: PreviousSegments = {
		names: new Set(),
		declared: new Set(),
		discards: new Set(),
		attributes: segmentAttributes,
		bytes: new Map(),
	};

	// Pessimistic shrink-only sizing is monotone; label values still flow a hop
	// per pass (render defines them after collect). The cap is a generous
	// backstop; `.if` arm statements count too.
	const countStatements = (statements: readonly Statement[]): number =>
		statements.reduce(
			(n, s) =>
				n +
				1 +
				(s.content?.type === "if-block"
					? s.content.arms.reduce((m, a) => m + countStatements(a.body), 0)
					: s.content?.type === "for-block" ||
						  s.content?.type === "repeat-block" ||
						  s.content?.type === "scope-block"
						? countStatements(s.content.body)
						: s.content?.type === "export" &&
							  s.content.content?.type === "scope-block"
							? countStatements(s.content.content.body)
							: 0),
			0,
		);
	// Where definition bodies lie, per file: a narrated diagnostic raised
	// inside one (a macro body, an expression macro's definition) relocates
	// to the source-level call; one raised in the caller's own text (a
	// spliced argument) stays where it is.
	const bodyRanges = new Map<string, [number, number][]>();
	const addBodyRange = (file: string, range: [number, number]): void => {
		const list = bodyRanges.get(file);
		if (list) list.push(range);
		else bodyRanges.set(file, [range]);
	};
	const lastEnd = (statements: readonly Statement[], from: number): number => {
		let end = from;
		for (const statement of statements) {
			if (statement.newline) end = Math.max(end, statement.newline.end);
			const content = statement.content;
			if (content?.type === "if-block") {
				for (const arm of content.arms) end = lastEnd(arm.body, end);
			} else if (
				content?.type === "for-block" ||
				content?.type === "repeat-block" ||
				content?.type === "scope-block" ||
				content?.type === "macro"
			) {
				end = lastEnd(content.body, end);
			}
		}
		return end;
	};
	const collectBodyRanges = (
		file: string,
		statements: readonly Statement[],
	): void => {
		for (const statement of statements) {
			let content = statement.content;
			if (content?.type === "export") content = content.content;
			if (!content) continue;
			if (content.type === "macro") {
				addBodyRange(file, [
					content.macroToken.start,
					lastEnd(content.body, content.nameToken.end),
				]);
			} else if (content.type === "assignment" && content.params) {
				addBodyRange(file, [
					content.identifier.start,
					statement.newline?.end ??
						getExpressionLocation(content.expression)[1],
				]);
			} else if (content.type === "if-block") {
				for (const arm of content.arms) collectBodyRanges(file, arm.body);
			} else if (
				content.type === "for-block" ||
				content.type === "repeat-block" ||
				content.type === "scope-block"
			) {
				collectBodyRanges(file, content.body);
			}
		}
	};
	for (const module of loaded) collectBodyRanges(module.id, module.statements);
	const inBody = (
		file: string | undefined,
		span: readonly [number, number],
	): boolean =>
		file !== undefined &&
		(bodyRanges
			.get(file)
			?.some(([start, end]) => span[0] >= start && span[1] <= end) ??
			false);
	const statementCount = modules.reduce(
		(n, m) => n + countStatements(m.statements),
		0,
	);
	const cap = Math.max(statementCount + 1, 8);
	let converged = false;
	// The final pass's segment/discard bookkeeping, for the discarded-label
	// annotation below.
	let finalSegments = new Map<string, Segment>();
	let finalDiscards = new Map<string, SegmentSite>();
	let finalRendered = new Map<string, number[]>();
	let finalCollected: CollectResult | undefined;

	for (let pass = 0; pass < cap; pass++) {
		const snapshot = scopes.snapshot();
		scopes.beginPass();
		diagnostics = [];
		debugRecords = []; // collect replays per pass; the converged pass's win
		// Dedup on identity: a definition-site error in a macro body fires
		// once per expansion; distinct problems always differ in span or file.
		const seen = new Set<string>();
		erroredDefiners = new Set();
		// Calls whose parameter contract failed this pass: diagnostics from
		// their expansions (nested calls included - the trail runs through
		// the poisoned site) are suppressed, killing the garbage-argument
		// cascade. The site of the failing check itself is exempt, so every
		// violated contract of one call reports.
		const poisoned = new Set<ExpansionSite>();
		const report: Reporter = (code, message, span, file, options) => {
			if (
				options?.trail?.some(
					(site) => poisoned.has(site) && site !== options.contractSite,
				)
			) {
				return;
			}
			// A narrated diagnostic - raised inside a macro or function body,
			// reached through expansion/application hops - reports at the
			// outermost hop, the source-level call: that is where the reader
			// is, and usually where the fix goes. The remaining hops follow
			// as notes, inward, ending with the body site ("In the body of").
			// One report per expansion: the same body span reached from two
			// calls reports twice, each at its call.
			const hops = options?.notes?.filter((n) => n.hop !== undefined) ?? [];
			const others = options?.notes?.filter((n) => n.hop === undefined) ?? [];
			const outer =
				options?.anchored || !inBody(file, span) ? undefined : hops[0];
			const key = [
				code,
				file ?? "",
				span[0],
				span[1],
				message,
				outer ? `${outer.file ?? ""}:${outer.start}:${outer.end}` : "",
			].join("\0");
			if (seen.has(key)) {
				// A repeat of a reported problem, raised again while defining
				// a symbol: the symbol is errored all the same.
				if (options?.definer) erroredDefiners.add(options.definer);
				return;
			}
			seen.add(key);
			if (!outer) {
				diagnostics.push({
					type: options?.warning ? "warning" : "error",
					code,
					start: span[0],
					end: span[1],
					message,
					file,
					notes: options?.notes?.length ? [...others, ...hops] : undefined,
					symbol: options?.symbol,
					definer: options?.definer,
				});
				return;
			}
			// The body the error's own span sits in: the innermost hop the
			// value did NOT splice through - past a splice, the value's text
			// was written one body further out. (Splices align innermost, so
			// the last splice-less hop note names the owner; with none, the
			// value came from the source level and the innermost hop stands.)
			const owner = [...hops].reverse().find((n) => !n.spliced) ?? hops[0]!;
			// Notes read outermost to innermost. A splice-carrying hop note
			// sits *inside* that hop's body - one level deeper than the
			// error's own span, which was written in `owner`'s body - so the
			// body-site note goes before the spliced notes, not last.
			const remaining = hops.slice(1);
			const firstSpliced = remaining.findIndex((n) => n.spliced);
			const bodyNote = {
				message: `In the body of ${owner.hop}`,
				start: span[0],
				end: span[1],
				file,
				origin: true as const,
			};
			const chain =
				firstSpliced === -1
					? [...remaining, bodyNote]
					: [
							...remaining.slice(0, firstSpliced),
							bodyNote,
							...remaining.slice(firstSpliced),
						];
			diagnostics.push({
				type: options?.warning ? "warning" : "error",
				code,
				start: outer.start,
				end: outer.end,
				message,
				file: outer.file ?? file,
				notes: [...chain, ...others],
				symbol: options?.symbol,
				symbolFile: options?.symbol !== undefined ? file : undefined,
				definer: options?.definer,
			});
		};

		// Collect content into segments (defining constants), then render OUTPUT
		// to bytes (defining labels). Everything evaluates against the previous
		// pass's symbol values and segment bases; this pass produces the new ones.
		const collected = collect(
			modules,
			scopes,
			report,
			bases,
			loadBases,
			resSizes,
			sizes,
			previousSegments,
			debugRecords,
			target,
			liveness,
			finalVariables,
			(site) => poisoned.add(site),
		);
		const { segments, firstSeen, discards } = collected;
		// A `.library` module may not import a module with root content - that
		// import would be a layout side effect of importing the library.
		for (const module of modules) {
			if (!collected.libraries.has(module.id)) continue;
			for (const record of module.imports) {
				if (!collected.rootsWithContent.has(record.id)) continue;
				report(
					Codes.LibraryImportsSideEffects,
					"A `.library` module cannot import a module with root content (importing it lays that content out)",
					record.span,
					module.id,
				);
			}
		}
		finalSegments = segments;
		finalDiscards = discards;
		finalCollected = collected;

		// Segment sanitation: every defined segment must be consumed - placed
		// with `.emit`/`.emplace` somewhere, or deliberately dropped with
		// `.discard`. This is the typo net: a stray `.segment "CODW"` must not
		// silently orphan its bytes.
		// `placedAt` = the run side (`.emit`/`.emplace`/`.emplace_run`);
		// `loadPlacedAt` = the load side (`.emit`/`.emit_load`). A segment
		// needs a run placement (or a discard); one that carries content and
		// is placed to run only by `.emplace_run` needs a load placement too,
		// and a `.emit_load` needs its `.emplace_run`.
		const placedAt = new Map<string, SegmentSite>();
		const loadPlacedAt = new Map<string, SegmentSite>();
		const runOnlyAt = new Map<string, SegmentSite>();
		// Which segment holds each segment's first placement (for "placed in
		// X, which never reaches an output").
		const placedIn = new Map<string, string>();
		for (const segment of segments.values()) {
			for (const item of segment.items) {
				if (item.kind !== "emit" && item.kind !== "emplace") continue;
				const site = { span: item.span, moduleId: item.moduleId };
				const claimsRun = !(item.kind === "emit" && item.loadOnly);
				const claimsLoad = item.kind === "emit";
				if (!placedIn.has(item.segment)) {
					placedIn.set(item.segment, segment.name);
				}
				if (claimsRun && !placedAt.has(item.segment))
					placedAt.set(item.segment, site);
				if (claimsLoad && !loadPlacedAt.has(item.segment))
					loadPlacedAt.set(item.segment, site);
				if (
					item.kind === "emplace" &&
					item.runOnly &&
					!runOnlyAt.has(item.segment)
				) {
					runOnlyAt.set(item.segment, site);
				}
			}
		}
		for (const [name, site] of loadPlacedAt) {
			if (!placedAt.has(name) && segments.has(name) && !discards.has(name)) {
				report(
					Codes.LoadWithoutRun,
					`Segment "${name}" is emitted for load but never placed to run - \`.emplace_run\` it where it executes`,
					site.span,
					site.moduleId,
				);
			}
		}
		for (const [name, site] of runOnlyAt) {
			const segment = segments.get(name);
			const hasContent = segment?.items.some(
				(item) => item.kind === "bytes" && item.bytes.length > 0,
			);
			if (hasContent && !loadPlacedAt.has(name)) {
				report(
					Codes.RunWithoutLoad,
					`Segment "${name}" has content but no load placement - \`.emit_load\` it where its bytes should sit (or \`.emplace\` a content-free segment)`,
					site.span,
					site.moduleId,
				);
			}
		}
		for (const [name, site] of discards) {
			if (!segments.has(name)) {
				report(
					Codes.UnknownSegment,
					`Unknown segment "${name}"`,
					site.span,
					site.moduleId,
				);
				continue;
			}
			const placed = placedAt.get(name);
			if (placed) {
				report(
					Codes.DiscardedButPlaced,
					`Segment "${name}" is discarded but also placed`,
					site.span,
					site.moduleId,
					{ notes: [noteAt("Placed here", placed.span, placed.moduleId)] },
				);
			}
		}
		// The roots: `OUTPUT` and `OUTPUT<n>` (n >= 2, dense - a gap would
		// mis-map a positional `-o` list).
		const rootNames = ["OUTPUT"];
		for (let n = 2; segments.has(`OUTPUT${n}`); n++)
			rootNames.push(`OUTPUT${n}`);
		for (const name of segments.keys()) {
			const gap = /^OUTPUT(\d+)$/.exec(name);
			if (gap && !rootNames.includes(name)) {
				const site = firstSeen.get(name);
				report(
					Codes.OutputGap,
					`Output segment "${name}" skips a number - outputs are "OUTPUT", "OUTPUT2", "OUTPUT3", ... without gaps`,
					site?.span ?? [0, 0],
					site?.moduleId,
				);
			}
		}
		for (const name of segments.keys()) {
			if (
				isOutputRoot(name) ||
				placedAt.has(name) ||
				loadPlacedAt.has(name) || // reported above, more specifically
				discards.has(name)
			) {
				continue;
			}
			const seen = firstSeen.get(name);
			report(
				Codes.NeverPlaced,
				`Segment "${name}" is never placed - \`.emit\`, \`.emplace\`, or \`.discard\` it`,
				seen?.span ?? [0, 0],
				seen?.moduleId,
				// A segment introduced by a contract-poisoned expansion is an
				// echo of the contract failure, like its other diagnostics.
				{ trail: seen?.trail },
			);
		}

		const result = render(
			segments,
			rootNames,
			(moduleId, name, value, kind, span) => {
				const prior = scopes.defineLocal(moduleId, name, value, kind, span);
				if (prior) {
					report(
						Codes.AlreadyDefined,
						`Symbol "${name}" is already defined`,
						span,
						moduleId,
						{ notes: [noteAt("First defined here", prior, moduleId)] },
					);
				}
			},
			(expression, moduleId, location, attributes, trail, variables) =>
				evaluate(
					expression,
					narratedEnv(
						moduleEnv(moduleId, scopes, location, report, target, {
							currentAttributes: () => attributes,
							segmentInfo: collected.segmentInfo,
							variables,
						}),
						trail,
						moduleId,
						// The hop notes then underline the value as written in
						// each macro body, not just the call sites.
						getExpressionAnchorToken(expression)?.substitutedAt ?? [],
					),
				),
			// Render-time diagnostics from macro-expanded statements carry the
			// expansion trail on their items; narrate it like collect does.
			(code, message, span, file, options) =>
				report(code, message, span, file, {
					notes: [
						...(options?.trail?.length
							? expansionNotes(options.trail, [], span, file ?? "")
							: []),
						...(options?.notes ?? []),
					],
					symbol: options?.symbol,
					trail: options?.trail,
				}),
			bases,
		);
		// A zero-page segment (`addrsize: 1`) must land wholly inside page
		// zero: checked against where this render put it. (Its addresses still
		// size by value today; the constraint is what the attribute means
		// until relocatable segments make it inheritable.)
		for (const [name, segment] of segments) {
			if (segment.attributes.addrsize !== 1) continue;
			const base = result.bases.get(name);
			const size = result.sizes.get(name);
			if (base === undefined || size === undefined) continue;
			if (base + size <= 0x100n) continue;
			const placed = placedAt.get(name);
			const declared = collected.attributeSites.get(name + "\0addrsize");
			const where = placed ?? declared;
			report(
				Codes.SegmentOutOfZeroPage,
				`Segment "${name}" is declared zero page (\`addrsize: 1\`) but renders at $${base.toString(16).toUpperCase().padStart(4, "0")}-$${(base + size - 1n).toString(16).toUpperCase().padStart(4, "0")}`,
				where?.span ?? [0, 0],
				where?.moduleId,
				{
					notes:
						declared && placed
							? [
									noteAt(
										"Declared zero page here",
										declared.span,
										declared.moduleId,
									),
								]
							: [],
				},
			);
		}
		// A placement the walk from the roots never reached: the segment is
		// placed, but inside a segment that is itself never laid out (or
		// inside itself). `.emit`/`.emplace` statements belong in a root, or
		// in a segment placed from one - the never-placed check above can't
		// see this, since the placement exists.
		for (const [name, container] of placedIn) {
			if (
				result.rendered.has(name) ||
				discards.has(name) ||
				!segments.has(name) ||
				isOutputRoot(container) ||
				result.rendered.has(container)
			) {
				continue;
			}
			const site = placedAt.get(name) ?? loadPlacedAt.get(name);
			if (!site) continue;
			report(
				Codes.UnreachedPlacement,
				container === name
					? `Segment "${name}" is placed inside itself - place it from "OUTPUT" (or a segment placed there)`
					: `Segment "${name}" is placed inside "${container}", which never reaches an output - place it from "OUTPUT" (or a segment placed there)`,
				site.span,
				site.moduleId,
			);
		}
		finalRendered = result.rendered;
		const previous = output;
		const previousOutputs = outputs;
		outputs = result.outputs;
		rootOf = result.rootOf;
		const previousBases = bases;
		const previousResSizes = resSizes;
		const previousSizes = sizes;
		const previousAttributes = segmentAttributes;
		output = result.bytes;
		bases = result.bases;
		const previousLoadBases = loadBases;
		loadBases = result.loadBases;
		resSizes = result.resSizes;
		sizes = result.sizes;
		segmentAttributes = collected.segmentAttributes;
		const previousFinal = finalVariables;
		finalVariables = collected.variables;
		previousSegments = {
			names: new Set(segments.keys()),
			declared: collected.declaredSegments,
			discards: new Set(discards.keys()),
			attributes: segmentAttributes,
			bytes: result.rendered,
		};

		// Converged only when the symbol table, the output bytes, AND the
		// layout-feedback maps are all stable. Symbols alone miss non-symbol
		// state that feeds bytes (segment bases, `.res` counts); bytes alone
		// would stop early on placeholder streaks while values are still
		// propagating; and the feedback maps catch what neither can see - a
		// segment placed under an `.if` bounds check may be byte- and
		// symbol-invisible while its size is still one pass from reaching
		// collect's `*`.
		// Liveness: close over this pass's live references; new live modules
		// mean another pass (their content joins layout next time).
		const cameAlive = liveness.propagate();
		if (
			!cameAlive &&
			!scopes.changedSince(snapshot) &&
			bytesEqual(output, previous) &&
			outputsEqual(outputs, previousOutputs) &&
			mapsEqual(bases, previousBases) &&
			mapsEqual(loadBases, previousLoadBases) &&
			variablesEqual(finalVariables, previousFinal) &&
			mapsEqual(resSizes, previousResSizes) &&
			mapsEqual(sizes, previousSizes) &&
			attributeMapsEqual(segmentAttributes, previousAttributes)
		) {
			converged = true;
			break;
		}
	}

	if (!converged) {
		// The last pass's state is valid (pessimistic), just possibly suboptimal.
		diagnostics.push({
			type: "warning",
			code: Codes.DidNotConverge,
			start: 0,
			end: 0,
			message: `Assembly did not converge after ${cap} passes; some operands may be larger than necessary.`,
		});
	}

	// A reference to a label in a discarded segment is an ordinary undefined
	// symbol (the label is never rendered, deliberately) - but bare "undefined"
	// is baffling when the definition is right there in the source, so explain
	// with notes pointing at the definition and the discard. Matching is
	// structural: the diagnostic's `symbol` is resolved from its module via the
	// same scope-resolution rules a real reference uses, so cross-module
	// references (splat or namespaced imports) annotate too, and an unrelated
	// same-named symbol elsewhere never does.
	const discardedLabels = new Map<
		string,
		{ segment: string; label: MessageNote; discard: SegmentSite }
	>();
	for (const [segName, discardSite] of finalDiscards) {
		const segment = finalSegments.get(segName);
		if (!segment) continue;
		for (const item of segment.items) {
			if (item.kind !== "label") continue;
			discardedLabels.set(item.moduleId + SEP + item.name, {
				segment: segName,
				label: noteAt(
					`Defined here, in discarded segment "${segName}"`,
					item.span,
					item.moduleId,
				),
				discard: discardSite,
			});
		}
	}
	const discardedLabelFor = (
		fromModule: string | undefined,
		symbol: string | undefined,
	) => {
		if (fromModule === undefined || symbol === undefined) return undefined;
		const own = fromModule + SEP + symbol;
		if (discardedLabels.has(own)) return discardedLabels.get(own);
		const target = scopes.resolutionTarget(fromModule, symbol);
		return target === undefined ? undefined : discardedLabels.get(target);
	};
	// A bare `.export name` must name a definition made somewhere in its
	// module, and a symbol may be exported only once (exported macros live in
	// the mnemonic namespace and have their own duplicate check).
	for (const module of modules) {
		const exported = new Map<string, readonly [number, number]>();
		for (const statement of module.statements) {
			const content = statement.content;
			if (content?.type !== "export") continue;
			const nameToken =
				content.nameToken ??
				(content.content?.type === "assignment"
					? content.content.identifier
					: undefined);
			if (!nameToken) continue;
			const priorExport = exported.get(nameToken.text);
			if (priorExport) {
				diagnostics.push({
					type: "error",
					code: Codes.AlreadyExported,
					start: nameToken.start,
					end: nameToken.end,
					message: `Symbol "${nameToken.text}" is already exported`,
					file: module.id,
					notes: [noteAt("First exported here", priorExport, module.id)],
				});
			} else {
				exported.set(nameToken.text, [nameToken.start, nameToken.end]);
			}
			if (
				content.nameToken &&
				!content.definesLabel &&
				!scopes.isDefined(module.id, content.nameToken.text) &&
				// A namespace binding exports as a namespace - importers reach
				// the bound module's exports through it.
				!scopes.hasBinding(module.id, content.nameToken.text) &&
				// A name that resolves through the module's imports is a
				// re-export (`.import "./open.s"` + `.export open`), not a
				// typo; if it's defined nowhere along the chain, the origin
				// module's own export walk reports it there.
				scopes.resolutionTarget(module.id, content.nameToken.text) === undefined
			) {
				diagnostics.push({
					type: "error",
					code: Codes.ExportNeverDefined,
					start: content.nameToken.start,
					end: content.nameToken.end,
					message: `Exported symbol "${content.nameToken.text}" is never defined`,
					file: module.id,
					symbol: content.nameToken.text,
				});
			}
		}
	}

	// A label in a segment that was never laid out (not discarded - that's
	// deliberate, and annotated above) is never defined, so every reference
	// to it reads as undefined. The segment's own diagnostic (never placed,
	// placed inside itself, ...) is the real report; the undefined-symbol
	// errors are noise on top, so they are dropped - matched structurally,
	// like the discarded ones.
	const unplacedLabels = new Set<string>();
	for (const [segName, segment] of finalSegments) {
		if (
			finalRendered.has(segName) ||
			finalDiscards.has(segName) ||
			isOutputRoot(segName)
		) {
			continue;
		}
		for (const item of segment.items) {
			if (item.kind === "label")
				unplacedLabels.add(item.moduleId + SEP + item.name);
		}
	}
	if (unplacedLabels.size) {
		const unplacedLabelFor = (
			fromModule: string | undefined,
			symbol: string | undefined,
		): boolean => {
			if (fromModule === undefined || symbol === undefined) return false;
			if (unplacedLabels.has(fromModule + SEP + symbol)) return true;
			const target = scopes.resolutionTarget(fromModule, symbol);
			return target !== undefined && unplacedLabels.has(target);
		};
		for (let i = diagnostics.length - 1; i >= 0; i--) {
			const diagnostic = diagnostics[i]!;
			if (
				diagnostic.code === Codes.UndefinedSymbol &&
				unplacedLabelFor(
					diagnostic.symbolFile ?? diagnostic.file,
					diagnostic.symbol,
				)
			) {
				diagnostics.splice(i, 1);
			}
		}
	}

	// Errored definitions. A definition that reported an error leaves its
	// symbol unresolved, and so does every definition that read it (the
	// liveness dependency graph already records what each definition
	// touched). Reading such a symbol then reports it as undefined - true,
	// but an echo of the real error. Close over the graph and drop those.
	const errored = new Set<string>(erroredDefiners);
	for (const diagnostic of diagnostics) {
		if (diagnostic.type === "error" && diagnostic.definer !== undefined) {
			errored.add(diagnostic.definer);
		}
	}
	if (errored.size) {
		for (let grew = true; grew; ) {
			grew = false;
			for (const [from, to] of liveness.dependencies) {
				if (errored.has(from)) continue;
				for (const dependency of to) {
					if (errored.has(dependency)) {
						errored.add(from);
						grew = true;
						break;
					}
				}
			}
		}
		const erroredFor = (
			fromModule: string | undefined,
			symbol: string | undefined,
		): boolean => {
			if (fromModule === undefined || symbol === undefined) return false;
			if (errored.has(fromModule + SEP + symbol)) return true;
			const target = scopes.resolutionTarget(fromModule, symbol);
			return target !== undefined && errored.has(target);
		};
		for (let i = diagnostics.length - 1; i >= 0; i--) {
			const diagnostic = diagnostics[i]!;
			if (
				diagnostic.code === Codes.UndefinedSymbol &&
				erroredFor(diagnostic.symbolFile ?? diagnostic.file, diagnostic.symbol)
			) {
				diagnostics.splice(i, 1);
			}
		}
	}

	// The discarded-label annotation runs after all symbol diagnostics exist
	// (the export walk above included - a bare export of a discarded label
	// deserves the same explanation).
	if (discardedLabels.size) {
		for (const diagnostic of diagnostics) {
			if (
				diagnostic.code !== Codes.UndefinedSymbol &&
				diagnostic.code !== Codes.ExportNeverDefined
			) {
				continue;
			}
			const hit = discardedLabelFor(
				diagnostic.symbolFile ?? diagnostic.file,
				diagnostic.symbol,
			);
			if (!hit) continue;
			(diagnostic.notes ??= []).push(
				hit.label,
				noteAt("Discarded here", hit.discard.span, hit.discard.moduleId),
			);
		}
	}

	// Render each diagnostic to a tsc-style `file:line:col - type: message`
	// block with a source excerpt, when its module is known; notes follow as
	// `note:` blocks in the same shape. Both a plain and an ANSI-colored form
	// are pre-rendered; consumers pick by whether they're writing to a tty.
	// Module *instances* (a mapped import) share their file's source: source
	// lookups key by instance id and by path both, and everything that
	// leaves this function names files by *path* (tooling shows files; the
	// instance id is internal bookkeeping).
	const sourceFiles = new Map<string, SourceFile>();
	const pathOf = new Map<string, string>();
	for (const m of loaded) {
		sourceFiles.set(m.id, m.sourceFile);
		sourceFiles.set(m.path, m.sourceFile);
		pathOf.set(m.id, m.path);
	}
	const toPath = (file: string | undefined): string | undefined =>
		file === undefined ? undefined : (pathOf.get(file) ?? file);
	const formatOne = (
		span: { start: number; end: number; file?: string },
		kind: string,
		code: string | undefined,
		text: string,
		color: boolean,
	): string => {
		const sourceFile =
			span.file === undefined ? undefined : sourceFiles.get(span.file);
		return sourceFile
			? sourceFile.formatMessage(span.start, span.end, kind, code, text, {
					showLine: true,
					color,
				})
			: `${kind}${code === undefined ? "" : " " + code}: ${text}`;
	};
	// Lints, on the converged pass: modules imported but not laid out, unused
	// symbols/macros/imports, and `.ignore`s that don't earn their keep. All
	// warnings.
	if (finalCollected) {
		lint(
			modules,
			scopes,
			macroNav,
			liveness,
			finalCollected,
			loaded,
			(code, message, span, file, notes) =>
				diagnostics.push({
					type: "warning",
					code,
					start: span[0],
					end: span[1],
					message,
					file,
					notes,
				}),
		);
	}

	const all = [...priorDiagnostics, ...diagnostics];
	// The default output's wrapper is no file: its diagnostics move to the
	// entry before rendering.
	if (options?.wrapper) reattributeWrapper(all, options.wrapper);
	for (const message of all) {
		message.file = toPath(message.file);
		for (const note of message.notes ?? []) note.file = toPath(note.file);
		const render = (color: boolean) =>
			[
				formatOne(message, message.type, message.code, message.message, color),
				...(message.notes ?? []).map((note) =>
					formatOne(note, "note", undefined, note.message, color),
				),
			].join("\n\n");
		message.formatted = render(false);
		message.formattedColor = render(true);
	}

	// Modules get synthetic definitions (file top), so `.import` specifiers
	// navigate like symbol references. Macro navigation (collected once, at
	// expansion) merges in under its own key namespace.
	const definitions = scopes.definitions();
	// Sentinels (an `.if` arm's placeholders for another arm's names) are
	// bookkeeping, not definitions anyone navigates to.
	for (const [key, definition] of definitions) {
		if (definition.kind === "sentinel") definitions.delete(key);
	}
	const references = new Map<string, Reference[]>();
	// References key by file path (an instance's references join its file's).
	for (const [file, list] of scopes.references()) {
		const path = toPath(file)!;
		const merged = references.get(path);
		if (merged) merged.push(...list);
		else references.set(path, [...list]);
	}
	for (const [key, definition] of macroNav.definitions) {
		definitions.set(key, definition);
	}
	for (const [file, list] of macroNav.references) {
		const path = toPath(file)!;
		const merged = references.get(path);
		if (merged) merged.push(...list);
		else references.set(path, [...list]);
	}
	// A definition's logical line ends at the first line break the parser
	// consumed at or after its name (continuation newlines are not breaks),
	// or at the end of the text.
	const lineBreaksOf = new Map(
		modules.map((m) => [
			m.id,
			{ breaks: m.lineBreaks, length: m.sourceFile.source.length },
		]),
	);
	// Docs and signatures: the extractor keys a module's documented names by
	// name-token start, which is a definition's `start`. It reads the loaded
	// (parsed) statements - expansion consumes macro definitions.
	const docsOf = new Map(
		loaded.map((m) => [m.id, { module: m, docs: extractDocs(m.statements) }]),
	);
	const docs = new Map<string, DocBlock>();
	const signatures = new Map<string, SignatureSpec>();
	for (const [key, definition] of definitions) {
		const lines = lineBreaksOf.get(definition.file);
		if (lines) {
			definition.statementEnd = lineEnd(
				lines.breaks,
				definition.end,
				lines.length,
			);
		}
		const extracted = docsOf.get(definition.file);
		const entry = extracted?.docs.get(definition.start);
		if (entry) {
			const source = extracted!.module.sourceFile.source;
			if (entry.block) docs.set(key, entry.block);
			if (entry.macro && definition.kind === "macro") {
				signatures.set(
					key,
					macroSignature(entry.macro, source, extracted!.docs),
				);
			}
			if (entry.func && definition.kind === "function") {
				signatures.set(
					key,
					functionSignature(entry.func, source, extracted!.docs),
				);
			}
		}
		definition.file = toPath(definition.file)!;
	}
	for (const module of loaded) {
		const block = moduleDoc(module.statements);
		if (block) docs.set(module.id, block);
	}
	for (const module of modules) {
		definitions.set(module.id, {
			file: module.path,
			start: 0,
			end: 0,
			statementEnd: 0,
			kind: "module",
			value: undefined,
		});
		if (!module.imports.length) continue;
		const list = references.get(module.path) ?? [];
		if (!references.has(module.path)) references.set(module.path, list);
		for (const record of module.imports) {
			list.push({
				start: record.span[0],
				end: record.span[1],
				symbol: record.id,
			});
		}
	}

	const segmentSummary = new Map<string, SegmentInfo>();
	for (const [name, segment] of finalSegments) {
		const discarded = finalDiscards.has(name);
		segmentSummary.set(name, {
			declared: previousSegments.declared.has(name),
			attributes: segment.attributes,
			base: discarded ? null : bases.get(name),
			size: discarded ? null : sizes.get(name),
			loadBase: discarded ? null : loadBases.get(name),
			bytes: discarded ? null : previousSegments.bytes.get(name),
		});
	}

	// Debug records split by the root their segment rendered under.
	const debugInfos = new Map<string, DebugInfo>();
	for (const name of outputs.keys()) {
		debugInfos.set(
			name,
			finalizeDebugInfo(
				debugRecords.filter(
					(record) => (rootOf.get(record.segment) ?? "OUTPUT") === name,
				),
				sourceFiles,
			),
		);
	}
	return {
		output: new Uint8Array(output),
		outputs: new Map(
			[...outputs].map(([name, bytes]) => [name, new Uint8Array(bytes)]),
		),
		debugInfos,
		expectations,
		symbols: scopes.resolvedFor(entryId),
		definitions,
		docs,
		signatures,
		references,
		// Per-path visibility (a mapped instance's equals its file's; import
		// ids inside become paths too).
		moduleScopes: new Map(
			[...scopes.moduleScopes(macroNav.exports)].map(([id, scope]) => [
				toPath(id)!,
				{
					...scope,
					splats: scope.splats.map((s) => ({ ...s, id: toPath(s.id)! })),
					bindings: new Map(
						[...scope.bindings].map(([name, bound]) => [name, toPath(bound)!]),
					),
				},
			]),
		),
		diagnostics: all,
		debugInfo: debugInfos.get("OUTPUT") ?? finalizeDebugInfo([], sourceFiles),
		segments: segmentSummary,
		// (Synthetic modules - the default output's wrapper - are no files.)
		sources: [
			...new Set(loaded.map((m) => m.path).filter((p) => !p.includes("\0"))),
		],
	};
}

/** `OUTPUT`, or `OUTPUT<n>` for n >= 2: a root segment (an output file). */
export function isOutputRoot(name: string): boolean {
	if (name === "OUTPUT") return true;
	const m = /^OUTPUT(\d+)$/.exec(name);
	return m !== null && Number(m[1]) >= 2 && !m[1]!.startsWith("0");
}

function outputsEqual(
	a: ReadonlyMap<string, number[]>,
	b: ReadonlyMap<string, number[]>,
): boolean {
	if (a.size !== b.size) return false;
	for (const [name, bytes] of a) {
		const other = b.get(name);
		if (!other || !bytesEqual(bytes, other)) return false;
	}
	return true;
}

/**
 * Walk the statements, routing content into the current segment (OUTPUT by
 * default, switched by `.segment`) and defining constants. Returns the segment
 * map for rendering. Each segment tracks a running location counter - starting
 * at its base from the previous render - so instructions get a pc for branch
 * offsets (same-segment branches are base-invariant, so this converges).
 */
/** A source location a segment-level diagnostic can point at. */
interface SegmentSite {
	span: readonly [number, number];
	moduleId: string;
	/** The expansion trail of the statement that introduced the name, so
	 * segment lints raised later in the pass (never placed, say) are
	 * suppressed with the rest of a contract-poisoned expansion. */
	trail?: readonly ExpansionSite[];
}

/**
 * Reference-driven layout: a `.group`'s content is laid out only if the
 * group is *live* - reached from live content through references (every
 * module's root is live: importing a module is the ask for its root
 * content). A live group's ancestors are live. Liveness is sticky within a
 * build (monotone, like shrink-only sizing), so it converges. "Referenced"
 * means layout dependency: a reference to a symbol pulls the groups of
 * every positional label reachable through the symbols' definition
 * dependencies (`sym = label + 1` pulls `label`'s group when `sym` is used;
 * a plain constant pulls nothing).
 */
class Liveness {
	/** Live units (module ids and group ids), sticky across passes. */
	readonly live: Set<string>;
	/** Positional label key -> the unit (module or group) whose content it
	 * labels. */
	readonly labelUnits = new Map<string, string>();
	/** Group id -> its parent unit (an enclosing group, or the module). */
	readonly parents = new Map<string, string>();
	/** Stable ids for `.group` statements across passes (per-expansion
	 * copies of a macro-body group are distinct statements, hence distinct
	 * groups). */
	readonly groupIds = new WeakMap<object, string>();
	#nextGroup = 0;

	groupId(marker: object, moduleId: string, parent: string): string {
		let id = this.groupIds.get(marker);
		if (id === undefined) {
			id = `${moduleId}#${this.#nextGroup++}`;
			this.groupIds.set(marker, id);
			this.parents.set(id, parent);
		}
		return id;
	}
	/** Symbol key -> keys its definition touched (accumulated). */
	readonly dependencies = new Map<string, Set<string>>();
	/** Keys referenced from live content this pass. */
	touched = new Set<string>();

	constructor(roots: readonly string[]) {
		this.live = new Set(roots);
	}

	addDependency(from: string, to: string): void {
		let set = this.dependencies.get(from);
		if (!set) {
			set = new Set();
			this.dependencies.set(from, set);
		}
		set.add(to);
	}

	/** Whether everything `key` depends on for its layout is live: every
	 * positional label reachable through the dependency edges sits in a live
	 * unit. A key that reaches no label is static, hence "live". */
	isLive(key: string): boolean {
		const seen = new Set<string>();
		const queue = [key];
		while (queue.length) {
			const current = queue.pop()!;
			if (seen.has(current)) continue;
			seen.add(current);
			const unit = this.labelUnits.get(current);
			if (unit !== undefined && !this.live.has(unit)) return false;
			for (const dependency of this.dependencies.get(current) ?? []) {
				queue.push(dependency);
			}
		}
		return true;
	}

	/** Close over this pass's touched keys; returns whether new modules came
	 * alive (another pass is then needed). */
	propagate(): boolean {
		let changed = false;
		const seen = new Set<string>();
		const queue = [...this.touched];
		while (queue.length) {
			const key = queue.pop()!;
			if (seen.has(key)) continue;
			seen.add(key);
			// The label's unit comes alive, and its ancestors with it.
			let unit = this.labelUnits.get(key);
			while (unit !== undefined && !this.live.has(unit)) {
				this.live.add(unit);
				changed = true;
				unit = this.parents.get(unit);
			}
			for (const dependency of this.dependencies.get(key) ?? []) {
				queue.push(dependency);
			}
		}
		this.touched = new Set();
		return changed;
	}
}

interface CollectResult {
	segments: Map<string, Segment>;
	/** Modules whose root has content (bytes, labels, placements). */
	rootsWithContent: Set<string>;
	/** Modules declared `.library`. */
	libraries: Set<string>;
	/** `.ignore`d names per module, with the ignore's site. */
	ignored: Map<string, Map<string, SegmentSite>>;
	/** The settable symbols' end-of-pass values (`.final` reads them next pass). */
	variables: ReadonlyMap<string, Value | undefined>;
	/** Each segment's first `.define_segment`/`.segment` site, for diagnostics. */
	firstSeen: Map<string, SegmentSite>;
	/** Each `.discard`ed segment's (first) discard site. */
	discards: Map<string, SegmentSite>;
	/** Names declared with a live `.define_segment` this pass. */
	declaredSegments: Set<string>;
	/**
	 * Each segment's declared inheritable attributes (`.define_segment ...,
	 * addrspace:/readable:/writable:`), for the ones that declared any. Fed
	 * back into the next pass's collect so `*` in text that precedes the
	 * declaration still carries the right values (one pass of lag, absorbed
	 * by the fixpoint, like `resSizes`).
	 */
	segmentAttributes: Map<string, SegmentAttributes>;
	/** The `.segment(name)` reader over this pass's segments (complete once
	 * collect returns; render reuses it for `.res` counts). */
	segmentInfo: (name: string) => SegmentInfo | undefined;
	/** Where each segment attribute was (first) declared: segment NUL key. */
	attributeSites: Map<string, SegmentSite>;
}

/** What the previous pass knew about segments, for the one-pass-lag reads
 * (`.segment(name)` before the text that defines/discards it). */
interface PreviousSegments {
	names: ReadonlySet<string>;
	/** Names declared with `.define_segment` (live content) last pass. */
	declared: ReadonlySet<string>;
	discards: ReadonlySet<string>;
	attributes: ReadonlyMap<string, SegmentAttributes>;
	/** Last render's bytes per segment. */
	bytes: ReadonlyMap<string, readonly number[]>;
}

function collect(
	modules: readonly LoadedModule[],
	scopes: Scopes,
	report: Reporter,
	bases: Map<string, bigint>,
	loadBases: Map<string, bigint | null>,
	resSizes: Map<string, bigint>,
	sizes: Map<string, bigint>,
	previous: PreviousSegments,
	debugRecords: PendingDebugRecord[],
	target: ResolvedTarget,
	liveness: Liveness,
	previousVariables: ReadonlyMap<string, Value | undefined>,
	poison: (site: ExpansionSite) => void = () => {},
): CollectResult {
	const segments = new Map<string, Segment>();
	const firstSeen = new Map<string, SegmentSite>();
	const discards = new Map<string, SegmentSite>();
	const getSegment = (name: string): Segment => {
		let segment = segments.get(name);
		if (!segment) {
			segment = new Segment(name);
			segments.set(name, segment);
		}
		return segment;
	};
	// A dead module (see `Liveness`) collects into scratch segments that are
	// never rendered: its definitions, macros, and variables happen (they're
	// the static universe), its bytes, labels, and placements don't reach
	// layout. Its labels are defined *unresolved* so references to them
	// still resolve to a symbol - which is what lets a live reference pull
	// the module in on the next pass.
	// Modules whose root has content - importing one is using it (the
	// unused-import lint skips them).
	const rootsWithContent = new Set<string>();
	const libraries = new Set<string>();
	// Segments discarded by an unconditional top-level `.discard` anywhere:
	// content collected into them is dead from the first pass (a
	// conditional discard is known one pass late, like segment feedback).
	const staticDiscards = new Set<string>();
	for (const module of modules) {
		for (const statement of module.statements) {
			if (
				statement.content?.type === "discard" &&
				statement.content.name.type === "string"
			) {
				staticDiscards.add(
					decodeStringLiteral(statement.content.name.text, () => {}),
				);
			}
		}
	}
	// `.ignore` names per module (name -> the ignore's site).
	const ignored = new Map<string, Map<string, SegmentSite>>();

	getSegment("OUTPUT");
	// Running location per segment (shared across modules) - the pc source for
	// branch offsets; starts at the segment's base from the previous render.
	const locations = new Map<string, bigint>();
	// A dead module's content isn't laid out, so it mustn't advance the real
	// segments' running locations either: it gets its own counters (its `*`
	// still moves within its own text, for what that's worth).
	const deadLocations = new Map<string, bigint>();
	let locationsOf = (): Map<string, bigint> => locations;
	const locationOf = (name: string) =>
		locationsOf().get(name) ?? bases.get(name) ?? 0n;
	// Per expansion id, the location counter at its first statement (see
	// `ExpansionSite.anchor`).
	const anchors = new Map<number, bigint>();
	// This pass's macro-argument memo (see `ArgumentExpression`).
	const argumentCells = new Map<string, Value>();
	// Source texts by module, for diagnostics quoting an expression as written.
	const sourceTexts = new Map(modules.map((m) => [m.id, m.sourceFile.source]));
	// The attributes `*` carries in a segment: this pass's declarations once
	// reached, else the previous pass's, else the defaults (applied by `*`).
	// By name, creating nothing: a read (`*`'s attributes) must not conjure
	// a segment the pass never switched to while live - a dead group's
	// `.code` leaves `currentName` behind it, and a segment that exists only
	// by that name would be "never placed".
	const attributesNamed = (name: string): SegmentAttributes => ({
		...previous.attributes.get(name),
		...segments.get(name)?.attributes,
	});
	// `.segment(name)`: declared attributes (this pass so far, else last
	// pass's), and placement from the previous render - or `null` placement
	// for a discarded segment. A name neither pass has seen is unknown.
	const segmentInfo = (name: string): SegmentInfo | undefined => {
		const segment = segments.get(name);
		if (!segment && !previous.names.has(name)) return undefined;
		const discarded = discards.has(name) || previous.discards.has(name);
		return {
			declared: declaredSegments.has(name) || previous.declared.has(name),
			attributes: {
				...previous.attributes.get(name),
				...segment?.attributes,
			},
			base: discarded ? null : bases.get(name),
			size: discarded ? null : sizes.get(name),
			loadBase: discarded ? null : loadBases.get(name),
			bytes: discarded ? null : previous.bytes.get(name),
		};
	};
	// The declaration sites (segment + key), for the conflict note.
	const attributeDeclaredAt = new Map<string, SegmentSite>();
	// Names declared with a live `.define_segment` this pass (previous
	// pass's arrive via `previous.declared`) - `.has_segment(n, declared: 1)`.
	const declaredSegments = new Set<string>();
	// The settable symbols (`.var`/`.set`), by qualified name, as of the
	// current point of the walk - reset per pass with everything else in
	// collect. Shared across modules: a library macro's `.set` targets its
	// writing module's variable, wherever it expands.
	const variables = new Map<string, Value | undefined>();

	for (const module of modules) {
		const moduleId = module.id;
		// The unit stack: the module (root), then open `.group`s innermost
		// last. Content belongs to the innermost unit; it is laid out iff that
		// unit is live (a live group's ancestors are live by construction).
		const units: string[] = [moduleId];
		const openers: { span: readonly [number, number]; file: string }[] = [];
		const unit = (): string => units[units.length - 1]!;
		const live = (): boolean => liveness.live.has(unit());
		const scratch = new Map<string, Segment>();
		const scratchSegment = (name: string): Segment => {
			let segment = scratch.get(name);
			if (!segment) {
				segment = new Segment(name);
				scratch.set(name, segment);
			}
			return segment;
		};
		const segmentFor = (name: string): Segment =>
			live() ? getSegment(name) : scratchSegment(name);
		locationsOf = () => (live() ? locations : deadLocations);
		let currentName = "OUTPUT"; // reset per module (the mapped, real name)
		let logicalName = "OUTPUT"; // as written - what `.segment()` answers
		// Where content goes *right now*: the real segment if the unit is
		// live, scratch otherwise.
		const current = (): Segment => segmentFor(currentName);
		// The lexical segment map (`.segment_map {...}`): while one is in
		// force, every segment name written in this module's text (the
		// shorthands included) is looked up in it - and must be in it. The
		// root, OUTPUT, is exempt. `.segment_map .null` clears.
		let segmentMap:
			| { entries: ReadonlyMap<string, string>; site: SegmentSite }
			| undefined;
		// A segment-naming statement's name: any string-valued expression,
		// resolved when the statement is reached (like `.segment expr` - bytes
		// have to go somewhere, so it can't defer). Undefined = reported.
		const evaluateSegmentName = (
			expr: Expression,
			scope: ForScope | undefined,
			trail?: readonly ExpansionSite[],
		):
			| { name: string; span: readonly [number, number]; file: string }
			| undefined => {
			const span = getExpressionLocation(expr);
			const file = getExpressionOrigin(expr) ?? moduleId;
			const env = scopedEnv(
				moduleEnv(
					moduleId,
					scopes,
					locationOf(currentName),
					report,
					target,
					hooks,
				),
				scope,
			);
			const value = evaluate(expr, env);
			if (typeof value !== "string") {
				report(
					Codes.SegmentNameType,
					value === undefined
						? "Segment name did not resolve - it must be a string, known when the statement is reached"
						: "Segment name must be a string",
					span,
					file,
					// A poisoned expansion's segment errors are echoes of the
					// contract failure.
					{ trail },
				);
				return undefined;
			}
			return { name: value, span, file };
		};
		// The instance's map (`.import "x", segment_map: {...}`) applies after
		// the lexical one; both are complete - a name either lacks is an
		// error at the use, and the instance's missing names are summarized
		// at the import once collect is done.
		const instanceMap = module.segmentMap;
		const missingInInstance = new Set<string>();
		const mapSegment = (
			name: string,
			span: readonly [number, number],
			file: string,
		): string => {
			if (isOutputRoot(name)) return name;
			let mapped = name;
			if (segmentMap) {
				const lexical = segmentMap.entries.get(name);
				if (lexical === undefined) {
					report(
						Codes.SegmentNotInMap,
						`Segment "${name}" is not in the segment map in force here - a segment map is complete: name every segment this text uses`,
						span,
						file,
						{
							notes: [
								noteAt(
									"Segment map set here",
									segmentMap.site.span,
									segmentMap.site.moduleId,
								),
							],
						},
					);
				} else {
					mapped = lexical;
				}
			}
			if (instanceMap) {
				const instance = instanceMap.get(mapped);
				if (instance === undefined) {
					missingInInstance.add(mapped);
					report(
						Codes.SegmentNotInMap,
						`Segment "${mapped}" is not in this module instance's segment map`,
						span,
						file,
					);
				} else {
					mapped = instance;
				}
			}
			return mapped;
		};
		// The same translation for names in expressions (`.segment("X")`,
		// `.has_segment("X")`) - silent: a name the maps don't know passes
		// through (`.has_segment` then answers for the plain name, which a
		// mapped instance normally doesn't have).
		const mapSegmentName = (name: string): string => {
			if (isOutputRoot(name)) return name;
			const lexical = segmentMap?.entries.get(name) ?? name;
			return instanceMap?.get(lexical) ?? lexical;
		};
		// Whether the module's root has content (bytes, labels, placements):
		// importing such a module *is* using it, for the unused-import lint.
		let rootContent = false;
		// `.library`: the module promises an empty root - root content is an
		// error, reported where it stands.
		const libraryToken = module.statements
			.map((statement) => statement.content)
			.find((content) => content?.type === "library");
		let blockDepth = 0; // inside an `.if` arm / `.for` / `.scope` body
		const rootContentAt = (
			span: readonly [number, number],
			file: string,
		): void => {
			if (units.length !== 1) return;
			rootContent = true;
			if (libraryToken?.type === "library") {
				const token = libraryToken.libraryToken;
				report(
					Codes.LibraryRootContent,
					"A `.library` module lays out nothing at its root - wrap this in a `.group`",
					span,
					file,
					{
						notes: [
							noteAt(
								"Declared a library here",
								[token.start, token.end],
								moduleId,
							),
						],
					},
				);
			}
		};
		// A `.group` opened inside an `.if` arm / `.for` / `.repeat` / `.scope`
		// body must close inside it: collect the body, then unwind (and
		// report) any group it left open.
		const collectBody = (
			statements: readonly Statement[],
			scope: ForScope | undefined,
			what: string,
			/** The body is a sizing unit (a `.scope`, a loop iteration) - an
			 * `.if` arm is not. */
			sizingUnit = true,
		): void => {
			const depth = units.length;
			blockDepth++;
			const unitDepth = sizingUnits.length;
			if (sizingUnit) openSizingUnit("block");
			for (const statement of statements) collectStatement(statement, scope);
			closeSizingUnitsTo(unitDepth);
			blockDepth--;
			while (units.length > depth) {
				const opener = openers.pop()!;
				units.pop();
				report(
					Codes.GroupCrossesBlock,
					`\`.group\` opened inside ${what} must \`.endgroup\` inside it`,
					opener.span,
					opener.file,
				);
			}
		};
		// Reference bookkeeping for liveness: a symbol touched while defining
		// another becomes that symbol's dependency; one touched by live
		// content is a live reference. (Definitions record edges only - a
		// constant that merely mentions a label pulls nothing until used.)
		const defining: { key: string | undefined } = { key: undefined };
		// Content in a discarded segment is dead too - its references pull
		// nothing (`.reference` is the honest force-include).
		const collectingLive = (): boolean =>
			live() &&
			!staticDiscards.has(currentName) &&
			!discards.has(currentName) &&
			!previous.discards.has(currentName);
		scopes.referenceSink = (targetKey) => {
			if (defining.key !== undefined)
				liveness.addDependency(defining.key, targetKey);
			else if (collectingLive()) liveness.touched.add(targetKey);
		};

		// The module's `.push`/`.pop` value stack. Collect runs every pass, so
		// the stack resets and replays per pass; entries keep their push sites
		// for the end-of-module balance check.
		const valueStack: {
			value: Value | undefined;
			span: readonly [number, number];
			file: string;
		}[] = [];
		// The ambient debug channel - per module, lexical, reset per pass;
		// "" is the unnamed channel. Set by `.rtchannel`, read by the debug
		// directives and the `.rtchannel()` expression.
		let debugChannel = "";
		const hooks: StackHooks = {
			currentSegment: () => logicalName,
			currentAttributes: () => attributesNamed(currentName),
			// `.segment("X")` names a segment as written here: through the
			// maps (lexical, then the instance's).
			segmentInfo: (name) => segmentInfo(mapSegmentName(name)),
			variables,
			defineVariable: (key, value) => variables.set(key, value),
			defining,
			get strict() {
				return live();
			},
			isLiveKey: (key) => liveness.isLive(key),
			finalVariables: previousVariables,
			anchorLocation: (anchor) => anchors.get(anchor),
			argumentCells,
			sourceOf: (id) => sourceTexts.get(id),
			currentDebugChannel: () => debugChannel,
			popValue: () => {
				const entry = valueStack.pop();
				return entry && { value: entry.value };
			},
		};

		// Sizing units, for automatic label sizes (see layout.ts): a stack of
		// the open ones - `.scope` / loop-iteration bodies ("block") and macro
		// expansions (keyed by the trail site, so the flat expanded stream
		// is re-nested from each statement's `expansionTrail`). Markers go to
		// whatever segment is current; the layout reads them per segment.
		const sizingUnits: { kind: "block" | "expansion"; site?: ExpansionSite }[] =
			[];
		// A marker conjures no segment: one that doesn't exist yet has no
		// label runs to cut, and the layout's depth is relative anyway.
		const pushMarker = (item: Item): void => {
			const segment = live() ? segments.get(currentName) : current();
			segment?.items.push(item);
		};
		const openSizingUnit = (
			kind: "block" | "expansion",
			site?: ExpansionSite,
		): void => {
			sizingUnits.push({ kind, site });
			pushMarker({ kind: "unit", open: true });
		};
		const closeSizingUnitsTo = (depth: number): void => {
			while (sizingUnits.length > depth) {
				sizingUnits.pop();
				pushMarker({ kind: "unit", open: false });
			}
		};
		// Make the open expansion units match a statement's chain of call
		// sites (outermost first): close what the chain left, open what it
		// entered. Expansions nest inside the block units they were called
		// from, so the ones to close are always on top.
		const syncExpansions = (chain: readonly ExpansionSite[]): void => {
			const open = sizingUnits.filter((u) => u.kind === "expansion");
			let common = 0;
			while (
				common < open.length &&
				common < chain.length &&
				open[common]!.site === chain[common]
			) {
				common++;
			}
			const keep = sizingUnits.length - (open.length - common);
			closeSizingUnitsTo(keep);
			for (const site of chain.slice(common)) openSizingUnit("expansion", site);
		};
		const chainOf = (
			trail: readonly ExpansionSite[] | undefined,
			hops: number,
		): ExpansionSite[] => (trail ? [...trail.slice(hops)].reverse() : []);

		// A positional label item. Its *content* is this module's, whichever
		// module the name binds to, so referencing it pulls this module. In a
		// dead module the label is defined unresolved: reachable by name,
		// valueless until the module is laid out.
		const pushLabel = (
			labelModule: string,
			name: string,
			span: readonly [number, number],
			aliasGroup?: number,
			local?: true,
		): void => {
			if (!live()) {
				// Define-once holds for dead content too: two dead groups (or
				// a dead group and the root) naming one symbol is the same
				// clash as two live ones. The duplicate is reported and is
				// otherwise nothing - registering it would let a pull by name
				// light up the wrong group.
				const prior = scopes.defineLocal(
					labelModule,
					name,
					undefined,
					"label",
					span,
				);
				if (prior) {
					report(
						Codes.AlreadyDefined,
						`Symbol "${name}" is already defined`,
						span,
						labelModule,
						{ notes: [noteAt("First defined here", prior, labelModule)] },
					);
					return;
				}
			}
			liveness.labelUnits.set(labelModule + SEP + name, unit());
			rootContentAt(span, labelModule);
			current().items.push({
				kind: "label",
				moduleId: labelModule,
				name,
				symbolKind: "label",
				span,
				aliasGroup,
				...(local && { local }),
			});
		};

		const collectStatement = (statement: Statement, scope?: ForScope): void => {
			// A call's labels carried onto its expansion's first statement sit
			// outside the expansion: place each at its own level (outermost
			// first), then enter the statement's full chain for the rest.
			const hopsList = [
				...new Set(statement.labels.map((l) => l.depthHops ?? 0)),
			].sort((a, b) => b - a);
			for (const hops of hopsList) {
				syncExpansions(chainOf(statement.expansionTrail, hops));
				for (const label of statement.labels) {
					if ((label.depthHops ?? 0) !== hops) continue;
					pushLabel(
						// A macro-stamped label (a param-named definition threaded
						// through an outer expansion) belongs to the module it binds to.
						label.identifier.origin ?? moduleId,
						// Inside a `.for` iteration, body-local labels take their
						// iteration-hygiene rename.
						scope?.renames.get(label.identifier.text) ?? label.identifier.text,
						[label.identifier.start, label.identifier.end],
						statement.labels[0]!.identifier.start,
						label.identifier.local ||
							label.identifier.text.startsWith(ANONYMOUS_LABEL)
							? true
							: undefined,
					);
				}
			}
			syncExpansions(chainOf(statement.expansionTrail, 0));
			// The expansion's first statement stands where the call was: that
			// is what a `*` in the call's arguments means.
			for (const site of statement.expansionTrail ?? []) {
				if (site.anchor !== undefined && !anchors.has(site.anchor)) {
					anchors.set(site.anchor, locationOf(currentName));
				}
			}

			const content = statement.content;
			if (!content) return;

			switch (content.type) {
				case "import":
					// Resolved by the loader; a namespace binding also claims its
					// name in this module's scope (define-once, like a dict root).
					if (content.binding) {
						const { text, start, end } = content.binding;
						const prior = scopes.defineLocal(
							moduleId,
							text,
							undefined,
							"namespace",
							[start, end],
						);
						if (prior) {
							report(
								Codes.AlreadyDefined,
								`Symbol "${text}" is already defined`,
								[start, end],
								moduleId,
								{ notes: [noteAt("First defined here", prior, moduleId)] },
							);
						}
					}
					break;
				case "define-segment": {
					const named = evaluateSegmentName(content.name, scope);
					if (!named) break;
					const file = named.file;
					const name = mapSegment(named.name, named.span, file);
					const segment = segmentFor(name);
					if (live()) {
						declaredSegments.add(name);
						if (!firstSeen.has(name)) {
							firstSeen.set(name, {
								span: named.span,
								moduleId: file,
								trail: statement.expansionTrail,
							});
						}
					}
					// The attribute tail: the inheritable attributes only (a
					// segment is a place-maker, not a place - size/addrsize are
					// per label). Each key is evaluated on its own so one
					// unresolved key doesn't hold the others back.
					checkAttributeKeys(
						content.attributes,
						SEGMENT_ATTRIBUTES,
						report,
						file,
					);
					if (content.attributes.length === 0) break;
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					for (const attribute of content.attributes) {
						const key = attribute.key?.text;
						if (key === undefined || !isSegmentAttributeKey(key)) continue;
						const evaluated = evaluateAddressAttributes(
							new Map([[key, attribute.value]]),
							env,
							getExpressionOrigin(attribute.value) ?? file,
						);
						// Unresolved (settles later) or wrong-typed (reported): the
						// segment keeps its previous-pass/default value this pass.
						const value = evaluated?.[key];
						if (value === undefined) continue;
						const site: SegmentSite = {
							span: getExpressionLocation(attribute.value),
							moduleId: getExpressionOrigin(attribute.value) ?? file,
						};
						// A segment's addrsize is a placement constraint: zero page
						// (1) or anywhere (2). Far and unmarked don't apply.
						if (key === "addrsize" && value !== 1 && value !== 2) {
							report(
								Codes.AddressCtorType,
								"A segment's `addrsize:` is 1 (must render in zero page) or 2 (anywhere)",
								site.span,
								site.moduleId,
							);
							continue;
						}
						const declaredKey = name + "\0" + key;
						const first = attributeDeclaredAt.get(declaredKey);
						const current_ = segment.attributes[key];
						if (first && current_ !== undefined && current_ !== value) {
							report(
								Codes.SegmentAttributeConflict,
								`Segment "${name}" already has \`${key}: ${current_}\` - a segment declares each attribute once`,
								site.span,
								site.moduleId,
								{
									notes: [
										noteAt("First declared here", first.span, first.moduleId),
									],
								},
							);
							continue;
						}
						if (!first) attributeDeclaredAt.set(declaredKey, site);
						// The record is typed per key; assign through a widened view.
						(segment.attributes as Record<string, unknown>)[key] = value;
					}
					break;
				}
				case "segment": {
					// The name is any string-valued expression, and unlike operands
					// it has no pessimistic fallback - bytes have to go somewhere -
					// so it must resolve when evaluated. The motivating forms
					// (literals, `.pop`, `.segment()`) always do.
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					const value = evaluate(content.expression, env);
					const span = getExpressionLocation(content.expression);
					const file = getExpressionOrigin(content.expression) ?? moduleId;
					if (typeof value !== "string") {
						report(
							Codes.SegmentNameType,
							value === undefined
								? "Segment name did not resolve - it must be a string, known when the statement is reached"
								: "Segment name must be a string",
							span,
							file,
							{ trail: statement.expansionTrail },
						);
						break;
					}
					// A textual segment switch ends any label's auto-size run in
					// the segment being left, even if that segment continues later.
					const mappedName = mapSegment(value, span, file);
					if (mappedName !== currentName) {
						current().items.push({ kind: "boundary" });
					}
					logicalName = value;
					currentName = mappedName;
					if (live() && !firstSeen.has(mappedName)) {
						firstSeen.set(mappedName, {
							span,
							moduleId: file,
							trail: statement.expansionTrail,
						});
					}
					break;
				}

				case "push": {
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					valueStack.push({
						value: evaluate(content.expression, env),
						span: [
							content.pushToken.start,
							getExpressionLocation(content.expression)[1],
						],
						file: content.pushToken.origin ?? moduleId,
					});
					break;
				}
				case "segment-shorthand": {
					// `.code` -> "CODE", `.rodata` -> "RODATA", etc. (through the
					// segment map, if one is in force).
					const logical = content.keyword.text.slice(1).toUpperCase();
					const name = mapSegment(
						logical,
						[content.keyword.start, content.keyword.end],
						content.keyword.origin ?? moduleId,
					);
					logicalName = logical;
					currentName = name;
					if (live() && !firstSeen.has(name)) {
						firstSeen.set(name, {
							span: [content.keyword.start, content.keyword.end],
							moduleId,
							trail: statement.expansionTrail,
						});
					}
					break;
				}
				case "discard": {
					const named = evaluateSegmentName(content.name, scope);
					if (!named) break;
					const file = named.file;
					const name = mapSegment(named.name, named.span, file);
					if (!live()) break; // dead content decides nothing about layout
					const span = named.span;
					const prior = discards.get(name);
					if (prior) {
						report(
							Codes.AlreadyDiscarded,
							`Segment "${name}" is already discarded`,
							span,
							file,
							{
								notes: [
									noteAt("First discarded here", prior.span, prior.moduleId),
								],
							},
						);
					} else {
						discards.set(name, { span, moduleId: file });
					}
					break;
				}
				case "emit":
				case "emplace": {
					const named = evaluateSegmentName(content.name, scope);
					if (!named) break;
					const file = named.file;
					const placed = mapSegment(named.name, named.span, file);
					current().items.push({
						kind: content.type,
						segment: placed,
						// A macro-stamped name attributes render-time segment
						// diagnostics to the macro's file - span and file must
						// come from the same tokens.
						moduleId: file,
						span: named.span,
						trail: statement.expansionTrail,
						...(content.type === "emit" &&
							content.loadOnly && { loadOnly: true as const }),
						...(content.type === "emplace" &&
							content.runOnly && { runOnly: true as const }),
					});
					rootContentAt(named.span, file);
					// Advance the running location by the placed segment's
					// previous-pass size, so `*` after a placement (an `.if`
					// bounds check, say) is meaningful - one pass of lag the
					// fixpoint absorbs, like `resSizes`.
					locationsOf().set(
						currentName,
						locationOf(currentName) + (sizes.get(placed) ?? 0n),
					);
					break;
				}
				case "export":
					if (content.nameToken) {
						// `.export name:` defines the label here; bare `.export name`
						// only affects the export set (validated after convergence) -
						// but it *references* the symbol, so record it: rename and
						// find-references must cover the export statement too.
						if (content.definesLabel) {
							pushLabel(
								content.nameToken.origin ?? moduleId,
								content.nameToken.text,
								[content.nameToken.start, content.nameToken.end],
							);
						} else {
							scopes.recordReference(
								content.nameToken.origin ?? moduleId,
								content.nameToken.text,
								[content.nameToken.start, content.nameToken.end],
							);
						}
					} else if (content.content?.type === "assignment") {
						defineAssignment(
							content.content,
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
							undefined,
							statement.expansionTrail,
						);
					} else if (content.content?.type === "scope-block") {
						// `.export .scope name` - the scope collects as usual and
						// its name joins the export set (see `exportedNames`).
						if (!content.content.nameToken) {
							report(
								Codes.ScopeNeedsName,
								"`.export .scope` requires a scope name",
								[
									content.content.scopeToken.start,
									content.content.scopeToken.end,
								],
								moduleId,
							);
						}
						collectScopeBlock(content.content, scope);
					} else if (content.content?.type === "import") {
						// A barrel re-export - the loader and expansion did the
						// work; nothing collects.
					} else {
						report(
							Codes.OnlyDefinitionExportable,
							"Only a definition can be exported",
							[content.exportToken.start, content.exportToken.end],
							moduleId,
						);
					}
					break;
				case "assignment":
					defineAssignment(
						content,
						moduleId,
						scopes,
						locationOf(currentName),
						report,
						target,
						hooks,
						scope,
						statement.expansionTrail,
					);
					// A `.rtmark` is a record too: zero bytes at this address,
					// capturing its expression when execution passes.
					if (content.markToken) {
						const keyword = content.markToken;
						rootContentAt(
							[keyword.start, keyword.end],
							keyword.origin ?? moduleId,
						);
						if (live()) {
							const env = scopedEnv(
								moduleEnv(
									moduleId,
									scopes,
									locationOf(currentName),
									report,
									target,
									hooks,
								),
								scope,
							);
							const name =
								scope?.renames.get(content.identifier.text) ??
								content.identifier.text;
							const newline = statement.newline;
							const end = newline
								? (newline.before?.[0]?.start ?? newline.start)
								: keyword.end;
							debugRecords.push({
								address: locationOf(currentName),
								segment: currentName,
								kind: "mark",
								expr: foldDebugExpr(content.expression, env),
								id: (content.identifier.origin ?? moduleId) + SEP + name,
								items: [],
								file: keyword.origin ?? moduleId,
								channel: debugChannel,
								start: keyword.start,
								end: Math.max(end, keyword.end),
							});
						}
					}
					break;
				case "destructure": {
					// `{ a, b: c } = X` binds each name to `X::name` (a
					// dictionary's entry, a scope's member, a namespace
					// binding's export) or, for a list, positionally. The macro
					// side of a static path is aliased during expansion; this
					// is the value side.
					const env = narratedEnv(
						scopedEnv(
							moduleEnv(
								moduleId,
								scopes,
								locationOf(currentName),
								report,
								target,
								hooks,
							),
							scope,
						),
						statement.expansionTrail,
						moduleId,
					);
					// A bare namespace binding is not a value: reach its
					// exports the way `lib::name` does, per name.
					const root = content.expression;
					const viaBinding =
						root.type === "identifier" &&
						root.origin === undefined &&
						scopes.hasBinding(moduleId, root.text);
					const source = viaBinding ? undefined : evaluate(root, env);
					const entries =
						source !== undefined && typeof source === "object"
							? source.type === "dict"
								? source.entries
								: undefined
							: undefined;
					const elements =
						source !== undefined ? listEntriesOf(source) : undefined;
					if (
						!viaBinding &&
						source !== undefined &&
						entries === undefined &&
						elements === undefined
					) {
						report(
							Codes.DestructureType,
							"Destructuring takes a dictionary, a scope, a list, or a namespace import",
							getExpressionLocation(root),
							getExpressionOrigin(root) ?? moduleId,
						);
						break;
					}
					for (const [index, entry] of content.names.entries()) {
						const local = entry.localToken ?? entry.nameToken;
						const span: readonly [number, number] = [local.start, local.end];
						const definitionModule = local.origin ?? moduleId;
						const name = scope?.renames.get(local.text) ?? local.text;
						let value: Value | undefined;
						let missing = false;
						if (viaBinding) {
							// `lib::name`, evaluated as written.
							value = evaluate(
								{
									type: "member-expression",
									object: root,
									colonColonToken: {
										...(root as Token),
										type: "::",
										text: "::",
									},
									member: entry.nameToken,
								} as Expression,
								env,
							);
						} else if (elements !== undefined) {
							if (entry.localToken) {
								report(
									Codes.DestructureType,
									"A list destructures positionally - it has no names to rename",
									[entry.nameToken.start, entry.localToken.end],
									entry.nameToken.origin ?? moduleId,
								);
							}
							missing = index >= elements.length;
							value = missing ? undefined : elements[index];
						} else if (entries !== undefined) {
							missing = !entries.has(entry.nameToken.text);
							value = missing ? undefined : entries.get(entry.nameToken.text);
						}
						if (missing) {
							if (entry.defaultExpression) {
								value = evaluate(entry.defaultExpression, env);
							} else if (entry.macroBound) {
								// The name bound a macro during expansion; a
								// macro is not a value, so there is nothing to
								// define here.
								continue;
							} else {
								report(
									Codes.DestructureMissing,
									elements !== undefined
										? `The list has no element ${index}`
										: `"${entry.nameToken.text}" is not in the destructured value`,
									[entry.nameToken.start, entry.nameToken.end],
									entry.nameToken.origin ?? moduleId,
									{ symbol: entry.nameToken.text },
								);
							}
						}
						const prior = scopes.defineLocal(
							definitionModule,
							name,
							value,
							"constant",
							span,
						);
						if (prior) {
							report(
								Codes.AlreadyDefined,
								`Symbol "${local.text}" is already defined`,
								span,
								definitionModule,
								{
									notes: [
										noteAt("First defined here", prior, definitionModule),
									],
								},
							);
						}
					}
					break;
				}
				case "set": {
					// `.set name = expr`: the name must be a variable defined
					// above - own, or splat-imported (an exported `.var`); a
					// body's free names resolve in the writing module (hygiene
					// stamps them), a `.for` body-local takes its rename.
					const { identifier } = content;
					const module = identifier.origin ?? moduleId;
					const name = scope?.renames.get(identifier.text) ?? identifier.text;
					const resolved = scopes.resolvedKind(module, name);
					const key = resolved?.key ?? module + SEP + name;
					const span: readonly [number, number] = [
						identifier.start,
						identifier.end,
					];
					const kind = resolved?.kind;
					if (kind !== undefined && kind !== "variable") {
						report(
							Codes.SetOfNonVariable,
							`"${identifier.text}" is ${kind === "label" ? "a label" : kind === "function" ? "an expression macro" : "a constant"} - only a \`.var\` symbol can be \`.set\``,
							span,
							module,
						);
						break;
					}
					if (!variables.has(key)) {
						report(
							kind === "variable" ? Codes.SetBeforeVar : Codes.UndefinedSymbol,
							kind === "variable"
								? `"${identifier.text}" is set before its \`.var\` - a settable symbol has no forward references`
								: `Undefined symbol "${identifier.text}" - \`.set\` updates a \`.var\` defined above`,
							span,
							module,
							{ symbol: name },
						);
						break;
					}
					scopes.recordReference(module, name, span);
					const env = narratedEnv(
						scopedEnv(
							moduleEnv(
								moduleId,
								scopes,
								locationOf(currentName),
								report,
								target,
								hooks,
							),
							scope,
						),
						statement.expansionTrail,
						moduleId,
					);
					const outerDefining = defining.key;
					defining.key = key; // the set's references are the var's deps
					const value = evaluate(content.expression, env);
					defining.key = outerDefining;
					variables.set(key, value);
					scopes.assign(key, value);
					break;
				}
				case "argument-touch": {
					// An argument read where the call stands (see `ArgumentTouch`):
					// the value is the cell's business, a diagnostic narrates
					// the expansion like the body's own would.
					const env = narratedEnv(
						scopedEnv(
							moduleEnv(
								moduleId,
								scopes,
								locationOf(currentName),
								report,
								target,
								hooks,
							),
							scope,
						),
						statement.expansionTrail,
						moduleId,
					);
					evaluate(content.expression, env);
					break;
				}
				case "contract-check": {
					// A parameter contract, evaluated per pass where the call
					// stands. Falsy poisons the call: the expansion's other
					// diagnostics are suppressed for the pass (the check's own
					// site is exempt, so sibling contracts still report).
					const site = statement.expansionTrail?.[0];
					const taggedReport: Reporter = (c, m, sp, f, options) =>
						report(c, m, sp, f, {
							...options,
							trail: statement.expansionTrail,
							...(site && { contractSite: site }),
						});
					const env = narratedEnv(
						scopedEnv(
							moduleEnv(
								moduleId,
								scopes,
								locationOf(currentName),
								taggedReport,
								target,
								hooks,
							),
							scope,
						),
						statement.expansionTrail,
						moduleId,
					);
					const slot: { value: Reason | undefined } = { value: undefined };
					env.reasonSlot = slot;
					const value = evaluate(content.expression, env);
					if (value === undefined) {
						// Unresolved (or a reported error inside the contract):
						// stay quiet - the cause is reported by the evaluation -
						// but keep the expansion's cascade suppressed.
						if (site) poison(site);
						break;
					}
					if (typeof value === "bigint" && value !== 0n) break; // pass
					const message =
						typeof value === "bigint"
							? slot.value
								? `\`${content.macroName}\`: \`${content.paramName}\` ${formatReason(slot.value)}`
								: content.contractText
									? `\`${content.macroName}\` requires \`${content.contractText}\``
									: `\`${content.macroName}\` requires "${content.paramName}" to satisfy its contract`
							: `\`${content.macroName}\`: the contract of "${content.paramName}" must yield an integer`;
					// Anchored at the offending argument, one note at the
					// contract - no expansion trail (the argument's own site
					// says it all). A default's span is in the header, so the
					// immediate call gets the one locating note. The contract
					// note's `origin` flag mirrors it in the defining file.
					taggedReport(
						Codes.ContractViolated,
						message,
						content.argSpan,
						content.argFile,
						{
							anchored: true,
							bare: true,
							notes: [
								...(content.defaulted && site
									? [
											noteAt(
												"Taken by this call",
												[site.start, site.end],
												site.file,
											),
										]
									: []),
								// What a named reason means, one note each.
								...(slot.value ? reasonNotes(slot.value) : []).map((text) =>
									noteAt(text, content.contractSpan, content.contractFile),
								),
								{
									message: "Contract defined here",
									start: content.contractSpan[0],
									end: content.contractSpan[1],
									file: content.contractFile,
									origin: true,
								},
							],
						},
					);
					if (site) poison(site);
					break;
				}
				case "scope-block":
					collectScopeBlock(content, scope);
					break;
				case "if-block": {
					// Re-decided every pass: collect only the taken arm. Segment
					// switches inside an arm behave like any other statement (they
					// persist past the `.endif`); only names are arm-scoped.
					const arm = selectArm(
						content,
						moduleId,
						scopes,
						locationOf(currentName),
						report,
						target,
						// `.segment()`/`.rtchannel()` read fine in a condition;
						// `.pop` does not - later arms evaluate only when earlier
						// ones fail, so the pop count would depend on arm selection.
						// (Everything but `.pop`; the getters stay live through
						// the prototype-less copy because they're re-read.)
						{
							...hooks,
							get strict() {
								return hooks.strict;
							},
							popValue: undefined,
						},
						scope,
						statement.expansionTrail,
					);
					collectBody(arm?.body ?? [], scope, "an `.if` arm", false);
					break;
				}
				case "test-block":
				case "fixture-block":
				case "hook-block":
					// Root-level containers were stripped or selected before
					// this; one still here is nested where it cannot be.
					{
						const token =
							content.type === "test-block"
								? content.testToken
								: content.type === "fixture-block"
									? content.fixtureToken
									: content.keywordToken;
						report(
							Codes.TestNotAtRoot,
							`A \`.${token.type}\` block must be at the module's root`,
							[token.start, token.end],
							token.origin ?? moduleId,
						);
					}
					break;
				case "mock-directive":
				case "mock-block":
					// Lifted from the root and the selected test before this;
					// anywhere else (a fixture, a macro, a nested block) is not
					// a place a mock can apply from.
					report(
						Codes.MockPlacement,
						"`.mock` goes at the module's root or directly inside a `.test` block",
						[content.mockToken.start, content.mockToken.end],
						content.mockToken.origin ?? moduleId,
					);
					break;
				case "expect-directive":
					report(
						Codes.ExpectOutsideTest,
						"`.expect` is only meaningful inside a `.test` block",
						[content.keywordToken.start, content.keywordToken.end],
						content.keywordToken.origin ?? moduleId,
					);
					break;
				case "rttrace":
				case "rtassert": {
					// Zero bytes, no location advance: fold the expressions
					// against this pass's env and record the run address. The
					// records array was reset for this pass, so only the
					// converged pass's fold survives.
					const location = locationOf(currentName);
					rootContentAt(
						[content.keywordToken.start, content.keywordToken.end],
						content.keywordToken.origin ?? moduleId,
					);
					if (live())
						debugRecords.push(
							collectDebugRecord(
								content,
								statement,
								scopedEnv(
									moduleEnv(moduleId, scopes, location, report, target, hooks),
									scope,
								),
								location,
								moduleId,
								debugChannel,
								currentName,
							),
						);
					break;
				}
				case "rtchannel": {
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					const value = evaluate(content.expression, env);
					// Unresolved this pass: leave the channel as-is; by the
					// converged pass it has settled or been strict-reported.
					if (value === undefined) break;
					if (typeof value !== "string") {
						env.report(
							Codes.RtChannelType,
							"`.rtchannel` requires a string name",
							getExpressionLocation(content.expression),
							getExpressionOrigin(content.expression) ?? moduleId,
						);
						break;
					}
					debugChannel = value;
					break;
				}
				case "repeat-block": {
					// `.for` minus the binding: same per-iteration hygiene for
					// body definitions, no loop variable.
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					const value = evaluate(content.count, env);
					if (value === undefined) break; // settles on a later pass
					if (typeof value !== "bigint" || value < 0n || value > 65536n) {
						report(
							Codes.RepeatCount,
							typeof value !== "bigint"
								? "`.repeat` takes a numeric count"
								: value < 0n
									? "`.repeat` count must not be negative"
									: "`.repeat` count is capped at 65536",
							getExpressionLocation(content.count),
							getExpressionOrigin(content.count) ?? moduleId,
						);
						break;
					}
					const locals = forBodyLocalNames(content.body);
					for (let index = 0n; index < value; index++) {
						const path = `${scope?.path ?? ""}@rep${content.repeatToken.start}#${index}`;
						const renames = new Map(scope?.renames ?? []);
						for (const local of locals) renames.set(local, local + path);
						const iteration: ForScope = {
							bindings: new Map(scope?.bindings ?? []),
							renames,
							path,
						};
						collectBody(content.body, iteration, "a `.for`/`.repeat` body");
					}
					break;
				}
				case "for-block": {
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					const value = evaluate(content.iterable, env);
					if (value === undefined) break; // settles on a later pass
					const elements = listEntriesOf(value);
					if (elements === undefined) {
						report(
							Codes.ForIterableType,
							"`.for` iterates a list",
							getExpressionLocation(content.iterable),
							getExpressionOrigin(content.iterable) ?? moduleId,
						);
						break;
					}
					// One iteration per element: the loop variable binds through
					// the env overlay; the body's own definitions rename with
					// unspellable iteration-indexed hygiene names, so they are
					// local per iteration (`.if`-arm-style) and never collide.
					// The rename base is the `.for` token's offset - stable
					// across passes, which convergence needs.
					const locals = forBodyLocalNames(content.body);
					for (const [index, element] of elements.entries()) {
						const path = `${scope?.path ?? ""}@for${content.forToken.start}#${index}`;
						const renames = new Map(scope?.renames ?? []);
						for (const local of locals) renames.set(local, local + path);
						const bindings = new Map(scope?.bindings ?? []);
						bindings.set(content.nameToken.text, element);
						const iteration: ForScope = { bindings, renames, path };
						collectBody(content.body, iteration, "a `.for`/`.repeat` body");
					}
					break;
				}
				case "error-directive": {
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					// The keyword's hygiene origin attributes a macro-body `.error`
					// to the macro's file.
					const file = content.errorToken.origin ?? moduleId;
					const value = evaluate(content.message, env);
					// Unresolved parts were already strict-reported; like every
					// diagnostic, the message survives only on the converged pass.
					if (value === undefined) break;
					const isWarning = content.errorToken.type === "warning";
					if (typeof value !== "string") {
						env.report(
							Codes.ErrorMessageType,
							`\`.${content.errorToken.type}\` requires a string message`,
							getExpressionLocation(content.message),
							file,
						);
						break;
					}
					reportUserDiagnostic(
						isWarning ? Codes.UserWarning : Codes.UserError,
						value,
						[
							content.errorToken.start,
							getExpressionLocation(content.message)[1],
						],
						file,
						content.anchor,
						statement.expansionTrail,
						moduleId,
						scopes,
						report,
					);
					break;
				}
				case "segment-map": {
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					const value = evaluate(content.expression, env);
					const span = getExpressionLocation(content.expression);
					const file = getExpressionOrigin(content.expression) ?? moduleId;
					if (value === undefined) {
						report(
							Codes.SegmentMapType,
							"Segment map did not resolve - it must be a dictionary of strings, known when the statement is reached",
							span,
							file,
						);
						break;
					}
					if (typeof value === "object" && value.type === "null") {
						segmentMap = undefined;
						break;
					}
					if (typeof value !== "object" || value.type !== "dict") {
						report(
							Codes.SegmentMapType,
							`A segment map is a dictionary of strings, not ${aKind(value)}`,
							span,
							file,
						);
						break;
					}
					const entries = new Map<string, string>();
					let bad = false;
					for (const [key, entry] of value.entries) {
						if (typeof entry !== "string") {
							report(
								Codes.SegmentMapType,
								`Segment map entry "${key}" must be a string segment name`,
								span,
								file,
							);
							bad = true;
							continue;
						}
						entries.set(key, entry);
					}
					if (bad) break;
					segmentMap = { entries, site: { span, moduleId: file } };
					break;
				}
				case "library":
					if (units.length !== 1 || blockDepth !== 0) {
						report(
							Codes.LibraryPlacement,
							"`.library` goes at the module's top level",
							[content.libraryToken.start, content.libraryToken.end],
							content.libraryToken.origin ?? moduleId,
						);
					}
					break;
				case "group": {
					// A new unit, child of the current one; ids are stable
					// across passes (keyed by the statement).
					units.push(liveness.groupId(content, moduleId, unit()));
					openers.push({
						span: [content.groupToken.start, content.groupToken.end],
						file: content.groupToken.origin ?? moduleId,
					});
					break;
				}
				case "arm-sentinel": {
					// The taken arm defines, as sentinels, the names its chain's
					// other arms define - the definition set is the same whichever
					// arm wins; reading one is a specific error (see evaluate).
					for (const nameToken of content.names) {
						const labelModule = nameToken.origin ?? moduleId;
						const name = scope?.renames.get(nameToken.text) ?? nameToken.text;
						const prior = scopes.defineLocal(
							labelModule,
							name,
							undefined,
							"sentinel",
							[content.ifToken.start, content.ifToken.end],
						);
						if (prior) {
							report(
								Codes.AlreadyDefined,
								`Symbol "${name}" is already defined`,
								[content.ifToken.start, content.ifToken.end],
								labelModule,
								{ notes: [noteAt("First defined here", prior, labelModule)] },
							);
						}
					}
					break;
				}
				case "endgroup": {
					if (units.length === 1) {
						report(
							Codes.GroupNotOpen,
							"`.endgroup` without a matching `.group`",
							[content.endgroupToken.start, content.endgroupToken.end],
							content.endgroupToken.origin ?? moduleId,
						);
						break;
					}
					units.pop();
					openers.pop();
					break;
				}
				case "reference":
				case "ignore": {
					// `.reference sym, ...`: evaluate each name so the resolution
					// is recorded like any use (that is the reference; in live
					// content it pulls the symbols' modules) - the value is
					// discarded. `.ignore sym, ...`: names whose unused-symbol
					// warning is silenced; collected raw, judged after
					// convergence.
					const file = content.keywordToken.origin ?? moduleId;
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					if (content.type === "reference") {
						// A root reference is a side effect too.
						rootContentAt(
							[content.keywordToken.start, content.keywordToken.end],
							content.keywordToken.origin ?? moduleId,
						);
					}
					for (const [expression] of content.list) {
						let inner = expression;
						while (inner.type === "grouped-expression")
							inner = inner.expression;
						if (
							inner.type !== "identifier" &&
							inner.type !== "member-expression"
						) {
							report(
								Codes.NameListNeedsSymbol,
								`\`.${content.type}\` takes symbol names`,
								getExpressionLocation(expression),
								getExpressionOrigin(expression) ?? file,
							);
							continue;
						}
						if (content.type === "reference") {
							evaluate(expression, env);
							continue;
						}
						// `.ignore`: bare names only (own symbols, macros, import
						// bindings); resolved after convergence.
						if (inner.type !== "identifier") {
							report(
								Codes.NameListNeedsSymbol,
								"`.ignore` takes bare names",
								getExpressionLocation(expression),
								getExpressionOrigin(expression) ?? file,
							);
							continue;
						}
						const owner = inner.origin ?? moduleId;
						let set = ignored.get(owner);
						if (!set) {
							set = new Map();
							ignored.set(owner, set);
						}
						set.set(scope?.renames.get(inner.text) ?? inner.text, {
							span: [inner.start, inner.end],
							moduleId: owner,
						});
					}
					break;
				}
				case "assert-directive": {
					// `.if`'s condition semantics, `.error`'s reporting: a zero
					// result reports the (optional) message with the same
					// anchoring and expansion narration.
					const env = scopedEnv(
						moduleEnv(
							moduleId,
							scopes,
							locationOf(currentName),
							report,
							target,
							hooks,
						),
						scope,
					);
					const file = content.assertToken.origin ?? moduleId;
					// The condition's reason, for a message-less assert: a
					// predicate says what it wanted and of what.
					const reasonSlot: { value: Reason | undefined } = {
						value: undefined,
					};
					env.reasonSlot = reasonSlot;
					const condition = evaluate(content.condition, env);
					env.reasonSlot = undefined;
					if (condition === undefined) break; // settles on a later pass
					if (typeof condition !== "bigint") {
						env.report(
							Codes.AssertConditionType,
							"`.assert` requires an integer condition",
							getExpressionLocation(content.condition),
							file,
						);
						break;
					}
					if (condition !== 0n) break; // holds
					// A predicate's reason about its subject; else what the
					// condition's own shape says it wanted.
					const reason = reasonSlot.value;
					let message =
						reason?.subject !== undefined
							? `\`${reason.subject}\` ${formatReason(reason)}`
							: (describeFailedCondition(content.condition, env) ??
								"Assertion failed");
					if (content.message) {
						const value = evaluate(content.message, env);
						if (value === undefined) break; // resolves or strict-reports
						if (typeof value !== "string") {
							env.report(
								Codes.AssertMessageType,
								"`.assert` requires a string message",
								getExpressionLocation(content.message),
								file,
							);
							break;
						}
						message = value;
					}
					reportUserDiagnostic(
						Codes.AssertionFailed,
						message,
						[
							content.assertToken.start,
							getExpressionLocation(content.message ?? content.condition)[1],
						],
						file,
						content.anchor,
						statement.expansionTrail,
						moduleId,
						scopes,
						report,
					);
					break;
				}
				default:
					if (content.type !== "org") {
						rootContentAt(
							contentKeywordSpan(content),
							contentKeywordOrigin(content) ?? moduleId,
						);
					}
					locationsOf().set(
						currentName,
						collectContent(
							content,
							moduleId,
							scopes,
							locationOf(currentName),
							current(),
							resSizes,
							report,
							target,
							hooks,
							statement.expansionTrail,
							scope,
						),
					);
			}
		};

		// A `.scope` is transparent to segments and location - its body
		// collects inline. A named scope additionally defines a dict value:
		// the members were statically renamed to `name` + SEP + member (the
		// dict-entry table spelling), so entries just read those symbols
		// back. Member values may settle a pass late (labels resolve at
		// render) - until every member resolves, the dict stays undefined,
		// which the fixpoint absorbs like any other lagging value.
		function collectScopeBlock(block: ScopeBlock, scope?: ForScope): void {
			collectBody(block.body, scope, "a `.scope`");
			const nameToken = block.nameToken;
			if (!nameToken) return;
			const name = nameToken.text;
			const definitionModule = nameToken.origin ?? moduleId;
			const entries = new Map<string, Value>();
			let complete = true;
			// The dictionary depends on its members (liveness): an alias of the
			// scope reaching a member through the *value* - `T = S` / `T::m` -
			// must pull the members' content like the static `S::m` path does.
			const dictKey = definitionModule + SEP + name;
			for (const qualified of directNames(block.body)) {
				const key = qualified.slice(name.length + 1);
				// Hygiene-renamed definitions (local labels, `.if`-arm and
				// iteration locals) are not members - their names are
				// unspellable, so they'd only pollute the dict.
				if (key.includes("@") || key.includes(SEP)) continue;
				liveness.addDependency(dictKey, definitionModule + SEP + qualified);
				const value = scopes.resolve(definitionModule, qualified);
				if (value === undefined) complete = false;
				else entries.set(key, value);
			}
			const dict: DictValue = { type: "dict", entries };
			const prior = scopes.defineLocal(
				definitionModule,
				name,
				complete ? dict : undefined,
				"namespace",
				[nameToken.start, nameToken.end],
			);
			if (prior) {
				report(
					Codes.AlreadyDefined,
					`Symbol "${name}" is already defined`,
					[nameToken.start, nameToken.end],
					definitionModule,
					{ notes: [noteAt("First defined here", prior, definitionModule)] },
				);
			}
		}

		for (const statement of module.statements) collectStatement(statement);
		// Module end: whatever is still open closes, and no label's run
		// continues into the next module's text in the same segment.
		closeSizingUnitsTo(0);
		pushMarker({ kind: "boundary" });
		if (rootContent) rootsWithContent.add(moduleId);
		if (libraryToken) libraries.add(moduleId);
		if (missingInInstance.size && module.importedAt) {
			report(
				Codes.SegmentMapIncomplete,
				`The segment_map for "${module.path}" is missing: ${[...missingInInstance].sort().join(", ")}`,
				module.importedAt.span,
				module.importedAt.importerId,
			);
		}
		for (const opener of openers) {
			report(
				Codes.GroupNotClosed,
				"`.group` without a matching `.endgroup`",
				opener.span,
				opener.file,
			);
		}

		// Ending the module with unpopped values is an error, at each push.
		for (const entry of valueStack) {
			report(
				Codes.UnpoppedValue,
				"Pushed value is never popped",
				entry.span,
				entry.file,
			);
		}
	}

	scopes.referenceSink = undefined;
	const segmentAttributes = new Map<string, SegmentAttributes>();
	for (const segment of segments.values()) {
		if (Object.keys(segment.attributes).length > 0) {
			segmentAttributes.set(segment.name, segment.attributes);
		}
	}
	return {
		segments,
		firstSeen,
		discards,
		declaredSegments,
		segmentAttributes,
		segmentInfo,
		attributeSites: attributeDeclaredAt,
		rootsWithContent,
		libraries,
		ignored,
		variables,
	};
}

/**
 * Pick an `.if` block's taken arm: the first arm whose condition is resolved
 * and nonzero, or the condition-less `.else`. An unresolved condition skips
 * its arm, so everything falls through to `.else` until the values settle -
 * which is why the `.else` arm should hold the pessimistic (always-correct)
 * form. Without an `.else`, the pessimistic form is the arm itself (the
 * alternative is zero bytes), so the first arm whose condition is still
 * unresolved is taken: its bytes are there from the first pass and can only
 * go away, the shrink direction the fixpoint wants. Strict mode reports the
 * unresolved names on the converged pass.
 */
function selectArm(
	block: IfBlock,
	moduleId: string,
	scopes: Scopes,
	location: bigint,
	report: Reporter,
	target: ResolvedTarget,
	hooks?: StackHooks,
	scope?: ForScope,
	trail?: readonly ExpansionSite[],
): IfArm | undefined {
	const env = narratedEnv(
		scopedEnv(
			moduleEnv(moduleId, scopes, location, report, target, hooks),
			scope,
		),
		trail,
		moduleId,
	);
	let firstUnresolved: IfArm | undefined;
	for (const arm of block.arms) {
		if (arm.condition === null) return arm; // `.else`
		const value = evaluate(arm.condition, env);
		if (value === undefined) {
			firstUnresolved ??= arm;
			continue;
		}
		if (typeof value !== "bigint") {
			env.report(
				Codes.IfConditionType,
				"`.if` requires a numeric condition",
				getExpressionLocation(arm.condition),
				arm.keyword.origin,
			);
			continue;
		}
		if (value !== 0n) return arm;
	}
	return firstUnresolved;
}

function bytesEqual(a: readonly number[], b: readonly number[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function attributeMapsEqual(
	a: ReadonlyMap<string, SegmentAttributes>,
	b: ReadonlyMap<string, SegmentAttributes>,
): boolean {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) {
		const other = b.get(key);
		if (!other) return false;
		for (const attribute of SEGMENT_ATTRIBUTES) {
			if (value[attribute] !== other[attribute]) return false;
		}
	}
	return true;
}

function variablesEqual(
	a: ReadonlyMap<string, Value | undefined>,
	b: ReadonlyMap<string, Value | undefined>,
): boolean {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) {
		if (!b.has(key) || !isEqual(value, b.get(key))) return false;
	}
	return true;
}

function mapsEqual(
	a: ReadonlyMap<string, bigint | null>,
	b: ReadonlyMap<string, bigint | null>,
): boolean {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) {
		if (b.get(key) !== value) return false;
	}
	return true;
}

/**
 * Report a user-authored diagnostic (`.error`, a failed `.assert`) with the
 * shared attribution rules. An anchored one lands on the anchor's
 * provenance: a spliced macro argument attributes to the caller's argument
 * at the call site (narrated like any operand diagnostic), and a *plain
 * symbol* anchor to the symbol's definition, with a note pointing back at
 * the directive. Without an anchor, a macro-body directive is the macro
 * rejecting its call: it attributes to the source-level call, narrating
 * inward down to the directive itself.
 */
function reportUserDiagnostic(
	code: string,
	message: string,
	directiveSpan: readonly [number, number],
	file: string,
	anchor: Expression | null,
	trail: readonly ExpansionSite[] | undefined,
	moduleId: string,
	scopes: Scopes,
	report: Reporter,
): void {
	const warning = code === Codes.UserWarning || undefined;
	if (anchor) {
		const anchorToken = getExpressionAnchorToken(anchor);
		if (!anchorToken?.substitutedAt?.length) {
			const definition = anchorDefinition(anchor, moduleId, scopes);
			if (definition) {
				report(
					code,
					message,
					[definition.start, definition.end],
					definition.file,
					{
						notes: [noteAt("Reported here", directiveSpan, file)],
						warning,
						trail,
					},
				);
				return;
			}
		}
		const anchorSpan = getExpressionLocation(anchor);
		const anchorFile = getExpressionOrigin(anchor) ?? moduleId;
		const notes =
			trail?.length && anchorFile !== file
				? expansionNotes(
						trail,
						getExpressionAnchorToken(anchor)?.substitutedAt ?? [],
						anchorSpan,
						anchorFile,
						undefined,
						false,
					)
				: [];
		report(code, message, anchorSpan, anchorFile, {
			notes: notes.length ? notes : undefined,
			warning,
			anchored: true,
			// The expansion it fired in: a failed parameter contract on that
			// call suppresses it like any other body diagnostic.
			trail,
		});
		return;
	}
	if (trail?.length) {
		const hops = [...trail].reverse();
		const notes = hops.map((hop, i) => {
			const inner = hops[i + 1];
			return noteAt(
				`While expanding \`${hop.macro}\``,
				inner ? [inner.start, inner.end] : directiveSpan,
				inner ? inner.file : file,
			);
		});
		report(code, message, [hops[0]!.start, hops[0]!.end], hops[0]!.file, {
			notes,
			warning,
			trail,
		});
	} else {
		report(code, message, directiveSpan, file, { warning });
	}
}

/**
 * The definition a plain symbol anchor names: a bare identifier or a `::`
 * path rooted at one, groups unwrapped. Undefined for computed anchors - and
 * for never-defined names, which keep the reference-site attribution (the
 * undefined-symbol diagnostic already points there).
 */
function anchorDefinition(
	anchor: Expression,
	moduleId: string,
	scopes: Scopes,
): Definition | undefined {
	while (anchor.type === "grouped-expression") anchor = anchor.expression;
	if (anchor.type === "identifier") {
		return scopes.definitionOf(anchor.origin ?? moduleId, anchor.text);
	}
	if (anchor.type === "member-expression") {
		const keys: string[] = [];
		let object: Expression = anchor;
		while (object.type === "member-expression") {
			keys.unshift(object.member.text);
			object = object.object;
		}
		if (object.type !== "identifier") return undefined;
		return scopes.definitionOf(
			object.origin ?? moduleId,
			[object.text, ...keys].join(SEP),
		);
	}
	return undefined;
}

/**
 * A `.for` iteration's evaluation scope: the loop variable's value (plus
 * outer loops'), and the body-local definitions' iteration-indexed hygiene
 * renames, applied to references through the env overlay and to definitions
 * where they are made. `path` accumulates nesting so inner loops' renames
 * stay distinct across outer iterations.
 */
interface ForScope {
	bindings: Map<string, Value | undefined>;
	renames: Map<string, string>;
	path: string;
}

/** Wrap an env with a `.for` iteration's bindings and renames. */
function scopedEnv(env: EvalEnv, scope: ForScope | undefined): EvalEnv {
	if (!scope) return env;
	return {
		...env,
		resolve: (name, origin, span) => {
			const renamed = scope.renames.get(name);
			if (renamed !== undefined) return env.resolve(renamed, origin, span);
			if (scope.bindings.has(name)) return scope.bindings.get(name);
			return env.resolve(name, origin, span);
		},
	};
}

/** A value's list entries (the transparent `{}` included), or undefined. */
function listEntriesOf(
	value: Value,
): readonly (Value | undefined)[] | undefined {
	if (typeof value !== "object") return undefined;
	if (value.type === "list") return value.entries;
	if (value.type === "dict" && value.entries.size === 0) return [];
	return undefined;
}

/**
 * The names a `.for` body defines - labels and assignments, `.if` arms
 * included (already statically arm-renamed; collected as spelled). Nested
 * `.for` bodies are excluded: they scope themselves, with the outer
 * iteration's path folded into their rename suffix.
 */
function forBodyLocalNames(
	statements: readonly Statement[],
	into = new Set<string>(),
): Set<string> {
	for (const statement of statements) {
		for (const label of statement.labels) into.add(label.identifier.text);
		const content = statement.content;
		if (content?.type === "assignment") into.add(content.identifier.text);
		if (content?.type === "if-block") {
			for (const arm of content.arms) forBodyLocalNames(arm.body, into);
		}
	}
	return into;
}

/** The `.segment()`/`.rtchannel()`/`.pop` hooks a collect-time env carries;
 *  see `EvalEnv`. */
interface StackHooks {
	currentSegment?: () => string;
	/** The current segment's inheritable attributes, for `*`. */
	currentAttributes?: () => SegmentAttributes;
	/** `.segment(name)` reader; see `EvalEnv.segmentInfo`. */
	segmentInfo?: (name: string) => SegmentInfo | undefined;
	currentDebugChannel?: () => string;
	popValue?: () => { value: Value | undefined } | undefined;
	/**
	 * The settable symbols' current values at this evaluation point, keyed
	 * by qualified name (module SEP name). `.var`/`.set` write here in
	 * collect order; a read of a variable-kind symbol answers from here -
	 * `undefined` (not reached yet this pass) never falls back to the
	 * table's previous-pass value. Render-time evaluation (`.res`) gets the
	 * map as it stood when the item was collected.
	 */
	variables?: ReadonlyMap<string, Value | undefined>;
	/** `.var`'s write into the variable table (collect only). */
	defineVariable?: (key: string, value: Value | undefined) => void;
	/** The qualified key of the symbol currently being defined, so the
	 * references its evaluation makes become dependencies (liveness). */
	defining?: { key: string | undefined };
	/** Whether a defined-but-valueless name reports as undefined (default
	 * true). Dead modules collect with this off: their labels are valueless
	 * by design; genuinely unknown names still report. */
	strict?: boolean;
	/** `.weak` support: whether a symbol key's layout dependencies are all
	 * live (see `Liveness.isLive`). */
	isLiveKey?: (key: string) => boolean;
	/** `.final(var)`: the previous pass's end-of-pass variable table. */
	finalVariables?: ReadonlyMap<string, Value | undefined>;
	/** See `EvalEnv.anchorLocation`. */
	anchorLocation?: (anchor: number) => bigint | undefined;
	/** See `EvalEnv.argumentCells`. */
	argumentCells?: Map<string, Value>;
	/** See `EvalEnv.sourceOf`. */
	sourceOf?: (moduleId: string) => string | undefined;
}

function moduleEnv(
	moduleId: string,
	scopes: Scopes,
	location: bigint,
	report: Reporter,
	target: ResolvedTarget,
	hooks?: StackHooks,
): EvalEnv {
	// A settable symbol reads its value at this textual point; anything else
	// reads the table.
	const lookup = (module: string, name: string): Value | undefined => {
		const resolved = scopes.resolvedKind(module, name);
		if (resolved?.kind === "variable") {
			return hooks?.variables?.get(resolved.key);
		}
		return scopes.resolve(module, name);
	};
	return {
		resolve: (name, origin, span) => {
			const module = origin ?? moduleId;
			if (span) scopes.recordReference(module, name, span);
			return lookup(module, name);
		},
		finalValue: hooks?.finalVariables
			? (name, origin, span) => {
					const module = origin ?? moduleId;
					scopes.recordReference(module, name, span);
					const resolved = scopes.resolvedKind(module, name);
					if (resolved?.kind !== "variable") {
						report(
							Codes.FinalOperand,
							resolved
								? `"${name}" is not a settable symbol - \`.final\` reads a \`.var\`'s end-of-pass value`
								: `Undefined symbol "${name}"`,
							span,
							module,
							{ symbol: name },
						);
						return undefined;
					}
					// First pass: nothing final yet - unresolved, settles later.
					return hooks.finalVariables!.get(resolved.key);
				}
			: undefined,
		weak: hooks?.isLiveKey
			? (name, origin, span) => {
					const module = origin ?? moduleId;
					// Recorded for navigation and the lints, but not as a
					// reference that pulls (the liveness sink is bypassed).
					const sink = scopes.referenceSink;
					scopes.referenceSink = undefined;
					scopes.recordReference(module, name, span);
					scopes.referenceSink = sink;
					const key = scopes.resolutionTarget(module, name);
					if (key === undefined) {
						report(
							Codes.UndefinedSymbol,
							`Undefined symbol "${name.split(SEP).join("::")}"`,
							span,
							module,
							{ symbol: name },
						);
						return undefined;
					}
					if (!hooks.isLiveKey!(key)) return NULL;
					return lookup(module, name);
				}
			: undefined,
		moduleId,
		definitionOf: (name, origin) => {
			const definition = scopes.definitionOf(origin ?? moduleId, name);
			return definition
				? {
						start: definition.start,
						end: definition.end,
						file: definition.file,
					}
				: undefined;
		},
		locationCounter: location,
		anchorLocation: hooks?.anchorLocation,
		argumentCells: hooks?.argumentCells,
		sourceOf: hooks?.sourceOf,
		locationAttributes: hooks?.currentAttributes?.(),
		report: (code, message, span, file, options) =>
			report(code, message, span, file ?? moduleId, options),
		strict: true,
		// Dead modules: only genuinely unknown names report; their own
		// valueless labels are by design.
		unresolvedIsError: hooks?.strict ?? true,
		isDefined: (name, origin) => {
			const module = origin ?? moduleId;
			return (
				scopes.isDefined(module, name) ||
				scopes.resolutionTarget(module, name) !== undefined
			);
		},
		// A name defined in another arm of an `.if` than the one taken: the
		// sentinel the taken arm defined for it (a specific error, not
		// "undefined").
		isSentinel: (name, origin) =>
			scopes.resolvedKind(origin ?? moduleId, name)?.kind === "sentinel",
		target,
		currentSegment: hooks?.currentSegment,
		segmentInfo: hooks?.segmentInfo,
		currentDebugChannel: hooks?.currentDebugChannel,
		popValue: hooks?.popValue,
	};
}

/**
 * Wrap an env so its evaluation diagnostics narrate a macro-expansion
 * `trail` with the "while expanding" chain - every diagnostic, a spliced
 * argument's (attributed to the call site, baffling without the chain) and a
 * body's own (which the chain then relocates to the source-level call, one
 * report per call: the body site follows as a note). `splices` are the
 * failing value's substitution sites, for hop notes that underline the
 * value as written in each body.
 */
function narratedEnv(
	env: EvalEnv,
	trail: readonly ExpansionSite[] | undefined,
	moduleId: string,
	splices: readonly SubstitutionSite[] = [],
): EvalEnv {
	if (!trail?.length) return env;
	return {
		...env,
		report: (code, message, span, file, options) => {
			const notes = options?.bare
				? []
				: expansionNotes(trail, splices, span, file ?? moduleId);
			env.report(code, message, span, file, {
				...options,
				trail: options?.trail ?? trail,
				notes: [...notes, ...(options?.notes ?? [])],
			});
		},
	};
}

/**
 * Define a dictionary literal's entries as table symbols under qualified
 * names (`N SEP key`, nesting for nested literals), spanned by their key
 * tokens. This is what makes `N::key` (and `lib::N::key`) a definition-site
 * target: the path evaluator records key segments against these. Only the
 * literal site defines entries - an alias (`M = N`) or a computed dict
 * carries the value but not the names, so its keys aren't navigable.
 */
function defineDictEntries(
	base: string,
	literal: DictLiteral,
	value: Value | undefined,
	definitionModule: string,
	scopes: Scopes,
): void {
	if (typeof value !== "object" || value.type !== "dict") return;
	const seen = new Set<string>();
	for (const entry of literal.entries) {
		const key = entry.key.text;
		if (seen.has(key)) continue; // duplicate key - first wins, like evaluate
		seen.add(key);
		const qualified = base + SEP + key;
		const entryValue = value.entries.get(key);
		const nested = entry.value.type === "dict-literal";
		// Duplicates are impossible here (the parent was define-once checked),
		// so the prior-definition return needs no handling.
		scopes.defineLocal(
			definitionModule,
			qualified,
			entryValue,
			nested ? "namespace" : "constant",
			[entry.key.start, entry.key.end],
		);
		if (entry.value.type === "dict-literal") {
			defineDictEntries(
				qualified,
				entry.value,
				entryValue,
				definitionModule,
				scopes,
			);
		}
	}
}

function defineAssignment(
	assignment: Assignment,
	moduleId: string,
	scopes: Scopes,
	location: bigint,
	report: Reporter,
	target: ResolvedTarget,
	hooks?: StackHooks,
	scope?: ForScope,
	trail?: readonly ExpansionSite[],
): void {
	// While the definition evaluates, the references it makes are the
	// symbol's dependencies (liveness), not live references.
	const definitionModule = assignment.identifier.origin ?? moduleId;
	const text =
		scope?.renames.get(assignment.identifier.text) ??
		assignment.identifier.text;
	const defining = hooks?.defining;
	const outer = defining?.key;
	const key = definitionModule + SEP + text;
	if (defining) defining.key = key;
	// Diagnostics raised while the definition evaluates name it as their
	// definer: the symbol ends up unresolved *because of* them, and the
	// reports of reading it are echoes (dropped after the final pass).
	const tagged: Reporter = (code, message, span, file, options) =>
		report(code, message, span, file, {
			...options,
			definer: options?.definer ?? key,
		});
	try {
		defineAssignmentInner(
			assignment,
			moduleId,
			scopes,
			location,
			tagged,
			target,
			hooks,
			scope,
			trail,
		);
	} finally {
		if (defining) defining.key = outer;
	}
}

function defineAssignmentInner(
	assignment: Assignment,
	moduleId: string,
	scopes: Scopes,
	location: bigint,
	report: Reporter,
	target: ResolvedTarget,
	hooks?: StackHooks,
	scope?: ForScope,
	trail?: readonly ExpansionSite[],
): void {
	// A definition that reaches a defined-but-valueless name (a dead group's
	// label, say) stays unresolved quietly - it errors where it is *used*,
	// if it ever is (and a use pulls the group).
	const base = moduleEnv(moduleId, scopes, location, report, target, hooks);
	base.unresolvedIsError = false;
	const env = narratedEnv(scopedEnv(base, scope), trail, moduleId);
	const { start, end, origin } = assignment.identifier;
	// Inside a `.for` iteration, a body-local assignment defines under its
	// iteration-hygiene rename.
	const text =
		scope?.renames.get(assignment.identifier.text) ??
		assignment.identifier.text;
	const span: readonly [number, number] = [start, end];
	const definitionModule = origin ?? moduleId;

	// `.var name = expr`: a settable symbol. Defined in the table (define-once
	// per pass, kind "variable", value = the pass's last for tooling and
	// convergence) and written into the collect-time variable table, which
	// is what reads consult from here on. Any value, dictionaries included -
	// held whole, never lowered into entry symbols (they could go stale).
	// `.rtmark name [= expr]`: `name` is the run-time reading of the mark
	// (`["mark", key]`); its expression is folded into the record where
	// the statement is collected, not evaluated here.
	if (assignment.markToken) {
		const key = definitionModule + SEP + text;
		const prior = scopes.defineLocal(
			definitionModule,
			text,
			runtime(["mark", key]),
			"constant",
			span,
		);
		if (prior) {
			report(
				Codes.AlreadyDefined,
				`Symbol "${text}" is already defined`,
				span,
				definitionModule,
				{ notes: [noteAt("First defined here", prior, definitionModule)] },
			);
		}
		return;
	}
	if (assignment.varToken) {
		const value = evaluate(assignment.expression, env);
		const prior = scopes.defineLocal(
			definitionModule,
			text,
			value,
			"variable",
			span,
		);
		if (prior) {
			report(
				Codes.AlreadyDefined,
				`Symbol "${text}" is already defined`,
				span,
				definitionModule,
				{ notes: [noteAt("First defined here", prior, definitionModule)] },
			);
			return;
		}
		hooks?.defineVariable?.(definitionModule + SEP + text, value);
		return;
	}

	if (assignment.params) {
		// An expression macro: a function-valued symbol. Interned per definition
		// site so the value is identity-stable across passes (the fixpoint
		// compares by identity). The body's free names resolve in this module -
		// stamped tokens carry their own origins.
		let fn = functionValues.get(assignment);
		if (!fn) {
			fn = {
				type: "function",
				params: assignment.params.map((p) => p.nameToken.text),
				defaults: assignment.params.map((p) => p.defaultExpression),
				keywordOnly: assignment.params.map((p) => p.keywordOnly === true),
				spread: assignment.params.map((p) => p.spread === true),
				operand: assignment.params.map((p) => p.operandToken !== undefined),
				body: assignment.expression,
				...(assignment.params.some((p) => p.contract) && {
					contracts: assignment.params.map((p) =>
						p.contract
							? {
									expression: sugaredContract(p.contract, p),
									// A bare-name contract reports in its applied
									// form, like a macro's.
									text: p.contractText
										? p.contractText +
											(isBareNameContract(p.contract)
												? `(${p.nameToken.text})`
												: "")
										: undefined,
								}
							: undefined,
					),
				}),
				moduleId,
			};
			functionValues.set(assignment, fn);
		}
		checkAttributes(assignment, report, definitionModule); // none allowed
		// Params become table symbols under the function's name (like dict
		// entries), and body occurrences record as references - so rename,
		// find-references, and unused detection see them. Values stay
		// undefined: application binds eagerly through its own overlay.
		const paramNames = new Set(fn.params);
		for (const param of assignment.params) {
			scopes.defineLocal(
				definitionModule,
				text + SEP + param.nameToken.text,
				undefined,
				"parameter",
				[param.nameToken.start, param.nameToken.end],
			);
		}
		const recordParamRefs = (expression: Expression): void => {
			forEachIdentifier(expression, (token) => {
				if (paramNames.has(token.text) && token.origin === undefined) {
					scopes.recordReference(definitionModule, text + SEP + token.text, [
						token.start,
						token.end,
					]);
				}
			});
		};
		recordParamRefs(assignment.expression);
		// A contract reference is a use, `len: len <= .sizeof(dst)` uses both.
		for (const param of assignment.params) {
			if (param.contract) recordParamRefs(param.contract);
		}
		const prior = scopes.defineLocal(
			definitionModule,
			text,
			fn,
			"function",
			span,
		);
		if (prior) {
			report(
				Codes.AlreadyDefined,
				`Symbol "${text}" is already defined`,
				span,
				definitionModule,
				{ notes: [noteAt("First defined here", prior, definitionModule)] },
			);
		}
		return;
	}

	if (assignment.expression.type === "dict-literal") {
		const literal = assignment.expression;
		if (assignment.operatorToken.type === ":=") {
			report(
				Codes.DictionaryIsAValue,
				"A dictionary is a value, not an address - define it with `=`",
				[assignment.operatorToken.start, assignment.operatorToken.end],
				definitionModule,
			);
		}
		if (assignment.attributes.length) {
			const first = assignment.attributes[0]!;
			report(
				Codes.OnlyLabelsHaveAttributes,
				"Only labels have attributes - use `:=` for an address",
				first.key
					? [first.key.start, first.key.end]
					: getExpressionLocation(first.value),
				definitionModule,
			);
		}
		checkNoSelfReference(assignment.expression, text, report, definitionModule);
		const value = evaluate(assignment.expression, env);
		const prior = scopes.defineLocal(
			definitionModule,
			text,
			value,
			"namespace",
			span,
		);
		if (prior) {
			report(
				Codes.AlreadyDefined,
				`Symbol "${text}" is already defined`,
				span,
				definitionModule,
				{ notes: [noteAt("First defined here", prior, definitionModule)] },
			);
		} else {
			defineDictEntries(text, literal, value, definitionModule, scopes);
		}
		return;
	}

	let value = evaluate(assignment.expression, env);
	const kind = assignment.operatorToken.type === ":=" ? "label" : "constant";
	checkAttributes(assignment, report, definitionModule);
	if (assignment.operatorToken.type === ":=" && value !== undefined) {
		// `X := base, size: n` is sugar for `X = .addr(base, size: n)`:
		// an integer constructs (size defaults to 1), an address re-labels
		// with overrides. Anything else is a value and belongs to `=`.
		if (
			typeof value !== "bigint" &&
			!(typeof value === "object" && value.type === "address")
		) {
			report(
				Codes.LabelRequiresAddress,
				`\`:=\` defines an address - define ${aKind(value)} with \`=\``,
				getExpressionLocation(assignment.expression),
				definitionModule,
			);
			value = undefined;
		} else {
			// The tail is `.addr`'s parameter list (`size` positional, the
			// rest keyword-only), bound by the shared binder; shape errors are
			// `checkAttributes`' job, so a failed binding just leaves the
			// attributes unset here.
			const given = new Map<AddressAttributeKey, Expression>();
			const bound = bindAddressTail(assignment.attributes, () => {});
			if (bound) {
				for (const [key, expr] of bound) given.set(key, expr);
			}
			const attributes = evaluateAddressAttributes(
				given,
				env,
				definitionModule,
			);
			// Unresolved (settles later) or wrong-typed (reported): the label
			// defines as unresolved rather than with a lying attribute.
			if (attributes === undefined) value = undefined;
			else {
				value = constructAddress(
					value,
					attributes,
					"`:=`",
					getExpressionLocation(assignment.expression),
					env,
					definitionModule,
				);
			}
		}
	}
	const prior = scopes.defineLocal(definitionModule, text, value, kind, span);
	if (prior) {
		report(
			Codes.AlreadyDefined,
			`Symbol "${text}" is already defined`,
			span,
			definitionModule,
			{ notes: [noteAt("First defined here", prior, definitionModule)] },
		);
	}
}

// The attribute tail of a definition: only labels (`:=`) may carry a tail,
// its keys are the address constructor's keywords, and a key may be given
// once.
function checkAttributes(
	assignment: Assignment,
	report: Reporter,
	file: string,
): void {
	if (assignment.operatorToken.type !== ":=") {
		const first = assignment.attributes[0];
		if (first) {
			report(
				Codes.OnlyLabelsHaveAttributes,
				"Only labels have attributes - use `:=` for an address",
				first.key
					? [first.key.start, first.key.end]
					: getExpressionLocation(first.value),
				file,
			);
		}
		return;
	}
	bindAddressTail(assignment.attributes, (code, message, span) =>
		report(code, message, span, file),
	);
}

/** Bind a `:=` tail against `.addr`'s parameters (all but `base`): a
 * positional `size`, then keywords. Returns the given attributes by name. */
function bindAddressTail(
	attributes: readonly Attribute[],
	report: (
		code: string,
		message: string,
		span: readonly [number, number],
	) => void,
): Map<AddressAttributeKey, Expression> | undefined {
	const params = ADDRESS_ATTRIBUTE_PARAMS;
	const provided = bindArguments(
		params.map((p) => ({
			name: p.name,
			hasDefault: true,
			keywordOnly: p.keywordOnly === true,
		})),
		attributes.map((attribute) => ({
			value: attribute.value,
			name: attribute.key,
			span: attribute.key
				? ([attribute.key.start, attribute.key.end] as const)
				: getExpressionLocation(attribute.value),
		})),
		"The `:=` tail",
		[0, 0],
		report,
		undefined,
		isBlankArgument,
	);
	if (!provided) return undefined;
	const given = new Map<AddressAttributeKey, Expression>();
	params.forEach((param, i) => {
		const expr = provided[i];
		if (expr !== undefined) given.set(param.name as AddressAttributeKey, expr);
	});
	return given;
}

function isSegmentAttributeKey(key: string): key is SegmentAttributeKey {
	return (SEGMENT_ATTRIBUTES as readonly string[]).includes(key);
}

/** The keyword/mnemonic span of a layout-content statement, for reports. */
function contentKeywordSpan(content: StatementContent): [number, number] {
	switch (content.type) {
		case "instruction":
			return [content.mnemonic.start, content.mnemonic.end];
		case "byte":
			return [content.byteToken.start, content.byteToken.end];
		case "word":
			return [content.wordToken.start, content.wordToken.end];
		case "addr-data":
			return [content.keywordToken.start, content.keywordToken.end];
		case "res":
			return [content.resToken.start, content.resToken.end];
		default:
			return [0, 0];
	}
}
function contentKeywordOrigin(content: StatementContent): string | undefined {
	switch (content.type) {
		case "instruction":
			return content.mnemonic.origin;
		case "byte":
			return content.byteToken.origin;
		case "word":
			return content.wordToken.origin;
		case "addr-data":
			return content.keywordToken.origin;
		case "res":
			return content.resToken.origin;
		default:
			return undefined;
	}
}

/** Validate an attribute tail's keys against an allowed set: unknown keys
 * and repeats are reported (each once). */
/** An attribute tail (`:=`'s, `.define_segment`'s) checked by the shared
 * binder against the registry's keyword-only parameters: unknown and
 * duplicate keys report the way every other call does. */
function checkAttributeKeys(
	attributes: readonly Attribute[],
	allowed: readonly string[],
	report: Reporter,
	file: string,
): void {
	bindArguments(
		allowed.map((name) => ({ name, hasDefault: true, keywordOnly: true })),
		attributes.map((attribute) => ({
			value: attribute.value,
			name: attribute.key,
			span: attribute.key
				? ([attribute.key.start, attribute.key.end] as const)
				: getExpressionLocation(attribute.value),
		})),
		"The attribute tail",
		[0, 0],
		(code, message, span) => report(code, message, span, file),
	);
}

// `N = { A: N }` would nest one level deeper every pass, so a dictionary may
// not mention its own name as a bare value. Using it as the base of a path is
// fine, and genuinely useful: `N = { foo: 1, bar: N::foo + 1 }` reads a
// sibling entry, which the fixpoint settles like any other forward reference.
// Matching is by text alone, so a same-named symbol from another module can't
// be reached from inside a literal being bound to that name - an acceptable
// trade for a check that costs nothing.
function checkNoSelfReference(
	dict: DictLiteral,
	name: string,
	report: Reporter,
	file: string,
): void {
	const walk = (expr: Expression): void => {
		switch (expr.type) {
			case "identifier":
				if (expr.text === name) {
					report(
						Codes.SelfReferentialDict,
						`A dictionary cannot contain itself - "${name}" names the dictionary being defined (a path like \`${name}::key\` is fine)`,
						[expr.start, expr.end],
						file,
					);
				}
				return;
			case "member-expression": {
				// A path's root selects entries; it isn't a use of the whole value.
				let object: Expression = expr.object;
				while (object.type === "member-expression") object = object.object;
				if (object.type !== "identifier") walk(object);
				return;
			}
			case "grouped-expression":
			case "prefix-expression":
				walk(expr.expression);
				return;
			case "infix-expression":
				walk(expr.left);
				walk(expr.right);
				return;
			case "call-expression":
				walk(expr.callee);
				for (const argument of expr.args) walk(argument);
				return;
			case "dict-literal":
				for (const entry of expr.entries) walk(entry.value);
				return;
			default:
				return; // literals and `*`
		}
	};
	for (const entry of dict.entries) walk(entry.value);
}

/**
 * Collect a content statement (org/byte/word/instruction) into `output`,
 * returning the new running location counter.
 */
function collectContent(
	content: StatementContent,
	moduleId: string,
	scopes: Scopes,
	location: bigint,
	output: Segment,
	resSizes: Map<string, bigint>,
	report: Reporter,
	target: ResolvedTarget,
	hooks?: StackHooks,
	trail?: readonly ExpansionSite[],
	scope?: ForScope,
): bigint {
	const base = scopedEnv(
		moduleEnv(moduleId, scopes, location, report, target, hooks),
		scope,
	);
	const env = narratedEnv(base, trail, moduleId);

	switch (content.type) {
		case "org": {
			const value = evaluate(content.expression, env);
			if (value === undefined) return location; // keep; resolves later
			const addr =
				typeof value === "bigint"
					? value
					: typeof value === "object" && value.type === "address"
						? value.base
						: undefined;
			if (addr === undefined) {
				env.report(
					Codes.OrgRequiresNumber,
					"`.org` requires an address",
					getExpressionLocation(content.expression),
				);
				return location;
			}
			output.items.push({ kind: "org", addr });
			return addr;
		}

		case "byte":
		case "word": {
			const keyword =
				content.type === "byte" ? content.byteToken : content.wordToken;
			const size = content.type === "byte" ? 1 : 2;
			const bytes: number[] = [];
			for (const [expr] of content.list) emitData(expr, env, bytes, size);
			output.items.push({
				kind: "bytes",
				bytes,
				moduleId,
				span: [keyword.start, keyword.end],
				trail,
			});
			return location + BigInt(bytes.length);
		}

		case "addr-data": {
			const keyword = content.keywordToken;
			const bytes: number[] = [];
			for (const [expr] of content.list) {
				emitAddrData(expr, env, bytes, keyword.type);
			}
			output.items.push({
				kind: "bytes",
				bytes,
				moduleId,
				span: [keyword.start, keyword.end],
				trail,
			});
			return location + BigInt(bytes.length);
		}

		case "res": {
			// Deferred to render, where the count evaluates at the exact LC - a
			// collect-time count would bake the previous pass's segment base into
			// `*`-relative fills. Collect's running location advances by the
			// previous render's size (one pass of lag the fixpoint absorbs).
			const ordinal = output.items.filter((i) => i.kind === "res").length;
			output.items.push({
				kind: "res",
				expression: content.count,
				...(content.fill && { fill: content.fill }),
				moduleId,
				span: getExpressionLocation(content.count),
				reportFile: getExpressionOrigin(content.count) ?? moduleId,
				trail,
				// The count evaluates at render; it must see the settable
				// symbols as they are *here*.
				variables: hooks?.variables?.size
					? new Map(hooks.variables)
					: undefined,
			});
			return location + (resSizes.get(output.name + "\0" + ordinal) ?? 0n);
		}

		case "instruction": {
			// Multi-operand lists only occur on macro calls (gone by now) and on
			// misused real instructions - encode reports the arity error below.
			const expr = operandExpression(content.operands[0] ?? null);
			// The operand's splice chain narrates evaluation errors too (a
			// `#<in` on a spliced string fails in `evaluate`, not in encode),
			// so the hop notes point into the body that used the value.
			const splices = expr
				? (getExpressionAnchorToken(expr)?.substitutedAt ?? [])
				: [];
			const operandEnv = splices.length
				? narratedEnv(base, trail, moduleId, splices)
				: env;
			let value = expr ? evaluate(expr, operandEnv) : undefined;
			// A shaped operand's wrapped value obeys the shape's rules here as
			// everywhere an operand is made; a rejected one encodes as
			// unresolved (zeros) so the encoder adds nothing on top.
			const shape =
				content.operands[0] !== undefined
					? operandShape(content.operands[0])
					: null;
			if (
				shape !== null &&
				expr !== null &&
				!checkOperandValue(shape, value, expr, operandEnv)
			) {
				value = undefined;
			}
			// In a macro-expanded instruction (stamped mnemonic), an encode
			// error attributed elsewhere - typically to a spliced call-site
			// argument - gets `expansionNotes` narrating the expansion path.
			// A whole-instruction error (`options.instruction`) widens the
			// innermost note to start at the mnemonic - it's the other half
			// of what failed, and its token keeps its body coordinates.
			// A body-attributed error narrates too when the operand carries a
			// spliced argument anywhere - the failure then depends on the
			// call, and the reader needs to know which one.
			const expansion = content.mnemonic.origin;
			const bytes = encodeInstruction(content, value, {
				location,
				report: (code, message, span, file, options) => {
					const notes =
						expansion !== undefined && trail?.length
							? expansionNotes(
									trail,
									splices,
									span,
									file ?? moduleId,
									options?.instruction
										? { start: content.mnemonic.start, bodyFile: expansion }
										: undefined,
								)
							: [];
					// Through the *unwrapped* env: this reporter composes its
					// own notes (splice-precise, instruction-widened).
					base.report(
						code,
						message,
						span,
						file,
						notes.length || trail?.length ? { notes, trail } : undefined,
					);
				},
			});
			output.items.push({
				kind: "bytes",
				bytes,
				moduleId,
				span: [content.mnemonic.start, content.mnemonic.end],
			});
			return location + BigInt(bytes.length);
		}

		// Assignments, segment, and module directives are all handled in
		// `collect`; they never reach here.
		default:
			return location;
	}
}

function operandExpression(operand: Operand | null): Expression | null {
	if (operand === null) return null;
	if (operand.type === "accumulator-operand") return null;
	return operand.expression;
}

function emitData(
	expr: Expression,
	env: EvalEnv,
	output: number[],
	size: 1 | 2,
): void {
	const value = evaluate(expr, env);
	const span = getExpressionLocation(expr);
	const file = getExpressionOrigin(expr);

	if (value === undefined) {
		for (let i = 0; i < size; i++) output.push(0); // placeholder
		return;
	}

	// A list splats its elements at the data size - integers only, one level:
	// no sublists, no strings (a string element has no single obvious width,
	// and recursing would bury mistakes). The transparent `{}` emits nothing.
	if (typeof value === "object" && value.type === "list") {
		for (const element of value.entries) {
			if (element === undefined) {
				for (let i = 0; i < size; i++) output.push(0); // placeholder
				continue;
			}
			if (typeof element !== "bigint") {
				env.report(
					Codes.ListAsData,
					"A list in data may only contain integers, one level deep",
					span,
					file,
				);
				for (let i = 0; i < size; i++) output.push(0);
				continue;
			}
			emitScalar(element, env, output, size, span);
		}
		return;
	}
	if (
		typeof value === "object" &&
		value.type === "dict" &&
		value.entries.size === 0
	) {
		return; // the transparent empty: an empty list, zero bytes
	}

	// `.byte`/`.word` are integers-only: an address belongs in the address
	// emitters, or lowers a byte at a time.
	if (typeof value === "object" && value.type === "address") {
		env.report(
			Codes.AddressAsData,
			size === 2
				? "An address is not `.word` data - `.addr`/`.rtsaddr` emit addresses, `.int()` lowers"
				: "An address is not `.byte` data - `.zpaddr` emits zeropage addresses, `<`/`>` take bytes",
			span,
			file,
		);
		for (let i = 0; i < size; i++) output.push(0);
		return;
	}

	if (typeof value === "object") {
		const [code, message] =
			value.type === "dict"
				? ([
						Codes.DictionaryAsData,
						"A dictionary is not data - select an entry with `::`",
					] as const)
				: value.type === "operand"
					? ([
							Codes.OperandAsData,
							"An operand is not data - unwrap it with `.operand_value()`",
						] as const)
					: value.type === "null"
						? ([Codes.NullAsData, "`.null` is not data"] as const)
						: value.type === "runtime"
							? ([
									Codes.RuntimeOnlyTerm,
									"A run-time expression is not data - only `.rttrace`/`.rtassert` evaluate it",
								] as const)
							: value.type === "unique"
								? ([
										Codes.FunctionAsData,
										`A unique value is not data (\`.unique("${value.name}")\` is an identity, not a number)`,
									] as const)
								: ([
										Codes.FunctionAsData,
										"A function is not data - apply it with `(...)`",
									] as const);
		env.report(code, message, span);
		for (let i = 0; i < size; i++) output.push(0);
		return;
	}

	if (typeof value === "string") {
		if (size === 2) {
			env.report(
				Codes.StringInWord,
				"A string is not allowed in `.word`",
				span,
				file,
			);
			output.push(0, 0);
			return;
		}
		// The late lowering: a string travels and compares as host text and
		// becomes bytes only here, in the target's (or overridden) encoding.
		const { bytes, errors } = encodeText(
			value,
			(env.target ?? TARGETS.generic).encoding,
		);
		if (errors.length > 0) {
			for (const error of errors)
				env.report(Codes.EncodeError, error, span, file);
			return;
		}
		for (const byte of bytes) output.push(byte);
		return;
	}

	emitScalar(value, env, output, size, span);
}

/**
 * Emit one entry of an address-emitting data statement: `.addr` the two
 * bytes of an address, `.rtsaddr` of the address minus one (RTS pushes
 * return-minus-one, so dispatch tables pre-decrement), `.zpaddr` the one
 * byte of a zeropage address. Addresses only - plus untyped all-literal
 * expressions, which adopt, and lists of addresses, which splat one level
 * like `.byte`'s. An absolute/far-marked address in `.zpaddr` is as
 * unsatisfiable as it is in an indirect pointer.
 */
function emitAddrData(
	expr: Expression,
	env: EvalEnv,
	output: number[],
	keyword: "addr" | "zpaddr" | "rtsaddr",
): void {
	const size = keyword === "zpaddr" ? 1 : 2;
	const value = evaluate(expr, env);
	const span = getExpressionLocation(expr);
	const file = getExpressionOrigin(expr);
	if (value === undefined) {
		for (let i = 0; i < size; i++) output.push(0); // placeholder
		return;
	}
	const entries =
		typeof value === "object" && value.type === "list"
			? value.entries
			: typeof value === "object" &&
				  value.type === "dict" &&
				  value.entries.size === 0
				? []
				: [value];
	for (const element of entries) {
		if (element === undefined) {
			for (let i = 0; i < size; i++) output.push(0); // placeholder
			continue;
		}
		let base: bigint;
		let addrsize: 1 | 2 | 3 | null = null;
		if (typeof element === "object" && element.type === "address") {
			base = element.base;
			addrsize = element.addrsize;
		} else if (
			typeof element === "bigint" &&
			element === value &&
			allLiterals(expr)
		) {
			base = element; // untyped literal adopts
		} else {
			env.report(
				Codes.AddrRequiresAddress,
				`\`.${keyword}\` takes addresses, not ${aKind(element)}`,
				span,
				file,
			);
			for (let i = 0; i < size; i++) output.push(0);
			continue;
		}
		if (keyword === "zpaddr") {
			if (addrsize === 2 || addrsize === 3) {
				env.report(
					Codes.ForcedModeUnavailable,
					"`.zpaddr` emits a zeropage address - it cannot take one forced wider",
					span,
					file,
				);
				output.push(0);
				continue;
			}
			if (base < 0n || base > 0xffn) {
				env.report(
					Codes.AddressRange,
					"Address out of range - zeropage is $00-$FF",
					span,
					file,
				);
				output.push(0);
				continue;
			}
			output.push(Number(base & 0xffn));
			continue;
		}
		const emitted =
			keyword === "rtsaddr" ? (base - 1n + 0x10000n) % 0x10000n : base;
		if (emitted < 0n || emitted > 0xffffn) {
			env.report(
				Codes.AddressRange,
				"Address out of range - the address space is $0000-$FFFF",
				span,
				file,
			);
			output.push(0, 0);
			continue;
		}
		output.push(Number(emitted & 0xffn), Number((emitted >> 8n) & 0xffn));
	}
}

/** Emit one integer at the data size, range-checked. */
function emitScalar(
	value: bigint,
	env: EvalEnv,
	output: number[],
	size: 1 | 2,
	span: readonly [number, number],
): void {
	if (size === 1) {
		if (value < -128n || value > 255n)
			env.report(
				Codes.ByteOutOfRange,
				`Byte value out of range: ${value}`,
				span,
			);
		output.push(Number(value & 0xffn));
	} else {
		if (value < -32768n || value > 65535n)
			env.report(
				Codes.WordOutOfRange,
				`Word value out of range: ${value}`,
				span,
			);
		const word = Number(value & 0xffffn);
		output.push(word & 0xff, (word >> 8) & 0xff);
	}
}

/**
 * The post-convergence lints (warnings): a dead module whose root content
 * was not laid out; symbols and macros defined but never referenced (exports
 * count as used - they're API; `.ignore name` silences); imports nothing in
 * the importer touches (any reference into the module's exports, symbol or
 * macro, counts); and `.ignore`s naming a used or unknown symbol.
 */
function lint(
	modules: readonly LoadedModule[],
	scopes: Scopes,
	macroNav: MacroNav,
	liveness: Liveness,
	collected: CollectResult,
	loaded: readonly LoadedModule[],
	warn: (
		code: string,
		message: string,
		span: readonly [number, number],
		file: string,
		notes?: MessageNote[],
	) => void,
): void {
	const sources = new Map(loaded.map((m) => [m.id, m.sourceFile]));
	const spelled = (file: string, span: readonly [number, number]): string =>
		sources.get(file)?.source.slice(span[0], span[1]) ?? "";

	// Every referenced key (symbols and macros), from anywhere - evaluated
	// references (the converged pass's), plus *textual* ones the evaluation
	// never saw: inside never-expanded macro bodies and untaken `.if` arms.
	// A mention is a use for this lint's purpose (the pre-expansion source
	// is walked; names resolve structurally, hygiene renames don't apply).
	const referenced = new Set<string>();
	for (const list of scopes.references().values()) {
		for (const reference of list) referenced.add(reference.symbol);
	}
	for (const list of macroNav.references.values()) {
		for (const reference of list) referenced.add(reference.symbol);
	}
	const macroNames = new Map<string, string[]>(); // name -> definition keys
	for (const key of macroNav.definitions.keys()) {
		const name = key.slice(key.lastIndexOf(SEP) + 1);
		const list = macroNames.get(name);
		if (list) list.push(key);
		else macroNames.set(name, [key]);
	}
	// Textual mentions per module too, for the unused-import lint.
	const mentioned = new Map<string, Set<string>>();
	const mark = (module: string, key: string): void => {
		referenced.add(key);
		let set = mentioned.get(module);
		if (!set) {
			set = new Set();
			mentioned.set(module, set);
		}
		set.add(key);
	};
	// Macro-body locals are hygienic: their keys are per-expansion and the
	// textual walk can't resolve a body mention to them. Instead, a body's
	// definitions (labels, assignments) whose name is mentioned anywhere in
	// the body - untaken arms included - are used, by definition site.
	const bodyUsedSites = new Set<string>();
	const bodyStack: {
		names: Set<string>;
		definitions: { name: string; siteKey: string }[];
	}[] = [];
	const noteBodyDefinition = (module: string, token: Token<"identifier">) => {
		const top = bodyStack[bodyStack.length - 1];
		if (!top) return;
		const file = token.origin ?? module;
		top.definitions.push({
			name: token.text,
			siteKey: file + SEP + token.start + SEP + token.end,
		});
	};
	// Navigation for what evaluation never visits (a never-expanded macro
	// body, an untaken arm): a free name there records a reference where it
	// stands, resolved structurally - the same record an expansion would
	// make (spans dedup). Names bound by an enclosing body (params, labels,
	// assignments, loop variables) are hygienic and unresolvable by text, so
	// they are skipped; inside a `.scope` block nothing records (members
	// qualify). Liveness is settled by now, so recording pulls nothing.
	const shadow: Set<string>[] = [];
	let inScopeBlock = 0;
	const shadowed = (name: string): boolean =>
		shadow.some((names) => names.has(name));
	const recordPath = (
		module: string,
		root: Token<"identifier">,
		keys: readonly Token<"identifier">[],
	): void => {
		if (inScopeBlock || shadowed(root.text) || root.text === "_") return;
		const file = root.origin ?? module;
		let written = root.text;
		scopes.recordReference(file, written, [root.start, root.end]);
		for (const key of keys) {
			written += SEP + key.text;
			scopes.recordReference(file, written, [key.start, key.end]);
		}
	};
	const mentionExpression = (module: string, expr: Expression): void => {
		visitExpression(expr, (sub) => {
			if (sub.type === "identifier") {
				for (const body of bodyStack) body.names.add(sub.text);
				const key = scopes.resolutionTarget(module, sub.text);
				if (key !== undefined) mark(module, key);
				recordPath(module, sub, []);
			} else if (sub.type === "member-expression") {
				// A path: resolve it whole (`lib::X` marks the binding's target).
				const parts: Token<"identifier">[] = [];
				let object: Expression = sub;
				while (object.type === "member-expression") {
					parts.unshift(object.member);
					object = object.object;
				}
				if (object.type === "identifier") {
					const key = scopes.resolutionTarget(
						module,
						[object.text, ...parts.map((t) => t.text)].join(SEP),
					);
					if (key !== undefined) mark(module, key);
					recordPath(module, object, parts);
				}
			}
		});
	};
	// The names a body binds, for the shadow stack (pre-collected: a
	// forward reference inside the body must not record either).
	const boundIn = (statements: readonly Statement[], into: Set<string>) => {
		for (const statement of statements) {
			for (const label of statement.labels) into.add(label.identifier.text);
			const content = statement.content;
			if (!content) continue;
			switch (content.type) {
				case "assignment":
					into.add(content.identifier.text);
					break;
				case "if-block":
					for (const arm of content.arms) boundIn(arm.body, into);
					break;
				case "for-block":
					into.add(content.nameToken.text);
					boundIn(content.body, into);
					break;
				case "repeat-block":
					boundIn(content.body, into);
					break;
				case "scope-block":
					if (content.nameToken) into.add(content.nameToken.text);
					break;
				case "macro":
					into.add(content.nameToken.text);
					break;
				default:
					break;
			}
		}
	};
	const mentionStatements = (
		module: string,
		statements: readonly Statement[],
	): void => {
		for (const statement of statements) {
			for (const label of statement.labels) {
				noteBodyDefinition(module, label.identifier);
			}
			const content = statement.content;
			if (!content) continue;
			if (content.type === "assignment") {
				noteBodyDefinition(module, content.identifier);
				// An expression macro's params shadow within its body.
				if (content.params) {
					const params = new Set(content.params.map((p) => p.nameToken.text));
					shadow.push(params);
					for (const param of content.params) {
						if (param.contract) mentionExpression(module, param.contract);
					}
					visitContentExpressions(content, (e) => mentionExpression(module, e));
					shadow.pop();
					continue;
				}
			}
			switch (content.type) {
				case "macro": {
					const body: (typeof bodyStack)[number] = {
						names: new Set(),
						definitions: [],
					};
					bodyStack.push(body);
					const bound = new Set(content.params.map((p) => p.nameToken.text));
					boundIn(content.body, bound);
					shadow.push(bound);
					// The signature's contracts and defaults are body text too: a
					// predicate library used only there is used.
					for (const param of content.params) {
						if (param.contract) mentionExpression(module, param.contract);
						const fallback = param.defaultOperand;
						if (fallback && fallback.type !== "accumulator-operand") {
							mentionExpression(module, fallback.expression);
						}
					}
					mentionStatements(module, content.body);
					shadow.pop();
					bodyStack.pop();
					for (const definition of body.definitions) {
						if (body.names.has(definition.name)) {
							bodyUsedSites.add(definition.siteKey);
						}
					}
					break;
				}
				case "if-block":
					for (const arm of content.arms) {
						if (arm.condition) mentionExpression(module, arm.condition);
						mentionStatements(module, arm.body);
					}
					break;
				case "for-block":
				case "repeat-block": {
					const bound = new Set<string>();
					if (content.type === "for-block") {
						bound.add(content.nameToken.text);
						mentionExpression(module, content.iterable);
					} else {
						mentionExpression(module, content.count);
					}
					boundIn(content.body, bound);
					shadow.push(bound);
					mentionStatements(module, content.body);
					shadow.pop();
					break;
				}
				case "scope-block":
					inScopeBlock++;
					mentionStatements(module, content.body);
					inScopeBlock--;
					break;
				case "export":
					if (content.content) {
						mentionStatements(module, [
							{ ...statement, content: content.content },
						]);
					}
					break;
				case "ignore":
					break; // the silencer is not a use
				case "set":
					mentionExpression(module, content.identifier);
					mentionExpression(module, content.expression);
					break;
				case "instruction": {
					// A macro call by name (any definition of that name counts -
					// re-exports make the exact one hard to pin, and this only
					// ever silences).
					for (const key of macroNames.get(content.mnemonic.text) ?? []) {
						mark(module, key);
					}
					// A namespaced call (`ns::m` - the mnemonic is the root, the
					// members the path): the binding's module exports the macro
					// - what the unused-import lint looks for.
					const last = content.memberTokens?.at(-1);
					if (last) {
						const record = loaded
							.find((m) => m.id === module)
							?.imports.find((r) => r.binding === content.mnemonic.text);
						if (record) mark(module, macroKey(record.id, last.text));
					}
					visitContentExpressions(content, (e) => mentionExpression(module, e));
					break;
				}
				default:
					visitContentExpressions(content, (e) => mentionExpression(module, e));
			}
		}
	};
	for (const module of loaded) mentionStatements(module.id, module.statements);
	// A stripped test block's mentions count too: a library's tests are its
	// imports' and macros' legitimate users. Walked like a body - what the
	// block itself binds is gone with it and must not record.
	for (const module of loaded) {
		for (const content of module.testContent ?? []) {
			// A mock's body is another module's text - its names resolve
			// there, not here.
			if (content.type === "mock-directive" || content.type === "mock-block") {
				continue;
			}
			const bound = new Set<string>();
			boundIn(content.body, bound);
			shadow.push(bound);
			mentionStatements(module.id, content.body);
			shadow.pop();
		}
	}
	const isIgnored = (module: string, name: string): boolean =>
		collected.ignored.get(module)?.has(name) ?? false;
	const usedIgnores = new Set<string>(); // module SEP name

	// Unused symbols and macros. Hygiene gives per-expansion copies of a
	// body definition distinct keys at one site: warn only if *every* copy
	// is unused, once, at the site.
	const sites = new Map<
		string,
		{
			file: string;
			span: readonly [number, number];
			used: boolean;
			name: string;
			module: string;
			kind: string;
		}
	>();
	const bindings = new Map<string, Set<string>>();
	for (const module of modules) {
		bindings.set(
			module.id,
			new Set(
				module.imports.flatMap((r) => (r.binding === null ? [] : [r.binding])),
			),
		);
	}
	// Unused parameters (statement and expression macros): a leading `_`
	// marks one deliberately unused; `.out` params are the caller's to use.
	const parameterSites: {
		file: string;
		span: readonly [number, number];
		name: string;
		owner: string;
	}[] = [];
	const considerParameter = (key: string, definition: Definition): void => {
		if (referenced.has(key)) return;
		const name = key.slice(key.lastIndexOf(SEP) + 1);
		if (name.startsWith("_")) return;
		const owner = key.slice(0, key.lastIndexOf(SEP));
		const ownerName = owner.slice(owner.lastIndexOf(SEP) + 1);
		const text = sources.get(definition.file)?.source ?? "";
		if (/\.out\s*$/i.test(text.slice(0, definition.start))) return;
		parameterSites.push({
			file: definition.file,
			span: [definition.start, definition.end],
			name,
			owner: ownerName,
		});
	};
	const consider = (
		key: string,
		definition: Definition,
		macro: boolean,
	): void => {
		if (definition.kind === "parameter") {
			considerParameter(key, definition);
			return;
		}
		if (definition.kind === "module") return;
		const module = key.slice(0, key.indexOf(SEP));
		const name = macro
			? key.slice(module.length + 2)
			: key.slice(module.length + 1);
		if (!macro && name.includes(SEP)) return; // a dictionary entry
		if (!macro && bindings.get(module)?.has(name)) return; // the import lint's
		if (name.startsWith(":")) return; // an anonymous label
		if (name.startsWith("_@")) return; // a discarded `.out` (`_`)
		const exported = macro
			? (macroNav.exports.get(module)?.has(name) ?? false)
			: scopes.isExported(module, name);
		const siteKey =
			definition.file + SEP + definition.start + SEP + definition.end;
		const used = referenced.has(key) || exported || bodyUsedSites.has(siteKey);
		if (isIgnored(module, name)) {
			if (used) usedIgnores.add(module + SEP + name);
			return;
		}
		const site = sites.get(siteKey);
		if (site) site.used ||= used;
		else {
			sites.set(siteKey, {
				file: definition.file,
				span: [definition.start, definition.end],
				used,
				name,
				module,
				kind: macro ? "macro" : definition.kind,
			});
		}
	};
	for (const [key, definition] of scopes.definitions()) {
		if (definition.kind === "sentinel") continue;
		consider(key, definition, false);
	}
	for (const [key, definition] of macroNav.definitions)
		consider(key, definition, true);
	for (const site of parameterSites) {
		warn(
			Codes.UnusedParameter,
			`Parameter "${site.name}" of "${site.owner}" is never used - name it \`_${site.name}\` to keep it`,
			site.span,
			site.file,
		);
	}
	for (const site of sites.values()) {
		if (site.used) continue;
		const display = spelled(site.file, site.span) || site.name;
		warn(
			Codes.UnusedSymbol,
			`${site.kind === "macro" ? "Macro" : site.kind === "label" ? "Label" : "Symbol"} "${display}" is never used - \`.ignore ${display}\` silences this`,
			site.span,
			site.file,
		);
	}

	// Unused imports: nothing in the importer resolved into the module's
	// exports (symbols or macros).
	for (const module of modules) {
		const own = new Set<string>(mentioned.get(module.id));
		for (const reference of scopes.references().get(module.id) ?? [])
			own.add(reference.symbol);
		for (const reference of macroNav.references.get(module.id) ?? [])
			own.add(reference.symbol);
		for (const record of module.imports) {
			if (record.reexport) continue; // exists to re-export
			// A module with root content is used by being imported.
			if (collected.rootsWithContent.has(record.id)) continue;
			if (record.binding !== null && isIgnored(module.id, record.binding)) {
				usedIgnores.add(module.id + SEP + record.binding); // (an ignore of a binding is never "of a used" - it earns its keep by existing)
				continue;
			}
			// A destructuring import reports per name - the pattern is a
			// manifest, so an unused entry is the actionable thing.
			if (record.only) {
				for (const [local, exported] of record.only) {
					if (isIgnored(module.id, local)) {
						usedIgnores.add(module.id + SEP + local);
						continue;
					}
					if (
						own.has(scopes.exportKeyOf(record.id, exported)) ||
						own.has(macroKey(record.id, exported))
					) {
						continue;
					}
					warn(
						Codes.UnusedImport,
						`Import "${local}" is never used - \`.ignore ${local}\` silences this`,
						record.onlySpans?.get(local) ?? record.span,
						module.id,
					);
				}
				continue;
			}
			let used = false;
			for (const key of scopes.exportKeys(record.id)) {
				if (own.has(key)) {
					used = true;
					break;
				}
			}
			if (!used) {
				for (const name of macroNav.exports.get(record.id) ?? []) {
					if (own.has(macroKey(record.id, name))) {
						used = true;
						break;
					}
				}
			}
			if (used) continue;
			warn(
				Codes.UnusedImport,
				record.binding !== null
					? `Import "${record.binding}" is never used - \`.ignore ${record.binding}\` silences this`
					: "Nothing from this import is used",
				record.span,
				module.id,
			);
		}
	}

	// `.ignore`s that name a used symbol, or nothing at all.
	for (const [module, names] of collected.ignored) {
		for (const [name, site] of names) {
			if (usedIgnores.has(module + SEP + name)) {
				const bindingIgnore = modules
					.find((m) => m.id === module)
					?.imports.some((r) => r.binding === name);
				if (bindingIgnore) continue;
				warn(
					Codes.IgnoreOfUsed,
					`"${name}" is used - the \`.ignore\` is unnecessary`,
					site.span,
					site.moduleId,
				);
				continue;
			}
			const known =
				scopes.isDefined(module, name) ||
				macroNav.definitions.has(macroKey(module, name)) ||
				modules
					.find((m) => m.id === module)
					?.imports.some((r) => r.binding === name);
			if (!known) {
				warn(
					Codes.IgnoreOfUnknown,
					`\`.ignore ${name}\` names nothing defined in this module`,
					site.span,
					site.moduleId,
				);
			}
		}
	}
}

/** The first of the ascending `breaks` at or after `offset`, else `length`. */
function lineEnd(
	breaks: readonly number[],
	offset: number,
	length: number,
): number {
	let low = 0;
	let high = breaks.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (breaks[mid]! < offset) low = mid + 1;
		else high = mid;
	}
	return breaks[low] ?? length;
}
