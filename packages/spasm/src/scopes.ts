import {
	splatEntries,
	splatName,
	type LoadedModule,
	type SplatEntry,
} from "./loader.ts";
import type { Statement } from "./parser.ts";
import {
	SEP,
	SymbolTable,
	type Definition,
	type SymbolKind,
} from "./symbols.ts";
import type { Value } from "./value.ts";

type Span = readonly [number, number];

/** A resolved reference: where in `file` (the map key), and to which symbol
 * (a qualified name in the `Message.symbol` spelling - a `definitions` key).
 */
export interface Reference {
	start: number;
	end: number;
	symbol: string;
}

/**
 * What a module can see and offer: its imports (splats and namespace
 * bindings) and its export sets. The assemble result carries one per module,
 * for tooling that needs scope-aware candidate sets (completion).
 */
export interface ModuleScope {
	/** Splat-imported modules, in import order (with their name filters). */
	splats: readonly SplatEntry[];
	/** Namespace binding name -> bound module id. */
	bindings: ReadonlyMap<string, string>;
	/** Symbol names this module exports. */
	exports: ReadonlySet<string>;
	/** Macro names this module exports (filled from expansion data). */
	macroExports: ReadonlySet<string>;
}

/**
 * Per-module symbol scopes layered over one `SymbolTable` via qualified keys.
 * A name resolves to a module's own symbol, to an exported symbol of a module
 * it splat-imports, or - when its root is a namespace binding
 * (`.import "m" lib`) - to an exported symbol of the bound module via
 * `lib::name`. Module export sets and import lists are structural, computed
 * once.
 */
export class Scopes {
	#table = new SymbolTable();
	#exports = new Map<string, ReadonlySet<string>>();
	#splats = new Map<string, readonly SplatEntry[]>();
	#bindings = new Map<string, ReadonlyMap<string, string>>();
	#references = new Map<string, Reference[]>();
	#referenceSpans = new Set<string>();
	/** Called with the qualified key of every resolved reference as it is
	 * recorded (liveness bookkeeping listens here). */
	referenceSink: ((targetKey: string) => void) | undefined;

	constructor(modules: readonly LoadedModule[]) {
		for (const module of modules) {
			this.#splats.set(module.id, splatEntries(module));
			this.#bindings.set(
				module.id,
				new Map(
					module.imports
						.filter((i) => i.binding !== null)
						.map((i) => [i.binding!, i.id]),
				),
			);
			this.#exports.set(module.id, exportedNames(module));
		}
		// Barrel re-exports (`.export .import "x"`): union the re-exported
		// modules' sets in. The loader emits modules dependency-first, so a
		// child's (possibly itself unioned) set is final by the time its
		// barrel is processed - barrels of barrels chain for free.
		for (const module of modules) {
			const reexports = module.imports.filter(
				(record) => record.reexport && record.binding === null,
			);
			if (!reexports.length) continue;
			const union = new Set(this.#exports.get(module.id));
			for (const record of reexports) {
				// A filtered re-export exports the pattern's local names, not
				// the whole module (a curated facade, not a barrel).
				if (record.only) {
					for (const [local, exported] of record.only) {
						if (this.#exports.get(record.id)?.has(exported)) union.add(local);
					}
					continue;
				}
				for (const name of this.#exports.get(record.id) ?? []) {
					union.add(name);
				}
			}
			this.#exports.set(module.id, union);
		}
	}

	beginPass(): void {
		this.#table.beginPass();
		// References re-record each pass so only the converged pass's survive
		// (same discipline as diagnostics - earlier passes see stale values).
		this.#references.clear();
		this.#referenceSpans.clear();
	}
	snapshot(): Map<string, Value | undefined> {
		return this.#table.snapshot();
	}
	changedSince(snapshot: Map<string, Value | undefined>): boolean {
		return this.#table.changedSince(snapshot);
	}

	defineLocal(
		moduleId: string,
		name: string,
		value: Value | undefined,
		kind: SymbolKind,
		span: Span,
	): Span | undefined {
		return this.#table.define(moduleId + SEP + name, value, kind, span);
	}

	/** Whether `name` is defined in `moduleId`'s own scope (any value state). */
	isDefined(moduleId: string, name: string): boolean {
		return this.#table.has(moduleId + SEP + name);
	}

	/** The kind of `name` in `moduleId`'s own scope, if defined (any pass). */
	kindOf(moduleId: string, name: string): SymbolKind | undefined {
		return this.#table.kindOf(moduleId + SEP + name);
	}

	/** The qualified key and kind `name` resolves to from `moduleId` (own
	 * scope, then splat imports), if defined (any pass). */
	resolvedKind(
		moduleId: string,
		name: string,
	): { key: string; kind: SymbolKind } | undefined {
		const key = this.resolutionTarget(moduleId, name);
		if (key === undefined) return undefined;
		const kind = this.#table.kindOf(key);
		return kind === undefined ? undefined : { key, kind };
	}

	/** Update a variable's table value (its `.set`) by qualified key; reads go
	 * through the collect-time variable table, this keeps hover/convergence
	 * honest. */
	assign(key: string, value: Value | undefined): void {
		this.#table.assign(key, value);
	}

	/** Resolve `name` as seen from `moduleId`: own scope, then splat imports. */
	resolve(moduleId: string, name: string): Value | undefined {
		const key = this.#scopeKey(moduleId, name);
		return key === undefined ? undefined : this.#table.resolve(key);
	}

	/**
	 * A module's resolved symbols, unqualified (for the assemble result).
	 * Dictionary entries surface under their user-facing `::` paths.
	 */
	resolvedFor(moduleId: string): Map<string, Value> {
		const prefix = moduleId + SEP;
		const out = new Map<string, Value>();
		for (const [key, value] of this.#table.resolved()) {
			// Functions are static machinery, not result data. Dictionaries are
			// data, and surface whole - flattening them into `::` paths is a
			// consumer's job (a debug-info format's, when there is one).
			if (typeof value === "object" && value.type === "function") continue;
			if (!key.startsWith(prefix)) continue;
			const name = key.slice(prefix.length);
			// Dictionary entries have their own qualified symbols (for
			// definition sites), but surface through the whole dict here.
			if (name.includes(SEP)) continue;
			out.set(name, value);
		}
		return out;
	}

	/**
	 * Record that `name` was referenced at `span` in `moduleId`'s source (the
	 * caller passes the hygiene-adjusted module, so span and file agree). A
	 * name that resolves to nothing records nothing; a span records each
	 * symbol once (an expression can re-evaluate within a pass - collect and
	 * render both walk `.res` counts, for instance). The *symbol* is part of
	 * that identity, not just the span: one macro-body span references a
	 * different per-expansion local in every expansion, and dropping the
	 * later ones made them look unreferenced.
	 */
	recordReference(moduleId: string, name: string, span: Span): void {
		const key = this.#scopeKey(moduleId, name);
		if (key === undefined) return;
		this.referenceSink?.(key);
		const spanKey = moduleId + SEP + span[0] + SEP + span[1] + SEP + key;
		if (this.#referenceSpans.has(spanKey)) return;
		this.#referenceSpans.add(spanKey);
		const list = this.#references.get(moduleId);
		const reference = { start: span[0], end: span[1], symbol: key };
		if (list) list.push(reference);
		else this.#references.set(moduleId, [reference]);
	}

	/** The recorded references of the last (converged) pass, per file. */
	references(): Map<string, Reference[]> {
		return this.#references;
	}

	/** The qualified key one export denotes (re-exports followed). */
	exportKeyOf(moduleId: string, name: string): string {
		return this.#exportKey(moduleId, name);
	}

	/** The qualified keys `moduleId`'s exports denote (re-exports followed) -
	 * what a reference through an import of the module resolves to. */
	exportKeys(moduleId: string): Set<string> {
		const keys = new Set<string>();
		for (const name of this.#exports.get(moduleId) ?? []) {
			keys.add(this.#exportKey(moduleId, name));
		}
		return keys;
	}

	/** Whether `moduleId` exports `name` (structural export set). */
	isExported(moduleId: string, name: string): boolean {
		return this.#exports.get(moduleId)?.has(name) ?? false;
	}

	/** Per-module visibility, for the assemble result (`macroExports` is the
	 * expansion step's knowledge - the caller fills it in). */
	moduleScopes(
		macroExports: ReadonlyMap<string, ReadonlySet<string>>,
	): Map<string, ModuleScope> {
		const out = new Map<string, ModuleScope>();
		for (const [id, exports] of this.#exports) {
			out.set(id, {
				splats: this.#splats.get(id) ?? [],
				bindings: this.#bindings.get(id) ?? new Map(),
				exports,
				macroExports: macroExports.get(id) ?? new Set(),
			});
		}
		return out;
	}

	/**
	 * The definition `name` resolves to as seen from `moduleId` (own scope,
	 * splat imports, or a namespaced path), if any.
	 */
	definitionOf(moduleId: string, name: string): Definition | undefined {
		const key = this.#scopeKey(moduleId, name);
		return key === undefined ? undefined : this.#definitionFor(key);
	}

	/**
	 * Every symbol definition, keyed by qualified name (module NUL name,
	 * dictionary paths NUL-joined further - the same spelling as
	 * `Message.symbol`). Includes unresolved and function-valued symbols;
	 * kinds distinguish them.
	 */
	definitions(): Map<string, Definition> {
		const out = new Map<string, Definition>();
		for (const [key] of this.#table.definitions()) {
			out.set(key, this.#definitionFor(key)!);
		}
		return out;
	}

	// The file is the qualified key's module: a definition's span always
	// indexes into the module it defines under (hygiene stamps both the scope
	// and the token source to the macro's module - see `Definition`).
	#definitionFor(key: string): Definition | undefined {
		const definedAt = this.#table.definedAt(key);
		if (definedAt === undefined) return undefined;
		return {
			file: key.slice(0, key.indexOf(SEP)),
			start: definedAt[0],
			end: definedAt[1],
			statementEnd: definedAt[1], // settled by the assembler's finalizer
			kind: this.#table.kindOf(key)!,
			value: this.#table.resolve(key),
		};
	}

	/**
	 * The qualified key `name` would resolve to from `moduleId`, or undefined.
	 * Public for diagnostics (e.g. matching an undefined reference to a label
	 * in a discarded segment): the import branches test structural export
	 * *sets*, so they answer correctly even for names that were never defined.
	 * The own-scope branch requires a table entry, so callers interested in
	 * never-defined own-module names must check the direct key themselves.
	 */
	resolutionTarget(moduleId: string, name: string): string | undefined {
		return this.#scopeKey(moduleId, name);
	}

	// The qualified key `name` resolves to from `moduleId`, or undefined.
	// `name` may itself be qualified (a dictionary path `N\0key`); export
	// checks test the relevant root - exporting a dict exports its entries.
	#scopeKey(moduleId: string, name: string): string | undefined {
		const own = moduleId + SEP + name;
		if (this.#table.has(own)) return own;
		const sep = name.indexOf(SEP);
		const root = sep === -1 ? name : name.slice(0, sep);

		// A namespace binding: `lib::rest` reaches the bound module's exports.
		const bound = this.#bindings.get(moduleId)?.get(root);
		if (bound !== undefined) {
			if (sep === -1) return undefined; // bare `lib` is not a value
			const rest = name.slice(sep + 1);
			const restSep = rest.indexOf(SEP);
			const restRoot = restSep === -1 ? rest : rest.slice(0, restSep);
			if (this.#exports.get(bound)?.has(restRoot)) {
				return this.#exportKey(bound, rest);
			}
			return undefined;
		}

		for (const splat of this.#splats.get(moduleId) ?? []) {
			// A filtered splat (`.import "m" { a, b: c }`) supplies only the
			// names the pattern lists, under their local spellings.
			const exported = splatName(splat, root);
			if (exported === undefined) continue;
			if (this.#exports.get(splat.id)?.has(exported)) {
				const rest = sep === -1 ? "" : name.slice(sep);
				return this.#exportKey(splat.id, exported + rest);
			}
		}
		return undefined;
	}

	// The qualified key `moduleId`'s export `name` ultimately denotes: its own
	// definition - or, a *re-export* (`.import "./open.s"` then `.export
	// open`), what the name resolves to through the module's splat imports,
	// transitively, so facades chain. A re-exported *namespace binding*
	// (`.import "./cio.s" cio` then `.export cio`) hops the same way: the
	// path's tail resolves in the bound module's exports, so importers reach
	// `lib::cio::OPEN`. `name` may be a dictionary path; export sets are
	// tested on its root (the caller already verified this module exports
	// it). A name defined nowhere along the chain still answers this module's
	// structural key, so diagnostics that match undefined references (the
	// discarded-label annotation) keep a target.
	// Import cycles are rejected at load; the seen-set is a backstop.
	#exportKey(moduleId: string, name: string, seen = new Set<string>()): string {
		const own = moduleId + SEP + name;
		if (seen.has(moduleId) || this.#table.has(own)) return own;
		seen.add(moduleId);
		const sep = name.indexOf(SEP);
		const root = sep === -1 ? name : name.slice(0, sep);
		const bound = this.#bindings.get(moduleId)?.get(root);
		if (bound !== undefined && sep !== -1) {
			// A bare binding stays structural (it is not a value); with a
			// tail, resolution continues past the hop.
			const rest = name.slice(sep + 1);
			const restSep = rest.indexOf(SEP);
			const restRoot = restSep === -1 ? rest : rest.slice(0, restSep);
			if (this.#exports.get(bound)?.has(restRoot)) {
				return this.#exportKey(bound, rest, seen);
			}
		}
		for (const splat of this.#splats.get(moduleId) ?? []) {
			const exported = splatName(splat, root);
			if (exported === undefined) continue;
			if (this.#exports.get(splat.id)?.has(exported)) {
				const rest = sep === -1 ? "" : name.slice(sep);
				return this.#exportKey(splat.id, exported + rest, seen);
			}
		}
		return own;
	}

	/** Whether `name` is one of `moduleId`'s namespace import bindings. */
	hasBinding(moduleId: string, name: string): boolean {
		return this.#bindings.get(moduleId)?.has(name) ?? false;
	}
}

/**
 * The names a module's statements export. Only `.export <assignment>` defines
 * an exported *symbol* (exported macros are collected separately, and removed
 * from the stream, by macro expansion).
 */
export function exportedNames(module: {
	statements: readonly Statement[];
}): ReadonlySet<string> {
	const names = new Set<string>();
	for (const statement of module.statements) {
		const content = statement.content;
		if (content?.type !== "export") continue;
		if (content.nameToken) names.add(content.nameToken.text);
		else if (content.content?.type === "assignment") {
			names.add(content.content.identifier.text);
		} else if (
			content.content?.type === "scope-block" &&
			content.content.nameToken
		) {
			names.add(content.content.nameToken.text);
		} else if (content.content?.type === "import" && content.content.binding) {
			// `.export .import "x" cio`: bind and export in one statement -
			// the *binding* is the export (importers get `ns::cio::...`), not
			// the bound module's names. The nameless form is the barrel.
			names.add(content.content.binding.text);
		}
	}
	return names;
}
