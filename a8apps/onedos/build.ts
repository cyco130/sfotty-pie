// Assemble OneDOS with spasm and build its disk images. Runs as `pnpm build`;
// spasm must be built first - the root build orders that via the workspace
// dependency.
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
	assemble,
	mergeDebugInfo,
	type DebugInfo,
	type Value,
} from "@sfotty-pie/spasm";
import { createFileHost } from "@sfotty-pie/spasm/file-host";
import {
	buildDiskImage,
	planFiles,
	SECTOR_LINK_OFFSET,
	type PlannedFile,
} from "./disk.ts";

// The standard filesystem host: relative imports resolve against the
// importing file, bare ones (`spasm/move`) through the atari target's
// standard library - the same rules the CLI and the language server use.
// Short names (diagnostics and debug sidecars) are package-relative.
const host = createFileHost({
	target: "atari",
	shortName: (id) => {
		const rel = relative(import.meta.dirname, id);
		return rel.length < id.length ? rel : id;
	},
});

/** Assemble one entry point, throwing on assembly errors. */
async function build(entry: string): Promise<{
	output: Uint8Array;
	symbols: Map<string, Value>;
	debugInfo: DebugInfo;
}> {
	// The atari target: ATASCII strings/char literals (matches spasm.jsonc,
	// which keeps the language server's view identical).
	const result = await assemble(resolve(import.meta.dirname, entry), host, {
		target: "atari",
	});
	const useColor = process.stderr.isTTY && !process.env.NO_COLOR;
	const rendered = result.diagnostics.map(
		(d) =>
			(useColor ? d.formattedColor : d.formatted) ??
			`${d.type} ${d.code}: ${d.message}`,
	);
	if (rendered.length) {
		process.stderr.write(rendered.join("\n\n") + "\n");
	}
	if (result.diagnostics.some((d) => d.type === "error")) {
		throw new Error(`Assembly failed: ${entry}`);
	}
	return result;
}

/** A symbol's location, as a number - it has to be a resolved address. */
function address(symbols: Map<string, Value>, name: string): number {
	const value = symbols.get(name);
	if (typeof value !== "object" || value === null || value.type !== "address") {
		throw new Error(`"${name}" is not defined as an address`);
	}
	return Number(value.base);
}

/**
 * Patch bytes into an assembled boot image at a symbol's address. The boot
 * params are patched rather than assembled in because they describe the
 * *disk* the loader ships on - the same loader boots differently formatted
 * disks.
 */
function patch(
	boot: Uint8Array,
	symbols: Map<string, Value>,
	name: string,
	...bytes: number[]
): void {
	const offset = address(symbols, name) - address(symbols, "LOAD_ADDRESS");
	if (offset < 0 || offset + bytes.length > boot.length) {
		throw new Error(`"${name}" lies outside the boot image`);
	}
	boot.set(bytes, offset);
}

/**
 * The ADFS boot loader as configured for the disk it ships on. One loader,
 * two configurations: `hasDos: false` boots as "No DOS" (three boot sectors
 * that print a message and return a boot error), `hasDos: true` loads the
 * DOS image stored as a file starting at `dosFirstSector`. The boot params
 * are patched rather than assembled in because they describe the *disk*,
 * not the loader.
 */
async function buildAdfsBootLoaderResult(
	config: { hasDos: false } | { hasDos: true; dosFirstSector: number },
): Promise<{ boot: Uint8Array; debugInfo: DebugInfo }> {
	const { output, symbols, debugInfo } = await build(
		"src/boot-loaders/adfs-boot.spasm",
	);
	const boot = new Uint8Array(output);
	patch(boot, symbols, "boot_drive", 0x31); // SIO device: disk (D1:)
	patch(boot, symbols, "link_mask", 0x03); // Atari DOS: 6-bit file numbers
	patch(boot, symbols, "sector_link_offset", SECTOR_LINK_OFFSET);
	if (config.hasDos) {
		patch(boot, symbols, "has_dos", 1); // DOS present, 128-byte sectors
		patch(
			boot,
			symbols,
			"dos_file_first_sector",
			config.dosFirstSector & 0xff,
			(config.dosFirstSector >> 8) & 0xff,
		);
	} else {
		patch(boot, symbols, "has_dos", 0);
		patch(boot, symbols, "dos_file_first_sector", 0, 0);
	}
	return { boot, debugInfo };
}

/** The "No DOS" boot loader: the ADFS loader with the DOS presence flag off. */
export async function buildNoDosLoader(): Promise<Uint8Array> {
	return (await buildAdfsBootLoaderResult({ hasDos: false })).boot;
}

/** A bootable single-density disk with no DOS on it. */
export async function buildNoDosDisk(): Promise<Uint8Array> {
	return buildDiskImage(await buildNoDosLoader());
}

/** The DOS itself: a binary-load file at $0700. */
export async function buildDos(): Promise<Uint8Array> {
	return (await build("src/dos.spasm")).output;
}

/**
 * The ADFS boot loader, patched for the disk it boots: an Atari DOS 2.0
 * single-density disk carrying the DOS image as a file starting at
 * `dosFirstSector`.
 */
export async function buildAdfsBootLoader(
	dosFirstSector: number,
): Promise<Uint8Array> {
	return (await buildAdfsBootLoaderResult({ hasDos: true, dosFirstSector }))
		.boot;
}

/**
 * The OneDOS disk: ADFS boot sectors plus the DOS image stored as the file
 * ONEDOS.DOS, its first sector patched into the boot params. The debug info
 * is the loader's and the DOS's records merged - both are run addresses, so
 * the merge is a plain concatenation. (Caveat: they share the $0700 region;
 * a loader record whose address the loaded DOS later executes at would
 * misfire - the accepted run-address limitation until address-space ids.)
 */
export async function buildOneDosDisk(): Promise<{
	image: Uint8Array;
	files: PlannedFile[];
	debugInfo: DebugInfo;
}> {
	const { output: dos, debugInfo: dosDebug } = await build("src/dos.spasm");
	const files = planFiles([{ name: "ONEDOS.DOS", data: dos }]);
	const { boot, debugInfo: bootDebug } = await buildAdfsBootLoaderResult({
		hasDos: true,
		dosFirstSector: files[0]!.sectors[0]!,
	});
	return {
		image: buildDiskImage(boot, files),
		files,
		debugInfo: mergeDebugInfo([bootDebug, dosDebug]),
	};
}

// Script mode: write the artifacts, each with its `<artifact>.debug.json`
// sidecar (the ATR's is loader + DOS merged) - drag both onto a8-web to
// boot and arm the debug records in one drop.
if (process.argv[1] === import.meta.filename) {
	const [noDos, dosResult, onedos] = await Promise.all([
		buildAdfsBootLoaderResult({ hasDos: false }),
		build("src/dos.spasm"),
		buildOneDosDisk(),
	]);
	const disk = buildDiskImage(noDos.boot);
	const dos = dosResult.output;
	const outDir = join(import.meta.dirname, "dist");
	await mkdir(outDir, { recursive: true });
	const sidecar = (name: string, info: DebugInfo) =>
		writeFile(
			join(outDir, `${name}.debug.json`),
			JSON.stringify(info, null, "\t") + "\n",
		);
	await Promise.all([
		writeFile(join(outDir, "nodos.atr"), disk),
		writeFile(join(outDir, "onedos.xex"), dos),
		writeFile(join(outDir, "onedos.atr"), onedos.image),
		sidecar("nodos.atr", noDos.debugInfo),
		sidecar("onedos.xex", dosResult.debugInfo),
		sidecar("onedos.atr", onedos.debugInfo),
	]);
	process.stdout.write(
		`Wrote dist/nodos.atr (${disk.length} bytes)\n` +
			`Wrote dist/onedos.xex (${dos.length} bytes)\n` +
			`Wrote dist/onedos.atr (${onedos.image.length} bytes, ` +
			`ONEDOS.DOS in ${onedos.files[0]!.sectors.length} sectors)\n` +
			`Wrote debug sidecars (${noDos.debugInfo.records.length}/` +
			`${dosResult.debugInfo.records.length}/` +
			`${onedos.debugInfo.records.length} records)\n`,
	);
}
