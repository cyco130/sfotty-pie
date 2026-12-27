# spasm-vscode

VSCode language support for the [spasm](../../packages/spasm) 6502 assembler: syntax highlighting (TextMate grammar), live diagnostics from the real assembler over LSP, go to definition, hover (the definition line with its preceding comments, plus the converged value - a label shows its address), and a document outline (labels with their `@` locals nested and their addresses shown, dictionaries with entries, macros with params; code labels span to the next label so breadcrumbs and sticky scroll track the enclosing routine), and context-aware completion (statement position offers mnemonics, directives, and visible macros; expression position offers in-scope symbols with their values; `::` offers a binding's exports or a dictionary's keys; nothing inside comments or strings), semantic highlighting (identifiers colored by what they resolve to - labels, constants, dictionaries and their entries, macros, params, namespace bindings - layered over the TextMate grammar), find references, and cross-file rename (locals keep their `@`, registers and anonymous labels refuse).

Definition and hover answers come from the assembler itself: the converged pass records every reference the evaluator resolves (`AssembleResult.references`/`definitions`), so locals, `.if`-arm renames, splat and namespaced imports all behave exactly like assembly - there is no separate, driftable resolver in the extension.

The extension is a thin client plus a language server bundled from [src/server.ts](src/server.ts). The server imports `@sfotty-pie/spasm` directly and assembles on every change (debounced), reading open editor buffers through the assembler's `Host` so unsaved edits diagnose correctly. Diagnostics keep spasm's stable `SPxxxx` codes, and secondary spans ("previously defined here") map to related-information links. The open documents' `.test` blocks are built too, the way `spasm test` does statically (assembled and laid out, never run), as a tail after the main diagnostics: a block's diagnostics that no `.expect` claims and any unmet `.expect` show inline. Closed files' blocks are not built - that is what keeps the cost bounded by what is open. To _run_ them, the Test Explorer (and the gutter icons on `.test` lines) lists every block in the workspace - static and runtime, tagged - and a run spawns `spasm test --json` (the nearest `node_modules/.bin/spasm`, or the `spasm.testCommand` setting), mapping each report onto its item: a failed `.rtassert` or an unmet `.expect` shows at its line, the host's output lands in the Test Results panel.

Unlike the rest of the workspace, the package name is unscoped: a VSCode extension's identifier is `publisher.name` and the marketplace does not accept scoped npm names.

## Project configuration: spasm.jsonc

A lone module often can't assemble standalone - a library that fills segments the entry `.emit`s would report whole-program errors like "segment never consumed". A `spasm.jsonc` next to (or above) your sources names the entry modules, and the server assembles each entry's whole import closure instead, attributing diagnostics to the right files:

```jsonc
{
  // Entry modules, relative to this file. An entry is a path, or an
  // object when the default name (the module's basename) won't do.
  "entries": ["src/main.spasm", { "module": "src/dos.spasm", "name": "dos" }],
}
```

Multiple entries assemble independently and their analyses merge: navigation, rename, and unused detection are entry-invariant (same sources, same spans), while converged values are per-program - a shared module's label can land at different addresses per entry, and hover then shows each value labeled with its entry's name (`= $3D22 (adfs-boot-stub) | $20F8 (adfs-boot)`). Entry objects will grow build-context members over time (injected defines, target, CPU type). The same file carries the build context the server assembles with (`target`, `encoding`, `libraryPaths`, `standardLibrary`, `format`), and `spasm test` reads it too, so the Test Explorer builds a project's blocks the way the editor does.

Open files not reached from any configured entry (or with no config anywhere up to the workspace folder) fall back to standalone assembly, with the nearest config's build context (`target`, `encoding`, `libraryPaths`) and the target's default output applied leniently - a helper module's segments still land somewhere, so its addresses resolve. Entries get the default output like the CLI's (`"format": "xex"` in the config is `--format xex`). The config is read from disk, so edits to it apply on save.

## Developing

```sh
pnpm install          # from the repo root
pnpm --filter spasm-vscode build   # or `dev` for watch mode
```

Then press F5 in VSCode ("Run spasm extension" - the launch config lives in the repo's [.vscode/launch.json](../../.vscode/launch.json) and builds first via a pre-launch task). A second window opens with the extension loaded; open any `.s` file. After code changes, rebuild (automatic under `dev`) and run "Developer: Reload Window" in the dev-host window.

The build bundles `src/extension.ts` (client) and `src/server.ts` (server) to CommonJS with esbuild - the VSCode extension host still requires CJS entry points, so the app bundles to `.cjs` while sources stay ESM like the rest of the repo.
