; User configuration values

.export MAX_DRIVES               = 15 ; Maximum number of drives supported, 1 to 15
.export ALWAYS_USE_DRIVE_LETTERS = 0  ; Always use drive letters even if MAX_DRIVES <= 9

.export PATH_SEPARATOR_COLON     = 1 ; Use colon (:) as path separator
.export PATH_SEPARATOR_GT        = 1 ; Use greater-than (>) as path separator
.export PATH_SEPARATOR_SLASH     = 1 ; Use slash (/) as path separator
.export PATH_SEPARATOR_BACKSLASH = 1 ; Use backslash (\) as path separator

; Derived configuration values

.export USE_DRIVE_LETTERS = ALWAYS_USE_DRIVE_LETTERS || MAX_DRIVES >= 10

; Sanity checks

.if MAX_DRIVES < 1 || MAX_DRIVES > 15
	.error "MAX_DRIVES must be between 1 and 15", MAX_DRIVES
.endif

.if !PATH_SEPARATOR_COLON && !PATH_SEPARATOR_GT && !PATH_SEPARATOR_SLASH && !PATH_SEPARATOR_BACKSLASH
	.error "At least one path separator must be enabled", PATH_SEPARATOR_COLON
.endif
