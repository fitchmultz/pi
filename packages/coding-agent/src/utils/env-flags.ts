// Unrecognized values retain each caller's previous policy. In particular, don't
// start making requests for an unfamiliar PI_OFFLINE value that used to block them.
type UnknownFlagPolicy = "off" | "nonempty" | "present";

export function isEnvFlagEnabled(value: string | undefined, unknown: UnknownFlagPolicy = "off"): boolean {
	switch (value?.toLowerCase()) {
		case "1":
		case "true":
		case "yes":
			return true;
		case undefined:
		case "0":
		case "false":
		case "no":
		case "off":
			return false;
		default:
			return unknown === "present" || (unknown === "nonempty" && value !== "");
	}
}

export function isOfflineModeEnabled(unknown: UnknownFlagPolicy = "off"): boolean {
	return isEnvFlagEnabled(process.env.PI_OFFLINE, unknown);
}
