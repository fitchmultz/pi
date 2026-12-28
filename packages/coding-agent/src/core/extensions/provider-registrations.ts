import type { ModelRuntime } from "../model-runtime.ts";
import type { ExtensionError, ExtensionRuntime } from "./types.ts";

/** Apply factory registrations before model selection, retaining native per-extension diagnostics. */
export async function applyProviderRegistrations(
	runtime: ExtensionRuntime,
	modelRuntime: ModelRuntime,
	onModelsChanged?: () => void,
	{ refresh, startupProvider = "" }: { refresh?: "always" | "on-change"; startupProvider?: string } = {},
): Promise<ExtensionError[]> {
	const errors: ExtensionError[] = [];
	let needsRefresh = refresh === "always";
	const register = (extensionPath: string, event: string, action: () => void) => {
		try {
			action();
			needsRefresh = true;
			onModelsChanged?.();
		} catch (error) {
			errors.push({
				extensionPath,
				event,
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
		}
	};
	for (const { name, config, extensionPath } of runtime.pendingProviderRegistrations.splice(0)) {
		register(extensionPath, "register_provider", () => modelRuntime.registerProvider(name, config));
	}
	for (const { provider, extensionPath } of runtime.pendingNativeProviderRegistrations.splice(0)) {
		register(extensionPath, "register_provider", () => modelRuntime.registerNativeProvider(provider));
	}
	const pendingVirtualModels = runtime.pendingVirtualModelRegistrations;
	for (const { definition, extensionPath } of pendingVirtualModels) {
		// A virtual model cannot shadow a physical model in the restored catalog.
		if (startupProvider !== "") {
			await modelRuntime.waitForStartup(definition.provider);
		}
		register(extensionPath, "register_virtual_model", () => modelRuntime.registerVirtualModel(definition));
	}
	pendingVirtualModels.length = 0;
	needsRefresh =
		runtime.bindProviderAuthFallbacks((id, fallback) => modelRuntime.registerProviderAuthFallback(id, fallback)) ||
		needsRefresh;
	if (startupProvider !== "") {
		await modelRuntime.refreshForStartup(startupProvider);
	} else if (needsRefresh) {
		await modelRuntime.refresh({ allowNetwork: false });
	}
	return errors;
}
