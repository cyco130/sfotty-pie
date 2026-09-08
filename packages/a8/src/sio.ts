import { ReadOptions, type Sfotty } from "@sfotty-pie/sfotty";
import type { Atari } from "./machine.ts";
import { sioChecksum, type SioDevice } from "./sio-connector.ts";

/** The OS SIO entry vector ($E459). */
export const SIOV = 0xe459;

export interface SioHandlerOptions {
	machine: Atari;
	cpu: Sfotty;
	/** The devices to dispatch to - normally the SIO connector's list. */
	devices: () => readonly SioDevice[];
}

/**
 * Create a trap-based SIO: an opcode-fetch trap for the {@link SIOV} vector
 * that performs the request in the host and RTSes back to the caller, so no
 * serial traffic happens. Register it with `addExecuteTrap(SIOV, ...)` on
 * the machine the CPU runs.
 *
 * This catches everything OS-conformant (the OS boot, DOS, any program going
 * through SIOV/DSKINV) and serves it instantly. Custom fast loaders that
 * drive POKEY's serial port directly bypass it and land on the real bus
 * engine instead - the same attached devices answer both fronts.
 *
 * The trap is the {@link SioDevice} protocol's DCB front end: it computes
 * the bus ID like the OS does (DDEVIC + DUNIT - 1), dispatches the command
 * to the claiming device, feeds a write's data phase from guest memory, and
 * maps the result onto DSTATS/Y.
 *
 * The handler is idempotent by design - a WSYNC stall can repeat the trapped
 * fetch (re-running a write just replays the same bytes to the same sector).
 */
export function createSioHandler(
	options: SioHandlerOptions,
): (address: number) => number {
	const { machine, cpu, devices } = options;

	const peek = (address: number) => machine.mmu.read(address, ReadOptions.PEEK);

	// Finish like SIO does: status into DSTATS and Y, N mirroring bit 7,
	// then RTS back to the caller - and the OS routine's durable POKEY side
	// effects. Real SIO programs the serial clock on timers 3+4 (AUDCTL $28:
	// channel 3 fast, 3+4 linked; AUDF3 $28 for ~19200 baud), quiets every
	// AUDC on the way out, and leaves asynchronous receive armed (SKCTL $13)
	// - which holds timers 3+4 in reset, so channels 3/4 stay silent for
	// audio until the program clears bit 4 (AHRM ch. 5). Reproducing that
	// state keeps the trap audibly identical to the wire: a program that
	// forgets its SKCTL reset is broken the same way on both.
	const complete = (status: number): number => {
		const pokey = (address: number, value: number) =>
			machine.mmu.write(address, value, ReadOptions.NONE);
		pokey(0xd201, 0x00); // AUDC1-4: SIO's end-of-op quiet-down
		pokey(0xd203, 0x00);
		pokey(0xd205, 0x00);
		pokey(0xd207, 0x00);
		pokey(0xd204, 0x28); // AUDF3+AUDF4: the linked ~19200 baud divisor
		pokey(0xd206, 0x00);
		pokey(0xd208, 0x28); // AUDCTL: channel 3 fast, 3+4 linked
		pokey(0xd20f, 0x13); // SKCTL: async receive stays armed
		machine.mmu.write(SSKCTL, 0x13, ReadOptions.NONE);
		machine.mmu.write(DSTATS, status, ReadOptions.NONE);
		cpu.Y = status;
		cpu.nFlag = status >= 0x80;
		cpu.zFlag = false;
		return RTS;
	};

	return () => {
		const busId = (peek(DDEVIC) + peek(DUNIT) - 1) & 0xff;
		const device = devices().find((d) => d.respondsTo(busId));
		if (!device) {
			return complete(STATUS_TIMEOUT);
		}

		const buffer = peek(DBUFLO) | (peek(DBUFHI) << 8);
		const byteCount = peek(DBYTLO) | (peek(DBYTHI) << 8);

		let response = device.command({
			device: busId,
			command: peek(DCOMND),
			aux1: peek(DAUX1),
			aux2: peek(DAUX2),
		});

		if (response.kind === "receive") {
			// The data phase of a write: the bytes the OS staged in the SIO
			// buffer, at the device's expected length.
			const data = new Uint8Array(response.length);
			for (let i = 0; i < data.length; i++) {
				data[i] = peek((buffer + i) & 0xffff);
			}
			response = response.then(data);
		}

		switch (response.kind) {
			case "complete": {
				const data = response.data;
				if (!data) return complete(STATUS_OK);
				const store = (offset: number, value: number) =>
					machine.mmu.write(
						(buffer + offset) & 0xffff,
						value,
						ReadOptions.NONE,
					);
				const length = Math.min(byteCount || data.length, data.length);
				for (let i = 0; i < length; i++) store(i, data[i]!);
				// A DBYT that disagrees with the device's frame length goes
				// the way the OS receive loop would take it (measured on the
				// wire: XL OS Rev. 2, AltirraOS XL, 800 OS-B all agree).
				if (length < data.length) {
					// Buffer full after DBYT bytes: the OS takes the next
					// byte off the wire as the frame checksum. Nearly always
					// a mismatch (143), but a sector whose byte DBYT happens
					// to equal the running sum reads "clean" - and short.
					const checksum = data[length]!;
					return complete(
						checksum === sioChecksum(data.subarray(0, length))
							? STATUS_OK
							: STATUS_CHECKSUM,
					);
				}
				if (byteCount > data.length) {
					// Buffer bigger than the frame: every byte the device
					// sent lands in it, the checksum too, then the OS waits
					// for the rest until DTIMLO runs out (138).
					store(length, sioChecksum(data));
					return complete(STATUS_TIMEOUT);
				}
				return complete(STATUS_OK);
			}
			case "error":
				// The buffer is left untouched - the OS ignores it on error.
				return complete(STATUS_DEVICE_ERROR);
			case "nak":
				return complete(STATUS_NAK);
		}
	};
}

// The Device Control Block
const SSKCTL = 0x0232; // OS shadow of SKCTL
const DDEVIC = 0x0300;
const DUNIT = 0x0301;
const DCOMND = 0x0302;
const DSTATS = 0x0303;
const DBUFLO = 0x0304;
const DBUFHI = 0x0305;
const DBYTLO = 0x0308;
const DBYTHI = 0x0309;
const DAUX1 = 0x030a;
const DAUX2 = 0x030b;

// SIO status codes
const STATUS_OK = 0x01;
const STATUS_TIMEOUT = 0x8a; // no device responded
const STATUS_NAK = 0x8b; // device refused the command
const STATUS_CHECKSUM = 0x8f; // data frame checksum mismatch
const STATUS_DEVICE_ERROR = 0x90; // controller reported an error

const RTS = 0x60;
