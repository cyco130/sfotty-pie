// Text-to-bytes encoding for `.encode(str, encoding?)`.
//
// The "atari" codec accepts the same input as spift's text codec and the a8
// paste codec: ATASCII glyphs, "~" toggling inverse video, and "{ddd}" /
// "{$hh}" byte escapes, with the "{!...}" variant accepted and the "!"
// ignored (it tells the paste path to skip its ESC prefix, which assembled
// data has no use for). An escape names its byte outright - inverse state
// included - so it leaves the "~" state alone. Line endings (LF, CR, CRLF)
// become the ATASCII EOL ($9B). Strictness is the assembler's: a "~" left
// open at a line ending or at the end of the string is an error, as is a
// character with no ATASCII code or a malformed "{" - no "?" substitution.
//
// "antic" is the same input rendered in ANTIC screen codes: every byte of
// the ATASCII stream (escapes and the EOL included) maps through the screen
// transform, inverse bit preserved.
//
// The glyph table mirrors spift's text.ts (the ATASCII source of truth);
// a8's debug-info.ts carries the same table for hexdumps.

export const ENCODINGS = ["utf8", "atari", "antic"] as const;
export type Encoding = (typeof ENCODINGS)[number];

export function isEncoding(name: string): name is Encoding {
	return (ENCODINGS as readonly string[]).includes(name);
}

/** Glyph per ATASCII code $00-$7F. The high half is these, inverse. */
const GLYPHS =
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

const CODE_OF = new Map<string, number>(
	[...GLYPHS].map((glyph, code) => [glyph, code]),
);

const EOL = 0x9b;

export interface EncodeResult {
	bytes: number[];
	errors: string[];
}

/** Encode host text to bytes in the named encoding. */
export function encodeText(text: string, encoding: Encoding): EncodeResult {
	if (encoding === "utf8") {
		return { bytes: [...new TextEncoder().encode(text)], errors: [] };
	}

	const bytes: number[] = [];
	const errors: string[] = [];
	let inverse = 0;
	for (let i = 0; i < text.length; i++) {
		const char = text[i]!;
		if (char === "\r" || char === "\n") {
			// CRLF is one ending, not two.
			if (char === "\r" && text[i + 1] === "\n") i++;
			if (inverse !== 0) {
				errors.push(
					'"~" opens inverse video and the line ending closes it - close it with "~"',
				);
				inverse = 0;
			}
			bytes.push(EOL);
			continue;
		}
		if (char === "~") {
			inverse ^= 0x80;
			continue;
		}
		if (char === "{") {
			const escape = readEscape(text, i);
			if (escape !== undefined) {
				bytes.push(escape.byte);
				i = escape.end;
				continue;
			}
			errors.push('"{" is not the start of a "{ddd}" or "{$hh}" escape');
			continue;
		}
		const code = CODE_OF.get(char);
		if (code === undefined) {
			errors.push(`"${char}" has no ATASCII character`);
			continue;
		}
		bytes.push(code | inverse);
	}
	if (inverse !== 0) {
		errors.push('"~" opens inverse video and is never closed');
	}

	if (encoding === "antic") {
		// ATASCII -> screen code: $00-$1F up to $40-$5F, $20-$5F down to
		// $00-$3F, $60-$7F unchanged; the inverse bit rides along.
		for (let i = 0; i < bytes.length; i++) {
			const low = bytes[i]! & 0x7f;
			const screen = low < 0x20 ? low + 0x40 : low < 0x60 ? low - 0x20 : low;
			bytes[i] = screen | (bytes[i]! & 0x80);
		}
	}

	return { bytes, errors };
}

/** Reads "{ddd}", "{$hh}", or either with a "!" after the brace. */
function readEscape(
	text: string,
	start: number,
): { byte: number; end: number } | undefined {
	const close = text.indexOf("}", start);
	if (close === -1) return undefined;
	let body = text.slice(start + 1, close);
	if (body.startsWith("!")) body = body.slice(1);
	const value = /^\$([0-9a-f]{1,2})$/i.test(body)
		? Number.parseInt(body.slice(1), 16)
		: /^\d{1,3}$/.test(body)
			? Number.parseInt(body, 10)
			: undefined;
	if (value === undefined || value > 255) return undefined;
	return { byte: value, end: close };
}
