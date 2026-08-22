import { Codes } from "./codes.ts";
import {
	getExpressionLocation,
	parse,
	type Attribute,
	type Expression,
	type FunctionParam,
	type Message,
	type MessageNote,
	type Statement,
	type TestContent,
} from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import { decodeStringLiteral } from "./value.ts";

/**
 * An instance's segment map: every segment name the instance's text (and
 * its imports') uses is looked up here at collect. Sorted-key canonical
 * string form is the identity component (see `instanceId`).
 */
export type SegmentMap = ReadonlyMap<string, string>;

/** The instance id of `path` under `map`: the path itself for the plain
 * instance, `path NUL canonical-map` for a mapped one. */
export function instanceId(path: string, map: SegmentMap | undefined): string {
	if (!map || map.size === 0) return path;
	const canonical = [...map.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${k}=${v}`)
		.join(",");
	return `${path}\0${canonical}`;
}

/**
 * How the assembler reaches modules. `resolve` turns an `.import` specifier
 * into a canonical id (relative to the importing module); `read` returns a
 * module's source. Both may throw - the loader turns that into a diagnostic.
 * `shortName`, when provided, gives a module's display name for formatted
 * diagnostics (e.g. a cwd-relative path); ids stay canonical everywhere else.
 */
export interface Host {
	resolve(specifier: string, fromId: string): string | Promise<string>;
	read(id: string): string | Promise<string>;
	shortName?(id: string): string;
}

/** One resolved `.import`: `binding` is the namespace name, or null for a
 * splat import. */
export interface ImportRecord {
	id: string;
	binding: string | null;
	/** `.import "m" { a, b: c }` - a filtered splat: local name -> the
	 * export it names. Only these names enter the scope (in every namespace:
	 * a name that is both a macro and a symbol brings both). */
	only?: ReadonlyMap<string, string>;
	/** The pattern's name spans, for diagnostics (local name -> span). */
	onlySpans?: ReadonlyMap<string, readonly [number, number]>;
	/** The specifier string token's span, in the importing module's source. */
	span: readonly [number, number];
	/** A barrel re-export (`.export .import "x"`): the import is a normal
	 * splat, and every export of the imported module joins this module's
	 * export set - symbols and macros both, transitively. */
	reexport?: boolean;
}

/** One splat-imported module, with its name filter (if it has one). */
export interface SplatEntry {
	id: string;
	/** Local name -> the export it names; absent = every export, as written. */
	only?: ReadonlyMap<string, string>;
}

/** The splat entries of a module's imports, in source order. */
export function splatEntries(module: {
	imports: readonly ImportRecord[];
}): SplatEntry[] {
	return module.imports
		.filter((record) => record.binding === null)
		.map((record) => ({
			id: record.id,
			...(record.only && { only: record.only }),
		}));
}

/**
 * The name a splat entry supplies for `root` - `root` itself for an
 * unfiltered splat, the export the pattern named for a filtered one, and
 * undefined when the filter does not carry the name at all.
 */
export function splatName(entry: SplatEntry, root: string): string | undefined {
	return entry.only ? entry.only.get(root) : root;
}

export interface LoadedModule {
	/** The instance id: the file path, or path + segment map for a mapped
	 * instance (see `instanceId`). Symbol keys and internal bookkeeping use
	 * it; `path` is what tooling shows. */
	id: string;
	/** The source file's canonical path. */
	path: string;
	sourceFile: SourceFile;
	statements: Statement[];
	/** Test-only content stripped from `statements` (see testing.ts):
	 * `.test`, `.fixture`, `.setup`/`.teardown`, `.mock` - kept for the
	 * unused lints, which count their mentions as uses. */
	testContent?: TestContent[];
	/** The parser's logical line breaks (see `ParsedModule.lineBreaks`). */
	lineBreaks: readonly number[];
	/** This module's resolved imports, in source order. */
	imports: ImportRecord[];
	/** The instance's segment map (undefined for the plain instance): the
	 * lexical `.segment_map` in the text applies first, then this. */
	segmentMap?: SegmentMap;
	/** Where the (first) `.import` of this instance is, for summarizing
	 * diagnostics; the entry has none. */
	importedAt?: { span: readonly [number, number]; importerId: string };
}

/**
 * What the load-time evaluator can see: the modules loaded so far, and the
 * importer's imports processed so far (an import's `segment_map:` may apply
 * expression macros of modules imported *earlier* in the same file).
 */
interface StaticContext {
	loaded: ReadonlyMap<string, LoadedModule>;
	/** The importing module: its own statements, and its imports so far. */
	moduleId: string;
	statements: readonly Statement[];
	imports: readonly ImportRecord[];
}

/**
 * Evaluate an import's `segment_map:` statically: it is module identity,
 * decided at load, before anything is assembled - so it is evaluated by a
 * small load-time evaluator over literals: string, integer, and dictionary
 * literals, `+` (concatenation, dictionary merge), and applications of
 * expression macros whose bodies are the same - defined in the importing
 * module or in a module it imported earlier (`xex_segments("INIT_")`).
 * Returns undefined (having reported) when it isn't.
 */
function staticSegmentMap(
	attributes: readonly Attribute[],
	diagnostics: Message[],
	context: StaticContext,
): { map: SegmentMap | undefined; ok: boolean } {
	const moduleId = context.moduleId;
	let map: Map<string, string> | undefined;
	let ok = true;
	for (const attribute of attributes) {
		const key = attribute.key;
		if (key === undefined) {
			report(
				diagnostics,
				Codes.UnknownAttributeKey,
				getExpressionLocation(attribute.value),
				'`.import` takes keyword attributes only - "segment_map"',
				moduleId,
			);
			ok = false;
			continue;
		}
		if (key.text !== "segment_map") {
			report(
				diagnostics,
				Codes.UnknownAttributeKey,
				[key.start, key.end],
				`Unknown import attribute "${key.text}" - "segment_map"`,
				moduleId,
			);
			ok = false;
			continue;
		}
		if (map) {
			report(
				diagnostics,
				Codes.SizeAlreadySet,
				[key.start, key.end],
				'Attribute "segment_map" is already set',
				moduleId,
			);
			ok = false;
			continue;
		}
		const value = staticValue(attribute.value, new Map(), context, 0);
		if (
			typeof value === "object" &&
			value !== null &&
			"undefined" in value &&
			value.undefined
		) {
			// Nothing defines the name: the ordinary undefined-symbol report
			// (the expression is never evaluated by the assembler proper, so
			// nothing else would say so).
			report(
				diagnostics,
				Codes.UndefinedSymbol,
				value.undefined.span,
				`Undefined symbol "${value.undefined.name}"`,
				moduleId,
			);
			ok = false;
			continue;
		}
		const literal =
			typeof value === "object" && value !== null && !("reason" in value)
				? stringDict(value)
				: undefined;
		if (!literal) {
			const reason =
				typeof value === "object" && value !== null && "reason" in value
					? ` (${value.reason})`
					: typeof value === "object" && value !== null
						? " (an entry is not a string)"
						: "";
			report(
				diagnostics,
				Codes.SegmentMapType,
				getExpressionLocation(attribute.value),
				`An import's \`segment_map:\` is module identity, decided at load - it must be a dictionary of strings built from literals and expression macros of earlier imports${reason}`,
				moduleId,
			);
			ok = false;
			continue;
		}
		map = literal;
	}
	return { map, ok };
}

/** A load-time value: string, integer, dictionary - or why there isn't
 * one. `undefined` names a symbol nothing defines at all (reported as an
 * undefined symbol, like anywhere else); `reason` says what the load-time
 * evaluator can't do with something that does exist. */
type StaticValue = string | bigint | Map<string, StaticValue> | StaticFailure;

interface StaticFailure {
	reason: string;
	undefined?: { name: string; span: readonly [number, number] };
}

function stringDict(
	value: Map<string, StaticValue>,
): Map<string, string> | undefined {
	const out = new Map<string, string>();
	for (const [k, v] of value) {
		if (typeof v !== "string") return undefined;
		out.set(k, v);
	}
	return out;
}

const MAX_STATIC_DEPTH = 32;

function staticValue(
	expr: Expression,
	bindings: ReadonlyMap<string, StaticValue>,
	context: StaticContext,
	depth: number,
): StaticValue {
	if (depth > MAX_STATIC_DEPTH)
		return { reason: "expression macros nest too deeply" };
	switch (expr.type) {
		case "grouped-expression":
			return staticValue(expr.expression, bindings, context, depth);
		case "string":
			return decodeStringLiteral(expr.text, () => {});
		case "decimal":
			return BigInt(expr.text.replace(/_/g, ""));
		case "hexadecimal":
			return BigInt("0x" + expr.text.slice(1).replace(/_/g, ""));
		case "binary":
			return BigInt("0b" + expr.text.slice(1).replace(/_/g, ""));
		case "dict-literal": {
			const out = new Map<string, StaticValue>();
			for (const entry of expr.entries) {
				const value = staticValue(entry.value, bindings, context, depth);
				if (typeof value === "object" && "reason" in value) return value;
				out.set(entry.key.text, value);
			}
			return out;
		}
		case "identifier": {
			const bound = bindings.get(expr.text);
			if (bound !== undefined) return bound;
			if (!nameDefined(context, expr.text, new Set())) {
				return {
					reason: `"${expr.text}" is undefined`,
					undefined: { name: expr.text, span: [expr.start, expr.end] },
				};
			}
			return { reason: `"${expr.text}" is not a parameter or literal` };
		}
		case "infix-expression": {
			if (expr.operator.type !== "+") {
				return {
					reason: `operator "${expr.operator.type}" is not available at load`,
				};
			}
			const left = staticValue(expr.left, bindings, context, depth);
			if (typeof left === "object" && "reason" in left) return left;
			const right = staticValue(expr.right, bindings, context, depth);
			if (typeof right === "object" && "reason" in right) return right;
			if (typeof left === "string" && typeof right === "string") {
				return left + right;
			}
			if (typeof left === "bigint" && typeof right === "bigint") {
				return left + right;
			}
			if (left instanceof Map && right instanceof Map) {
				return new Map([...left, ...right]);
			}
			return {
				reason:
					"`+` at load only concatenates strings, adds integers, or merges dictionaries",
			};
		}
		case "call-expression": {
			const target = staticCallee(expr.callee, context);
			if ("reason" in target) return target;
			const { params, body, defining } = target;
			const required = params.filter((p) => !p.defaultExpression).length;
			if (expr.args.length < required || expr.args.length > params.length) {
				return { reason: `wrong number of arguments for the expression macro` };
			}
			const inner = new Map<string, StaticValue>();
			for (const [i, param] of params.entries()) {
				const arg = expr.args[i];
				const value = arg
					? staticValue(arg, bindings, context, depth)
					: staticValue(param.defaultExpression!, inner, defining, depth + 1);
				if (typeof value === "object" && "reason" in value) return value;
				inner.set(param.nameToken.text, value);
			}
			return staticValue(body, inner, defining, depth + 1);
		}
		default:
			return {
				reason:
					"only literals, `+`, and expression-macro applications are available at load",
			};
	}
}

interface StaticMacro {
	params: readonly FunctionParam[];
	body: Expression;
	/** The defining module's context: its body's names resolve there. */
	defining: StaticContext;
}

/** Resolve a callee to an expression macro: a bare name defined in the
 * importing module or exported by an earlier splat import; `ns::name` for
 * a bound one. */
function staticCallee(
	callee: Expression,
	context: StaticContext,
): StaticMacro | StaticFailure {
	if (callee.type === "identifier") {
		const found = findMacro(context, callee.text, new Set());
		if (found) return found;
		if (!nameDefined(context, callee.text, new Set())) {
			return {
				reason: `"${callee.text}" is undefined`,
				undefined: {
					name: callee.text,
					span: [callee.start, callee.end],
				},
			};
		}
		return {
			reason: `"${callee.text}" is not an expression macro of this module or an earlier import`,
		};
	}
	if (
		callee.type === "member-expression" &&
		callee.object.type === "identifier"
	) {
		const binding = callee.object.text;
		const record = context.imports.find((r) => r.binding === binding);
		const module = record && context.loaded.get(record.id);
		if (!module) {
			return { reason: `"${binding}" is not an earlier namespace import` };
		}
		return (
			findMacro(
				moduleContext(module, context.loaded),
				callee.member.text,
				new Set(),
				true,
			) ?? {
				reason: `"${binding}::${callee.member.text}" is not an exported expression macro`,
			}
		);
	}
	return { reason: "the callee is not an expression macro name" };
}

function moduleContext(
	module: LoadedModule,
	loaded: ReadonlyMap<string, LoadedModule>,
): StaticContext {
	return {
		loaded,
		moduleId: module.id,
		statements: module.statements,
		imports: module.imports,
	};
}

/** Whether anything at all defines `name` in `context` - a label, symbol,
 * macro, or import binding of the module, or an export of an earlier import
 * (approximate: textual, ignoring `.if` arms and scopes). */
function nameDefined(
	context: StaticContext,
	name: string,
	seen: Set<string>,
): boolean {
	if (seen.has(context.moduleId)) return false;
	seen.add(context.moduleId);
	const defines = (statements: readonly Statement[]): boolean => {
		for (const statement of statements) {
			if (statement.labels.some((l) => l.identifier.text === name)) return true;
			const content = statement.content;
			if (!content) continue;
			const inner = content.type === "export" ? content.content : content;
			if (content.type === "export" && content.nameToken?.text === name)
				return true;
			if (inner?.type === "assignment" && inner.identifier.text === name)
				return true;
			if (inner?.type === "macro" && inner.nameToken.text === name) return true;
			if (
				inner?.type === "if-block" &&
				inner.arms.some((arm) => defines(arm.body))
			)
				return true;
		}
		return false;
	};
	if (defines(context.statements)) return true;
	for (const record of context.imports) {
		if (record.binding === name) return true;
		if (record.binding !== null && !record.reexport) continue;
		const module = context.loaded.get(record.id);
		if (
			module &&
			nameDefined(moduleContext(module, context.loaded), name, seen)
		)
			return true;
	}
	return false;
}

/** An expression macro `name` visible in `context`: defined locally (only
 * exported ones when `exportedOnly`), else exported by a splat import
 * (barrel re-exports followed). */
function findMacro(
	context: StaticContext,
	name: string,
	seen: Set<string>,
	exportedOnly = false,
): StaticMacro | undefined {
	if (seen.has(context.moduleId)) return undefined;
	seen.add(context.moduleId);
	const exportedNames = new Set<string>();
	let local: StaticMacro | undefined;
	let localExported = false;
	for (const statement of context.statements) {
		const content = statement.content;
		if (!content) continue;
		const isExport = content.type === "export";
		const inner = isExport ? content.content : content;
		if (isExport && content.nameToken)
			exportedNames.add(content.nameToken.text);
		if (
			inner?.type === "assignment" &&
			inner.params !== null &&
			inner.identifier.text === name
		) {
			local = {
				params: inner.params,
				body: inner.expression,
				defining: context,
			};
			localExported = isExport;
		}
	}
	if (local && (!exportedOnly || localExported || exportedNames.has(name))) {
		return local;
	}
	for (const record of context.imports) {
		if (record.binding !== null && !record.reexport) continue;
		if (exportedOnly && !record.reexport) continue;
		const module = context.loaded.get(record.id);
		if (!module) continue;
		const found = findMacro(
			moduleContext(module, context.loaded),
			name,
			seen,
			true,
		);
		if (found) return found;
	}
	return undefined;
}

/** Outer-after-inner map composition: an instance's own import with map
 * `inner` sees its names through `inner`, then through the instance's
 * `outer`. Names `outer` lacks pass through unmapped (and will be reported
 * where they're used, by the completeness rule). */
function composeMaps(
	outer: SegmentMap | undefined,
	inner: SegmentMap | undefined,
): SegmentMap | undefined {
	if (!outer) return inner;
	if (!inner) return outer;
	const out = new Map<string, string>();
	for (const [k, v] of inner) out.set(k, outer.get(v) ?? v);
	// Names not mentioned by the inner map still meet the outer one.
	for (const [k, v] of outer) if (!out.has(k)) out.set(k, v);
	return out;
}

/**
 * Load the entry module and its `.import` closure, deduped by canonical id
 * (each module loads once, even in diamonds), returned in dependency order -
 * imports before importers. Import cycles are reported, not followed.
 */
export async function loadModules(
	entryId: string,
	host: Host,
	diagnostics: Message[],
): Promise<LoadedModule[]> {
	const loaded = new Map<string, LoadedModule>();
	const onStack = new Set<string>();
	// The in-progress import chain, for cycle notes: where each module on the
	// stack was imported from (the entry module has no import site).
	const stack: Array<{
		id: string;
		span?: readonly [number, number];
		importerId?: string;
	}> = [];
	const order: LoadedModule[] = [];

	const load = async (
		path: string,
		map: SegmentMap | undefined,
		importedAt?: readonly [number, number],
		importerId?: string,
	): Promise<void> => {
		const id = instanceId(path, map);
		if (loaded.has(id)) return; // already loaded (dedup on the instance)
		if (onStack.has(id)) {
			const cycle = stack.slice(stack.findIndex((entry) => entry.id === id));
			const notes: MessageNote[] = [];
			for (const entry of cycle) {
				if (entry.span && entry.importerId !== undefined) {
					notes.push({
						message: `While importing "${entry.id}"`,
						start: entry.span[0],
						end: entry.span[1],
						file: entry.importerId,
					});
				}
			}
			report(
				diagnostics,
				Codes.ImportCycle,
				importedAt,
				`Import cycle through "${id}"`,
				importerId,
				notes,
			);
			return;
		}
		onStack.add(id);
		stack.push({ id, span: importedAt, importerId });

		let source: string | undefined;
		try {
			source = await host.read(path);
		} catch {
			report(
				diagnostics,
				Codes.ModuleReadFailed,
				importedAt,
				`Cannot read module "${path}"`,
				importerId,
			);
		}

		if (source !== undefined) {
			const sourceFile = new SourceFile(
				path,
				source,
				host.shortName?.(path) ?? path,
			);
			const { module, errors, lineBreaks } = parse(sourceFile);
			for (const error of errors) error.file = id;
			diagnostics.push(...errors);

			const imports: ImportRecord[] = [];
			for (const statement of module.statements) {
				const importContent =
					statement.content?.type === "import"
						? statement.content
						: statement.content?.type === "export" &&
							  statement.content.content?.type === "import"
							? statement.content.content
							: undefined;
				if (importContent) {
					const { specToken, binding } = importContent;
					const only = importContent.names
						? new Map(
								importContent.names.map((n) => [
									(n.localToken ?? n.nameToken).text,
									n.nameToken.text,
								]),
							)
						: undefined;
					const onlySpans = importContent.names
						? new Map(
								importContent.names.map((n) => [
									(n.localToken ?? n.nameToken).text,
									[n.nameToken.start, n.nameToken.end] as const,
								]),
							)
						: undefined;
					const reexport = statement.content?.type === "export";
					const span: readonly [number, number] = [
						specToken.start,
						specToken.end,
					];
					const specifier = decodeStringLiteral(specToken.text, () => {});
					const { map: innerMap, ok } = staticSegmentMap(
						importContent.attributes,
						diagnostics,
						{ loaded, moduleId: id, statements: module.statements, imports },
					);
					if (!ok) continue;
					const depMap = composeMaps(map, innerMap);
					let depPath: string | undefined;
					try {
						depPath = await host.resolve(specifier, path);
					} catch (error) {
						// The host's message carries the useful part - which
						// paths were searched, or the missing extension.
						const detail =
							error instanceof Error && error.message
								? ` - ${error.message}`
								: "";
						report(
							diagnostics,
							Codes.ModuleResolveFailed,
							span,
							`Cannot resolve module "${specifier}"${detail}`,
							id,
						);
					}
					if (depPath !== undefined) {
						const depId = instanceId(depPath, depMap);
						imports.push({
							id: depId,
							binding: binding?.text ?? null,
							span,
							...(only && { only, onlySpans }),
							...(reexport && { reexport }),
						});
						await load(depPath, depMap, span, id);
					}
				}
			}

			loaded.set(id, {
				id,
				path,
				sourceFile,
				statements: module.statements,
				lineBreaks,
				imports,
				...(map && { segmentMap: map }),
				...(importedAt !== undefined &&
					importerId !== undefined && {
						importedAt: { span: importedAt, importerId },
					}),
			});
			order.push(loaded.get(id)!);
		}

		onStack.delete(id);
		stack.pop();
	};

	await load(entryId, undefined);
	return order;
}

function report(
	diagnostics: Message[],
	code: string,
	span: readonly [number, number] | undefined,
	message: string,
	file?: string,
	notes?: MessageNote[],
): void {
	const [start, end] = span ?? [0, 0];
	diagnostics.push({ type: "error", code, start, end, message, file, notes });
}
