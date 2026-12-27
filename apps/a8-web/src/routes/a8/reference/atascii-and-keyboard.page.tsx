import { Docs } from "../../../docs/docs.tsx";
import { pageHead } from "../../../head.ts";
import { messages } from "../../../messages.ts";

export const head = pageHead({ title: messages.pages.atasciiKeyboard.title });

// /a8/reference/atascii-and-keyboard - the generated character-set + keyboard
// tables. A content page, so it scrolls within the app shell.
export default function AtasciiKeyboardPage() {
	return (
		<div class="h-full overflow-y-auto">
			<Docs />
		</div>
	);
}
