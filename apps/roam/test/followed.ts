// The base's plugins view and its followed values, for a built-in plugin's test standing in for them.

import { idlePluginsView } from "../src/idle-plugins-view.ts";
import { PluginFailures } from "../src/plugin-failures.ts";

export { FollowedValue } from "../src/followed-value.ts";

/** A complete plugin view for a test that drives only some of its values. */
export function idleTestPlugins() {
	return idlePluginsView(new PluginFailures());
}
