.import "../lib/error.s"
.import "./constants.s"
.import "../fcb.s"
cio = .import "../lib/cio.s"
.import "../disk-io.s"

.code

.export read:
	lda cio::ICAX1Z
	cmp #cio::OpenMode::READ_DIRECTORY
	beq read_dir

	ldy #Error::FNCNOT
	rts

read_dir:
	; Did we reach the end of the line buffer?
	ldy cio::ICAX6,x
	cpy #20
	beq @load_next_line_buffer

	; Do we own the line buffer?
	ldx line_buffer_owner
	cpx cio::ICDNOZ
	beq @buffer_ours
	jsr refill_line_buffer
	ldx cio::ICDNOZ
	ldy cio::ICAX6,x
@buffer_ours:

	; Return the next byte from the line buffer
	lda line_buffer,y
	ldy #Error::SUCCESS
	rts

@load_next_line_buffer:
	.byte 2

refill_line_buffer:
	lda cio::ICAX3,x
	sta cio::ICSPRZ
	lda cio::ICAX4,x
	sta cio::ICSPRZ + 1
	jsr read_sector_buffered
	lda cio::ICIDNO
	sta line_buffer_owner
	rts

.bss

line_buffer_owner:
	.res 1

line_buffer:
	.res 20
