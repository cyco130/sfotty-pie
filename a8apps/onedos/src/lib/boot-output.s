.export .macro output_atari_boot load_address, init, run
	.define_segment "BOOT_PARAMS"
	.define_segment "CODE"
	.define_segment "RODATA"
	.define_segment "DATA"
	.define_segment "BSS"

	; A boot image is always the standard three sectors: the header tells the
	; OS how many to read and the pad below makes the image that long, so the
	; two are one definition rather than two numbers that can disagree.
	; Overrunning it is caught by the pad going negative.
	BOOT_SECTORS = 3

	.segment "OUTPUT"

	.org load_address
		; Disk boot header
		.byte 0            ; flags
		.byte BOOT_SECTORS ; number of boot sectors
		.addr load_address ; load address
		.addr init         ; init address (goes to DOSINI)

		jmp run
		.emit "BOOT_PARAMS"

		.emit "CODE"
		.emit "RODATA"
		.emit "DATA"
	load_end:

		; Pad the image out to the full three sectors
		.res .integer(load_address) + BOOT_SECTORS * 128 - .integer(*)

	.org load_end
		.emplace "BSS"

.endmacro
