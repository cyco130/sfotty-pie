import { execSync } from "node:child_process";
import { pages } from "@bartokjs/preact/vite";
import mdx from "@mdx-js/rollup";
import preact from "@preact/preset-vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import tailwindcss from "@tailwindcss/vite";
import { vavite } from "vavite";
import { defineConfig } from "vite";
import { firmwareLibrary } from "./firmware-library-plugin.ts";

// The commit the build was made from, surfaced in the UI to identify manual
// deployments. Marked `-dirty` when the tree has uncommitted changes, and
// `unknown` outside a git checkout.
function gitHash(): string {
	try {
		const hash = execSync("git rev-parse --short HEAD").toString().trim();
		const dirty = execSync("git status --porcelain").toString().trim() !== "";
		return dirty ? `${hash}-dirty` : hash;
	} catch {
		return "unknown";
	}
}

// The pages that are rendered to real markup at build time and hydrated: the
// landing page and the docs subapp, which are prose with no browser-only APIs.
// Every other page is client-rendered - the emulator needs a browser, and the
// server build never even loads its modules.
function isHydrated(pattern: string): boolean {
	return pattern === "/" || pattern.startsWith("/a8/docs");
}

export default defineConfig({
	// Build-time constant: replaces `import.meta.env.GIT_HASH` in the source.
	define: { "import.meta.env.GIT_HASH": JSON.stringify(gitHash()) },
	// basicSsl serves dev over HTTPS so the page is a secure context on a LAN
	// IP - required for AudioWorklet (and other secure-only APIs) to exist when
	// testing on a real device. Expect a one-time "untrusted certificate"
	// prompt in the browser. `host: true` exposes the server on the LAN so the
	// device can reach it in the first place.
	// `enforce: "pre"` runs the MDX compiler before @preact/preset-vite's babel,
	// so .md(x) files arrive at preset-vite as ordinary Preact JSX (a
	// default-exported component). `jsxImportSource: "preact"` targets Preact's
	// automatic JSX runtime to match the rest of the app.
	plugins: [
		{ ...mdx({ jsxImportSource: "preact" }), enforce: "pre" },
		preact(),
		// Bartok Pages: file-system routes from src/routes. The deployment is a
		// static site (no server at run time), so the build writes every page
		// without a path parameter as a file - hydrated markup or a
		// client-rendered shell that carries the page's title and preloads its
		// chunks, see `isHydrated` above - plus 404.html (the not-found page's
		// shell) for unknown URLs. Pages with a parameter can't be listed, so
		// `redirectsFile` writes a shell for each one and a 200 rewrite to it
		// in dist/client/_redirects (Cloudflare Pages reads that file).
		pages({
			mode: (route) => (isHydrated(route.pattern) ? "hydrate" : "client"),
			prerender: {
				paths: (routes) =>
					routes
						.map((route) => route.pattern)
						.filter((pattern) => !pattern.includes("{")),
				notFound: true,
				redirectsFile: true,
			},
		}),
		// Runs src/entry.server.ts inside Vite's dev server. The built server
		// only ever runs during the build, to answer the prerender requests.
		vavite(),
		tailwindcss(),
		basicSsl(),
		firmwareLibrary(),
	],
	// Treat ROM/image files as binary assets so the library's globbed imports
	// emit them as hashed assets instead of trying to parse them as source.
	assetsInclude: ["**/*.rom", "**/*.xex", "**/*.atr", "**/*.car"],
	server: { host: true },
	build: {
		// Hashed, content-addressed assets land under /_app/assets (Bartok
		// Pages' default `assetsDir`), which the host serves with a long-lived
		// immutable cache - see public/_headers.
		// Never inline SVGs as data URIs: the icon sprite is referenced with
		// `<use href="...#id">`, and browsers don't resolve a #fragment against a
		// data: URI - it must stay a real (hashed) file. `false` opts out;
		// `undefined` keeps Vite's default size threshold for everything else.
		assetsInlineLimit: (filePath) =>
			filePath.endsWith(".svg") ? false : undefined,
	},
	// @sfotty-pie/a8 is a linked workspace package built to dist. Excluding it
	// from dep pre-bundling lets Vite pick up its rebuilds (from the root
	// `pnpm dev` watch) and reload, instead of serving a stale optimized copy.
	optimizeDeps: {
		exclude: ["@sfotty-pie/a8", "@sfotty-pie/sfotty"],
	},
});
