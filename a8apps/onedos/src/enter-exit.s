.import "./public.s"
.import "./lib/error.s"
cio = .import "./lib/cio.s"

.export enter_cio

.code

enter_cio:
	tsx
	inx
	inx
	stx sp_save
	ldy #Error::INVALID_DEVICE_NO
	sty cio::ICSTAZ
	rts

.export error_bad_disk: ; 173
	inc cio::ICSTAZ
; --------: 172
	inc cio::ICSTAZ
.export error_invalid_point: ; 171
	inc cio::ICSTAZ
.export error_file_not_found: ; 170
	inc cio::ICSTAZ
.export error_directory_full: ; 169
	inc cio::ICSTAZ
.export error_invalid_command: ; 168
	inc cio::ICSTAZ
.export error_permission_denied: ; 167
	inc cio::ICSTAZ
.export error_invalid_point_length: ; 166
	inc cio::ICSTAZ
.export error_invalid_file_name: ; 165
	inc cio::ICSTAZ
.export error_file_no_mismatch: ; 164
	inc cio::ICSTAZ
.export error_fatal_io: ; 163
	inc cio::ICSTAZ
.export error_disk_full: ; 162
	inc cio::ICSTAZ
.export error_too_many_open_files: ; 161
	inc cio::ICSTAZ
.export error_invalid_device_no: ; 160
	ldx sp_save
	txs
	ldy cio::ICSTAZ
	rts

.export error_in_y:
	sty cio::ICSTAZ
	jmp error_invalid_device_no
