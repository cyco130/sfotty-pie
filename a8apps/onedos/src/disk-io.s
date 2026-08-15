.import "./public.s"
sio = .import "./lib/sio.s"
cio = .import "./lib/cio.s"

.import "./enter-exit.s"

.dbgchannel "!diskio"

.code

; Detect the sector size and file system type of the drive specified in cio::ICDNOZ.
.export detect_drive:
	ldx cio::ICDNOZ
	lda DRIVES,x
	beq @do_detect
	rts

@do_detect:
	; TODO: We're assuming Atari DOS File System on a single density.
	.dbgtrace "TODO: Detect drive ", x
	lda #1
	sta DRIVES,x
	rts

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Write a sector
;
; in:
;   XA -> buffer address
;   cio::ICDNOZ -> drive number (1-15)
;   cio::ICSPRZ -> sector number (1-65535)
.export write_sector:
	sec
	.dbgassert .cpu::cs
	bcs do_io

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Read a sector
;
; in:
;   XA -> buffer address
;   cio::ICDNOZ -> drive number (1-15)
;   cio::ICSPRZ -> sector number (1-65535)
;
.export read_sector:
	.dbgtrace "read_sector into ", .cpu::a + .cpu::x * 256, " from drive ", .peek(cio::ICDNOZ), " sector ", .dpeek(cio::ICSPRZ)
	clc
	.if * != do_io
		.error "read_sector fall through broken"
	.endif
	; Fall through to do_io

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Perform a write or read sector operation
;
; in:
;   C -> 0 for read, 1 for write
;   XA -> buffer address
;   cio::ICDNOZ -> drive number (1-15)
;   cio::ICSPRZ -> sector number (1-65535)
;
do_io:
	.dbgtrace "do_io ", .cpu::c, " ", .cpu::a + .cpu::x * 256
	php
	pha
	txa
	pha
	jsr detect_drive
	pla
	tax
	pla
	plp
	sta sio::DBUFLO
	stx sio::DBUFHI
	bcs @write

	lda #sio::Command::READ
	ldx #sio::Direction::DEVICE_TO_COMPUTER
	.dbgassert .cpu::cc
	bcc @perform_io

@write:
	lda WRTCMD
	ldx #sio::Direction::COMPUTER_TO_DEVICE

@perform_io:
	sta sio::DCOMND
	sta sio::DSTATS
	lda #sio::Device::D1
	sta sio::DDEVIC
	ldx cio::ICDNOZ
	stx sio::DUNIT

	lda DRIVES,x

	ldx cio::ICSPRZ
	stx sio::DAUX1
	ldy cio::ICSPRZ + 1
	sty sio::DAUX2
	bne @store_buffer_size
	cpx #4 ; First 3 sectors of double density disks are still 128
	bcs @store_buffer_size
	lda #1

@store_buffer_size:
	lsr a
	sta sio::DBYTHI
	lda #0
	ror a
	sta sio::DBYTLO

	lda #7 ; Timeout value used by the OS itself
	sta sio::DTIMLO

	.dbgtrace \
		"JSIO ", \
		"device: ", .peek(sio::DDEVIC), \
		", unit: ", .peek(sio::DUNIT), \
		", cmd: ", .peek(sio::DCOMND), \
		", sector: ", .dpeek(sio::DAUX1), \
		", buffer: ", .dpeek(sio::DBUFLO)
	jsr JSIO
	bmi @error
	rts

@error:
	jmp error_in_y

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Read a sector into a buffer
;
; in:
;   cio::ICDNOZ -> drive number (1-15)
;   cio::ICSPRZ -> sector number (1-65535)
;
.export read_sector_buffered:
	lda cio::ICDNOZ
	cmp buffer_status
	bne @not_in_buffer
	lda cio::ICSPRZ
	cmp buffered_sector
	bne @not_in_buffer
	lda cio::ICSPRZ + 1
	cmp buffered_sector + 1
	beq @in_buffer

@not_in_buffer:
	.dbgtrace "Unbuffered read_sector ", .dpeek(cio::ICSPRZ), " from drive ", .peek(cio::ICDNOZ)
	lda #<buffer
	ldx #>buffer
	jsr read_sector
	lda cio::ICDNOZ
	sta buffer_status
	lda cio::ICSPRZ
	sta buffered_sector
	lda cio::ICSPRZ + 1
	sta buffered_sector + 1

@in_buffer:
	lda #<buffer
	ldx #>buffer
	rts

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

.bss

buffer_status:
	.res 1 ; 0 = buffer is empty, low nibble = drive number, high bit = dirty flag

buffered_sector:
	.res 2

buffer:
	.res 128 ; TODO: Other densities and multiple buffers
