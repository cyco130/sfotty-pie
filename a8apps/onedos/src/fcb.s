
.bss

; File Control Blocks
.export base

base:
	.res 8 * 16

.export status := base + 0, size: 1
.export spec   := base + 1, size: 11
