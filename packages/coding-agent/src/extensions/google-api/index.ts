import { isRecord } from "@earendil-works/pi-ai/api/json-request";
import { isGemini4OrLaterModelId } from "@earendil-works/pi-ai/utils/model-operations";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { GOOGLE_APIS, getGoogleApi, isGoogleApi, setGoogleApi } from "../../core/google-api.ts";
import { writeRawStdout } from "../../core/output-guard.ts";

const resumable = "gemini-resumable";

const googleApiExtension: ExtensionFactory = (pi) => {
	pi.registerCommand("google-api", {
		description: "Select the Google Gemini API on this device: interactions or generate-content",
		getArgumentCompletions: (prefix) =>
			[...GOOGLE_APIS, "status"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const value = args.trim();
			if (isGoogleApi(value)) {
				setGoogleApi(value);
			} else if (value !== "" && value !== "status") {
				ctx.ui.notify("Usage: /google-api [interactions|generate-content|status]", "warning");
				return;
			}
			const selected = await getGoogleApi(ctx.agentDir);
			const effective = selected ? `${selected.api} (${selected.source})` : "model default";
			const device = isGoogleApi(value) && selected?.source === "agent directory" ? `Device set to ${value}. ` : "";
			ctx.ui.notify(`${device}Google API for eligible requests: ${effective}.`, "info");
		},
	});

	let unsubscribe: (() => void) | undefined;
	const enable = () => {
		unsubscribe ??= pi.on("before_provider_request", ({ payload }, { model }) => {
			if (model?.provider !== "google" || model.api !== "google-interactions" || !isGemini4OrLaterModelId(model.id))
				return;
			// Leave explicit execution choices, deferred handles and stateless requests alone.
			if (
				!isRecord(payload) ||
				payload.background !== undefined ||
				payload.stream === false ||
				payload.store === false
			)
				return;
			return { ...payload, background: true, stream: true };
		});
	};
	pi.registerFlag(resumable, {
		type: "boolean",
		description: "Enable resumable Gemini 4 Interactions for this session",
	});
	pi.on("session_start", () => {
		const flag = pi.getFlag(resumable);
		if (flag === undefined) return;
		pi.resetFlag(resumable);
		if (flag) enable();
	});
	pi.registerCommand(resumable, {
		description: "Toggle resumable Gemini 4 Interactions for this session: on, off, or status",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const action = args.trim() || (unsubscribe ? "off" : "on");
			if (action === "on") enable();
			else if (action === "off") {
				unsubscribe?.();
				unsubscribe = undefined;
			} else if (action !== "status") {
				const usage = `Usage: /${resumable} [on|off|status]`;
				if (ctx.hasUI) ctx.ui.notify(usage, "warning");
				else console.error(usage);
				return;
			}
			const message = `Gemini resumable mode: ${unsubscribe ? "on" : "off"}`;
			if (ctx.hasUI) ctx.ui.notify(message, "info");
			else if (ctx.mode === "json") console.error(message);
			else writeRawStdout(`${message}\n`);
		},
	});
};

export default googleApiExtension;
