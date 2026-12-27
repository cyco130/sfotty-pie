import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { createFileHost } from "./file-host.ts";
import { assembleTest } from "./test-build.ts";
import { testBuildOptions } from "./test-command.ts";
import { TEST_HOSTS } from "./testing.ts";

const root = mkdtempSync(join(tmpdir(), "spasm-test-build-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): string {
	const full = join(root, path);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, text);
	return full;
}

const errors = (result: { diagnostics: { type: string; message: string }[] }) =>
	result.diagnostics.filter((d) => d.type === "error").map((d) => d.message);

test("a test builds under the code's target, laid out for the test host", async () => {
	// Atari code (its library, its encoding) that runs on the sfotty host:
	// the target's libraries resolve, and the image is the host's, not the
	// target's default output.
	const file = write(
		"atari/lib.spasm",
		[
			'.import "atari/os" os',
			".library",
			'.test "sees the atari library"',
			"\tlda #<os::DOSVEC",
			"\t.rtassert .a == 10",
			'\t.byte "A"',
			".endtest",
			"",
		].join("\n"),
	);
	const options = testBuildOptions(
		{ libraryPaths: [] },
		{ target: "atari" },
		"sfotty",
	);
	expect(options).toEqual({
		target: "atari",
		encoding: undefined,
		libraryPaths: [],
		standardLibrary: true,
		extraLibraries: [TEST_HOSTS.sfotty.library],
	});
	const result = await assembleTest(
		file,
		"sees the atari library",
		createFileHost(options),
		{ target: options.target, encoding: options.encoding },
		"sfotty",
	);
	expect(errors(result)).toEqual([]);
	// The sfotty executable header.
	expect(String.fromCharCode(...result.output.subarray(0, 6))).toBe("SFOTTY");
	// The atari encoding reached the test body: "A" is ATASCII 65 either
	// way, so check the code ran under the target by its `.target::name`
	// too - via a second, static build.
	const probe = write(
		"atari/probe.spasm",
		[
			".library",
			'.test "target", static: 1',
			'\t.if .target::name != "atari"',
			'\t\t.error "wrong target"',
			"\t.endif",
			".endtest",
			"",
		].join("\n"),
	);
	const probed = await assembleTest(
		probe,
		"target",
		createFileHost(options),
		{ target: options.target },
		"sfotty",
	);
	expect(errors(probed)).toEqual([]);
});

test("a project's default-output format never applies to a test build", async () => {
	const file = write(
		"fmt/lib.spasm",
		[".library", '.test "static", static: 1', "\tnop", ".endtest", ""].join(
			"\n",
		),
	);
	const options = testBuildOptions({ libraryPaths: [] }, {}, "sfotty");
	const result = await assembleTest(
		file,
		"static",
		createFileHost(options),
		{ ...options, format: "bin", explicitFormat: true },
		"sfotty",
	);
	expect(errors(result)).toEqual([]);
});

test("testBuildOptions: flags over the project over the defaults", () => {
	expect(testBuildOptions({ libraryPaths: [] }, undefined, "sfotty")).toEqual({
		target: "sfotty",
		encoding: undefined,
		libraryPaths: [],
		standardLibrary: true,
		extraLibraries: ["sfotty"],
	});
	expect(
		testBuildOptions(
			{
				target: "generic",
				encoding: "utf8",
				libraryPaths: ["cli-lib"],
				standardLibrary: false,
			},
			{
				target: "atari",
				encoding: "atari",
				libraryPaths: ["/proj/lib"],
				standardLibrary: true,
			},
			"sfotty",
		),
	).toEqual({
		target: "generic",
		encoding: "utf8",
		libraryPaths: ["cli-lib", "/proj/lib"],
		standardLibrary: false,
		extraLibraries: ["sfotty"],
	});
});
