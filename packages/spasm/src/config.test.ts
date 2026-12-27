import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { defaultEntryName, findConfig, readConfig } from "./config.ts";

const root = mkdtempSync(join(tmpdir(), "spasm-config-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): string {
	const full = join(root, path);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, text);
	return full;
}

test("findConfig walks up to the nearest spasm.jsonc", async () => {
	const config = write("proj/spasm.jsonc", "{}\n");
	mkdirSync(join(root, "proj/src/deep"), { recursive: true });
	expect(await findConfig(join(root, "proj/src/deep"))).toBe(config);
	expect(await findConfig(join(root, "proj"))).toBe(config);
	// A nearer one shadows.
	const inner = write("proj/src/spasm.jsonc", "{}\n");
	expect(await findConfig(join(root, "proj/src/deep"))).toBe(inner);
});

test("findConfig stops at the given folder", async () => {
	write("stop/spasm.jsonc", "{}\n");
	mkdirSync(join(root, "stop/ws/src"), { recursive: true });
	// The workspace folder is the boundary: the config above it is not
	// the workspace's.
	expect(
		await findConfig(join(root, "stop/ws/src"), join(root, "stop/ws")),
	).toBeUndefined();
	// Without a boundary the walk continues up.
	expect(await findConfig(join(root, "stop/ws/src"))).toBe(
		join(root, "stop/spasm.jsonc"),
	);
});

test("readConfig: entries and build context, project-relative paths", async () => {
	const config = write(
		"read/spasm.jsonc",
		`{
	// Comments and trailing commas are fine - it's JSONC.
	"target": "atari",
	"encoding": "utf8",
	"format": "xex",
	"libraryPaths": ["lib", "../shared"],
	"standardLibrary": true,
	"entries": ["src/main.spasm", { "module": "src/tool.spasm", "name": "t" }],
}
`,
	);
	const read = await readConfig(config);
	expect(read.path).toBe(config);
	expect(read.problems).toEqual([]);
	expect(read.options).toEqual({
		target: "atari",
		encoding: "utf8",
		format: "xex",
		explicitFormat: true,
		libraryPaths: [join(root, "read/lib"), join(root, "shared")],
		standardLibrary: true,
	});
	expect(read.entries).toEqual([
		{ module: join(root, "read/src/main.spasm"), name: "main" },
		{ module: join(root, "read/src/tool.spasm"), name: "t" },
	]);
});

test("readConfig names what it can't use and skips it", async () => {
	const config = write(
		"bad/spasm.jsonc",
		`{ "target": "c64", "encoding": 5, "libraryPaths": "lib", "entries": [7] }`,
	);
	const read = await readConfig(config);
	expect(read.options).toEqual({});
	expect(read.entries).toEqual([]);
	expect(read.problems).toEqual([
		'"target": unknown target "c64"',
		'"encoding": unknown encoding 5',
		'"libraryPaths": expected an array of strings',
		'"entries": 7 is not a module path or {"module", "name"}',
	]);
});

test("readConfig throws on a file that isn't JSONC", async () => {
	const config = write("broken/spasm.jsonc", "{ target: ");
	await expect(readConfig(config)).rejects.toThrow("is not valid JSONC");
	expect(defaultEntryName("/x/y/dos.spasm")).toBe("dos");
});
