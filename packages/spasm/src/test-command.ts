// `spasm test`: find `.test` blocks, build each as its own program, check
// the static ones' diagnostics against their `.expect`s, and run the rest
// in the host (the sfotty CLI for now). See testing.ts for the transform.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assemble } from "./assemble.ts";
import { createFileHost } from "./file-host.ts";
import { wrappingHost } from "./default-output.ts";
import { isEncoding, ENCODINGS, type Encoding } from "./text-encoding.ts";
import { parse, type Message } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import { isTargetName, TARGETS, type TargetName } from "./target.ts";
import {
	listTests,
	testWrapperIdFor,
	testWrapperSource,
	type Expectation,
	type TestSummary,
} from "./testing.ts";

const USAGE =
	"usage: spasm test [FILE_OR_DIR...] [--name TEXT] [-t TARGET] [--encoding ENCODING] [--lib PATH]... [--no-std-lib] [--host-command COMMAND] [--max-cycles N]\n";

interface Outcome {
	file: string;
	test: TestSummary;
	passed: boolean;
	/** What went wrong, one paragraph per entry. */
	details: string[];
}

export async function testCommand(args: readonly string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: [...args],
		options: {
			name: { type: "string" },
			target: { type: "string", short: "t" },
			encoding: { type: "string" },
			lib: { type: "string", multiple: true },
			"no-std-lib": { type: "boolean" },
			"host-command": { type: "string" },
			"max-cycles": { type: "string" },
		},
		allowPositionals: true,
	});
	const target = values.target ?? "sfotty";
	if (!isTargetName(target)) {
		process.stderr.write(
			`unknown target "${target}" - one of: ${Object.keys(TARGETS).join(", ")}\n`,
		);
		process.exit(2);
	}
	if (target !== "sfotty") {
		process.stderr.write(
			`spasm test runs on the sfotty host only for now (target "${target}" has no test host)\n`,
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
	const maxCycles = Number(values["max-cycles"] ?? "10000000");
	if (!Number.isInteger(maxCycles) || maxCycles <= 0) {
		process.stderr.write("--max-cycles takes a positive integer\n");
		process.stderr.write(USAGE);
		process.exit(2);
	}
	const hostCommand = values["host-command"] ?? defaultHost();
	const files = await discover(positionals.length ? positionals : ["."]);
	const shortName = (id: string) => {
		const rel = relative(process.cwd(), id);
		return rel.length < id.length ? rel : id;
	};
	const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
	const paint = (code: string, text: string) =>
		useColor ? `\x1b[${code}m${text}\x1b[0m` : text;

	const outcomes: Outcome[] = [];
	let scanned = 0;
	const scratch = await mkdtemp(join(tmpdir(), "spasm-test-"));
	try {
		for (const file of files) {
			scanned++;
			const source = await readFile(file, "utf8");
			const parsed = parse(new SourceFile(file, source, shortName(file)));
			const tests = listTests(parsed.module.statements).filter(
				(t) => values.name === undefined || t.name.includes(values.name),
			);
			for (const test of tests) {
				const outcome = await runOne(file, source, test, {
					target,
					encoding,
					libraryPaths: values.lib ?? [],
					standardLibrary: !values["no-std-lib"],
					shortName,
					useColor,
					hostCommand,
					maxCycles,
					scratch,
				});
				outcomes.push(outcome);
				const tag = outcome.passed ? paint("32", "pass") : paint("31", "FAIL");
				process.stdout.write(
					`${tag} ${shortName(file)}: ${test.name}${test.static ? " (static)" : ""}\n`,
				);
				for (const detail of outcome.details) {
					process.stdout.write(indent(detail) + "\n");
				}
			}
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
	const plural = (n: number, what: string) =>
		`${n} ${what}${n === 1 ? "" : "s"}`;
	if (outcomes.length === 0) {
		process.stdout.write(`no tests found in ${plural(scanned, "file")}\n`);
		return;
	}
	const failed = outcomes.filter((o) => !o.passed).length;
	process.stdout.write(
		`\n${outcomes.length - failed} passed, ${failed} failed (${plural(outcomes.length, "test")} in ${plural(scanned, "file")})\n`,
	);
	if (failed > 0) process.exit(1);
}

interface RunOptions {
	target: TargetName;
	encoding: string | undefined;
	libraryPaths: string[];
	standardLibrary: boolean;
	shortName: (id: string) => string;
	useColor: boolean;
	hostCommand: string;
	maxCycles: number;
	scratch: string;
}

async function runOne(
	file: string,
	source: string,
	test: TestSummary,
	options: RunOptions,
): Promise<Outcome> {
	const { target, shortName, useColor } = options;
	const encoding = options.encoding as Encoding | undefined;
	const wrapperId = testWrapperIdFor(file, test.name);
	const host = wrappingHost(
		createFileHost({
			target,
			encoding,
			libraryPaths: options.libraryPaths,
			standardLibrary: options.standardLibrary,
			shortName,
		}),
		wrapperId,
		testWrapperSource(file, "sfotty"),
		file,
	);
	const result = await assemble(wrapperId, host, {
		target,
		encoding,
		test: { module: file, name: test.name },
	});

	// Every `.expect` must be met by a diagnostic at its statement; what
	// remains unclaimed is reported, and an unclaimed error fails the test.
	const details: string[] = [];
	const unclaimed = new Set(result.diagnostics);
	for (const expectation of result.expectations) {
		const met = [...unclaimed].find((d) => meets(d, expectation));
		if (met) {
			unclaimed.delete(met);
		} else {
			details.push(
				`${shortName(file)}:${lineOf(source, expectation.at[0])}: expected a diagnostic containing "${expectation.text}" at the next statement, nothing matched`,
			);
		}
	}
	let passed = details.length === 0;
	for (const d of unclaimed) {
		details.push(
			(useColor ? d.formattedColor : d.formatted) ??
				`${d.type} ${d.code}: ${d.message}`,
		);
		if (d.type === "error") passed = false;
	}
	if (!passed || test.static) return { file, test, passed, details };

	// A runtime test: the image plus its sidecar go to the scratch
	// directory, and the host's exit code says what happened.
	const image = join(options.scratch, `${safeName(test.name)}.sp65`);
	await writeFile(image, result.output);
	await writeFile(
		image + ".debug.json",
		JSON.stringify(result.debugInfo) + "\n",
	);
	const budget = test.cycles ?? options.maxCycles;
	const hostArgs = ["-g", `--max-cycles=${budget}`, image];
	const run = options.hostCommand.endsWith(".js")
		? await spawnHost(process.execPath, [options.hostCommand, ...hostArgs])
		: await spawnHost(options.hostCommand, hostArgs);
	if (run.code === 0) return { file, test, passed: true, details };
	const text = (run.stderr + run.stdout).trimEnd();
	if (run.code === null) {
		details.push(
			`host "${options.hostCommand}" could not be run: ${run.error}`,
		);
	} else if (run.code === 3 && /^Cycle limit reached/m.test(text)) {
		details.push(`did not finish within ${budget} cycles`);
	} else if (run.code !== 2) {
		details.push(`host exited with code ${run.code}`);
	}
	if (text) details.push(text);
	return { file, test, passed: false, details };
}

/** The host to run when none is given: the `@sfotty-pie/cli` package
 * reachable from here (a workspace root's or a sibling install's - its
 * entry is its `sfotty` bin), run with this Node; else `sfotty` on PATH. */
function defaultHost(): string {
	try {
		return createRequire(import.meta.url).resolve("@sfotty-pie/cli");
	} catch {
		return "sfotty";
	}
}

/** A diagnostic meets an expectation when it sits in the expected
 * statement's file and span and its message contains the text. */
function meets(d: Message, e: Expectation): boolean {
	return (
		d.file === e.file &&
		d.start < e.end &&
		d.end > e.start &&
		d.message.includes(e.text)
	);
}

function spawnHost(
	command: string,
	args: string[],
): Promise<{
	code: number | null;
	stdout: string;
	stderr: string;
	error?: string;
}> {
	return new Promise((done) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.on("error", (error) =>
			done({ code: null, stdout, stderr, error: error.message }),
		);
		child.on("close", (code) => done({ code, stdout, stderr }));
	});
}

/** Every `.spasm` file under the given files and directories, sorted;
 * directories are walked, skipping hidden ones and `node_modules`/`dist`. */
async function discover(paths: readonly string[]): Promise<string[]> {
	const found = new Set<string>();
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name === "dist") continue;
				await walk(full);
			} else if (entry.name.endsWith(".spasm")) {
				found.add(full);
			}
		}
	};
	for (const path of paths) {
		const full = resolve(path);
		if ((await stat(full)).isDirectory()) await walk(full);
		else found.add(full);
	}
	return [...found].sort();
}

function lineOf(source: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < source.length; i++) {
		if (source.charCodeAt(i) === 10) line++;
	}
	return line;
}

function safeName(name: string): string {
	return name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 60) || "test";
}

function indent(text: string): string {
	return text
		.split("\n")
		.map((line) => "    " + line)
		.join("\n");
}
