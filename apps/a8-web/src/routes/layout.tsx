import "../index.css";
import type { Levels } from "../routes.gen.ts";

// The root layout: no component, just the global style sheet and the document
// head every page shares. Pages add their own title/description on top (see
// head.ts). It is an object rather than a function so the client-rendered
// pages' shells carry it too.

// It's an app, not a document: no rubber-band scroll, no pull-to-refresh, no
// double-tap zoom, no iOS font inflation, no tap-highlight flash on the touch
// controls. Inline (not in index.css) so the black background is there before
// the style sheet arrives.
const DOCUMENT_STYLE = `
html, body, #root { margin: 0; height: 100%; background: #000; }
html, body {
	overflow: hidden;
	overscroll-behavior: none;
	touch-action: manipulation;
	-webkit-text-size-adjust: 100%;
	-webkit-tap-highlight-color: transparent;
}
`;

export const head: Levels["layout"]["head"] = {
	title: "Sfotty Pie A8 Web",
	viewport:
		"width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no",
	htmlAttributes: { lang: "en" },
	// Constant social-card tags; pages override og:title/og:description. The
	// 1200x630 card (media/og.svg -> public/og.png) is referenced
	// root-relative; give og:image an absolute URL once SITE_ORIGIN lands,
	// since a few scrapers require it.
	"og:type": "website",
	"og:image": "/og.png",
	"twitter:card": "summary_large_image",
	elements: [
		{
			tagName: "link",
			rel: "icon",
			type: "image/svg+xml",
			href: "/sfotty-pie.svg",
		},
		{ property: "og:site_name", content: "Sfotty Pie" },
		{ property: "og:image:width", content: "1200" },
		{ property: "og:image:height", content: "630" },
		{
			property: "og:image:alt",
			content: "Sfotty Pie - Atari 8-bit emulator, in your browser",
		},
		{ tagName: "style", key: "document", textContent: DOCUMENT_STYLE },
	],
};
