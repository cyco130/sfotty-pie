import { commands, window, workspace, type ExtensionContext } from "vscode";
import {
	LanguageClient,
	TransportKind,
	type LanguageClientOptions,
	type ServerOptions,
} from "vscode-languageclient/node";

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
