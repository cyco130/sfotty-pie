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
		messages: result.diagnostics.map((d) => d.message),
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
		'spasm = .import "spasm/version"\n.byte spasm::MAJOR, spasm::MINOR\n',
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
		'spasm = .import "spasm/version"\n.byte spasm::VERSION = "not-really" ? 1 : 0\n',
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
