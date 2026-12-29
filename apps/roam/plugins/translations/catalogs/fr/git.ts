// French catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "fr",
	messages: {
		failed: (words: string) => `Échec de Git : ${words}`,
		badRevision: "Cette plage ne fait plus partie des révisions du dépôt : actualisez.",
		disallowedWrite: (command: string) => `La commande d’écriture Git « ${command} » n’est pas autorisée.`,
		noPaths: "Sélectionnez au moins un fichier.",
		invalidPath: (path: string) => `${path} n’est pas un chemin valide dans ce dépôt.`,
		cannotDiscardUntracked: (path: string) => `Impossible d’annuler le fichier non suivi ${path}.`,
		emptyCommitMessage: "Saisissez un message de commit avant de valider.",
		nothingStaged: "Aucune modification indexée à valider.",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
