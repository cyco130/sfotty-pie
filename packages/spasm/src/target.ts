import { ENCODINGS, isEncoding, type Encoding } from "./text-encoding.ts";

/**
 * A target: a named bundle of defaults *with an identity* - code can branch
 * on which machine (`.if .target::name = "atari"` - POKEY, not SID), not
 * just on the bundle's members. Deliberately small: output shape belongs to
 * format modules; placement to the (future) linker.
 */
export type TargetName = "generic" | "atari";

export interface ResolvedTarget {
	name: TargetName;
	/** The CPU family. NMOS-only today; the slot is the point. */
	cpu: "nmos";
	/** The default text encoding (`.encode`/`.length`, `'c'` literals, and
	 *  `"string"` data lowering). */
	encoding: Encoding;
	/** The standard-library *prefixes* this target exposes - top-level
	 * directories under the shipped `lib/` root, named in imports
	 * (`.import "spasm/branch"`, `.import "atari/pokey"`). Everything is
	 * scoped; a prefix outside this list doesn't resolve for the target. */
	libraries: readonly string[];
}

export const TARGETS: Record<TargetName, ResolvedTarget> = {
	generic: {
		name: "generic",
		cpu: "nmos",
		encoding: "utf8",
		libraries: ["spasm"],
	},
	atari: {
		name: "atari",
		cpu: "nmos",
		encoding: "atari",
		libraries: ["atari", "spasm"],
	},
};

export function isTargetName(name: string): name is TargetName {
	return name in TARGETS;
}

/** Assembly options: pick a target bundle, override members. */
export interface AssembleOptions {
	/** The target (default "generic": NMOS, utf8). */
	target?: TargetName;
	/** Default-encoding override (beats the target's). */
	encoding?: Encoding;
}

/** The effective target: bundle plus member overrides. */
export function resolveTarget(options?: AssembleOptions): ResolvedTarget {
	const bundle = TARGETS[options?.target ?? "generic"];
	return options?.encoding === undefined
		? bundle
		: { ...bundle, encoding: options.encoding };
}

export { ENCODINGS, isEncoding, type Encoding };
