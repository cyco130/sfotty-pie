// spasm.jsonc: the project file the language server and `spasm test` read
// so the editor's diagnostics and the test runner agree on how a source
// tree assembles (target, encoding, library paths) and which modules are
// its entries. Node-only (filesystem walking) - shipped through the
// `./file-host` subpath beside the resolver it configures.
import { access, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { FileHostOptions } from "./file-host.ts";
import { isEncoding } from "./text-encoding.ts";
import { isTargetName } from "./target.ts";

export const CONFIG_FILE_NAME = "spasm.jsonc";

/**
 * An entry from spasm.jsonc: a plain module path, or an object
 * (`{ "module": "src/dos.spasm", "name": "dos" }`) whose future members
 * will grow build context (injected defines, target, CPU type). The name
 * labels the entry in multi-entry displays; it defaults to the module's
 * basename.
 */
export interface EntrySpec {
	/** Absolute path. */
	module: string;
	name: string;
}

/** A project's spasm.jsonc: its entries plus assembly and resolution
 * options (the same set the CLI takes - editor diagnostics must match the
 * build). `problems` lists the members that were ignored and why; the
 * language server logs them, the CLI refuses to build on them. */
export interface ProjectConfig {
	path: string;
	entries: EntrySpec[];
	options: FileHostOptions;
	problems: string[];
}

/**
 * Walk up from `dir` looking for a spasm.jsonc, stopping after `stopAt`
 * when given (the containing workspace folder) and at the filesystem root
 * otherwise. Returns the config's path, or undefined.
 */
export async function findConfig(
	dir: string,
	stopAt?: string,
): Promise<string | undefined> {
	for (let current = resolve(dir); ; current = dirname(current)) {
		const candidate = join(current, CONFIG_FILE_NAME);
		if (await exists(candidate)) return candidate;
		if (
			(stopAt !== undefined &&
				(current === stopAt || !current.startsWith(stopAt + sep))) ||
			dirname(current) === current
		) {
			return undefined;
		}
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

/**
 * Read a spasm.jsonc: its `entries` (resolved relative to the config file)
 * and build context - `target`, `encoding`, `format`, `libraryPaths`
 * (project-relative, like entries), `standardLibrary`. A member with an
 * invalid value is skipped and named in `problems`. Throws when the file
 * can't be read or isn't JSON.
 */
export async function readConfig(configPath: string): Promise<ProjectConfig> {
	const text = await readFile(configPath, "utf8");
	const errors: ParseError[] = [];
	const parsed: unknown = parseJsonc(text, errors, {
		allowTrailingComma: true,
	});
	if (errors.length) {
		throw new Error(`${configPath} is not valid JSONC`);
	}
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
	const problems: string[] = [];
	const base = dirname(configPath);
	if (config?.target !== undefined) {
		if (typeof config.target === "string" && isTargetName(config.target)) {
			options.target = config.target;
		} else {
			problems.push(
				`"target": unknown target ${JSON.stringify(config.target)}`,
			);
		}
	}
	if (config?.encoding !== undefined) {
		if (typeof config.encoding === "string" && isEncoding(config.encoding)) {
			options.encoding = config.encoding;
		} else {
			problems.push(
				`"encoding": unknown encoding ${JSON.stringify(config.encoding)}`,
			);
		}
	}
	// The default output's format (the CLI's `--format`); explicit here as
	// there, so an entry that lays itself out reports the conflict.
	if (config?.format !== undefined) {
		if (typeof config.format === "string") {
			options.format = config.format;
			options.explicitFormat = true;
		} else {
			problems.push('"format": expected a string');
		}
	}
	if (config?.libraryPaths !== undefined) {
		if (
			Array.isArray(config.libraryPaths) &&
			config.libraryPaths.every((p) => typeof p === "string")
		) {
			options.libraryPaths = (config.libraryPaths as string[]).map((p) =>
				resolve(base, p),
			);
		} else {
			problems.push('"libraryPaths": expected an array of strings');
		}
	}
	if (config?.standardLibrary !== undefined) {
		if (typeof config.standardLibrary === "boolean") {
			options.standardLibrary = config.standardLibrary;
		} else {
			problems.push('"standardLibrary": expected a boolean');
		}
	}
	const entries: EntrySpec[] = [];
	if (config?.entries !== undefined) {
		if (Array.isArray(config.entries)) {
			for (const entry of config.entries) {
				const spec =
					typeof entry === "string"
						? { module: entry, name: undefined }
						: (entry as { module?: unknown; name?: unknown } | null);
				if (typeof spec?.module !== "string") {
					problems.push(
						`"entries": ${JSON.stringify(entry)} is not a module path or {"module", "name"}`,
					);
					continue;
				}
				const module = resolve(base, spec.module);
				entries.push({
					module,
					name:
						typeof spec.name === "string"
							? spec.name
							: defaultEntryName(module),
				});
			}
		} else {
			problems.push('"entries": expected an array');
		}
	}
	return { path: configPath, entries, options, problems };
}

/** An entry's display name when the config gives none: the module's
 * basename without the extension. */
export function defaultEntryName(module: string): string {
	return basename(module).replace(/\.spasm$/, "");
}
