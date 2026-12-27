import { pageHead } from "../../head.ts";
import { messages } from "../../messages.ts";
import { NavLink, PlaceholderIndex } from "../../placeholder.tsx";

const t = messages.pages.labs;

export const head = pageHead({ title: t.title });

// /labs - index of the scratch/probe tools.
export default function LabsIndexPage() {
	return (
		<PlaceholderIndex heading={t.heading}>
			<NavLink href="/labs/keyboard">{t.keyboard}</NavLink>
		</PlaceholderIndex>
	);
}
