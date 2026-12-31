// The package build bundles this type alone so Node consumers do not inherit the Google SDK's DOM globals.
import type { Interactions } from "@google/genai";

export type Step = Interactions.Step;
