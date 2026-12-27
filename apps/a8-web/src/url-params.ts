import { useLocation, useNavigate } from "@bartokjs/preact";

/**
 * Two-way bind a set of query-string params to the URL, so view state (a
 * table's sort / filter / page) survives reload and is shareable. Returns the
 * current values (a missing param reads as "") and a setter that merges updates
 * - `null`/`""` deletes a param - and *replaces* the URL, so filtering doesn't
 * spam history. Reactive: a URL change re-renders the caller.
 */
export function useUrlParams<K extends string>(
	keys: readonly K[],
): [Record<K, string>, (updates: Partial<Record<K, string | null>>) => void] {
	const { current } = useLocation();
	const navigate = useNavigate();
	const params = {} as Record<K, string>;
	for (const key of keys) params[key] = current.searchParams.get(key) ?? "";

	const set = (updates: Partial<Record<K, string | null>>): void => {
		const next = new URLSearchParams(current.searchParams);
		for (const key of Object.keys(updates) as K[]) {
			const value = updates[key];
			if (value === null || value === undefined || value === "") {
				next.delete(key);
			} else {
				next.set(key, value);
			}
		}
		const qs = next.toString();
		// Replace - view state, not history - and leave scroll and focus alone:
		// it's a change within the page (typing in a filter box must not blur it).
		void navigate(qs ? `${current.pathname}?${qs}` : current.pathname, {
			replace: true,
			scroll: false,
		});
	};

	return [params, set];
}
