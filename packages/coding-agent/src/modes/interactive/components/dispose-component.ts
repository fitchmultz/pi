import type { Component } from "@earendil-works/pi-tui";

/** Run a component's optional disposer. A disposable container owns its children's cleanup. */
export function disposeComponent(component: Component | undefined): boolean {
	const disposable: (Component & { dispose?: () => void }) | undefined = component;
	if (typeof disposable?.dispose !== "function") {
		return false;
	}
	disposable.dispose();
	return true;
}
