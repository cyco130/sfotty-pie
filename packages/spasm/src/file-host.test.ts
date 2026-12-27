import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { assemble } from "./assemble.ts";
import { createFileHost } from "./file-host.ts";

// A throwaway project: an entry, a sibling, and two library trees.
const root = mkdtempSync(join(tmpdir(), "spasm-filehost-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): string {
	const full = join(root, path);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, text);
	return full;
}

const messages = async (
	entry: string,
	options?: Parameters<typeof createFileHost>[0],
) => {
	const result = await assemble(
		entry,
		createFileHost({ baseDir: root, ...options }),
	);
	return {
		messages: result.diagnostics
			.filter((d) => d.type === "error")
			.map((d) => d.message),
		bytes: [...result.output],
	};
};

test("relative imports are exact and require the extension", async () => {
	write("lib0/sib.spasm", ".export V_ = 7\n");
	const entry = write("lib0/entry.spasm", '.import "./sib.spasm"\n.byte V_\n');
	expect(await messages(entry)).toEqual({ messages: [], bytes: [7] });

	const bad = write("lib0/bad.spasm", '.import "./sib"\n');
	const { messages: errors } = await messages(bad);
	expect(errors[0]).toContain(
		"a relative import names its file exactly - add the extension (`./sib.spasm`?)",
	);
});

test("bare imports search library paths in order, first match wins", async () => {
	write("liba/mod.spasm", ".export V_ = 1\n");
	write("libb/mod.spasm", ".export V_ = 2\n");
	const entry = write("proj/main.spasm", '.import "mod"\n.byte V_\n');
	expect(
		(await messages(entry, { libraryPaths: ["liba", "libb"] })).bytes,
	).toEqual([1]);
	expect(
		(await messages(entry, { libraryPaths: ["libb", "liba"] })).bytes,
	).toEqual([2]);
});

test("a bare import never resolves to a sibling file", async () => {
	write("proj2/mod.spasm", ".export V_ = 9\n");
	const entry = write("proj2/main.spasm", '.import "mod"\n');
	const { messages: errors } = await messages(entry, {
		standardLibrary: false,
	});
	expect(errors[0]).toContain('Cannot resolve module "mod"');
	expect(errors[0]).toContain("no library paths configured");
});

test("an explicit extension in a bare import is exact (legacy trees)", async () => {
	write("legacy/old.s", ".export V_ = 3\n");
	const entry = write("proj3/main.spasm", '.import "old.s"\n.byte V_\n');
	expect((await messages(entry, { libraryPaths: ["legacy"] })).bytes).toEqual([
		3,
	]);
});

test("a failed search lists the paths it tried", async () => {
	const entry = write("proj4/main.spasm", '.import "nope"\n');
	const { messages: errors } = await messages(entry, {
		libraryPaths: ["liba"],
		standardLibrary: false,
	});
	expect(errors[0]).toContain('"nope.spasm" is not in the library paths');
	expect(errors[0]).toContain(join(root, "liba"));
});

test("the standard library resolves `spasm/version`, matching package.json", async () => {
	const entry = write(
		"proj5/main.spasm",
		'.import "spasm/version" spasm\n.byte spasm::MAJOR, spasm::MINOR\n',
	);
	const { version } = (await import("../package.json")) as unknown as {
		version: string;
	};
	const [major, minor] = version.split(".").map(Number);
	expect(await messages(entry)).toEqual({
		messages: [],
		bytes: [major, minor],
	});
});

test("a user library path shadows the standard library", async () => {
	write("shadow/spasm/version.spasm", '.export VERSION = "not-really"\n');
	const entry = write(
		"proj6/main.spasm",
		'.import "spasm/version" spasm\n.byte spasm::VERSION = "not-really" ? 1 : 0\n',
	);
	expect((await messages(entry, { libraryPaths: ["shadow"] })).bytes).toEqual([
		1,
	]);
});

test("--no-std-lib disables the standard library", async () => {
	const entry = write("proj7/main.spasm", '.import "spasm/version"\n');
	const { messages: errors } = await messages(entry, {
		standardLibrary: false,
	});
	expect(errors[0]).toContain('Cannot resolve module "spasm/version"');
});

test("a prefix outside the target's libraries does not resolve", async () => {
	// `atari/...` is gated behind the atari target even if a file existed.
	const entry = write("proj9/main.spasm", '.import "atari/pokey"\n');
	const { messages: errors } = await messages(entry, {});
	expect(errors[0]).toContain('Cannot resolve module "atari/pokey"');
});

test("the same library module reached two ways is one module", async () => {
	write("libc/shared.spasm", ".export .scope Conf\nV_ = 4\n.endscope\n");
	write("libc/a.spasm", '.import "shared"\n.export A_ = Conf::V_\n');
	const entry = write(
		"proj8/main.spasm",
		'.import "a"\n.import "shared"\n.byte A_ + Conf::V_\n',
	);
	expect(await messages(entry, { libraryPaths: ["libc"] })).toEqual({
		messages: [],
		bytes: [8],
	});
});

test("a barrel re-exports its children's symbols and macros", async () => {
	write("libd/pokey.spasm", ".export AUDF1 := $D200\n.export SKCTL := $D20F\n");
	write(
		"libd/cio.spasm",
		".export IOCB0 := $0340\n.export .macro open ch\n.byte $03, ch\n.endmacro\n",
	);
	write(
		"libd/all.spasm",
		'; The barrel.\n.export .import "pokey"\n.export .import "cio"\n',
	);
	const entry = write(
		"proj10/main.spasm",
		'.import "all"\n.byte <AUDF1\nopen 1\n.addr IOCB0\n',
	);
	const result = await messages(entry, { libraryPaths: ["libd"] });
	expect(result.messages).toEqual([]);
	expect(result.bytes).toEqual([0x00, 0x03, 0x01, 0x40, 0x03]);
});

test("a named import of a barrel reaches re-exported names", async () => {
	const entry = write(
		"proj11/main.spasm",
		'.import "all" atari\n.addr atari::AUDF1\natari::open 2\n',
	);
	const result = await messages(entry, { libraryPaths: ["libd"] });
	expect(result.messages).toEqual([]);
	expect(result.bytes).toEqual([0x00, 0xd2, 0x03, 0x02]);
});

test("barrels of barrels chain; the barrel's own export wins a collision", async () => {
	write("libe/deep.spasm", ".export DEPTH = 3\n.export WHO = 1\n");
	write("libe/mid.spasm", '.export .import "deep"\n.export WHO = 2\n');
	write("libe/top.spasm", '.export .import "mid"\n');
	const entry = write("proj12/main.spasm", '.import "top"\n.byte DEPTH, WHO\n');
	const result = await messages(entry, { libraryPaths: ["libe"] });
	expect(result.messages).toEqual([]);
	expect(result.bytes).toEqual([3, 2]);
});

test("a barrel's macro keeps its defining module's scope", async () => {
	// The macro's free name must resolve where it was written, not in the
	// barrel or at the call site.
	write(
		"libf/inner.spasm",
		"SECRET = 7\n.export .macro tell\n.byte SECRET\n.endmacro\n",
	);
	write("libf/all.spasm", '.export .import "inner"\n');
	const entry = write("proj13/main.spasm", '.import "all"\nSECRET = 9\ntell\n');
	const result = await messages(entry, { libraryPaths: ["libf"] });
	expect(result.messages).toEqual([]);
	expect(result.bytes).toEqual([7]);
});

test('.export .import "m" name binds and exports in one statement', async () => {
	write(
		"libg/cio.spasm",
		".export OPEN = 3\n.export .macro hello\n.byte 9\n.endmacro\n",
	);
	write("libg/lib.spasm", '.export .import "cio" cio\n');
	const entry = write(
		"proj14/main.spasm",
		'.import "lib" ns\n.byte ns::cio::OPEN\nns::cio::hello\n',
	);
	const result = await messages(entry, { libraryPaths: ["libg"] });
	expect(result.messages).toEqual([]);
	expect(result.bytes).toEqual([3, 9]);
});

test("a binding re-export does not splat the bound module's names", async () => {
	const entry = write(
		"proj15/main.spasm",
		'.import "lib" ns\n.byte ns::OPEN\n',
	);
	const result = await messages(entry, { libraryPaths: ["libg"] });
	expect(result.messages).toEqual(['Undefined symbol "ns::OPEN"']);
});

test("extraLibraries expose standard prefixes beyond the target's", async () => {
	const entry = write(
		"extra/main.spasm",
		'.import "sfotty/output/sp65"\n.code\nstart:\n\trts\noutput_sp65 start\n',
	);
	// Under atari, `sfotty/...` is invisible.
	const { messages: hidden } = await messages(entry, { target: "atari" });
	expect(hidden[0]).toContain(
		'"sfotty/output/sp65.spasm" is not in the library paths',
	);
	// The extra prefix makes it resolve; the target's own still do.
	const { messages: shown } = await messages(entry, {
		target: "atari",
		extraLibraries: ["sfotty"],
	});
	expect(shown).toEqual([]);
});
