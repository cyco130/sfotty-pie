import { Link } from "@bartokjs/preact";
import { pageHead } from "../head.ts";
import { messages } from "../messages.ts";

const t = messages.pages.notFound;

export const head = pageHead({ title: t.title });

// Catch-all not-found page, for any URL no other page matches. The build writes
// it out as 404.html (a client-rendered shell), which a static host serves with
// a 404 status for every path that has no file.
export default function NotFoundPage() {
	return (
		<main class="flex h-full flex-col items-center justify-center gap-4 bg-black p-8 text-center text-neutral-300">
			<h1 class="text-3xl font-semibold text-white">{t.heading}</h1>
			<p class="text-neutral-400">{t.body}</p>
			<Link href="/" class="text-neutral-200 underline hover:text-white">
				{t.home}
			</Link>
		</main>
	);
}
