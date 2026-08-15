#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	assemble,
	ENCODINGS,
	isEncoding,
	isTargetName,
	TARGETS,
} from "./index.ts";
import { createFileHost } from "./file-host.ts";

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		options: {
			output: { type: "string", short: "o" },
			"debug-info": { type: "boolean", short: "g" },
			target: { type: "string", short: "t" },
			encoding: { type: "string" },
			lib: { type: "string", multiple: true },
			"no-std-lib": { type: "boolean" },
		},
		allowPositionals: true,
	});

	const [input, ...extra] = positionals;
	if (!input || extra.length > 0 || !values.output) {
		process.stderr.write(
			"usage: spasm INPUT_FILE -o OUTPUT_FILE [-g] [-t TARGET] [--encoding ENCODING] [--lib PATH]... [--no-std-lib]\n",
		);
		process.exit(2);
	}
	const target = values.target;
	if (target !== undefined && !isTargetName(target)) {
		process.stderr.write(
			`unknown target "${target}" - one of: ${Object.keys(TARGETS).join(", ")}\n`,
		);
		process.exit(2);
	}
	const encoding = values.encoding;
	if (encoding !== undefined && !isEncoding(encoding)) {
		process.stderr.write(
			`unknown encoding "${encoding}" - one of: ${ENCODINGS.join(", ")}\n`,
		);
		process.exit(2);
	}

	// The reference filesystem host: relative imports are exact, bare
	// imports search `--lib` paths then the target's standard library.
	// Diagnostics print cwd-relative paths when that's shorter.
	const host = createFileHost({
		target,
		encoding,
		libraryPaths: values.lib ?? [],
		standardLibrary: !values["no-std-lib"],
		shortName: (id) => {
			const rel = relative(process.cwd(), id);
			return rel.length < id.length ? rel : id;
		},
	});

	const result = await assemble(resolve(input), host, { target, encoding });

	// Colors only when a human is watching (and NO_COLOR isn't set).
	const useColor = process.stderr.isTTY && !process.env.NO_COLOR;
	const rendered = result.diagnostics.map(
		(d) =>
			(useColor ? d.formattedColor : d.formatted) ??
			`${d.type} ${d.code}: ${d.message}`,
	);
	if (rendered.length) {
		process.stderr.write(rendered.join("\n\n") + "\n");
	}
	if (result.diagnostics.some((d) => d.type === "error")) {
		process.exit(1);
	}

	await writeFile(values.output, result.output);
	if (values["debug-info"]) {
		// The sidecar rides the artifact's full name (`foo.xex.debug.json`),
		// so pairing is "strip the suffix" and xex/atr twins can't collide.
		await writeFile(
			values.output + ".debug.json",
			JSON.stringify(result.debugInfo, null, "\t") + "\n",
		);
	}
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
	process.exit(1);
});
