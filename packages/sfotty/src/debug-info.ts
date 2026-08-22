import { traceLine } from "./disasm.ts";
import type { Sfotty } from "./sfotty.ts";

// The spasm debug-info sidecar (`<artifact>.debug.json`) runtime: parse a
// sidecar, install its records on a machine, evaluate them against the live
// CPU. The types mirror spasm's producer side structurally - the JSON format
// is the contract (spasm is not a dependency; the shapes are declared, not
// imported). Records are self-contained: folded expressions hold constants,
// operators, and runtime accessors only, so evaluation needs no symbol
// table. Machine-agnostic: a target supplies the CPU, a side-effect-free
// byte reader, and an execute observer (see `DebugTarget`); the Atari core
// adapts its MMU, the CLI its flat RAM.

export interface DebugInfo {
	version: 1;
	/** Source file paths; records reference them by index. */
	files: string[];
	/** Channel names (colon hierarchies; `!` prefix = pinned always-on). */
	channels: string[];
	records: DebugRecord[];
}

export interface DebugRecord {
	/** The run address; fired at its committed opcode fetch. */
	address: number;
	/** `mark`: stores `expr`'s value under `id` when fired; `["mark", id]`
	 * reads it. Always armed (it costs one observer and logs nothing). */
	kind: "trace" | "assert" | "mark";
	/** The assert condition, or the mark's captured expression. */
	expr?: DebugExpr;
	/** The mark's identity. */
	id?: string;
	/** Trace items / assert announcement items. */
	items: DebugItem[];
	/** Index into {@link DebugInfo.files}. */
	file: number;
	/** Index into {@link DebugInfo.channels}; absent = the unnamed channel. */
	channel?: number;
	line: number;
	/** The directive as written. */
	text: string;
	/** Address-space id, reserved (absent = the linear main-RAM view). */
	space?: number;
}

export type DebugItem = string | DebugExpr;

/**
 * A folded debug expression: a bare number is a constant, an array is
 * `["op", ...operands]`. See spasm's debug-info module for the operator set.
 */
export type DebugExpr = number | DebugOp;
export type DebugOp = [op: string, ...args: (DebugExpr | string)[]];

/** A handle on an installed execute observer. */
export interface ObserverHandle {
	remove(): void;
}

/** What a debug record needs from the machine. */
export interface DebugTarget {
	cpu: Sfotty;
	/** A side-effect-free read of one byte (`address` is 0..$FFFF). */
	peek(address: number): number;
	/**
	 * Observe committed opcode fetches at `address` - fire `callback` exactly
	 * once per instruction executed there (never on interrupt double-fetches
	 * or stalls), before it executes.
	 */
	observeExecute(address: number, callback: () => void): ObserverHandle;
	/** Glyph per byte value $00-$7F for `.dump` text columns (default:
	 * printable ASCII, `.` elsewhere). */
	glyphs?: string;
	/** CPU cycles executed since reset (`.cpu::cycles`); absent = the host
	 * doesn't count, and a record reading it errors. */
	cycles?: () => number;
	/** Machine cycles elapsed since reset, DMA halts included
	 * (`.cpu::clocks`); absent on hosts without DMA. */
	clocks?: () => number;
	/** The values `.dbgmark`s captured, by id - set up by `attachDebugInfo`. */
	marks?: Map<string, bigint>;
}

/** What a debug log line is: a trace, a failed assert, or a record that
 * disarmed itself. A CLI can turn failed asserts into a crash. */
export type DebugLogKind = "trace" | "assert" | "disarm";

/** Parse and shape-check a sidecar. Throws with a reason on a bad file. */
export function parseDebugInfo(text: string): DebugInfo {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(
			`Not JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw new Error("Not a debug info object");
	}
	const info = parsed as Partial<DebugInfo>;
	if (info.version !== 1) {
		throw new Error(`Unsupported debug info version ${String(info.version)}`);
	}
	if (
		!Array.isArray(info.files) ||
		info.files.some((f) => typeof f !== "string")
	) {
		throw new Error("Missing files array");
	}
	if (
		!Array.isArray(info.channels) ||
		info.channels.some((c) => typeof c !== "string")
	) {
		throw new Error("Missing channels array");
	}
	if (!Array.isArray(info.records)) {
		throw new Error("Missing records array");
	}
	for (const record of info.records) {
		const r = record as Partial<DebugRecord>;
		if (
			typeof r.address !== "number" ||
			(r.kind !== "trace" && r.kind !== "assert" && r.kind !== "mark") ||
			!Array.isArray(r.items) ||
			typeof r.file !== "number" ||
			info.files[r.file] === undefined ||
			(r.channel !== undefined && info.channels[r.channel] === undefined)
		) {
			throw new Error("Malformed debug record");
		}
	}
	return info as DebugInfo;
}

/**
 * Controls an attached sidecar's records. Enable state is declarative,
 * `debug`-npm style: per-kind pattern specs evaluated against channel names.
 * A spec is comma-separated atoms - a channel glob (`sio:*`, `*` matches
 * across `:` segments) or `@file[:line]` (exact or `/`-suffix file match) -
 * each optionally `-`-negated, resolved **last-match-wins**, falling back to
 * the kind's default: traces default off, asserts default on. Records on a
 * `!`-prefixed (pinned) channel ignore both specs. A deliberate deviation
 * from the `debug` package's skips-always-win: last-match can re-enable a
 * child inside a disabled subtree (`-fs:*,fs:dir`).
 */
export interface DebugController {
	/** Set the trace spec (default "": all traces off); no argument reads it. */
	traces(spec?: string): string;
	/** Set the assert spec (default "": all asserts on); no argument reads it. */
	asserts(spec?: string): string;
	/** One line per record: state, kind, channel, site, source text. */
	list(): string[];
	/** Detach every installed trap - call when the image is unmounted. */
	remove(): void;
}

// Per-record runtime state, with names resolved out of the sidecar tables.
interface DebugEntry {
	record: DebugRecord;
	file: string;
	/** Channel name; "" = unnamed. Pinned entries keep the `!` here too. */
	channel: string;
	pinned: boolean;
	disarmed: boolean;
}

/** One parsed spec atom. */
interface SpecAtom {
	negate: boolean;
	/** Channel glob, compiled; undefined for a file atom. */
	regex?: RegExp;
	file?: string;
	line?: number;
}

/**
 * Install a sidecar's records on a machine and return their controller.
 * Enabled records at an address share one execute *observer* (committed
 * opcode fetch - fires exactly once per executed instruction, never on
 * interrupt double-fetches or RDY stalls, and can't perturb the machine),
 * firing in sidecar order. Traces log their items; a failing assert logs its
 * announcement and continues (v1 - pausing waits on the debugger).
 * Evaluation reads registers before the instruction executes and memory via
 * side-effect-free PEEK. A record whose expression fails to evaluate
 * (malformed sidecar) logs once and disarms itself. Spec changes physically
 * install/remove observers, so a fully-disabled address regains its fast
 * page path.
 */
export function attachDebugInfo(
	target: DebugTarget,
	info: DebugInfo,
	log: (message: string, kind: DebugLogKind) => void,
): DebugController {
	const entries: DebugEntry[] = info.records.map((record) => {
		const channel =
			record.channel === undefined ? "" : (info.channels[record.channel] ?? "");
		return {
			record,
			file: info.files[record.file] ?? "?",
			channel,
			pinned: channel.startsWith("!"),
			disarmed: false,
		};
	});

	const byAddress = new Map<number, DebugEntry[]>();
	for (const entry of entries) {
		const address = entry.record.address & 0xffff;
		const list = byAddress.get(address);
		if (list) list.push(entry);
		else byAddress.set(address, [entry]);
	}

	let traceSpec = "";
	let assertSpec = "";
	let traceAtoms: SpecAtom[] = [];
	let assertAtoms: SpecAtom[] = [];
	let removed = false;

	// Marks live on the target the records see: a delegating view over the
	// given one (calls keep their receiver - a class target's private
	// fields stay reachable), so one installation's marks never leak into
	// another's.
	const given = target;
	target = {
		get cpu() {
			return given.cpu;
		},
		peek: (address) => given.peek(address),
		observeExecute: (address, callback) =>
			given.observeExecute(address, callback),
		...(given.glyphs !== undefined && { glyphs: given.glyphs }),
		...(given.cycles && { cycles: () => given.cycles!() }),
		...(given.clocks && { clocks: () => given.clocks!() }),
		marks: new Map<string, bigint>(),
	};

	const enabled = (entry: DebugEntry): boolean => {
		if (entry.disarmed) return false;
		if (entry.pinned || entry.record.kind === "mark") return true;
		const isAssert = entry.record.kind === "assert";
		let verdict = isAssert; // the kind default
		for (const atom of isAssert ? assertAtoms : traceAtoms) {
			if (matchAtom(atom, entry)) verdict = !atom.negate;
		}
		return verdict;
	};

	// The installed observer per address (absent = none active there).
	const handles = new Map<number, ObserverHandle>();

	const where = (entry: DebugEntry): string =>
		`${entry.file}:${entry.record.line}`;

	const fireAt = (address: number): void => {
		for (const entry of byAddress.get(address) ?? []) {
			if (!enabled(entry)) continue;
			try {
				fireRecord(entry.record, where(entry), target, log);
			} catch (error) {
				log(
					`debug record ${where(entry)} failed to evaluate (${
						error instanceof Error ? error.message : String(error)
					}) - disarmed`,
					"disarm",
				);
				entry.disarmed = true;
			}
		}
		// A disarm may have idled this address: drop its observer.
		if (!(byAddress.get(address) ?? []).some(enabled)) {
			const handle = handles.get(address);
			if (handle) {
				handle.remove();
				handles.delete(address);
			}
		}
	};

	// Reconcile installed observers with the current enable states.
	const reconcile = (): void => {
		if (removed) return;
		for (const [address, list] of byAddress) {
			const active = list.some(enabled);
			const handle = handles.get(address);
			if (active && !handle) {
				handles.set(
					address,
					target.observeExecute(address, () => {
						fireAt(address);
					}),
				);
			} else if (!active && handle) {
				handle.remove();
				handles.delete(address);
			}
		}
	};

	reconcile();

	return {
		traces(spec?: string): string {
			if (spec !== undefined) {
				traceSpec = spec;
				traceAtoms = parseSpec(spec);
				reconcile();
			}
			return traceSpec;
		},
		asserts(spec?: string): string {
			if (spec !== undefined) {
				assertSpec = spec;
				assertAtoms = parseSpec(spec);
				reconcile();
			}
			return assertSpec;
		},
		list(): string[] {
			const lines = [
				`traces spec: ${JSON.stringify(traceSpec)} (default off)`,
				`asserts spec: ${JSON.stringify(assertSpec)} (default on)`,
			];
			for (const entry of entries) {
				const state = entry.disarmed
					? "dis"
					: entry.pinned
						? "pin"
						: enabled(entry)
							? "on "
							: "off";
				const channel = entry.channel === "" ? "-" : entry.channel;
				lines.push(
					`[${state}] ${entry.record.kind.padEnd(6)} ${channel.padEnd(16)} ` +
						`${where(entry)}  ${entry.record.text}`,
				);
			}
			return lines;
		},
		remove(): void {
			removed = true;
			for (const handle of handles.values()) handle.remove();
			handles.clear();
		},
	};
}

/** Parse a spec: comma-separated atoms, `-` negates, `@` marks a file atom. */
function parseSpec(spec: string): SpecAtom[] {
	const atoms: SpecAtom[] = [];
	for (let atom of spec.split(",")) {
		atom = atom.trim();
		if (!atom) continue;
		const negate = atom.startsWith("-");
		if (negate) atom = atom.slice(1);
		if (atom.startsWith("@")) {
			// `@file[:line]` - a trailing all-digit segment is the line.
			const rest = atom.slice(1);
			const colon = rest.lastIndexOf(":");
			const lineText = colon >= 0 ? rest.slice(colon + 1) : "";
			if (colon >= 0 && /^\d+$/.test(lineText)) {
				atoms.push({ negate, file: rest.slice(0, colon), line: +lineText });
			} else {
				atoms.push({ negate, file: rest });
			}
			continue;
		}
		// A channel glob: `*` crosses `:` segments, everything else literal.
		const source = atom
			.split("*")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".*");
		atoms.push({ negate, regex: new RegExp(`^${source}$`) });
	}
	return atoms;
}

function matchAtom(atom: SpecAtom, entry: DebugEntry): boolean {
	if (atom.regex) return atom.regex.test(entry.channel);
	if (atom.file === undefined || atom.file === "") return false;
	const fileMatches =
		entry.file === atom.file || entry.file.endsWith("/" + atom.file);
	return (
		fileMatches && (atom.line === undefined || atom.line === entry.record.line)
	);
}

/** Fire one record: log a trace's items, or a failing assert's announcement. */
function fireRecord(
	record: DebugRecord,
	where: string,
	target: DebugTarget,
	log: (message: string, kind: DebugLogKind) => void,
): void {
	if (record.kind === "mark") {
		if (record.id === undefined) throw new Error("mark without an id");
		target.marks?.set(
			record.id,
			record.expr === undefined ? 0n : evaluateDebugExpr(record.expr, target),
		);
		return;
	}
	if (record.kind === "assert") {
		const condition =
			record.expr === undefined ? 0n : evaluateDebugExpr(record.expr, target);
		if (condition !== 0n) return;
		const lines = [`assert failed ${where}: ${record.text}`];
		if (record.items.length) lines.push(...formatItems(record.items, target));
		lines.push(statusLine(target, record.address));
		log(lines.join("\n"), "assert");
		return;
	}
	// The first item line rides the header; a `.dump`'s rows keep their own
	// lines.
	const [first, ...rest] = formatItems(record.items, target);
	log(
		[`dbg ${where}:${first === undefined ? "" : ` ${first}`}`, ...rest].join(
			"\n",
		),
		"trace",
	);
}

/** Evaluate a folded debug expression against the live machine. */
export function evaluateDebugExpr(
	expr: DebugExpr,
	target: DebugTarget,
): bigint {
	if (typeof expr === "number") return BigInt(expr);
	const [op, ...args] = expr;
	const arg = (index: number): bigint => {
		const value = args[index];
		if (value === undefined || typeof value === "string") {
			throw new Error(`\`${op}\` is missing operand ${index}`);
		}
		return evaluateDebugExpr(value, target);
	};

	const cpu = target.cpu;
	switch (op) {
		case "str":
			throw new Error("`str` is text, not a number");
		case "cycles":
			if (!target.cycles) throw new Error("this host has no cycle counter");
			return BigInt(target.cycles());
		case "clocks":
			if (!target.clocks) {
				throw new Error("this host has no machine clock counter");
			}
			return BigInt(target.clocks());
		case "mark": {
			const id = args[0];
			if (typeof id !== "string") throw new Error("`mark` takes an id");
			const value = target.marks?.get(id);
			if (value === undefined) {
				throw new Error(
					`mark ${id.slice(id.lastIndexOf("\0") + 1)} was never reached`,
				);
			}
			return value;
		}
		case "num": {
			const text = args[0];
			if (typeof text !== "string") throw new Error("`num` takes a string");
			return BigInt(text);
		}
		// Registers and flags are zero-arg operators in one flat namespace -
		// the 6502 fixes the set. `b` is the internal B latch (what a pushed
		// status byte would carry), not a real register bit.
		case "a":
			return BigInt(cpu.A);
		case "x":
			return BigInt(cpu.X);
		case "y":
			return BigInt(cpu.Y);
		case "s":
			return BigInt(cpu.S);
		case "p":
			return BigInt(cpu.getP());
		case "pc":
			return BigInt(cpu.PC);
		case "n":
			return cpu.nFlag ? 1n : 0n;
		case "z":
			return cpu.zFlag ? 1n : 0n;
		case "c":
			return cpu.cFlag ? 1n : 0n;
		case "v":
			return cpu.vFlag ? 1n : 0n;
		case "d":
			return cpu.dFlag ? 1n : 0n;
		case "i":
			return cpu.iFlag ? 1n : 0n;
		case "b":
			return cpu.bFlag ? 1n : 0n;
		case "peek":
			return BigInt(peek(target, Number(arg(0) & 0xffffn)));
		case "dpeek": {
			const address = Number(arg(0) & 0xffffn);
			return BigInt(
				peek(target, address) | (peek(target, (address + 1) & 0xffff) << 8),
			);
		}
		// Unary (spasm semantics: arbitrary-precision, `lo`/`hi` mask bytes).
		case "neg":
			return -arg(0);
		case "lo":
			return arg(0) & 0xffn;
		case "hi":
			return (arg(0) >> 8n) & 0xffn;
		case "not":
			return arg(0) === 0n ? 1n : 0n;
		case "cpl":
			return ~arg(0);
		// The conditional: lazy like the assembler's - only the taken branch
		// evaluates.
		case "?":
			return arg(0) !== 0n ? arg(1) : arg(2);
		// Binary. `&&`/`||` short-circuit like spasm's.
		case "&&":
			return arg(0) === 0n ? 0n : arg(1) === 0n ? 0n : 1n;
		case "||":
			return arg(0) !== 0n ? 1n : arg(1) !== 0n ? 1n : 0n;
		case "=":
			return arg(0) === arg(1) ? 1n : 0n;
		case "!=":
			return arg(0) !== arg(1) ? 1n : 0n;
		case "<":
			return arg(0) < arg(1) ? 1n : 0n;
		case ">":
			return arg(0) > arg(1) ? 1n : 0n;
		case "<=":
			return arg(0) <= arg(1) ? 1n : 0n;
		case ">=":
			return arg(0) >= arg(1) ? 1n : 0n;
		case "+":
			return arg(0) + arg(1);
		case "-":
			return arg(0) - arg(1);
		case "*":
			return arg(0) * arg(1);
		case "^":
			return arg(0) ^ arg(1);
		case "&":
			return arg(0) & arg(1);
		case "|":
			return arg(0) | arg(1);
		case "<<":
		case ">>": {
			const count = arg(1);
			if (count < 0n) throw new Error("Negative shift count");
			return op === "<<" ? arg(0) << count : arg(0) >> count;
		}
		case "/":
		case "%": {
			const divisor = arg(1);
			if (divisor === 0n) throw new Error("Division by zero");
			return op === "/" ? arg(0) / divisor : arg(0) % divisor;
		}
		default:
			throw new Error(`Unknown operator \`${op}\``);
	}
}

function peek(target: DebugTarget, address: number): number {
	return target.peek(address & 0xffff);
}

/** Hex everywhere: `$1f`, `$0602`, negatives as `-$01`. */
export function formatDebugValue(value: bigint): string {
	const negative = value < 0n;
	const magnitude = negative ? -value : value;
	const digits = magnitude.toString(16);
	const width = digits.length <= 2 ? 2 : digits.length <= 4 ? 4 : digits.length;
	return `${negative ? "-" : ""}$${digits.padStart(width, "0")}`;
}

// Format a record's items: strings verbatim and expression values run
// together on one line (labels are written with their own spacing); a
// `.dump` breaks out as its own block of hex rows.
function formatItems(
	items: readonly DebugItem[],
	target: DebugTarget,
): string[] {
	const lines: string[] = [];
	let current = "";
	for (const item of items) {
		if (typeof item === "string") {
			current += item;
			continue;
		}
		if (
			Array.isArray(item) &&
			(item[0] === "dump" || item[0] === "dump_text")
		) {
			const [kind, addressExpr, sizeExpr, untilExpr] = item;
			const address =
				typeof addressExpr === "string" || addressExpr === undefined
					? 0
					: Number(evaluateDebugExpr(addressExpr, target) & 0xffffn);
			// `size` -1 = unbounded (a `.dump_text` with a terminator).
			const size =
				typeof sizeExpr === "string" || sizeExpr === undefined
					? 0
					: Number(evaluateDebugExpr(sizeExpr, target));
			if (kind === "dump_text") {
				// Inline, quoted: the bytes as text - up to `size`, stopping
				// before the terminator byte when one is given (never more
				// than 4096 bytes, so a missing terminator can't run away).
				const until =
					typeof untilExpr === "string" || untilExpr === undefined
						? undefined
						: Number(evaluateDebugExpr(untilExpr, target) & 0xffn);
				const limit = size < 0 ? 4096 : Math.min(size, 4096);
				const bytes: number[] = [];
				for (let i = 0; i < limit; i++) {
					const byte = peek(target, address + i);
					if (byte === until) break;
					bytes.push(byte);
				}
				current += `"${formatText(bytes, target.glyphs)}"`;
				continue;
			}
			if (current) {
				lines.push(current);
				current = "";
			}
			lines.push(
				...hexdumpLines((a) => peek(target, a), address, size, target.glyphs),
			);
			continue;
		}
		if (Array.isArray(item) && item[0] === "str") {
			current += formatRuntimeString(item, target);
			continue;
		}
		current += formatDebugValue(evaluateDebugExpr(item, target));
	}
	if (current) lines.push(current);
	return lines;
}

/** `["str", expr, base, min_length]` - spasm's `.str`/`.hex` of a run-time
 * value, formatted by its rules: digits in `base`, zero-padded to
 * `min_length` (-1: `.hex`'s default, the even length at or above the
 * digits), a negative value with a leading `-`. */
function formatRuntimeString(item: DebugOp, target: DebugTarget): string {
	const [, expr, baseArg, minArg] = item;
	if (expr === undefined || typeof expr === "string") {
		throw new Error("`str` is missing its value");
	}
	const value = evaluateDebugExpr(expr, target);
	const base = typeof baseArg === "number" ? baseArg : 10;
	const min = typeof minArg === "number" ? minArg : 0;
	const negative = value < 0n;
	let digits = (negative ? -value : value).toString(base);
	const pad = min < 0 ? digits.length + (digits.length % 2) : min;
	if (digits.length < pad) digits = digits.padStart(pad, "0");
	return (negative ? "-" : "") + digits;
}

/**
 * Bytes as text for a `.dump_text` item: through the target's glyph table
 * when it has one (an Atari's ATASCII - controls are graphics glyphs there,
 * high-bit bytes render as their base glyph), else printable ASCII verbatim
 * with C-style escapes for the rest (`\n`, `\t`, `\"`, `\\`, `\xNN`).
 */
export function formatText(bytes: readonly number[], glyphs?: string): string {
	let out = "";
	for (const byte of bytes) {
		if (glyphs !== undefined) {
			out += glyphs[byte & 0x7f] ?? ".";
			continue;
		}
		if (byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c) {
			out += String.fromCharCode(byte);
		} else if (byte === 0x0a) out += "\\n";
		else if (byte === 0x0d) out += "\\r";
		else if (byte === 0x09) out += "\\t";
		else if (byte === 0x22) out += '\\"';
		else if (byte === 0x5c) out += "\\\\";
		else out += "\\x" + byte.toString(16).padStart(2, "0");
	}
	return out;
}

/** Glyph per byte value $00-$7F for hexdump text columns: printable ASCII,
 * `.` for controls. */
export const ASCII_GLYPHS =
	"................" +
	"................" +
	" !\"#$%&'()*+,-./" +
	"0123456789:;<=>?" +
	"@ABCDEFGHIJKLMNO" +
	"PQRSTUVWXYZ[\\]^_" +
	"`abcdefghijklmno" +
	"pqrstuvwxyz{|}~.";

/**
 * Format `count` bytes read via `read` as 16-byte hexdump rows - address,
 * hex with a mid-row gap, and a glyph column (`glyphs` per byte value $00-$7F,
 * the high half rendered as its base glyph), spift-hexdump style. Serves the
 * sidecar `.dump` item and dev consoles.
 */
export function hexdumpLines(
	read: (address: number) => number,
	address: number,
	count: number,
	glyphs: string = ASCII_GLYPHS,
): string[] {
	const lines: string[] = [];
	for (let row = 0; row < count; row += 16) {
		let bytes = "";
		let text = "";
		for (let i = 0; i < 16; i++) {
			const present = row + i < count;
			const value = present ? read((address + row + i) & 0xffff) : 0;
			bytes += present ? value.toString(16).padStart(2, "0") : "  ";
			bytes += i === 7 ? "  " : " ";
			if (present) text += glyphs[value & 0x7f] ?? ".";
		}
		lines.push(
			`${((address + row) & 0xffff).toString(16).padStart(4, "0")}  ${bytes}|${text}|`,
		);
	}
	return lines;
}

function statusLine(target: DebugTarget, address: number): string {
	return traceLine(
		target.cpu,
		(a: number) => peek(target, a),
		address & 0xffff,
	);
}
