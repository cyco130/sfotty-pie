#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	assemble,
	ENCODINGS,
	isEncoding,
	isTargetName,
	resolveTarget,
	TARGET_BY_EXTENSION,
	TARGETS,
	type TargetName,
} from "./index.ts";
import { createFileHost } from "./file-host.ts";
import { formatForOutput } from "./default-output.ts";

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		options: {
			output: { type: "string", short: "o" },
			"debug-info": { type: "boolean", short: "g" },
			target: { type: "string", short: "t" },
			encoding: { type: "string" },
			lib: { type: "string", multiple: true },
			"no-std-lib": { type: "boolean" },
			format: { type: "string" },
		},
		allowPositionals: true,
	});

	const [input, ...extra] = positionals;
	if (!input || extra.length > 0 || !values.output) {
		process.stderr.write(
			"usage: spasm INPUT_FILE -o OUTPUT_FILE [-g] [-t TARGET] [--format FORMAT] [--encoding ENCODING] [--lib PATH]... [--no-std-lib]\n",
		);
		process.exit(2);
	}
	// The target: `-t`, else inferred from an output extension that belongs
	// to exactly one target (`.xex` is Atari), else generic.
	let target: TargetName | undefined = undefined;
	if (values.target !== undefined) {
		if (!isTargetName(values.target)) {
			process.stderr.write(
				`unknown target "${values.target}" - one of: ${Object.keys(TARGETS).join(", ")}\n`,
			);
			process.exit(2);
		}
		target = values.target;
	} else {
		const ext = extensionOf(values.output);
		if (ext !== undefined) target = TARGET_BY_EXTENSION[ext];
	}
	// The default output's format (for an entry that lays nothing out
	// itself): `--format`, else the output extension when the target knows
	// it, else the target's default.
	const resolved = resolveTarget({ target });
	let format: string;
	if (values.format === undefined) {
		format = formatForOutput(values.output, resolved);
	} else if (values.format in resolved.formats) {
		format = values.format;
	} else {
		process.stderr.write(
			`unknown format "${values.format}" for target "${resolved.name}" - one of: ${Object.keys(resolved.formats).join(", ")}\n`,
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

	const result = await assemble(resolve(input), host, {
		target,
		encoding,
		format,
		explicitFormat: values.format !== undefined,
	});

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

function extensionOf(path: string): string | undefined {
	const base = path.slice(
		Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1,
	);
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : undefined;
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
	process.exit(1);
});
