// Japanese catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "ja",
	messages: {
		failed: (words: string) => `Gitの実行に失敗しました：${words}`,
		badRevision: "この範囲は現在リポジトリのリビジョンに含まれていません。再読み込みしてください。",
		disallowedWrite: (command: string) => `Git書き込みコマンド「${command}」は許可されていません。`,
		noPaths: "少なくとも1つのファイルを選んでください。",
		invalidPath: (path: string) => `${path} はこのリポジトリ内の有効なパスではありません。`,
		cannotDiscardUntracked: (path: string) => `未追跡ファイル ${path} は破棄できません。`,
		cannotDiscardSubmodule: (path: string) => `変更のあるサブモジュール ${path} は破棄できません。`,
		cannotUnstageConflicted: (path: string) => `競合中のファイル ${path} はステージ解除できません。`,
		filteredPath: (path: string) =>
			`${path} は Git フィルタードライバー（Git LFS など）を使用しています。信頼できる Git クライアントからステージまたは復元してください。`,
		skippedFilteredPaths: (paths: string) =>
			`Git フィルタードライバー（Git LFS など）を使用するファイルをスキップしました：${paths}。信頼できる Git クライアントからステージまたは復元してください。`,
		commitSigningUnsupported:
			"このリポジトリではコミット署名が有効になっています。信頼できる Git クライアントからコミットしてください。",
		emptyCommitMessage: "コミットする前にメッセージを入力してください。",
		nothingStaged: "コミット対象のステージ済み変更がありません。",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
