import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Toasts } from "./toasts.tsx";
import { BottomBar } from "./bottom-bar.tsx";
import { FavoritesMenu } from "./favorites-menu.tsx";
import type { EmulatorHost } from "./host.ts";
import { ImportProgress } from "./import-progress.tsx";
import { Osd } from "./osd.tsx";
import { TopBar } from "./top-bar.tsx";

/**
 * The application shell: a full-viewport column of top status bar, the
 * letterboxed emulator screen, and a (reserved) bottom status bar. Preact
 * owns this chrome; the {@link EmulatorHost} owns the real-time loop that
 * blits into the ref'd canvas, so nothing on the hot path re-renders.
 */
export function App({
	host,
	sidebar,
}: {
	host: EmulatorHost;
	sidebar?: ComponentChildren;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const keyInput = useRef<HTMLInputElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const rootRef = useRef<HTMLDivElement>(null);

	// Hand the canvas and keystroke input to the host, and start running.
	useEffect(() => {
		const canvas = canvasRef.current;
		const input = keyInput.current;
		const root = rootRef.current;
		if (!canvas || !input || !root) return;

		host.registerBootImagePicker(() => fileInput.current?.click());
		const teardowns = [
			host.attachScreen(canvas),
			host.attachKeyboard(input, root),
			host.enableAudioResume(),
		];
		host.start();
		return () => teardowns.forEach((teardown) => teardown());
	}, [host]);

	// Dropping a file anywhere on the page loads it (keeping whatever pane
	// is open - the drop's context; drive rows claim their own drops). A
	// `*.debug.json` sidecar attaches debug records instead of booting, so an
	// artifact dragged together with its sidecar boots and arms in one drop.
	useEffect(() => {
		const over = (event: DragEvent) => event.preventDefault();
		const drop = (event: DragEvent) => {
			event.preventDefault();
			const files = [...(event.dataTransfer?.files ?? [])];
			const sidecar = (f: File) => f.name.endsWith(".debug.json");
			const image = files.find((f) => !sidecar(f));
			void (async () => {
				if (image) await host.loadFile(image, { keepPanel: true });
				for (const file of files.filter(sidecar)) {
					await host.loadDebugInfoFile(file);
				}
			})();
		};
		window.addEventListener("dragover", over);
		window.addEventListener("drop", drop);
		return () => {
			window.removeEventListener("dragover", over);
			window.removeEventListener("drop", drop);
		};
	}, [host]);

	return (
		<div
			ref={rootRef}
			class="flex h-full flex-col bg-black text-neutral-300 select-none sm:flex-row"
		>
			{/* The panel routes render here, pushing the screen aside (left on
			    desktop, top on mobile) rather than overlaying it. */}
			{sidebar}

			<div class="flex min-h-0 flex-1 flex-col overflow-hidden">
				<TopBar host={host} />
				<ImportProgress />

				{/* The screen: canvas centered, sized by the host, letterboxed.
				    Double-click anywhere on it toggles full screen. */}
				<div
					class="relative flex-1 overflow-hidden bg-black"
					onDblClick={() => host.dispatch("TOGGLE_FULLSCREEN")}
				>
					{/* Backing-store size is owned by attachScreen (the visible
					    overscan crop, which follows the display settings). */}
					<canvas
						ref={canvasRef}
						class="absolute top-1/2 left-1/2 -translate-1/2 [image-rendering:pixelated]"
					/>
				</div>

				<Osd host={host} />

				<BottomBar host={host} />
			</div>

			{host.favoritesOpen.value && <FavoritesMenu host={host} />}

			<Toasts host={host} />

			{/* Hidden picker shared by the boot-image and insert-disk actions;
			    the host routes the chosen file per the action that opened it. */}
			<input
				ref={fileInput}
				type="file"
				accept=".rom,.bin,.raw,.car,.atr,.xex,.exe,.com,.obx"
				class="hidden"
				onChange={(event) => {
					const picker = event.currentTarget;
					const file = picker.files?.[0];
					if (file) host.handlePickedFile(file);
					picker.value = ""; // re-picking the same file fires again
				}}
			/>

			{/* Offscreen: captures keystrokes (incl. dead-key composition).
			    `inputmode=none` keeps it focusable for a physical keyboard
			    without raising the on-screen keyboard on touch devices. */}
			<input
				ref={keyInput}
				type="text"
				inputmode="none"
				autocapitalize="off"
				autocomplete="off"
				spellcheck={false}
				class="fixed top-0 left-0 size-px border-none p-0 opacity-0"
			/>
		</div>
	);
}
