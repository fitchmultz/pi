/**
 * Custom Footer Extension - demonstrates ctx.ui.setFooter()
 *
 * footerData exposes data not otherwise accessible:
 * - getGitBranch(): current git branch
 * - getExtensionStatuses(): texts from ctx.ui.setStatus()
 *
 * Token stats come from ctx.sessionManager/ctx.model (already accessible).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
	let enabled = false;

	pi.registerCommand("footer", {
		description: "Toggle custom footer",
		handler: async (_args, ctx) => {
			enabled = !enabled;

			if (enabled) {
				ctx.ui.setFooter((tui, theme, footerData) => {
					const unsub = footerData.onBranchChange(() => tui.requestRender());
					let cached: { sessionId: string; leafId: string | null; text: string } | undefined;

					// Redraws can happen on every keystroke. Only a different session or leaf needs a new sum.
					const usageSummary = () => {
						const sessionId = ctx.sessionManager.getSessionId();
						const leafId = ctx.sessionManager.getLeafId();
						if (cached?.sessionId === sessionId && cached.leafId === leafId) return cached.text;

						let input = 0;
						let output = 0;
						let cost = 0;
						for (const entry of ctx.sessionManager.getBranch({ images: "defer" })) {
							if (entry.type !== "message" || entry.message.role !== "assistant") continue;
							const { usage } = entry.message;
							input += usage.input;
							output += usage.output;
							cost += usage.cost.total;
						}
						const fmt = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);
						const text = `↑${fmt(input)} ↓${fmt(output)} $${cost.toFixed(3)}`;
						cached = { sessionId, leafId, text };
						return text;
					};

					return {
						dispose: unsub,
						invalidate() {},
						render(width: number): string[] {
							const left = theme.fg("dim", usageSummary());
							const branch = footerData.getGitBranch();
							const branchStr = branch ? ` (${branch})` : "";
							const right = theme.fg("dim", `${ctx.model?.id || "no-model"}${branchStr}`);

							const pad = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
							return [truncateToWidth(left + pad + right, width)];
						},
					};
				});
				ctx.ui.notify("Custom footer enabled", "info");
			} else {
				ctx.ui.setFooter(undefined);
				ctx.ui.notify("Default footer restored", "info");
			}
		},
	});
}
