import { access, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import {
	assemble,
	assembleTest,
	listTests,
	matchExpectations,
	parse,
	SourceFile,
	isEncoding,
	isTargetName,
	scanExports,
	SIGNATURES,
	formatSignature,
	formatSignatureParts,
	callContextAt,
	activeParameter,
	docMarkdown as renderDoc,
	type DocBlock,
	type SignatureSpec,
	type ScannedExports,
	type Definition,
	type Host,
	type Message,
	type ModuleScope,
	type SegmentInfo,
	type Reference,
} from "@sfotty-pie/spasm";
import {
	createFileHost,
	libraryModules,
	type FileHostOptions,
} from "@sfotty-pie/spasm/file-host";

import {
	buildCompletions,
	resolveMacroKey,
	resolveSymbolKey,
} from "./completion.ts";
import { buildOutline, formatValue } from "./outline.ts";
import {
	buildSemanticTokens,
	TOKEN_MODIFIERS,
	TOKEN_TYPES,
} from "./semantic-tokens.ts";
import { parse as parseJsonc } from "jsonc-parser";
import {
	createConnection,
	DiagnosticSeverity,
	DiagnosticTag,
	ErrorCodes,
	ProposedFeatures,
	ResponseError,
	TextDocuments,
	TextDocumentSyncKind,
	type CompletionItem,
	type Diagnostic,
	type Hover,
	type SignatureHelp,
	type Location,
	type Range,
	type TextEdit,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

let workspaceRoots: string[] = [];

connection.onInitialize((params) => {
	workspaceRoots =
		params.workspaceFolders?.map((folder) => URI.parse(folder.uri).fsPath) ??
		[];

	return {
		capabilities: {
			textDocumentSync: TextDocumentSyncKind.Incremental,
			definitionProvider: true,
			hoverProvider: true,
			documentSymbolProvider: true,
			completionProvider: { triggerCharacters: [":", ".", '"', "/"] },
			signatureHelpProvider: {
				triggerCharacters: ["(", ",", ":", " "],
				retriggerCharacters: ["(", ",", ":", " "],
			},
			semanticTokensProvider: {
				legend: {
					tokenTypes: [...TOKEN_TYPES],
					tokenModifiers: [...TOKEN_MODIFIERS],
				},
				full: true,
			},
			renameProvider: { prepareProvider: true },
			referencesProvider: true,
		},
	};
});

documents.onDidOpen(scheduleValidation);
documents.onDidChangeContent(scheduleValidation);
documents.onDidClose(scheduleValidation);
// spasm.jsonc edits and on-disk changes to closed .s files (git checkout,
// external editors) arrive here rather than through the documents manager.
connection.onDidChangeWatchedFiles(scheduleValidation);

let timer: ReturnType<typeof setTimeout> | undefined;
let queue = Promise.resolve();
/** Bumped per scheduled validation; a long tail (the test builds) checks
 * it between steps and stops when a newer run is due. */
let generation = 0;

function scheduleValidation(): void {
	clearTimeout(timer);
	generation++;
	timer = setTimeout(() => {
		queue = queue.then(validateAll).catch((error: unknown) => {
			connection.console.error(
				error instanceof Error ? (error.stack ?? error.message) : String(error),
			);
		});
	}, 250);
}

/** URIs we published diagnostics for last run, so stale ones get cleared. */
let lastPublished = new Set<string>();

/**
 * The last validation's merged analysis, for the definition and hover
 * providers. Module ids are absolute paths; spans are offsets into `texts`.
 */
let analysis = {
	definitions: new Map<string, Definition>(),
	docs: new Map<string, DocBlock>(),
	signatures: new Map<string, SignatureSpec>(),
	references: new Map<string, Reference[]>(),
	moduleScopes: new Map<string, ModuleScope>(),
	segments: new Map<string, SegmentInfo>(),
	texts: new Map<string, string>(),
	valueVariants: new Map<
		string,
		{ entry: string; value: Definition["value"] }[]
	>(),
};

/** Values equal as far as display cares: numbers and strings compare; dicts
 * and functions (rebuilt per assemble) and unresolved values never conflict. */
function displayValuesEqual(
	a: Definition["value"],
	b: Definition["value"],
): boolean {
	if (a === undefined || b === undefined) return true;
	if (typeof a === "bigint" || typeof a === "string") return a === b;
	return true;
}

/**
 * Validate everything reachable from the open spasm documents: group them
 * into projects by their nearest spasm.jsonc, assemble each configured entry
 * (any open buffer shadows its on-disk file), and assemble standalone any
 * open document no entry's import closure reached.
 */
async function validateAll(): Promise<void> {
	const openByPath = new Map<string, TextDocument>();
	for (const doc of documents.all()) {
		if (doc.languageId === "spasm") {
			openByPath.set(URI.parse(doc.uri).fsPath, doc);
		}
	}

	/** Module id -> source text, for every module read this run. */
	const texts = new Map<string, string>();
	/** Synthesized documents for position mapping in non-open files. */
	const posDocs = new Map<string, TextDocument>();
	const fileDiags = new Map<string, Diagnostic[]>();
	/** Dedupes identical diagnostics reached through multiple entries. */
	const seen = new Set<string>();

	// Per-project hosts: resolution (library paths, standard library) comes
	// from the project's spasm.jsonc via the shared resolver; reads shadow
	// open buffers. Standalone documents get the default resolution, so a
	// lone file can still `.import "spasm"`.
	const hostFor = (options: FileHostOptions): Host => ({
		resolve: createFileHost(options).resolve,
		read: async (id) => {
			const text =
				openByPath.get(id)?.getText() ?? (await readFile(id, "utf8"));
			texts.set(id, text);
			return text;
		},
	});

	function docFor(path: string): TextDocument | undefined {
		const open = openByPath.get(path);
		if (open) return open;

		let doc = posDocs.get(path);
		if (!doc) {
			const text = texts.get(path);
			if (text === undefined) return undefined;
			doc = TextDocument.create(URI.file(path).toString(), "spasm", 0, text);
			posDocs.set(path, doc);
		}

		return doc;
	}

	function rangeIn(path: string, start: number, end: number): Range {
		const doc = docFor(path);
		if (!doc) {
			return {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 0 },
			};
		}

		return { start: doc.positionAt(start), end: doc.positionAt(end) };
	}

	function uriFor(path: string): string {
		return openByPath.get(path)?.uri ?? URI.file(path).toString();
	}

	function addMessage(message: Message, entryPath: string): void {
		const file = message.file ?? entryPath;
		const key = [
			file,
			message.code,
			message.start,
			message.end,
			message.message,
		].join("\0");
		if (seen.has(key)) return;
		seen.add(key);

		const diagnostic: Diagnostic = {
			range: rangeIn(file, message.start, message.end),
			severity:
				message.type === "error"
					? DiagnosticSeverity.Error
					: message.type === "warning"
						? DiagnosticSeverity.Warning
						: DiagnosticSeverity.Information,
			code: message.code,
			source: "spasm",
			message: message.message,
		};

		if (message.notes?.length) {
			diagnostic.relatedInformation = message.notes.map((note) => {
				const noteFile = note.file ?? file;
				return {
					location: {
						uri: uriFor(noteFile),
						range: rangeIn(noteFile, note.start, note.end),
					},
					message: note.message,
				};
			});
		}

		const list = fileDiags.get(file);
		if (list) {
			list.push(diagnostic);
		} else {
			fileDiags.set(file, [diagnostic]);
		}

		// A diagnostic raised inside a macro or function body reports at the
		// source-level call (that is where the reader is) with the body site
		// as its `origin` note; the body deserves a mark too - the defect is
		// usually there - so mirror it, with related information pointing at
		// the call. A spliced hop note sits inside a deeper body the failing
		// value passed through (`lda #<in` on a spliced string) - the defect
		// can equally be there, so those mirror too. Many calls of one body
		// dedup to one mirror (the key).
		for (const note of message.notes ?? []) {
			if (!note.origin && !note.spliced) continue;
			const noteFile = note.file ?? file;
			const mirrorKey = [
				"origin",
				noteFile,
				message.code,
				note.start,
				note.end,
				message.message,
			].join("\0");
			if (seen.has(mirrorKey)) continue;
			seen.add(mirrorKey);
			// The mirror carries the whole chain: the source-level call it
			// was reported at, then every other stop (the notes minus this
			// one), outermost to innermost - so a middle stop links both ways.
			const mirror: Diagnostic = {
				...diagnostic,
				range: rangeIn(noteFile, note.start, note.end),
				message: `${message.message} (${note.message.charAt(0).toLowerCase()}${note.message.slice(1)})`,
				relatedInformation: [
					{
						location: {
							uri: uriFor(file),
							range: rangeIn(file, message.start, message.end),
						},
						message: "Reported at this call",
					},
					...(message.notes ?? [])
						.filter((other) => other !== note)
						.map((other) => {
							const otherFile = other.file ?? file;
							return {
								location: {
									uri: uriFor(otherFile),
									range: rangeIn(otherFile, other.start, other.end),
								},
								message: other.message,
							};
						}),
				],
			};
			const noteList = fileDiags.get(noteFile);
			if (noteList) noteList.push(mirror);
			else fileDiags.set(noteFile, [mirror]);
		}
	}

	const definitions = new Map<string, Definition>();
	const docs = new Map<string, DocBlock>();
	const signatures = new Map<string, SignatureSpec>();
	const references = new Map<string, Reference[]>();
	const moduleScopes = new Map<string, ModuleScope>();
	const segments = new Map<string, SegmentInfo>();
	/** Which entry's assemble set a definition first, and, for symbols whose
	 * converged values differ between entries (layout is per-program), the
	 * per-entry values in entry order. Structure is entry-invariant; values
	 * are not. */
	const firstEntry = new Map<string, string>();
	const valueVariants = new Map<
		string,
		{ entry: string; value: Definition["value"] }[]
	>();

	async function runEntry(
		entry: EntrySpec,
		options: FileHostOptions,
	): Promise<void> {
		const result = await assemble(entry.module, hostFor(options), options);
		for (const message of result.diagnostics) {
			addMessage(message, entry.module);
		}
		// Docs and signatures are entry-invariant (source structure): first
		// entry wins, like a definition's site.
		for (const [key, block] of result.docs) {
			if (!docs.has(key)) docs.set(key, block);
		}
		for (const [key, spec] of result.signatures) {
			if (!signatures.has(key)) signatures.set(key, spec);
		}
		for (const [key, definition] of result.definitions) {
			const existing = definitions.get(key);
			if (!existing) {
				definitions.set(key, definition);
				firstEntry.set(key, entry.name);
				continue;
			}
			if (!displayValuesEqual(existing.value, definition.value)) {
				let variants = valueVariants.get(key);
				if (!variants) {
					variants = [{ entry: firstEntry.get(key)!, value: existing.value }];
					valueVariants.set(key, variants);
				}
				if (!variants.some((v) => v.entry === entry.name)) {
					variants.push({ entry: entry.name, value: definition.value });
				}
			}
		}
		for (const [file, list] of result.references) {
			const merged = references.get(file);
			if (merged) merged.push(...list);
			else references.set(file, [...list]);
		}
		for (const [id, scope] of result.moduleScopes) {
			moduleScopes.set(id, scope);
		}
		for (const [name, info] of result.segments) {
			if (!segments.has(name)) segments.set(name, info); // first entry wins
		}
	}

	// Group open documents into projects by their nearest spasm.jsonc.
	const projects = new Map<string, ProjectConfig>();
	for (const path of openByPath.keys()) {
		const configPath = await findConfig(dirname(path));
		if (configPath !== undefined && !projects.has(configPath)) {
			projects.set(configPath, await readConfig(configPath));
		}
	}

	for (const project of projects.values()) {
		for (const entry of project.entries) await runEntry(entry, project.options);
	}

	// Anything the configured entries didn't reach assembles standalone. This
	// can produce whole-program noise (e.g. "segment never consumed") for a
	// library module not yet wired into an entry - listing it in spasm.jsonc
	// is the fix.
	for (const path of openByPath.keys()) {
		if (!texts.has(path)) {
			// A standalone file still assembles with its project's options -
			// and gets the default output leniently: a helper module's
			// exports are routines, not output knobs, and what matters is
			// that its segments land somewhere so addresses resolve.
			const configPath = await findConfig(dirname(path));
			const options =
				(configPath !== undefined
					? projects.get(configPath)?.options
					: undefined) ?? {};
			await runEntry(
				{ module: path, name: defaultEntryName(path) },
				{ ...options, explicitFormat: false, lenientDefaultOutput: true },
			);
		}
	}

	// Unreferenced definitions dim (hint severity + the Unnecessary tag).
	// Exported symbols are API and stay lit even when this closure doesn't
	// use them; hygiene gensyms share one source span across expansions, so
	// a span is "used" if any symbol defined at it is referenced.
	{
		const used = new Set<string>();
		for (const list of references.values()) {
			for (const reference of list) used.add(reference.symbol);
		}
		const usedSpans = new Set<string>();
		const spanKey = (d: Definition): string => d.file + "\0" + d.start;
		for (const [symbol, definition] of definitions) {
			if (used.has(symbol)) usedSpans.add(spanKey(definition));
		}

		for (const [symbol, definition] of definitions) {
			if (definition.kind === "module") continue;
			if (usedSpans.has(spanKey(definition))) continue;

			const sep = symbol.indexOf("\0");
			const module = symbol.slice(0, sep);
			const rest = symbol.slice(sep + 1);
			const scope = moduleScopes.get(module);
			if (definition.kind === "parameter") {
				// Param uses (both macro kinds) are recorded statically from
				// the body, so unused is meaningful whether or not the macro
				// is called or exported: unused is unused.
			} else if (rest.startsWith("\0")) {
				// Macro namespace: exported macros are API.
				const name = rest.slice(1).split("\0")[0]!;
				if (scope?.macroExports.has(name)) continue;
			} else if (scope?.exports.has(rest.split("\0")[0]!)) {
				// Symbols (and dict entries) reachable through an export.
				continue;
			}

			const name = rest.startsWith("\0")
				? rest.slice(1).replaceAll("\0", " ")
				: rest.replaceAll("\0", "::");
			const list = fileDiags.get(definition.file) ?? [];
			if (!fileDiags.has(definition.file)) {
				fileDiags.set(definition.file, list);
			}
			list.push({
				range: rangeIn(definition.file, definition.start, definition.end),
				severity: DiagnosticSeverity.Hint,
				tags: [DiagnosticTag.Unnecessary],
				source: "spasm",
				message: `"${name}" is never referenced`,
			});
		}
	}

	// Publish for everything touched this run (empty array clears old
	// squiggles), then explicitly clear files published before but untouched
	// now (closed documents, removed imports).
	const touched = new Set([
		...texts.keys(),
		...[...projects.values()].flatMap((project) =>
			project.entries.map((entry) => entry.module),
		),
		...openByPath.keys(),
	]);
	const published = new Set<string>();
	for (const path of touched) {
		const uri = uriFor(path);
		published.add(uri);
		await connection.sendDiagnostics({
			uri,
			diagnostics: fileDiags.get(path) ?? [],
		});
	}

	for (const uri of lastPublished) {
		if (!published.has(uri)) {
			await connection.sendDiagnostics({ uri, diagnostics: [] });
		}
	}

	lastPublished = published;
	analysis = {
		definitions,
		docs,
		signatures,
		references,
		moduleScopes,
		segments,
		texts,
		valueVariants,
	};
	// Analysis changed under the client's highlighted tokens - have it
	// re-request them.
	void connection.languages.semanticTokens.refresh().catch(() => {});

	// The tail: the open documents' `.test` blocks. Normal assembly strips
	// them, so their bodies get no diagnostics; building each block the way
	// `spasm test` does (assemble and lay out, never run) is bounded by what
	// is open, so it is affordable here - after the main publish, and
	// abandoned as soon as a newer validation is due. What gets added: the
	// block's own diagnostics that no `.expect` claims, an unmet `.expect`,
	// and errors elsewhere in the same file that only a test's pull reveals
	// (deduped against the main set; other files' and warnings' views can
	// legitimately differ between builds and stay out).
	const running = generation;
	for (const [path, doc] of openByPath) {
		const tests = listTests(
			parse(new SourceFile(path, doc.getText())).module.statements,
		);
		if (tests.length === 0) continue;
		const configPath = await findConfig(dirname(path));
		const options =
			(configPath !== undefined
				? projects.get(configPath)?.options
				: undefined) ?? {};
		let added = false;
		for (const test of tests) {
			if (generation !== running) return;
			const result = await assembleTest(path, test.name, hostFor(options), {
				target: options.target,
				encoding: options.encoding,
			});
			const { unclaimed, unmet } = matchExpectations(result);
			for (const message of unclaimed) {
				if (message.file !== path) continue;
				const inBlock =
					message.start >= test.span[0] && message.end <= test.span[1];
				if (!inBlock && message.type !== "error") continue;
				addMessage(message, path);
				added = true;
			}
			for (const expectation of unmet) {
				addMessage(
					{
						type: "error",
						code: "SP3069",
						start: expectation.at[0],
						end: expectation.at[1],
						file: path,
						message: `Expected a diagnostic containing "${expectation.text}" at the next statement, nothing matched`,
					},
					path,
				);
				added = true;
			}
		}
		if (added && generation === running) {
			await connection.sendDiagnostics({
				uri: uriFor(path),
				diagnostics: fileDiags.get(path) ?? [],
			});
		}
	}
}

/** The workspace's .spasm inventory, pushed by the extension (findFiles
 * respects the user's excludes - the server can't). Empty for plain LSP
 * clients: auto-import then covers analysis modules + libraries only. */
let projectFiles: string[] = [];
connection.onNotification("spasm/files", (files: string[]) => {
	projectFiles = files;
});

/** The `.test` blocks of a file, for the client's test controller: an open
 * buffer reads live, anything else from disk. Parse only - no build. */
connection.onRequest(
	"spasm/tests",
	async (
		uri: string,
	): Promise<{ name: string; static: boolean; range: Range }[]> => {
		const path = URI.parse(uri).fsPath;
		const open = documents.get(uri);
		let text: string;
		try {
			text = open?.getText() ?? (await readFile(path, "utf8"));
		} catch {
			return [];
		}
		const doc = open ?? TextDocument.create(uri, "spasm", 0, text);
		return listTests(parse(new SourceFile(path, text)).module.statements).map(
			(test) => ({
				name: test.name,
				static: test.static,
				range: {
					start: doc.positionAt(test.span[0]),
					end: doc.positionAt(test.span[1]),
				},
			}),
		);
	},
);

/** Parse-only export index, cached by mtime; open buffers read live. */
const exportIndex = new Map<
	string,
	{ mtime: number; scanned: ScannedExports }
>();
async function scannedExportsOf(
	path: string,
): Promise<ScannedExports | undefined> {
	const open = documents
		.all()
		.find((d) => URI.parse(d.uri).fsPath === path && d.languageId === "spasm");
	if (open) return scanExports(open.getText(), path);
	try {
		const mtime = (await stat(path)).mtimeMs;
		const cached = exportIndex.get(path);
		if (cached && cached.mtime === mtime) return cached.scanned;
		const scanned = scanExports(await readFile(path, "utf8"), path);
		exportIndex.set(path, { mtime, scanned });
		return scanned;
	} catch {
		return undefined;
	}
}

/** Where an inserted `.import` line goes: after the last import in the
 * file, else after the leading comment block, else the very top. */
/**
 * An existing `.import "spec" { a, b }` in the document: where its last
 * name ends, so another name can join the pattern instead of adding a second
 * import statement. (Auto-import never writes a bare splat, so growing the
 * manifest is the normal path.)
 */
function destructuringImportOf(
	text: string,
	spec: string,
): { insertAt: number; empty: boolean } | undefined {
	const quoted = spec.replaceAll(/[^\w/.-]/g, "");
	const pattern = new RegExp(
		String.raw`^[^\S\n]*\.import[^\S\n]+"${quoted}"[^\S\n]*\{([^}]*)\}`,
		"m",
	);
	const match = pattern.exec(text);
	if (!match) return undefined;
	const names = match[1]!;
	const trimmedEnd = names.replace(/\s+$/, "");
	return {
		insertAt: match.index + match[0].indexOf("{") + 1 + trimmedEnd.length,
		empty: trimmedEnd.trim() === "",
	};
}

function importInsertionOffset(text: string): number {
	const imports = [
		...text.matchAll(/^[^\S\n]*\.(?:import|export[^\S\n]+\.import)\b.*$/gim),
	];
	const last = imports.at(-1);
	if (last) {
		const end = last.index + last[0].length;
		return end < text.length ? end + 1 : end;
	}
	let offset = 0;
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith(";")) {
			offset += line.length + 1;
			continue;
		}
		break;
	}
	return Math.min(offset, text.length);
}

/** The derived binding identifier for a module specifier (`spasm/branch`
 * -> `branch`), or undefined when substitution can't make one. */
function bindingNameFor(spec: string): string | undefined {
	const base = spec
		.slice(spec.lastIndexOf("/") + 1)
		.replace(/\.spasm$/, "")
		.replaceAll("-", "_");
	return /^[A-Za-z_]\w*$/.test(base) ? base : undefined;
}

/**
 * Auto-import completions: exported names from modules this file doesn't
 * import yet - the project's library paths, the standard library, and every
 * workspace module - each accepting with the `.import` line added at the
 * top. Plus the module itself under its derived binding name
 * (`.import "spasm/branch" branch`).
 */
async function autoImportItems(
	doc: TextDocument,
	docPath: string,
	range: Range,
	existingLabels: ReadonlySet<string>,
): Promise<CompletionItem[]> {
	const configPath = await findConfig(dirname(docPath));
	const options = configPath ? (await readConfig(configPath)).options : {};
	const text = doc.getText();

	// Module spec -> file, libraries first (their specs are nicer).
	const modules = new Map<string, string>();
	for (const [name, file] of await libraryModules(options)) {
		modules.set(name, file);
	}
	for (const file of projectFiles) {
		if (file === docPath || [...modules.values()].includes(file)) continue;
		const spec = relative(dirname(docPath), file).split(sep).join("/");
		modules.set(spec.startsWith(".") ? spec : `./${spec}`, file);
	}

	// Already-reachable modules: a bare splat or a namespace binding brings
	// everything, so there is nothing to add. A *destructuring* import brings
	// only what it lists - its other names stay on offer, and accepting one
	// extends the pattern rather than adding a statement.
	const imported = new Set<string>();
	const partial = new Set<string>();
	const scope = analysis.moduleScopes.get(docPath);
	if (scope) {
		for (const splat of scope.splats) {
			if (splat.only) partial.add(splat.id);
			else imported.add(splat.id);
		}
		for (const id of scope.bindings.values()) imported.add(id);
	}

	const insertAt = doc.positionAt(importInsertionOffset(text));
	const items: CompletionItem[] = [];
	const seen = new Set<string>();
	for (const [spec, file] of modules) {
		if (imported.has(file)) continue;
		const scanned = await scannedExportsOf(file);
		if (!scanned) continue;
		const importEdit = (statement: string): TextEdit[] => [
			{ range: { start: insertAt, end: insertAt }, newText: statement + "\n" },
		];
		// Growing an existing manifest, when there is one for this module.
		const existing = destructuringImportOf(text, spec);
		const nameEdit = (name: string): TextEdit[] => {
			if (!existing) return importEdit(`.import "${spec}" { ${name} }`);
			const at = doc.positionAt(existing.insertAt);
			return [
				{
					range: { start: at, end: at },
					newText: existing.empty ? ` ${name} ` : `, ${name}`,
				},
			];
		};
		// A namespace module (`.library name`) is never splatted, but its
		// names must still be *findable* by typing them - so each one is
		// offered twice, under the two spellings the declaration allows:
		// `cio::open` (the canonical binding, listed first) and a
		// destructuring import that keeps the bare call site.
		if (scanned.namespaceName !== undefined && !partial.has(file)) {
			const binding = scanned.namespaceName;
			const free = !existingLabels.has(binding);
			if (free && !seen.has(binding)) {
				seen.add(binding);
				items.push({
					label: binding,
					kind: 9,
					labelDetails: { description: `.import "${spec}" ${binding}` },
					textEdit: { range, newText: binding },
					additionalTextEdits: importEdit(`.import "${spec}" ${binding}`),
					sortText: `~${binding}`,
				});
			}
			for (const [names, kind] of [
				[scanned.symbols, 21],
				[scanned.macros, 3],
			] as const) {
				for (const name of names) {
					if (existingLabels.has(name) || seen.has(name)) continue;
					seen.add(name);
					// Through the namespace: `cio::open`, plus the binding.
					if (free) {
						items.push({
							label: name,
							kind,
							labelDetails: { description: `${binding}::${name}` },
							textEdit: { range, newText: `${binding}::${name}` },
							additionalTextEdits: importEdit(`.import "${spec}" ${binding}`),
							sortText: `~${name}`,
						});
					}
					// Or bare, by naming it in a destructuring import.
					items.push({
						label: name,
						kind,
						labelDetails: { description: `.import "${spec}" { ${name} }` },
						textEdit: { range, newText: name },
						additionalTextEdits: nameEdit(name),
						sortText: `~${name}~`,
					});
				}
			}
			continue;
		}
		for (const [names, kind] of [
			[scanned.symbols, 21],
			[scanned.macros, 3],
		] as const) {
			for (const name of names) {
				if (existingLabels.has(name) || seen.has(name)) continue;
				seen.add(name);
				items.push({
					label: name,
					kind,
					labelDetails: { description: spec },
					textEdit: { range, newText: name },
					additionalTextEdits: nameEdit(name),
					sortText: `~${name}`, // below what's already in scope
				});
			}
		}
		if (partial.has(file)) continue; // already imported, just not wholly
		const binding = bindingNameFor(spec);
		if (binding && !existingLabels.has(binding) && !seen.has(binding)) {
			seen.add(binding);
			items.push({
				label: binding,
				kind: 9,
				labelDetails: { description: `.import "${spec}" ${binding}` },
				textEdit: { range, newText: binding },
				additionalTextEdits: importEdit(`.import "${spec}" ${binding}`),
				sortText: `~${binding}`,
			});
		}
	}
	return items;
}

// A backslash before the line break continues the statement (the lexer
// swallows `\`, trailing blanks, an optional comment, and the newline as
// whitespace), so the completion context is the *logical* line: splice the
// continued lines before the cursor's line onto its prefix, each
// continuation replaced by a space.
const CONTINUATION = /\\[ \t]*(?:;[^\n\r]*)?$/;
function logicalLinePrefix(
	text: string,
	lineStart: number,
	offset: number,
): string {
	let prefix = text.slice(lineStart, offset);
	let end = lineStart;
	for (;;) {
		// The previous line: [start, end) excluding its line break.
		let breakStart = end;
		if (breakStart > 0 && text[breakStart - 1] === "\n") breakStart--;
		if (breakStart > 0 && text[breakStart - 1] === "\r") breakStart--;
		if (breakStart === end) break; // start of document
		let start = breakStart;
		while (start > 0 && text[start - 1] !== "\n" && text[start - 1] !== "\r") {
			start--;
		}
		const line = text.slice(start, breakStart);
		const match = CONTINUATION.exec(line);
		if (!match) break;
		prefix = line.slice(0, match.index) + " " + prefix;
		end = start;
	}
	return prefix;
}

connection.onCompletion(async (params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const offset = doc.offsetAt(params.position);
	const lineStart = doc.offsetAt({ line: params.position.line, character: 0 });
	const text = doc.getText();
	const linePrefix = logicalLinePrefix(text, lineStart, offset);

	// Inside an `.import` string: a `./`/`../` partial completes filesystem
	// paths; a bare partial completes library module names (the resolver's
	// split, mirrored). An empty partial offers both.
	const importString = /\.import[ \t]+"([^"]*)$/i.exec(linePrefix);
	if (importString) {
		const partial = importString[1]!;
		const relativeForm = partial.startsWith("./") || partial.startsWith("../");
		const items: CompletionItem[] = relativeForm
			? await importPathItems(doc, offset, dirname(path), partial)
			: await libraryModuleItems(doc, offset, path, partial);
		if (!relativeForm && partial === "") {
			// Seed the relative form; picking one re-triggers path listing.
			items.push(
				...["./", "../"].map((label) => ({
					label,
					kind: 19 as const,
					textEdit: {
						range: {
							start: doc.positionAt(offset),
							end: doc.positionAt(offset),
						},
						newText: label,
					},
					command: RETRIGGER,
				})),
			);
		}
		return items;
	}

	// Inside a destructuring import's braces: the module's exports, and
	// nothing else - the pattern is a manifest of that one module.
	const patternItems = await destructurePatternItems(
		doc,
		path,
		text,
		offset,
		lineStart,
		linePrefix,
	);
	if (patternItems) return patternItems;

	const candidates = buildCompletions({
		path,
		offset,
		linePrefix,
		text,
		definitions: analysis.definitions,
		moduleScopes: analysis.moduleScopes,
		segments: analysis.segments,
		signatures: analysis.signatures,
	});

	// Explicit replace range covering the word plus a leading `.`, which the
	// word pattern excludes - without this, accepting `.import` over `.im`
	// would produce `..import`.
	let wordStart = offset;
	while (wordStart > lineStart && /[\w@]/.test(text[wordStart - 1]!)) {
		wordStart--;
	}
	if (wordStart > lineStart && text[wordStart - 1] === ".") wordStart--;
	const range = {
		start: doc.positionAt(wordStart),
		end: doc.positionAt(offset),
	};
	const items: CompletionItem[] = candidates.map((candidate) => ({
		...candidate,
		textEdit: { range, newText: candidate.label },
	}));
	// Auto-imports: only where identifiers complete at all, and not inside a
	// `::` path (its members come from the path's own namespace).
	if (candidates.length > 0 && !/::[\w@]*$/.test(linePrefix)) {
		items.push(
			...(await autoImportItems(
				doc,
				path,
				range,
				new Set(candidates.map((c) => c.label)),
			)),
		);
	}
	return items;
});

/**
 * `.import "atari/cio" { open, cl| }` - the cursor sits in a destructuring
 * import's pattern: complete that module's exports (minus the ones the
 * pattern already lists). Returns undefined when the cursor is elsewhere.
 */
async function destructurePatternItems(
	doc: TextDocument,
	docPath: string,
	text: string,
	offset: number,
	lineStart: number,
	linePrefix: string,
): Promise<CompletionItem[] | undefined> {
	// A pattern under construction: the module is already named to our left
	// (that is what the module-first order buys), then `{` and the names so
	// far, with no `}` between them and the cursor.
	const head =
		/^[^\S\n]*(?:\.export[^\S\n]+)?\.import[^\S\n]+"([^"]+)"[^\S\n]*\{([^}]*)$/.exec(
			linePrefix,
		);
	if (!head) return undefined;
	const spec = head[1]!;
	const configPath = await findConfig(dirname(docPath));
	const options = configPath ? (await readConfig(configPath)).options : {};
	let file = (await libraryModules(options)).get(spec);
	if (file === undefined && spec.startsWith(".")) {
		file = resolve(dirname(docPath), spec);
	}
	if (file === undefined) return undefined;
	const scanned = await scannedExportsOf(file);
	if (!scanned) return undefined;
	const listed = new Set(
		head[2]!
			.split(",")
			.map((part) => part.split(":")[0]!.trim())
			.filter(Boolean),
	);
	let wordStart = offset;
	while (wordStart > lineStart && /[\w@]/.test(text[wordStart - 1]!)) {
		wordStart--;
	}
	const range = {
		start: doc.positionAt(wordStart),
		end: doc.positionAt(offset),
	};
	const items: CompletionItem[] = [];
	for (const [names, kind] of [
		[scanned.symbols, 21],
		[scanned.macros, 3],
	] as const) {
		for (const name of names) {
			if (listed.has(name)) continue;
			items.push({
				label: name,
				kind,
				labelDetails: { description: spec },
				textEdit: { range, newText: name },
			});
		}
	}
	return items;
}

/** Directory listing completions for a partial `.import` specifier. */
async function importPathItems(
	doc: TextDocument,
	offset: number,
	fromDir: string,
	partial: string,
) {
	const lastSlash = partial.lastIndexOf("/");
	const base = resolve(
		fromDir,
		lastSlash === -1 ? "." : partial.slice(0, lastSlash),
	);
	const range = {
		start: doc.positionAt(offset - (partial.length - (lastSlash + 1))),
		end: doc.positionAt(offset),
	};
	try {
		const entries = await readdir(base, { withFileTypes: true });
		return entries
			.filter(
				(entry) =>
					!entry.name.startsWith(".") &&
					(entry.isDirectory() || entry.name.endsWith(".spasm")),
			)
			.map((entry) => ({
				label: entry.isDirectory() ? entry.name + "/" : entry.name,
				// LSP CompletionItemKind: 19 = Folder, 17 = File.
				kind: entry.isDirectory() ? (19 as const) : (17 as const),
				textEdit: {
					range,
					newText: entry.isDirectory() ? entry.name + "/" : entry.name,
				},
			}));
	} catch {
		return [];
	}
}

const RETRIGGER = {
	title: "",
	command: "editor.action.triggerSuggest",
};

/** Library-module completions for a bare `.import` partial: every `.spasm`
 * under the project's search paths (config'd paths first, then the target's
 * standard-library directories), named as imported - extensionless, `/`
 * separators, first occurrence wins like resolution does. */
async function libraryModuleItems(
	doc: TextDocument,
	offset: number,
	docPath: string,
	partial: string,
) {
	const configPath = await findConfig(dirname(docPath));
	const options = configPath ? (await readConfig(configPath)).options : {};
	const range = {
		start: doc.positionAt(offset - partial.length),
		end: doc.positionAt(offset),
	};
	const modules = await libraryModules(options);
	return [...modules.entries()].map(([name, file]) => ({
		label: name,
		kind: 9 as const, // LSP CompletionItemKind.Module
		detail: relative(dirname(docPath), dirname(file)) || dirname(file),
		textEdit: { range, newText: name },
	}));
}

/** The qualified symbol under `offset` in `path` - a reference, or the
 * definition itself when the cursor sits on a defining occurrence. */
function symbolAt(
	path: string,
	offset: number,
): { symbol: string; span: [number, number] } | undefined {
	const reference = analysis.references
		.get(path)
		?.find((r) => r.start <= offset && offset <= r.end);
	if (reference) {
		return {
			symbol: reference.symbol,
			span: [reference.start, reference.end],
		};
	}

	for (const [symbol, definition] of analysis.definitions) {
		if (
			definition.file === path &&
			definition.start <= offset &&
			offset <= definition.end
		) {
			return { symbol, span: [definition.start, definition.end] };
		}
	}

	return undefined;
}

/** A document for offset/position mapping: the live buffer, or one built
 * from the text the last validation read. */
function mappingDocFor(path: string): TextDocument | undefined {
	for (const doc of documents.all()) {
		if (URI.parse(doc.uri).fsPath === path) return doc;
	}
	const text = analysis.texts.get(path);
	if (text === undefined) return undefined;
	return TextDocument.create(URI.file(path).toString(), "spasm", 0, text);
}

function definitionLocation(definition: Definition): Location | undefined {
	const doc = mappingDocFor(definition.file);
	if (!doc) return undefined;
	return {
		uri: doc.uri,
		range: {
			start: doc.positionAt(definition.start),
			end: doc.positionAt(definition.end),
		},
	};
}

connection.onDefinition((params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const hit = symbolAt(path, doc.offsetAt(params.position));
	if (!hit) return null;
	const definition = analysis.definitions.get(hit.symbol);
	return definition ? (definitionLocation(definition) ?? null) : null;
});

connection.onHover((params): Hover | null => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const hit = symbolAt(path, doc.offsetAt(params.position));
	if (!hit) return keywordHover(doc, doc.offsetAt(params.position));
	const definition = analysis.definitions.get(hit.symbol);
	if (!definition) return null;

	const text = analysis.texts.get(definition.file);
	const parts: string[] = [];
	// The `;;` doc block (a module's is the one at the top of its file),
	// rendered as markdown: the convention is that doc comments *are*
	// markdown.
	const block = analysis.docs.get(hit.symbol);
	if (definition.kind === "module") {
		if (block) parts.push(...fenceSpasm(renderDoc(block)));
	} else {
		const lines =
			text === undefined
				? []
				: definitionExcerpt(text, definition.start, definition.statementEnd);
		// A settable symbol's initializer is just the first value; showing it
		// beside "last = ..." misleads, so the excerpt keeps `.var name` only.
		if (definition.kind === "variable" && lines.length) {
			const head = lines[0]!.replace(/^(\s*\.var\s+\S+)\s*=.*$/i, "$1");
			lines.splice(0, lines.length, head);
		}
		// Summary, then the definition, then the rest of the doc - so the
		// first line says what it is and the signature follows right after,
		// before any longer prose, sections, and examples.
		if (block?.summary) parts.push(block.summary, "");
		parts.push("```spasm", ...lines, "```");
		if (block && (block.body.length || block.sections.length)) {
			parts.push("", ...fenceSpasm(renderDoc({ ...block, summary: "" })));
		}
	}
	// Layout is per-program: when entries converge this symbol to different
	// values, show each with its entry's name.
	const variants = analysis.valueVariants.get(hit.symbol);
	const value = variants
		? variants
				.map((v) => `${formatValue(v.value) ?? "?"} (${v.entry})`)
				.join(" | ")
		: formatValue(definition.value);
	if (value !== undefined) {
		// A settable symbol's table value is the last one set in the program;
		// each read sees whatever was set before it.
		parts.push(
			"",
			definition.kind === "variable"
				? `settable, last = ${value}`
				: `= ${value}`,
		);
	}
	if (definition.file !== path) {
		parts.push("", `*${basename(definition.file)}*`);
	}

	return {
		contents: { kind: "markdown", value: parts.join("\n") },
		range: {
			start: doc.positionAt(hit.span[0]),
			end: doc.positionAt(hit.span[1]),
		},
	};
});

/**
 * Signature help: the call under the cursor (a statement macro, an
 * expression macro, or a builtin), its signature with the active parameter
 * highlighted, and the docs - the signature's summary on the signature, each
 * parameter's doc (with its contract and default) on the parameter.
 */
connection.onSignatureHelp((params): SignatureHelp | null => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const offset = doc.offsetAt(params.position);
	const call = callContextAt(doc.getText(), offset, path);
	if (!call) return null;

	let spec: SignatureSpec | undefined;
	if (call.kind === "builtin" || call.kind === "directive") {
		const registry = SIGNATURES.get(call.callee.slice(1).toLowerCase());
		if (
			registry &&
			(call.kind === "directive" || registry.kind === "builtin")
		) {
			spec = registry;
		}
	} else {
		const inputs = {
			path,
			definitions: analysis.definitions,
			moduleScopes: analysis.moduleScopes,
		};
		const key =
			call.kind === "macro"
				? resolveMacroKey(inputs, call.callee)
				: resolveSymbolKey(inputs, call.callee);
		if (key !== undefined) spec = analysis.signatures.get(key);
	}
	if (!spec) return null;

	const { label, params: ranges } = formatSignatureParts(spec);
	const active = activeParameter(spec.params, call);
	const signatureDoc = fenceSpasm(
		renderDoc({
			summary: spec.doc,
			body: [...(spec.body ?? [])],
			sections: [...(spec.sections ?? [])],
		}),
	).join("\n");
	return {
		signatures: [
			{
				label,
				...(signatureDoc && {
					documentation: { kind: "markdown", value: signatureDoc },
				}),
				parameters: spec.params.map((param, index) => {
					const shown = `${param.name}${param.contract ? `: ${param.contract}` : ""}${
						param.default !== undefined ? ` = ${param.default}` : ""
					}`;
					const lines = ["```spasm", shown, "```"];
					if (param.doc) lines.push("", ...fenceSpasm(param.doc.split("\n")));
					return {
						label: ranges[index]!,
						documentation: { kind: "markdown", value: lines.join("\n") },
					};
				}),
			},
		],
		activeSignature: 0,
		// Out of range highlights nothing (a positional past the list).
		activeParameter: active ?? spec.params.length,
	};
});

connection.onReferences((params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const hit = symbolAt(path, doc.offsetAt(params.position));
	if (!hit) return null;

	const seen = new Set<string>();
	const locations: Location[] = [];
	const add = (file: string, start: number, end: number): void => {
		const key = file + "\0" + start;
		if (seen.has(key)) return;
		seen.add(key);
		const fileDoc = mappingDocFor(file);
		if (!fileDoc) return;
		locations.push({
			uri: fileDoc.uri,
			range: {
				start: fileDoc.positionAt(start),
				end: fileDoc.positionAt(end),
			},
		});
	};

	for (const [file, references] of analysis.references) {
		for (const reference of references) {
			if (reference.symbol === hit.symbol) {
				add(file, reference.start, reference.end);
			}
		}
	}
	if (params.context.includeDeclaration) {
		const definition = analysis.definitions.get(hit.symbol);
		if (definition) add(definition.file, definition.start, definition.end);
	}
	return locations;
});

/** Whether `symbol` is renameable, and its current spelling in source. */
function renameTarget(
	path: string,
	offset: number,
): { symbol: string; span: [number, number]; spelling: string } | undefined {
	const hit = symbolAt(path, offset);
	if (!hit) return undefined;
	const definition = analysis.definitions.get(hit.symbol);
	if (!definition || definition.kind === "module") return undefined;
	const name = hit.symbol.slice(hit.symbol.indexOf("\0") + 1);
	if (name.startsWith(":")) return undefined; // anonymous label
	const spelling =
		analysis.texts.get(path)?.slice(hit.span[0], hit.span[1]) ?? "";
	return { symbol: hit.symbol, span: hit.span, spelling };
}

connection.onPrepareRename((params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const target = renameTarget(path, doc.offsetAt(params.position));
	if (!target) return null;
	return {
		range: {
			start: doc.positionAt(target.span[0]),
			end: doc.positionAt(target.span[1]),
		},
		placeholder: doc.getText().slice(target.span[0], target.span[1]),
	};
});

connection.onRenameRequest((params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const target = renameTarget(path, doc.offsetAt(params.position));
	if (!target) return null;

	const local = target.spelling.startsWith("@");
	const newName = params.newName;
	if (local && !newName.startsWith("@")) {
		throw new ResponseError(
			ErrorCodes.InvalidParams,
			"Local label names start with `@`",
		);
	}
	if (!/^@?[A-Za-z_]\w*$/.test(newName) || local !== newName.startsWith("@")) {
		throw new ResponseError(ErrorCodes.InvalidParams, "Not a valid name");
	}
	if (/^[axy]$/i.test(newName)) {
		throw new ResponseError(
			ErrorCodes.InvalidParams,
			"Register names are reserved",
		);
	}

	// Every recorded reference plus the definition token, deduped by span
	// (multi-entry closures can record a file twice).
	const editsByPath = new Map<string, Map<number, number>>();
	const addEdit = (file: string, start: number, end: number): void => {
		const spans = editsByPath.get(file) ?? new Map<number, number>();
		if (!editsByPath.has(file)) editsByPath.set(file, spans);
		if (!spans.has(start)) spans.set(start, end);
	};

	for (const [file, references] of analysis.references) {
		for (const reference of references) {
			if (reference.symbol === target.symbol) {
				addEdit(file, reference.start, reference.end);
			}
		}
	}
	const definition = analysis.definitions.get(target.symbol)!;
	addEdit(definition.file, definition.start, definition.end);

	const changes: Record<string, TextEdit[]> = {};
	for (const [file, spans] of editsByPath) {
		const fileDoc = mappingDocFor(file);
		if (!fileDoc) continue;
		changes[fileDoc.uri] = [...spans].map(([start, end]) => ({
			range: {
				start: fileDoc.positionAt(start),
				end: fileDoc.positionAt(end),
			},
			newText: newName,
		}));
	}
	return { changes };
});

connection.languages.semanticTokens.on((params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return { data: [] };
	const path = URI.parse(doc.uri).fsPath;
	return {
		data: buildSemanticTokens(
			path,
			analysis.definitions,
			analysis.references,
			doc,
		),
	};
});

connection.onDocumentSymbol((params) => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const path = URI.parse(doc.uri).fsPath;
	const text = analysis.texts.get(path) ?? doc.getText();
	return buildOutline(path, analysis.definitions, text, doc);
});

/**
 * Rendered doc lines, with one tweak for the hover: a bare ``` fence opens
 * as spasm, so examples highlight with the extension's own grammar. Fences
 * with an explicit language keep it.
 */
function fenceSpasm(lines: readonly string[]): string[] {
	let inFence = false;
	return lines.map((line) => {
		const fence = /^(\s*)(```+|~~~+)(.*)$/.exec(line);
		if (!fence) return line;
		if (inFence) {
			inFence = false;
			return line;
		}
		inFence = true;
		return fence[3]!.trim() === "" ? `${fence[1]}${fence[2]}spasm` : line;
	});
}

/**
 * Hover on a directive or builtin keyword (`.name`): its signature and one
 * line of documentation, from spasm's signature registry - the same
 * backbone the completions use.
 */
function keywordHover(doc: TextDocument, offset: number): Hover | null {
	const text = doc.getText();
	let start = offset;
	while (start > 0 && /[\w]/.test(text[start - 1]!)) start--;
	if (start === 0 || text[start - 1] !== ".") return null;
	let end = offset;
	while (end < text.length && /\w/.test(text[end]!)) end++;
	const name = text.slice(start, end).toLowerCase();
	const spec = SIGNATURES.get(name);
	if (!spec) return null;
	const kind =
		spec.kind === "builtin"
			? `builtin${spec.returns ? ` -> ${spec.returns}` : ""}`
			: spec.kind;
	return {
		contents: {
			kind: "markdown",
			value: [
				"```spasm",
				formatSignature(spec),
				"```",
				`${spec.doc} *(${kind})*`,
			].join("\n"),
		},
		range: { start: doc.positionAt(start - 1), end: doc.positionAt(end) },
	};
}

/** Lines of a definition's logical line shown before eliding the rest. */
const EXCERPT_LINE_CAP = 24;

/**
 * The definition at `offset` for the hover's code block: its logical line -
 * physical lines through `statementEnd`, the assembler's record of where
 * the statement's (possibly continued) line ends, capped at
 * `EXCERPT_LINE_CAP` lines with the last one kept so a parenthesized macro
 * header still closes - plus, for a label alone on its line, the line it
 * labels. (The documentation itself comes from the assembler's `docs`.)
 */
function definitionExcerpt(
	text: string,
	offset: number,
	statementEnd: number,
): string[] {
	const lineStart = (from: number): number =>
		text.lastIndexOf("\n", from - 1) + 1;

	const start = lineStart(offset);
	const endIndex = text.indexOf("\n", offset);
	const definitionLine = text
		.slice(start, endIndex === -1 ? text.length : endIndex)
		.trimEnd();
	const statementLines = text
		.slice(
			start,
			Math.max(statementEnd, endIndex === -1 ? text.length : endIndex),
		)
		.split(/\r?\n/)
		.map((line) => line.trimEnd());
	if (statementLines.length > EXCERPT_LINE_CAP) {
		statementLines.splice(
			EXCERPT_LINE_CAP - 1,
			statementLines.length - EXCERPT_LINE_CAP,
			"\t; ...",
		);
	}

	const lines = statementLines;

	// A label alone on its line says nothing - show what it labels: the next
	// non-empty line (the routine's first instruction, a `.res`, ...).
	const labelOnly = /^\s*(?:@?[A-Za-z_]\w*\s*:\s*)+(?:;.*)?$/;
	if (lines.length === 1 && labelOnly.test(definitionLine) && endIndex !== -1) {
		let from = endIndex + 1;
		while (from < text.length) {
			const nextEnd = text.indexOf("\n", from);
			const line = text
				.slice(from, nextEnd === -1 ? text.length : nextEnd)
				.trimEnd();
			if (line.trim() !== "") {
				lines.push(line);
				break;
			}
			if (nextEnd === -1) break;
			from = nextEnd + 1;
		}
	}

	return lines;
}

/**
 * Walk up from `dir` looking for a spasm.jsonc, stopping at the containing
 * workspace folder (or the filesystem root for out-of-workspace files).
 */
async function findConfig(dir: string): Promise<string | undefined> {
	const stopAt = workspaceRoots.find(
		(root) => dir === root || dir.startsWith(root + sep),
	);

	for (let current = dir; ; current = dirname(current)) {
		const candidate = join(current, "spasm.jsonc");
		if (await exists(candidate)) return candidate;
		if (current === stopAt || dirname(current) === current) return undefined;
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** A project's spasm.jsonc: its entries plus assembly and resolution
 * options (the same set the CLI takes - editor diagnostics must match the
 * build). */
interface ProjectConfig {
	entries: EntrySpec[];
	options: FileHostOptions;
}

/** Read a spasm.jsonc's `entries` (resolved relative to the config file)
 *  and build context (`target`, `encoding`, `format` - invalid values are ignored;
 *  the CLI is where they error loudly). */
/**
 * An entry from spasm.jsonc: a plain module path, or an object
 * (`{ "module": "src/dos.spasm", "name": "dos" }`) whose future members will
 * grow build context (injected defines, target, CPU type). The name labels
 * the entry in multi-entry displays; it defaults to the module's basename.
 */
interface EntrySpec {
	module: string;
	name: string;
}

async function readConfig(configPath: string): Promise<ProjectConfig> {
	try {
		const parsed: unknown = parseJsonc(await readFile(configPath, "utf8"));
		const config = parsed as
			| {
					entries?: unknown;
					target?: unknown;
					encoding?: unknown;
					format?: unknown;
					libraryPaths?: unknown;
					standardLibrary?: unknown;
			  }
			| null
			| undefined;
		const options: FileHostOptions = {};
		if (typeof config?.target === "string" && isTargetName(config.target)) {
			options.target = config.target;
		}
		if (typeof config?.encoding === "string" && isEncoding(config.encoding)) {
			options.encoding = config.encoding;
		}
		// The default output's format (the CLI's `--format`); explicit here
		// as there, so an entry that lays itself out reports the conflict.
		if (typeof config?.format === "string") {
			options.format = config.format;
			options.explicitFormat = true;
		}
		if (Array.isArray(config?.libraryPaths)) {
			// Project-relative, like entries.
			options.libraryPaths = config.libraryPaths
				.filter((p): p is string => typeof p === "string")
				.map((p) => resolve(dirname(configPath), p));
		}
		if (typeof config?.standardLibrary === "boolean") {
			options.standardLibrary = config.standardLibrary;
		}
		const entries = config?.entries;
		if (!Array.isArray(entries)) return { entries: [], options };

		const out: EntrySpec[] = [];
		for (const entry of entries) {
			const spec =
				typeof entry === "string"
					? { module: entry, name: undefined }
					: (entry as { module?: unknown; name?: unknown } | null);
			if (typeof spec?.module !== "string") continue;
			const module = resolve(dirname(configPath), spec.module);
			out.push({
				module,
				name:
					typeof spec.name === "string" ? spec.name : defaultEntryName(module),
			});
		}
		return { entries: out, options };
	} catch (error) {
		connection.console.warn(`Failed to read ${configPath}: ${String(error)}`);
		return { entries: [], options: {} };
	}
}

function defaultEntryName(module: string): string {
	return basename(module).replace(/\.spasm$/, "");
}

documents.listen(connection);
connection.listen();
