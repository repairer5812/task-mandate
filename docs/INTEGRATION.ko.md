# 연동

[English](INTEGRATION.md) | 한국어

웹사이트가 이 저장소에 연결하는 방법이다. 계약은 [SPEC.ko.md](SPEC.ko.md)이고, 영어 원문이 우선이다. 파일럿 계약은 [profiles/online-v1.md](profiles/online-v1.md)이다. 공개 패키지 버전은 0.4.0이다. 코드는 실험용 연구 코드다.

Node.js 22 이상이 필요하다. 체크아웃에서는 `pnpm install --frozen-lockfile` 다음에 `pnpm build`를 실행한다.

## 어느 프로파일인가

v0는 `urn:task-mandate:v0`이다. 사이트는 위임장과 요청 서명을 자기 쪽에서 검증한다. 진입점은 `issueMandate`, `verifyRequest`, `taskMandate`다. `memoryStore()`와 `createPgStore`가 `Store`를 구현한다. 위임을 중단해도 현재 위임장은 만료될 때까지 쓸 수 있다. 빠른 시작은 [README.ko.md](../README.ko.md)에 있다.

v1은 `urn:task-mandate:v1`이다. 발급은 `issueMandate`에 `profile: "v1"`을 넘긴다. 기본값은 v0다. 추가 검사는 [SPEC.ko.md](SPEC.ko.md) 16절에 있다. 같은 경로에 v0 위임장을 내도 검증기는 받고, v1 검사는 하지 않는다. 경로에 `requireProfile: "v1"`을 두면 v0는 `PROFILE_MISMATCH`로 거절된다.

파일럿은 `urn:task-mandate:pilot:online:1`이다. 사이트 하나와 예약 과업 `urn:example:workforce:reserve:v1`을 다룬다. 저장소는 `OnlineStoreV1`이어야 한다. v0 `Store`를 넘기면 설정이 `CONFIG_INVALID`로 실패한다. 파일럿 메서드를 함께 가진 객체도 같다. 철회는 이 사이트가 과업 행을 확정할 때 적용된다. v0 검증기는 파일럿 `vct`에 `MANDATE_MALFORMED`를 반환한다.

## 공유 저장소를 쓰는 v0

```bash
npm i --ignore-scripts @task-mandate/core @task-mandate/hono @task-mandate/store-pg pg
```

`@task-mandate/store-pg`는 `pg`를 import하지 않는다. 저장소를 만들기 전에 `ensurePgSchema`를 호출한다. v0 테이블과 파일럿 테이블을 만든다. `schema`를 주면 `^[A-Za-z_][A-Za-z0-9_]*$`와 맞아야 한다. 시각 열은 `BIGINT`다.

```ts
import { Pool } from "pg";
import { taskMandate, type MandateEnv } from "@task-mandate/hono";
import { createPgStore, ensurePgSchema } from "@task-mandate/store-pg";
import { Hono } from "hono";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await ensurePgSchema(pool);
const store = createPgStore(pool, { keyPrefix: "court" });

const app = new Hono<MandateEnv>();
app.post(
  "/reserve",
  taskMandate({ origin: "https://court.example", store })({ requireTask: { type: "reserve", resource: "court-3" } }),
  (c) => c.json({ ok: true }),
);
```

`keyPrefix`는 데이터베이스 하나를 나누어 쓴다. `options.now`는 `Date`나 유닉스 밀리초를 반환할 수 있다. `store.cleanup(nowSec)`는 만료된 nonce와 행동 횟수 행을 지우고 사람 칸을 정리한다.

프로세스 하나라면 `memoryStore()`로 충분하다. 프로세스가 둘 이상이면 `@task-mandate/store-conformance`를 통과한 공유 `Store`가 필요하다. `createPgStore`가 그 v0 저장소다.

`taskMandate`는 `hit(key, now) => Promise<boolean>` 형태의 `rateLimiter`를 받을 수 있다. 검사는 `verifyRequest`보다 먼저 실행된다. `false`이면 429와 `{ decision: "deny", code: "RATE_LIMITED", error: "rate-limited" }`를 반환한다. `verifyRequest`는 `RATE_LIMITED`를 만들지 않는다. 제한기가 없으면 검증으로 넘어간다. `rateLimitKey`의 기본값은 `cf-connecting-ip` 헤더에 `clientAddressKey`를 적용한 값이다. IPv4 주소는 그대로, IPv6 주소는 앞 64비트로 묶고, 헤더가 없으면 `"unknown"`이다. 이 헤더를 믿을 수 있는 곳은 Cloudflare 뒤뿐이다. 다른 프록시 뒤에서는 클라이언트가 값을 정할 수 있으니 `rateLimitKey`를 직접 넘긴다.

`packages/store-pg`의 PostgreSQL 테스트는 CI에서 PostgreSQL 17로 실행된다. 로컬에서는 `TEST_PG_URL`이 있으면 실행되고, 없으면 건너뛴다.

## PostgreSQL 파일럿

`createPgOnlineStore`에는 Ed25519 비공개 JWK인 `auditPrivateKey`가 필요하다. 첫 질의 전에 키를 검사한다. 키가 없거나 쓸 수 없으면 `CONFIG_INVALID`다. 비공개 키는 저장소 밖에 둔다.

```ts
import { taskMandateOnline, type OnlineEnv } from "@task-mandate/hono";
import { createPgOnlineStore, ensurePgSchema } from "@task-mandate/store-pg";
import { Hono } from "hono";

await ensurePgSchema(pool);
const store = createPgOnlineStore(pool, {
  auditPrivateKey,
  origin: "https://court.example",
  authorityId: "auth-1",
  seats: { "room-3": { S1: 4 } },
});

const app = new Hono<OnlineEnv>();
app.post("/pilot/v1/reservations", taskMandateOnline({
  origin: "https://court.example",
  authorityIds: ["auth-1"],
  personIssuers,
  store,
}), async (c) => {
  const pending = c.get("onlineReceipt");
  const committed = await store.commitReservation({ receiptId: pending.receiptId });
  if (!committed.ok) return c.json({ version: 1, code: committed.code }, committed.httpStatus);
  return c.json(committed.value, committed.value.status === "confirmed" ? 200 : 202);
});
```

`taskMandateOnline`은 요청을 받아들이고 대기 영수증을 남긴다. 자리는 잡지 않는다. 핸들러가 `commitReservation`이나 `releaseReservation`을 호출한다. 핸들러 오류나 2xx가 아닌 응답은 예약을 풀어 주지 않는다. `seats`는 `{ facility, slot, capacity }` 배열이어도 된다.

`listAuditPublicKeys`는 교체 전과 후의 키를 `{ keyId, publicKey, active, createdAt, retiredAtTreeSize? }`로 돌려준다. 새 감사 키를 가진 저장소는 첫 작업 때 이전에 활성이던 키를 퇴역 처리하고, 그 키의 `retiredAtTreeSize`를 그 시점의 잎 개수로 정한다. `setKeyActive(keyId, active)`는 저장된 과업이 그 키 아이디를 쓸 때만 키를 바꾼다. 누가 요청했는지는 확인하지 않으므로 호출자가 권한을 확인한다. `cleanup(nowSec, skewSec)`는 만료된 온라인 nonce, 조각, 사람 행을 지우고, 과업 종료 시각에 `skewSec`를 더한 시각이 지난 대기 영수증을 중단 처리한다. 중단마다 예산을 한 번 돌려주고 `reservation.aborted` 감사 항목을 하나 붙인다. 과업, 철회 일지, 감사 기록은 남는다.

`maxNonces`의 기본값은 50000이고 사이트의 nonce 행 수 상한이다. 상한에 이르면 새 nonce는 `503 STATUS_UNAVAILABLE`이다. 만료된 행도 `cleanup`이 지울 때까지 셈에 들어가므로 `cleanup`을 주기적으로 실행한다. `maxNoncesPerTask`의 기본값은 1024와 `maxNonces - 1` 중 작은 값이다. `maxNonces`보다 작은 양의 정수가 아니면 저장소가 `CONFIG_INVALID`다. 살아 있는 nonce가 이만큼 있는 과업은 `403 LIMIT_EXCEEDED`를 받는다. 상태와 관계없이 영수증이 `maxActions` × 8개인 과업은 새 `operationId`에 `403 LIMIT_EXCEEDED`를 받는다.

`ensurePgSchema`는 기존 데이터베이스에 0.4.0 열을 `ADD COLUMN IF NOT EXISTS`로 더한다. `tm_online_meta`에 `audit_tree_size`와 `audit_root_hash`, `tm_online_nonces`에 `task_key`와 색인, `tm_online_audit_keys`에 `retired_at_tree_size`다. 감사 항목을 붙일 때마다 새 트리 크기와 루트를 저장하고, `readTreeHead`는 기록 전체를 해시하지 않고 이 값을 읽는다. 저장된 크기가 기록과 다르면(0.3.0이 쓴 데이터베이스처럼) `readTreeHead`가 기록에서 다시 계산한다. 쓰기 트랜잭션은 `READ COMMITTED`로 실행한다.

`taskMandateOnline`의 `rateLimiter`는 `verifyOnlineRequest`보다 먼저 실행된다. 한도를 넘으면 본문은 `{ version: 1, code: "RATE_LIMITED", request_id }`이고 상태는 429다. 기본 `rateLimitKey`는 `taskMandate`와 같다.

## 이 저장소의 SQLite 파일럿 앱

`apps/pilot-site`는 비공개다. `openPilotStore`의 npm 진입점이 아니다. `@task-mandate/pilot-site`는 `src/app.ts`의 `createPilotApp`을 내보낸다. `openPilotStore`는 `apps/pilot-site/src/store/online-store.ts`에 있다.

```ts
import { personIssuerFromJwks } from "@task-mandate/core";
import { createPilotApp } from "@task-mandate/pilot-site";
import { openPilotStore } from "./store/online-store.js";

const store = openPilotStore("pilot.sqlite", {
  auditKey,
  origin: "https://court.example",
  authorityId: "auth-1",
});
store.seedSeats("room-3", "S1", 4);

const app = createPilotApp({
  origin: "https://court.example",
  authorityId: "auth-1",
  store,
  auditKey,
  handlerSecret: process.env.HANDLER_SECRET ?? "",
  personIssuers: [personIssuerFromJwks("https://idp.example", jwks)],
  resolveActor,
});
```

두 번째 import 경로는 `apps/pilot-site/src` 기준이다. `allowEphemeralAuditKey`는 시험용으로 메모리 키를 만든다. 운영에서는 빼 둔다. 저장소의 `ephemeralAuditKey`가 true인데 이 플래그가 없으면 `createPilotApp`이 거부한다. 두 호출에 같은 `auditKey`를 넘기면 키 아이디가 맞아야 한다.

`handlerSecret`은 필수이고 32자 이상이어야 한다. `allowTestAuth`의 기본값은 false다. true이면 `sessionSecret`이 필요하고, 32자 이상이어야 하며, `handlerSecret`과 달라야 한다. 더 짧은 비밀값은 `CONFIG_INVALID`다. 비밀값 비교는 길이가 달라도 일찍 끝나지 않는다. 시험 인증이 꺼져 있으면 시험 bearer 세션은 무시된다.

`maxNonces`의 기본값은 50000이고 양의 정수여야 한다. admit은 만료된 nonce를 정리한다. 정리 뒤에도 살아있는 nonce가 상한이면 결과는 `503 STATUS_UNAVAILABLE`이다. `maxNoncesPerTask`의 기본값은 1024와 `maxNonces - 1` 중 작은 값이다. `maxNonces`보다 작은 양의 정수여야 하므로 `maxNonces`는 2 이상이어야 한다. 살아 있는 nonce가 이만큼 있는 과업은 `403 LIMIT_EXCEEDED`를 받고, 그 nonce는 저장하지 않는다. 상태와 관계없이 영수증이 `maxActions` × 8개인 과업은 새 `operationId`에 `403 LIMIT_EXCEEDED`를 받는다.

`createPilotApp`은 타이머로 정리한다. `cleanupIntervalSec`의 기본값은 60이고 양의 정수여야 한다. 반환된 `app.cleanup(nowSec?)`가 `store.cleanup`을 호출한다. `store.cleanup`은 과업 종료 시각에 시계 오차를 더한 시각이 지난 대기 영수증도 중단 처리한다.

기본 제한기는 키마다 60초에 200요청이고, 키는 최대 4096개다. 만료된 구간은 지운다. 키 목록이 가득 찬 뒤에 들어온 새 키는 그런 키 전부와 함께 넘침 구간 하나(60초에 200요청)를 나눠 쓴다. 이미 구간이 있는 키는 넘침 구간에 세지 않는다. 키는 `cf-connecting-ip`에 `clientAddressKey`를 적용한 값이다. IPv4 주소는 그대로, IPv6 주소는 앞 64비트로 묶고, 헤더가 없으면 `"unknown"`이다. 제한은 예약, 확정, 감사 조회, 관리 경로, `/v0/reserve`에서 서명 검사보다 먼저 적용된다. `resolveActor`나 시험 세션으로 소유자나 발급자가 확인된 요청은 세지 않는다. 에이전트 요청과 익명 요청은 센다.

`GET /pilot`은 `Cache-Control: no-store`와, 응답마다 다른 nonce가 있는 스크립트와 스타일만 허용하는 콘텐츠 보안 정책을 보낸다. 페이지는 서명을 확인한 뒤 `auditPublicKeys`를 고정한다. 목록이 없으면 `auditPublicKey` 하나를 쓴다. 이후 헤드의 키가 고정 목록 밖이거나, 출처나 권한이 다르거나, 트리가 줄어들면 이전 헤드를 유지한다. 감사 확인 표시는 과업 응답이 서명된 항목과 맞을 때만 나오고, 항목 목록이 비어 있으면 불일치다([profiles/online-v1.md](profiles/online-v1.md)). 상태 요소는 `#audit-status`다.

`onLog`를 주면 모든 파일럿 경로에서 `{ requestId, method, path, status, code? }`를 받는다. `path`는 `/pilot/v1/tasks/:taskRef` 같은 경로 틀이다. 그래서 과업 번호, 영수증 아이디, 키 아이디는 기록되지 않는다. 어느 경로와도 맞지 않는 요청은 실제 경로를 기록한다. 콜백에는 위임장, 키, 질의 문자열, 비밀이 전달되지 않는다. 오류 JSON의 `request_id`는 같은 값이다.

SQLite의 busy나 locked 오류를 포함해 처리되지 않은 오류는 모두 오류 JSON과 함께 `503 STATUS_UNAVAILABLE`이 되고 쓰기는 거절된다.

### 경로

| 메서드와 경로 | 호출자 |
| --- | --- |
| `GET /.well-known/task-mandate` | 공개 디스커버리. `auditPublicKeys`와 `auditKeys`를 포함한다. 클라이언트는 출처, 권한, 키를 따로 고정한다. |
| `GET /pilot` | 소유자 페이지. |
| `POST /pilot/v1/tasks` | 소유자 또는 일치하는 발급자. JSON `{ consent: true, mandate }`. |
| `GET /pilot/v1/tasks/:taskRef` | 인증된 소유자 또는 발급자. `audit`, `proofs`, `treeHead`, `auditPublicKey`, `auditPublicKeys`를 포함한다. |
| `POST /pilot/v1/tasks/:taskRef/chunks` | 소유자 또는 일치하는 발급자. JSON `{ mandate }`. |
| `POST /pilot/v1/tasks/:taskRef/revoke` | 소유자 또는 일치하는 발급자. 성공은 `204`. 두 번째 철회도 `204`이고 세대는 늘지 않는다. |
| `POST /pilot/v1/reservations` | 에이전트 요청. 검증한 뒤, 미루지 않았으면 확정한다. 같은 `operationId`를 다시 보내면 저장된 영수증과 증명을 돌려준다. |
| `POST /pilot/v1/reservations/:receiptId/commit` | 사이트 핸들러. `x-pilot-handler`가 `handlerSecret`과 같아야 한다. |
| `GET /pilot/v1/audit/head` | 공개 서명 트리 헤드, `auditPublicKeys`, `auditKeys`. |
| `GET /pilot/v1/audit/consistency?from=<n>&to=<m>` | 공개 일관성 증명. `to`는 생략할 수 있다. |
| `GET /pilot/v1/audit/proof/:leafIndex` | 그 잎의 소유자 또는 발급자. 에이전트 자격은 401, 다른 소유자는 404. |
| `POST /pilot/v1/keys/:keyId/deactivate` | `aud`가 앱 출처와 같은 발급자. 그 발급자의 과업이 쓰는 키 아이디만 받는다. `204`. 다른 키 아이디는 `404`. |

`personIssuerFromJwks(iss, jwks)`는 공개 Ed25519 키만 남기고, 비공개 키 필드가 있으면 거부한다.

### 호출자와 헤더

`resolveActor`를 먼저 시도한다. 시험 bearer 세션은 `allowTestAuth`가 true일 때만 읽는다. `agent-mandate`가 있는 요청은 에이전트 행위자다. 에이전트 행위자는 과업 관리에서 `401 AUTH_REQUIRED`를 받는다.

`POST /pilot/v1/keys/:keyId/deactivate`는 그 위임 키 아이디를 비활성으로 만든다. 키 아이디는 호출한 발급자가 소유자 발급자인 저장된 과업의 본인, 에이전트, 결속 키 아이디(`onlineKeyIds`) 중 하나여야 한다. 아니면 `404 NOT_FOUND`를 반환하고 아무것도 쓰지 않는다. 감사 서명 키를 교체하지는 않는다. `store.rotateAuditKey(privateKeyJwk)`가 서명자를 바꾸고 이전 공개 키를 남기며, 퇴역하는 키에 교체 시점의 트리 크기를 기록한다. `auditPublicKeys()`는 `created_at`, 그다음 `key_id` 순이다. 디스커버리, 과업 조회, 감사 헤드, 일관성 증명, 잎 증명에 이 목록이 들어간다. `auditKeys()`는 같은 순서에 `status`와 `retiredAtTreeSize`를 더한다. 디스커버리와 감사 헤드에 들어간다.

상태를 바꾸는 관리 POST와 예약 확정은, `Origin`이 있고 설정된 출처와 다르면 거부한다. `Origin`이 없으면 받아들인다. `GET /pilot/v1/tasks/:taskRef`에는 이 검사를 적용하지 않는다.

예약 본문은 `facility`, `slot`, `seats`, `operationId`를 가진 UTF-8 JSON이다. `operationId`는 멱등 키이고 서명된 본문에 포함된다. `task.params`는 `slot`과 `seats`다. 같은 `operationId`와 같은 내용은 기존 영수증을 돌려준다. 같은 `operationId`에 다른 내용이면 `409 IDEMPOTENCY_CONFLICT`다.

`POST /pilot/v1/reservations`는 같은 요청에서 대기 영수증을 확정한다. `x-pilot-defer`가 `handlerSecret`과 같으면 영수증을 대기 상태로 남긴다. 이후 확정은 `POST /pilot/v1/reservations/:receiptId/commit`이다.

### 발급과 증명 확인

`@task-mandate/core`의 `issueOnlineMandate`가 파일럿 위임장에 서명한다. `personAttestation`이 필요하다. `requiredConstraints`의 기본값은 파일럿 제약 세 개다. `issueMandate`는 v0 함수로 남아 있다.

`verifyPinnedTreeHead(pin, head, consistencyProof?)`와 `verifyPinnedReceipt(pin, proof, consistencyProof?)`는 키가 `pin.pinnedKeys` 안에 있고 트리가 줄지 않을 때만 헤드를 받아들인다. 첫 핀은 `auditPublicKeys`로 만든 `{ pinnedKeys }`다. 트리가 커지면 `GET /pilot/v1/audit/consistency`의 일관성 증명이 필요하다. 실패하면 이전 `lastHead`를 유지한다.

`AuditPinState`에는 선택 필드 `origin`, `authorityId`, `retiredKeys`도 있다. `origin`이나 `authorityId`가 없으면 처음 받아들인 헤드의 값으로 정한다. 이후 다른 출처나 권한의 헤드는 `origin-mismatch`나 `authority-mismatch`로 거절한다. `retiredKeys`는 키 아이디를 `auditKeys`의 `retiredAtTreeSize`에 대응시킨다. 그 키가 서명한 헤드의 트리 크기가 그 값보다 크거나, 그 키가 서명한 항목의 잎 번호가 그 값 이상이면 `retired-key`로 거절한다. 크기와 루트가 `lastHead`와 같고 `at`이 더 이른 헤드는 `lastHead`를 바꾸지 않는다. `verifyTaskAuditChain`은 빈 항목 목록에 `false`를 반환한다.

## 데모 Worker

공개 데모는 파일럿 앱과 별개다. 페이지, 한도, 비밀은 [DEMO.md](DEMO.md)에 있다.

```sh
pnpm deploy:worker
```

이 명령은 `apps/demo-worker`를 Worker `task-mandate-demo`로 배포한다. 저장소에 적힌 `PERSON_ISSUERS`는 `[]`다. `REQUIRE_PERSON`이 true이면 배포할 때 `--var`로 발급자를 넣는다. `SIM_IDP_JWK`, `FACTCHAT_API_KEY`, `SIM_PRESENTER_CODE`, `RESET_TOKEN`은 Worker 비밀이다. 커밋하지 않는다.

`/sim`은 중단된 위임을 `REVOKED`로 바로 거절할 수 있다. 브라우저는 머클 포함 증명과 변조된 증명을 검사한다. `/civil`은 서명된 트리 헤드를 보여 준다. 이 페이지들은 실제 신청을 접수하지 않는다.
