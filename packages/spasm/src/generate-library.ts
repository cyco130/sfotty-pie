// Regenerate the generated standard-library modules (run by `pnpm build`):
// lib/spasm/version.spasm carries the package version, so guest code can gate
// on `.assert spasm::MAJOR >= 1`. Committed for checkout-time tests; this
// keeps it in sync with package.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const packageJson = JSON.parse(
	readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };
const version = packageJson.version;
const [major, minor, patch] = version.split(".").map(Number);

const source = `; The spasm version module - generated from package.json by
; generate-library.ts, do not edit. \`spasm = .import "spasm"\` then
; \`spasm::VERSION\` etc.; gate with \`.assert spasm::MAJOR >= 1, "..."\`.

.export VERSION = "${version}"
.export MAJOR = ${major}
.export MINOR = ${minor}
.export PATCH = ${patch}
`;

mkdirSync(new URL("../lib/spasm/", import.meta.url), { recursive: true });
writeFileSync(new URL("../lib/spasm/version.spasm", import.meta.url), source);
process.stdout.write(`Wrote lib/spasm/version.spasm (${version})\n`);
