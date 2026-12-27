# Spasm

A work-in-progress 6502 cross-assembler/linker. It's used to assemble 6502 code needed in this monorepo but it's not yet ready for public use - the API and syntax are still changing, and diagnostics are rough.

What exists today: an `assemble()` API (single source string, or a multi-module project through a `Host`), a `spasm INPUT -o OUTPUT` CLI, and enough of the language (segments, modules with `.import`/`.export`, macros, multipass zero-page/branch sizing) to build real programs.

The assembly language itself is documented in the [language manual](./manual.md).

## CLI

```sh
spasm INPUT -o OUTPUT [-o OUTPUT2]... [options]
```

| Option                | Description                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-o FILE`             | An output file. Repeated, the files map to the program's `OUTPUT`, `OUTPUT2`, ... segments in order (the counts must match).                                              |
| `-t TARGET`           | The target: `generic`, `atari`, `sfotty`. With a single output, inferred from an extension that belongs to one target (`.xex`/`.car`/`.atr` -> atari, `.sp65` -> sfotty). |
| `--format FORMAT`     | The default output's format for an entry that lays nothing out itself (else the output extension, else the target's default). An error if the entry lays itself out.      |
| `-g`, `--debug-info`  | Write a debug sidecar next to each output (`FILE.debug.json`).                                                                                                            |
| `--encoding ENCODING` | The default text encoding (`utf8`, `atari`, `antic`).                                                                                                                     |
| `--lib PATH`          | A library directory for bare imports (repeatable; searched before the standard library).                                                                                  |
| `--no-std-lib`        | Don't search the shipped standard library.                                                                                                                                |
| `--create-dep FILE`   | Write a Make dependency rule: the outputs (and sidecars) depend on every source file the build read, standard library included.                                           |
| `--dep-target NAME`   | Use `NAME` as the rule's target instead of the output files.                                                                                                              |

Exit codes: `0`, `1` for assembly errors (nothing is written), `2` for a usage error.

```sh
spasm test [FILE_OR_DIR...] [--name TEXT] [--json] [--host-command CMD] [--max-cycles N] [-t TARGET] [--encoding ENCODING] [--lib PATH]... [--no-std-lib]
```

Builds and runs the `.test` blocks found in the given files (default: every `.spasm` under the current directory) - static ones are checked against their `.expect`s, runtime ones run in the host emulator (`sfotty` on PATH, from `@sfotty-pie/cli`). Each file builds for its project's target: the nearest `spasm.jsonc` above it supplies `target`, `encoding`, `libraryPaths`, and `standardLibrary` (the flags override), and the host only runs the result. `--json` writes one JSON object per line instead of prose - a report per test (status, location, failures with their lines, the host's output), then a summary - for tools; the VSCode extension's test runner reads it. See the manual's [Tests](./manual.md#tests) section. Exit codes: `0` all passed, `1` otherwise, `2` for a usage error.

> Contributors: see [design.md](./design.md) for how it works internally.

## License and credits

MIT license.

- [Fatih Aygün](https://github.com/cyco130) and [contributors](https://github.com/cyco130/sfotty-pie/graphs/contributors).
