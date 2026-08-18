// Assemble the game with spasm into dist/ragtime-snake.xex. Runs as
// `pnpm build`; spasm must be built first - the root build orders that via
// the workspace dependency.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assemble } from "@sfotty-pie/spasm";
import { createFileHost } from "@sfotty-pie/spasm/file-host";

// The atari target (matching spasm.jsonc, so the language server's view is
// the same): ATASCII strings, `atari/...` libraries, and the default output
// - the game `.export start:` and gets the xex format applied.
const options = { target: "atari" } as const;
const host = createFileHost(options);

/** Assemble the game, throwing on assembly errors. */
export async function buildGame(): Promise<Uint8Array> {
	const entry = resolve(import.meta.dirname, "src/main.spasm");
	const result = await assemble(entry, host, options);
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
		throw new Error("Assembly failed");
	}
	return result.output;
}

// Script mode: write the artifact.
if (process.argv[1] === import.meta.filename) {
	const xex = await buildGame();
	const outDir = join(import.meta.dirname, "dist");
	await mkdir(outDir, { recursive: true });
	await writeFile(join(outDir, "ragtime-snake.xex"), xex);
	process.stdout.write(`Wrote dist/ragtime-snake.xex (${xex.length} bytes)\n`);
}
