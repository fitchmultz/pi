import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURSOR_MARKER, isViewportTUI, Text, type TUI, TuiMainScreen } from "@earendil-works/pi-tui";
import { stripBom } from "../../utils/text.ts";
import { restoreMainScreen, saveEditorTranscript } from "./tui-renderer.ts";

export interface ExternalEditorOptions {
	command: string;
	content: string;
}

export type ExternalEditorResult = { status: "complete"; content: string } | { status: "failed"; message: string };

/** Show the transcript during editing and keep its frame for the next main-screen render. */
export async function withExternalEditor(tui: TUI, command: string, edit: () => Promise<void>): Promise<void> {
	const notice = `Launching external editor: ${command}\nPi will resume when the editor exits.\n`;
	try {
		if (tui.mode === "fullscreen") {
			// Stop input and viewport trimming before loading older turns and their offscreen images.
			tui.stop({ preserveScreen: true });
			if (isViewportTUI(tui)) await tui.flushDeferredImages();
			// InteractiveMode mounts the document first, then the input dock. Leave the draft and
			// dialogs in fullscreen: a tall dialog would push the changing end of the frame offscreen.
			const transcript = new TuiMainScreen(tui.terminal, tui.getShowHardwareCursor());
			const [document] = tui.children;
			if (document) transcript.addChild(document);
			// Include the notice and final cursor position in the frame, not as untracked stdout writes.
			transcript.addChild(new Text(notice + CURSOR_MARKER, 0, 0));
			restoreMainScreen(tui, transcript);
			transcript.renderNow();
			saveEditorTranscript(tui, transcript);
			transcript.stop({ preserveScreen: true });
		} else {
			tui.stop();
			process.stdout.write(notice);
		}
		await edit();
	} finally {
		tui.start();
		tui.requestRender(true);
	}
}

export async function editInExternalEditor(options: ExternalEditorOptions): Promise<ExternalEditorResult> {
	let directory: string | undefined;
	try {
		directory = mkdtempSync(join(tmpdir(), "pi-editor-"));
		const filePath = join(directory, "prompt.md");
		writeFileSync(filePath, options.content, "utf-8");
		const [editor, ...editorArgs] = options.command.split(" ");

		// Do not use spawnSync here. On Windows, synchronous child_process calls can keep
		// Node/libuv's console input read active after the parent pauses stdin, racing
		// vim/nvim for the console input buffer until Ctrl+C cancels the pending read.
		// Null means the editor could not be launched.
		const exit = await new Promise<number | NodeJS.Signals | null>((resolve) => {
			// The editor inherits pi's cwd so project-relative paths, integrated terminals,
			// and similar editor features keep working. A long cwd can break Windows editors:
			// Windows rejects working directories over MAX_PATH, and WSL launches Windows
			// editors (code, notepad.exe) from the cwd's \\wsl.localhost\... path (#11592).
			// The cwd is intentionally not changed; failures are reported to the user instead.
			const child = spawn(editor, [...editorArgs, filePath], {
				stdio: "inherit",
				shell: process.platform === "win32",
			});
			child.on("error", () => resolve(null));
			child.on("close", (code, signal) => resolve(code ?? signal));
		});

		if (exit === null) {
			return { status: "failed", message: `Failed to launch external editor: ${options.command}` };
		}
		if (exit !== 0) {
			return {
				status: "failed",
				message: `External editor exited with ${typeof exit === "number" ? `code ${exit}` : exit}; prompt unchanged`,
			};
		}

		return { status: "complete", content: stripBom(readFileSync(filePath, "utf-8")).replace(/\n$/, "") };
	} catch (error) {
		// Callers start the editor from key handlers, where a thrown error would crash pi. A full or
		// unwritable temp dir lands here.
		return {
			status: "failed",
			message: `External editor failed: ${error instanceof Error ? error.message : String(error)}; prompt unchanged`,
		};
	} finally {
		try {
			if (directory) rmSync(directory, { recursive: true, force: true });
		} catch {
			// Cleanup is best effort.
		}
	}
}
