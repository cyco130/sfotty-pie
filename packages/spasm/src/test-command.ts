// `spasm test`: find `.test` blocks, build each as its own program, check
// the static ones' diagnostics against their `.expect`s, and run the rest
// in the host (the sfotty CLI for now). See testing.ts for the transform,
// test-build.ts for one block's build. `--json` reports one JSON object
// per line (a `TestReport` per test, then a `TestReportSummary`) for
// tools - the IDE runner among them.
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
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { findConfig, readConfig, type ProjectConfig } from "./config.ts";
import { createFileHost, type FileHostOptions } from "./file-host.ts";
import { assembleTest, matchExpectations } from "./test-build.ts";
import { isEncoding, ENCODINGS, type Encoding } from "./text-encoding.ts";
import { parse, type Message } from "./parser.ts";
import { SourceFile } from "./source-file.ts";
import { isTargetName, TARGETS, type TargetName } from "./target.ts";
import {
	listTests,
	TEST_HOSTS,
	type TestHostName,
	type TestSummary,
} from "./testing.ts";

const USAGE =
	"usage: spasm test [FILE_OR_DIR...] [--name TEXT] [--json] [-t TARGET] [--encoding ENCODING] [--lib PATH]... [--no-std-lib] [--host-command COMMAND] [--max-cycles N]\n";

/** The machine every test runs on today. */
const TEST_HOST: TestHostName = "sfotty";

/** Why a test failed - one entry per cause. `file`/`line` locate it when
 * it has a place (a diagnostic, an `.expect`, a failed `.rtassert`). */
export interface TestFailure {
	kind: "diagnostic" | "expectation" | "assert" | "crash" | "timeout" | "host";
	message: string;
	file?: string;
	/** 1-based. */
	line?: number;
	/** Offsets into `file`, when known. */
	start?: number;
	end?: number;
}

/** One test's `--json` line. */
export interface TestReport {
	file: string;
	name: string;
	static: boolean;
	/** The block's offsets in `file`, and the `.test` line (1-based). */
	start: number;
	end: number;
	line: number;
	status: "pass" | "fail";
	failures: TestFailure[];
	/** Unclaimed diagnostics that don't fail the test (warnings). */
	notes: TestFailure[];
	/** The host's output, when the test ran and said something. */
	output?: string;
}

/** The last `--json` line. */
export interface TestReportSummary {
	summary: { passed: number; failed: number; files: number };
}

export async function testCommand(args: readonly string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: [...args],
		options: {
			name: { type: "string" },
			json: { type: "boolean" },
			target: { type: "string", short: "t" },
			encoding: { type: "string" },
			lib: { type: "string", multiple: true },
			"no-std-lib": { type: "boolean" },
			"host-command": { type: "string" },
			"max-cycles": { type: "string" },
		},
		allowPositionals: true,
	});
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
	const flags: TestFlags = {
		target,
		encoding,
		libraryPaths: values.lib ?? [],
		standardLibrary: values["no-std-lib"] ? false : undefined,
	};
	const maxCycles = Number(values["max-cycles"] ?? "10000000");
	if (!Number.isInteger(maxCycles) || maxCycles <= 0) {
		process.stderr.write("--max-cycles takes a positive integer\n");
		process.stderr.write(USAGE);
		process.exit(2);
	}
	const json = values.json ?? false;
	const hostCommand = values["host-command"] ?? defaultHost();
	const files = await discover(positionals.length ? positionals : ["."]);
	const shortName = (id: string) => {
		const rel = relative(process.cwd(), id);
		return rel.length < id.length ? rel : id;
	};
	// Each file builds under its project's spasm.jsonc - the nearest one
	// above it, the way the language server finds it - with the flags
	// overriding. A config that can't be read, or names something it
	// shouldn't, stops the run before any test builds on it.
	const configs = new Map<string, ProjectConfig>();
	const projectOf = new Map<string, ProjectConfig | undefined>();
	for (const file of files) {
		const configPath = await findConfig(dirname(file));
		if (configPath === undefined) {
			projectOf.set(file, undefined);
			continue;
		}
		let config = configs.get(configPath);
		if (!config) {
			try {
				config = await readConfig(configPath);
			} catch (error) {
				process.stderr.write(
					`${error instanceof Error ? error.message : String(error)}\n`,
				);
				process.exit(2);
			}
			if (config.problems.length) {
				process.stderr.write(
					`${shortName(configPath)}: ${config.problems.join("; ")}\n`,
				);
				process.exit(2);
			}
			configs.set(configPath, config);
		}
		projectOf.set(file, config);
	}
	const useColor =
		!json && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
	const paint = (code: string, text: string) =>
		useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
	const emit = (line: string) => process.stdout.write(line + "\n");

	const reports: TestReport[] = [];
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
				const report = await runOne(file, source, test, {
					build: testBuildOptions(
						flags,
						projectOf.get(file)?.options,
						TEST_HOST,
					),
					shortName,
					hostCommand,
					maxCycles,
					scratch,
				});
				reports.push(report);
				if (json) {
					emit(JSON.stringify(report));
					continue;
				}
				const tag =
					report.status === "pass" ? paint("32", "pass") : paint("31", "FAIL");
				emit(
					`${tag} ${shortName(file)}: ${test.name}${test.static ? " (static)" : ""}`,
				);
				for (const item of [...report.failures, ...report.notes]) {
					emit(indent(describe(item, shortName, useColor)));
				}
				if (report.output) emit(indent(report.output));
			}
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
	const failed = reports.filter((r) => r.status === "fail").length;
	const passed = reports.length - failed;
	if (json) {
		const summary: TestReportSummary = {
			summary: { passed, failed, files: scanned },
		};
		emit(JSON.stringify(summary));
	} else {
		const plural = (n: number, what: string) =>
			`${n} ${what}${n === 1 ? "" : "s"}`;
		if (reports.length === 0) {
			emit(`no tests found in ${plural(scanned, "file")}`);
			return;
		}
		emit(
			`\n${passed} passed, ${failed} failed (${plural(reports.length, "test")} in ${plural(scanned, "file")})`,
		);
	}
	if (failed > 0) process.exit(1);
}

/** The command line's build flags; undefined = not given. */
export interface TestFlags {
	target?: TargetName | undefined;
	encoding?: Encoding | undefined;
	/** `--lib` paths, in order (relative ones resolve against cwd). */
	libraryPaths: readonly string[];
	/** false for `--no-std-lib`. */
	standardLibrary?: boolean | undefined;
}

/**
 * The build options a test file assembles under: the flags over the
 * project's spasm.jsonc over the defaults (target sfotty, the standard
 * library, no library paths); `--lib` paths search ahead of the project's.
 * The test host's own library prefix is always visible - the wrapper's
 * output module lives there.
 */
export function testBuildOptions(
	flags: TestFlags,
	project: FileHostOptions | undefined,
	testHost: TestHostName,
): FileHostOptions {
	return {
		target: flags.target ?? project?.target ?? "sfotty",
		encoding: flags.encoding ?? project?.encoding,
		libraryPaths: [...flags.libraryPaths, ...(project?.libraryPaths ?? [])],
		standardLibrary: flags.standardLibrary ?? project?.standardLibrary ?? true,
		extraLibraries: [TEST_HOSTS[testHost].library],
	};
}

interface RunOptions {
	build: FileHostOptions;
	shortName: (id: string) => string;
	hostCommand: string;
	maxCycles: number;
	scratch: string;
}

async function runOne(
	file: string,
	source: string,
	test: TestSummary,
	options: RunOptions,
): Promise<TestReport> {
	const { build } = options;
	const result = await assembleTest(
		file,
		test.name,
		createFileHost({ ...build, shortName: options.shortName }),
		{ target: build.target, encoding: build.encoding },
		TEST_HOST,
	);

	const report: TestReport = {
		file,
		name: test.name,
		static: test.static,
		start: test.span[0],
		end: test.span[1],
		line: lineOf(source, test.span[0]),
		status: "pass",
		failures: [],
		notes: [],
	};
	const fail = (failure: TestFailure): void => {
		report.failures.push(failure);
		report.status = "fail";
	};

	// Every `.expect` must be met by a diagnostic at its statement; what
	// remains unclaimed is reported, and an unclaimed error fails the test.
	const { unclaimed, unmet } = matchExpectations(result);
	for (const expectation of unmet) {
		fail({
			kind: "expectation",
			message: `Expected a diagnostic containing "${expectation.text}" at the next statement, nothing matched`,
			file,
			line: lineOf(source, expectation.at[0]),
			start: expectation.at[0],
			end: expectation.at[1],
		});
	}
	for (const d of unclaimed) {
		const item: TestFailure = {
			kind: "diagnostic",
			message: `${d.type} ${d.code}: ${d.message}`,
			...(d.file !== undefined && { file: d.file }),
			start: d.start,
			end: d.end,
		};
		if (d.file === file) item.line = lineOf(source, d.start);
		diagnosticText.set(item, d);
		if (d.type === "error") fail(item);
		else report.notes.push(item);
	}
	if (report.status === "fail" || test.static) return report;

	// A runtime test: the image plus its sidecar go to the scratch
	// directory, and the host's exit code says what happened.
	const image = join(
		options.scratch,
		`${safeName(test.name)}.${TEST_HOSTS[TEST_HOST].extension}`,
	);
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
	const text = (run.stderr + run.stdout).trimEnd();
	if (text) report.output = text;
	if (run.code === 0) return report;
	if (run.code === null) {
		fail({
			kind: "host",
			message: `host "${options.hostCommand}" could not be run: ${run.error}`,
		});
	} else if (run.code === 3 && /^Cycle limit reached/m.test(text)) {
		fail({
			kind: "timeout",
			message: `did not finish within ${budget} cycles`,
		});
	} else if (run.code === 2) {
		// The sfotty CLI's first line says which: `assert failed FILE:LINE:
		// <directive>` with the announcement on the next line, or `Program
		// crashed`.
		const assert =
			/^assert failed (.*):(\d+): [^\n]*\n?([^\n]*)/m.exec(text) ??
			/^debug record (.*):(\d+) failed to evaluate \((.*)\) - disarmed/m.exec(
				text,
			);
		if (assert) {
			const line = Number(assert[2]);
			fail({
				kind: "assert",
				message: assert[3] || "assertion failed",
				file: resolve(assert[1]!),
				line,
				...(resolve(assert[1]!) === file && {
					start: offsetOfLine(source, line),
					end: offsetOfLine(source, line + 1),
				}),
			});
		} else {
			fail({ kind: "crash", message: "the program crashed" });
		}
	} else {
		fail({ kind: "host", message: `host exited with code ${run.code}` });
	}
	return report;
}

/** Failure -> the diagnostic it came from, for the text reporter. */
const diagnosticText = new WeakMap<TestFailure, Message>();

function describe(
	item: TestFailure,
	shortName: (id: string) => string,
	useColor: boolean,
): string {
	const d = diagnosticText.get(item);
	if (d) {
		return (useColor ? d.formattedColor : d.formatted) ?? item.message;
	}
	const where =
		item.file !== undefined && item.line !== undefined
			? `${shortName(item.file)}:${item.line}: `
			: "";
	return where + item.message;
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

/** The offset where 1-based `line` starts (the source's end past it). */
function offsetOfLine(source: string, line: number): number {
	let current = 1;
	for (let i = 0; i < source.length; i++) {
		if (current === line) return i;
		if (source.charCodeAt(i) === 10) current++;
	}
	return source.length;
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
