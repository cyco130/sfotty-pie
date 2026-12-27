import { Codes } from "./codes.ts";
import type { SegmentAttributes } from "./evaluate.ts";
import type { Expression, ExpansionSite, MessageNote } from "./parser.ts";
import type { SymbolKind } from "./symbols.ts";
import type { AddressValue, Value } from "./value.ts";

/**
 * A layout item, produced during collection. Byte runs and `.org` are concrete;
 * a label resolves to the location counter when render reaches it; a `res`
 * evaluates its count when render reaches it (so `*`-relative fills like
 * `.res $2000 - *` see the exact location); `.emit` / `.emplace` place another
 * segment at the current location.
 */
export type Item =
	| {
			kind: "bytes";
			bytes: number[];
			/** The originating statement, for "emplaced segment emits bytes". */
			moduleId: string;
			span: readonly [number, number];
			trail?: readonly ExpansionSite[];
	  }
	| { kind: "org"; addr: bigint }
	| {
			kind: "label";
			moduleId: string;
			name: string;
			symbolKind: SymbolKind;
			span: readonly [number, number];
			/** Statement identity: labels on one statement share it, so they
			 * alias - and share an auto-size run. */
			aliasGroup?: number;
			/** Written as a local label (`@name`): it never ends another
			 * label's auto-size run. */
			local?: true;
	  }
	| {
			kind: "res";
			expression: Expression;
			/** `.fill`'s byte value; absent = zeros (`.res`). */
			fill?: Expression;
			/** The count's resolution scope: the *collecting* module (spliced
			 * call-site tokens are unstamped and must resolve there; body
			 * tokens carry their own origins). */
			moduleId: string;
			span: readonly [number, number];
			/** Where the span's tokens live - the report file. A macro-body
			 * count reports in the macro's file. */
			reportFile?: string;
			trail?: readonly ExpansionSite[];
			/** The settable symbols as they stood where the `.res` was
			 * collected - a count reads them at its textual position, not
			 * their final values. */
			variables?: ReadonlyMap<string, Value | undefined>;
	  }
	| {
			kind: "emit" | "emplace";
			segment: string;
			moduleId: string;
			span: readonly [number, number];
			/** The macro-expansion path that produced the statement, for
			 * "while expanding" notes on render-time diagnostics. */
			trail?: readonly ExpansionSite[];
			/** `.emit_load`: bytes here (load address), labels bind at the
			 * segment's `.emplace_run`. */
			loadOnly?: true;
			/** `.emplace_run`: the run address (labels bind here) of a segment
			 * whose bytes an `.emit_load` places elsewhere. */
			runOnly?: true;
	  }
	| {
			/** A run boundary for automatic label sizing - pushed where the
			 * text switches segments or a module ends, so a label's run never
			 * silently continues across either. Renders to nothing. */
			kind: "boundary";
	  }
	| {
			/** A sizing unit opening or closing - a `.scope` block, one
			 * `.for`/`.repeat` iteration, or a macro expansion. A label's run
			 * ends where its own unit ends, and labels in nested units don't
			 * cut it. Renders to nothing. */
			kind: "unit";
			open: boolean;
	  };

/** A segment accumulates an ordered list of layout items during collection. */
export class Segment {
	readonly name: string;
	readonly items: Item[] = [];
	/**
	 * The segment's declared attributes (`.define_segment "X", addrspace: N,
	 * readable: 0, writable: 0`): its labels and `*` inherit them. A missing
	 * key = not declared this pass (defaults apply - space 0, readable and
	 * writable - or the previous pass's value while a declaration later in
	 * the text is still to be reached).
	 */
	attributes: SegmentAttributes = {};
	constructor(name: string) {
		this.name = name;
	}
}

export type DefineLabel = (
	moduleId: string,
	name: string,
	value: AddressValue,
	kind: SymbolKind,
	span: readonly [number, number],
) => void;

/**
 * Evaluate a `res` item's count at its render position - `location` is the
 * exact LC when render reaches the item. Injected by the caller so layout
 * stays free of the evaluator (same layering as `DefineLabel`).
 */
export type EvaluateAt = (
	expression: Expression,
	moduleId: string,
	location: bigint,
	/** The rendering segment's inheritable attributes (what `*` carries). */
	attributes: SegmentAttributes,
	trail?: readonly ExpansionSite[],
	/** The item's captured settable-symbol values, if any. */
	variables?: ReadonlyMap<string, Value | undefined>,
) => Value | undefined;

type Reporter = (
	code: string,
	message: string,
	span: readonly [number, number],
	file?: string,
	options?: {
		notes?: MessageNote[];
		symbol?: string;
		/** Passed through for the caller to narrate as expansion notes. */
		trail?: readonly ExpansionSite[];
	},
) => void;

export interface RenderResult {
	/** The first root's (`OUTPUT`) bytes. */
	bytes: number[];
	/** Every root's bytes, by root name (`OUTPUT`, `OUTPUT2`, ...). */
	outputs: Map<string, number[]>;
	/** The root each rendered segment landed under. */
	rootOf: Map<string, string>;
	/** The *run* base each rendered segment landed at - where its labels
	 * point (`.emit`, `.emplace`, `.emplace_run`). */
	bases: Map<string, bigint>;
	/** The *load* base - where its bytes sit (`.emit`, `.emit_load`); null
	 * for a segment placed to run only (`.emplace`), whose bytes are nowhere. */
	loadBases: Map<string, bigint | null>;
	/**
	 * Resolved size of each `res` item, keyed by segment name + NUL + the
	 * item's ordinal among the segment's `res` items. Fed back into the next
	 * pass's collect, whose running location advances by the previous render's
	 * sizes (one pass of lag, absorbed by the fixpoint).
	 */
	resSizes: Map<string, bigint>;
	/**
	 * Rendered byte length of each segment. Fed back like `resSizes`: collect
	 * advances its running location by a placed segment's previous-pass size,
	 * so `*` after an `.emit`/`.emplace` (a bounds check, say) is meaningful.
	 */
	sizes: Map<string, bigint>;
	/** The rendered bytes of each segment (`.segment(name)::bytes` reads
	 * last pass's - a header that checksums an image, say). */
	rendered: Map<string, number[]>;
}

/**
 * Render from the root segment, recursing through `.emit`/`.emplace`. Byte runs
 * append and advance the location counter; `.org` jumps it without emitting (so
 * the file stays contiguous while run addresses diverge); a label resolves to
 * the current LC; `.emit "X"` renders X at the current LC and splices its bytes
 * (so X's labels become `base + offset`); `.emplace "X"` does the same but
 * reserves the space without emitting bytes.
 */
export function render(
	segments: Map<string, Segment>,
	rootNames: readonly string[],
	defineLabel: DefineLabel,
	evaluateAt: EvaluateAt,
	report: Reporter,
	previousBases: ReadonlyMap<string, bigint> = new Map(),
): RenderResult {
	const bases = new Map<string, bigint>();
	const loadBases = new Map<string, bigint | null>();
	// Which root each rendered segment landed under (an output file's).
	const rootOf = new Map<string, string>();
	let currentRoot = rootNames[0] ?? "OUTPUT";
	const resSizes = new Map<string, bigint>();
	const sizes = new Map<string, bigint>();
	// A segment renders once per pass, when the walk first reaches either of
	// its placements; the other placement reuses the bytes.
	const rendered = new Map<string, number[]>();
	const onStack = new Set<string>();
	// The placement sites of each placed segment - run side and load side
	// separately (`.emit` is both) - for "first placed here" and cycle-chain
	// notes; the root has no site.
	type Site = { span: readonly [number, number]; moduleId: string };
	const placements = new Map<string, Site>(); // run side (any placement)
	const loadPlacements = new Map<string, Site>();
	const stackList: string[] = [];

	const placementNote = (message: string, name: string): MessageNote[] => {
		const site = placements.get(name);
		return site
			? [
					{
						message,
						start: site.span[0],
						end: site.span[1],
						file: site.moduleId,
					},
				]
			: [];
	};

	function renderSegment(
		segment: Segment,
		baseLC: bigint,
		emplaced: boolean,
	): number[] {
		bases.set(segment.name, baseLC);
		rootOf.set(segment.name, currentRoot);
		onStack.add(segment.name);
		stackList.push(segment.name);

		let lc = baseLC;
		let resIndex = 0;
		const bytes: number[] = [];
		// Collect is complete by render time, so declared attributes are final.
		const attributes = segment.attributes;
		// Labels define at the end of the walk so each can carry its
		// *auto-run size*: the bytes from the label to the next cut - a
		// non-local label in the same sizing unit (same-statement aliases
		// share a run), the end of the label's unit (a `.scope`, a loop
		// iteration, a macro expansion - so an expansion never splits its
		// host's extent, and a scope's members belong to the label before
		// it), an `.org`, a segment switch or module end ("boundary" items),
		// or the segment's end. `depth` is the unit nesting at each item;
		// it may go negative within a segment (a unit entered in another
		// segment), which the relative comparisons don't mind.
		const pending: {
			item: Extract<Item, { kind: "label" }>;
			lc: bigint;
			order: number;
			depth: number;
		}[] = [];
		// A cut applies to pending labels at `minDepth` or deeper.
		const cuts: {
			order: number;
			lc: bigint;
			minDepth: number;
			aliasKey?: string;
		}[] = [];
		let order = 0;
		let depth = 0;
		for (const item of segment.items) {
			order++;
			switch (item.kind) {
				case "unit":
					if (item.open) {
						depth++;
					} else {
						cuts.push({ order, lc, minDepth: depth });
						depth--;
					}
					break;
				case "bytes":
					// An emplaced segment reserves address space but never reaches
					// the file - real content there would be silently dropped.
					if (emplaced && item.bytes.length > 0) {
						report(
							Codes.EmplacedContent,
							`Emplaced segment "${segment.name}" contains byte-emitting content - only \`.res\` is allowed`,
							item.span,
							item.moduleId,
							{ trail: item.trail },
						);
					}
					bytes.push(...item.bytes);
					lc += BigInt(item.bytes.length);
					break;
				case "org":
					cuts.push({ order, lc, minDepth: -Infinity });
					lc = item.addr;
					break;
				case "boundary":
					cuts.push({ order, lc, minDepth: -Infinity });
					break;
				case "label":
					pending.push({ item, lc, order, depth });
					if (!item.local) {
						cuts.push({
							order,
							lc,
							minDepth: depth,
							// Same-statement labels are aliases and share a run;
							// the key lets an alias skip its siblings' cuts.
							aliasKey:
								item.moduleId + "\0" + (item.aliasGroup ?? item.span[0]),
						});
					}
					break;
				case "res": {
					const value = evaluateAt(
						item.expression,
						item.moduleId,
						lc,
						attributes,
						item.trail,
						item.variables,
					);
					let count = 0n; // unresolved this pass -> 0; later passes settle it
					if (value !== undefined && typeof value !== "bigint") {
						report(
							Codes.ResRequiresNumber,
							`\`.${item.fill ? "fill" : "res"}\` requires a numeric count`,
							item.span,
							item.reportFile ?? item.moduleId,
							{ trail: item.trail },
						);
					} else if (value !== undefined && value < 0n) {
						report(
							Codes.ResOverflow,
							`\`.${item.fill ? "fill" : "res"}\` count is negative - content overflows the fill boundary`,
							item.span,
							item.reportFile ?? item.moduleId,
							{ trail: item.trail },
						);
					} else if (value !== undefined) {
						count = value;
					}
					resSizes.set(segment.name + "\0" + resIndex, count);
					resIndex++;
					// Reserved space is zeros (`.res`) or the fill byte
					// (`.fill`); whether they reach the file is the parent's
					// emit-vs-emplace decision, like any other bytes.
					let fill = 0;
					if (item.fill && emplaced) {
						// `.fill` is data: in an emplaced segment its bytes would
						// go nowhere, like any other content.
						report(
							Codes.EmplacedContent,
							`Emplaced segment "${segment.name}" contains \`.fill\` - only \`.res\` is allowed (its bytes reach no file)`,
							item.span,
							item.reportFile ?? item.moduleId,
							{ trail: item.trail },
						);
					} else if (item.fill) {
						const fillValue = evaluateAt(
							item.fill,
							item.moduleId,
							lc,
							attributes,
							item.trail,
							item.variables,
						);
						if (
							fillValue !== undefined &&
							(typeof fillValue !== "bigint" ||
								fillValue < -128n ||
								fillValue > 255n)
						) {
							report(
								Codes.FillRequiresByte,
								"`.fill` takes a byte value (-128..255)",
								item.span,
								item.reportFile ?? item.moduleId,
								{ trail: item.trail },
							);
						} else if (fillValue !== undefined) {
							fill = Number(fillValue & 0xffn);
						}
					}
					for (let i = 0; i < Number(count); i++) bytes.push(fill);
					lc += count;
					break;
				}
				case "emit":
				case "emplace": {
					const sub = segments.get(item.segment);
					if (!sub) {
						report(
							Codes.UnknownSegment,
							`Unknown segment "${item.segment}"`,
							item.span,
							item.moduleId,
							{ trail: item.trail },
						);
						break;
					}
					if (onStack.has(sub.name)) {
						// The chain of in-progress placements, outermost first, walks
						// the cycle for the reader.
						const cycle = stackList.slice(stackList.indexOf(sub.name));
						report(
							Codes.CircularPlacement,
							`Circular .${item.kind} of segment "${sub.name}"`,
							item.span,
							item.moduleId,
							{
								notes: cycle.flatMap((name) =>
									placementNote(`While placing "${name}"`, name),
								),
							},
						);
						break;
					}
					// Which sides this placement claims: `.emit` both, `.emplace`
					// run, `.emit_load` load, `.emplace_run` run. A second claim of
					// a side is a contradiction (two addresses for the labels, or
					// two copies of the bytes).
					const claimsRun = !(item.kind === "emit" && item.loadOnly);
					const claimsLoad = item.kind === "emit";
					const site: Site = { span: item.span, moduleId: item.moduleId };
					if (claimsRun && placements.has(sub.name)) {
						report(
							Codes.PlacedMoreThanOnce,
							`Segment "${sub.name}" is placed more than once`,
							item.span,
							item.moduleId,
							{ notes: placementNote("First placed here", sub.name) },
						);
						break;
					}
					if (claimsLoad && loadPlacements.has(sub.name)) {
						const first = loadPlacements.get(sub.name)!;
						report(
							Codes.PlacedMoreThanOnce,
							`Segment "${sub.name}" is emitted more than once`,
							item.span,
							item.moduleId,
							{
								notes: [
									{
										message: "First emitted here",
										start: first.span[0],
										end: first.span[1],
										file: first.moduleId,
									},
								],
							},
						);
						break;
					}
					if (claimsRun) placements.set(sub.name, site);
					if (claimsLoad) loadPlacements.set(sub.name, site);
					if (emplaced && item.kind === "emit") {
						report(
							Codes.EmitInsideEmplaced,
							"Cannot `.emit` inside an emplaced segment - use `.emplace`",
							item.span,
							item.moduleId,
						);
					}
					// The run base the segment renders against: this placement
					// if it claims the run side; for a load-only placement, the
					// run base already assigned this pass (`.emplace_run` reached
					// first) or the previous pass's (one pass of lag, absorbed by
					// the fixpoint) - and, failing both, here.
					const runBase = claimsRun
						? lc
						: (bases.get(sub.name) ?? previousBases.get(sub.name) ?? lc);
					let subBytes = rendered.get(sub.name);
					if (subBytes === undefined) {
						subBytes = renderSegment(
							sub,
							runBase,
							emplaced || (item.kind === "emplace" && !item.runOnly),
						);
						rendered.set(sub.name, subBytes);
					} else if (claimsRun) {
						// Rendered already by an earlier `.emit_load` (against a
						// lagging base): this is the real run base for next pass.
						bases.set(sub.name, lc);
					}
					if (claimsLoad) {
						loadBases.set(sub.name, lc);
						bytes.push(...subBytes);
					} else if (item.kind === "emplace" && !item.runOnly) {
						loadBases.set(sub.name, null); // run only: bytes nowhere
					}
					lc += BigInt(subBytes.length); // a reservation advances too
					break;
				}
			}
		}

		for (const {
			item,
			lc: labelLc,
			order: labelOrder,
			depth: labelDepth,
		} of pending) {
			// The first cut strictly after this label's item that reaches its
			// depth - skipping same-statement aliases, which share the run.
			const key = item.moduleId + "\0" + (item.aliasGroup ?? item.span[0]);
			const cut = cuts.find(
				(c) =>
					c.order > labelOrder &&
					c.aliasKey !== key &&
					labelDepth >= c.minDepth,
			);
			const end = cut ? cut.lc : lc;
			const size = end >= labelLc ? end - labelLc : 0n;
			defineLabel(
				item.moduleId,
				item.name,
				{
					type: "address",
					base: ((labelLc % 0x10000n) + 0x10000n) % 0x10000n,
					size,
					addrsize: null,
					// Labels take their segment's inheritable attributes.
					addrspace: attributes.addrspace ?? 0n,
					readable: attributes.readable ?? 1,
					writable: attributes.writable ?? 1,
				},
				item.symbolKind,
				item.span,
			);
		}
		onStack.delete(segment.name);
		stackList.pop();
		sizes.set(segment.name, BigInt(bytes.length));
		return bytes;
	}

	// Each root - an output file - renders as its own tree, in order, in
	// the one pass (segments placed under a root belong to that file).
	const outputs = new Map<string, number[]>();
	for (const rootName of rootNames) {
		currentRoot = rootName;
		const root = segments.get(rootName);
		outputs.set(rootName, root ? renderSegment(root, 0n, false) : []);
		loadBases.set(rootName, 0n);
	}
	const bytes = outputs.get(rootNames[0] ?? "OUTPUT") ?? [];
	return {
		bytes,
		outputs,
		rootOf,
		bases,
		loadBases,
		resSizes,
		sizes,
		rendered,
	};
}
