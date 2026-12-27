import { defineConfig } from "oxlint";
import config from "@cyco130/oxlint-config/node";

export default defineConfig({
	extends: [config],
	// `*.local.*` are gitignored dev scratch (debug harnesses): kept in the
	// project for types/imports, but not held to lint.
	ignorePatterns: ["**/*.local.*"],
});
