import { getAgentDir } from "../../config.ts";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { GOOGLE_APIS, getGoogleApi, isGoogleApi, setGoogleApi } from "../../core/google-api.ts";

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
			const selected = await getGoogleApi(getAgentDir());
			const effective = selected ? `${selected.api} (${selected.source})` : "model default";
			const device = isGoogleApi(value) && selected?.source === "agent directory" ? `Device set to ${value}. ` : "";
			ctx.ui.notify(`${device}Google API for eligible requests: ${effective}.`, "info");
		},
	});
};

export default googleApiExtension;
