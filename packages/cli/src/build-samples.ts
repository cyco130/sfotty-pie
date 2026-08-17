// Assemble the sample programs in `src/samples/` with spasm into the shipped
// `samples/*.sp65` executables. Run with
// `pnpm --filter @sfotty-pie/cli build:samples` (spasm must be built first).
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assemble } from "@sfotty-pie/spasm";
import { createFileHost } from "@sfotty-pie/spasm/file-host";

const sourceDir = resolve(import.meta.dirname, "samples");
const outputDir = resolve(import.meta.dirname, "../samples");

// The sfotty target: `sfotty/sys` for the machine's addresses, and the
// default output (`sfotty/output/sp65`) for the executable shape - the
// samples call no output macro, they `.export start:`.
const options = { target: "sfotty" } as const;
const host = createFileHost(options);

await mkdir(outputDir, { recursive: true });

for (const name of ["hello", "echo", "cat", "guess"]) {
	const result = await assemble(
		resolve(sourceDir, `${name}.spasm`),
		host,
		options,
	);

	for (const diagnostic of result.diagnostics) {
		process.stderr.write(
			`${diagnostic.formatted ?? `${diagnostic.type}: ${diagnostic.message}`}\n`,
		);
	}
	if (result.diagnostics.some((d) => d.type === "error")) {
		process.exitCode = 1;
		continue;
	}

	await writeFile(resolve(outputDir, `${name}.sp65`), result.output);
	process.stdout.write(
		`samples/${name}.sp65 - ${result.output.length} bytes\n`,
	);
}
