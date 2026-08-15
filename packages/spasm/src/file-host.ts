// The reference Node filesystem Host: the resolution semantics of `.import`,
// implemented once so the CLI, the language server, and build scripts don't
// drift. Node-only (filesystem probing) - shipped as the `./file-host`
// subpath export so browser bundles of the core never pull `node:fs`.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Host } from "./loader.ts";
import { resolveTarget, type AssembleOptions } from "./target.ts";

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
/**
 * The ordered directories a bare import searches under `options`: the
 * configured library paths, then the target's standard-library directories.
 * Exported for tooling (import completion) so its idea of "what's
 * importable" is the resolver's.
 */
export function librarySearchPaths(
	options: FileHostOptions = {},
): readonly string[] {
	const baseDir = options.baseDir ?? process.cwd();
	const userPaths = (options.libraryPaths ?? []).map((p) =>
		resolve(baseDir, p),
	);
	const target = resolveTarget(options);
	const standardPaths =
		options.standardLibrary === false
			? []
			: target.libraries.map((name) =>
					join(options.standardLibraryRoot ?? standardLibraryRoot(), name),
				);
	return [...userPaths, ...standardPaths];
}

export function createFileHost(options: FileHostOptions = {}): Host {
	const searchPaths = librarySearchPaths(options);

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
			for (const path of searchPaths) {
				const candidate = join(path, fileName);
				if (existsSync(candidate)) return candidate;
			}
			throw new Error(
				`"${fileName}" is not in the library paths (searched ${
					searchPaths.length
						? searchPaths.join(", ")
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
