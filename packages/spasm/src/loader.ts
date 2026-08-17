import { Codes } from "./codes.ts";
import {
	parse,
	type Attribute,
	type Expression,
	type Message,
	type MessageNote,
	type Statement,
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
	/** The specifier string token's span, in the importing module's source. */
	span: readonly [number, number];
	/** A barrel re-export (`.export .import "x"`): the import is a normal
	 * splat, and every export of the imported module joins this module's
	 * export set - symbols and macros both, transitively. */
	reexport?: boolean;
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
 * Evaluate an import's `segment_map:` statically: it is module identity,
 * decided at load, so it must be a literal dictionary of string literals.
 * Returns undefined (having reported) when it isn't.
 */
function staticSegmentMap(
	attributes: readonly Attribute[],
	diagnostics: Message[],
	moduleId: string,
): { map: SegmentMap | undefined; ok: boolean } {
	let map: Map<string, string> | undefined;
	let ok = true;
	for (const attribute of attributes) {
		const key = attribute.key;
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
		const literal = literalStringDict(attribute.value);
		if (!literal) {
			report(
				diagnostics,
				Codes.SegmentMapType,
				expressionSpan(attribute.value),
				"An import's `segment_map:` is module identity, decided at load - it must be a literal dictionary of string literals",
				moduleId,
			);
			ok = false;
			continue;
		}
		map = literal;
	}
	return { map, ok };
}

function expressionSpan(expr: Expression): readonly [number, number] {
	// Enough for the attribute value: a dict literal spans its braces; a
	// token its own extent; anything else falls back to its first token.
	if (expr.type === "dict-literal") {
		return [expr.openingBraceToken.start, expr.closingBraceToken.end];
	}
	if ("start" in expr && "end" in expr) return [expr.start, expr.end];
	return [0, 0];
}

function literalStringDict(expr: Expression): Map<string, string> | undefined {
	while (expr.type === "grouped-expression") expr = expr.expression;
	if (expr.type !== "dict-literal") return undefined;
	const map = new Map<string, string>();
	for (const entry of expr.entries) {
		let value = entry.value;
		while (value.type === "grouped-expression") value = value.expression;
		if (value.type !== "string") return undefined;
		map.set(
			entry.key.text,
			decodeStringLiteral(value.text, () => {}),
		);
	}
	return map;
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
			const { module, errors } = parse(sourceFile);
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
					const reexport = statement.content?.type === "export";
					const span: readonly [number, number] = [
						specToken.start,
						specToken.end,
					];
					const specifier = decodeStringLiteral(specToken.text, () => {});
					const { map: innerMap, ok } = staticSegmentMap(
						importContent.attributes,
						diagnostics,
						id,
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
