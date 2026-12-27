import type { HeadProps } from "@bartokjs/pages";

/**
 * The varying part of a page's document head. A page (or layout) exports the
 * result as its `head`:
 *
 *     export const head = pageHead({ title: "...", description: "..." });
 *
 * `title` also drives `og:title` and `description` drives `og:description`; the
 * constant tags (icon, og:image, og:site_name, ...) are declared once by the
 * root layout (routes/layout.tsx). Bartok Pages applies the head on both sides:
 * into the prerendered document at build time, and onto the live document on
 * navigation.
 */
export function pageHead(head: {
	/** `<title>` and `og:title`. */
	title?: string;
	/** `<meta name="description">` and `og:description`. */
	description?: string;
}): HeadProps {
	const { title, description } = head;
	return {
		...(title !== undefined && { title, "og:title": title }),
		...(description !== undefined && {
			description,
			"og:description": description,
		}),
	};
}
