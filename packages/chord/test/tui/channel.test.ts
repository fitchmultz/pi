import { describe, expect, it, vi } from "vitest";
import type { Bridge, SandboxMessage } from "../../src/tui/bridge.ts";
import { RelayLink } from "../../src/tui/channel.ts";

describe("the launcher's relayed socket", () => {
	it.each(["opened", "dropped", "closed"] as const)("W2-S07-18: ignores extra opens after the socket %s", (state) => {
		const opened = vi.fn<() => void>();
		const send = vi.fn<Bridge["send"]>();
		const bridge: Bridge = {
			start: { base: "", combined: "", columns: 80, rows: 24, colors: "256", mode: "dark", locales: [] },
			send,
			onMessage: () => {},
			evaluate: () => {},
		};
		const link = new RelayLink(1, { opened, received: () => {} }, bridge, () => {});
		const bytes = new Uint8Array([1]);
		link.send(bytes);
		expect(send).not.toHaveBeenCalled();
		const expected: SandboxMessage[] = [];
		switch (state) {
			case "opened":
				link.opened();
				expected.push({ kind: "socket_send", socket: 1, bytes });
				break;
			case "dropped":
				link.dropped();
				break;
			case "closed":
				link.close();
				expected.push({ kind: "socket_close", socket: 1 });
				break;
		}
		link.opened();
		expect(opened).toHaveBeenCalledTimes(state === "opened" ? 1 : 0);
		expect(send.mock.calls.map(([message]) => message)).toEqual(expected);
	});
});
