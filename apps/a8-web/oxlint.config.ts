import { defineConfig } from "oxlint";
import config from "@cyco130/oxlint-config/react";
import ssr from "@cyco130/oxlint-config/ssr";
import betterTailwindcss from "eslint-plugin-better-tailwindcss";

export default defineConfig({
	// The landing page and the docs routes are prerendered at build time, so
	// the SSR rules (no DOM globals at module scope and friends) apply.
	extends: [config, ssr],
	jsPlugins: ["eslint-plugin-better-tailwindcss"],
	settings: {
		"better-tailwindcss": { entryPoint: "src/index.css" },
	},
	rules: {
		// Preact's JSX is HTML-style (class, for, spellcheck, ...), which
		// its own TypeScript types already validate. The React plugin's
		// no-unknown-property only knows React's camelCase DOM props, so it
		// false-positives on every Preact attribute - turn it off here.
		"react/no-unknown-property": "off",
	},
	overrides: [
		{
			files: ["src/**/*.tsx"],
			rules: {
				...betterTailwindcss.configs["recommended-warn"].rules,
				// oxfmt (sortTailwindcss) owns class order and line width, so the
				// two stylistic rules that would fight it stay off.
				"better-tailwindcss/enforce-consistent-class-order": "off",
				"better-tailwindcss/enforce-consistent-line-wrapping": "off",
			},
		},
		{
			// scripts/ holds standalone Node CLIs (CI/deploy tooling), not browser
			// code - stdout logging is their UI, so `console.log` is fine here.
			files: ["scripts/**"],
			rules: { "no-console": "off" },
		},
	],
});
