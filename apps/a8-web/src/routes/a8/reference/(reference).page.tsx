import { pageHead } from "../../../head.ts";
import { messages } from "../../../messages.ts";
import { NavLink, PlaceholderIndex } from "../../../placeholder.tsx";

const t = messages.pages.reference;

export const head = pageHead({ title: t.title });

// /a8/reference - reference index.
export default function ReferenceIndexPage() {
	return (
		<PlaceholderIndex heading={t.heading}>
			<NavLink href="/a8/reference/atascii-and-keyboard">
				{t.atasciiKeyboard}
			</NavLink>
		</PlaceholderIndex>
	);
}
