import { start } from "@bartokjs/pages/client";
import { setRouter } from "./navigate.ts";
import { find, hooks, renderer, routes } from "./routes.client.gen.ts";

// The browser entry: hydrates a prerendered page, or renders a client-rendered
// one into its empty shell. The boot (firmware, audio, host) lives in the
// emulator layout, so it runs lazily on entry to /a8/emu - content pages render
// instantly.
//
// `start()` resolves to the navigation, which is the only handle non-component
// code (the host, commands) has on the router - hand it to the navigate() seam.
void start({ routes, find, renderer, hooks }).then((navigation) => {
	setRouter((to, options) => void navigation.navigate(to, options));
});
