// The reference Node filesystem Host: the resolution semantics of `.import`,
// implemented once so the CLI, the language server, and build scripts don't
// drift. Node-only (filesystem probing) - shipped as the `./file-host`
// subpath export so browser bundles of the core never pull `node:fs`.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Host } from "./loader.ts";
import { resolveTarget, type AssembleOptions } from "./target.ts";

export {
	CONFIG_FILE_NAME,
	defaultEntryName,
	findConfig,
	readConfig,
	type EntrySpec,
	type ProjectConfig,
} from "./config.ts";

/**
 * The shipped standard-library root (`lib/` beside `dist/`). In the normal
 * ESM install it sits relative to this module; in a CJS *bundle* (the
 * language server) `import.meta` is empty and the code has moved away from
 * the package anyway, so the installed package is resolved instead.
 */
export function standardLibraryRoot(): string {
	try {
		return fileURLToPath(new URL("../lib/", import.meta.url));
	} catch {
		const require_ = createRequire(
			typeof __filename === "string" ? __filename : process.cwd() + "/",
		);
		return join(
			dirname(require_.resolve("@sfotty-pie/spasm/package.json")),
			"lib",
		);
	}
}

export interface FileHostOptions extends AssembleOptions {
	/**
	 * Library search paths for bare imports, in order, ahead of the standard
	 * library - so a user path can shadow a standard module. Relative paths
	 * resolve against `baseDir`.
	 */
	libraryPaths?: readonly string[];
	/** Search the shipped standard library (default true). */
	standardLibrary?: boolean;
	/**
	 * Standard-library prefixes visible beyond the target's own. A test
	 * build adds its host's (`sfotty/...` under an atari target) so the
	 * wrapper's output module resolves and a test can reach the host's
	 * library deliberately.
	 */
	extraLibraries?: readonly string[];
	/** What relative `libraryPaths` resolve against (default: cwd). */
	baseDir?: string;
	/** Override the shipped standard-library location - for bundlers that
	 * relocate both code and library (a packaged VS Code extension, say). */
	standardLibraryRoot?: string;
	/** Short display names for diagnostics/debug sidecars. */
	shortName?: (id: string) => string;
}

/**
 * Create the standard filesystem host. Resolution rules:
 *
 * - A relative specifier (`./`, `../`) or an absolute path names the file
 *   *exactly* - the extension is required, and never guessed at.
 * - A bare specifier is a library *name*, not a file: without an extension
 *   the resolver probes for `<name>.spasm` in each library path in order -
 *   the configured paths first, then the target's standard-library
 *   directories - and takes the first match. With an explicit extension it
 *   probes for the exact name (the escape hatch for legacy `.s` trees).
 * - Bare never checks the importing file's directory; relative never
 *   searches library paths. Every import spells its intent.
 */
/** The user-configured library directories, resolved absolute, in order. */
function userLibraryPaths(options: FileHostOptions): readonly string[] {
	const baseDir = options.baseDir ?? process.cwd();
	return (options.libraryPaths ?? []).map((p) => resolve(baseDir, p));
}

/** The stdlib root plus the target's visible prefixes, or null when the
 * standard library is disabled. Everything in the library is scoped
 * (`spasm/...`, `atari/...`); a name outside the target's prefixes doesn't
 * resolve. */
function standardLibrary(
	options: FileHostOptions,
): { root: string; prefixes: readonly string[] } | null {
	if (options.standardLibrary === false) return null;
	const prefixes = [...resolveTarget(options).libraries];
	for (const extra of options.extraLibraries ?? []) {
		if (!prefixes.includes(extra)) prefixes.push(extra);
	}
	return {
		root: options.standardLibraryRoot ?? standardLibraryRoot(),
		prefixes,
	};
}

/**
 * Every importable bare name visible under `options`, name -> resolved
 * file - the user library paths first, then the target-visible slice of
 * the standard library; first occurrence wins, like resolution. Exported
 * for tooling (import completion) so its idea of "what's importable" is
 * the resolver's.
 */
export async function libraryModules(
	options: FileHostOptions = {},
): Promise<Map<string, string>> {
	const modules = new Map<string, string>();
	const collect = async (
		dir: string,
		visible: (name: string) => boolean,
	): Promise<void> => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true, recursive: true });
		} catch {
			return; // a not-yet-existing library directory
		}
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".spasm")) continue;
			const full = join(entry.parentPath, entry.name);
			const name = relative(dir, full)
				.split(sep)
				.join("/")
				.replace(/\.spasm$/, "");
			if (!visible(name) || modules.has(name)) continue;
			modules.set(name, full);
		}
	};
	for (const path of userLibraryPaths(options)) {
		await collect(path, () => true);
	}
	const standard = standardLibrary(options);
	if (standard) {
		await collect(standard.root, (name) => {
			const slash = name.indexOf("/");
			return standard.prefixes.includes(
				slash === -1 ? name : name.slice(0, slash),
			);
		});
	}
	return modules;
}

export function createFileHost(options: FileHostOptions = {}): Host {
	const userPaths = userLibraryPaths(options);
	const standard = standardLibrary(options);

	return {
		resolve: (specifier, fromId) => {
			const relativeForm =
				specifier.startsWith("./") || specifier.startsWith("../");
			if (relativeForm || isAbsolute(specifier)) {
				if (!hasExtension(specifier)) {
					throw new Error(
						"a relative import names its file exactly - add the extension" +
							` (\`${specifier}.spasm\`?)`,
					);
				}
				return relativeForm
					? resolve(dirname(fromId), specifier)
					: resolve(specifier);
			}
			const fileName = hasExtension(specifier)
				? specifier
				: specifier + ".spasm";
			for (const path of userPaths) {
				const candidate = join(path, fileName);
				if (existsSync(candidate)) return candidate;
			}
			// The standard library: scoped names only, gated by the target's
			// visible prefixes. A slashless name gates on itself - that's a
			// prefix's barrel (`.import "atari"` -> lib/atari.spasm beside
			// lib/atari/).
			if (standard) {
				const slash = fileName.indexOf("/");
				const prefix =
					slash === -1
						? fileName.replace(/\.[^.]*$/, "")
						: fileName.slice(0, slash);
				if (standard.prefixes.includes(prefix)) {
					const candidate = join(standard.root, fileName);
					if (existsSync(candidate)) return candidate;
				}
			}
			const searched = [
				...userPaths,
				...(standard
					? standard.prefixes.map((p) => join(standard.root, p))
					: []),
			];
			throw new Error(
				`"${fileName}" is not in the library paths (searched ${
					searched.length
						? searched.join(", ")
						: "none - no library paths configured"
				})`,
			);
		},
		read: (id) => readFile(id, "utf8"),
		...(options.shortName && { shortName: options.shortName }),
	};
}

// The final path segment carries a dot - the specifier spells its extension.
function hasExtension(specifier: string): boolean {
	const segment = specifier.slice(specifier.lastIndexOf("/") + 1);
	return segment.includes(".");
}
