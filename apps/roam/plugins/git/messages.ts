// The git plugin's texts people read: the refusals of its commands.

import { gitPlugin } from "./plugin.ts";

/** The git plugin's texts, by key. */
export const messages = gitPlugin.messages({
	en: {
		failed: (words: string) => `Git failed: ${words}`,
		badRevision: "This range isn't part of the repository's revisions now: refresh.",
		disallowedWrite: (command: string) => `Git write command "${command}" isn't allowed.`,
		noPaths: "Pick at least one file.",
		invalidPath: (path: string) => `${path} isn't a valid path inside this repository.`,
		cannotDiscardUntracked: (path: string) => `Can't discard untracked file ${path}.`,
		cannotDiscardSubmodule: (path: string) => `Can't discard dirty submodule ${path}.`,
		cannotUnstageConflicted: (path: string) => `Can't unstage conflicted file ${path}.`,
		filteredPath: (path: string) =>
			`${path} uses a Git filter driver (such as Git LFS). Stage or restore it from a trusted Git client instead.`,
		skippedFilteredPaths: (paths: string) =>
			`Skipped files using a Git filter driver (such as Git LFS): ${paths}. Stage or restore them from a trusted Git client instead.`,
		commitSigningUnsupported:
			"Commit signing is enabled in this repository. Commit from a trusted Git client instead.",
		emptyCommitMessage: "Write a commit message before committing.",
		nothingStaged: "There are no staged changes to commit.",
	},
});
