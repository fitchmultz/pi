import { loadInteractiveMode } from "./cli/commands.lazy.ts";
import { type MainOptions, prepareRuntime } from "./cli/prepare-runtime.ts";
import { restoreStdout } from "./core/output-guard.ts";
import { stopThemeWatcher } from "./core/theme/theme.ts";
import { printTimings, time } from "./core/timings.ts";
import { runPrintMode } from "./modes/print-mode.ts";
import { runRpcMode } from "./modes/rpc/rpc-mode.ts";

export { createSessionManager, type MainOptions } from "./cli/prepare-runtime.ts";

export async function main(cliArgs: string[], options?: MainOptions) {
	const prepared = await prepareRuntime(cliArgs, options);
	if (!prepared) return;
	const {
		runtime,
		appMode,
		startupBenchmark,
		parsed,
		initialMessage,
		initialAttachments,
		managedRestart,
		restartStartup,
		restartStartupProgress,
		migratedProviders,
		startupDiagnostics,
		autoTrustOnReloadCwd,
		programResumeToken,
	} = prepared;
	if (appMode === "rpc") {
		printTimings();
		await runRpcMode(runtime);
	} else if (appMode === "interactive") {
		restartStartup?.("starting the terminal");
		const { InteractiveMode } = await loadInteractiveMode();
		const interactiveMode = new InteractiveMode(runtime, {
			managedRestart,
			restartStartup,
			restartStartupProgress,
			migratedProviders,
			startupDiagnostics,
			// A fallback to another model is already in startupDiagnostics.
			modelFallbackMessage: runtime.session.model ? undefined : runtime.modelFallbackMessage,
			autoTrustOnReloadCwd,
			initialMessage,
			initialAttachments,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			tuiMode: parsed.tuiMode,
			initialThemeSetting: parsed.useTheme,
			programResumeToken,
			programResumeFlags: parsed.resumeFlags,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			// Give the TUI's stdin handler a brief chance to consume terminal query replies
			// (Kitty keyboard protocol, device attributes, cell size) before restoring the terminal.
			await new Promise((resolve) => setTimeout(resolve, 150));
			await interactiveMode.stop();
			await runtime.dispose();
			stopThemeWatcher();
			printTimings();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: appMode === "json" ? "json" : "text",
			messages: parsed.messages,
			initialMessage,
			initialAttachments,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}
