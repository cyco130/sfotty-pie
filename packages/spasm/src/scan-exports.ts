// A parse-only scan of one module's export surface - what an importer would
// see - for tooling indexes (the language server's auto-import). Never
// touches the filesystem and never assembles: barrels are reported as their
// specifiers for the caller to chase (or not).
import { parse } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import { exportedNames } from "./scopes.ts";
import { decodeStringLiteral } from "./value.ts";

export interface ScannedExports {
	/** Exported symbol names: labels, assignments, scopes, binding
	 * re-exports (the binding name). */
	symbols: string[];
	/** Exported macro names. */
	macros: string[];
	/** Specifiers of `.export .import "..."` barrels, undecoded further. */
	reexports: string[];
}

export function scanExports(source: string, id = "scan"): ScannedExports {
	const { module } = parse(new SourceFile(id, source));
	const macros: string[] = [];
	const reexports: string[] = [];
	for (const statement of module.statements) {
		const content = statement.content;
		if (content?.type !== "export") continue;
		if (content.content?.type === "macro") {
			macros.push(content.content.nameToken.text);
		}
		if (content.content?.type === "import" && !content.content.binding) {
			reexports.push(
				decodeStringLiteral(content.content.specToken.text, () => {}),
			);
		}
	}
	return { symbols: [...exportedNames(module)], macros, reexports };
}
