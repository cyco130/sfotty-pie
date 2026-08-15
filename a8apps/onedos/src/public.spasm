;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Zeropage temporaries

.export DSKFMS := $018, size: 2 ; (DSKFMS DOS File Management System pointer)
.export DSKUTL := $01A, size: 2 ; (DSKUTL DOS utility pointer)

; FMSZPG, 7 bytes
.export ptr1 := $43, size: 2
.export ptr2 := $45, size: 2
.export tmp1 := $47, size: 1
.export tmp2 := $48, size: 1

.export sp_save := $49

;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;

; Page 2 locations

.export RUNAD  := $02E0, size: 2 ; Executable run address
.export INITAD := $02E2, size: 2 ; Executable init address

.export DOSPUB  := $0700, size: $20 ; Public variable area (see below)
.export DOSLOAD := DOSPUB + $20, size: 2     ; DOS load address (start of DOS code)

; Page 7 locations
.export MDOSCODE := $0700 ; (Possibly masqueraded) DOS code
.export MDOSVER  := $0701 ; (Possibly masqueraded) DOS version
.export DOSCODE  := $0702 ; Real DOS code
.export DOSVER   := $0703 ; Real DOS version

.export WRTCMD   := $0704 ; Write command to turn verify on/off

.export CURDRV   := $070B           ; Current drive number 1-15, initialized by boot loader
.export JSIO     := $070C, size: 3  ; Jump to serial I/O entry point, initialized by boot loader

.export DRIVES   := $0710, size: 16 ; Drive table, 0: unknown, 1: 128, 2: 256, high bit set: SpartaDOS FS
