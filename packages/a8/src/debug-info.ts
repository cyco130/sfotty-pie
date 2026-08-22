import {
	attachDebugInfo as attachDebugInfoTo,
	evaluateDebugExpr as evaluateDebugExprOn,
	hexdumpLines as hexdumpLinesWith,
	ReadOptions,
	type DebugController,
	type DebugExpr,
	type DebugInfo,
	type DebugLogKind,
	type DebugTarget as CoreDebugTarget,
	type Sfotty,
} from "@sfotty-pie/sfotty";
import type { Mmu } from "./mmu.ts";

// The spasm debug-info sidecar on an Atari: the runtime (parsing, records,
// expression evaluation, channel specs) lives in the sfotty core; this
// adapts the MMU - PEEK reads and execute observers - and supplies ATASCII
// glyphs for `.rt::bytes` text columns.
export {
	formatDebugValue,
	parseDebugInfo,
	type DebugController,
	type DebugExpr,
	type DebugInfo,
	type DebugItem,
	type DebugLogKind,
	type DebugOp,
	type DebugRecord,
} from "@sfotty-pie/sfotty";

/** What a debug record needs from the machine - satisfied by `Atari`. */
export interface DebugTarget {
	mmu: Pick<Mmu, "observeExecute" | "read">;
	cpu: Sfotty;
	/** The counters behind `.rt::cycles` / `.rt::clocks` (an `Atari`
	 * has them; a target without reports "no counter" at the record). */
	readonly cpuCycles?: number;
	readonly machineCycles?: number;
}

function coreTarget(target: DebugTarget): CoreDebugTarget {
	return {
		cpu: target.cpu,
		peek: (address) => target.mmu.read(address & 0xffff, ReadOptions.PEEK),
		observeExecute: (address, callback) =>
			target.mmu.observeExecute(address, () => callback()),
		glyphs: ATASCII_GLYPHS,
		...("cpuCycles" in target && {
			cycles: () => target.cpuCycles ?? 0,
			clocks: () => target.machineCycles ?? 0,
		}),
	};
}

/**
 * Install a sidecar's records on an Atari and return their controller.
 * Enabled records at an address share one execute *observer* (committed
 * opcode fetch - fires exactly once per executed instruction, never on
 * interrupt double-fetches or RDY stalls, and can't perturb the machine).
 * See the core's `attachDebugInfo` for the semantics.
 */
export function attachDebugInfo(
	target: DebugTarget,
	info: DebugInfo,
	log: (message: string, kind: DebugLogKind) => void,
): DebugController {
	return attachDebugInfoTo(coreTarget(target), info, log);
}

/** Evaluate a folded debug expression against the live machine. */
export function evaluateDebugExpr(
	expr: DebugExpr,
	target: DebugTarget,
): bigint {
	return evaluateDebugExprOn(expr, coreTarget(target));
}

// Glyph per ATASCII code $00-$7F, for hexdump text columns (the high half
// is the same glyphs in inverse video, which browser consoles can't show
// portably - high-bit bytes render as their base glyph). Mirrors spift's
// text.ts table.
export const ATASCII_GLYPHS =
	// $00
	"♥├▕┘┤┐╱╲◢▗◣▝▘▔▁▖" +
	// $10
	"♣┌─┼•▄▏┬┴▌└␛↑↓←→" +
	// $20
	" !\"#$%&'()*+,-./" +
	// $30
	"0123456789:;<=>?" +
	// $40
	"@ABCDEFGHIJKLMNO" +
	// $50
	"PQRSTUVWXYZ[\\]^_" +
	// $60
	"♦abcdefghijklmno" +
	// $70
	"pqrstuvwxyz♠|↖◀▶";

/**
 * Format `count` bytes read via `read` as 16-byte hexdump rows with an
 * ATASCII glyph column, spift-hexdump style. Serves the sidecar `.rt::bytes` item
 * and the dev console's `a8.dump`.
 */
export function hexdumpLines(
	read: (address: number) => number,
	address: number,
	count: number,
): string[] {
	return hexdumpLinesWith(read, address, count, ATASCII_GLYPHS);
}
