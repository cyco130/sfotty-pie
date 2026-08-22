// The default output: an entry that lays nothing out itself (no `.emit`,
// `.emplace`, `.discard`, `.emit_load`, `.emplace_run`, no `.segment
// "OUTPUT"` anywhere in its import closure, macro bodies included) is
// wrapped in a synthetic module that imports the target's format library
// and calls its output macro, passing the entry's exports as keyword
// arguments:
//
//     .import "<entry>" entry
//     .import "atari/output/xex"
//     output_xex start: entry::start, load: entry::load
//
// So `.export start:` names the entry point and `.export load := $3000`
// moves the program, with no output boilerplate in the entry. The format's
// macro parameters are the schema: an export that matches none of them is
// an error at the export (an entry's exports have no other consumer).
import type { Host, LoadedModule } from "./loader.ts";
import type { Message, Statement, StatementContent } from "./parser.ts";
import { Codes } from "./codes.ts";
import { type ResolvedTarget } from "./target.ts";
import { decodeStringLiteral } from "./value.ts";

/** How the format lookup names things: the module `<prefix>/output/<format>`
 * exports `output_<format>` whose first positional parameter is `start`. */
export function formatMacro(format: string): string {
	return `output_${format}`;
}

/**
 * Whether the loaded closure wants the default output: it switches to named
 * segments somewhere (`.segment "CODE"`, `.code`, ...) - the bare default
 * segment *is* OUTPUT, so a program that never leaves it is laid out
 * already - and nothing in it lays segments out (`.emit`, `.emplace`,
 * `.discard`, `.emit_load`, `.emplace_run`, or `.segment "OUTPUT"`), macro
 * bodies and untaken arms included.
 */
export function needsDefaultOutput(modules: readonly LoadedModule[]): boolean {
	let segments = false;
	let layout = false;
	const visitStatements = (statements: readonly Statement[]): void => {
		for (const s of statements) if (s.content) visitContent(s.content);
	};
	const visitContent = (content: StatementContent): void => {
		switch (content.type) {
			case "emit":
			case "emplace":
			case "discard":
				layout = true;
				break;
			case "segment": {
				const expr = content.expression;
				if (
					expr.type === "string" &&
					decodeStringLiteral(expr.text, () => {}) === "OUTPUT"
				) {
					layout = true;
				} else {
					segments = true;
				}
				break;
			}
			case "segment-shorthand":
				segments = true;
				break;
			case "macro":
			case "for-block":
			case "repeat-block":
			case "scope-block":
				visitStatements(content.body);
				break;
			case "if-block":
				for (const arm of content.arms) visitStatements(arm.body);
				break;
			case "export":
				if (content.content) visitContent(content.content);
				break;
			default:
				break;
		}
	};
	for (const m of modules) visitStatements(m.statements);
	return segments && !layout;
}

/** An entry's exported names with the span of each export, in source
 * order (`.export name`, `.export name:`, `.export name = ...`,
 * `.export .macro name`, `.export .var name`, exported scopes/imports). */
export function exportSites(
	module: LoadedModule,
): { name: string; span: readonly [number, number]; macro: boolean }[] {
	const out: {
		name: string;
		span: readonly [number, number];
		macro: boolean;
	}[] = [];
	for (const statement of module.statements) {
		const content = statement.content;
		if (content?.type !== "export") continue;
		if (content.nameToken) {
			out.push({
				name: content.nameToken.text,
				span: [content.nameToken.start, content.nameToken.end],
				macro: false,
			});
			continue;
		}
		const inner = content.content;
		if (!inner) continue;
		switch (inner.type) {
			case "assignment":
				out.push({
					name: inner.identifier.text,
					span: [inner.identifier.start, inner.identifier.end],
					macro: false,
				});
				break;
			case "macro":
				out.push({
					name: inner.nameToken.text,
					span: [inner.nameToken.start, inner.nameToken.end],
					macro: true,
				});
				break;
			case "scope-block":
				if (inner.nameToken) {
					out.push({
						name: inner.nameToken.text,
						span: [inner.nameToken.start, inner.nameToken.end],
						macro: false,
					});
				}
				break;
			case "import":
				if (inner.binding) {
					out.push({
						name: inner.binding.text,
						span: [inner.binding.start, inner.binding.end],
						macro: false,
					});
				}
				break;
			default:
				break;
		}
	}
	return out;
}

/** The parameter names of the exported statement macro `name` in `module`,
 * or undefined when it isn't there. */
export function exportedMacroParams(
	module: LoadedModule,
	name: string,
): string[] | undefined {
	for (const statement of module.statements) {
		const content = statement.content;
		if (
			content?.type === "export" &&
			content.content?.type === "macro" &&
			content.content.nameToken.text === name
		) {
			return content.content.params.map((p) => p.nameToken.text);
		}
	}
	return undefined;
}

/** The format for an output file name under `target`: its extension when
 * the target knows it, else the target's default. */
export function formatForOutput(
	outputPath: string | undefined,
	target: ResolvedTarget,
): string {
	const dot = outputPath?.lastIndexOf(".") ?? -1;
	const slash = Math.max(
		outputPath?.lastIndexOf("/") ?? -1,
		outputPath?.lastIndexOf("\\") ?? -1,
	);
	if (outputPath && dot > slash + 1) {
		const ext = outputPath.slice(dot + 1).toLowerCase();
		if (ext in target.formats) return ext;
	}
	return target.defaultFormat;
}

/** The synthetic wrapper's id, derived from the entry's so its directory
 * (and any relative resolution the host does from it) is the entry's. */
export function wrapperIdFor(entryId: string): string {
	return entryId + "\0default-output";
}

/** The wrapper text, and where each argument sits in it (so a diagnostic
 * anchored at `entry::name` can move to the entry's export of `name`). */
export function wrapperSource(
	entryId: string,
	spec: string,
	macro: string,
	exports: readonly string[],
): { source: string; argumentSpans: Map<string, readonly [number, number]> } {
	let source = `.import ${quote(entryId)} entry\n.import ${quote(spec)}\n${macro}`;
	const argumentSpans = new Map<string, readonly [number, number]>();
	exports.forEach((name, i) => {
		source += i === 0 ? " " : ", ";
		const start = source.length;
		source += `${name}: entry::${name}`;
		argumentSpans.set(name, [start, source.length]);
	});
	return { source: source + "\n", argumentSpans };
}

function quote(text: string): string {
	return '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/**
 * A host that serves the wrapper as a module: its id reads as the wrapper
 * source, and specifiers it imports resolve from the entry (the entry
 * itself by id, the format library as a bare import).
 */
export function wrappingHost(
	host: Host,
	wrapperId: string,
	source: string,
	entryId: string,
	label = "(default output)",
): Host {
	return {
		resolve(specifier, fromId) {
			if (fromId === wrapperId) {
				if (specifier === entryId) return entryId;
				return host.resolve(specifier, entryId);
			}
			return host.resolve(specifier, fromId);
		},
		read(id) {
			return id === wrapperId ? source : host.read(id);
		},
		shortName(id) {
			if (id === wrapperId) return label;
			return host.shortName?.(id) ?? id;
		},
	};
}

/** What the assembler needs to know about a wrapper it made. */
export interface WrapperInfo {
	id: string;
	entryId: string;
	macro: string;
	/** Argument name -> its span in the wrapper source. */
	argumentSpans: ReadonlyMap<string, readonly [number, number]>;
	/** Export name -> the span of the entry's export of it. */
	exportSpans: ReadonlyMap<string, readonly [number, number]>;
}

/**
 * Re-attribute diagnostics raised inside the wrapper to the entry - the
 * wrapper is no file anyone can open. One anchored at an argument
 * (`entry::start`) moves to the entry's export of that name; anything else
 * to the entry's first character, prefixed with where it came from.
 */
export function reattributeWrapper(
	diagnostics: Message[],
	wrapper: WrapperInfo,
): void {
	const relocate = (span: {
		start: number;
		end: number;
		file?: string;
	}): boolean => {
		if (span.file !== wrapper.id) return false;
		span.file = wrapper.entryId;
		for (const [name, [start, end]] of wrapper.argumentSpans) {
			const target = wrapper.exportSpans.get(name);
			if (target && span.start >= start && span.end <= end) {
				[span.start, span.end] = target;
				return true;
			}
		}
		span.start = 0;
		span.end = 0;
		return false;
	};
	for (const d of diagnostics) {
		if (d.file === wrapper.id && !relocate(d)) {
			d.message = `In the default output (\`${wrapper.macro}\`): ${d.message}`;
		}
		for (const note of d.notes ?? []) relocate(note);
	}
}

/** The unmapped-export report. */
export function reportUnmappedExport(
	diagnostics: Message[],
	entryId: string,
	site: { name: string; span: readonly [number, number]; macro: boolean },
	macro: string,
	params: readonly string[],
): void {
	diagnostics.push({
		type: "error",
		code: Codes.UnmappedEntryExport,
		start: site.span[0],
		end: site.span[1],
		message: site.macro
			? `Exported macro "${site.name}" has no consumer: the entry gets the default output, which passes its exports to \`${macro}\` (${params.join(", ")}) - call the output macro yourself to keep other exports`
			: `Export "${site.name}" is not a parameter of \`${macro}\` (${params.join(", ")}) - the default output passes an entry's exports as its arguments; call the output macro yourself to keep other exports`,
		file: entryId,
	});
}
