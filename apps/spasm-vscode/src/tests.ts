// The Test Explorer integration: `.test` blocks as test items (the server
// lists them, parse-only), run by spawning `spasm test --json` and mapping
// its reports onto the items. Static and runtime blocks alike - the CLI
// knows which is which.
import { spawn, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import {
	tests,
	workspace,
	Location,
	Position,
	Range,
	TestMessage,
	TestRunProfileKind,
	TestTag,
	Uri,
	type CancellationToken,
	type ExtensionContext,
	type TestController,
	type TestItem,
	type TestRun,
	type TestRunRequest,
} from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import type {
	TestFailure,
	TestReport,
	TestReportSummary,
} from "@sfotty-pie/spasm";

interface ListedTest {
	name: string;
	static: boolean;
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
}

const STATIC = new TestTag("static");
const RUNTIME = new TestTag("runtime");

export function activateTests(
	context: ExtensionContext,
	clientOf: () => LanguageClient | undefined,
): void {
	const controller = tests.createTestController("spasm", "spasm");
	context.subscriptions.push(controller);

	// File items hold the blocks; resolving one asks the server.
	const fileItem = (path: string): TestItem => {
		const uri = Uri.file(path);
		const id = uri.toString();
		let item = controller.items.get(id);
		if (!item) {
			const folder = workspace.getWorkspaceFolder(uri);
			const label = folder ? relative(folder.uri.fsPath, path) : basename(path);
			item = controller.createTestItem(id, label, uri);
			item.canResolveChildren = true;
			controller.items.add(item);
		}
		return item;
	};

	const resolveFile = async (item: TestItem): Promise<void> => {
		const client = clientOf();
		if (!client || !item.uri) return;
		await client.start();
		let listed: ListedTest[];
		try {
			listed = await client.sendRequest<ListedTest[]>(
				"spasm/tests",
				item.uri.toString(),
			);
		} catch {
			return;
		}
		item.children.replace(
			listed.map((test) => {
				const child = controller.createTestItem(
					`${item.id}::${test.name}`,
					test.name,
					item.uri,
				);
				child.range = new Range(
					new Position(test.range.start.line, test.range.start.character),
					new Position(test.range.end.line, test.range.end.character),
				);
				child.tags = [test.static ? STATIC : RUNTIME];
				return child;
			}),
		);
		// A file with no blocks adds nothing to the explorer.
		if (listed.length === 0) controller.items.delete(item.id);
	};

	const discover = async (): Promise<void> => {
		const files = await workspace.findFiles("**/*.spasm", "**/node_modules/**");
		const keep = new Set(files.map((f) => f.toString()));
		controller.items.forEach((item) => {
			if (!keep.has(item.id)) controller.items.delete(item.id);
		});
		for (const file of files) fileItem(file.fsPath);
	};

	controller.resolveHandler = async (item) => {
		if (item) await resolveFile(item);
		else await discover();
	};
	controller.refreshHandler = async () => {
		await discover();
		const pending: Promise<void>[] = [];
		controller.items.forEach((item) => pending.push(resolveFile(item)));
		await Promise.all(pending);
	};

	// Edits move and rename blocks: re-list the file (debounced), whether or
	// not the explorer has expanded it - the gutter icons need the ranges.
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	context.subscriptions.push(
		workspace.onDidChangeTextDocument((event) => {
			const doc = event.document;
			if (doc.languageId !== "spasm" || doc.uri.scheme !== "file") return;
			clearTimeout(timers.get(doc.uri.toString()));
			timers.set(
				doc.uri.toString(),
				setTimeout(() => void resolveFile(fileItem(doc.uri.fsPath)), 300),
			);
		}),
		workspace.onDidOpenTextDocument((doc) => {
			if (doc.languageId === "spasm" && doc.uri.scheme === "file") {
				void resolveFile(fileItem(doc.uri.fsPath));
			}
		}),
	);
	const watcher = workspace.createFileSystemWatcher("**/*.spasm");
	watcher.onDidCreate((uri) => void resolveFile(fileItem(uri.fsPath)));
	watcher.onDidDelete((uri) => controller.items.delete(uri.toString()));
	watcher.onDidChange((uri) => {
		// On-disk changes to a closed file (an open one already re-listed).
		if (!workspace.textDocuments.some((d) => d.uri.fsPath === uri.fsPath)) {
			void resolveFile(fileItem(uri.fsPath));
		}
	});
	context.subscriptions.push(watcher);

	controller.createRunProfile(
		"Run",
		TestRunProfileKind.Run,
		(request, token) => void runTests(controller, request, token),
		true,
	);

	// Open spasm documents list right away so their gutters light up.
	for (const doc of workspace.textDocuments) {
		if (doc.languageId === "spasm" && doc.uri.scheme === "file") {
			void resolveFile(fileItem(doc.uri.fsPath));
		}
	}
}

/** Run the request's items: whole files with one `spasm test` each, single
 * blocks by `--name`, reports mapped back by file and name. */
async function runTests(
	controller: TestController,
	request: TestRunRequest,
	token: CancellationToken,
): Promise<void> {
	const run = controller.createTestRun(request);
	const excluded = new Set((request.exclude ?? []).map((i) => i.id));
	// file path -> the block items to run there (undefined = the whole file)
	const plan = new Map<string, { file: TestItem; blocks?: TestItem[] }>();
	const include: TestItem[] = [];
	if (request.include) include.push(...request.include);
	else controller.items.forEach((item) => include.push(item));
	for (const item of include) {
		if (!item.uri || excluded.has(item.id)) continue;
		const path = item.uri.fsPath;
		if (item.parent) {
			const entry = plan.get(path) ?? { file: item.parent, blocks: [] };
			entry.blocks?.push(item);
			plan.set(path, entry);
		} else {
			plan.set(path, { file: item });
		}
	}

	try {
		for (const [path, { file, blocks }] of plan) {
			if (token.isCancellationRequested) break;
			const targets = blocks ?? childrenOf(file);
			const wanted = new Map(targets.map((t) => [t.label, t]));
			for (const t of targets) if (!excluded.has(t.id)) run.enqueued(t);
			const args = ["test", "--json", path];
			if (blocks && blocks.length === 1) args.push("--name", blocks[0]!.label);
			const command = await spasmCommand(path);
			run.appendOutput(`$ ${command} ${args.join(" ")}\r\n`);
			await spawnJson(command, args, dirname(path), token, (line) => {
				const parsed = JSON.parse(line) as TestReport | TestReportSummary;
				if ("summary" in parsed) return;
				const item = wanted.get(parsed.name);
				if (!item || excluded.has(item.id)) return;
				report(run, item, parsed);
			}).then((result) => {
				if (result.error) {
					for (const t of targets) {
						run.errored(t, new TestMessage(result.error));
					}
				}
			});
		}
	} finally {
		run.end();
	}
}

function childrenOf(item: TestItem): TestItem[] {
	const out: TestItem[] = [];
	item.children.forEach((child) => out.push(child));
	return out;
}

function report(run: TestRun, item: TestItem, parsed: TestReport): void {
	run.started(item);
	if (parsed.output) {
		run.appendOutput(
			parsed.output.replace(/\r?\n/g, "\r\n") + "\r\n",
			undefined,
			item,
		);
	}
	const messages = [...parsed.failures, ...parsed.notes].map((failure) =>
		messageOf(failure, item),
	);
	if (parsed.status === "pass") run.passed(item);
	else run.failed(item, messages);
}

function messageOf(failure: TestFailure, item: TestItem): TestMessage {
	const message = new TestMessage(
		failure.kind === "diagnostic" || failure.kind === "assert"
			? failure.message
			: `${failure.kind}: ${failure.message}`,
	);
	if (failure.file !== undefined && failure.line !== undefined) {
		const line = failure.line - 1;
		message.location = new Location(
			Uri.file(failure.file),
			new Range(new Position(line, 0), new Position(line + 1, 0)),
		);
	} else if (item.uri && item.range) {
		message.location = new Location(item.uri, item.range);
	}
	return message;
}

/** The `spasm` to spawn: the setting, else the nearest `node_modules/.bin/
 * spasm` above the file, else `spasm` on PATH. */
async function spasmCommand(path: string): Promise<string> {
	const configured = workspace
		.getConfiguration("spasm", Uri.file(path))
		.get<string>("testCommand");
	if (configured) return configured;
	let dir = dirname(path);
	for (;;) {
		const candidate = join(dir, "node_modules", ".bin", "spasm");
		try {
			await access(candidate);
			return candidate;
		} catch {
			// keep climbing
		}
		const parent = dirname(dir);
		if (parent === dir) return "spasm";
		dir = parent;
	}
}

/** Spawn and feed each stdout line to `onLine`; resolves with the exit
 * code, or an error text when the process could not run or died
 * without reporting (stderr, for the message). */
function spawnJson(
	command: string,
	args: string[],
	cwd: string,
	token: CancellationToken,
	onLine: (line: string) => void,
): Promise<{ code: number | null; error?: string }> {
	return new Promise((done) => {
		let child: ChildProcess;
		try {
			child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			done({ code: null, error: String(error) });
			return;
		}
		let buffer = "";
		let stderr = "";
		let reported = false;
		child.stdout?.on("data", (chunk: Buffer) => {
			buffer += chunk.toString();
			let newline;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line) continue;
				try {
					onLine(line);
					reported = true;
				} catch {
					stderr += line + "\n";
				}
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		const cancel = token.onCancellationRequested(() => child.kill());
		child.on("error", (error) => {
			cancel.dispose();
			done({ code: null, error: `could not run ${command}: ${error.message}` });
		});
		child.on("close", (code) => {
			cancel.dispose();
			if (code === 0 || code === 1 || reported) done({ code });
			else
				done({
					code,
					error: stderr.trim() || `${command} exited with ${code}`,
				});
		});
	});
}
