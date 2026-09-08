import { commands, window, workspace, type ExtensionContext } from "vscode";
import {
	LanguageClient,
	State,
	TransportKind,
	type LanguageClientOptions,
	type ServerOptions,
} from "vscode-languageclient/node";

import { activateTests } from "./tests.ts";

let client: LanguageClient | undefined;

export function activate(context: ExtensionContext): void {
	const serverModule = context.asAbsolutePath("dist/server.cjs");
	const serverOptions: ServerOptions = {
		run: { module: serverModule, transport: TransportKind.ipc },
		debug: {
			module: serverModule,
			transport: TransportKind.ipc,
			options: { execArgv: ["--inspect=6009"] },
		},
	};

	const clientOptions: LanguageClientOptions = {
		documentSelector: [{ language: "spasm" }],
		synchronize: {
			// The server revalidates on config edits and on-disk changes to
			// closed modules of an open project.
			fileEvents: [
				workspace.createFileSystemWatcher("**/spasm.jsonc"),
				workspace.createFileSystemWatcher("**/*.spasm"),
			],
		},
	};

	client = new LanguageClient("spasm", "spasm", serverOptions, clientOptions);
	void client.start();

	// The project's .spasm inventory, for auto-import: findFiles applies the
	// user's exclude settings (plus the explicit node_modules one), which the
	// server has no way to do itself. Refreshed on create/delete, and re-sent
	// whenever the client comes up: the server keeps the list in memory, so
	// a restart (the command, or a crash relaunch) starts from nothing.
	const sendFiles = async (): Promise<void> => {
		const files = await workspace.findFiles("**/*.spasm", "**/node_modules/**");
		await client?.sendNotification(
			"spasm/files",
			files.map((f) => f.fsPath),
		);
	};
	const spasmWatcher = workspace.createFileSystemWatcher(
		"**/*.spasm",
		false,
		true, // changes don't alter the inventory
		false,
	);
	spasmWatcher.onDidCreate(() => void sendFiles());
	spasmWatcher.onDidDelete(() => void sendFiles());
	context.subscriptions.push(spasmWatcher);
	context.subscriptions.push(
		client.onDidChangeState((event) => {
			if (event.newState === State.Running) void sendFiles();
		}),
	);

	activateTests(context, () => client);

	// "spasm: Restart language server" - the dev loop for a rebuilt server
	// bundle (or a wedged server) without reloading the window.
	context.subscriptions.push(
		commands.registerCommand("spasm.restartServer", async () => {
			await client?.restart();
			window.setStatusBarMessage("spasm language server restarted", 3000);
		}),
	);
}

export function deactivate(): Thenable<void> | undefined {
	return client?.stop();
}
