import { ENCODINGS, isEncoding, type Encoding } from "./text-encoding.ts";

/**
 * A target: a named bundle of defaults *with an identity* - code can branch
 * on which machine (`.if .target::name = "atari"` - POKEY, not SID), not
 * just on the bundle's members. Deliberately small: output shape belongs to
 * format modules; placement to the (future) linker.
 */
export type TargetName = "generic" | "atari" | "sfotty";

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
	/** The output formats the target knows, by file extension: the module
	 * whose `output_<format>` macro lays a program out. The default output
	 * (an entry that lays nothing out itself) picks one by the output
	 * file's extension, else `defaultFormat`. */
	formats: Readonly<Record<string, string>>;
	defaultFormat: string;
}

export const TARGETS: Record<TargetName, ResolvedTarget> = {
	generic: {
		name: "generic",
		cpu: "nmos",
		encoding: "utf8",
		libraries: ["spasm"],
		formats: { bin: "spasm/output/bin" },
		defaultFormat: "bin",
	},
	atari: {
		name: "atari",
		cpu: "nmos",
		encoding: "atari",
		libraries: ["atari", "spasm"],
		formats: {
			xex: "atari/output/xex",
			car: "atari/output/car",
			rom: "atari/output/rom",
			bin: "spasm/output/bin",
		},
		defaultFormat: "xex",
	},
	// The Sfotty Pie CLI's hypothetical machine (`@sfotty-pie/cli`): flat
	// RAM, an I/O page, `.sp65` executables.
	sfotty: {
		name: "sfotty",
		cpu: "nmos",
		encoding: "utf8",
		libraries: ["sfotty", "spasm"],
		formats: { sp65: "sfotty/output/sp65", bin: "spasm/output/bin" },
		defaultFormat: "sp65",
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
	/**
	 * The default output's format, for an entry that lays nothing out
	 * itself: a format name (`"xex"`, one of the target's `formats`), or
	 * undefined for the target's `defaultFormat`. The CLI derives it from
	 * the output file's extension. `false` disables the default output
	 * (tooling only - the CLI has no such switch).
	 */
	format?: string | false;
	/**
	 * `format` was asked for explicitly (the CLI's `--format`): an entry
	 * that lays out its own output is then an error, so the request isn't
	 * silently ignored.
	 */
	explicitFormat?: boolean;
	/**
	 * Tooling: wrap even an entry whose exports don't all map to the output
	 * macro's parameters, passing the ones that do (a helper module opened
	 * on its own has routine exports, not output knobs).
	 */
	lenientDefaultOutput?: boolean;
	/** Internal: the default output's wrapper module, set by the assembler
	 * for itself when it wraps an entry. */
	wrapper?: import("./default-output.ts").WrapperInfo;
	/** `spasm test`: build this one test block of `module` as the program
	 * (see testing.ts); every other test block is dropped. */
	test?: { module: string; name: string };
}

/** The extension-to-target inference the CLI uses when no target is given:
 * output file extensions that belong to exactly one target. */
export const TARGET_BY_EXTENSION: Readonly<Record<string, TargetName>> = {
	xex: "atari",
	car: "atari",
	atr: "atari",
	sp65: "sfotty",
};

/** The effective target: bundle plus member overrides. */
export function resolveTarget(options?: AssembleOptions): ResolvedTarget {
	const bundle = TARGETS[options?.target ?? "generic"];
	return options?.encoding === undefined
		? bundle
		: { ...bundle, encoding: options.encoding };
}

export { ENCODINGS, isEncoding, type Encoding };
