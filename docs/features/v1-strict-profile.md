# v1 엄격 프로파일

작성일: 2026-11-30
상태: 경찬님이 2026-11-30 채팅에서 이 추천안으로 진행하라고 했다. npm 배포와 데모 배포는 이 승인에 없다.

## 의도

0.2.0의 `urn:task-mandate:v0`는 그대로 둔다. 이미 발급된 위임장이 새 라이브러리에서 갑자기 거절되면 안 된다.

리뷰에서 확인된 구멍은 세 가지다. 횟수 제한이 있는데 `tend`가 없으면 조각이 만료될 때 횟수 장부가 사라진다. 경로에 `requireTask`가 없으면 위임장에 횟수 제한이 있어도 종류 검사와 횟수 차감이 조용히 빠진다. `task.params`는 서명 안에 있는데 일반 검증기는 횟수를 깎기 전에 읽지 않는다.

이 규칙의 적용 대상은 새 프로파일 `urn:task-mandate:v1`뿐이다. M2(조직 로그인)와 M3(두 번째 검증기)에 넣지 않는다. 경찬님이 2026-11-30에 여섯 공개 패키지를 0.3.0으로 같이 배포하라고 했다. 공개 저장소와 데모 배포는 그 승인에 없다.

위험 기능이다. 위임장의 허용 범위와 횟수 차감 순서가 바뀐다.

## 완성 조건

1. v0 위임장에 횟수 제한이 있고 `tid`와 `tend`가 없어도, 경로에 `requireTask`가 있으면 허용되고 횟수를 1 올린다.
2. v0 위임장에 `task.params`가 있고 경로에 비교 함수가 없어도 허용된다.
3. `issueMandate`에 `profile: "v1"`과 `limits`를 주고 `taskId` 또는 `taskEnd`를 빼면 `INPUT_INVALID`로 실패한다.
4. v1이고 `limits`가 있는데 `tid` 또는 `tend`가 없는 토큰은 검증에서 `MANDATE_MALFORMED`다.
5. v1이고 `limits`, `tid`, `tend`가 있는데 경로에 `requireTask`가 없으면 `LIMITS_UNBOUND`이고 횟수는 오르지 않는다.
6. v1이고 `task.params`가 있는데 `checkParams`가 없으면 `PARAMS_UNCHECKED`이고 횟수는 오르지 않는다.
7. v1이고 `checkParams`가 false를 반환하면 `TASK_NOT_ALLOWED`이고 횟수는 오르지 않는다.
8. v1이고 `checkParams`가 true이고 `requireTask`가 맞으면 횟수를 올린다. 같은 `tid`의 다음 조각은 첫 조각의 `exp`가 지난 뒤에도 `tend` 전에는 그 횟수를 이어서 센다.
9. v1이고 `limits`와 `task.params`가 없으면 `requireTask`가 없는 경로도 허용된다.
10. 파일럿 `vct`는 이 검증기에서 계속 `MANDATE_MALFORMED`다.
11. 경로에 `requireProfile`이 없으면 v0와 v1의 기존 동작이 유지된다.
12. 경로에 `requireProfile: "v1"`이 있고 위임장이 v0이면 `PROFILE_MISMATCH`이고 횟수는 오르지 않는다. `checkParams`도 호출하지 않는다.
13. 같은 경로에 v1 위임장이 오고 기존 검사를 통과하면 횟수를 올린다.
14. `requireProfile`이 있는데 위임장 프로파일과 다르면 `PROFILE_MISMATCH`다. 작업 종류가 먼저 다르면 기존처럼 `TASK_NOT_ALLOWED`다.

## 설계

최소 변경: v0 검증기에 세 규칙을 그대로 넣는다. 이미 배포된 0.2.0 위임장이 거절된다. 채팅에서 거절했다.

구조적 정리: 검증기를 v0와 v1로 완전히 복제한다. 서명, 시간, 재생 방지, 사람 칸이 두 벌이 된다.

실용적 절충안: `openMandate`가 v0와 v1을 모두 읽고, v1일 때만 추가 검사를 한다. 발급은 `issueMandate`의 `profile` 기본값을 `"v0"`로 둔다. 경로의 `checkParams`는 v0에서 호출하지 않는다. 이 안을 쓴다.

새 사유 코드는 `LIMITS_UNBOUND`와 `PARAMS_UNCHECKED`다. 비교 함수가 false이면 기존 `TASK_NOT_ALLOWED`를 쓴다. `tid` 또는 `tend`가 빠진 v1 횟수 제한은 `MANDATE_MALFORMED`다. 빈 `params` 객체도 필드가 있는 것으로 보고 비교 함수가 필요하다.

2026-11-30 추가: 경로가 v1만 받게 한다. `requireProfile?: "v1"`이 없으면 둘 다 받는다. 값이 있고 위임장 프로파일과 다르면 `PROFILE_MISMATCH`로 거절하고 횟수를 올리지 않는다. 이 검사는 작업 종류 확인 다음, v1의 횟수 제한 검사와 횟수 차감 앞에 둔다. 허용 결과에 profile을 넣지는 않는다.

## 계획

건드릴 파일: `packages/core/src/profile.ts`, `types.ts`, `issue.ts`, `mandate.ts`, `verify.ts`, `index.ts`, `packages/core/test/v1-profile.test.ts`, `packages/node/test/middleware.test.ts`, `tests/vectors.test.ts`, `scripts/gen-vectors.ts`, `vectors/v1-limits-unbound.json`, `vectors/v1-params-unchecked.json`, `vectors/v1-profile-mismatch.json`, `docs/SPEC.md`, `docs/SPEC.ko.md`, `docs/INTEGRATION.md`, `docs/INTEGRATION.ko.md`, `docs/REPO_LAYOUT.md`, 이 파일.

순서: 완성 조건 테스트를 먼저 돌리고 실패를 확인한다. 그다음 발급, 파싱, 검증을 넣고 코어 테스트와 벡터 테스트를 돌린다. CLI `tm issue`는 이번 범위 밖이다. 기본 발급은 v0다.

통과 명령: `pnpm test`

데모 배포와 공개 저장소 반영은 하지 않는다. 0.3.0 npm 배포는 2026-11-30에 경찬님이 승인했다. 커밋과 비공개 저장소 푸시도 같은 날 승인했다. 작업 트리는 `/home/kcai/dev/task-mandate-v1`, 브랜치는 `release/0.3.0`이다.

## 결과

2026-11-30 00:27에 이 세션에서 다시 실행했다.

- `pnpm test`: 468개 통과, 31개 건너뜀. 건너뛴 것은 Postgres 시험 2개 파일이다. 시작 00:27:44, 9.04초. 그 안에 `pnpm lint`가 통과했다.
- `pnpm typecheck`: 종료 코드 0.
- `pnpm test:worker`: 6개 파일, 54개 통과. 시작 00:26:00, 9.19초. 배포는 하지 않았다.

확인 담당 서브에이전트 호출은 도구가 막아서 같은 호출을 다시 하지 않았다. 위 명령은 이 세션에서 실행했다. 독립 검토는 다른 리뷰어가 `/tmp/v1-review-2026-11-30.md`에 남겼고, 잠근 설계와 어긋나는 결함은 없다고 했다. 리뷰 뒤 스펙에 있던 행동을 테스트로 더 잠갔다. v0는 `checkParams`를 호출하지 않는다. `limits`와 `params`가 함께 있고 경로에 훅이 없으면 `LIMITS_UNBOUND`다. 비동기 검사의 반환값이 `true`가 아니면 `TASK_NOT_ALLOWED`이고, `true`이면 횟수를 올린다. 검사가 예외를 던지면 횟수는 오르지 않고, 같은 서명의 재시도는 `REPLAY`다. `v0`와 `v1`이 아닌 profile은 `INPUT_INVALID`다. Hono `taskMandate`에 넘긴 `checkParams`가 v1 허용과 거절까지 이어지는 시험도 넣었다.

남은 위험은 리뷰가 코드에서 확인한 것이다.

- `requireProfile`이 없는 경로는 v0와 v1을 둘 다 받는다. 그 경로의 v0 위임장은 세 검사를 하지 않는다. 허용 결과에는 profile이 없다. `requireProfile: "v1"`인 경로는 다른 프로파일을 `PROFILE_MISMATCH`로 거절하고 횟수를 올리지 않는다.
- `issueMandate`는 `task.params`를 서명된 payload에 넣는다. payload를 고치면 서명이 깨진다. `issueMandate` 밖에서 disclosure에만 params를 넣은 토큰은 이 검증기가 params가 없는 위임장으로 본다.
- nonce는 스펙 18단계에서 먼저 예약된다. `LIMITS_UNBOUND`, `PARAMS_UNCHECKED`, 검사 함수의 예외는 횟수를 올리지 않고 nonce는 남긴다.
- CLI `tm issue`는 v0다. 여섯 공개 패키지 버전은 0.3.0이다. `@task-mandate/node`는 비공개 0.1.0이다.

2026-11-30 05:31에 `requireProfile`을 넣은 뒤 다시 실행했다. 구현 전에 돌린 시험 3개는 실패했다. v0를 `requireProfile: "v1"` 경로에 내면 허용이었고, 미들웨어는 200이었다. 구현 뒤에는 `PROFILE_MISMATCH`와 403이다.

- `pnpm test`: 475개 통과, 31개 건너뜀. 시작 05:31:56, 9.06초.
- `pnpm typecheck`: 종료 코드 0.
- `pnpm test:worker`: 54개 통과. 시작 05:32:07, 8.62초.
