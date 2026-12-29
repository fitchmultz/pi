// Korean catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "ko",
	messages: {
		failed: (words: string) => `Git 실패: ${words}`,
		badRevision: "이 범위는 이제 저장소의 리비전에 속하지 않습니다. 새로 고침하세요.",
		disallowedWrite: (command: string) => `Git 쓰기 명령 "${command}"은(는) 허용되지 않습니다.`,
		noPaths: "파일을 하나 이상 선택하세요.",
		invalidPath: (path: string) => `${path}은(는) 이 저장소 내의 유효한 경로가 아닙니다.`,
		cannotDiscardUntracked: (path: string) => `추적되지 않는 파일 ${path}은(는) 취소할 수 없습니다.`,
		cannotDiscardSubmodule: (path: string) => `변경된 서브모듈 ${path}은(는) 취소할 수 없습니다.`,
		cannotUnstageConflicted: (path: string) => `충돌 중인 파일 ${path}은(는) 스테이지에서 해제할 수 없습니다.`,
		emptyCommitMessage: "커밋하기 전에 커밋 메시지를 입력하세요.",
		nothingStaged: "커밋할 스테이징된 변경 사항이 없습니다.",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
