.import "../public.s"
.import "../lib/boot-output.s"

sio = .import "../lib/sio.s"
cio = .import "../lib/cio.s"

LOAD_ADDRESS := $3600

output_atari_boot LOAD_ADDRESS, COLDSV, boot_continuation

.dbgchannel "boot"

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; OS equates
COLDSV := $E477

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

.segment "BOOT_PARAMS"

.res 3 ; Reserve 3 bytes for Atari DOS compatibility

boot_drive:            .byte 0 ; Drive number to boot from ($31 for D1)
link_mask:             .byte 0 ; Mask for the link high byte in a sector ($03 for AtariDOS, $FF for MyDOS)
has_dos:               .byte 0 ; 0: no DOS, 1: DOS with 128-byte sectors, 2: DOS with 256-byte sectors
dos_file_first_sector: .word 0 ; First sector of the DOS image
sector_link_offset:    .byte 0 ; Offset of the next sector link in a sector (125 or 252)

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

chunk_address = ptr1
end_address   = ptr2
buffer_offset = tmp1

.bss

buffer:     .res 256 ; Sector buffer

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

.code

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; The boot continuation entry
boot_continuation:
	; Save the stack pointer
	tsx
	stx sp_save

	; Check if DOS is present
	lda has_dos
	beq no_dos
	jmp load_dos

no_dos:
	println "Error: No DOS"
:	jmp :-

; Read one byte from the DOS image
read_byte:
	ldx sector_link_offset
	lda buffer_offset
	cmp buffer+2,x
	bne :+
	jsr fill_buffer
	bcs return
:	tax
	lda buffer,x
	inc buffer_offset
	clc
return:
	rts

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Buffer is empty, read the next sector. The link at the end of the buffer is
; in on-disk order: the byte at the link offset holds the file number (masked
; off) and the high bits, the next byte the low bits.
fill_buffer:
	lda buffer,x
	and link_mask
	sta sio::DAUX2
	lda buffer+1,x
	sta sio::DAUX1
	ora sio::DAUX2
	bne :+

	; End of file if both link bytes are zero
	sec
	rts

	; Set drive and unit number
:	lda boot_drive
	sta sio::DDEVIC
	lda #1
	sta sio::DUNIT

	; Set command
	lda #sio::Command::READ
	sta sio::DCOMND

	; Set I/O direction
	lda #sio::Direction::DEVICE_TO_COMPUTER
	sta sio::DSTATS

	; Set buffer address
	lda #<buffer
	sta sio::DBUFLO
	lda #>buffer
	sta sio::DBUFHI

	; Set byte count
	lda sector_link_offset
	clc
	adc #3
	sta sio::DBYTLO
	lda #0
	asl a ; Get carry into A
	sta sio::DBYTHI

	; Do read
	jsr JSIO
	.dbgtrace "read sector ", .dpeek(sio::DAUX1), " Y=", y
	.dbgtrace .dump(buffer, 128)
	bmi boot_error

	lda #0
	sta buffer_offset
	clc
	rts

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Read a word from the DOS image
; out:
;    XA: word read from the DOS image
;    C: set if end of file
read_word:
	jsr read_byte
	bcc :+
	rts
:	pha
	jsr read_byte
	bcs boot_error
	tax
	pla
	rts

boot_error:
	; No DOS, return with boot error
	ldx sp_save
	txs
	sec
rts_addr:
	rts


load_dos:
	; Initialize public variable area
	lda #0
	ldx #DOSLOAD - DOSPUB - 1
:	sta DOSPUB,x
	dex
	bpl :-

	; Set JSIO
	lda #$4C ; JMP absolute
	sta JSIO
	lda #<sio::SIOV
	sta JSIO + 1
	lda #>sio::SIOV
	sta JSIO + 2

	; Set CURDRV
	lda boot_drive
	sec
	sbc #$30
	sta CURDRV

	; Set drive info for the current drive
	tax
	lda has_dos
	sta DRIVES,x

	; Initialize RUNAD and INITAD to point to the RTS address
	lda #<rts_addr
	sta RUNAD
	lda #>rts_addr
	sta RUNAD+1

	; Prime the buffer as a fake previous sector whose link points at the
	; DOS file's first sector, in on-disk order: high byte (plus file no on
	; real sectors) first, low byte second. The zero length makes the first
	; read_byte fill the buffer immediately.
	ldx sector_link_offset
	lda dos_file_first_sector+1
	sta buffer,x
	lda dos_file_first_sector
	sta buffer+1,x
	lda #0
	sta buffer_offset
	sta buffer+2,x

	; Check $FFFF header
	jsr read_word
	.dbgtrace "read_word: ", a+x<<8, " C=", .cpu::c
	bcs boot_error
	cmp #$FF
	bne boot_error
	cpx #$FF
	bne boot_error

	; Read load address
read_load_address:
	; Reset INITAD
	lda #<rts_addr
	sta INITAD
	lda #>rts_addr
	sta INITAD+1


:	.dbgtrace "Reading load address"
	jsr read_word
	bcs eof
	cmp #$FF
	bne :+
	cpx #$FF
	beq :-
:	sta chunk_address
	stx chunk_address+1

	; Read end address
	.dbgtrace "Reading end address"
	jsr read_word
	bcs boot_error
	sta end_address
	stx end_address+1

	; Did we pass the end address?
check_read_address:
	lda end_address
	cmp chunk_address
	lda end_address+1
	sbc chunk_address+1
	bcc chunk_done

	; Read the chunk
read_chunk:
	jsr read_byte
	bcc @no_error
	rts
@no_error:
	ldy #0
	sta (chunk_address),y
	inc chunk_address
	bne check_read_address
	inc chunk_address+1
	jmp check_read_address

chunk_done:
	jsr jump_to_initad
	jmp read_load_address

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

eof:
	jmp (RUNAD) ; Jump to the RUNAD vector

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

jump_to_initad:
	jmp (INITAD) ; Jump to the INITAD vector

.macro crash
	.byte 2
.endmacro

.macro println msg, rodata = "RODATA"
	ldx #0
	lda #cio::Command::PUTREC
	sta cio::ICCOM
	lda #<msg_addr
	sta cio::ICBAL
	lda #>msg_addr
	sta cio::ICBAH
	lda #$FF
	sta cio::ICBLL
	sta cio::ICBLH
	jsr cio::CIOV

	current_segment = .segment()
	.segment rodata
		msg_addr: .byte msg, $9B
	.segment current_segment
.endmacro
