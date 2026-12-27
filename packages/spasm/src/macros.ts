import { Codes } from "./codes.ts";
import { bindArguments, type Actual } from "./signature.ts";
import type { Token } from "./lexer.ts";
import {
	splatEntries,
	splatName,
	type LoadedModule,
	type SplatEntry,
} from "./loader.ts";
import {
	ANONYMOUS_LABEL,
	forEachIdentifier,
	getExpressionAnchorToken,
	getExpressionLocation,
	destructureLocals,
	getOperandLocation,
	getOperandPunctuationTokens,
	type Expression,
	type ExpansionSite,
	type Label,
	type Macro,
	type MessageNote,
	type Operand,
	type Statement,
	type StatementContent,
} from "./parser.ts";
import { OPCODES } from "./opcodes.ts";
import { exportedNames, type Reference } from "./scopes.ts";
import { SEP, type Definition } from "./symbols.ts";

type Reporter = (
	code: string,
	message: string,
	span: readonly [number, number],
	file?: string,
	options?: { notes?: MessageNote[]; symbol?: string },
) => void;

// A param substitutes to an argument operand; a body-local label renames.
type Substitution =
	| {
			kind: "operand";
			operand: Operand;
			/** The argument's cell (see `ArgumentExpression`); absent while
			 * defaults are being filled, where earlier arguments splice raw. */
			cell?: string;
			/** A spread parameter: its list promotes per item. */
			spread?: true;
			/** An `.operand` parameter: a bare literal reads as a place. */
			promotes?: true;
	  }
	| { kind: "rename"; name: string; local?: true }
	/** A discarded `.var` (`_`): reads are `.null`, `.set`s vanish. */
	| { kind: "discarded-var" };

/**
 * Navigation data for the macro namespace, collected during expansion (the
 * only step that sees macros - they never reach the symbol table). Keys use
 * the double-`SEP` macro spelling (see `Definition`); merged into the
 * assemble result's `definitions`/`references`.
 */
export interface MacroNav {
	definitions: Map<string, Definition>;
	references: Map<string, Reference[]>;
	/** Exported macro names per module (for scope-aware tooling). */
	exports: Map<string, ReadonlySet<string>>;
}

export function macroKey(moduleId: string, name: string): string {
	return moduleId + SEP + SEP + name;
}

const MAX_DEPTH = 64;

// Destructuring aliases resolve to a fixpoint; the cap is a backstop.
const MAX_ALIAS_ROUNDS = 8;

/** A collected macro with its lexical scope context. `chain` lists the
 * enclosing `.scope` names innermost-first (empty at module level);
 * `memberSubst` maps the enclosing scopes' member names, as written, to
 * their qualified spellings (innermost wins) - expansion applies it to the
 * body's free names so they resolve in the *defining* scope wherever the
 * expansion lands. */
interface ScopedMacro {
	macro: Macro;
	chain: readonly string[];
	memberSubst: ReadonlyMap<string, string>;
	/** The module the macro was written in, when it entered this module's
	 * table through a barrel re-export - hygiene and lexical lookup follow
	 * the *writing* module, not the barrel. */
	definingId?: string;
}

interface ModuleMacros {
	/** Keyed by scope-qualified name: `open` at module level,
	 * `Command\0open` inside `.scope Command`. */
	own: Map<string, ScopedMacro>;
	exported: ReadonlySet<string>;
}

/** What a macro lookup answers: the macro, where it was defined, and its
 * own-map `key` there (for navigation records). */
interface FoundMacro {
	macro: Macro;
	definingId: string;
	key: string;
	scoped: ScopedMacro;
}

/**
 * Expand macros across a module graph - a static, syntactic step that runs
 * once before assembly. `.macro` definitions (and `.export .macro` ones) are
 * collected and removed from each module's stream; each call (an instruction
 * whose mnemonic names a visible macro) is replaced by the body with params
 * substituted and body-local labels renamed uniquely per expansion.
 *
 * Macro visibility mirrors symbol scoping: a module sees its own macros plus
 * the *exported* macros of the modules it imports. Expansion is hygienic - a
 * free name in a body is stamped with the defining module's id so it resolves
 * where the macro was defined, not where it was called; params are the only
 * call-site channel.
 */
export function expandModules(
	modules: readonly LoadedModule[],
	report: Reporter,
	scopeCounter: { n: number },
	nav?: MacroNav,
): LoadedModule[] {
	// Body `.scope`s qualify as soon as their expansion lands - before the
	// body's own nested calls expand, so a member named in a nested call's
	// argument is qualified as the body's text it is, and the nested body's
	// text (another module's) is never renamed by this scope.
	const scopeGensym = (): number => ++scopeCounter.n;
	const sourceById = new Map(
		modules.map((m) => [m.id, m.sourceFile.source] as const),
	);
	// Reference recording, deduped by span: a macro expanded N times visits
	// the same body tokens N times.
	const seenSpans = new Set<string>();
	const recordRef = (
		file: string,
		token: { start: number; end: number },
		symbol: string,
	): void => {
		if (!nav) return;
		const spanKey = file + SEP + token.start + SEP + token.end;
		if (seenSpans.has(spanKey)) return;
		seenSpans.add(spanKey);
		const list = nav.references.get(file);
		const reference = { start: token.start, end: token.end, symbol };
		if (list) list.push(reference);
		else nav.references.set(file, [reference]);
	};
	// Collect each module's macro definitions, removing them from its stream.
	const macros = new Map<string, ModuleMacros>();
	const splats = new Map<string, readonly SplatEntry[]>();
	const bindings = new Map<string, ReadonlyMap<string, string>>();
	const symbolExports = new Map<string, ReadonlySet<string>>();
	const stripped = new Map<string, Statement[]>();
	for (const module of modules) {
		const symbolNames = new Set(exportedNames(module));
		splats.set(module.id, splatEntries(module));
		bindings.set(
			module.id,
			new Map(
				module.imports
					.filter((i) => i.binding !== null)
					.map((i) => [i.binding!, i.id]),
			),
		);
		const own = new Map<string, ScopedMacro>();
		const exported = new Set<string>();
		// The scope-scoping pass already qualified written scopes, so a
		// scope's members (and its `scopeName`) are final here. The walk
		// descends into scope bodies - the only nesting `.macro` may live in
		// (`rejectInScopeBodies` bans it under `.if`/`.for`/`.repeat`) -
		// collecting under scope-qualified keys and stripping as it goes.
		const collectFrom = (
			statements: readonly Statement[],
			chain: readonly string[],
			memberSubst: ReadonlyMap<string, string>,
			inExportedScope: boolean,
		): Statement[] => {
			const rest: Statement[] = [];
			for (const statement of statements) {
				const content = statement.content;
				let macro: Macro | undefined;
				let isExported = inExportedScope;
				if (content?.type === "macro") {
					macro = content;
				} else if (
					content?.type === "export" &&
					content.content?.type === "macro"
				) {
					macro = content.content;
					isExported = true;
				}
				if (!macro) {
					const block =
						content?.type === "scope-block"
							? content
							: content?.type === "export" &&
								  content.content?.type === "scope-block"
								? content.content
								: undefined;
					if (block?.scopeName !== undefined) {
						const subst = new Map(scopeMemberSubst(block));
						for (const [plain, qualified] of memberSubst) {
							if (!subst.has(plain)) subst.set(plain, qualified);
						}
						block.body = collectFrom(
							block.body,
							[block.scopeName, ...chain],
							subst,
							inExportedScope || content?.type === "export",
						);
					}
					rest.push(statement);
					continue;
				}
				const name = macro.nameToken.text;
				const key = chain[0] ? chain[0] + SEP + name : name;
				const prior = own.get(key);
				if (prior) {
					report(
						Codes.MacroAlreadyDefined,
						`Macro "${name}" is already defined`,
						tokenSpan(macro.nameToken),
						module.id,
						{
							notes: [
								{
									message: "First defined here",
									start: prior.macro.nameToken.start,
									end: prior.macro.nameToken.end,
									file: module.id,
								},
							],
						},
					);
				} else {
					own.set(key, { macro, chain, memberSubst });
					if (isExported) exported.add(key);
					checkBody(macro, report, module.id);
					checkDefaults(macro, report, module.id);
					if (nav) {
						const navKey = macroKey(module.id, key);
						nav.definitions.set(navKey, {
							file: module.id,
							start: macro.nameToken.start,
							end: macro.nameToken.end,
							statementEnd: macro.nameToken.end, // settled by the finalizer
							kind: "macro",
							value: undefined,
						});
						for (const param of macro.params) {
							nav.definitions.set(navKey + SEP + param.nameToken.text, {
								file: module.id,
								start: param.nameToken.start,
								end: param.nameToken.end,
								statementEnd: param.nameToken.end, // settled by the finalizer
								kind: "parameter",
								value: undefined,
							});
						}
						// Param uses record statically from the body, so tooling
						// (rename, unused detection) works for uncalled macros too
						// - expansion doesn't need to happen for uses to be known.
						recordParamUses(macro, (token) =>
							recordRef(module.id, token, navKey + SEP + token.text),
						);
					}
				}
			}
			return rest;
		};
		stripped.set(
			module.id,
			collectFrom(module.statements, [], new Map(), false),
		);
		// Barrel re-exports: the child modules' exported macros join this
		// module's table and export set (the loader emits dependency-first,
		// so children are final). Own definitions win over re-exports; among
		// children, first import wins - both mirroring symbol resolution.
		for (const record of module.imports) {
			if (!record.reexport) continue;
			if (record.binding !== null) {
				// `.export .import "m" cio`: the binding name is the export;
				// macros stay behind the namespace path.
				symbolNames.add(record.binding);
				continue;
			}
			const theirs = macros.get(record.id);
			if (!theirs) continue;
			// A filtered re-export (`.export .import "m" { open }`) is a
			// curated facade: only the pattern's names travel, under their
			// local spellings.
			const pairs: [string, string][] = record.only
				? [...record.only]
				: [...theirs.exported].map((name) => [name, name]);
			for (const [local, exportedName] of pairs) {
				if (own.has(local)) continue;
				const scoped = theirs.own.get(exportedName);
				if (!scoped || !theirs.exported.has(exportedName)) continue;
				own.set(local, {
					...scoped,
					definingId: scoped.definingId ?? record.id,
				});
				exported.add(local);
			}
			if (record.only) {
				for (const [local, exportedName] of record.only) {
					if (symbolExports.get(record.id)?.has(exportedName)) {
						symbolNames.add(local);
					}
				}
				continue;
			}
			for (const name of symbolExports.get(record.id) ?? []) {
				symbolNames.add(name);
			}
		}
		symbolExports.set(module.id, symbolNames);
		macros.set(module.id, { own, exported });
		nav?.exports.set(module.id, exported);
	}

	const found = (
		definingId: string,
		key: string,
		scoped: ScopedMacro,
	): FoundMacro => ({
		macro: scoped.macro,
		definingId: scoped.definingId ?? definingId,
		key,
		scoped,
	});

	// Lexical lookup: the enclosing scopes' macros innermost-first, then the
	// module's own, then the splat imports' exported ones (first import wins,
	// mirroring symbol resolution).
	const lookup = (
		fromId: string,
		name: string,
		chain: readonly string[],
	): FoundMacro | undefined => {
		const mod = macros.get(fromId);
		if (mod) {
			for (const scopeName of chain) {
				const key = scopeName + SEP + name;
				const hit = mod.own.get(key);
				if (hit) return found(fromId, key, hit);
			}
			const hit = mod.own.get(name);
			if (hit) return found(fromId, name, hit);
		}
		for (const splat of splats.get(fromId) ?? []) {
			// A filtered splat carries macros exactly like symbols: the local
			// name names the export, and a rename renames both sides.
			const exported = splatName(splat, name);
			if (exported === undefined) continue;
			const theirs = macros.get(splat.id);
			if (theirs?.exported.has(exported)) {
				return found(splat.id, exported, theirs.own.get(exported)!);
			}
		}
		return undefined;
	};

	// The module `name` denotes as a namespace, seen from `moduleId`: a
	// namespace binding, or - through the module's splat imports - an
	// *exported* binding of a facade, transitively (`.import "./cio.s" cio`
	// + `.export cio` makes `cio` a namespace for every importer). Past the
	// first hop (`exported` true), the name must be in the module's export
	// set - unexported bindings are private. Mirrors the symbol side's
	// binding hop in `Scopes.#exportKey`. Import cycles are rejected at
	// load; the seen-set is a backstop.
	const namespaceTarget = (
		moduleId: string,
		name: string,
		exported: boolean,
		seen = new Set<string>(),
	): string | undefined => {
		if (seen.has(moduleId)) return undefined;
		seen.add(moduleId);
		if (exported && !symbolExports.get(moduleId)?.has(name)) {
			return undefined;
		}
		const bound = bindings.get(moduleId)?.get(name);
		if (bound !== undefined) return bound;
		for (const splat of splats.get(moduleId) ?? []) {
			const exported = splatName(splat, name);
			if (exported === undefined) continue;
			if (symbolExports.get(splat.id)?.has(exported)) {
				const hit = namespaceTarget(splat.id, exported, true, seen);
				if (hit !== undefined) return hit;
			}
		}
		return undefined;
	};

	// A namespaced call `ns::…::name args`. Two readings, tried in order:
	// the whole path as a `.scope` macro of the calling module (lexically
	// prefixed, so a sibling scope's macro resolves from inside a scope);
	// then namespace hops - bindings and re-exported bindings - where at
	// each module the walk lands in, the remaining segments name an exported
	// macro (scope segments joined into the key: `lib::Command::open`).
	const lookupPath = (
		fromId: string,
		call: Extract<StatementContent, { type: "instruction" }>,
		chain: readonly string[],
	): FoundMacro | undefined =>
		lookupSegments(
			fromId,
			[call.mnemonic.text, ...call.memberTokens!.map((t) => t.text)],
			chain,
		);

	const lookupSegments = (
		fromId: string,
		segments: readonly string[],
		chain: readonly string[],
	): FoundMacro | undefined => {
		const joined = segments.join(SEP);
		const mod = macros.get(fromId);
		if (mod) {
			for (const prefix of [...chain.map((c) => c + SEP), ""]) {
				const hit = mod.own.get(prefix + joined);
				if (hit) return found(fromId, prefix + joined, hit);
			}
		}
		// An exported scope of a splat import: `Command::open` resolves for
		// `.import "lib"` the way `Command::OPEN` does on the symbol side.
		for (const splat of splats.get(fromId) ?? []) {
			const exported = splatName(splat, segments[0]!);
			if (exported === undefined) continue;
			if (symbolExports.get(splat.id)?.has(exported)) {
				const theirs = macros.get(splat.id);
				const key = [exported, ...segments.slice(1)].join(SEP);
				if (theirs?.exported.has(key)) {
					return found(splat.id, key, theirs.own.get(key)!);
				}
			}
		}
		let current = namespaceTarget(fromId, segments[0]!, false);
		let index = 1;
		while (current !== undefined && index < segments.length) {
			const theirs = macros.get(current);
			const key = segments.slice(index).join(SEP);
			if (theirs?.exported.has(key)) {
				return found(current, key, theirs.own.get(key)!);
			}
			current = namespaceTarget(current, segments[index]!, true);
			index++;
		}
		return undefined;
	};

	// Destructuring a statically-known scope, dictionary, or namespace import
	// binds MACROS too: `{ open } = cio::Command` makes `open` callable. The
	// pattern's names are aliased into the module's own macro table - the
	// same table a bare call looks in - so nothing downstream changes. Only
	// module level and `.scope` bodies participate (where `.macro` itself may
	// appear); inside `.if`/`.for` a destructure binds values only, since
	// macro visibility may not depend on iteration. Runs to a fixpoint: an
	// alias may itself be destructured further along.
	for (let round = 0; round < MAX_ALIAS_ROUNDS; round++) {
		let added = false;
		const aliasIn = (
			module: LoadedModule,
			statements: readonly Statement[],
			chain: readonly string[],
		): void => {
			for (const statement of statements) {
				const content = statement.content;
				if (content?.type === "scope-block" && content.scopeName) {
					aliasIn(module, content.body, [...chain, content.scopeName]);
					continue;
				}
				if (
					content?.type === "export" &&
					content.content?.type === "scope-block" &&
					content.content.scopeName
				) {
					aliasIn(module, content.content.body, [
						...chain,
						content.content.scopeName,
					]);
					continue;
				}
				if (content?.type !== "destructure") continue;
				const path = pathSegments(content.expression);
				if (!path) continue;
				const mod = macros.get(module.id)!;
				for (const entry of content.names) {
					const local = entry.localToken ?? entry.nameToken;
					// Inside a scope the local is already qualified (the
					// scope-scoping pass renamed it), and that is the key.
					const key = local.text;
					if (mod.own.has(key)) continue;
					const hit = lookupSegments(
						module.id,
						[...path, entry.nameToken.text],
						chain,
					);
					if (!hit) continue;
					mod.own.set(key, { ...hit.scoped, definingId: hit.definingId });
					entry.macroBound = true;
					added = true;
				}
			}
		};
		for (const module of modules) aliasIn(module, module.statements, []);
		if (!added) break;
	}

	// `.out` contract checks, for every macro, used or not. The callee's
	// signature is known here, so forwarding (passing a param on to a nested
	// call's `.out` position) is recognized per argument position.
	for (const module of modules) {
		for (const scoped of macros.get(module.id)!.own.values()) {
			const getMacro = (name: string): Macro | undefined =>
				lookup(module.id, name, scoped.chain)?.macro;
			nestedOutNames.set(
				scoped.macro,
				collectNestedOutNames(scoped.macro, getMacro),
			);
			validateParams(scoped.macro, report, module.id);
		}
	}

	// Nested macro calls record references statically from every body -
	// expanded or not - so navigation and unused detection work for uncalled
	// macros too, like param uses. Expansion later records the same spans
	// (cloned bodies keep them) and recording dedups per span, so nothing
	// double-counts.
	if (nav) {
		for (const module of modules) {
			const record = (
				statements: readonly Statement[],
				chain: readonly string[],
			): void => {
				for (const statement of statements) {
					const content = statement.content;
					if (content?.type === "if-block") {
						for (const arm of content.arms) record(arm.body, chain);
					}
					if (content?.type !== "instruction") continue;
					if (content.memberTokens?.length) {
						const hit = lookupPath(module.id, content, chain);
						if (!hit) continue;
						recordRef(
							module.id,
							content.mnemonic,
							module.id + SEP + content.mnemonic.text,
						);
						recordRef(
							module.id,
							content.memberTokens.at(-1)!,
							macroKey(hit.definingId, hit.key),
						);
					} else {
						const hit = lookup(module.id, content.mnemonic.text, chain);
						if (!hit) continue;
						recordRef(
							module.id,
							content.mnemonic,
							macroKey(hit.definingId, hit.key),
						);
						recordKeywordRefs(content, hit, module.id, recordRef);
					}
				}
			};
			for (const scoped of macros.get(module.id)!.own.values()) {
				record(scoped.macro.body, scoped.chain);
			}
		}
	}

	let counter = 0;
	// Expansion ids for `*` anchors, apart from the hygiene gensym so the
	// `name@N` suffixes stay as they were.
	let anchorCounter = 0;
	const expanded = new Set<Macro>();

	// `scopeId` is the module whose macros are lexically in scope: the module
	// being expanded for its top-level statements, the *defining* module for a
	// body (so a body's own macro calls resolve where the macro was written).
	// `chain` is the enclosing `.scope` stack the same way: the statements'
	// enclosing scopes at top level, the defining macro's for a body.
	const expand = (
		statements: Statement[],
		scopeId: string,
		depth: number,
		chain: readonly string[],
	): Statement[] => {
		if (depth > MAX_DEPTH) {
			const first = statements[0];
			if (first) {
				report(
					Codes.ExpansionTooDeep,
					"Macro expansion too deep (recursion?)",
					statementSpan(first),
					scopeId,
				);
			}
			return statements;
		}

		const out: Statement[] = [];
		for (const statement of statements) {
			const content = statement.content;
			if (content?.type === "instruction" && content.memberTokens?.length) {
				// A path is necessarily a macro call - no opcode has `::`.
				const found = lookupPath(scopeId, content, chain);
				if (!found) {
					report(
						Codes.UnknownMacro,
						`Unknown macro "${[content.mnemonic, ...content.memberTokens]
							.map((t) => t.text)
							.join("::")}"`,
						tokenSpan(content.mnemonic),
						scopeId,
					);
					continue;
				}
				expanded.add(found.macro);
				// The root is the namespace binding (or scope), the last
				// segment the macro.
				recordRef(
					scopeId,
					content.mnemonic,
					scopeId + SEP + content.mnemonic.text,
				);
				recordRef(
					scopeId,
					content.memberTokens.at(-1)!,
					macroKey(found.definingId, found.key),
				);
				const defaulted = new Set<number>();
				const args = callArgs(
					content,
					found.macro,
					report,
					scopeId,
					found.definingId,
					defaulted,
				);
				if (args) {
					const anchor = ++anchorCounter;
					anchorStars(args, anchor);
					const body = expandCall(
						found.macro,
						found.definingId,
						found.scoped.memberSubst,
						args,
						() => ++counter,
						anchor,
						report,
						sourceById.get(found.definingId),
						scopeId,
						defaulted,
					);
					walkScopeBlocks(body, found.definingId, scopeGensym, report);
					if (statement.labels.length && body.length) {
						body[0] = {
							...body[0]!,
							labels: [...carried(statement.labels), ...body[0]!.labels],
						};
					} else if (statement.labels.length) {
						out.push({ ...statement, content: null });
					}
					attachTrail(
						body,
						statement,
						found.macro,
						content.mnemonic,
						scopeId,
						anchor,
						{ end: content.memberTokens.at(-1)!.end },
					);
					out.push(
						...expand(body, found.definingId, depth + 1, found.scoped.chain),
					);
				}
				continue;
			}
			if (content?.type === "if-block") {
				// Arm selection happens at assembly time (and is re-decided
				// every pass), so expand calls in every arm; unselected arms
				// are discarded when the block is collected.
				out.push({
					...statement,
					content: {
						...content,
						arms: content.arms.map((arm) => ({
							...arm,
							body: expand(arm.body, scopeId, depth, chain),
						})),
					},
				});
				continue;
			}
			if (
				content?.type === "for-block" ||
				content?.type === "repeat-block" ||
				content?.type === "scope-block"
			) {
				// A written scope pushes its (final) name onto the lexical
				// chain; a macro-spliced clone has no name yet - it can only
				// call macros from outside itself, so the chain carries over.
				const inner =
					content.type === "scope-block" && content.scopeName !== undefined
						? [content.scopeName, ...chain]
						: chain;
				out.push({
					...statement,
					content: {
						...content,
						body: expand(content.body, scopeId, depth, inner),
					},
				});
				continue;
			}
			if (
				content?.type === "export" &&
				content.content?.type === "scope-block"
			) {
				const block = content.content;
				const inner =
					block.scopeName !== undefined ? [block.scopeName, ...chain] : chain;
				out.push({
					...statement,
					content: {
						...content,
						content: {
							...block,
							body: expand(block.body, scopeId, depth, inner),
						},
					},
				});
				continue;
			}
			if (content?.type === "instruction") {
				const found = lookup(scopeId, content.mnemonic.text, chain);
				if (found) {
					expanded.add(found.macro);
					recordRef(
						scopeId,
						content.mnemonic,
						macroKey(found.definingId, found.key),
					);
					recordKeywordRefs(content, found, scopeId, recordRef);
					const defaulted = new Set<number>();
					const args = callArgs(
						content,
						found.macro,
						report,
						scopeId,
						found.definingId,
						defaulted,
					);
					if (args) {
						const anchor = ++anchorCounter;
						anchorStars(args, anchor);
						const body = expandCall(
							found.macro,
							found.definingId,
							found.scoped.memberSubst,
							args,
							() => ++counter,
							anchor,
							report,
							sourceById.get(found.definingId),
							scopeId,
							defaulted,
						);
						walkScopeBlocks(body, found.definingId, scopeGensym, report);
						// Carry the call's own labels onto the first expanded statement.
						if (statement.labels.length && body.length) {
							body[0] = {
								...body[0]!,
								labels: [...carried(statement.labels), ...body[0]!.labels],
							};
						} else if (statement.labels.length) {
							out.push({ ...statement, content: null });
						}
						attachTrail(
							body,
							statement,
							found.macro,
							content.mnemonic,
							scopeId,
							anchor,
						);
						out.push(
							...expand(body, found.definingId, depth + 1, found.scoped.chain),
						);
					}
					continue;
				}
			}
			out.push(statement);
		}
		return out;
	};

	const result = modules.map((module) => ({
		...module,
		statements: expand(stripped.get(module.id)!, module.id, 0, []),
	}));

	// Definition-site check for macros that were never expanded: every free name
	// in the body must be resolvable where the macro is defined. (Expanded
	// bodies get this for free - their stamped identifiers hit the normal
	// undefined-symbol check during assembly.)
	const expandedById = new Map(result.map((m) => [m.id, m]));
	for (const module of result) {
		const own = macros.get(module.id)!.own;
		let visible: Set<string> | undefined; // built lazily; rarely needed
		for (const scoped of own.values()) {
			if (expanded.has(scoped.macro)) continue;
			if (!visible) {
				visible = definedNames(module.statements);
				for (const record of module.imports) {
					if (record.binding !== null) continue; // reachable via the binding
					const imported = expandedById.get(record.id);
					if (imported) {
						for (const name of exportedNames(imported)) visible.add(name);
					}
				}
			}
			// The defining scopes' members are visible to the body as written.
			const scopeVisible = scoped.memberSubst.size
				? new Set([...visible, ...scoped.memberSubst.keys()])
				: visible;
			validateBody(
				scoped.macro,
				scopeVisible,
				(call) =>
					call.memberTokens?.length
						? lookupPath(module.id, call, scoped.chain)
						: lookup(module.id, call.mnemonic.text, scoped.chain),
				report,
				module.id,
			);
		}
	}

	return result;
}

// Module-level directives can't appear in a macro body (`.if` arms
// included): the loader resolves imports from top-level statements only, and
// an export or a nested macro definition would escape the expansion.
function checkBody(macro: Macro, report: Reporter, file: string): void {
	const walk = (statements: readonly Statement[]): void => {
		for (const statement of statements) {
			const content = statement.content;
			const keyword =
				content?.type === "import"
					? content.importToken
					: content?.type === "export"
						? content.exportToken
						: content?.type === "macro"
							? content.macroToken
							: undefined;
			if (content && keyword) {
				report(
					Codes.DirectiveInMacroBody,
					`\`.${content.type}\` is not allowed inside a macro body`,
					tokenSpan(keyword),
					file,
				);
			}
			if (content?.type === "if-block") {
				for (const arm of content.arms) walk(arm.body);
			}
			if (content?.type === "for-block") walk(content.body);
			if (content?.type === "repeat-block") walk(content.body);
			if (content?.type === "scope-block") walk(content.body);
		}
	};
	walk(macro.body);
}

// A macro argument is a whole *operand*, shape included - `mva (src),y, (dst),y`
// passes two indirect-indexed operands. Operand is a super-type of simple
// values: a simple operand is a plain expression and substitutes anywhere; a
// shaped operand only substitutes as a whole operand (a type error elsewhere).
function callArgs(
	call: Extract<StatementContent, { type: "instruction" }>,
	macro: Macro,
	report: Reporter,
	file: string,
	definingId: string,
	/** Filled with the indexes that took their default - a contract
	 * violation on one must still name the call in its notes. */
	defaulted?: Set<number>,
): Operand[] | undefined {
	const provided = matchArguments(call, macro, report, file);
	if (!provided) return undefined;
	return fillDefaults(provided, macro, report, definingId, defaulted);
}

/**
 * Match a call's operands to the macro's parameters (positional prefix, then
 * `name: value` keywords) - arity, unknown/duplicate keywords, missing
 * arguments, `.out` shape - reporting and returning undefined on the first
 * problem. Pure checking: also used on never-expanded bodies, where a nested
 * call's shape is knowable without expanding.
 */
function matchArguments(
	call: Extract<StatementContent, { type: "instruction" }>,
	macro: Macro,
	report: Reporter,
	file: string,
	/** A static shape check of an unexpanded body: a spread of a not-yet-
	 * substituted parameter can't be judged - give up silently. */
	staticCheck = false,
): (Operand | undefined)[] | undefined {
	// Spread arguments: macro expansion is static, so a spread must be a
	// list or dictionary *literal* by the time the call is matched - which
	// a spread parameter forwarded as `inner ...rest` is, after
	// substitution. A list's items become positional operands, a
	// dictionary's entries keyword ones.
	const actuals: Actual<Operand>[] = [];
	for (const [i, operand] of call.operands.entries()) {
		const spread =
			operand.type === "simple-operand" &&
			operand.expression.type === "spread-expression"
				? operand.expression
				: undefined;
		if (!spread) {
			actuals.push({
				value: operand,
				name: call.argNames?.[i] ?? undefined,
				span: getOperandLocation(operand),
			});
			continue;
		}
		let inner = spread.expression;
		while (inner.type === "grouped-expression" || inner.type === "argument") {
			inner = inner.expression;
		}
		if (inner.type === "list-literal") {
			for (const [item] of inner.items) {
				actuals.push({
					value: operandOfExpression(item),
					span: getExpressionLocation(item),
				});
			}
			continue;
		}
		if (inner.type === "dict-literal") {
			for (const entry of inner.entries) {
				actuals.push({
					value: operandOfExpression(entry.value),
					name: entry.key,
					span: getExpressionLocation(entry.value),
				});
			}
			continue;
		}
		if (staticCheck) return undefined;
		report(
			Codes.MacroSpread,
			"A spread in a macro call must be a list or dictionary literal - macro expansion is static (a spread parameter forwards as one: `inner ...rest`)",
			getExpressionLocation(spread),
			file,
		);
		return undefined;
	}
	// The shared binder: positional prefix, then keywords (`aux1: #4`), onto
	// the formals - see signature.ts for the rules and the diagnostics. The
	// spread parameter's overflow becomes a list literal of the operands
	// (shaped ones as operand literals), a simple operand the body uses as
	// a value: `.length(rest)`, `.for op : rest`, `inner ...rest`.
	const provided = bindArguments(
		macro.params.map((p) => ({
			name: p.nameToken.text,
			hasDefault: p.defaultOperand !== undefined,
			keywordOnly: p.keywordOnly === true,
			spread: p.spread === true,
		})),
		actuals,
		`Macro "${macro.nameToken.text}"`,
		tokenSpan(call.mnemonic),
		(code, message, span) => report(code, message, span, file),
		(items): Operand => {
			const at = tokenSpan(call.mnemonic);
			const token = { start: at[0], end: at[1], origin: call.mnemonic.origin };
			return {
				type: "simple-operand",
				expression: {
					type: "list-literal",
					openingBraceToken: { ...token, type: "{", text: "{" },
					items: items.map((item) => [expressionOfOperand(item), undefined]),
					closingBraceToken: { ...token, type: "}", text: "}" },
				} as Expression,
			};
		},
	);
	if (!provided) return undefined;

	// Every param must end up with an argument or a default; `.out` args
	// must be plain identifiers whichever way they arrived. A `_` argument
	// takes the default (a positional way to skip a middle default); for an
	// `.out` param it discards the outward name (see expandCall).
	for (let i = 0; i < macro.params.length; i++) {
		const param = macro.params[i]!;
		let arg = provided[i];
		if (
			arg !== undefined &&
			isBlankOperand(arg) &&
			!param.outToken &&
			!param.varToken
		) {
			if (!param.defaultOperand) {
				report(
					Codes.MissingArg,
					`Macro "${macro.nameToken.text}": "${param.nameToken.text}" has no default to take for \`_\``,
					getOperandLocation(arg),
					file,
				);
				return undefined;
			}
			arg = provided[i] = undefined;
		}
		if (arg === undefined) {
			if (!param.defaultOperand) {
				report(
					Codes.MissingArg,
					`Macro "${macro.nameToken.text}" is missing the argument "${param.nameToken.text}"`,
					tokenSpan(call.mnemonic),
					file,
				);
				return undefined;
			}
			continue;
		}
		if (param.varToken && nameOfOperand(arg) === undefined) {
			report(
				Codes.VarArgumentShape,
				`Argument for \`.var\` parameter "${param.nameToken.text}" must be the name of a \`.var\` symbol`,
				getOperandLocation(arg),
				file,
			);
			return undefined;
		}
		if (param.outToken && nameOfOperand(arg) === undefined) {
			report(
				Codes.OutArgumentShape,
				`Argument for \`.out\` parameter "${param.nameToken.text}" must be a plain identifier`,
				getOperandLocation(arg),
				file,
			);
			return undefined;
		}
	}
	return provided;
}

/** The plain identifier an operand is, if it is one - through an outer
 * expansion's argument cell (a name forwarded by a wrapper macro). */
function nameOfOperand(operand: Operand): Token<"identifier"> | undefined {
	if (operand.type !== "simple-operand") return undefined;
	let expression = operand.expression;
	if (expression.type === "argument") expression = expression.expression;
	return expression.type === "identifier" ? expression : undefined;
}

/** `_` as an argument: take the default / discard the `.out` name. */
export function isBlankOperand(operand: Operand): boolean {
	return (
		operand.type === "simple-operand" &&
		operand.expression.type === "identifier" &&
		operand.expression.text === "_"
	);
}

/** An operand as an expression: a simple one is its expression, a shaped
 * one an operand literal (the value the body sees). */
function expressionOfOperand(operand: Operand): Expression {
	if (operand.type === "simple-operand") return operand.expression;
	return { type: "operand-literal", operand: structuredClone(operand) };
}

/** The inverse, for a spread's items: an operand literal is its operand,
 * anything else a simple operand. */
function operandOfExpression(expression: Expression): Operand {
	let inner = expression;
	while (inner.type === "grouped-expression") inner = inner.expression;
	if (inner.type === "operand-literal") return structuredClone(inner.operand);
	return { type: "simple-operand", expression };
}

/** Fill a matched call's gaps from the defaults, substituted like body text:
 * free names stamp to the defining module (hygiene), and a default may
 * reference *earlier* params (filled left to right). */
function fillDefaults(
	provided: (Operand | undefined)[],
	macro: Macro,
	report: Reporter,
	definingId: string,
	defaulted?: Set<number>,
): Operand[] {
	const filled: Operand[] = [];
	const subst = new Map<string, Substitution>();
	for (let i = 0; i < macro.params.length; i++) {
		const param = macro.params[i]!;
		let arg = provided[i];
		if (arg === undefined) {
			defaulted?.add(i);
			arg = substituteOperand(
				structuredClone(param.defaultOperand!),
				subst,
				definingId,
				report,
			);
		}
		filled.push(arg);
		subst.set(param.nameToken.text, { kind: "operand", operand: arg });
	}
	return filled;
}

// A keyword argument's name token references the param it fills - so
// go-to-definition and rename cover call-site keywords.
function recordKeywordRefs(
	call: Extract<StatementContent, { type: "instruction" }>,
	found: { macro: Macro; definingId: string },
	scopeId: string,
	recordRef: (
		file: string,
		token: { start: number; end: number },
		symbol: string,
	) => void,
): void {
	if (!call.argNames) return;
	const key = macroKey(found.definingId, found.macro.nameToken.text);
	for (const name of call.argNames) {
		if (!name) continue;
		if (found.macro.params.some((p) => p.nameToken.text === name.text)) {
			recordRef(scopeId, name, key + SEP + name.text);
		}
	}
}

// `.out` params - caller-side name channels - can only default to `_` (the
// caller may leave the name out; the definition is discarded). Defaults may
// sit anywhere: a positional call skips one with `_`.
function checkDefaults(macro: Macro, report: Reporter, file: string): void {
	for (const param of macro.params) {
		if (param.outToken && param.defaultOperand) {
			if (!isBlankOperand(param.defaultOperand)) {
				report(
					Codes.OutParamDefault,
					`\`.out\` parameter "${param.nameToken.text}" can only default to \`_\` (an optional out: the caller may leave the name out)`,
					tokenSpan(param.nameToken),
					file,
				);
			}
		} else if (
			param.defaultOperand &&
			isBlankOperand(param.defaultOperand) &&
			!param.varToken
		) {
			report(
				Codes.OutParamDefault,
				`\`_\` is only a default for \`.out\` and \`.var\` parameters ("${param.nameToken.text}" is neither)`,
				tokenSpan(param.nameToken),
				file,
			);
		}
	}
}

// The `.out` contract: an `.out` param must be defined by the body (a label,
// an assignment, or forwarding to a nested call's `.out` position) - reads
// are additionally allowed; a plain param must not be defined or forwarded.
// An `.if` arm's definition counts (arms aren't scopes); a loop body's
// doesn't (per iteration).
function validateParams(macro: Macro, report: Reporter, file: string): void {
	if (!macro.params.length) return;
	// An `.out` argument is a fresh name the body defines - there is no
	// value for a contract to check.
	for (const param of macro.params) {
		if (param.outToken && param.contract) {
			report(
				Codes.ContractOnOut,
				`\`.out\` parameter "${param.nameToken.text}" cannot take a contract - the argument is a name the body defines, not a value`,
				getExpressionLocation(param.contract),
				file,
			);
		}
	}
	const direct = new Set<string>();
	const inArm = new Set<string>();
	// Names the body `.set`s: a plain parameter there is bound by value and
	// would read stale - it wants `.var`.
	const assigned = new Set<string>();
	const walk = (
		statements: readonly Statement[],
		insideArm: boolean,
		perIteration = false,
	): void => {
		if (perIteration) {
			// A loop body's definitions reach nobody - but its `.set`s do.
			for (const statement of statements) {
				if (statement.content?.type === "set") {
					assigned.add(statement.content.identifier.text);
				}
			}
			return;
		}
		const defs = insideArm ? inArm : direct;
		for (const statement of statements) {
			for (const label of statement.labels) defs.add(label.identifier.text);
			const content = statement.content;
			if (content?.type === "assignment") defs.add(content.identifier.text);
			if (content?.type === "set") assigned.add(content.identifier.text);
			if (content?.type === "destructure") {
				for (const local of destructureLocals(content.names)) {
					defs.add(local.text);
				}
			}
			if (content?.type === "if-block") {
				for (const arm of content.arms) walk(arm.body, true);
			}
			if (content?.type === "for-block") walk(content.body, false, true);
			if (content?.type === "repeat-block") walk(content.body, false, true);
			// A `.scope` body's definitions are the scope's members, reached
			// through its name - they define nothing at the body's level, so
			// a same-named plain param is shadowed there, not defined.
			if (content?.type === "scope-block") walk(content.body, false, true);
		}
	};
	walk(macro.body, false);
	// Forwarding into a nested call's `.out` position defines the name too.
	for (const name of nestedOutNames.get(macro) ?? []) direct.add(name);
	for (const param of macro.params) {
		const name = param.nameToken.text;
		// An `.if` arm's definition counts (arms aren't scopes; the chain
		// defines the name whichever arm wins); a `.for`/`.repeat` body's
		// doesn't (per-iteration).
		if (param.outToken) {
			if (!direct.has(name) && !inArm.has(name)) {
				report(
					Codes.OutNeverDefined,
					`\`.out\` parameter "${name}" is never defined in the macro body`,
					tokenSpan(param.nameToken),
					file,
				);
			}
		} else if (direct.has(name)) {
			report(
				Codes.ParamNeedsOut,
				`Parameter "${name}" is defined in the macro body - declare it \`.out\``,
				tokenSpan(param.nameToken),
				file,
			);
		} else if (!param.varToken && assigned.has(name)) {
			report(
				Codes.ParamNeedsVar,
				`Parameter "${name}" is \`.set\` in the macro body - declare it \`.var\` to bind the caller's variable by name`,
				tokenSpan(param.nameToken),
				file,
			);
		}
	}
}

/**
 * Visit every occurrence of a macro param in the body - the same positions
 * substitution touches: labels and assignment names (`.out` definitions and
 * forwarding), operand and directive expressions, `.if` conditions and arm
 * bodies. An expression-macro definition's own params shadow the code
 * macro's inside its body expression.
 */
function recordParamUses(
	macro: Macro,
	visit: (token: Token<"identifier">) => void,
): void {
	const params = new Set(macro.params.map((p) => p.nameToken.text));
	const visitIf = (token: Token<"identifier">): void => {
		if (params.has(token.text)) visit(token);
	};
	const walkExpr = (
		expression: Expression,
		shadowed?: ReadonlySet<string>,
	): void => {
		forEachIdentifier(expression, (token) => {
			if (!shadowed?.has(token.text)) visitIf(token);
		});
	};
	// A contract reference is a use - `len: len <= .sizeof(dst)` uses both.
	for (const param of macro.params) {
		if (param.contract) walkExpr(param.contract);
	}
	const walk = (statements: readonly Statement[]): void => {
		for (const statement of statements) {
			for (const label of statement.labels) visitIf(label.identifier);
			const content = statement.content;
			switch (content?.type) {
				case "byte":
				case "word":
				case "addr-data":
				case "rttrace":
				case "rtassert":
				case "reference":
				case "ignore":
					for (const [expression] of content.list) walkExpr(expression);
					break;
				case "org":
					walkExpr(content.expression);
					break;
				case "res":
					walkExpr(content.count);
					if (content.fill) walkExpr(content.fill);
					break;
				case "define-segment":
					walkExpr(content.name);
					for (const attribute of content.attributes) {
						walkExpr(attribute.value);
					}
					break;
				case "emit":
				case "emplace":
				case "discard":
					walkExpr(content.name);
					break;
				case "assignment": {
					visitIf(content.identifier);
					const shadowed = content.params
						? new Set(content.params.map((p) => p.nameToken.text))
						: undefined;
					walkExpr(content.expression, shadowed);
					for (const attribute of content.attributes) {
						walkExpr(attribute.value);
					}
					break;
				}
				case "set":
					// The target is a reference (a param can't be one, but the
					// walk is uniform); the value is an expression.
					walkExpr(content.identifier);
					walkExpr(content.expression);
					break;
				case "instruction":
					for (const operand of content.operands) {
						if (operand.type !== "accumulator-operand") {
							walkExpr(operand.expression);
						}
					}
					break;
				case "if-block":
					for (const arm of content.arms) {
						if (arm.condition) walkExpr(arm.condition);
						walk(arm.body);
					}
					break;
				case "for-block":
					walkExpr(content.iterable);
					walk(content.body);
					break;
				case "repeat-block":
					walkExpr(content.count);
					walk(content.body);
					break;
				case "scope-block":
					walk(content.body);
					break;
				case "error-directive":
					walkExpr(content.message);
					if (content.anchor) walkExpr(content.anchor);
					break;
				case "segment":
				case "push":
				case "rtchannel":
				case "segment-map":
					walkExpr(content.expression);
					break;
				default:
					break;
			}
		}
	};
	walk(macro.body);
	for (const param of macro.params) {
		const operand = param.defaultOperand;
		if (operand && operand.type !== "accumulator-operand") {
			walkExpr(operand.expression);
		}
	}
}

/**
 * Append the splice site - the param occurrence at `origin` this argument
 * replaces - to the cloned expression's anchor token, outermost-first: each
 * expansion level appends, so the chain reads from the original call inward.
 * Expansion-path diagnostics underline these (the value as written at each
 * hop) rather than the calls around them.
 */
function recordSplice(
	clone: Expression,
	occurrence: { start: number; end: number },
	origin: string,
): void {
	const anchor = getExpressionAnchorToken(clone);
	if (!anchor) return;
	anchor.substitutedAt = [
		...(anchor.substitutedAt ?? []),
		{ file: origin, start: occurrence.start, end: occurrence.end },
	];
}

/**
 * Chain the call site onto each expanded statement's trail (innermost
 * first): a body statement expanded through nested calls remembers every hop
 * back to the original source-level call, for diagnostic narration.
 */
function attachTrail(
	body: Statement[],
	call: Statement,
	macro: Macro,
	mnemonic: Token<"identifier">,
	file: string,
	anchor: number,
	span?: { end: number },
): void {
	const site: ExpansionSite = {
		macro: macro.nameToken.text,
		// A body call's mnemonic is origin-stamped; a source-level call's
		// tokens live in the module being expanded.
		file: mnemonic.origin ?? file,
		start: mnemonic.start,
		end: span?.end ?? mnemonic.end,
		anchor,
	};
	const expansionTrail = [site, ...(call.expansionTrail ?? [])];
	// `.if` arms included: their statements are collected individually, so
	// each carries the trail itself.
	const stamp = (statements: Statement[]): void => {
		for (let i = 0; i < statements.length; i++) {
			statements[i] = { ...statements[i]!, expansionTrail };
			const content = statements[i]!.content;
			if (content?.type === "if-block") {
				for (const arm of content.arms) stamp(arm.body);
			}
			if (content?.type === "for-block") stamp(content.body);
			if (content?.type === "repeat-block") stamp(content.body);
			if (content?.type === "scope-block") stamp(content.body);
		}
	};
	stamp(body);
}

/**
 * `*` in a call's arguments means the location counter *at the call*: stamp
 * each with the expansion's id (the collector records that location under
 * it). A `*` that arrived through an outer call keeps the outer stamp - it
 * was written at that call.
 */
function anchorStars(args: readonly Operand[], anchor: number): void {
	for (const arg of args) {
		if (arg.type === "accumulator-operand") {
			continue;
		}
		forEachIdentifier(
			arg.expression,
			() => {},
			(star) => {
				if (star.anchor === undefined) star.anchor = anchor;
			},
		);
	}
}

// A contract that is *syntactically* a bare name - an identifier, a `::`
// path, or a builtin reference - is applied to its own parameter:
// `message: .is_string` means `.is_string(message)`. Anything else is used
// as written (it names the parameter itself). Decided on syntax, before
// substitution, so no runtime function-detection is involved.
export function isBareNameContract(expr: Expression): boolean {
	return (
		expr.type === "identifier" ||
		expr.type === "builtin-reference" ||
		(expr.type === "member-expression" && isBareNameContract(expr.object))
	);
}

export function sugaredContract(
	contract: Expression,
	param: { nameToken: Token<"identifier"> },
): Expression {
	if (!isBareNameContract(contract)) return contract;
	const at = getExpressionLocation(contract);
	const token = { start: at[0], end: at[1], origin: undefined };
	return {
		type: "call-expression",
		callee: contract,
		openingBracketToken: { ...token, type: "(", text: "(" },
		args: [{ ...param.nameToken }],
		closingBracketToken: { ...token, type: ")", text: ")" },
	};
}

/** The expansion whose body is being substituted (see `BuiltinCall.expansion`). */
let currentExpansion: number | undefined;

function expandCall(
	macro: Macro,
	definingId: string,
	memberSubst: ReadonlyMap<string, string>,
	args: Operand[],
	gensym: () => number,
	/** The expansion's id - the arguments' cells are keyed under it. */
	anchor: number,
	report: Reporter,
	/** The defining module's source, for the contract text in diagnostics. */
	source?: string,
	/** The module whose text the call statement is - where unstamped
	 * argument tokens live (contract violations point at the argument). */
	callerId?: string,
	/** Which parameter indexes took their default. */
	defaulted?: ReadonlySet<number>,
): Statement[] {
	const subst = new Map<string, Substitution>();
	const suffix = `@${gensym()}`;
	macro.params.forEach((param, i) => {
		const arg = args[i]!;
		// A discarded `.out` (`_` given, or the `= _` default taken): the
		// body's definition lands under an unspellable per-expansion local,
		// like any hygienic local (the unused-symbol lint skips it).
		if (param.outToken && isBlankOperand(arg)) {
			subst.set(param.nameToken.text, {
				kind: "rename",
				name: `_@${param.nameToken.text}${suffix}`,
			});
			return;
		}
		// A `.var` parameter binds by *name*: no cell, the identifier splices
		// as written, so `.set` writes the caller's variable and every read
		// sees its current value.
		if (param.varToken) {
			// Discarded (`_` given, or the `= _` default): no variable - the
			// body's `.set`s of it are dropped and its reads are `.null`.
			subst.set(
				param.nameToken.text,
				isBlankOperand(arg)
					? { kind: "discarded-var" }
					: { kind: "operand", operand: arg },
			);
			return;
		}
		subst.set(param.nameToken.text, {
			kind: "operand",
			operand: arg,
			cell: `${anchor}/${i}`,
			...(param.spread && { spread: true as const }),
			...(param.operandToken && { promotes: true as const }),
		});
	});
	for (const name of localNames(macro)) {
		if (!subst.has(name)) {
			subst.set(name, { kind: "rename", name: name + suffix });
		}
	}
	// A macro defined inside a `.scope`: free names that match the defining
	// scopes' members qualify to their table spellings, so the body resolves
	// in its defining scope wherever the expansion lands. Params and body
	// locals shadow members, like any inner binding.
	for (const [plain, qualified] of memberSubst) {
		if (!subst.has(plain)) {
			subst.set(plain, { kind: "rename", name: qualified });
		}
	}

	// Clone the template so substitution (which mutates) is per-expansion.
	const body = structuredClone(macro.body);
	const outerExpansion = currentExpansion;
	currentExpansion = anchor;
	try {
		for (const statement of body) {
			substituteStatement(statement, subst, definingId, report);
		}
	} finally {
		currentExpansion = outerExpansion;
	}
	// Arguments by value: one synthetic touch per argument at the head of
	// the expansion evaluates its cell where the call stands (see the
	// collector); the body's occurrences then read the memo. A blank `_`
	// and an `.out` name have nothing to evaluate.
	const checks: Statement[] = [];
	for (const [i, param] of macro.params.entries()) {
		const arg = args[i]!;
		if (param.outToken || param.varToken || isBlankOperand(arg)) continue;
		const occurrence = structuredClone(param.nameToken);
		const expression = substituteExpr(occurrence, subst, definingId, report);
		if (expression === occurrence) continue; // not an operand (unreachable)
		checks.push({
			type: "statement",
			labels: [],
			content: { type: "argument-touch", expression },
			newline: null,
		});
	}
	// Parameter contracts: one synthetic check statement per contract, at
	// the head of the expansion - evaluated per pass where the call stands
	// (see the collector). Arguments splice in like body text.
	for (const [i, param] of macro.params.entries()) {
		if (!param.contract || param.outToken) continue;
		const contractSpan = getExpressionLocation(param.contract);
		const expression = substituteExpr(
			structuredClone(sugaredContract(param.contract, param)),
			subst,
			definingId,
			report,
		);
		// A violation points at the argument as written - or at the default
		// the call took, in the macro's header.
		const arg = args[i]!;
		const anchor =
			arg.type === "accumulator-operand"
				? arg.accumulatorToken
				: getExpressionAnchorToken(arg.expression);
		checks.push({
			type: "statement",
			labels: [],
			content: {
				type: "contract-check",
				expression,
				macroName: macro.nameToken.text,
				paramName: param.nameToken.text,
				contractSpan,
				contractFile: definingId,
				// A bare-name contract reports in its applied form:
				// `.is_string(buffer)`, not `.is_string`.
				contractText: source
					? source.slice(contractSpan[0], contractSpan[1]) +
						(isBareNameContract(param.contract)
							? `(${param.nameToken.text})`
							: "")
					: undefined,
				argSpan: getOperandLocation(arg),
				argFile: anchor?.origin ?? callerId ?? definingId,
				...(defaulted?.has(i) && { defaulted: true as const }),
			},
			newline: null,
		});
	}
	body.unshift(...checks);
	return body;
}

// Names defined inside the body (labels and assignments, `.if` arms
// included) are local to each expansion; references to anything else bind in
// the defining module. A `.scope`'s *members* are the exception: they are
// hygienic through the scope name alone (the name renames per expansion, or
// the scope-scoping pass gensyms an anonymous one), so they keep their plain
// spelling - which is what lets `Scope::member` written in the body find the
// member after qualification. Non-member locals nested deeper inside a scope
// body (`.if`-arm and `.for`/`.repeat` definitions) still rename per
// expansion as usual.
// A body's definitions through nested calls: an identifier in a callee's
// `.out` position (positional or by keyword) is defined by the expansion as
// much as a label is - so it is a body local (hygienic per expansion), and
// the static walk of an uncalled body knows the name. Computed once per
// macro, when every callee's signature is known.
const nestedOutNames = new WeakMap<Macro, ReadonlySet<string>>();

function collectNestedOutNames(
	macro: Macro,
	getMacro: (name: string) => Macro | undefined,
): Set<string> {
	const names = new Set<string>();
	const walk = (statements: readonly Statement[]): void => {
		for (const statement of statements) {
			const content = statement.content;
			if (!content) continue;
			if (content.type === "if-block") {
				for (const arm of content.arms) walk(arm.body);
			} else if (
				content.type === "for-block" ||
				content.type === "repeat-block" ||
				content.type === "scope-block"
			) {
				walk(content.body);
			} else if (content.type === "instruction") {
				const callee = getMacro(content.mnemonic.text);
				if (!callee) continue;
				content.operands.forEach((operand, i) => {
					const keyword = content.argNames?.[i];
					const param = keyword
						? callee.params.find((p) => p.nameToken.text === keyword.text)
						: callee.params[i];
					if (
						param?.outToken &&
						operand.type === "simple-operand" &&
						operand.expression.type === "identifier" &&
						operand.expression.text !== "_"
					) {
						names.add(operand.expression.text);
					}
				});
			}
		}
	};
	walk(macro.body);
	return names;
}

function localNames(macro: Macro): Set<string> {
	const body = macro.body;
	const names = new Set(nestedOutNames.get(macro) ?? []);
	const walk = (
		statements: readonly Statement[],
		atScopeLevel: boolean,
	): void => {
		for (const statement of statements) {
			if (!atScopeLevel) {
				for (const label of statement.labels) names.add(label.identifier.text);
			}
			const content = statement.content;
			if (content?.type === "assignment" && !atScopeLevel) {
				names.add(content.identifier.text);
			}
			if (content?.type === "destructure" && !atScopeLevel) {
				for (const local of destructureLocals(content.names)) {
					names.add(local.text);
				}
			}
			if (content?.type === "if-block") {
				for (const arm of content.arms) walk(arm.body, false);
			}
			if (content?.type === "for-block") {
				names.add(content.nameToken.text);
				walk(content.body, false);
			}
			if (content?.type === "repeat-block") walk(content.body, false);
			if (content?.type === "scope-block") {
				if (!atScopeLevel && content.nameToken) {
					names.add(content.nameToken.text);
				}
				walk(content.body, true);
			}
		}
	};
	walk(body, false);
	return names;
}

// A qualified scope's members, as written -> as qualified. The plain
// spelling is the qualified one minus the scope-name prefix; hygiene-renamed
// definitions (local labels, arm/iteration locals) are unspellable and
// excluded.
function scopeMemberSubst(block: {
	scopeName?: string | undefined;
	body: Statement[];
}): Map<string, string> {
	const subst = new Map<string, string>();
	const prefix = block.scopeName! + SEP;
	for (const qualified of directNames(block.body)) {
		if (!qualified.startsWith(prefix)) continue;
		const plain = qualified.slice(prefix.length);
		if (plain.includes("@") || plain.includes(SEP)) continue;
		subst.set(plain, qualified);
	}
	return subst;
}

// Names defined directly by these statements - labels, assignments, and
// named `.scope`s, but NOT inside nested `.if` blocks (those belong to the
// nested arms) or block bodies.
/** A statically-spelled path (`Scope`, `lib::Scope`), or undefined. */
function pathSegments(expr: Expression): string[] | undefined {
	if (expr.type === "identifier") return [expr.text];
	if (expr.type === "member-expression") {
		const head = pathSegments(expr.object);
		return head ? [...head, expr.member.text] : undefined;
	}
	return undefined;
}

export function directNames(statements: readonly Statement[]): Set<string> {
	const names = new Set<string>();
	for (const statement of statements) {
		for (const label of statement.labels) names.add(label.identifier.text);
		const content = statement.content;
		if (content?.type === "assignment") names.add(content.identifier.text);
		if (content?.type === "destructure") {
			for (const local of destructureLocals(content.names)) {
				names.add(local.text);
			}
		}
		if (content?.type === "scope-block" && content.nameToken) {
			names.add(content.nameToken.text);
		}
	}
	return names;
}

// The substitution maps form a chain through nested `.scope` blocks: each
// block's map is a copy of its parent's minus the block's own members.
// `.outer::` walks it (see `substituteExpr`). A map with no parent is a pass
// root - a macro expansion's, or (marked) a `qualifyScope` run's.
const substParent = new WeakMap<
	Map<string, Substitution>,
	Map<string, Substitution>
>();
const scopeRoots = new WeakSet<Map<string, Substitution>>();

// A call's labels, carried onto its expansion's first statement: one more
// hop removed from that statement's trail than they were from the call's.
function carried(labels: readonly Label[]): Label[] {
	return labels.map((l) => ({ ...l, depthHops: (l.depthHops ?? 0) + 1 }));
}

// A spliced argument means what it meant where the caller wrote it: mark
// its identifiers so later scope qualification leaves them alone.
function fixIdentifiers(expr: Expression): void {
	visitExpression(expr, (sub) => {
		if (sub.type === "identifier") sub.fixed = true;
	});
}

function substituteStatement(
	statement: Statement,
	subst: Map<string, Substitution>,
	origin: string,
	report: Reporter,
): void {
	for (const label of statement.labels) {
		label.identifier = substituteName(label.identifier, subst, origin, report);
	}
	// `.set` of a discarded `.var` parameter: nothing to set - the statement
	// goes (its labels stay).
	if (
		statement.content?.type === "set" &&
		subst.get(statement.content.identifier.text)?.kind === "discarded-var"
	) {
		statement.content = null;
		return;
	}
	if (statement.content) {
		substituteContent(statement.content, subst, origin, report);
	}
}

// A defining occurrence (a label or an assignment name). A param here must be
// bound to a plain identifier - that's the outward channel: the definition
// lands under the caller's name, in the caller's scope.
function substituteName(
	identifier: Token<"identifier">,
	subst: Map<string, Substitution>,
	origin: string,
	report: Reporter,
): Token<"identifier"> {
	const s = subst.get(identifier.text);
	// A renamed local is stamped like a free name: its token spans the macro's
	// source, so its definition must live in the macro's module for spans and
	// scope to agree (definition-site queries rely on this).
	if (s?.kind === "rename") {
		return {
			...identifier,
			text: s.name,
			origin: identifier.origin ?? origin,
			...(s.local && { local: true as const }),
		};
	}
	if (s?.kind === "operand" || s?.kind === "discarded-var") {
		const name = s.kind === "operand" ? nameOfOperand(s.operand) : undefined;
		if (name) {
			const clone = structuredClone(name);
			recordSplice(clone, identifier, origin);
			return clone;
		}
		report(
			Codes.ArgumentMustBeIdentifier,
			`Macro argument for "${identifier.text}" defines a name and must be a plain identifier`,
			tokenSpan(identifier),
			origin,
		);
	}
	return identifier;
}

function substituteContent(
	content: StatementContent,
	subst: Map<string, Substitution>,
	origin: string,
	report: Reporter,
): void {
	switch (content.type) {
		case "arm-sentinel":
			// Defining occurrences: renamed like labels (scope qualification,
			// hygiene) so the sentinel names the same symbol the arm would.
			content.names = content.names.map((name) =>
				substituteName(name, subst, origin, report),
			);
			break;
		case "byte":
		case "word":
		case "addr-data":
			content.list = content.list.map(([e, comma]) => [
				substituteExpr(e, subst, origin, report),
				comma,
			]);
			break;
		case "rttrace":
		case "rtassert":
		case "reference":
		case "ignore":
			// Stamped like `.error`: a body directive's record and diagnostics
			// attribute to the macro's file.
			content.keywordToken.origin = content.keywordToken.origin ?? origin;
			content.list = content.list.map(([e, comma]) => [
				substituteExpr(e, subst, origin, report),
				comma,
			]);
			break;
		case "org":
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
			);
			break;
		case "res":
			content.count = substituteExpr(content.count, subst, origin, report);
			if (content.fill) {
				content.fill = substituteExpr(content.fill, subst, origin, report);
			}
			break;
		case "destructure": {
			// The locals are defining occurrences (renamed per expansion like
			// any body definition); the right-hand side and the defaults are
			// ordinary expressions.
			for (const entry of content.names) {
				const local = entry.localToken ?? entry.nameToken;
				const substituted = substituteName(local, subst, origin, report);
				// The key stays as written - only the local binding renames, so
				// a shorthand `{ one }` becomes the explicit `{ one: one@3 }`.
				if (substituted !== local) entry.localToken = substituted;
				if (entry.defaultExpression) {
					entry.defaultExpression = substituteExpr(
						entry.defaultExpression,
						subst,
						origin,
						report,
					);
				}
			}
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
			);
			break;
		}
		case "assignment": {
			// An expression macro's params shadow the (code) macro's substitution
			// inside its body - `F(x) = x + 1` keeps its own `x`.
			const shadowed = content.params
				? new Set(content.params.map((p) => p.nameToken.text))
				: undefined;
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
				shadowed,
			);
			// The attribute tail's values are expressions like any other.
			content.attributes = content.attributes.map((attribute) => ({
				...attribute,
				value: substituteExpr(attribute.value, subst, origin, report),
			}));
			content.identifier = substituteName(
				content.identifier,
				subst,
				origin,
				report,
			);
			break;
		}
		case "set": {
			// The target is a *reference*: a body-local `.var` renames with
			// its definition (hygiene), an outer one keeps its name and gets
			// the writing module stamped, like any free name. A param in
			// target position would splice an argument expression - not a
			// name - so it's rejected.
			let target = substituteExpr(content.identifier, subst, origin, report);
			// A forwarded name arrives in its cell; the name is what counts.
			if (
				target.type === "argument" &&
				target.expression.type === "identifier"
			) {
				target = target.expression;
			}
			if (target.type === "identifier") {
				content.identifier = target;
			} else {
				report(
					Codes.ArgumentMustBeIdentifier,
					"`.set` needs a symbol name - a macro argument cannot be the target",
					tokenSpan(content.identifier),
					origin,
				);
			}
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
			);
			content.setToken.origin = content.setToken.origin ?? origin;
			break;
		}
		case "instruction":
			// Stamp the mnemonic like the `.if`/`.error` keywords: it marks
			// the statement as macro-expanded and carries the body's file, so
			// encode-time diagnostics attribute (and note) the expansion site.
			content.mnemonic.origin = content.mnemonic.origin ?? origin;
			content.operands = content.operands.map((operand) =>
				substituteOperand(operand, subst, origin, report),
			);
			break;
		case "if-block":
			// One map for the whole block is right here: macro params substitute
			// everywhere, and arm-local visibility is the later arm-scoping
			// pass's job. The keywords get origin-stamped so diagnostics whose
			// span is the keyword itself attribute to the macro's file.
			for (const arm of content.arms) {
				arm.keyword.origin = arm.keyword.origin ?? origin;
				if (arm.condition) {
					arm.condition = substituteExpr(arm.condition, subst, origin, report);
				}
				for (const statement of arm.body) {
					substituteStatement(statement, subst, origin, report);
				}
			}
			break;
		case "define-segment":
			// The attribute tail substitutes like a definition's; the tokens
			// stamp so segment diagnostics attribute to the macro's file.
			content.attributes = content.attributes.map((attribute) => ({
				...attribute,
				value: substituteExpr(attribute.value, subst, origin, report),
			}));
			content.defineSegmentToken.origin =
				content.defineSegmentToken.origin ?? origin;
			content.name = substituteExpr(content.name, subst, origin, report);
			break;
		case "emit":
		case "emplace":
		case "discard": {
			// The name expression substitutes like any other; the keyword
			// stamps, so segment diagnostics (unknown/never-placed/discarded)
			// reported from these spans attribute to the macro's file.
			const keyword =
				content.type === "emit"
					? content.emitToken
					: content.type === "emplace"
						? content.emplaceToken
						: content.discardToken;
			keyword.origin = keyword.origin ?? origin;
			content.name = substituteExpr(content.name, subst, origin, report);
			break;
		}
		case "scope-block": {
			content.scopeToken.origin = content.scopeToken.origin ?? origin;
			// The scope's name is a defining occurrence - a macro-body-local
			// scope renames per expansion like any body-local definition.
			if (content.nameToken) {
				content.nameToken = substituteName(
					content.nameToken,
					subst,
					origin,
					report,
				);
			}
			// The scope's own members shadow outer substitutions: a member is
			// reached through the scope name (which *was* substituted above),
			// so renaming its occurrences from outside would detach them from
			// the qualification the scope-scoping pass applies later.
			const members = directNames(content.body);
			const inner = new Map(subst);
			for (const name of members) inner.delete(name);
			substParent.set(inner, subst);
			// Not substituted means not stamped either - so stamp the members'
			// defining occurrences here: they must live in the same module as
			// the (renamed, stamped) scope name, or the scope's dictionary can't
			// find them when the macro is expanded from another module.
			for (const statement of content.body) {
				for (const label of statement.labels) {
					label.identifier.origin = label.identifier.origin ?? origin;
				}
				const c = statement.content;
				if (c?.type === "assignment") {
					c.identifier.origin = c.identifier.origin ?? origin;
				}
				if (c?.type === "destructure") {
					for (const local of destructureLocals(c.names)) {
						local.origin = local.origin ?? origin;
					}
				}
				if (c?.type === "scope-block" && c.nameToken) {
					c.nameToken.origin = c.nameToken.origin ?? origin;
				}
			}
			for (const statement of content.body) {
				substituteStatement(statement, inner, origin, report);
			}
			break;
		}
		case "repeat-block":
			content.repeatToken.origin = content.repeatToken.origin ?? origin;
			content.count = substituteExpr(content.count, subst, origin, report);
			for (const statement of content.body) {
				substituteStatement(statement, subst, origin, report);
			}
			break;
		case "for-block": {
			content.forToken.origin = content.forToken.origin ?? origin;
			content.iterable = substituteExpr(
				content.iterable,
				subst,
				origin,
				report,
			);
			// The loop variable shadows a same-named macro param inside the
			// body - it binds per iteration, not at expansion.
			let bodySubst = subst;
			if (subst.has(content.nameToken.text)) {
				bodySubst = new Map(subst);
				bodySubst.delete(content.nameToken.text);
			}
			for (const statement of content.body) {
				substituteStatement(statement, bodySubst, origin, report);
			}
			break;
		}
		case "error-directive":
			content.errorToken.origin = content.errorToken.origin ?? origin;
			content.message = substituteExpr(content.message, subst, origin, report);
			if (content.anchor) {
				content.anchor = substituteExpr(content.anchor, subst, origin, report);
			}
			break;
		case "assert-directive":
			content.assertToken.origin = content.assertToken.origin ?? origin;
			content.condition = substituteExpr(
				content.condition,
				subst,
				origin,
				report,
			);
			if (content.message) {
				content.message = substituteExpr(
					content.message,
					subst,
					origin,
					report,
				);
			}
			if (content.anchor) {
				content.anchor = substituteExpr(content.anchor, subst, origin, report);
			}
			break;
		case "segment":
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
			);
			break;
		case "rtchannel":
		case "segment-map":
			content.keywordToken.origin = content.keywordToken.origin ?? origin;
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
			);
			break;
		case "push":
			// The keyword is stamped so an unpopped-push error from a body
			// attributes to the macro's file.
			content.pushToken.origin = content.pushToken.origin ?? origin;
			content.expression = substituteExpr(
				content.expression,
				subst,
				origin,
				report,
			);
			break;
		// Emit/emplace/discard directives carry no substitutable expressions;
		// macro are rejected from bodies at collection.
		default:
			break;
	}
}

// A param standing alone in operand position (`lda src`) splices the whole
// argument operand, shape included. A param inside a composite operand
// (`#src`, `src,x`, `(src),y`) is in expression position - `substituteExpr`
// type-checks it there.
/**
 * Wrap a spliced argument expression in its cell (see `ArgumentExpression`).
 * `shape` is the position the argument lands in: a memory operand (simple
 * or indexed/indirect) promotes an all-literal integer to an address, an
 * immediate keeps a number. No cell while defaults are being filled (the
 * earlier arguments splice raw there), and the blank `_` stays the literal
 * `_` so an inner call still sees a blank.
 */
function cellOf(
	expression: Expression,
	shape: Operand["type"],
	s: Extract<Substitution, { kind: "operand" }>,
): Expression {
	if (s.cell === undefined) return expression;
	if (expression.type === "identifier" && expression.text === "_") {
		return expression;
	}
	// Promotion - an all-literal integer argument becomes a place - where
	// the position says so: a memory shape (`1234,y` - the caller wrote an
	// operand) always; a simple argument only for an `.operand` parameter
	// (the callee declared the position - on by default it would tax every
	// integer-taking macro with `.int(v)`); an immediate never. Nothing is
	// checked here: what a parameter accepts is its contract's business.
	const promote: "value" | "items" | false = s.spread
		? s.promotes
			? "items"
			: false
		: shape === "immediate-operand"
			? false
			: shape === "simple-operand" && !s.promotes
				? false
				: "value";
	return { type: "argument", expression, cell: s.cell, promote };
}

function substituteOperand(
	operand: Operand,
	subst: Map<string, Substitution>,
	origin: string,
	report: Reporter,
	shadowed?: ReadonlySet<string>,
): Operand {
	if (operand.type === "accumulator-operand") {
		return operand;
	}
	if (
		operand.type === "simple-operand" &&
		operand.expression.type === "identifier" &&
		!shadowed?.has(operand.expression.text)
	) {
		const s = subst.get(operand.expression.text);
		if (s?.kind === "operand") {
			const clone = structuredClone(s.operand);
			if (clone.type !== "accumulator-operand") {
				recordSplice(clone.expression, operand.expression, origin);
				fixIdentifiers(clone.expression);
				clone.expression = cellOf(clone.expression, clone.type, s);
			}
			return clone;
		}
	}
	const result = {
		...operand,
		expression: substituteExpr(
			operand.expression,
			subst,
			origin,
			report,
			shadowed,
		),
	} as Operand;
	// A body-written shape's punctuation is stamped like literals, so
	// diagnostics widen to the whole operand only when its tokens agree on
	// a file. (A whole-operand splice returned above keeps caller tokens.)
	for (const token of getOperandPunctuationTokens(result)) {
		token.origin = token.origin ?? origin;
	}
	return result;
}

function substituteExpr(
	expr: Expression,
	subst: Map<string, Substitution>,
	origin: string,
	report: Reporter,
	shadowed?: ReadonlySet<string>,
): Expression {
	switch (expr.type) {
		case "identifier": {
			// Binding already decided (a splice, a lowered `.outer::`).
			if (expr.fixed) return expr;
			// An expression-macro param: neither substituted nor stamped - it
			// binds at application time.
			if (shadowed?.has(expr.text)) return expr;
			const s = subst.get(expr.text);
			if (s?.kind === "discarded-var") {
				return {
					type: "null-literal",
					nullToken: { ...expr, type: "null", text: ".null" },
				};
			}
			if (s?.kind === "operand") {
				// Operand is a super-type of simple values: only a simple operand
				// (a plain expression) has a value usable inside an expression.
				if (s.operand.type === "simple-operand") {
					const clone = structuredClone(s.operand.expression);
					recordSplice(clone, expr, origin);
					fixIdentifiers(clone);
					return cellOf(clone, "simple-operand", s);
				}
				// A shaped argument becomes an operand *value* - introspectable
				// with the operand builtins, coercible back in operand position.
				const operand = structuredClone(s.operand);
				const literal: Expression = { type: "operand-literal", operand };
				recordSplice(literal, expr, origin);
				fixIdentifiers(literal);
				if (operand.type !== "accumulator-operand") {
					operand.expression = cellOf(operand.expression, operand.type, s);
				}
				return literal;
			}
			// Stamped like the defining occurrence in `substituteName`, so
			// renamed references resolve where the renamed definition lands.
			if (s?.kind === "rename") {
				return { ...expr, text: s.name, origin: expr.origin ?? origin };
			}
			// A free name binds where the macro was defined (hygiene). An already
			// stamped identifier (from an outer expansion's argument) keeps its
			// binding.
			return { ...expr, origin: expr.origin ?? origin };
		}
		case "outer-expression": {
			// `name` as it reads `levels` scopes out: walk the map chain that
			// far and apply what that level has for it. The chain's root is a
			// macro expansion's (params, body locals) or a qualifyScope run's
			// (that scope's members). Landing on a map that lacks the name
			// leaves the form for a later pass - except at a qualifyScope root
			// (or one step past it), where the remaining meaning is the
			// surrounding level's plain name, marked so the scopes in between
			// can't capture it.
			if (shadowed?.has(expr.name.text)) return expr;
			let map = subst;
			let walked = 0;
			while (walked < expr.levels) {
				const parent = substParent.get(map);
				if (!parent) break;
				map = parent;
				walked++;
			}
			const atRoot = !substParent.has(map);
			const remaining = expr.levels - walked;
			const stampedName: Token<"identifier"> = {
				...expr.name,
				origin: expr.name.origin ?? origin,
			};
			if (remaining === 0 && map.has(expr.name.text)) {
				return substituteExpr(stampedName, map, origin, report, shadowed);
			}
			if (atRoot && scopeRoots.has(map) && remaining <= 1) {
				return { ...stampedName, fixed: true };
			}
			if (atRoot && remaining > 0) {
				report(
					Codes.OuterBeyondScopes,
					scopeRoots.has(map)
						? "`.outer::` steps past the outermost `.scope` here"
						: "`.outer::` steps past the macro body - it counts the `.scope` blocks inside it",
					[expr.outerToken.start, expr.name.end],
					expr.outerToken.origin ?? origin,
				);
				return { ...stampedName, fixed: true };
			}
			return {
				...expr,
				outerToken: {
					...expr.outerToken,
					origin: expr.outerToken.origin ?? origin,
				},
				name: stampedName,
			};
		}
		case "prefix-expression":
		case "weak-expression":
		case "spread-expression":
			return {
				...expr,
				expression: substituteExpr(
					expr.expression,
					subst,
					origin,
					report,
					shadowed,
				),
			};
		case "infix-expression":
			return {
				...expr,
				// The operator stamps too: it is the span of a mixed-source
				// expression's diagnostics (a spliced argument beside body text).
				operator: { ...expr.operator, origin: expr.operator.origin ?? origin },
				left: substituteExpr(expr.left, subst, origin, report, shadowed),
				right: substituteExpr(expr.right, subst, origin, report, shadowed),
			};
		case "conditional-expression":
			return {
				...expr,
				condition: substituteExpr(
					expr.condition,
					subst,
					origin,
					report,
					shadowed,
				),
				thenExpression: substituteExpr(
					expr.thenExpression,
					subst,
					origin,
					report,
					shadowed,
				),
				elseExpression: substituteExpr(
					expr.elseExpression,
					subst,
					origin,
					report,
					shadowed,
				),
			};
		case "grouped-expression":
			return {
				...expr,
				expression: substituteExpr(
					expr.expression,
					subst,
					origin,
					report,
					shadowed,
				),
			};
		case "member-expression":
			return {
				...expr,
				object: substituteExpr(expr.object, subst, origin, report, shadowed),
			};
		case "segment-expression":
			return {
				...expr,
				segmentToken: {
					...expr.segmentToken,
					origin: expr.segmentToken.origin ?? origin,
				},
				argument: expr.argument
					? substituteExpr(expr.argument, subst, origin, report, shadowed)
					: undefined,
			};
		case "builtin-call":
			return {
				...expr,
				// A body's `.unique` is per expansion, like a body local.
				...(expr.nameToken.type === "unique" &&
					expr.expansion === undefined &&
					currentExpansion !== undefined && { expansion: currentExpansion }),
				nameToken: {
					...expr.nameToken,
					origin: expr.nameToken.origin ?? origin,
				},
				args: expr.args.map((argument) =>
					substituteExpr(argument, subst, origin, report, shadowed),
				),
			};
		case "argument":
			// An outer expansion's argument, already substituted and fixed.
			return expr;
		case "operand-literal":
			// Written as `.operand ...` in a body: its operand substitutes like
			// an instruction's. Synthesized from an already-substituted
			// call-site operand: nothing left to substitute.
			if (expr.operandToken) {
				return {
					...expr,
					operandToken: {
						...expr.operandToken,
						origin: expr.operandToken.origin ?? origin,
					},
					// An expression macro's own params stay shadowed inside the
					// operand too (`mode(addr) = .operand(addr,x)` in a body).
					operand: substituteOperand(
						expr.operand,
						subst,
						origin,
						report,
						shadowed,
					),
				};
			}
			return expr;
		case "rtchannel-expression":
			return {
				...expr,
				keywordToken: {
					...expr.keywordToken,
					origin: expr.keywordToken.origin ?? origin,
				},
			};
		case "target-expression":
			return {
				...expr,
				keywordToken: {
					...expr.keywordToken,
					origin: expr.keywordToken.origin ?? origin,
				},
			};
		// Runtime terms: no names to substitute, but stamped so their
		// staging/fold diagnostics attribute to the macro's file.
		case "rt-expression":
			return {
				...expr,
				rtToken: { ...expr.rtToken, origin: expr.rtToken.origin ?? origin },
			};
		case "with-expression":
			// The object is an ordinary expression; the body's names are the
			// object's members - no parameter substitution, no stamping.
			return {
				...expr,
				object: substituteExpr(expr.object, subst, origin, report, shadowed),
				colonColonToken: {
					...expr.colonColonToken,
					origin: expr.colonColonToken.origin ?? origin,
				},
			};
		case "null-literal":
			return {
				...expr,
				nullToken: {
					...expr.nullToken,
					origin: expr.nullToken.origin ?? origin,
				},
			};
		case "pop-expression":
			return {
				...expr,
				popToken: { ...expr.popToken, origin: expr.popToken.origin ?? origin },
			};
		case "dict-literal":
			return {
				...expr,
				openingBraceToken: {
					...expr.openingBraceToken,
					origin: expr.openingBraceToken.origin ?? origin,
				},
				entries: expr.entries.map((entry) => ({
					...entry,
					value: substituteExpr(entry.value, subst, origin, report, shadowed),
				})),
			};
		case "list-literal":
			return {
				...expr,
				openingBraceToken: {
					...expr.openingBraceToken,
					origin: expr.openingBraceToken.origin ?? origin,
				},
				items: expr.items.map(([item, comma]) => [
					substituteExpr(item, subst, origin, report, shadowed),
					comma,
				]),
			};
		case "index-expression":
			return {
				...expr,
				object: substituteExpr(expr.object, subst, origin, report, shadowed),
				index: substituteExpr(expr.index, subst, origin, report, shadowed),
			};
		case "call-expression":
			return {
				...expr,
				callee: substituteExpr(expr.callee, subst, origin, report, shadowed),
				args: expr.args.map((arg) =>
					substituteExpr(arg, subst, origin, report, shadowed),
				),
			};
		// Literals are anchor tokens too: stamped, a body literal's
		// diagnostics (range and mode errors) attribute to the macro's file.
		// A spliced call-site literal is never re-substituted, so it keeps
		// its own origin.
		case "decimal":
		case "hexadecimal":
		case "binary":
		case "string":
		case "character":
		case "*":
			return { ...expr, origin: expr.origin ?? origin };
		default:
			return expr;
	}
}

// Top-level defining occurrences of a module, post-expansion. Namespace
// bindings count - `ns::x` in an unexpanded body roots at `ns`.
function definedNames(statements: readonly Statement[]): Set<string> {
	const names = new Set<string>();
	for (const statement of statements) {
		for (const label of statement.labels) names.add(label.identifier.text);
		const content = statement.content;
		if (content?.type === "assignment") names.add(content.identifier.text);
		if (content?.type === "destructure") {
			for (const local of destructureLocals(content.names)) {
				names.add(local.text);
			}
		}
		if (content?.type === "import" && content.names) {
			for (const local of destructureLocals(content.names)) {
				names.add(local.text);
			}
		}
		if (content?.type === "export" && content.content?.type === "assignment") {
			names.add(content.content.identifier.text);
		}
		if (
			content?.type === "export" &&
			content.nameToken &&
			content.definesLabel
		) {
			names.add(content.nameToken.text);
		}
		if (content?.type === "import" && content.binding) {
			names.add(content.binding.text);
		}
		// A named scope is a dict-valued symbol - `Cfg::window(...)` in an
		// unexpanded body roots at `Banks`.
		const scope =
			content?.type === "scope-block"
				? content
				: content?.type === "export" && content.content?.type === "scope-block"
					? content.content
					: undefined;
		if (scope?.nameToken) names.add(scope.nameToken.text);
	}
	return names;
}

// Check an unexpanded body's free names against what's visible at the
// definition site. Arguments of nested macro calls are skipped - a param used
// as a defining occurrence would make the argument a fresh name, which only
// expanding could tell apart from a reference.
function validateBody(
	macro: Macro,
	visible: ReadonlySet<string>,
	findMacro: (
		call: Extract<StatementContent, { type: "instruction" }>,
	) => FoundMacro | undefined,
	report: Reporter,
	file: string,
): void {
	const bound = localNames(macro);
	for (const param of macro.params) bound.add(param.nameToken.text);

	const check = (expr: Expression): void => {
		switch (expr.type) {
			case "identifier":
				if (!bound.has(expr.text) && !visible.has(expr.text)) {
					report(
						Codes.UndefinedInMacroBody,
						`Undefined symbol "${expr.text}" in macro "${macro.nameToken.text}"`,
						tokenSpan(expr),
						file,
					);
				}
				break;
			case "prefix-expression":
			case "grouped-expression":
			case "weak-expression":
			case "spread-expression":
				check(expr.expression);
				break;
			case "infix-expression":
				check(expr.left);
				check(expr.right);
				break;
			case "conditional-expression":
				check(expr.condition);
				check(expr.thenExpression);
				check(expr.elseExpression);
				break;
			case "member-expression":
				check(expr.object);
				break;
			case "outer-expression":
				check(expr.name);
				break;
			case "dict-literal":
				for (const entry of expr.entries) check(entry.value);
				break;
			case "list-literal":
				for (const [item] of expr.items) check(item);
				break;
			case "index-expression":
				check(expr.object);
				check(expr.index);
				break;
			case "segment-expression":
				if (expr.argument) check(expr.argument);
				break;
			case "call-expression":
				check(expr.callee);
				for (const arg of expr.args) check(arg);
				break;
			case "operand-literal":
				// A spread's shaped item (`(src),y` forwarded in a list).
				if (expr.operand.type !== "accumulator-operand") {
					check(expr.operand.expression);
				}
				break;
			case "argument":
				check(expr.expression);
				break;
			default:
				break;
		}
	};

	const walk = (statements: readonly Statement[]): void => {
		for (const statement of statements) {
			const content = statement.content;
			if (!content) continue;
			switch (content.type) {
				case "byte":
				case "word":
				case "addr-data":
				case "rttrace":
				case "rtassert":
				case "reference":
				case "ignore":
					for (const [e] of content.list) check(e);
					break;
				case "org":
					check(content.expression);
					break;
				case "res":
					check(content.count);
					if (content.fill) check(content.fill);
					break;
				case "assignment": {
					// An expression macro's params are bound within its own body.
					const added = (content.params ?? []).filter(
						(p) => !bound.has(p.nameToken.text),
					);
					for (const p of added) bound.add(p.nameToken.text);
					check(content.expression);
					// Attribute values are discarded without ever being evaluated,
					// so an unresolvable name in one isn't an error.
					for (const p of added) bound.delete(p.nameToken.text);
					break;
				}
				case "set":
					check(content.identifier);
					check(content.expression);
					break;
				case "instruction": {
					// A nested macro call: its shape (arity, keywords, missing
					// arguments) is knowable without expanding, and so are the
					// arguments in non-`.out` positions - the `.out` contract
					// keeps a plain param from defining or forwarding a name,
					// so those arguments are references. An `.out` argument is
					// a fresh name the callee defines; skipped. Not a macro and
					// not an instruction: unknown, now rather than at some
					// future expansion.
					const nested = findMacro(content);
					if (nested) {
						const provided = matchArguments(
							content,
							nested.macro,
							report,
							file,
							true,
						);
						if (!provided) break;
						for (const [i, param] of nested.macro.params.entries()) {
							const arg = provided[i];
							if (!arg || param.outToken || isBlankOperand(arg)) continue;
							if (arg.type !== "accumulator-operand") {
								check(arg.expression);
							}
						}
						break;
					}
					// A namespaced call that resolves nowhere is reported by the
					// expansion-time walk (it names the binding); leave it.
					if (content.memberTokens?.length) break;
					const upper = content.mnemonic.text.toUpperCase();
					const isInstruction =
						content.mnemonic.text === content.mnemonic.text.toLowerCase() &&
						OPCODES[upper] !== undefined;
					if (!isInstruction) {
						const caseHint =
							OPCODES[upper] !== undefined
								? ` - mnemonics are lowercase: \`${content.mnemonic.text.toLowerCase()}\``
								: "";
						report(
							Codes.UnknownMnemonic,
							`Unknown mnemonic "${content.mnemonic.text}"${caseHint}`,
							tokenSpan(content.mnemonic),
							file,
						);
						break;
					}
					for (const operand of content.operands) {
						if (operand.type !== "accumulator-operand") {
							check(operand.expression);
						}
					}
					break;
				}
				case "if-block":
					for (const arm of content.arms) {
						if (arm.condition) check(arm.condition);
						walk(arm.body);
					}
					break;
				case "for-block":
					check(content.iterable);
					walk(content.body);
					break;
				case "repeat-block":
					check(content.count);
					walk(content.body);
					break;
				case "scope-block":
					walk(content.body);
					break;
				case "error-directive":
					check(content.message);
					break;
				case "assert-directive":
					check(content.condition);
					if (content.message) check(content.message);
					break;
				case "rtchannel":
				case "segment-map":
					check(content.expression);
					break;
				default:
					break;
			}
		}
	};
	// Contracts are body text too: their free names resolve where the macro
	// is defined.
	for (const param of macro.params) {
		if (param.contract) check(param.contract);
	}
	walk(macro.body);
}

/**
 * Scope `.if` arms - a static pass over the (macro-expanded) statement
 * stream. A name defined inside an arm (a label or an assignment) is local
 * to that arm: it's renamed with a per-arm suffix, so it can't be referenced
 * (or collide) outside. This keeps the set of outside-visible definitions
 * pass-invariant while arm selection is re-decided every pass - a label that
 * flips in and out of existence with an address-dependent condition is
 * unrepresentable rather than a hazard. The idiom for "the address of
 * whichever arm wins" is a label on the `.if` statement itself.
 *
 * Arms are also emit-only: `.import`, `.export`, and `.macro` are rejected
 * inside them.
 */
/**
 * Anonymous labels - a static rewrite that runs before everything else.
 *
 * A lone `:` defines one; `:+` refers to the next one lexically, `:++` to the
 * one after that, `:-` to the previous one, and so on. They're numbered per
 * *context* - a module's top level, or one macro body - and rewritten to
 * `:0`, `:1`, ... which no identifier can spell, so they behave like ordinary
 * private labels from there on.
 *
 * A macro body is its own context, so a body's anonymous labels can't be
 * reached from the call site and vice versa; macro hygiene then renames them
 * per expansion, so two calls in one scope don't collide. `.if` arms are *not*
 * their own context - numbering is lexical, so it can't depend on which arm
 * wins - but arm-local visibility still applies afterwards, which means a
 * reference reaching into an arm from outside resolves to nothing, like any
 * other arm-local name.
 */
export function resolveAnonymousLabels(
	modules: readonly LoadedModule[],
	report: Reporter,
): void {
	for (const module of modules) {
		for (const statement of module.statements) {
			const content = statement.content;
			const macro =
				content?.type === "macro"
					? content
					: content?.type === "export" && content.content?.type === "macro"
						? content.content
						: undefined;
			if (macro) resolveAnonymousContext(macro.body, module.id, report);
		}
		resolveAnonymousContext(module.statements, module.id, report);
	}
}

/** A numbered anonymous label (`:0`), as the first walk leaves them. */
function isAnonymousLabel(text: string): boolean {
	return (
		text.length > 1 && text[0] === ":" && text[1]! >= "0" && text[1]! <= "9"
	);
}

/** `:++` -> two forward, `:--` -> two back; undefined for anything else. */
function anonymousReference(
	text: string,
): { forward: boolean; count: number } | undefined {
	if (text.length < 2 || text[0] !== ":") return undefined;
	const sign = text[1]!;
	if (sign !== "+" && sign !== "-") return undefined;
	for (let i = 2; i < text.length; i++) {
		if (text[i] !== sign) return undefined;
	}
	return { forward: sign === "+", count: text.length - 1 };
}

function resolveAnonymousContext(
	statements: readonly Statement[],
	file: string,
	report: Reporter,
): void {
	// Walk 1: number every definition, so forward references have something
	// to point at.
	const names: string[] = [];
	walkAnonymous(statements, {
		label: (label) => {
			if (label.identifier.text !== ANONYMOUS_LABEL) return;
			const name = ANONYMOUS_LABEL + names.length;
			label.identifier = { ...label.identifier, text: name };
			names.push(name);
		},
		expression: () => {},
	});
	// Walk 2 runs even when nothing was defined, so a stray `:+` gets the
	// diagnostic it deserves instead of an undefined-symbol error.
	//
	// Resolve references against how many definitions have gone by.
	// Labels are counted before the statement's own content, so `: jmp :-`
	// refers to the label on its own line.
	let seen = 0;
	walkAnonymous(statements, {
		label: (label) => {
			if (isAnonymousLabel(label.identifier.text)) seen++;
		},
		expression: (expr) => {
			if (expr.type !== "identifier") return;
			const reference = anonymousReference(expr.text);
			if (!reference) return;
			const index = reference.forward
				? seen + reference.count - 1
				: seen - reference.count;
			const target = names[index];
			if (target === undefined) {
				const which = reference.forward ? "after" : "before";
				const nth = reference.count === 1 ? "" : `${ordinal(reference.count)} `;
				report(
					Codes.NoSuchAnonymousLabel,
					`There is no ${nth}anonymous label ${which} this point`,
					tokenSpan(expr),
					file,
				);
				return;
			}
			expr.text = target;
		},
	});
}

function ordinal(n: number): string {
	return n === 2 ? "second" : n === 3 ? "third" : n === 4 ? "fourth" : `${n}th`;
}

/**
 * Walk statements in lexical order, reporting label definitions and every
 * expression. Descends into `.if` arms (interleaving each arm's condition with
 * its body, as written) but not into macro bodies, which are numbered as their
 * own contexts.
 */
function walkAnonymous(
	statements: readonly Statement[],
	visit: {
		label: (label: Label) => void;
		expression: (expr: Expression) => void;
	},
): void {
	for (const statement of statements) {
		for (const label of statement.labels) visit.label(label);
		const content = statement.content;
		if (!content || content.type === "macro") continue;
		if (content.type === "if-block") {
			for (const arm of content.arms) {
				if (arm.condition) visitExpression(arm.condition, visit.expression);
				walkAnonymous(arm.body, visit);
			}
			continue;
		}
		if (content.type === "for-block") {
			visitExpression(content.iterable, visit.expression);
			walkAnonymous(content.body, visit);
			continue;
		}
		if (content.type === "repeat-block") {
			visitExpression(content.count, visit.expression);
			walkAnonymous(content.body, visit);
			continue;
		}
		if (content.type === "scope-block") {
			walkAnonymous(content.body, visit);
			continue;
		}
		visitContentExpressions(content, visit.expression);
	}
}

/** Every expression directly in `content` (an `if-block`'s arms excepted). */
export function visitContentExpressions(
	content: StatementContent,
	visit: (expr: Expression) => void,
): void {
	switch (content.type) {
		case "byte":
		case "word":
		case "addr-data":
		case "rttrace":
		case "rtassert":
		case "reference":
		case "ignore":
			for (const [expression] of content.list)
				visitExpression(expression, visit);
			break;
		case "org":
			visitExpression(content.expression, visit);
			break;
		case "res":
			visitExpression(content.count, visit);
			if (content.fill) visitExpression(content.fill, visit);
			break;
		case "define-segment":
			visitExpression(content.name, visit);
			for (const attribute of content.attributes) {
				visitExpression(attribute.value, visit);
			}
			break;
		case "emit":
		case "emplace":
		case "discard":
			visitExpression(content.name, visit);
			break;
		case "assignment":
			visitExpression(content.expression, visit);
			for (const attribute of content.attributes) {
				visitExpression(attribute.value, visit);
			}
			break;
		case "instruction":
			for (const operand of content.operands) {
				if (operand.type !== "accumulator-operand") {
					visitExpression(operand.expression, visit);
				}
			}
			break;
		case "error-directive":
			visitExpression(content.message, visit);
			if (content.anchor) visitExpression(content.anchor, visit);
			break;
		case "set":
			visitExpression(content.identifier, visit);
			visitExpression(content.expression, visit);
			break;
		case "assert-directive":
			visitExpression(content.condition, visit);
			if (content.message) visitExpression(content.message, visit);
			if (content.anchor) visitExpression(content.anchor, visit);
			break;
		case "rtchannel":
		case "segment-map":
			visitExpression(content.expression, visit);
			break;
		case "export":
			if (content.content) visitContentExpressions(content.content, visit);
			break;
		default:
			break; // import, segment directives, macro
	}
}

/**
 * Whether a statement's expressions carry a spliced macro argument anywhere
 * (an anchor token with a substitution site). Such a statement's diagnostics
 * depend on the call, so they narrate the expansion even when attributed to
 * the macro's own file.
 */
export function containsSplice(content: StatementContent): boolean {
	let found = false;
	visitContentExpressions(content, (expr) =>
		visitExpression(expr, (sub) => {
			if (getExpressionAnchorToken(sub)?.substitutedAt?.length) found = true;
		}),
	);
	return found;
}

/** Whether an expression carries a spliced macro argument anywhere. */
export function expressionContainsSplice(expr: Expression): boolean {
	let found = false;
	visitExpression(expr, (sub) => {
		if (getExpressionAnchorToken(sub)?.substitutedAt?.length) found = true;
	});
	return found;
}

export function visitExpression(
	expr: Expression,
	visit: (expr: Expression) => void,
): void {
	visit(expr);
	switch (expr.type) {
		case "with-expression":
			// Members only inside: the walkers (renames, stamps) stop at `(`.
			visitExpression(expr.object, visit);
			break;
		case "grouped-expression":
		case "prefix-expression":
		case "weak-expression":
		case "spread-expression":
			visitExpression(expr.expression, visit);
			break;
		case "infix-expression":
			visitExpression(expr.left, visit);
			visitExpression(expr.right, visit);
			break;
		case "conditional-expression":
			visitExpression(expr.condition, visit);
			visitExpression(expr.thenExpression, visit);
			visitExpression(expr.elseExpression, visit);
			break;
		case "list-literal":
			for (const [item] of expr.items) visitExpression(item, visit);
			break;
		case "index-expression":
			visitExpression(expr.object, visit);
			visitExpression(expr.index, visit);
			break;
		case "segment-expression":
			if (expr.argument) visitExpression(expr.argument, visit);
			break;
		case "member-expression":
			visitExpression(expr.object, visit);
			break;
		case "call-expression":
			visitExpression(expr.callee, visit);
			for (const argument of expr.args) visitExpression(argument, visit);
			break;
		case "builtin-call":
			for (const argument of expr.args) visitExpression(argument, visit);
			break;
		case "operand-literal":
			if (expr.operand.type !== "accumulator-operand") {
				visitExpression(expr.operand.expression, visit);
			}
			break;
		case "argument":
			visitExpression(expr.expression, visit);
			break;
		case "dict-literal":
			for (const entry of expr.entries) visitExpression(entry.value, visit);
			break;
		default:
			break; // literals and `*`
	}
}

/** Does `name` name a local label? Only a leading `@` counts. */
function isLocalName(name: string): boolean {
	return name.startsWith("@");
}

/**
 * Local labels (`@name`) - a static rewrite that runs *before* macro
 * expansion.
 *
 * A local label belongs to the nearest preceding non-local label and stays in
 * scope until the next one; locals written before any label belong to a
 * module-initial scope. Qualifying `@name` to `owner@name` turns them into
 * ordinary symbols, so define-once, forward references, and scoping all come
 * from machinery that already exists. Both the qualified form and the
 * module-initial owner (`@`) are unspellable, so a reference that escapes its
 * scope resolves to nothing rather than silently reaching another scope's
 * label - and it reports as the `@name` the author wrote, because an
 * out-of-scope name is left unqualified.
 *
 * Two deliberate boundaries:
 *
 * - **`.if` arms neither open nor close a scope.** An arm belongs to the scope
 *   in effect at the `.if`, so which arm wins can never change what a local
 *   label means - the same pass-invariance `scopeIfArms` exists to protect.
 *   (Arm-local visibility still applies afterwards: `scopeIfArms` renames the
 *   qualified name like any other arm definition.)
 * - **Macro bodies are left alone**, because `substituteStatement` doesn't
 *   descend into them. A body's `@name` is renamed per expansion by macro
 *   hygiene, which already makes it unique and unreachable from outside, and a
 *   body's free `@name` is caught by the definition-site free-name check.
 *   Running before expansion is what keeps the two mechanisms from colliding -
 *   in particular, it means a macro call can't silently re-point the caller's
 *   local scope, and an expanded body can't capture the caller's locals.
 */
export function scopeLocalLabels(
	modules: readonly LoadedModule[],
	report: Reporter,
): void {
	for (const module of modules) {
		// `@` is the module-initial scope: no real label starts with one, so its
		// locals (`@@name`) can't collide with any labelled scope's.
		let owner = "@";
		let run: Statement[] = [];
		const flush = () => {
			qualifyLocals(run, owner, module.id, report);
			run = [];
		};
		for (const statement of module.statements) {
			const opener = openingLabel(statement, module.id, report);
			if (opener !== undefined) {
				flush();
				owner = opener;
			}
			run.push(statement);
		}
		flush();
	}
}

// The non-local label that makes a statement start a new local scope, if any.
// Several labels on one statement are aliases, so the last one wins.
function openingLabel(
	statement: Statement,
	file: string,
	report: Reporter,
): string | undefined {
	let opener: string | undefined;
	for (const label of statement.labels) {
		if (!isLocalName(label.identifier.text)) opener = label.identifier.text;
	}
	const content = statement.content;
	if (content?.type === "export" && content.nameToken) {
		if (isLocalName(content.nameToken.text)) {
			report(
				Codes.LocalLabelExported,
				`Local label "${content.nameToken.text}" is private to its scope and cannot be exported`,
				tokenSpan(content.nameToken),
				file,
			);
		} else if (content.definesLabel) {
			opener = content.nameToken.text;
		}
	}
	return opener;
}

// Qualify every local name one scope defines, across the whole scope - so a
// local may be referenced before it is defined, like any other symbol.
function qualifyLocals(
	statements: readonly Statement[],
	owner: string,
	file: string,
	report: Reporter,
): void {
	const defined = new Set<string>();
	collectLocalDefinitions(statements, defined);
	if (!defined.size) return;
	const subst = new Map<string, Substitution>();
	for (const name of defined) {
		subst.set(name, { kind: "rename", name: owner + name, local: true });
	}
	for (const statement of statements) {
		substituteStatement(statement, subst, file, report);
	}
}

// Local names a scope defines. Descends into `.if` arms (an arm belongs to the
// enclosing scope) but not into macro bodies.
function collectLocalDefinitions(
	statements: readonly Statement[],
	into: Set<string>,
): void {
	for (const statement of statements) {
		for (const label of statement.labels) {
			if (isLocalName(label.identifier.text)) into.add(label.identifier.text);
		}
		const content = statement.content;
		if (content?.type === "assignment") {
			if (isLocalName(content.identifier.text))
				into.add(content.identifier.text);
		} else if (content?.type === "if-block") {
			for (const arm of content.arms) collectLocalDefinitions(arm.body, into);
		} else if (
			content?.type === "for-block" ||
			content?.type === "repeat-block" ||
			content?.type === "scope-block"
		) {
			collectLocalDefinitions(content.body, into);
		}
	}
}

export function scopeIfArms(
	modules: readonly LoadedModule[],
	report: Reporter,
): void {
	for (const module of modules)
		sentinelStatements(module.statements, module.id, report);
}

/**
 * The names a body defines as seen from outside it: its direct definitions
 * plus, through nested `.if` chains, everything any of their arms defines
 * (a chain always defines its whole union - really or as sentinels).
 * `.for`/`.repeat`/`.scope` bodies are their own scopes and contribute
 * nothing.
 */
export function namesThroughArms(
	statements: readonly Statement[],
): Set<string> {
	const names = directNames(statements);
	for (const statement of statements) {
		if (statement.content?.type === "if-block") {
			for (const arm of statement.content.arms) {
				for (const name of namesThroughArms(arm.body)) names.add(name);
			}
		}
	}
	return names;
}

// Walk `statements` looking for `.if` chains (into arms and into
// `.for`/`.repeat`/`.scope` bodies): reject the structural directives in
// arms, then give every arm a sentinel statement for the names the chain's
// other arms define and it doesn't - innermost chains first, so an outer
// arm sees a nested chain's whole union as defined by it.
function sentinelStatements(
	statements: readonly Statement[],
	file: string,
	report: Reporter,
): void {
	for (const statement of statements) {
		const content = statement.content;
		if (
			content?.type === "for-block" ||
			content?.type === "repeat-block" ||
			content?.type === "scope-block"
		) {
			sentinelStatements(content.body, file, report);
			continue;
		}
		if (content?.type !== "if-block") continue;
		for (const arm of content.arms) {
			for (const armStatement of arm.body) {
				const inner = armStatement.content;
				const keyword =
					inner?.type === "import"
						? inner.importToken
						: inner?.type === "export"
							? inner.exportToken
							: inner?.type === "macro"
								? inner.macroToken
								: undefined;
				if (inner && keyword) {
					report(
						Codes.DirectiveInIfArm,
						`\`.${inner.type}\` is not allowed inside an \`.if\` arm`,
						tokenSpan(keyword),
						file,
					);
				}
			}
			sentinelStatements(arm.body, file, report);
		}
		const union = new Set<string>();
		const perArm = content.arms.map((arm) => namesThroughArms(arm.body));
		for (const names of perArm) for (const name of names) union.add(name);
		// A chain without an `.else` has an implicit empty arm: it defines
		// nothing, so the whole union is sentinel there.
		const arms = content.arms.map((arm, i) => ({ arm, names: perArm[i]! }));
		const hasElse = content.arms.some((arm) => !arm.condition);
		const ifToken = content.arms[0]!.keyword as Token<"if">;
		if (!hasElse && union.size) {
			const elseArm: (typeof content.arms)[number] = {
				keyword: { ...ifToken, type: "else", text: ".else" },
				condition: null,
				body: [],
			};
			content.arms.push(elseArm);
			arms.push({ arm: elseArm, names: new Set() });
		}
		for (const { arm, names } of arms) {
			const missing = [...union].filter((name) => !names.has(name));
			if (!missing.length) continue;
			arm.body.unshift({
				type: "statement",
				labels: [],
				content: {
					type: "arm-sentinel",
					ifToken,
					names: missing.map((name) => ({
						...ifToken,
						type: "identifier" as const,
						text: name,
					})),
				},
				newline: null,
			});
		}
	}
}

/**
 * Qualify `.scope` members - the pass that makes a scope a namespace. Each
 * scope's direct definitions (labels, assignments, nested scope names - the
 * same set `directNames` answers everywhere) are renamed to the qualified
 * table spelling dict-literal entries use, `name` + SEP + member, so member
 * access (`Command::OPEN`), export chains, and navigation all ride the
 * existing dictionary machinery unchanged. References inside the body rename
 * with the definitions, so siblings keep reaching each other unqualified.
 *
 * An anonymous scope is a hygiene wall: members get an unspellable gensym
 * *scope name* as their prefix instead, so nothing inside is reachable from
 * outside - structurally a named scope whose name cannot be written.
 *
 * Nested scopes qualify outermost-first: the outer pass renames the inner
 * scope's *name* (it is a member), then recursion prefixes the inner members
 * with that already-qualified name - `Outer` SEP `Inner` SEP `member` - which
 * is exactly the nested-dict table shape.
 *
 * Runs twice, sharing one gensym counter. The first run - before macro
 * expansion - qualifies every written scope, which is what keeps a macro's
 * free names out of the *calling* scope's members (a spliced body lands in an
 * already-qualified scope, so nothing renames its tokens: a macro never sees
 * its invocation context). The second run - after expansion and
 * `scopeIfArms` - reaches the scopes macro bodies spliced in (fresh clones,
 * unstamped, per expansion; their names were hygiene-renamed per expansion
 * already, and arm-local definitions inside carry their arm suffix by then).
 */
export function scopeScopes(
	modules: readonly LoadedModule[],
	report: Reporter,
	counter: { n: number },
): void {
	for (const module of modules) {
		walkScopeBlocks(module.statements, module.id, () => ++counter.n, report);
	}
}

function walkScopeBlocks(
	statements: readonly Statement[],
	file: string,
	gensym: () => number,
	report: Reporter,
): void {
	for (const statement of statements) {
		const content = statement.content;
		if (!content) continue;
		if (content.type === "if-block") {
			for (const arm of content.arms) {
				walkScopeBlocks(arm.body, file, gensym, report);
			}
		} else if (
			content.type === "for-block" ||
			content.type === "repeat-block"
		) {
			walkScopeBlocks(content.body, file, gensym, report);
		} else if (content.type === "export") {
			if (
				content.content?.type === "scope-block" &&
				content.content.scopeName === undefined
			) {
				qualifyScope(content.content, file, gensym, report);
			}
		} else if (
			content.type === "scope-block" &&
			content.scopeName === undefined
		) {
			qualifyScope(content, file, gensym, report);
		}
	}
}

function qualifyScope(
	block: Extract<StatementContent, { type: "scope-block" }>,
	file: string,
	gensym: () => number,
	report: Reporter,
): void {
	block.scopeName = block.nameToken
		? block.nameToken.text
		: `@scope${gensym()}`;
	// Members: the direct definitions and, through `.if` arms, everything
	// any arm defines (arms are not scopes; a chain defines its whole union).
	const members = namesThroughArms(block.body);
	// Always runs (members or not): `.outer::` inside counts this level.
	const subst = new Map<string, Substitution>();
	scopeRoots.add(subst);
	for (const name of members) {
		subst.set(name, {
			kind: "rename",
			name: block.scopeName + SEP + name,
		});
	}
	for (const statement of block.body) {
		substituteStatement(statement, subst, file, report);
	}
	// Outer members renamed; now the inner scopes' turn (their name tokens
	// carry the outer qualification already).
	walkScopeBlocks(block.body, file, gensym, report);
}

function tokenSpan(token: {
	start: number;
	end: number;
}): readonly [number, number] {
	return [token.start, token.end];
}

export function statementSpan(statement: Statement): readonly [number, number] {
	const label = statement.labels[0];
	return label ? tokenSpan(label.identifier) : [0, 0];
}
