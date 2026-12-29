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
		cannotDiscardSubmodule: (path: string) => `Impossible d’annuler le sous-module modifié ${path}.`,
		cannotUnstageConflicted: (path: string) => `Impossible de désindexer le fichier en conflit ${path}.`,
		filteredPath: (path: string) =>
			`${path} utilise un filtre Git (comme Git LFS). Indexez-le ou restaurez-le depuis un client Git de confiance.`,
		skippedFilteredPaths: (paths: string) =>
			`Fichiers utilisant un filtre Git (comme Git LFS) ignorés : ${paths}. Indexez-les ou restaurez-les depuis un client Git de confiance.`,
		commitSigningUnsupported:
			"La signature de commits est activée dans ce dépôt. Validez plutôt depuis un client Git de confiance.",
		emptyCommitMessage: "Saisissez un message de commit avant de valider.",
		nothingStaged: "Aucune modification indexée à valider.",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
