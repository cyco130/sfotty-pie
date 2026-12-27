import { expect, test } from "vitest";
import { DECODE, ReadOptions, Sfotty } from "@sfotty-pie/sfotty";
import { makeAtr } from "./atr-fixture.ts";
import { AtrImage } from "./atr.ts";
import { DiskDrive } from "./disk-drive.ts";
import { Atari } from "./machine.ts";
import { recognizableOs } from "./os-fixture.ts";
import { createSioHandler, SIOV } from "./sio.ts";

const DSTATS = 0x0303;

function makeMachine(model: "800" | "800XL" | "130XE" = "800") {
	// On the 800, BASIC goes through cartridge image sniffing: give the dummy
	// ROM a valid $A000 cart trailer (init address $A000, start unused).
	const basic = new Uint8Array(8192);
	basic[8191] = 0xa0;

	return new Atari({
		xl: model !== "800",
		...(model === "130XE" && { xeBankCount: 4, separateAnticAccess: true }),
		os: recognizableOs(model === "800" ? 10240 : 16384),
		basic,
	});
}

function setup(disk?: AtrImage) {
	const machine = makeMachine();
	const cpu = new Sfotty(machine.mmu, { withoutUndocumented: false });
	const drive = new DiskDrive(1);
	drive.disk = disk;
	const handler = createSioHandler({
		machine,
		cpu,
		devices: () => [drive],
	});
	return { machine, cpu, handler };
}

function setDcb(
	machine: Atari,
	dcb: {
		device?: number;
		unit?: number;
		command: number;
		buffer: number;
		byteCount: number;
		aux?: number;
	},
) {
	machine.mmu.write(0x0300, dcb.device ?? 0x31, ReadOptions.NONE);
	machine.mmu.write(0x0301, dcb.unit ?? 1, ReadOptions.NONE);
	machine.mmu.write(0x0302, dcb.command, ReadOptions.NONE);
	machine.mmu.write(0x0304, dcb.buffer & 0xff, ReadOptions.NONE);
	machine.mmu.write(0x0305, dcb.buffer >> 8, ReadOptions.NONE);
	machine.mmu.write(0x0308, dcb.byteCount & 0xff, ReadOptions.NONE);
	machine.mmu.write(0x0309, dcb.byteCount >> 8, ReadOptions.NONE);
	machine.mmu.write(0x030a, (dcb.aux ?? 0) & 0xff, ReadOptions.NONE);
	machine.mmu.write(0x030b, (dcb.aux ?? 0) >> 8, ReadOptions.NONE);
}

test("read sector fills the buffer and reports success", () => {
	const { machine, cpu, handler } = setup(new AtrImage(makeAtr(128, 4)));
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 2 });

	expect(handler(SIOV)).toBe(0x60); // RTS
	expect(machine.mmu.read(0x2000, ReadOptions.NONE)).toBe(2);
	expect(machine.mmu.read(0x207f, ReadOptions.NONE)).toBe(2);
	expect(machine.mmu.read(DSTATS, ReadOptions.NONE)).toBe(0x01);
	expect(cpu.Y).toBe(0x01);
	expect(cpu.nFlag).toBe(false);
});

test("an empty drive and a non-disk device time out", () => {
	const { machine, cpu, handler } = setup(new AtrImage(makeAtr(128, 4)));

	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, unit: 2 });
	expect(handler(SIOV)).toBe(0x60);
	expect(cpu.Y).toBe(0x8a);
	expect(cpu.nFlag).toBe(true);

	setDcb(machine, {
		command: 0x52,
		buffer: 0x2000,
		byteCount: 128,
		device: 0x40, // printer
	});
	handler(SIOV);
	expect(cpu.Y).toBe(0x8a);
});

test("out-of-range reads and writes report a device error", () => {
	const { machine, cpu, handler } = setup(new AtrImage(makeAtr(128, 4)));

	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 5 });
	handler(SIOV);
	expect(cpu.Y).toBe(0x90);

	setDcb(machine, { command: 0x57, buffer: 0x2000, byteCount: 128, aux: 5 });
	handler(SIOV);
	expect(cpu.Y).toBe(0x90);
});

test("write sector stores bytes that read back", () => {
	const disk = new AtrImage(makeAtr(128, 4));
	const { machine, cpu, handler } = setup(disk);

	for (let i = 0; i < 128; i++) {
		machine.mmu.write(0x2000 + i, (i + 1) & 0xff, ReadOptions.NONE);
	}
	setDcb(machine, { command: 0x57, buffer: 0x2000, byteCount: 128, aux: 2 });

	expect(handler(SIOV)).toBe(0x60); // RTS
	expect(cpu.Y).toBe(0x01);

	const stored = disk.readSector(2)!;
	expect(stored[0]).toBe(1);
	expect(stored[127]).toBe(128 & 0xff);
	// A neighboring sector is untouched.
	expect(disk.readSector(3)![0]).toBe(3);
});

test("writes to a write-protected disk report a device error", () => {
	const disk = new AtrImage(makeAtr(128, 4), { writeProtected: true });
	const { machine, cpu, handler } = setup(disk);

	machine.mmu.write(0x2000, 0xff, ReadOptions.NONE);
	setDcb(machine, { command: 0x57, buffer: 0x2000, byteCount: 128, aux: 2 });
	handler(SIOV);

	expect(cpu.Y).toBe(0x90);
	expect(disk.readSector(2)![0]).toBe(2); // unchanged
});

test("the status command reports density and write protection", () => {
	// A writable single-density disk: neither bit.
	const single = setup(new AtrImage(makeAtr(128, 4)));
	setDcb(single.machine, { command: 0x53, buffer: 0x02ea, byteCount: 4 });
	single.handler(SIOV);
	expect(single.machine.mmu.read(0x02ea, ReadOptions.NONE)).toBe(0x00);

	// Double density sets the density bit.
	const double = setup(new AtrImage(makeAtr(256, 4)));
	setDcb(double.machine, { command: 0x53, buffer: 0x02ea, byteCount: 4 });
	double.handler(SIOV);
	expect(double.machine.mmu.read(0x02ea, ReadOptions.NONE)).toBe(0x20);

	// A protected disk sets the write-protect bit.
	const locked = setup(new AtrImage(makeAtr(128, 4), { writeProtected: true }));
	setDcb(locked.machine, { command: 0x53, buffer: 0x02ea, byteCount: 4 });
	locked.handler(SIOV);
	expect(locked.machine.mmu.read(0x02ea, ReadOptions.NONE)).toBe(0x08);
});

test("the trap fires on a real JSR through SIOV", () => {
	const { machine, cpu, handler } = setup(new AtrImage(makeAtr(128, 4)));
	machine.interceptExecute(SIOV, handler);
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 3 });

	// JSR SIOV
	machine.mmu.write(0x0600, 0x20, ReadOptions.NONE);
	machine.mmu.write(0x0601, SIOV & 0xff, ReadOptions.NONE);
	machine.mmu.write(0x0602, SIOV >> 8, ReadOptions.NONE);

	cpu.reset(true);
	for (let i = 0; i < 20 && cpu.state !== DECODE; i++) cpu.cycle();
	cpu.PC = 0x0600;
	cpu.S = 0xfd;
	for (let i = 0; i < 60 && cpu.PC !== 0x0603; i++) cpu.cycle();

	expect(cpu.PC).toBe(0x0603);
	expect(cpu.Y).toBe(0x01);
	expect(machine.mmu.read(0x2000, ReadOptions.NONE)).toBe(3);
});

test("the built-in trap only fires while the OS ROM is mapped", () => {
	// The machine's own wiring this time (not a handler registered by the
	// test): a committed fetch at SIOV with the ROM mapped is substituted
	// with an RTS by the built-in SIO trap.
	const machine = makeMachine("800XL");
	machine.insertDisk(new AtrImage(makeAtr(128, 4)));
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 2 });
	expect(machine.mmu.read(SIOV, ReadOptions.SYNC)).toBe(0x60);

	// Bank the OS ROM out (PBCTL selects the DDR, all outputs, then the data
	// register with bit 0 clear) and plant a byte in the RAM underneath.
	machine.mmu.write(0xd303, 0x00, ReadOptions.NONE);
	machine.mmu.write(0xd301, 0xff, ReadOptions.NONE);
	machine.mmu.write(0xd303, 0x04, ReadOptions.NONE);
	machine.mmu.write(0xd301, 0xfe, ReadOptions.NONE);
	machine.mmu.write(SIOV, 0x42, ReadOptions.NONE);

	// Turbo Basic XL keeps its interpreter under the OS: with the ROM banked
	// out, the fetch must fall through to the program's own code.
	expect(machine.mmu.read(SIOV, ReadOptions.SYNC)).toBe(0x42);

	// Banked back in, the trap serves SIO again.
	machine.mmu.write(0xd301, 0xff, ReadOptions.NONE);
	expect(machine.mmu.read(SIOV, ReadOptions.SYNC)).toBe(0x60);
});

test("a trapped call leaves the OS's POKEY state: serial clock + async hold", () => {
	const { machine, handler } = setup(new AtrImage(makeAtr(128, 4)));
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 1 });
	handler(SIOV);

	// The serial-clock programming and the armed async receive, as the real
	// OS leaves them (captured over the wire from OS-B).
	expect(machine.mmu.read(0x0232, ReadOptions.NONE)).toBe(0x13); // SSKCTL

	// The armed async mode holds timers 3+4 in reset: a pure tone on
	// channel 4 stays flat until SKCTL bit 4 is cleared.
	machine.mmu.write(0xd206, 10, ReadOptions.NONE); // AUDF4
	machine.mmu.write(0xd208, 0, ReadOptions.NONE); // AUDCTL: plain 64kHz
	machine.mmu.write(0xd207, 0xa8, ReadOptions.NONE); // AUDC4: tone, vol 8
	const levels = new Set<number>();
	for (let i = 0; i < 20000; i++) {
		machine.pokey.cycle();
		levels.add(machine.pokey.audio);
	}
	expect(levels.size).toBe(1); // held - no oscillation

	machine.mmu.write(0xd20f, 0x03, ReadOptions.NONE); // the classic reset
	for (let i = 0; i < 20000; i++) {
		machine.pokey.cycle();
		levels.add(machine.pokey.audio);
	}
	expect(levels.size).toBeGreaterThan(1); // now it sings
});

// DBYT disagreeing with the drive's sector size: the trap answers the way
// the OS receive loop does over the wire (measured on XL OS Rev. 2,
// AltirraOS XL and 800 OS-B with the real serial engine).
test("DBYT shorter than the sector: first DBYT bytes land, then 143", () => {
	const { machine, handler } = setup(new AtrImage(makeAtr(256, 4)));
	for (let i = 0; i < 0x100; i++) {
		machine.mmu.write(0x2000 + i, 0xee, ReadOptions.NONE);
	}
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 4 });
	handler(SIOV);
	expect(machine.mmu.read(DSTATS, ReadOptions.NONE)).toBe(0x8f);
	expect(machine.mmu.read(0x2000, ReadOptions.NONE)).toBe(4);
	expect(machine.mmu.read(0x207f, ReadOptions.NONE)).toBe(4);
	expect(machine.mmu.read(0x2080, ReadOptions.NONE)).toBe(0xee);
});

test("DBYT shorter than the sector reads clean when byte DBYT matches the sum", () => {
	const disk = new AtrImage(makeAtr(256, 4));
	disk.writeSector(4, new Uint8Array(256));
	const { machine, handler } = setup(disk);
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 128, aux: 4 });
	handler(SIOV);
	expect(machine.mmu.read(DSTATS, ReadOptions.NONE)).toBe(0x01);
});

test("DBYT longer than the sector: data plus checksum land, then 138", () => {
	const { machine, handler } = setup(new AtrImage(makeAtr(128, 4)));
	for (let i = 0; i < 0x100; i++) {
		machine.mmu.write(0x2000 + i, 0xee, ReadOptions.NONE);
	}
	setDcb(machine, { command: 0x52, buffer: 0x2000, byteCount: 256, aux: 3 });
	handler(SIOV);
	expect(machine.mmu.read(DSTATS, ReadOptions.NONE)).toBe(0x8a);
	expect(machine.mmu.read(0x207f, ReadOptions.NONE)).toBe(3);
	// 128 x 3 = $180, folded end-around: $81
	expect(machine.mmu.read(0x2080, ReadOptions.NONE)).toBe(0x81);
	expect(machine.mmu.read(0x2081, ReadOptions.NONE)).toBe(0xee);
});
