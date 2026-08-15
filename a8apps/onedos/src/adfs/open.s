.import "../public.s"
.import "../lib/error.s"
cio = .import "../lib/cio.s"
.import "./constants.s"

.import "../enter-exit.s"
.import "../disk-io.s"
fcb = .import "../fcb.s"

.export open

.dbgchannel "!adfs:open"

.code

open:
	.dbgtrace "ADFS: OPEN #", .peek(cio::ICIDNO), ",", .peek(cio::ICAX1Z), ",", .peek(cio::ICAX2Z), "\n", .dump(.dpeek(cio::ICBALZ), 64)
	jsr enter_cio

	; Only allow read directory
	lda cio::ICAX1Z
	cmp #cio::OpenMode::READ_DIRECTORY
	beq open_directory

	; Not implemented
	ldy #Error::FNCNOT
	rts

open_directory:
	; Required state:
	;   File specification: 11 bytes (FCB)
	;   Current directory sector: 2 bytes (ICAX3/ICAX4)
	;   Offset in current directory sector: 1 byte (ICAX5)
	;   Offset in line buffer: 1 byte (ICAX6)
	jsr parse_drive_number_and_expand_file_name
	; TODO: Recurse into subdirectories if needed

	; Mark FCB as open
	ldx cio::ICIDNO
	lda #$80
	sta fcb::status,x

	; Store initial sector number and clear offsets
	lda #<ROOT_DIRECTORY_FIRST_SECTOR
	sta cio::ICAX3,x
	lda #>ROOT_DIRECTORY_FIRST_SECTOR
	sta cio::ICAX4,x
	lda #0
	sta cio::ICAX5,x
	sta cio::ICAX6,x

	; Copy file specification to FCB
	.dbgassert a = 0
	tay
@copy_fcb:
	lda file_name,y
	sta fcb::spec,x
	inx
	iny
	cpy #11
	bne @copy_fcb
	.dbgtrace "FCB:\n", .dump(fcb::base + .peek(cio::ICIDNO), 16)

	; Return success
	ldy #Error::SUCCESS
	rts

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Parse drive number and expand file name
;
; in:
;   (cio::ICBALZ) <- Pointer to file name string
;   cio::ICDNOZ   <- Drive number as parsed by CIO (0-9 on 400/800, 1-9 on XL/XE, 1 being the default)
;
; success:
;   cio::ICDNOZ     <- (on success) Drive number (0-15)
;   file_name       <- Expanded file name (11 bytes, name and extension padded with spaces)
;   (cio::ICBALZ),y <- Pointer to next character in file name string
;
; failure:
;   INVALID_DEVICE_NO
;   INVALID_FILE_NAME
;
.export parse_drive_number_and_expand_file_name:
	ldy #1 ; Point past the initial 'D'
	lda (cio::ICBALZ),y
	cmp #':'
	bne @parse_drive
	dey
	lda #0
	.dbgassert .cpu::eq
	beq @skip_colon ; Always taken

	; Parse drive number
@parse_drive:
	sec
	sbc #'0'
	cmp #10
	bcc @skip_colon

	sbc #'A' - '0' - 1
	bcc @invalid_drive
	beq @invalid_drive
	cmp #16
	bcc @skip_colon

@invalid_drive:
	.dbgtrace "Invalid drive: ", .dump(.dpeek(cio::ICBALZ), 64)
	jmp error_invalid_device_no

@skip_colon:
	cmp #0
	bne @not_current_drive
	lda CURDRV
@not_current_drive:
	sta cio::ICDNOZ
	iny
	lda (cio::ICBALZ),y
	cmp #':'
	bne @invalid_drive

	iny
	.dbgtrace "Parsed drive number: ", .peek(cio::ICDNOZ)
	.dbgassert .peek(cio::ICDNOZ) < 16 && .peek(cio::ICDNOZ) > 0, "Parsed drive number is out of range"
	; Fall through to expand file name

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Expand file name
;
; in:
;   (cio::ICBALZ),y <- Pointer to file name string
;
; success:
;   file_name       <- Expanded file name (11 bytes, name and extension padded with spaces)
;   (cio::ICBALZ),y <- Pointer to next character in file name string
;
; failure:
;   INVALID_FILE_NAME
;
.export expand_file_name:
	; Clear file name buffer
	lda #' '
	ldx #11
@clear_loop:
	sta file_name,x
	dex
	bpl @clear_loop

	; Prepare to parse file name
	inx
	lda #8
	sta part_length
	dey

@check_next_char:
	iny
	cpy #64
	beq @invalid_file_name
	lda (cio::ICBALZ),y

	cmp #'.'
	beq @part_done

	cmp #'_'
	beq @ok

	cmp #'?'
	beq @ok

	cmp #'*'
	beq @expand_star

	cmp #'@'
	bcc @not_letter
	cmp #'Z' + 1
	bcc @ok

@not_letter:
	cmp #'0'
	bcc @all_done
	cmp #'9' + 1
	bcs @all_done

@ok:
	cpx part_length
	beq @check_next_char
	sta file_name,x
	inx
	.dbgassert .cpu::ne
	bne @check_next_char ; Always taken

@part_done:
	lda part_length
	cmp #3
	beq @all_done
	ldx #8
	lda #3
	sta part_length
	.dbgassert .cpu::ne
	bne @check_next_char ; Always taken

@expand_star:
	cpx part_length
	beq @check_next_char
	lda #'?'
	sta file_name,x
	inx
	.dbgassert .cpu::ne
	bne @expand_star ; Always taken

@all_done:
	cpx #0
	beq @invalid_file_name
	.dbgtrace "Expanded file name: ", .dump(file_name, 11)
	rts

@invalid_file_name:
	.dbgtrace "Invalid file name:\n", .dump(.dpeek(cio::ICBALZ), 64)
	.dbgtrace "Parsed:\n", .dump(file_name, 11)
	jmp error_invalid_file_name

; ;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;
;
; is_path_separator:
; 	cmp #'/'
; 	beq @end
; 	cmp #':'
; 	beq @end
; 	cmp #'>'
; @end:
; 	rts

.bss
	file_name: .res 11
	part_length: .res 1
