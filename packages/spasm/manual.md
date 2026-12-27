# The spasm language manual

This is the user manual for spasm's assembly language: the source format, expressions, directives, segments, modules, and macros. It documents what the assembler implements today. Spasm is a work in progress - the syntax is still evolving, and a few reserved constructs are listed at the [end](#not-yet-implemented).

For the JavaScript API and the CLI, see the [readme](./readme.md); for the assembler's internals, see [design.md](./design.md).

## Contents

- [Overview](#overview)
- [Source format](#source-format)
- [Numbers, strings, and characters](#numbers-strings-and-characters)
- [Symbols: constants and labels](#symbols-constants-and-labels)
  - [Settable symbols](#settable-symbols)
  - [Anonymous labels](#anonymous-labels)
  - [Local labels](#local-labels)
- [Expressions](#expressions)
- [Instructions and addressing modes](#instructions-and-addressing-modes)
- [Data and fill directives](#data-and-fill-directives)
- [Segments and output layout](#segments-and-output-layout)
  - [Several output files](#several-output-files)
- [Conditional assembly](#conditional-assembly)
- [Modules](#modules)
  - [Import specifiers and the standard library](#import-specifiers-and-the-standard-library)
  - [Reference-driven layout: groups](#reference-driven-layout-groups)
  - [Segment maps](#segment-maps)
  - [Lints](#lints)
- [Macros](#macros)
  - [Parameter contracts](#parameter-contracts)
  - [The format macro pattern](#the-format-macro-pattern)
  - [The standard segments](#the-standard-segments)
  - [The default output](#the-default-output)
- [Expression macros](#expression-macros)
- [Dictionaries](#dictionaries)
- [Destructuring](#destructuring)
- [Scopes](#scopes)
- [Integers and addresses](#integers-and-addresses)
- [Run-time debugging](#run-time-debugging)
- [Tests](#tests)
- [The multipass model](#the-multipass-model)
- [Directive reference](#directive-reference)
- [Not yet implemented](#not-yet-implemented)

## Overview

Spasm is a multipass cross-assembler for the 6502 (documented opcodes only). Its defining feature is that the assembler and the linker are one integrated engine: segment placement, zero-page vs absolute operand sizing, and forward references are all resolved together by iterating to a fixpoint. There is no separate object-file or link step - a build is one or more source modules assembled together into final bytes.

The simplest program uses none of that machinery. Everything you write goes, by default, straight into the output file:

```
; hello.spasm - every byte lands in the output file directly
	.byte "HELLO", $0A, 0
```

```
$ spasm hello.spasm -o hello.bin
```

A more realistic flat program mixes raw file bytes (headers) with code placed at a run address:

```
	.word $FFFF          ; header: file bytes with no run address
	.word start
	.word last - 1

	.org $2000           ; run address of everything that follows
start:
	lda #0
color_loop:
	sta $D40A
	clc
	adc #1
	jmp color_loop
last:
```

`last` is referenced before it is defined; the multipass engine resolves forward references anywhere, including in header material that precedes the code. When a program outgrows the flat form, [segments](#segments-and-output-layout) let you collect code, data, and BSS separately and script the file layout explicitly, and [modules](#modules) let you split it across files.

## Source format

Spasm is line-oriented. Each line holds one statement:

```
label: mnemonic operands ; comment
```

Every part is optional. A statement may start with any number of `name:` labels (usually zero or one), which may also stand on a line of their own. Comments run from `;` to the end of the line. Blank lines are ignored.

**Line continuation.** A statement continues onto the next line while inside `(`, `[`, or `{`, or when the line ends with a binary operator - the operator table (arithmetic, comparison, logical, bitwise), `=`, `::`, and the ternary `?` and `:`:

```
total =
	first_term +
	second_term
	lda #(BASE
		+ OFFSET)
```

A comma is a separator, not an operator, so a trailing comma ends the line and the optional trailing comma of a list keeps working - except in `.rttrace`/`.rtassert`, whose lists run long: there a newline after the keyword or after a comma continues the statement. A label's `:` is not an infix operator, so `end:` ends its line. Everything else ends the line too, by design: a line left incomplete by mistake (`lda #`, a bare `.byte`) is reported where the mistake is, not one line down. The one thing to know about the bracket clause is the flip side of that: an unclosed bracket keeps the statement open until an error is reported at the first token that cannot belong to it.

Where neither clause applies, a backslash at the end of a line continues the statement onto the next line. Trailing blanks and a comment may follow the backslash (but the backslash must come first - inside a comment it is just comment text):

```
	.byte 1, 2, 3, \ ; six bytes
	      4, 5, 6
```

Multi-line data tables are conventionally written as repeated `.byte` lines instead; the output is the same.

**Labels require the colon.** `foo bar` is not a label `foo` followed by `bar`; it is a call of the macro `foo` with the operand `bar`. The colon rule keeps macro invocations and labels unambiguous.

**Case.** The fixed vocabulary - mnemonics, register names, and dotted directives - is case-insensitive (`LDA`, `lda`, and `Lda` are the same instruction). Everything the user names is case-sensitive: `Foo` and `foo` are two distinct symbols.

**Names** start with an ASCII letter or underscore, followed by any number of letters, digits, or underscores. A single leading `@` marks a [local label](#local-labels). The register names `a`, `x`, and `y` (in any case) are reserved words and cannot be used to name anything - symbols, macro parameters, or dictionary keys - because `asl a` must parse as accumulator mode. This is a common trap when porting code; rename such symbols (e.g. `x` to `xpos`).

**Directives** start with a dot (`.byte`, `.macro`, ...). The dot keeps them out of both user namespaces, and an unknown dotted word is an error rather than a symbol.

## Numbers, strings, and characters

- Decimal: `123`. Hexadecimal: `$FF`. Binary: `%1010`. Underscores may be used as digit separators in all three (`1_000_000`, `$FF_FF`, `%1010_0101`). There are no octal, `0x`, or `0b` forms.
- Numbers are unbounded integers. Arithmetic never overflows; values are range-checked only where bytes are emitted (a `.byte` operand must fit a byte, and so on).
- String literals use double quotes: `"Hello"`. They are single-line, with the C-style escapes `\\`, `\"`, `\'`, `\n`, `\t`, `\r`, and `\0`. Strings encode to UTF-8 bytes with no terminator; `.byte "HI"` emits exactly two bytes, and a message supplies its own terminator (`.byte "HI", 0`).
- Strings concatenate with `+` and compare with `=`/`!=`; `.slice(s, start, end:, count:)` takes a sub-string by _character_ (the list rules: negative counts from the end, bounds clamp) - `.slice("D1:FOO.TXT", 3)` is `"FOO.TXT"`, `.slice(name, -4) = ".TXT"` tests a suffix. `.length(s)` counts _encoded bytes_ (its job is buffer sizing), which equals characters for ASCII only.
- Character literals use single quotes: `'A'` is the number 65. A character literal is a single byte in the target encoding (currently UTF-8), so `'ü'`, which encodes to two bytes, is an error.

Integers and addresses render as text with `.str(value, base = 10, min_length = 0)`: the digits in `base` (2-36), left-padded with zeros to `min_length` (a negative integer keeps its `-`); `.hex(value, min_length?)` is base 16 with `min_length` defaulting to the even length at or above the digits - `.hex(1)` is `"01"`, `.hex($123)` is `"0123"` - and an explicit `0` drops the padding. For messages and generated names (`.error "overflow at $" + .hex(*)`); the run-time memory reader `.rt::text` is a different thing. Given a run-time value (`.str(.a)`, `.hex(.rt::word(ptr), 4)`) they yield a _run-time string_ - the emulator formats it when the record fires, by the same rules - which can only stand as a `.rttrace`/`.rtassert` item: `.rttrace "count = ", .str(.rt::byte(count))`. A run-time value is never joined to a string with `+` - it is its own item (items print run together).

## Symbols: constants and labels

Symbols are introduced three ways:

```
MAX = 100          ; a constant: any value
EXIT := $0200      ; a label: an address you name explicitly
start:             ; a label: the current location
```

`=` defines a **constant** and `:=` defines a **label** (an address-valued symbol). Both take arbitrary expressions; the kind records intent - only labels may carry [address attributes](#integers-and-addresses), and constants may hold non-numeric values like [dictionaries](#dictionaries) and [expression macros](#expression-macros). `name:` is the positional form of a label: it binds `name` to the address the assembler is currently at.

**Symbols are define-once.** Defining the same name twice is an error. The one exception is explicit: a **settable symbol**, introduced with `.var name = expr` and changed with `.set name = expr` - see [Settable symbols](#settable-symbols).

**Forward references work everywhere.** A symbol may be used before it is defined - in operands, in `.byte`/`.word` data, in other definitions (`SYM1 = SYM2 + 3` with `SYM2` defined later). The multipass engine resolves them; see [The multipass model](#the-multipass-model). One current limitation: a genuinely cyclic definition (`A = B` and `B = A`) is not specifically detected - it converges to unresolved and is reported as an undefined symbol.

Symbols are scoped to their [module](#modules) and private unless exported.

### Settable symbols

`.var name = expr` defines a settable symbol; `.set name = expr` changes it. Everything else stays define-once, so the two keywords are the whole story: `.set` on a constant, label, or expression macro is an error, and so is a second `.var` of the same name.

```
.var count = 0
.macro item text
	.set count = count + 1     ; the writing module's `count`, at each expansion
	.byte text, 0
.endmacro
item "one"
item "two"
.assert count = 2
```

The rule that makes them predictable: **a read is replaced by the value current at the read's textual position.** Reads see the last `.set` before them in source order (macro expansions included - a body's `.set` happens at each expansion site); a `.res` count, though it is measured later, still sees the value as of its line; `.if` conditions and `.for` iterations read as they run. There are **no forward references** - a read or `.set` before the `.var` is an error, never something that resolves later. The value may be anything and may change kind (`.set v = "text"` after `.var v = 0` is fine). `.export .var` exports one like any symbol: importers read it (a module's text precedes its importers', so they first see its final value) and may `.set` it by its bare name through a splat import.

**`.final(var)`** is the forward-looking read: the value the symbol will have at the _end_ of the pass (the previous pass's final value, settled by the fixpoint like any forward reference; unresolved on the first pass, so an `.if` on it takes no arm yet). It answers "will any later `.set` ...?" from the middle of the program - `.if !.contains(.final(run_addresses), output)` decides in the first block whether a later block supplies a run address. A `.set` that depends on `.final` of the same symbol can oscillate, and then hits the pass cap like any non-converging layout.

Scoping is lexical, like everything else: a `.var` inside a macro body is a fresh local per expansion (hygiene), a `.set` there reaches the nearest visible one - the body's own, else the _writing_ module's, so a private library counter is reachable only through the library's own macros (export it if callers should touch it). Inside `.for`/`.repeat` a body `.var` is per iteration and a `.set` on an outer symbol accumulates across iterations. A statement macro's parameter default is body text too, so `.macro foo bar = my_var` reads `my_var` at each expansion that omits `bar` - the current setting, not the one at the `.macro`. Expression macros read the same way: a settable symbol in the body (or a default) is read **where the macro is applied**, so `total() = n` reports the count as of each use.

### Anonymous labels

A lone `:` defines a label with no name at all. `:+` refers to the next one, `:++` to the one after that, `:-` to the previous one, `:--` to the one before that, and so on - as many signs as labels to count:

```
	ldx #8
:
	lsr shifted
	bcc :+
	inc count
:
	dex
	bne :--     ; back past both, to the loop top
```

They're numbered per file (and each macro body counts on its own), so the ones in an imported module or another macro are never in reach. Use them for the jump-two-lines-down case that doesn't deserve a name; anything a reader has to count more than two signs for probably does.

One parsing rule worth knowing: a sign has to hug the colon, and the colon binds rightwards when it does. That is what keeps `bne :+` an instruction rather than a label named `bne`, and what keeps `size: -1` or a dictionary's `KEY: -1` an ordinary keyed entry with a negative value.

### Local labels

A label starting with `@` is **local**: it belongs to the nearest preceding ordinary label and stays in scope until the next one. Short throwaway names can then be reused instead of invented:

```
read_word:
	jsr read_byte
	bcc @eof
	rts
@eof:
	sec
	rts

fill_buffer:
	jsr next_sector
	bcs @eof        ; a different @eof - this one
	rts
@eof:
	jmp boot_error
```

Locals written before any ordinary label share a module-initial scope of their own. The part after the `@` may be all digits - `@1:` ... `bne @1` - handy for throwaway loop labels in macro bodies.

They are ordinary labels in every other respect - forward references work, define-once applies within the scope, and `.if`/`.res`/expressions treat them like any other name. What they are not is reachable: a reference from another scope is an error (`Undefined symbol "@eof"`) rather than a silent jump into someone else's code, and a local cannot be `.export`ed.

Two boundaries are worth knowing:

- **`.if` arms neither open nor close a scope.** An arm belongs to whatever scope was in effect at the `.if`, so which arm wins can never change what a local label means.
- **Macro bodies have their own locals.** A `@name` inside a macro body is private to each expansion, so two calls in the same scope don't collide - and a body cannot reach the caller's locals, or the caller the body's. Macro parameters remain the only channel between them.

## Expressions

Operands, data values, and the right-hand sides of definitions are all expressions. Binary operators, from lowest to highest precedence:

| Precedence | Operators                     | Meaning                                         |
| ---------- | ----------------------------- | ----------------------------------------------- |
| 1 (lowest) | `\|\|`                        | logical OR                                      |
| 2          | `&&`                          | logical AND                                     |
| 3          | `=` `!=` `<` `>` `<=` `>=`    | comparison (`==` and `<>` are aliases)          |
| 4          | `+` `-` `+&` `-&` `\|`        | additive (`+&`/`-&` wrap addresses), bitwise OR |
| 5          | `*` `/` `%` `&` `^` `<<` `>>` | multiplicative, bitwise AND/XOR, shifts         |

Prefix operators bind tighter than any binary operator: `+` `-` (sign), `<` (low byte), `>` (high byte), `!` (logical NOT), `~` (bitwise complement). Tighter still are `::` ([scope resolution](#dictionaries)) and function application (`F(v)`).

Notes:

- **Equality is `=`** (ca65-style). It is unambiguous: an identifier followed by `=` at the start of a statement is a definition; `=` anywhere in expression position is equality. `==` and `<>` are accepted as aliases of `=` and `!=` in comparisons - `==` never assigns (`foo == 3` as a statement is an error, not a definition).
- Comparison and logical operators yield `1` or `0`. Any nonzero value is truthy. `&&` and `||` short-circuit, so `0 && whatever` resolves even while `whatever` is still an unresolved forward reference.
- `<expr` and `>expr` take the low and high byte of a value - the standard idiom for address halves: `lda #<message` / `ldx #>message`.
- `~` is an arbitrary-precision complement: `~$0C` is `-$0D` as an unbounded integer, and truncating it to a byte yields the expected `$F3`.
- Division and modulo by zero, and negative shift counts, are errors.
- `*` in expression position is the current location counter (the run address): `jmp *` is an infinite loop, and `.res $2000 - *` fills up to `$2000`.
- Parentheses group, but at the start of an instruction operand they can also mean indirect addressing; see [the disambiguation rule](#parentheses-indirect-addressing-vs-grouping).

**Gotchas of greedy lexing:**

- `<<` lexes greedily: comparing against a low byte needs a space, `a < <b` (less-than low-byte-of-b), not `a << b` (shift).
- `%` hugging a binary digit is a binary literal: modulo by a number starting with 0 or 1 needs a space, `a % 10` (modulo ten), not `a %10` (the binary literal 2).

## Instructions and addressing modes

Spasm accepts the documented NMOS 6502 instruction set. Mnemonics are case-insensitive; a real instruction takes at most one operand (comma-separated operand lists exist for [macro calls](#macros)). The operand's shape selects the addressing mode:

| Shape            | Written as                  | Modes                                     |
| ---------------- | --------------------------- | ----------------------------------------- |
| none             | `clc`                       | implied                                   |
| accumulator      | `asl a` (or `asl`)          | accumulator                               |
| immediate        | `lda #expr`                 | immediate                                 |
| direct           | `lda expr`                  | zero page or absolute (automatic)         |
| indexed          | `lda expr,x` / `lda expr,y` | zero page,X/Y or absolute,X/Y (automatic) |
| indirect         | `jmp (expr)`                | indirect                                  |
| indexed indirect | `lda (expr,x)`              | (indirect,X)                              |
| indirect indexed | `lda (expr),y`              | (indirect),Y                              |

A bare shift (`asl`, `lsr`, `rol`, `ror`) with no operand means accumulator mode, for compatibility with assemblers that omit the `A`.

**Zero page vs absolute is chosen for you.** If the operand's value is known to fit in `$00`-`$FF` and the instruction has a zero-page form, the short encoding is used; otherwise the absolute form. An operand whose value is not yet known (a forward reference) is sized pessimistically at absolute first and shrinks to zero page once its value settles - see [The multipass model](#the-multipass-model).

**Branches** (`bne`, `bcc`, ...) take a target address as their operand; the assembler computes the relative offset. A target further than the -128..+127 byte reach is an error (there is no automatic long-branch rewriting yet).

### Parentheses: indirect addressing vs grouping

At the start of an operand, a parenthesized term is indirect addressing **only when it is the whole operand**: `(expr)`, `(expr,x)`, or `(expr),y`. If anything follows the closing parenthesis - an operator tail, or an `,x` index on the parenthesized value - the parentheses were grouping and the operand is a computed direct value:

```
	jmp (vector)          ; indirect jump
	jmp (base + 2) * 2    ; absolute jump to a computed address
	lda (ptr),y           ; (indirect),Y - ptr must be a zero-page pointer
	lda (base + 8),x      ; absolute,X of a grouped value ((zp),X does not exist)
```

To force a lone parenthesized term to be a plain value rather than indirect, give it a tail or a prefix: `jmp +(expr)` or `jmp (expr) + 0`.

## Data and fill directives

**`.byte`** emits one byte per numeric value (each must fit in -128..255) and splices string values in as their UTF-8 bytes:

```
message:
	.byte "Score: ", 0
digits:
	.byte '0', '1', '2'
```

**`.word`** emits 16-bit little-endian words (-32768..65535). Strings are not allowed in `.word`.

```
	.word $FFFF, start, last - 1
```

**`.res count`** reserves `count` bytes of zeros. The count is evaluated at the reservation's final address, so location-relative fills are exact: `.res $2000 - *` pads to `$2000`. A negative count reports that the content has overflowed the fill boundary. **`.fill count, value`** is the same with a byte value instead of zeros (`.fill $BFFA - *, $FF` pads a ROM image with `$FF`; the value evaluates at the same spot as the count) - and being data, it is not allowed in an `.emplace`d segment, where `.res` is. `.res` is the usual way to lay out variables:

```
.segment "ZEROPAGE"
ptr:    .res 2
count:  .res 1
.segment "BSS"
buffer: .res 128
```

Whether reserved bytes occupy space in the output file depends on how their segment is placed - `.emit` writes them as zeros, `.emplace` assigns addresses without writing anything (see below).

## Segments and output layout

A **segment** is a named collector of bytes, labels, and reservations. At any point during assembly there is a _current segment_ receiving everything you write; it starts out as `OUTPUT` and is switched with:

- `.segment "NAME"` - switch to (creating if needed) the named segment.
- `.code`, `.rodata`, `.data`, `.bss`, `.zeropage` - shorthands for `.segment "CODE"` etc. (the name is the keyword upper-cased).
- Every segment-naming statement (`.segment`, `.define_segment`, `.emit`/`.emplace`, `.discard`) takes any string-valued expression, resolved when the statement is reached - a literal in the common case, `prefix + "CODE"` in a format macro parameterized over a segment set.
- `.define_segment "NAME"` - declare a segment without switching to it (useful in format definitions so the names exist even if the program leaves some empty). It takes an attribute tail: the inheritable address attributes - `.define_segment "BANK2", addrspace: 2` puts the segment in an [address space](#address-spaces), `.define_segment "CART", writable: 0` makes it ROM ([access flags](#access-flags)); labels defined in the segment and `*` inside it inherit them - and `addrsize:` (`1` or `2`, default `2`), a placement constraint: a `addrsize: 1` segment must render entirely inside zero page, or it is an error where it is placed. (Its addresses still size by their actual values; the mark becomes inheritable when relocatable segments arrive.) Declarations merge per key across modules; a conflicting value for one key is an error.
- `.emit_load "NAME"` / `.emplace_run "NAME"` - the two halves of a segment whose bytes sit in one place and execute in another (data a cartridge copies to RAM, code a loader relocates): `.emit_load` splices the segment's bytes here - this is its **load** address - and binds no labels; `.emplace_run` reserves its size here - this is its **run** address - where its labels point, `*` counts, branches are relative to, and debug records fire. The segment's bytes are assembled for the run address and stored at the load address; the render tree decides, not text order, and either may come first. Every segment needs exactly one run placement (`.emit`, `.emplace`, or `.emplace_run`) and at most one load placement (`.emit` or `.emit_load`); `.emit_load` without an `.emplace_run`, or `.emplace_run` of a segment with content but no `.emit_load`, are errors.
- `.segment("NAME")` (expression) - the segment's attributes as a dictionary: `addrspace`, `readable`, `writable`, `addrsize`, `load`/`run` - where it landed, as addresses sized to its rendered length (`.sizeof(.segment("CODE")::run)` is the segment's size; `::run + .sizeof(...)` its end) - and `bytes`, its rendered bytes as an integer list (for a header that checksums an image: `.sum(.segment("ROM")::bytes)`, `.crc32(...)`; `.null` for a segment with no bytes anywhere). Under `.emit` the two are the same address; under `.emit_load`/`.emplace_run` they differ - the copy loop goes from `::load` to `::run`; an `.emplace`d segment's `load` is `.null` (its bytes are nowhere). Placement is known one pass late, so it resolves like a forward reference; a discarded segment's `load`/`run` are `.null`. Bare `.segment()` is the current segment's name.

`OUTPUT` is the segment written to the output file; it is otherwise ordinary. Content in any other segment reaches the file only by being placed from `OUTPUT` (directly or transitively):

- **`.emit "X"`** renders segment X at the current location and splices its bytes into the file.
- **`.emplace "X"`** does the same address assignment but writes no bytes - the right placement for BSS-style segments whose contents don't ship in the file.

Placement is what turns a segment's labels into absolute addresses: a label's value is the segment's base (where it was placed) plus the label's offset within the segment. Segments may emit other segments, forming a tree rooted at `OUTPUT`. Placing an unknown segment, placing one circularly, or placing the same segment more than once (which would give its labels two contradictory addresses) are all errors.

Two sanitation rules keep the segment plumbing honest:

- **Every defined segment must be consumed.** A segment you `.define_segment` or `.segment` into must be `.emit`ted or `.emplace`d somewhere - or deliberately dropped with **`.discard "NAME"`**. A typo like `.segment "CODW"` is therefore an error, never silently orphaned bytes. A discarded segment's content stays out of the file entirely; its labels may exist (so the same segment can be placed in one configuration and discarded in another), but referencing one from live code is an undefined-symbol error, annotated with where the label sits and where the segment was discarded. Discarding a segment that is also placed is its own error. A placement has to be reachable from an output root: `.emit`/`.emplace` written inside a segment that is never laid out itself (or inside the very segment it places) is reported at the placement - and a label in a segment that never got laid out, whatever the reason, produces no undefined-symbol errors of its own: the segment's report is the real one.
- **An emplaced segment may only reserve.** `.res`, labels, and nested `.emplace` are fine; anything that would emit bytes - instructions, `.byte`, `.word`, or a nested `.emit` - is an error, because emplaced content never reaches the file and real bytes there would be silently dropped.

**`.org expr` sets the run address, not the file position.** Spasm tracks two counters: the location counter `*` (the address code runs at, which labels resolve to) and the file offset (how many bytes have been written). `.org` jumps the location counter and writes nothing, so a file header can sit at file offset 0 with no run address while the code after `.org $2000` runs at `$2000` yet is stored right after the header. `.emplace` advances the location counter without advancing the file offset for the same reason.

Putting it together, an Atari XEX-style layout reads:

```
.segment "OUTPUT"
	.word $FFFF            ; binary-load signature (file bytes only)
	.word load_address
	.word chunk_end - 1

.org $80
	.emplace "ZEROPAGE"    ; zero-page variables: addresses, no file bytes

.org load_address
	.emit "CODE"           ; the load chunk: real file bytes
	.emit "RODATA"
	.emit "DATA"
chunk_end:
	.emplace "BSS"         ; BSS sits after the loaded image, no file bytes
```

In practice a layout script like this lives in a [format macro](#the-format-macro-pattern) so programs can apply it with one line.

Two scoping notes. Segments are **build-global, keyed by name**: a `.segment "CODE"` in one module and an `.emit "CODE"` in another meet in the same segment (this is what lets a format module place a program's code). Symbols, by contrast, stay module-scoped. And when several modules write to the same segment, their content accumulates in module load order - imported modules first, importers after, source order within each module. Each module starts collecting into `OUTPUT`; a `.segment` switch does not carry over from one module to the next.

### Several output files

A program writes more than one file by using the segments `OUTPUT2`, `OUTPUT3`, ... beside `OUTPUT` (dense - skipping a number is an error): each is a root, rendered on its own like `OUTPUT`, in the one fixpoint; a segment placed under one root belongs to that file, cross-file references resolve as usual (a label's address is where it landed), and a segment placed under two roots is placed more than once. The format macros take the root as a value (`output_xex start, output: "OUTPUT2"`). On the CLI, repeated `-o` flags map to the roots in order - `spasm main.spasm -o game.xex -o data.atr` writes `OUTPUT` to the first, `OUTPUT2` to the second; the counts must match (an error either way), and with several files the target isn't inferred from an extension and there is no default output (the program lays itself out). `-g` writes one sidecar per file. The `assemble()` API returns `outputs` (a map by root) and `debugInfos` beside `output`/`debugInfo`.

## Conditional assembly

`.if` selects statements to assemble based on a condition, with the full power of the multipass engine behind it - the condition may read anything the layout knows, including `*`, label addresses, and distances:

```
.if mode = 2
	.byte 2
.elseif mode = 3
	.byte 3
.else
	.byte 0
.endif
```

The first arm whose condition is nonzero is assembled; the others are skipped entirely. `.elseif` arms and the final `.else` are optional, and blocks nest.

**Arm selection is re-decided every pass.** Because conditions may depend on addresses, and addresses depend on which arms are taken, `.if` participates in the same fixpoint as operand sizing: each pass picks arms using the previous pass's values, and assembly ends when nothing changes. Two rules make this converge and keep every intermediate result valid:

- **An unresolved condition skips its arm**, so everything falls through to `.else` (or to nothing) until the values settle. If a condition is still unresolved on the final pass, its undefined names are reported just like any other undefined symbol.
- **Write the `.else` arm as the pessimistic, always-correct form.** Selection should only ever move from `.else` to a more specific arm as values resolve - the exact analog of the assembler starting an operand at absolute and shrinking it to zero page. A condition written the other way around can oscillate; the assembler's convergence backstop catches that with a "did not converge" warning rather than a wrong program. An `.if` **without** an `.else` follows the same logic the other way up: its pessimistic form is the arm itself (the alternative is nothing), so while its condition is unresolved the arm is _taken_ - the bytes are there from the first pass and can only disappear, never appear.

The classic use is a span-dependent branch - a `jne` that reaches any distance, using the short form when the target is close enough:

```
.macro jne target
	.if target - * < 130 && * - target < 127
		bne target
	.else
		beq skip
		jmp target
skip:
	.endif
.endmacro
```

While `target` is unresolved the long form is used; once the distance is known and fits, the expansion shrinks to a single `bne`. (`130` and `127` account for the branch reaching from `* + 2`.)

**Arms are not scopes.** A name defined inside an arm - a label like `skip:` above, or a constant - is an ordinary definition of the enclosing scope, visible after the `.endif`; both arms may define the same name (`.if big` / `size = 2` / `.else` / `size = 3` / `.endif` / `.byte size` reads the winner's), and define-once still holds across the block and the outside (`v = 1` above an `.if` that defines `v` again is a redefinition). What keeps the program's set of definitions stable while arm selection flips during iteration: a name defined in _any_ arm is defined by the block whichever arm wins - by the arm that defines it, or as a **sentinel** by every arm that doesn't (a chain without an `.else` has an implicit empty one). Reading a sentinel is a specific error: `"skip" is defined in another arm of an .if - not in the one taken here`. So an arm may define a helper label the outside never uses, or a value the outside reads under every arm; what it can't do is give the outside a name that only sometimes exists. To name "the address of whichever arm wins", a label on the `.if` itself still works - both arms start there:

```
handler: .if fast_path
	; short version
.else
	; general version
.endif
```

A value can also be selected by an expression (comparison operators return 1 or 0): `size = 2 + (big > 255)`. Arms are emit-only: `.import`, `.export`, and `.macro` are not allowed inside them, and a macro parameter (including `.out`) may not be defined inside an arm. Everything else - including `.segment` switches, which persist past the `.endif` like any other statement - is ordinary.

**`.error message`** reports an assembly error with the given string. On its own it fires unconditionally; inside an `.if` it fires only when its arm is taken, and like all diagnostics it is evaluated against the _converged_ layout - so address-dependent bounds checks fire exactly when the final program actually overflows, never spuriously mid-iteration:

```
.org $80
	.emplace "ZEROPAGE"
.if * > $100
.error "Zero page overflow"
.endif
```

**`.warning message`** is the same directive at the warning tier - for things worth flagging but not fatal, such as a format macro that produced no output. It takes the same optional anchor and reports the same way; it just doesn't fail the build. `.warning(message[, anchor])` is its expression form, anchored like `.error(...)`; it evaluates to `.null` (a warning is not fatal, so the expression keeps a value).

`.error(message)` is the same thing in expression position - for [expression macros](#expression-macros), whose bodies have no statements: `low(v) = .is_immediate_operand(v) ? <.operand_value(v) : .error("low: immediate expected")`. It reports at the application that reached it, with a note pointing at the `.error` in the body (the rule for every diagnostic raised inside a macro or expression-macro body: the source-level call is the reported site, the body site a note - one report per call - and nested expansions/applications narrate the hops in between), and evaluates to unresolved (a value nothing downstream will mistake for a result). Only the branch actually taken evaluates, so it costs nothing on the good path. The optional anchor works as in the statement form, with one addition for macro bodies: `.error("...", v)` where `v` is a parameter of the enclosing expression macro attributes the error to the caller's argument (the way a spliced statement-macro argument does), any other symbol to its definition, anything else to the anchor expression - each with a "Reported here" note at the `.error`.

## Modules

A source file is a module. Modules form a graph through imports, each module is loaded and evaluated once (a diamond does not duplicate), and import cycles are reported as errors. With the CLI, the module id is the file path and `.import` specifiers resolve like relative paths: `.import "./lib/atari/pia.spasm"`. Imports conventionally sit at the top of the file, though the loader accepts them anywhere at top level.

A module's symbols are **private by default**. `.export` publishes them, in several forms:

```
.export MAX = 100          ; define a constant and export it
.export EXIT := $0200      ; define a label and export it (attributes allowed)
.export start:             ; define a label here and export it
.export EOL: .byte $9b     ; the same, with the content on the line
.export DOUBLE(v) = 2 * v  ; define an expression macro and export it
.export helper             ; export a name defined elsewhere in this module
.export .macro mva src, dest ; define a code macro and export it
	lda src
	sta dest
.endmacro
```

Bare `.export name` may appear anywhere in the module relative to the definition; it is an error if `name` is never defined at all. Each symbol may be exported only once. Exporting a [dictionary](#dictionaries) exports its entries.

Every import statement starts with `.import`, names the module, and then says what it binds:

```
.import "spec" [target] [, attributes]
```

The target is a name (a namespace), a `{ ... }` pattern (specific exports), or nothing (a splat); the attribute tail follows the first top-level comma, like a `:=` definition's - `.import "./init.spasm" init, segment_map: xex_segment_map("INIT_")`.

**Splat import** - `.import "m"` makes all of `m`'s exports resolvable by their bare names in the importing module:

```
.import "./lib.spasm"
	lda RAND        ; RAND is exported by lib.spasm
```

Name resolution checks the module's own symbols first, then its splat imports in source order (first import that exports the name wins).

**Namespaced import** - `.import "m" name` binds the module's exports to a namespace instead. Values are reached with `::`, and exported macros are called through the same path:

```
.import "./lib/atari/pia.spasm" pia

	lda pia::PORTA
	and #pia::JoystickBits::UP    ; paths chain into exported dictionaries

.import "./utils.spasm" utils
	utils::memcpy dest, src, 8    ; statement position: an exported macro call
```

Nothing leaks into the bare namespace; the binding name itself is define-once, and bare `pia` is not a value - only `pia::something` is.

**Destructuring import** - `.import "m" { a, b }` takes exactly the names it lists, under their bare spellings: a splat with a manifest.

```
.import "atari/cio" { open, close, OpenMode }
.import "atari/cio" { put_line: puts }   ; `name: local` renames

	open #$10, #OpenMode::INPUT, #0, spec
	puts #0, "hello"
```

A name brings whatever the module exports under it - a symbol, a macro, a scope, or several at once (the macro and symbol namespaces are separate, so they can never collide with each other), and a rename renames every side of it. A name the module does not export is an error, so the pattern can't drift from the module. Defaults (`{ a = 1 }`) are refused here: a module's exports are known, so a missing name is a mistake rather than a fallback. Unused names are reported one by one. Prefixing the statement with `.export` re-exports exactly those names - a curated facade, where a bare `.export .import "m"` would be a barrel.

**`.library name`: namespace modules.** A library whose `.library` declares a name is a _namespace module_ - it expects to be imported under a name, and a bare splat of it is an error:

```
.library cio          ; in atari/cio.spasm
```

```
.import "atari/cio"              ; error: it is a namespace module
.import "atari/cio" cio          ; the canonical binding
.import "atari/cio" { open }     ; or name what you need
```

The declared name is what importers should call it and what the editor auto-imports; it binds nothing by itself. Libraries with a small, self-evident vocabulary (`spasm/move`'s `mva`/`mwa`) stay unnamed and splat happily; libraries with a broad API (`atari/cio`, `atari/os`) name themselves so an importer's scope stays legible.

There is no global scope shared between modules. The idiomatic way to connect a program to an output format is the [format macro pattern](#the-format-macro-pattern): the only cross-module channels are exports, imports, and macro parameters.

### Import specifiers and the standard library

`.import "./file.spasm"` (a `./` or `../` prefix, extension required) names a file relative to the importing one, exactly. `.import "name"` (bare, no extension) names a _library module_: it is looked up, with `.spasm` appended, in the configured library paths in order (`--lib` on the CLI, `libraryPaths` in `spasm.jsonc`) and then in the standard library shipped with spasm, whose modules are scoped by target - `spasm/...` for every target, `atari/...` under the atari target, `sfotty/...` under the sfotty target (the Sfotty Pie CLI's machine). A bare import never checks the importing file's directory; a relative one never searches library paths.

The standard `spasm/` modules:

- `spasm/version` - `VERSION` (string), `MAJOR`/`MINOR`/`PATCH` (integers); `.assert spasm::MAJOR >= 1` gates on the assembler.
- `spasm/branch` - the relaxing long branches (`jne`/`jeq`/`jcc`/`jcs`/`jmi`/`jpl`/`jvc`/`jvs`), the known-flag jumps (`kne`... - a branch you assert is always taken, asserted under `-g`), and the compare aliases (`bge`/`blt`/`bgt`/`ble`/`bnz`/`bze` and their `j` forms).
- `spasm/opcodes` - the opcode table as data: one dictionary per mnemonic keyed by addressing mode (`lda::immediate` is `$A9`; keys are `immediate`, `zeropage`, `absolute`, `zeropage_x_indexed`, `absolute_x_indexed`, `zeropage_y_indexed`, `absolute_y_indexed`, `indirect`, `x_indexed_indirect`, `indirect_y_indexed`, `relative`, `accumulator`, `implied` - the `is_..._operand` names where the shape decides, split by width where it doesn't), and the inverse `opcodes` list (`opcodes[$A9]` is `{ mnemonic: "lda", mode: "immediate" }`, `.null` for the undocumented ones). Handy for self-modifying code (`lda #lda::immediate` / `sta patch`) and for tables that describe code.
- `spasm/is` - standard predicates for contracts and `.assert`, each a `.claim` so it reports and negates well; grown as needed: `byte`/`word` (an integer in `-128..255` / `-32768..65535`, the encoder's immediate latitude) and their `unsigned_`/`signed_` halves, `immediate_byte`/`immediate_word` (an `#n` whose value fits), `null` (`.null`, for the optional argument of an `a || is::null(v)` contract), `defined_segment` (a `.define_segment`-ed name). `.import "spasm/is" is` then `size: is::byte`.
- `spasm/overlap` - `overlap(op1, op2[, size1, size2])` answers whether two operands' data ranges overlap: 0 (they can't), 1 (they do), `.null` (it depends on an index register, a pointer, or an unknown size); `ea(op)` is an operand's run-time effective address for debug expressions; `assert_no_overlap op1, op2` errors on a certain overlap and emits a `.rtassert` on an undecidable one. For copy and move macros; one address space assumed.
- `spasm/fits` - one operand-fit predicate per mnemonic, for [parameter contracts](#parameter-contracts): `.macro load .operand src: fits::lda` accepts exactly the operands `lda` has a mode for. The shape picks the mode, and the value must suit it: an immediate wants a byte-sized integer (so `#<label` fits and the classic `#label` typo does not), an indexed place with only a zero-page form must encode as zero page, a bare value must be an address (a literal is one through `.operand`; a symbolic integer is the forgotten `#`), and the place must allow the access - `fits::lda` wants it readable, `fits::sta` writable, `fits::inc` both, the indirect forms read the pointer; unknown allows, as for the encoder. Each mnemonic answers from its own modes - `fits::stx` takes `zp,y` but not `abs,y`, `fits::asl` takes `a`, `fits::jmp` takes `(abs)`, branches take an address but no immediate. A failing contract reports "must be an operand usable with 'lda'" and no more - the modes are this manual's business. Zeropage-vs-absolute width and a branch's reach stay the encoder's business. A namespace module: `.import "spasm/fits" fits`.
- `spasm/operands` - the machinery behind it: `operand_fits(mnemonic, op)` takes a `spasm/opcodes` dictionary and an operand, for predicates over instruction sets the generated module doesn't cover.

### Reference-driven layout: groups

A module's _root_ content - everything outside any `.group` - is laid out whenever the module is imported: importing it is the ask. Content wrapped in **`.group` ... `.endgroup`** is laid out only if something _uses_ it - the archive-member model, one block at a time: a library puts each routine in its own group and importers pay only for what they call.

```
.export .macro memcpy src, dst, len   ; the macro is always available...
	; set up, then
	jsr memcpy_impl
.endmacro

.group                                ; ...the routine only when something calls it
memcpy_impl:
	; ...
	rts
.endgroup
```

"Uses" means _layout dependency_: a use, in live content, of a positional label of the group, or of anything whose definition depends on one (`.export sym = label + 1` pulls `label`'s group when `sym` is used; a plain constant, macro, or expression macro pulls nothing by itself - a macro's expansion, or an expression macro's application, pulls whatever _it_ refers to). Any use in live content counts: operands, data, `.res` counts, `.if`/`.assert`/`.rtassert` conditions. Content in a discarded segment is dead - its references pull nothing.

- Groups nest; a use of an inner group pulls its enclosing groups too (an outer group typically holds what its inner ones share). Siblings are independent. A group inside a macro body is a fresh group per expansion. A group is not a scope - names inside it are the module's, as usual.
- A group opened inside an `.if` arm, a `.for`/`.repeat` body, or a `.scope` must close inside it; unbalanced markers are errors.
- **`.reference sym, ...`** is a use from where it stands that emits nothing - the way to pull in a group nothing calls by name (an interrupt handler installed by address, say), and the honest replacement for the old trick of `.word sym` in a discarded segment.
- Liveness is decided per build and only grows across passes, so a group pulled by a reference that a later pass would not make stays in - never a flip-flop.
- A name is defined once per module whether or not its group is live: a label in a group nothing pulls is still _defined_ (unresolved, so a reference can pull it), and two groups naming one label - or a group and the root - clash like any two definitions. Live groups are laid out in source order within their segment, so two consecutive groups that both come alive sit next to each other (the `tsrcl`/`tsrch` halves of a pointer, say); pin such an assumption with an `.assert` in the group that needs it.
- **`.weak sym`** (a prefix operator, unary tier: `.if .weak sound_init != .null`) is `sym`'s value if the groups it depends on are live _by other references_, and `.null` if not - it never pulls. The "if the sound module got linked, call its init" idiom; a static symbol is always "live".
- **`.library`** (top of the module) declares the module side-effect free: importing it lays out nothing. Root content of any kind (code, data, labels, `.res`, placements, debug directives, `.reference`) is then an error - "wrap this in a `.group`" - and so is importing a module that has root content. The standard library's modules are `.library`.

### Segment maps

Two programs in one file - a probe stage that runs through `INITAD` and the real program that runs through `RUNAD`, say - each want their own `CODE`/`DATA`/`BSS`, and libraries don't know which stage they're in. A **segment map** answers both halves of that:

- **`.segment_map { CODE: "PROBE_CODE", DATA: "PROBE_DATA", ... }`** is lexical: from that statement on, every segment name written in the module's text - the shorthands (`.code`...), `.segment "X"`, `.define_segment`, `.emit`/`.emplace`/`.discard`, `.segment("X")` reads - is looked up in the map. A macro expanded in the region sees it (expansion is textual). `.segment()` still answers the name as written. `.segment_map .null` clears.
- **`.import "lib" probe, segment_map: { CODE: "PROBE_CODE", ... }`** makes an _instance_ of the module: `lib` and everything it imports are collected again under that map, as a distinct module - two copies of every routine, one per stage. The map is **transitive** (the instance's own imports get it too; a library's own `segment_map:` on a helper applies first, the instance's map to the result) and it is **module identity**: two imports with the same map share one instance, different maps are different instances, and the value is decided at load, before anything is assembled: a small load-time evaluator handles string, integer, and dictionary literals, `+` (concatenation and dictionary merge), and applications of expression macros with such bodies - defined in the importing module or in a module it imported earlier (`segment_map: xex_segments("INIT_")`, from a format library's exported map builder). Anything else - a symbol, a label, an address - is an error naming what it couldn't do. The instance's exports are the same names, so import it namespaced when the plain one is imported too.
- **A map is complete.** Every segment the mapped text or instance tree uses must have an entry; an unmapped name is an error at the use, and an instance's missing names are summarized at its import ("The segment_map for "lib" is missing: DATA"). Explicit sharing is an identity entry (`RODATA: "RODATA"`); a library that starts using a new segment breaks its mapped importers loudly - that is the point. `OUTPUT`, the root, is exempt. Attributes declared on `CODE` don't carry to `PROBE_CODE` - declare both.

### Lints

After a successful build spasm reports, as **warnings**: symbols, labels, and macros that are defined but never used; macro and expression-macro parameters never used (a leading `_` marks one deliberately unused; `.out` parameters are exempt) (exports count as used - they are API; a mention inside a never-expanded macro body or an untaken `.if` arm counts too); imports nothing in the importer touches (any use of a symbol or macro of the module counts, and a module with root content is used by being imported; a namespaced binding never mentioned); and `.ignore`s that name a used symbol or nothing at all. `.ignore name, ...` silences the unused warning for its names (own symbols, macros, import bindings). Warnings don't fail the build.

## Macros

A macro is a named statement sequence, expanded at each call site before assembly begins:

```
.macro mva src, dest
	lda src
	sta dest
.endmacro

	mva #0, counter
```

Definitions are top-level only (not inside another macro body) and take a parameter list (the commas between parameters are optional). A call is written like an instruction: the macro's name in mnemonic position followed by operands.

The parameter list may also be parenthesized. Inside the parentheses the list may span lines and end with a trailing comma, which keeps a long signature - one with [contracts](#parameter-contracts) and defaults - inside the margin:

```
.export .macro open (
		channel: is_optional_channel_no = .null,
		mode: fits::lda,
		secondary_mode: fits::lda = .operand(#0),
		spec,
		.kwonly append_eol = .null,
	)
	; body
.endmacro
```

The two forms are equivalent. The parentheses belong to definitions only: after `.macro NAME` a `(` can only open a parameter list, but at a call site `open (foo)` already means a grouped expression or an indirect operand, so calls are written as before - `open _, #4, buf`, never `open(_, #4, buf)`.

**Arguments bind by one rule everywhere** - macros, [expression macros](#expression-macros), and (in time) builtins and directives share it. A call is a positional prefix followed by keywords, `name: value`; a positional after a keyword is an error. Positionals fill the parameters left to right, keywords name any parameter not yet filled (an unknown or already-filled name is an error), and what's left takes its default - a parameter is `name = default` (an operand for a macro, an expression for an expression macro; a default may refer to earlier parameters and resolves in the defining module) - or is a missing-argument error. A default may sit anywhere - before a required parameter too - because **`_` as an argument takes the default**, the positional way past one: `.macro foo bar = 1, baz = 2` is called `foo _, 3`, and `.macro open channel = .null, mode, spec` is called `open _, #4, buf` (`_` for a parameter without a default is an error; the same works in `F(_, 3)`, `.str(255, _)`, and any `:=`/`.addr` size slot). `.kwonly` before a parameter makes it and everything after it **keyword-only** - `.macro copy src, dst, .kwonly unroll = 0` is called `copy a, b` or `copy a, b, unroll: 1`, never `copy a, b, 1`.

**Spreads.** A `...name` parameter collects the positional overflow as a list (`.macro log first, ...rest` - `rest` is `{ ... }` of what followed `first`, empty if nothing did; it can also be given directly by keyword, `rest: T`), and parameters after it are keyword-only. At a call, `...list` spreads a list's elements as positionals and `...dict` a dictionary's entries as keywords, bound exactly as if written out - so `...dict, ...list` is a positional-after-keyword error like any other. Expression macros and builtins take spreads of any list/dictionary value (`F(1, ...T)`, `.str(5, ...{ min_length: 4 })`); a macro call's spread must be a list or dictionary _literal_ by expansion time, since macro expansion is static - which is what a spread parameter is after substitution, so forwarding works: `inner ...rest`, `inner ...rest, tag: 1`. In a macro body `rest` is a list literal of the operands the caller wrote (shaped ones as operand values): `.length(rest)`, `rest[0]` (a literal there stays as untyped as at the call, so `lda rest[0]` is fine), `.for op : rest`.

**Arguments are whole operands, shape included.** The operand-list rule: a comma followed by a register name (`,x` / `,y`) binds to the preceding operand as its index suffix; any other comma separates operands. So this passes exactly two arguments, both indirect-indexed:

```
	mva (src),y, (dest),y
```

Arguments are passed **by value**: an argument is evaluated once per pass, where the call stands - so `*` in an argument is the call's address, a `.pop()` argument pops once however often the body uses the parameter, and an argument that breaks an operand's rules (`#"text"`) is rejected even if the body never reads it. A literal integer argument is an **integer** - `m 1234` then `lda v` in the body is the forgotten-`#` error, like `lda CONST` - unless the parameter says it is an operand position: **`.operand v`** reads a bare all-literal integer argument as an address, the way `lda 1234` reads its operand - and changes nothing else (a string, an immediate, a symbol all arrive as written; what the parameter _accepts_ is its contract's business). The three useful declarations are therefore `.operand v` ("an operand - a bare literal is a place"), `v: .is_addr` ("an address, not a literal"), and `v: .is_int` ("an integer, not an address"). A _shaped_ argument carries its own position: `1234,y` promotes its literal whatever the parameter says, `#5` never does. `.operand` goes with `.kwonly` in any order, once each, and not with `.out` (a name is not a value); `.operand ...rest` promotes each item. Expression macros take `.operand` the same way (`f(.operand v) = v + 1`), judged on the argument as written at the application - a value reaching a function through `.map` and friends has no literal form, so an integer there stays an integer. A **`.var` parameter** is the exception to by-value: its argument must be the name of a `.var` symbol, and the body binds that _name_ - `.set v = v + 1` writes the caller's variable and every read of `v` sees its current value (`.macro inc .var counter` / `.set counter = counter + 1`). A `.set` on a plain parameter is an error telling you to declare it `.var`, since a by-value parameter would read stale. `.var` goes with `.kwonly`, not with `.out` or `.operand`. Like `.out`, it can be optional: `.var counter = _` (or `_` given at the call) means no variable - the body's `.set counter = ...` statements are dropped and its reads are `.null`, so an optional accumulator costs the caller nothing. A _simple_ argument (a plain expression) can be used anywhere in the body, including inside larger expressions. A _shaped_ argument (immediate `#n`, indexed `addr,x`, indirect forms, accumulator) arrives as an **operand value** - and a shape only wraps what an instruction could take: an immediate an integer (any size, so `#label` and `#$1234` are fine for a word-moving macro) or an address, the memory shapes an address or a literal integer (a symbolic integer is the forgotten `#`), the `(p,x)`/`(p),y` pointers a zeropage address or a literal that fits a byte; anything else (`#"a string"`, `(dict),y`) is rejected at the call, so a macro that wants a string takes it plain. An operand value used where the parameter stands alone as a whole operand (`lda src`) it _is_ that operand; in an expression it can be stored, compared, and introspected. An _indexed_ operand value also has its base's arithmetic: `dst + 1` / `dst - 1` (and `+&`/`-&`) move the base by the address rules and keep the shape, so a word-move body writes `sta dst + 1` whether `dst` came as `buf` or `buf,y`; two indexed operands of the same shape subtract to their bases' distance and order by their bases; differing shapes, an operand against a plain address, every other operator, and the other shapes (immediate, indirect, accumulator) are errors - `.operand_value()` takes the value out for those - `.is_immediate_operand(v)` and friends (`is_x_indexed_`, `is_indirect_`, `is_x_indexed_indirect_`, `is_indirect_y_indexed_`, `is_a_`, `is_simple_`) test the shape, `.operand_value(v)` unwraps the value inside a shape - a plain value comes back as is, so a body can unwrap every argument the same way (and the result stays _untyped_ like a literal - the caller wrote it as an operand, so re-shaping it, `sta .operand_value(dst) + 1,y`, is a memory operand again, and `#<.operand_value(src)` reads it as a number), `.addressing_mode_name(v)` names the mode the operand would select (`"immediate"`, `"zero page"`/`"absolute"` and their `,X`/`,Y` forms - decided by the value's mark or range - `"indirect"`, `"(indirect,X)"`, `"(indirect),Y"`, `"accumulator"`), and the constructors (`.immediate_operand(n)`, `.x_indexed_operand(a)`, ...) build shapes to hand on - or write the operand as an operand: **`.operand(#1)`**, `.operand(($80))`, `.operand(table,x)` introduce one in expression position through the operand parser (`.operand(($1234))` is the indirect shape, `.operand($1234)` the plain value, as a simple operand always is), so `imm = .operand(#1)` then `mva imm, dst`. Comparing against a constructor result (`v = .immediate_operand(0)`) is total, so a macro can dispatch on its argument's shape. (Passing an operand list to a real instruction instead of a macro is caught too: real mnemonics take at most one operand.)

**Expansion is hygienic.** Labels and symbols defined inside the body are renamed uniquely per expansion, so a macro used twice does not collide with itself:

```
.macro mprint str
	.rodata
message:                   ; a fresh, local `message` per expansion
	.byte str, 0
	.code
	lda #<message
	ldx #>message
	jsr print
.endmacro
```

Free names in the body (`print` above) resolve where the macro was **defined**, not where it is called - a macro can use its module's private helpers without exporting them, and the caller's symbols cannot capture the body's references. Parameters are the only inward channel.

**`.out` parameters are the outward channel.** A macro that defines a symbol _for the caller_ declares that parameter `.out`; the body's definition lands under the caller's chosen name, in the caller's scope:

```
.macro alloc_byte .out name
name:	.res 1
.endmacro

	alloc_byte counter     ; defines `counter` in the calling module
	inc counter
```

The contract is checked at the definition site for every macro, used or not: an `.out` parameter the body never defines is an error, and a body that defines a plain parameter is told to declare it `.out`. At the call site an `.out` argument must be a plain identifier - or `_`, which **discards** it: the body's definition lands under a hidden per-expansion name nobody can spell (and the unused-symbol lint leaves it alone), so `pair $1234, lo, _` keeps only the low half. `_` is also the only default an `.out` parameter may have: `.macro pair value, .out lo, .out hi = _` makes `hi` optional - `pair $1234, lo` discards it. Forwarding an `.out` parameter into a nested call's `.out` position also counts as defining it; any other name written in a nested call's `.out` position is a body local like a label (`emit_string label, text` then `lda #<label` - private to each expansion, never the caller's).

Other rules:

- A label on the call line attaches to the first statement of the expansion.
- Macros may call macros, including recursively, up to a nesting depth of 64.
- `.import`, `.export`, and `.macro` are not allowed inside a body.
- Macros share the mnemonic namespace and are visible to the defining module plus (when exported with `.export .macro`) to its importers - by bare name through a splat import, or as `ns::name args` through a namespaced import (one level: `binding::macro`).

### Parameter contracts

A parameter can declare a **contract** - an expression, checked at every call, with all of the macro's parameters in scope:

```
.macro print message: .is_string
	put_line #0, message
.endmacro

.macro copy dst, len: len <= .sizeof(dst)
	...
.endmacro

	print 42        ; error: `print` requires `.is_string(message)`
```

**A failed contract says what it wanted.** The predicates know what they test for, and a contract built from them reports it: `message: .is_string` fails with "`print`: `message` must be a string", `v: .is_string(v) || .is_int(v)` with "must be a string or an integer", `v: !.is_null(v)` with "must not be `.null`". `&&` reports the conjunct that failed, `||` both sides when both failed, `!` negates, and a condition in `c ? a : b` selects without asserting. A comparison has nothing to say, so a contract that ends in one falls back to quoting itself (`` `m` requires `v < 10` ``) - unless you say it: **`.expect("an even number")`** is always 0 and, in a contract, the reason; `v % 2 == 0 || .expect("an even number")` reports "must be an even number", and an explicit `.expect` wins over the inferred wording beside it. Write it last: `.expect("x") || cond` names nothing when `cond` is a bare condition (it cannot speak for a side that said nothing), so the report falls back to quoting the contract. With **`explain: 1`** it _names_ that wording instead of replacing it: `.is_zeropage(a) || .is_absolute(a) || ... || .expect("addressable", explain: 1)` reports "must be addressable" with a note, `'addressable' means a zeropage address, an absolute address, ...` - one note per name, so a contract reads short at the top and precise underneath. This works through your own predicates too - `is_byte(v) = .is_int(v) && v >= 0 && v < 256 || .expect("a byte")` as a contract reports "must be a byte" whatever failed inside. The same reasons serve **`.assert`** when it has no message: the predicates remember what they were applied to, so `.assert .is_int(b)` fails with "`b` must be an integer", `.assert .is_one_of(mode, 1, 2)` with "`mode` must be `1` or `2`", `.assert is_byte(n)` (your predicate) with "`n` must be a byte" - the subject is the argument as written, kept through `||`/`&&`/`!` while every side agrees (`.is_int(a_) || .is_string(b)` names no one and falls back to "Assertion failed", as does a bare comparison). For a value that must be one of a few, **`.is_one_of(v, a, b, c)`** compares with `==` and reports the alternatives as written - `mode: .is_one_of(mode, "D:", "S:")` fails with 'must be "D:" or "S:"', `.is_one_of(v, Mode::read, 1)` with 'must be `Mode::read` or `1`' (a string literal by its value in double quotes, anything else as written in backticks; `...list` spreads a list of alternatives, quoted by value). The general form is **`.claim(what, value)`**: `value` unchanged, asserting `what` either way, so it also negates - `is_byte(v) = .claim("a byte", .is_int(v) && v >= 0 && v < 256)` reports "must be a byte" when it fails and "must not be a byte" under `!` (`explain: 1` adds the note `'a byte' means an integer` when the inner predicate had something to say); `.expect(what)` is `.claim(what, 0)`.

The contract goes after the name, before the default: `name: contract = default`. A contract that is syntactically a bare name - an identifier, a `::` path, or a builtin reference - is applied to its own parameter (`message: .is_string` means `.is_string(message)`); anything else is used as written and must name the parameters it checks, which is what makes cross-parameter contracts like `len <= .sizeof(dst)` possible. Keyword-only and spread parameters take contracts too (a spread's binds to the overflow list: `...rest: .length(rest) <= 2`); an `.out` parameter takes none - its argument is a name the body defines, not a value.

Inside a contract, `=` is illegal - the first top-level `=` starts the default - so write `==` for equality (it means the same thing everywhere).

A contract must yield an integer: nonzero passes, zero reports - pointing at the offending argument as written, or at the default the call took (with the call in the notes). Contracts are body text - free names resolve in the defining module, and defaults are checked per call like any argument (a cross-parameter contract can only be judged against real arguments). Like everything else, contracts evaluate every pass, so they may read anything link-time - sizes, addresses, `*`.

[Expression macros](#expression-macros) take contracts with the same syntax and rules: `clamp(v: .is_int, hi: v <= hi = 255) = v > hi ? hi : v`. They are checked at every application, before the body evaluates - a violating application reports and yields no value, so the body never runs on the offending argument.

A failed contract does not prevent the expansion (structure never depends on iteration), but it **suppresses the expansion's other diagnostics** - the garbage argument would otherwise fail again, deeper and more cryptically, in every statement that uses it. Every violated contract of one call still reports, and nested calls inside a poisoned expansion stay quiet too.

### The format macro pattern

Output formats are ordinary exported macros that script segment layout, taking the program's entry point (and anything else they need) as parameters. The Atari XEX format used by the samples:

```
; xex.spasm
.export .macro output_xex start, load
	.define_segment "CODE"
	.define_segment "RODATA"
	.define_segment "DATA"
	.define_segment "BSS"
	.define_segment "ZEROPAGE"

	.segment "OUTPUT"
		.word $FFFF
		.word load
		.word chunk_end - 1

	.org $80
		.emplace "ZEROPAGE"

	.org load
		.emit "CODE"
		.emit "RODATA"
		.emit "DATA"
chunk_end:
		.emplace "BSS"

		.word $02E0, $02E1   ; RUNAD chunk: run the program at `start`
		.word start
.endmacro
```

A program applies it with one call and then just fills the segments:

```
; game.spasm
.import "./xex.spasm"

output_xex start, $2000

.code
start:
	; ...
```

After expansion the format's `.word start` is an ordinary reference to the program's own label - no global scope needed.

The standard library ships formats this way: `atari/output/xex` exports `output_xex` (and `xex_segment_map` for [multi-stage instancing](#segment-maps)), `atari/output/car` exports `output_car` (a standard 8K or 16K cartridge with the CART header; `atari/output/rom` is the same image headerless), `sfotty/output/sp65` exports `output_sp65`, `spasm/output/bin` exports `output_bin`. They follow one convention, so a program can move between formats: the module is `<prefix>/output/<format>` and exports `output_<format>`, whose first positional parameter is `start`, the program's entry point (what the format does with it is the format's business - RUNAD for xex, a bounds check for a raw image); everything else is a keyword (`load:`, `init:`, ...).

### The standard segments

The shipped formats lay out one **standard segment set**, named by kind and by _when_ the program's start-up code initializes it - the rule is `[W][ZP](DATA|BSS|UDATA)`, plus the code segments:

| segment                        | where                                     | contents                                   | on warm start (RESET) |
| ------------------------------ | ----------------------------------------- | ------------------------------------------ | --------------------- |
| `CODE`, `AUXCODE`, `RODATA`    | ROM / loaded, read-only                   | code, macro trampolines, constants         | -                     |
| `RWCODE`                       | RAM (stored in ROM for a cartridge)       | self-modifying code                        | as is                 |
| `UCODE`                        | RAM                                       | code the program generates at run time     | untouched             |
| `DATA` / `WDATA`               | RAM (stored in ROM / in the loaded image) | initialized data                           | as is / **restored**  |
| `BSS` / `WBSS`                 | RAM                                       | zeroed                                     | as is / **re-zeroed** |
| `UDATA`                        | RAM                                       | untouched                                  | untouched             |
| `ZPDATA`, `ZPCODE` / `WZPDATA` | zero page (stored elsewhere)              | initialized data, fast self-modifying code | as is / **restored**  |
| `ZPBSS` / `WZPBSS`             | zero page                                 | zeroed                                     | as is / **re-zeroed** |
| `ZEROPAGE`                     | zero page                                 | untouched                                  | untouched             |

The `.code`/`.rodata`/`.data`/`.bss`/`.zeropage` shorthands name the plain ones. Everything not "loaded in place" (a cartridge's DATA, zero-page data under a format that can't load into zero page - `sp65`, `bin`; xex loads it directly - and the W segments' kept copies) has a stored location (`.segment("DATA")::load`) distinct from its home (`::run`), and formats keep each group contiguous in both. The work itself is the program's - `spasm/segments` does it in one line: `init_cold_segments` (copies DATA/RWCODE/ZPDATA/ZPCODE where needed, zeroes BSS/ZPBSS), `init_warm_segments` (WDATA/WZPDATA/WBSS/WZPBSS), or `init_segments` for both when the program doesn't tell cold from warm (smaller: contiguous runs merge into one copy or clear); their building blocks `copy_segments { "A", "B" }` / `zero_segments { ... }` are exported too, for a program's own segments. Each expands to exactly the work the format left - nothing at all for an xex's in-place DATA - using `copy_block`/`zero_block` from `spasm/mem` (`unroll:`/`ptr:` pass through). An Atari cartridge's init, cold and warm apart: `lda WARMST / jne warm / init_cold_segments unroll: 1 / warm: init_warm_segments unroll: 1 / rts`.

### The default output

An entry that never lays anything out - it uses named segments (`.code`, `.segment "DATA"`) but nothing in its import closure `.emit`s, `.emplace`s, or `.discard`s a segment or writes to `"OUTPUT"` (macro bodies and untaken `.if` arms count) - gets the target's format applied for it. The assembler wraps it in a synthetic module:

```
.import "game.spasm" entry
.import "atari/output/xex"
output_xex start: entry::start, load: entry::load
```

The entry's **exports are the output macro's arguments**: `.export start:` names the entry point, `.export init:` an INITAD routine, `.export load := $3000` moves the program - any parameter of the format's macro (hover the macro for the list). An export that matches no parameter is an error at the export (a wrapped entry's exports have no other consumer, so a stray one is a typo like `.export strat:`); write the output call yourself to export other things. Nothing exported at all is fine (a run-less xex, a raw image at `$200`).

A `.library` entry is never wrapped: it lays out nothing by declaration, so assembling one on its own (checking it, say) yields an empty output and no complaints about its exports. The format is the output file's extension when the target knows it (`-o game.xex`), else the target's default (`xex` for atari, `sp65` for sfotty, `bin` for generic); `--format bin` picks one explicitly, and is an error when the entry lays itself out (it would have no effect). The CLI also infers the target from an extension that belongs to exactly one target: `-o game.xex` (or `.car`, `.atr`) is `-t atari`, `-o tool.sp65` is `-t sfotty`; `.rom` and `.bin` belong to no one target, so they take `-t`. A program that lays itself out - calls `output_xex` or `.emit`s directly - is never wrapped; the single-segment case needs nothing either, since the bare default segment _is_ `OUTPUT`.

## Expression macros

An expression macro is a pure, named, parameterized expression - the value-level counterpart of a code macro:

```
DOUBLE(v) = 2 * v

	lda #DOUBLE(2)        ; assembles as lda #4
```

They live in the symbol namespace: the parameter list on the left-hand side is what makes the definition a function rather than a constant, so `FOO` and `FOO(v)` cannot coexist. Parameters and arguments follow the [one binding rule](#macros): defaults (`F(v, scale = 1)`), keywords at the call (`F(2, scale: 3)`), `.kwonly` for keyword-only parameters, `...rest` for the positional overflow.

**Builtins are functions too.** A bare builtin name is a function value - `my_str = .str`, then `my_str(13)`; `.map(T, .hex)`; a macro parameter can carry one (`m .hex` with `f(255)` in the body); `.is_function(.str)` is 1 and `my_str = .str` compares equal. Their parameters are the ones the [signature registry](#directive-reference) lists, so keywords work on every builtin by name (`.str(5, min_length: 3)`, `.length(s, encoding: "atari")`). The exceptions are the _special forms_, which need their argument expressions rather than values and are not values themselves: `.error`/`.warning` (an unevaluated anchor), `.final` (a symbol's identity), the run-time terms (`.rt::byte`, `.rt::bytes`, and the rest of `.rt::`'s functions), and `.pop` (a side effect). Application is any identifier (or `::` path) hugging a parenthesized argument list; argument count must match.

Semantics:

- Arguments are evaluated eagerly, in the caller's scope; the body's other names resolve in the defining module (same hygiene as code macros). Parameters shadow outer names within the body.
- The value is a first-class _function value_: `D = DOUBLE` aliases it, `.export DOUBLE(v) = 2 * v` exports it, and it travels through namespaced imports (`lib::DOUBLE(2)`). But a function is not data - using one as an operand, a `.byte` value, or an attribute value is an error, and functions are omitted from the assembled result's symbol map.
- Application nesting (including recursion) is capped at depth 64. Since there is no lazy conditional in the expression language yet, recursion has no usable base case - treat the cap as a safety net rather than a feature.

## Dictionaries

A dictionary groups named constants under one symbol:

```
JoystickBits = {
	UP: 1
	DOWN: 2
	LEFT: 4
	RIGHT: 8
}

	lda #JoystickBits::UP | JoystickBits::LEFT
```

Entries are `key: value` pairs separated by commas (a trailing comma is fine; inside the braces the literal may span lines). Values are arbitrary expressions with the same forward-reference power as any constant - an entry may reference another symbol defined later, or a sibling entry through the dictionary's own name (`N = { foo: 1, bar: N::foo + 1 }`, in either order). Entries can themselves be dictionaries, accessed by chaining: `Config::Video::HEIGHT`.

A dictionary is an ordinary value. It can be aliased (`Alias = JoystickBits`), passed to a macro, returned from an expression macro, and held in another dictionary's entry - `::` walks whatever value it finds. The rules:

- **Immutable and statically keyed.** Every entry exists from the definition, so a key that isn't there is an error at the access site (`Dictionary "N" has no entry "NOPE"`) rather than an undefined symbol that might have resolved later. A key that _is_ there but hasn't resolved yet is an ordinary undefined symbol.
- **A duplicate key is an error**, and `::` on something that isn't a dictionary says so.
- **Keys are ordinary identifiers**, which means the reserved register names `a`, `x`, `y` cannot be keys (write `A4`, not `A`).
- **A dictionary is not an address** - `:=` rejects it - **and not data**: `.byte N` is an error, `.byte N::V` is what you meant.
- **Members as names**: `d::(expr)` evaluates `expr` with `d`'s entries as its whole name space - `OpenMode::(INPUT | OUTPUT)` is `OpenMode::INPUT | OpenMode::OUTPUT`, nested paths and builtins work (`D::(inner::x + .length(list))`), a member that is a function applies (`E::(dbl(n))`). Pascal's `with`, minus the outer scope: a name that is not a member is an error, not a fallback to the surroundings, and inside a macro body the parentheses stop parameter substitution too - the body is members only. Works on dictionaries and scopes.
- **Dynamic access**: `d[key]` with a string key reads an entry by a computed name (`::` is the static spelling); a missing key is an error at the site, so `.has_key(d, k) ? d[k] : .null` is the optional-access idiom (the ternary is lazy).
- **Folds**: `.sum(list)` adds a list's integers; `.crc32(list | string)` is the IEEE CRC-32 (the zlib/PNG polynomial) of a list of bytes or a string's encoded bytes - native, for the image checksums output formats need. Anything else is `.reduce`.
- **Data-driven construction**: `.from_entries(list)` is the inverse of `.entries` - it builds a dictionary from `{ key: "name", value: v }` entries (any string key; a repeated key takes the last value), for the cases where the key set is only known from data (`.from_entries({ { key: output, value: 1 } })`).
- **Lists as sets**: `.contains(list, value)` tests membership by `=`'s rules; with a settable symbol, `.if !.contains(seen, name)` / `.set seen = seen + { name }` is the "do this once per name" idiom.
- **Quantifiers**: `.every(list, pred)` / `.some(list, pred)` ask whether the numeric predicate accepts every / any element (the empty list passes `.every` and fails `.some`). They answer as soon as the resolved elements decide - `.some` is 1 on an acceptance and `.every` 0 on a rejection even while other elements are still unresolved forward references - the list-level counterpart of `&&`/`||`'s short-circuit.
- **`+` merges dictionaries**: `defaults + overrides` is a new dictionary with both key sets, the right side winning on a shared key (JS spread), the left side's key order first. `{}` merges as the empty dictionary. Mixing a dictionary with a list or scalar is an error, like any cross-kind `+`.
- **A dictionary cannot contain itself.** `N = { A1: N }` is rejected; a path like `N::foo` is exactly how you reach a sibling.
- `.export Name = { ... }` exports the dictionary, entries included, and a path chains straight through a namespaced import: `lib::Config::HEIGHT`.

Entries live inside the value rather than as separate symbols, so a dictionary with an unresolved entry is still a perfectly good dictionary - only that entry is missing. The multipass engine settles entries like anything else, which costs one pass per level of indirection.

## Destructuring

`{ a, b } = X` binds each name to what `X::a` / `X::b` mean - one rule across dictionaries, [scopes](#scopes), namespace imports, and [modules](#modules):

```
Config = { width: 40, height: 24 }
{ width, height } = Config
	lda #width

.import "atari/cio" cio
{ Command } = cio                 ; a namespace import's export
{ open, close } = cio::Command    ; a scope's members - macros included
```

- **Renaming** is `exported: local` - `{ println: puts } = cio` binds `puts`. It is also the only way to alias a macro, since macros are not values.
- **Defaults** are `name = expr`, taken when the name is missing: `{ width, depth = 1 } = Config`. Without one, a missing name is an error.
- **Lists destructure positionally** - `{ first, second } = { 7, 8, 9 }` - and have no names to rename.
- **Macros come along when the right-hand side is a statically written path** (a scope, a namespace import, a module) - that is the same condition that makes `X::name` callable in the first place. A computed right-hand side (`T = Cmd` then `{ go } = T`) binds values only.
- The names are ordinary definitions: define-once, module-scoped, hygienic per expansion inside a macro body, and members of the enclosing `.scope` when written in one.

## Unique values

**`.unique("name")`** evaluates to a value that is equal only to itself. The string is for diagnostics, not identity: `.unique("x") == .unique("x")` is 0 - two occurrences are two values - while `REGX = .unique("x")` is the same value wherever `REGX` is read, every pass (a unique's identity is its site, the `.unique` occurrence; inside a macro body each expansion gets its own, like a body local). It can be stored, passed, compared with `==`/`!=`, and tested with `.is_unique`; it is not data, not an operand, and takes no arithmetic. What it is for is anything that must not be confused with a string or a number: typo-safe enums (`Mode = { read: .unique("read"), write: .unique("write") }` - `Mode::raed` is an undefined-member error, not a silently unequal string), register names where a string would collide with string arguments (`REG_X = .unique("x")`, then `clobber: is_register`), and dictionary _brands_ - a module-private `BUFFER = .unique("buffer")` stored in the dictionaries its constructor makes, so `is_buffer(v) = .is_dictionary(v) && .has_key(v, "brand") && v::brand == BUFFER` cannot be satisfied by anyone who cannot name `BUFFER`. **`.name_of(u)`** gives the name a unique was made with, as a string - the bridge back to a dictionary or scope keyed by the same names: with `OpenMode::APPEND = .unique("APPEND")` beside `OpenModeConstants::APPEND = $01`, `OpenModeConstants[.name_of(mode)]` is the constant for a mode. It is a projection, not an inverse - two distinct uniques may share a name - so the two tables stay in lockstep by your discipline. (Unique values as dictionary _keys_, which would make the reverse map a single table, are not supported yet.)

## Scopes

A `.scope NAME ... .endscope` block groups definitions under a name, like a dictionary built from statements instead of entries: the block's labels, constants, and nested scopes are its **members**, reached from outside as `NAME::member`, and `NAME` itself is a dictionary value (`Alias = NAME`, `.entries(NAME)`, pass it to a macro). Unlike a dictionary literal a scope body is ordinary text - it lays out bytes, and it may define macros, which are called as `NAME::macro` (an exported scope carries them to importers).

```
.scope Player
	pos_x:  .res 1
	pos_y:  .res 1
	.macro reset
		lda #0
		sta pos_x
		sta pos_y
	.endmacro
.endscope

	Player::reset
	lda Player::pos_x
```

Inside the body, members are visible by their plain names and shadow outer names; the body's other names resolve in the enclosing scope as usual. A scope without a name is anonymous - a way to hide helper names. Inside a macro body a `.scope` is hygienic like any body definition: fresh per expansion, members reachable through the scope name only (aliasing the scope to an `.out` parameter is how a macro hands a record to its caller).

**`.outer::name`** reads `name` as it reads one scope level out - past the current scope's members, which would otherwise shadow it - and each further `.outer::` steps one more level (`.outer::.outer::name`). Its main use is a macro whose parameters are named like the members they initialize:

```
.export .macro emit_point .out point, xcoord, ycoord
	.scope _point
		xcoord: .word .outer::xcoord   ; the parameter, not the member
		ycoord: .word .outer::ycoord
	.endscope
	point = _point
.endmacro

	emit_point p, ...{ xcoord: 10, ycoord: 20 }
```

From one scope deep inside a macro body, one `.outer::` reaches the body's own level - its parameters and body locals, and through them the defining module's names (that is where a body's free names bind anyway). Stepping past the outermost scope, or past the macro body, is an error; so is `.outer::` with no enclosing scope at all.

## Integers and addresses

Spasm's numeric values come in two kinds. An **integer** measures - a count, an offset, a bit pattern. An **address** is a _place_: a label, a `:=` definition, `*`, or the result of the `.addr()` constructor. Telling them apart is what lets the assembler catch `lda <addr` (you meant `#<addr`), `lda #table` (you meant `#<table`), and `.word` tables of what should have been `.addr`.

```
CIOV := $E456, size: .null        ; an address with an unknown extent
buf  := $0600, size: 128          ; an address with an extent
zp   := $80, addrsize: 1          ; a zero-page place, forced encoding
X = .addr($0600, size: 128)    ; the same thing as `buf`, spelled out
start:                            ; the address the assembler is at
```

An address carries five attributes; `X := base, size, key: value, ...` is sugar for `X = .addr(base, size, key: value, ...)`, and the tail is exactly the constructor's parameter list - `size` may be positional (`BUF := $600, 128`, the common form), the rest are keyword-only:

- **`size:`** - the object's extent in bytes: an integer, or `.null` for "unknown". A positional `name:` label is sized automatically by the bytes from it to the next label at its own level, an `.org`, a segment switch, or the end of its unit - the enclosing `.scope`, `.for`/`.repeat` iteration, macro expansion, or module (so `end:` markers get size 0). Labels nested deeper don't cut it: a label before a `.scope` spans the scope, a macro expansion never splits its host's extent, and local (`@name`) and anonymous labels never end a run. `:=` and `.addr()` default to 1. Read it with `.sizeof(x)`.
- **`addrsize:`** - the encoding width, `1` (zeropage), `2` (absolute), `3` (far, reserved), or `.null` (default: resolve by range). A marked address forces its encoding: `.zeropage(x)`/`.absolute(x)` are sugar for `.addr(x, addrsize: 1|2)`, and `lda .absolute(zp_thing)` emits the 3-byte form. `.is_zeropage(x)`/`.is_absolute(x)` answer how the value would encode: its mark when it has one, else its range (an integer counts too) - `.attributes(x)::addrsize` is the raw mark, `.null` when unmarked.
- **`addrspace:`** - the [address space](#address-spaces), an integer ID; `0` (default) is the conventional space, `.null` means unknown.
- **`readable:`** / **`writable:`** - the [access flags](#access-flags), integers taken by truth (default `1`), or `.null` for unknown (treated as allowed).

Wrapping an existing address in `.addr(x, ...)` copies it with the given attributes overridden. `.attributes(x)` returns all five as a dictionary (`.attributes(x)::writable`, `.null` where unknown) - the one introspection door; `.sizeof(x)` (ca65's name) and the two encoding predicates are the only per-attribute conveniences.

**Arithmetic.** Construction asserts the unsigned range (`.zeropage($100)` is an error). `+`/`-` with an integer move the place: the integer must be within `-32768..65535`, the result is as wide as the wider of the address and the offset (`-128..255` fits a byte, so `zp + 2` is still zeropage and `zp + 256` is absolute - decided from the offset alone, which is what lets a symbolic base behave the same once relocation arrives), and a result that does not fit that width is an error (`.zeropage($FF) + 1` leaves page zero, `$FFFF + 1` leaves the 64K space). **`+&`/`-&`** are the wrapping forms: same rules, but the result is reduced modulo the width's space with no diagnostic (`.zeropage($FF) +& 1` is `$00`) - the tool for macros walking zeropage tables. An unmarked address has the target's width, so only a marked zeropage address can leave page zero. The result keeps the mark (or the promoted one) and the space but drops the size (an interior pointer's extent is unknown - re-wrap to re-attribute). `addr - addr` is a distance (a signed integer); `addr -& addr` the distance modulo the wider side's width (a ring's `head -& tail`); `addr + addr` is an error. `<addr`/`>addr` extract bytes _as integers_ (a byte of an address is not a place). Every other operator is an error on an address - lower deliberately with `.int(addr)`, and re-raise with `.addr(...)`. Comparisons work address-to-address and integer-to-integer; a mixed comparison is an error unless the integer side is an all-literal expression, which is untyped and adopts (`.if * > $7FFF` and `.assert CIOV = $E456` read as they look). `=` compares places (space and base), ignoring size and mark. Predicates: `.is_addr(x)`, `.is_int(x)`.

**Operands and data.** A memory operand wants an address (or a non-negative literal - a negative names no place and would have to guess its width, `lda -1` as $FF or $FFFF, so it is an error); an immediate wants an integer (byte-encoded with two's-complement latitude: `#-1` is `#$FF`). `.byte`/`.word`take integers only, widening and asserting, never truncating; addresses go through the address emitters -`.addr`(2 bytes),`.zpaddr`(1 byte, asserts zeropage), and`.rtsaddr` (`addr - 1`, for RTS-dispatch tables). Data statements take no attribute tail.

The rules for the tail itself: only `:=` definitions carry one (`FOO = 5, size: 2` is an error; the positional `label:` takes none - write `name := *, size: n`), the keys are the five above, and a key may be given once.

### Address spaces

On a banked machine the same bus address is several places - `$4000` in XE bank 2 is not `$4000` in bank 3, and neither is `$4000` in shared RAM. `addrspace:` is a plain integer tag that tells them apart statically; encoding ignores it entirely (the CPU sees 16 bits), so forgetting it costs nothing but the checks. It is not the 65816's bank byte, which is part of the address proper.

- Segments carry it: `.define_segment "BANK2", addrspace: 2` - labels defined in the segment take its space at render, and `*` inside it does too (which is what lets a macro compare `.attributes(target)::addrspace` with `.attributes(*)::addrspace`). Undeclared segments, `:=` definitions, and `.addr()` default to space 0. (`readable:`/`writable:` are inherited the same way; `size:`/`addrsize:` are per object and never segment attributes.)
- `=` compares (space, base): the same window offset in two banks is two places. A `.null` space is a wildcard - compatible with anything, like `size: .null`.
- A distance or an ordering across two _differing known_ spaces is an error - `.int()` lowers deliberately when bus positions are what you mean. `addr +- int` keeps the space.
- **Branches and jumps are space-blind**: their displacement is bus arithmetic, and a bank-to-shared-RAM branch is the norm. The genuinely wrong case - a call into another bank's copy of your own window - needs window knowledge only a target library has, so the checking belongs to library macros: the standard `spasm/branch` family lowers for its range test on purpose, and an Atari banking module (ID vocabulary, window lookup, checked far-call macros) is planned.

### Access flags

`readable: 0` marks a place that must not be read (a write-only hardware register); `writable: 0` marks one that must not be written (ROM, a read-only register). The flags live on the _name_, which is what makes them useful on machines where one bus address is two registers: `HPOSP0 := $D000, readable: 0` and `M0PF := $D000, writable: 0` are two names for one location, each saying what it is for, and `lda HPOSP0` is the typo it looks like. Segments carry them for regions (`.define_segment "CART", writable: 0`), their labels and `*` inherit, and `+`/`-` keep them (a place inside ROM is still ROM).

The check runs on every instruction with a memory operand, against the resolved operand: loads, compares, `bit`, jumps and branches _read_; `sta`/`stx`/`sty` _write_; the read-modify-write group (`inc`/`dec`/`asl`/`lsr`/`rol`/`ror` on memory) does both - so `inc WSYNC` on a write-only register is reported, correctly, for the garbage read. Indexed forms are judged on their base; indirect forms on the pointer they name (the pointer is only ever read there - `sta (ptr),y` writes somewhere else). Immediates and the data directives (`.addr X`) are not accesses. The deliberate exception - the RAM-under-ROM probe that really does write to a ROM address - spells its intent: `sta .addr(OSROM, writable: 1)`.

## Run-time debugging

The `.rt*` directives emit no bytes: they become records in the sidecar `spasm -g` writes next to the artifact (`FILE.debug.json`), and an emulator loading it (the sfotty CLI with `-g`, the a8 core) fires each record when execution reaches its address - before the instruction there executes, once per execution, never perturbing the machine.

- `.rttrace items...` logs its items: strings verbatim, run-time numbers as `$hex` (`.str`/`.hex` of one formats it otherwise), run-time bytes as a hex block, run-time text quoted. Items print run together; a run-time value is always its own item, never `+`-joined to a string.
- `.rtassert cond[, items...]` logs when `cond` is 0 - its items, or without any an announcement derived from the condition's shape (`.rtassert .a == 5` reports "`.a` must be `5`, it is $2a") - and the host decides what a failure means (the sfotty CLI exits 2; `spasm test` fails the test).
- `.rtchannel "name"` tags the records that follow (`a:b` hierarchies; a `!` prefix pins them on); hosts enable by channel and file (`--traces=`, `--asserts=`).
- `.rtmark name [= expr]` is a capture point: when execution passes it the host stores `expr`'s value - `.rt::cycles` by default - and `name` is a run-time value reading it later. Passing again overwrites (a mark inside a loop measures the last pass); reading a mark never reached is a host error. `name` is an ordinary symbol: hygienic inside a macro, scoped by `.if` arms and loops like any definition.

```
	.rtmark start
	jsr sort
	.rtassert .rt::cycles - start < 5000, "sort took ", .str(.rt::cycles - start)

	.rtmark depth = .rt::s
	jsr routine
	.rtassert .rt::s == depth, "stack imbalance"
```

Run-time terms - the `.rt::` namespace, usable only in these directives: `.rt::a/x/y/s/p/pc` (`.a`/`.x`/`.y` for short), the flags `.rt::n/z/c/v/d/i/b`, the branch conditions `.rt::eq/ne/cs/cc/mi/pl/vs/vc`, the counters `.rt::cycles` (CPU cycles executed since reset - cycles the CPU was halted for DMA excluded: the routine's own work) and `.rt::clocks` (machine cycles elapsed, halts included: what a frame or scan-line budget is measured in - a8 only, the sfotty host has no DMA and errors), and memory:

- `.rt::byte(addr)` and `.rt::word(addr)` read one / two bytes, unsigned; `.rt::int(addr[, size])` and `.rt::uint(addr[, size])` read `size` bytes little-endian, signed / unsigned - the size defaults to the address's own (`size:`, a label's run, `.res 2`) and is required otherwise.
- `.rt::bytes(addr[, size])` and `.rt::text(addr[, size[, until: b]])` read a block - _run-time bytes_, not a number: as an item they print as a hex block / quoted text; they compare with `==`/`!=` against another block, a byte list (`== { 1, 2, 3 }`), or a string (encoded through the target encoding, as `.byte "..."` would be); `.crc32`/`.sum` of them are run-time integers; and a mark can hold them - `.rtmark before = .rt::bytes(buf, 64)` is a snapshot, `.rtassert .rt::bytes(buf, 64) == before` the "left untouched" check. Nothing else applies to them (no arithmetic, no ordering).

Any arithmetic, comparison, or logic over the numeric terms works; everything static folds at assembly time. Integers in the sidecar are guaranteed as signed 32-bit values; hosts may extend the range (spasm's own do, end to end), and values beyond it are host-defined. Each `.rttrace`/`.rtassert` continues across lines after the keyword and after a comma.

## Tests

A library can carry its own tests, next to the macros they exercise:

```
.library
.import "spasm/is" is

.export .macro take_byte v: is::byte
	lda #v
.endmacro

.test "take_byte rejects a word", static: 1
	.expect "must be a byte"
	take_byte 300
.endtest

.test "take_byte loads the byte"
	take_byte 42
	.rtassert .a == 42
.endtest
```

A `.test "name"` ... `.endtest` block is skipped by normal assembly (parsed, so syntax errors surface, and otherwise as if absent - nothing in it reaches an importer, though what it mentions counts as used for the unused-import/symbol/macro lints: a library's tests are its imports' legitimate users) and built by `spasm test`, one program per block: the body becomes a routine in its module - inside a `.group`, seeing everything the module's root scope sees - and a small host-specific wrapper calls it. Blocks live at a module's root, and a name may repeat across files but not within one.

A **static** test (`static: 1`) is assembled and laid out, nothing runs: it passes when its diagnostics are exactly the expected ones. `.expect "text"` stands right before the statement that must raise a diagnostic whose message contains `text` (a substring - quote the part that matters; before a block statement - an `.if`, a loop, a `.scope` - it covers everything up to the block's closer); consecutive `.expect`s stack, for a statement that raises several diagnostics; any other error fails the test, and so does an `.expect` nothing met. Warnings are shown but don't fail a test.

A file can share content between its tests with the other test-only root containers - all stripped by normal assembly exactly like `.test` blocks, all known at load time (none can come out of a macro):

- `.fixture` ... `.endfixture` holds fakes, buffers, and helper routines: in a test build it is an ordinary `.group` starting in `.code` (switch segments inside as needed, `.zeropage` included), pulled in by reference, so a test pays only for the fixtures it touches.
- `.setup` ... `.endsetup` and `.teardown` ... `.endteardown` are spliced before and after every test body in the file (the teardown before the routine's `rts`); a failure there fails the test like the body would.
- `.mock "spec", "./fake.spasm"` replaces a module for the test build: whatever `"spec"` resolves to - through library paths, the standard library, anything - is served by the fake for _every_ importer in the build, transitively, so a library's internal use of the module is mocked too. Macros, dictionaries, and constants are mocked alike, and a fake missing an export the code uses gets the ordinary error at the use site. The one exception: imports made _from the fake itself_ see the real module, so a partial mock imports it and re-exports what it keeps. `.mock "spec"` ... `.endmock` holds the fake inline - a module of its own, with its own imports and exports - and is the usual form. At the file's root a mock applies to every test in the file; directly inside a `.test` it applies to that test only and overrides a root mock of the same spec. A mock that nothing in the build imports is a warning.

```
.mock "atari/sio"
	.import "atari/sio" real          ; the real one
	.export SIOV = real::SIOV
	.export .macro read               ; the override
		lda #0
		clc
	.endmacro
.endmock

.fixture
	calls: .byte 0
.endfixture

.setup
	lda #0
	sta calls
.endsetup

.test "retries three times"
	jsr disk::read_sector
	.rtassert .rt::byte(calls) == 3
.endtest
```

A **runtime** test runs the built program in the host emulator (the sfotty CLI today; see [@sfotty-pie/cli](../cli/readme.md)). The host is not the target: the code under test assembles for _its_ target - the project's spasm.jsonc `target`, or `-t` - with that target's encoding, `.target::name`, and libraries (an atari library's tests see `atari/cio` and mock it), and the host only decides how the program is laid out and run (its own library prefix, `sfotty/...`, is visible to the build too). `.rtassert` is the assertion primitive: the test passes when the routine returns (`rts`) with every assertion holding, and fails on a failed assertion, a crash (an undefined opcode, an I/O access the host rejects), or running past its cycle budget - `--max-cycles` (default 10 million), or the block's own `cycles: N` (a decimal literal). After the name, `.test` takes keyword arguments only, in any order: `static:` and `cycles:`. Runtime tests may use `.expect` too - they are built like static ones first.

```sh
spasm test                              # every .spasm file under the current directory
spasm test lib/ src/move.spasm          # files and directories
spasm test --name "rejects"             # only tests whose name contains the text
spasm test --host-command ./sfotty      # the host (default: the installed @sfotty-pie/cli, else `sfotty` on PATH)
spasm test --max-cycles 100000          # the per-test cycle budget (default 10 million)
spasm test --json                       # one JSON report per line, for tools
```

Each file builds under the nearest `spasm.jsonc` above it (`target`, `encoding`, `libraryPaths`, `standardLibrary` - the same file the editor reads, so both see the same build), falling back to the sfotty target with the standard library. `-t`, `--encoding`, `--lib`, and `--no-std-lib` mean what they do for `spasm` and override the project's; `--lib` paths search ahead of the project's. Exit code `0` when every test passes, `1` otherwise, `2` for a usage error or an unusable `spasm.jsonc`.

The VSCode extension builds the open files' blocks the same way, statically, after its ordinary diagnostics - so a block's own errors and unmet `.expect`s show inline while you type - and lists every block in the Test Explorer, where a run spawns `spasm test --json` and maps each failure to its line.

## The multipass model

You normally don't need to think about the multipass engine, but it explains what converges, when errors are reported, and the one warning it can emit.

A 6502 program cannot be assembled in one linear pass: `lda foo` is 2 bytes if `foo` is in zero page and 3 if not, but `foo`'s address depends on the sizes of everything before it. Spasm iterates instead: each pass assembles everything against the values the previous pass produced, and assembly stops when a pass changes nothing - neither any symbol nor any output byte.

Two properties make this well-behaved:

- **Pessimistic, shrink-only sizing.** An operand whose value is unknown is sized at its largest (absolute); once the value is known it can only shrink (to zero page). Sizes never oscillate, and every intermediate state is a valid program.
- **Final-pass diagnostics.** Errors that depend on values still in flux (an undefined symbol that is really just a forward reference, a range check against an address that hasn't settled) would fire spuriously mid-iteration, so only the diagnostics of the final, converged pass are reported.
- **Diagnostics in bodies report at the call.** Anything raised inside a macro or expression-macro body - an undefined symbol, a range error, an encoding error, a body-text `.error` - is reported at the source-level call that reached it (one report per call), with the hops of a nested expansion as "While expanding"/"While applying" notes and the body site itself as the final "In the body of" note. A diagnostic about a _caller's argument_ (a spliced value) is already in the caller's text and stays there, with the hops noted. An `.error`/`.assert` with an anchor reports at the anchor.

If the pass cap is hit without convergence (rare - it requires pathological layouts), spasm emits a **warning** and the last pass's output, which is valid but may use larger encodings than necessary.

## Directive reference

| Directive                                                                                | Section                                                            |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `.byte values...`                                                                        | [Data and fill directives](#data-and-fill-directives)              |
| `.word values...`                                                                        | [Data and fill directives](#data-and-fill-directives)              |
| `.res count`                                                                             | [Data and fill directives](#data-and-fill-directives)              |
| `.fill count, value`                                                                     | [Data and fill directives](#data-and-fill-directives)              |
| `.org address`                                                                           | [Segments and output layout](#segments-and-output-layout)          |
| `.segment "NAME"`                                                                        | [Segments and output layout](#segments-and-output-layout)          |
| `.define_segment "NAME"[, addrspace: id]`                                                | [Segments and output layout](#segments-and-output-layout)          |
| `.code` `.rodata` `.data` `.bss` `.zeropage`                                             | [Segments and output layout](#segments-and-output-layout)          |
| `.emit "NAME"`                                                                           | [Segments and output layout](#segments-and-output-layout)          |
| `.emit_load "NAME"` / `.emplace_run "NAME"`                                              | [Segments and output layout](#segments-and-output-layout)          |
| `.emplace "NAME"`                                                                        | [Segments and output layout](#segments-and-output-layout)          |
| `.discard "NAME"`                                                                        | [Segments and output layout](#segments-and-output-layout)          |
| `.group` ... `.endgroup` / `.reference sym, ...`                                         | [Reference-driven layout: groups](#reference-driven-layout-groups) |
| `.segment_map dict` / `.import "m", segment_map: dict`                                   | [Segment maps](#segment-maps)                                      |
| `.ignore sym, ...`                                                                       | [Lints](#lints)                                                    |
| `.var name = expr` / `.set name = expr`                                                  | [Settable symbols](#settable-symbols)                              |
| `.if cond` / `.elseif cond` / `.else` / `.endif`                                         | [Conditional assembly](#conditional-assembly)                      |
| `.error message`                                                                         | [Conditional assembly](#conditional-assembly)                      |
| `.warning message`                                                                       | [Conditional assembly](#conditional-assembly)                      |
| `.import "spec"` / `.import "spec" name` / `.import "spec" { a, b }`                     | [Modules](#modules)                                                |
| `.export ...`                                                                            | [Modules](#modules)                                                |
| `{ a, b: c } = expr` (destructuring)                                                     | [Destructuring](#destructuring)                                    |
| `.library` / `.library name` (namespace module)                                          | [Modules](#modules)                                                |
| `.macro name params` ... `.endmacro`                                                     | [Macros](#macros)                                                  |
| `.out` (parameter marker)                                                                | [Macros](#macros)                                                  |
| `name: contract = default` (parameter contract)                                          | [Parameter contracts](#parameter-contracts)                        |
| `.scope NAME` ... `.endscope`                                                            | [Scopes](#scopes)                                                  |
| `.outer::name` (one scope level out; chains)                                             | [Scopes](#scopes)                                                  |
| `_` (argument: take the default / discard an `.out`)                                     | [Macros](#macros)                                                  |
| `name := expr, size: n, addrsize: n, ...` (attribute tail)                               | [Integers and addresses](#integers-and-addresses)                  |
| `.rttrace items...` / `.rtassert cond[, items...]`                                       | [Run-time debugging](#run-time-debugging)                          |
| `.rtchannel "name"` / `.rtmark name [= expr]`                                            | [Run-time debugging](#run-time-debugging)                          |
| `.fixture` ... `.endfixture` / `.setup` ... `.endsetup` / `.teardown` ... `.endteardown` | [Tests](#tests)                                                    |
| `.mock "spec", "replacement"` / `.mock "spec"` ... `.endmock`                            | [Tests](#tests)                                                    |
| `.test "name"[, static: 1][, cycles: N]` ... `.endtest` / `.expect "text"`               | [Tests](#tests)                                                    |

## Not yet implemented

Spasm's syntax is still evolving. Notable planned constructs that do **not** exist yet, so you aren't left wondering:

- The static `#if` family: conditionals decided once, before layout, that may alter program structure (gate imports, exports, and macro definitions - everything the iterative `.if` deliberately cannot).
- Backtick-quoted symbol names (for names that collide with `a`/`x`/`y` or aren't valid identifiers).
- Operand size assertions (`lda .word addr` to force absolute).
- Further segment attributes on `.define_segment` (`kind:`, `executable:`) and relocation (`.reloc`, `.startof`, `.endof`).
- Typed parameters (`name: <type> = default`) driving completion and checks.
- Named/aliased import forms (`.import "m": a, b`) and inline `.namespace` blocks.
- Target-specific string encodings (ATASCII, screen codes) - strings are UTF-8 passthrough for now.

The dotted-keyword vocabulary is reserved as a whole: spelling any `.word`-like token that isn't a current directive is an error, so future directives cannot collide with your symbols.
