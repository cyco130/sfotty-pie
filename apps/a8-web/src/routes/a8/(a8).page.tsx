import { pageHead } from "../../head.ts";
import { messages } from "../../messages.ts";
import { NavLink, PlaceholderIndex } from "../../placeholder.tsx";

const t = messages.pages.atari;

export const head = pageHead({ title: t.title });

// /a8 - the Atari section index (emulator, reference; later: docs/manual).
export default function AtariIndexPage() {
	return (
		<PlaceholderIndex heading={t.heading}>
			<NavLink href="/a8/emu">{t.emu}</NavLink>
			<NavLink href="/a8/docs" description={t.docsDesc}>
				{t.docs}
			</NavLink>
			<NavLink href="/a8/reference" description={t.referenceDesc}>
				{t.reference}
			</NavLink>
		</PlaceholderIndex>
	);
}
