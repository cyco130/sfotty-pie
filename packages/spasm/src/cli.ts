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
import { testCommand } from "./test-command.ts";

async function main(): Promise<void> {
	// `spasm test ...` is its own command (test-command.ts).
	if (process.argv[2] === "test") {
		await testCommand(process.argv.slice(3));
		return;
	}
	const { values, positionals } = parseArgs({
		options: {
			output: { type: "string", short: "o", multiple: true },
			"debug-info": { type: "boolean", short: "g" },
			target: { type: "string", short: "t" },
			encoding: { type: "string" },
			lib: { type: "string", multiple: true },
			"no-std-lib": { type: "boolean" },
			format: { type: "string" },
			"create-dep": { type: "string" },
			"dep-target": { type: "string" },
		},
		allowPositionals: true,
	});

	const [input, ...extra] = positionals;
	// Output files map to the program's root segments in order: the first
	// `-o` is "OUTPUT", the second "OUTPUT2", and so on.
	const outputFiles = values.output ?? [];
	if (!input || extra.length > 0 || outputFiles.length === 0) {
		process.stderr.write(
			"usage: spasm INPUT_FILE -o OUTPUT_FILE [-o OUTPUT2_FILE]... [-g] [-t TARGET] [--format FORMAT] [--encoding ENCODING] [--lib PATH]... [--no-std-lib] [--create-dep FILE] [--dep-target NAME]\n",
		);
		process.exit(2);
	}
	const firstOutput = outputFiles[0]!;
	const multiple = outputFiles.length > 1;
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
	} else if (!multiple) {
		const ext = extensionOf(firstOutput);
		if (ext !== undefined) target = TARGET_BY_EXTENSION[ext];
	}
	// The default output's format (for an entry that lays nothing out
	// itself): `--format`, else the output extension when the target knows
	// it, else the target's default. With several output files there is no
	// default output - the program lays its outputs out itself.
	const resolved = resolveTarget({ target });
	let format: string | false;
	if (multiple) {
		if (values.format !== undefined) {
			process.stderr.write(
				"--format applies to a single output file: with several, the program lays out its OUTPUT segments itself\n",
			);
			process.exit(2);
		}
		format = false;
	} else if (values.format === undefined) {
		format = formatForOutput(firstOutput, resolved);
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

	// The program's outputs and the `-o` files must match one to one.
	const roots = [...result.outputs.keys()];
	const rootFor = (i: number) => (i === 0 ? "OUTPUT" : `OUTPUT${i + 1}`);
	let mismatch = false;
	for (let i = outputFiles.length; i < roots.length; i++) {
		process.stderr.write(
			`the program writes ${roots[i]} but no output file was given for it - add a ${nth(i + 1)} -o\n`,
		);
		mismatch = true;
	}
	for (let i = roots.length; i < outputFiles.length; i++) {
		process.stderr.write(
			`${outputFiles[i]}: nothing in the program writes ${rootFor(i)} (the ${nth(i + 1)} -o has no output segment)\n`,
		);
		mismatch = true;
	}
	if (mismatch) process.exit(1);

	const written: string[] = [];
	for (const [i, file] of outputFiles.entries()) {
		const root = rootFor(i);
		await writeFile(file, result.outputs.get(root)!);
		written.push(file);
		if (values["debug-info"]) {
			// The sidecar rides the artifact's full name (`foo.xex.debug.json`),
			// so pairing is "strip the suffix" and xex/atr twins can't collide.
			await writeFile(
				file + ".debug.json",
				JSON.stringify(result.debugInfos.get(root), null, "\t") + "\n",
			);
			written.push(file + ".debug.json");
		}
	}

	// `--create-dep FILE`: a Make rule - the outputs depend on every source
	// read (ca65's names: `--create-dep`, `--dep-target`).
	if (values["create-dep"] !== undefined) {
		const targets =
			values["dep-target"] !== undefined ? [values["dep-target"]] : written;
		const sources = result.sources.map((p) => {
			const rel = relative(process.cwd(), p);
			return rel.length < p.length && !rel.startsWith("..") ? rel : p;
		});
		await writeFile(values["create-dep"], makeRule(targets, sources));
	}
}

/** Escape a path for a Make rule: spaces, `#`, `$`, and colons. */
function makeEscape(path: string): string {
	return path
		.replace(/\$/g, "$$$$")
		.replace(/#/g, "\\#")
		.replace(/ /g, "\\ ")
		.replace(/:/g, "\\:");
}

/** `targets: sources`, one source per continued line. */
function makeRule(
	targets: readonly string[],
	sources: readonly string[],
): string {
	return (
		`${targets.map(makeEscape).join(" ")}:${sources
			.map((s) => ` \\\n  ${makeEscape(s)}`)
			.join("")}` + "\n"
	);
}

function nth(n: number): string {
	return n === 1 ? "first" : n === 2 ? "second" : n === 3 ? "third" : `${n}th`;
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
