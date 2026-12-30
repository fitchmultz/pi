import type { ImageDimensions } from "@earendil-works/pi-tui";

/** Text-only exit projections never enter the session or its media cache. */
export const journalImagePreviews = new WeakMap<object, { id: string; dimensions: ImageDimensions | null }>();
