// Programmatic navigation for non-component code (the host, commands).
// Components can use Bartok Pages' useNavigate() hook, but the host is not a
// component - so the browser entry hands the router's navigation over here
// once it has started (see entry.client.tsx). Panel transitions pass
// { replace: true }: URLs are for deep-linking, not browser history.
export interface NavigateOptions {
	replace?: boolean;
}

type RouteFn = (url: string, options: NavigateOptions) => void;

let routeFn: RouteFn | null = null;

/** Called once from the browser entry to wire up {@link navigate}. */
export function setRouter(fn: RouteFn): void {
	routeFn = fn;
}

export function navigate(to: string, options: NavigateOptions = {}): void {
	routeFn?.(to, options);
}

/** The current path - for non-component code that needs to branch on the route. */
export function currentPath(): string {
	return window.location.pathname;
}

/** The current path plus query - for `back`-style return links that should
 *  restore in-page state kept in the query (the library list's search). */
export function currentUrl(): string {
	return window.location.pathname + window.location.search;
}
