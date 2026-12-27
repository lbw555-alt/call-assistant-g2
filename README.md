# 🎧 Call Secretary G2 (이븐리얼리티 G2 통화 비서)

이븐리얼리티 G2 안경으로 **통화 기록(전사·요약·약속/할 일)을 읽고, 통화 기록에 대해 말로 질문**할 수 있게 하는 프로젝트입니다.

> 2026-12-23: 기존 `Call Assistant G2`(`com.leebyeongug.callassistantg2`) 안경 앱이 계속 먹통·무한로딩으로 꼬여, 안경 앱을 **`Call Secretary G2`(`com.leebyeongug.callsecretaryg2`) v0.1.0**으로 처음부터 다시 만들어 재출시했습니다. 서버·processor·자동 요약 예약은 그대로 `call-assistant-g2-relay.onrender.com`을 씁니다.
> 2026-12-23 v0.1.1: 목록 200건으로 확대(음성 질문 줄 고정), 목록 스크롤 흔들림 제거(투명 입력 캡처 레이어 + 화면 높이에 맞춘 7줄 페이지), 상세·답변 화면에서도 R1 반지 길게 눌러 음성 질문 시작.

- Google Drive `CallRecordings` 폴더의 통화 오디오 → Gemini(`gemini-2.5-flash`)로 한국어 화자 구분 전사·요약·약속/일정 추출 → 서버에 저장
- 안경 앱: 최근 통화 목록 → 상세(핵심 요약 · 약속/할 일 · 화자 구분 전사, 페이지 넘김) → `[음성 질문하기]`(안경 마이크 녹음 → 서버 `/ask-audio` → 질문·답변 표시)
- 폰 설정 화면: 서버 주소·액세스 키 저장, 연결 테스트, 최근 통화 요약 미리보기, 텍스트/음성 질문 테스트

## 폴더 구조

```
projects/call-assistant-g2/
├── README.md                     ← 이 문서
├── render.yaml                   ← Render Blueprint (저장소 루트 기준, rootDir: server)
├── .gitignore
├── server/                       ← 통화 기록 서버 (Node.js 내장 http/fetch, 의존성 0)
│   ├── src/index.js              ← 진입점 (PORT/ACCESS_KEY/GEMINI_API_KEY/DB_PATH)
│   ├── src/app.js                ← HTTP 라우팅·인증·/calls·/calls/sync·/ask·/ask-audio
│   ├── src/store.js              ← 통화 레코드 정규화 + /tmp/calls-db.json 영속화 + idempotent upsert
│   ├── src/ask.js                ← Gemini 질의 + 키워드 검색 폴백
│   ├── src/audio.js              ← PCM→WAV 래핑, base64 디코딩, MIME 판별
│   ├── src/quotes.js             ← G2 NH 주식 시세(Yahoo chart API, 2분 메모리 캐시) + /nh/quotes
│   ├── src/nh-portfolio.js       ← G2 NH 주식 보유 종목 검증·저장 (/nh/portfolio, /tmp/nh-portfolio.json)
│   ├── src/nh-default-portfolio.json ← 기본 포트폴리오 (재시작 시 폴백)
│   ├── src/cal-routes.js         ← Calendar Tasks G2 라우터 (`/cal/*`만 처리, 나머지는 호스트로 넘김)
│   ├── src/cal-store.js          ← Calendar Tasks G2 이벤트·할 일·4분면·액션 큐 저장 (/tmp/cal-db.json)
│   ├── src/g2-control-routes.js  ← G2 Control MacroDroid 웹훅 중계 라우터 (`/g2-control/*`, /tmp/g2-control.json)
│   ├── src/dcast-routes.js       ← D-Cast G2 라우터 (`/dcast/*`, /tmp/dcast-db.json): 안경 질문 ↔ 공폰 D-Cast 답변
│   ├── src/pickle-routes.js      ← Pickle G2 단독 응답 라우터 (`/pickle/*`, /tmp/pickle-db.json): 태블릿·D-Cast 없이 서버가 Gemini로 바로 답변
│   ├── test/                     ← node --test 단위 테스트 (store/ask/audio/server/quotes/nh-quotes/nh-portfolio/cal-mount/g2-control/dcast/pickle)
│   ├── Dockerfile, .dockerignore, .env.example, render.yaml, package.json
├── even-g2-app/                  ← 이븐 G2 안경 앱 (TypeScript + Vite, package_id: com.leebyeongug.callsecretaryg2)
│   ├── app.json                  ← Even Hub 매니페스트 (이름: Call Secretary G2)
│   ├── index.html, src/main.ts, src/styles.css
│   ├── src/lib/                  ← protocol(파서·검증), format(목록/상세 페이지), audio(PCM→WAV), api, storage
│   ├── src/phone/                ← settings.ts(폰 설정 화면), voice-recorder.ts(폰 마이크 녹음)
│   ├── src/glasses/controller.ts ← 안경 화면·입력·녹음·질문 (목록/상세/녹음/답변)
│   ├── src/**/*.test.ts          ← vitest 단위·e2e 테스트
│   └── call-secretary-g2.ehpk    ← 패키징 결과물 (downloads/call-secretary-g2-v0.1.1.ehpk)
└── processor/
    ├── process_calls.py          ← Drive CallRecordings → Gemini 전사·요약 → 서버 동기화
    └── test_process_calls.py     ← python3 -m unittest 단위 테스트
```

## 서버 API (`server/`)

Render 무료 플랜 Docker 배포용. `ACCESS_KEY`가 설정되면 `/calls`, `/calls/sync`, `/ask`, `/ask-audio`와 `/cal/*`는 `x-access-key: <ACCESS_KEY>` 헤더(또는 `Authorization: Bearer <ACCESS_KEY>`)가 필요합니다. `ACCESS_KEY`가 비어 있으면 로컬 개발용으로 인증을 끕니다. `/health`, `/nh/quotes`와 `GET /nh/portfolio`는 공개입니다.

| 메서드·경로 | 요청 | 응답 |
|---|---|---|
| `GET /health` | — | `{ "ok": true, "callsCount": 1, "updatedAt": 1766390400000 }` |
| `GET /calls` | 헤더 인증, 선택 `?offset=0&limit=200` | `{ "ok": true, "callsCount": 1, "updatedAt": …, "calls": [CallRecord…] }` — `limit`/`offset`을 주면 최신순 페이지 슬라이스와 `total`, `offset`, `limit`, `hasMore`를 함께 반환 |
| `POST /calls/sync` | 통화 배열 / `{ "calls": [...] }` / `{ "call": {...} }` / 통화 객체 하나. `{ "replace": true, "calls": [...] }`이면 목록에 없는 기존 기록을 삭제하고 정확히 일치시킴 | `{ "ok": true, "upserted": 1, "rejected": 0, "callsCount": 1, "updatedAt": … }` (`replace`면 `removed`, `replaced` 포함) |
| `POST /ask` | `{ "question": "항공편은 언제 출발해?" }` | `{ "ok": true, "question": …, "answer": …, "source": "gemini" \| "fallback", "usedCalls": [...] }` |
| `POST /ask-audio` | JSON `{ "audioBase64": "...", "mimeType": "audio/wav" }` 또는 바이너리 본문(`Content-Type: audio/wav \| audio/webm \| audio/pcm; rate=16000`) | `{ "ok": true, "question": "받아쓴 질문", "answer": "답변", "source": "gemini" \| "unavailable" \| "error" }` |
| `GET /nh/quotes` | **공개(인증 없음)**, `?symbols=SPY,005930.KS,KRW=X` (최대 40종목) | `{ "ok": true, "service": "nh-stock-g2-quotes", "version": "0.1.0", "asOf": …, "quotes": { SYMBOL: { symbol, price, prevClose, change, changePercent, currency, name, marketTime, stale? } }, "missing": [...], "stale": [...], "fx": { symbol: "KRW=X", rate, prevClose, change, changePercent, marketTime, stale } }` — G2 NH 주식 안경 앱용 Yahoo Finance 시세(2분 메모리 캐시, 실패 시 30분 stale 폴백). 잘못된 티커는 `400 invalid_symbol`, 없으면 `400 symbols_required` |
| `GET /nh/portfolio` | **공개(인증 없음)** | `{ "ok": true, "updatedAt": "2026-12-24T00:29:00+09:00", "portfolio": { version, updatedAt, source?, accounts: [{ id, name, currency, cash?, note?, holdings: [{ symbol, name, qty, avgPrice, note? }] }] } }` — G2 NH 주식 안경 앱이 서버의 보유 종목을 받아감. `/tmp/nh-portfolio.json`(기본 `/tmp`)에 저장된 값 → 없으면 `src/nh-default-portfolio.json` 기본값 |
| `POST /nh/portfolio` (`PUT` 가능) | 헤더 인증(`x-access-key`), `{ "portfolio": { … } }` | 검증(앱의 `validatePortfolio`와 동일 규칙) 후 메모리 + `/tmp/nh-portfolio.json`에 저장하고 `{ "ok": true, "updatedAt": <ISO>, "portfolio": { …, updatedAt } }` 반환. 형식 오류는 `400 invalid_portfolio` + `errors[]`, `portfolio` 없으면 `400 portfolio_required` |

**CallRecord 필드**: `id`, `fileName`, `recordedAt`(ISO), `title`, `participants[]`, `summary`, `actionItems[]`, `events[]`(`{ title, date, time, location }`), `transcript[]`(`{ speaker, text }`), (`processedAt` 선택).

**Calendar Tasks G2 (`/cal/*`, `projects/calendar-tasks-g2/server/src`에서 병합)**: 같은 `ACCESS_KEY`로 인증하며 `/tmp/cal-db.json`(`CAL_DB_PATH`로 변경 가능)에 저장합니다. `GET /cal/state`(이벤트·활성 할 일·4분면 카운트), `POST /cal/state/sync`(`{ replace: true, events, tasks }` 미러 교체), `POST /cal/tasks/action`(`{ id, action: complete|move|delete, quadrant? }`), `GET /cal/actions?status=pending|applied|failed|all`, `POST /cal/actions/ack`. 자세한 형식은 `projects/calendar-tasks-g2/README.md` 참고.

**G2 Control (`/g2-control/*`, G2-Hub MacroDroid 웹훅 중계)**: 같은 `ACCESS_KEY`로 인증하며 `/tmp/g2-control.json`(`G2_CONTROL_DB_PATH`로 변경 가능)에 저장합니다.

| 경로 | 요청 | 응답 |
| --- | --- | --- |
| `GET /g2-control/config` | 헤더 인증 | `{ ok: true, webhookConfigured, config: { webhookUrl, bright, auto, height, dist, memo, updatedAt, lastTrigger } }` (기본값 `bright 50, auto false, height 6, dist mid, memo ""`) |
| `POST /g2-control/config` | 헤더 인증, 부분 `{ webhookUrl?, bright?, auto?, height?, dist?, memo? }` | 저장된 전체 `config`. `webhookUrl`은 `https://trigger.macrodroid.com/…`만 허용(`400 invalid_webhook_url`), `bright` 0~100, `height` 0~12 정수, `dist` `near|mid|far` |
| `POST /g2-control/trigger` | 헤더 인증, `{ cmd, value?, ... }`. `cmd`: `display` · `bright` · `auto` · `height` · `dist` · `show_notif` · `clear_glass` · `memo` | 저장된 MacroDroid 웹훅으로 GET 요청 전달 후 `{ ok: true, forwarded: true, cmd, summary, params, config, triggeredAt }`. 웹훅 미설정이면 `400 webhook_not_configured` + 안내 메시지, 전달 실패면 `502 webhook_failed` |

MacroDroid 웹훅 파라미터는 기존 G2-Hub 웹(`lbw555-alt/G2-Hub docs/index.html`) 규격과 같습니다: `action=display&brightness=<0-100>&height=<0-12>&distance=<near|mid|far>&auto=<0|1>`, `action=show_notifications`, `action=clear_notifications`, `action=memo&memo=<문구>`(대시보드 메모, 매크로에 분기가 있을 때 동작). 밝기 프리셋을 고르면 `auto`는 0으로 꺼집니다. 무료 Render가 재시작되어 `/tmp/g2-control.json`이 비어도, 폰의 G2 Control 앱이 로컬에 저장해 둔 웹훅 URL을 `POST /g2-control/config`로 다시 올려 자동 복구합니다.

**D-Cast G2 (`/dcast/*`, 안경 ↔ 공폰 D-Cast 중계)**: 같은 `ACCESS_KEY`로 인증하며 `/tmp/dcast-db.json`(`DCAST_DB_PATH`로 변경 가능)에 최근 질문 50건을 저장합니다. 안경 앱 `D-Cast G2`(`projects/d-cast-g2/even-g2-app`)가 질문을 올리면, 공폰의 D-Cast(`projects/d-cast-g2`, `lbw555-alt/d-cast-g2`)가 `/dcast/pending`을 5초마다 폴링해 텔레그램 메시지와 똑같이 라우터에 넣고, AI별 답변·리더 최종 결론·상태를 `/dcast/messages`로 올려 안경 화면에 바로 뜨게 합니다.

| 경로 | 요청 | 응답 |
| --- | --- | --- |
| `POST /dcast/ask` | 헤더 인증, `{ text \| question, source? }` (최대 2,000자) | `{ ok: true, questionId, question: { id, text, source, status: "pending", createdAt, answers: [], conclusion: "", … } }`. 빈 질문 `400 text_required`, 너무 길면 `400 text_too_long` |
| `POST /dcast/ask-audio` | 헤더 인증, JSON `{ audioBase64, mimeType, format?, sampleRate? }` 또는 바이너리 본문(WAV/WebM/PCM) | Gemini로 질문만 받아써 `POST /dcast/ask`와 같은 질문을 만들고 `{ ok: true, transcribed: true, text, questionId, question }`. `GEMINI_API_KEY` 없으면 `503 stt_unavailable`, 인식 실패는 `502 stt_failed` |
| `GET /dcast/pending` | 헤더 인증, 선택 `?pop=1&limit=10` | `{ ok: true, count, questions: [{ id, text, source, createdAt }] }` — `status: pending` 질문만 오래된 순. `pop=1`/`true`면 돌려준 질문을 `delivered`로 바꿔 한 번만 나가게 함 |
| `POST /dcast/pending/ack` | 헤더 인증, `{ ids: ["q-1", …] }` (또는 `{ id }` / 배열) | `{ ok: true, acked: [...], count }` — pop 없이 받은 질문을 `delivered`로 표시 |
| `POST /dcast/messages` | 헤더 인증, 메시지 하나 / 배열 / `{ messages: [...] }`. 메시지: `{ questionId?, agentId?, agentName?, kind?, text?, append?, final?, status? }` — `kind`: `answer`(기본, 같은 `agentId`는 교체·`append:true`면 이어 붙임) · `conclusion`(`summary` 별칭, 리더 최종 결론 → 질문 `done`) · `notice`(`status` 별칭, 상태 안내). `questionId`가 없으면 가장 최근 질문에 붙음 | `{ ok: true, accepted, rejected, questionId, question }`. 없는 질문 `400 question_not_found`, 빈 메시지 `400 text_required` |
| `GET /dcast/state` | 헤더 인증, 선택 `?limit=10`(최대 30), `?questionId=q-1` | `{ ok: true, updatedAt, count, activeQuestionId, active, questions: [{ id, text, source, status, createdAt, updatedAt, deliveredAt, conclusion, conclusionAt, answers: [{ agentId, agentName, kind, text, createdAt, updatedAt }], notices: [{ text, createdAt }], noticeCount }] }` (최신 질문부터) |

질문 `status`는 `pending`(안경이 올림) → `delivered`(공폰이 pop/ack) → `working`(답변·안내 도착) → `done`(결론 도착 또는 `final:true`) 또는 `error` 순으로 바뀝니다.

**Pickle G2 단독 모드 (`/pickle/*`, 태블릿·D-Cast 없이 서버가 직접 답변)**: 안경 앱 `Pickle G2`(`projects/pickle-g2/even-g2-app`, v0.1.1 이상, 사진·캡처 기능은 v0.1.3 이상)가 쓰는 경로로, `/dcast/*`와 완전히 분리된 저장소(`/tmp/pickle-db.json`, `PICKLE_DB_PATH`로 변경 가능)와 라우터를 씁니다. 질문이 오면 다른 폴링 없이 서버가 즉시 답을 만듭니다: 서버 내부 저장소에 이미 있는 사용자 컨텍스트 — 구글 캘린더 일정·할 일(`/cal/state`의 `CalStore`, 오늘부터 45일 일정 + 미완료 할 일), NH투자증권 보유 종목(`/nh/portfolio`의 `PortfolioStore`), 최근 통화 요약(`/calls`의 `CallStore`, 최신 8건) — 를 요약해 오늘 날짜(Asia/Seoul)와 함께 `GEMINI_API_KEY`의 Gemini에 보내고, 안경 화면용 평문(마크다운 `**`·`##`·코드펜스 등 제거, 1,000자 이내) 답을 만들어 질문과 함께 저장합니다.

**사진·화면 캡처 질문 (v0.1.3)**: 안경에 카메라가 없으므로 폰 MacroDroid가 사진을 서버로 올리면 서버가 메모리에만 5분(`PHOTO_TTL_MS`) 보관하며 Gemini 멀티모달(`inline_data`)로 함께 봅니다. 파일로는 저장하지 않습니다.

- **MacroDroid 설정**: 트리거 `사진 촬영` → 동작 `HTTP 요청 GET https://call-assistant-g2-relay.onrender.com/pickle/photo?code=call-assistant-g2&path={photo_file_path}` (응답을 변수에 담고 “완료 시까지 다음 동작으로 진행하지 않음” 체크) → 조건 응답 = `1` → 동작 `HTTP 요청 POST` 같은 주소, 본문 `file://{photo_file_path}`, 형식 `image/jpeg`(반드시 END IF 안쪽).
- **GET `/pickle/photo?code=<ACCESS_KEY>&path=<경로>`**: 인증은 쿼리 `code` 또는 헤더 `x-access-key`/`Authorization: Bearer`(불일치 `401`). `path`에 `screenshot`·`스크린샷`·`캡처`·`screen_capture`(대소문자 무시)가 들어 있으면 최근 2분 안에 “캡처 봐 줘” 등으로 열린 캡처 창(`captureWindowUntil > now`)이 있을 때만 평문 `1`, 아니면 `0`. 일반 카메라 사진이거나 `path`가 비면 항상 `1`.
- **POST `/pickle/photo?code=<ACCESS_KEY>&path=<경로>`**: 같은 인증. 본문은 바이너리 이미지(`image/jpeg`·`image/png`·`image/webp`·`image/heic`, 최대 12MB) 또는 JSON `{ data, mimeType }`(base64, `data:` URL 허용). 메모리에 5분 보관(`capturedAt`, `isScreenshot`), 대기 중인 질문이 있으면 즉시 전달. 지원하지 않는 형식 `415`, 빈 본문 `400`, 용량 초과 `413`.
- **질문 매칭** (`/pickle/ask`, `/pickle/ask-audio` 공통): ① 캡처 요청(`캡처 봐`, `화면 봐`, `스크린샷` 등) → 2분 캡처 창을 열고 최근 2분 내 스크린샷이 있으면 즉시, 없으면 최대 45초 대기 후 도착하면 Gemini 호출, 미도착 시 `"2분 안에 화면 캡처를 찍고 다시 물어보세요."` ② 메모리에 5분 이내 사진이 있고 사진 질문이거나 일정·통화·주식 키워드가 없는 짧은 이어 묻기면 그 사진을 첨부 ③ 사진이 없는데 사진 질문(`이게 뭐`, `이거 뭐`, `사진`, `찍었`, `올렸`, `문제 풀`, `얼마`, `칼로리`, `번역` 등)이면 최대 45초 대기 후 도착 시 답변, 미도착 시 `"사진이 아직 안 올라왔어요. 폰으로 찍고 다시 물어보세요."` ④ 일반 질문은 사진 없이 기존대로. 대기 결과 안내 답변은 `source: "timeout"`.
- `/pickle/state`의 각 질문과 `/pickle/ask`·`/pickle/ask-audio` 응답에는 `hasPhoto: boolean`(그 답변에 사진을 썼는지)이 포함됩니다.

| 경로 | 요청 | 응답 |
| --- | --- | --- |
| `POST /pickle/ask` | 헤더 인증, `{ text \| question, source? }` (최대 2,000자) | 질문 즉시 저장(`status: "working"`) → 답 생성 → `{ ok: true, questionId, question, text, answer, transcribed: false, source: "gemini" \| "fallback", model, contextSources }`. `question`은 `/pickle/state`와 같은 형식으로 `status: "done"`, `conclusion`·`answers[0].text`에 답이 들어 있음. `GEMINI_API_KEY`가 없으면 통화 기록 키워드 폴백(`source: "fallback"`), Gemini 호출 실패는 질문을 `status: "error"`(안내 `notices`)로 남기고 `502 answer_failed` |
| `POST /pickle/ask-audio` | 헤더 인증, JSON `{ audioBase64, mimeType, format?, sampleRate?, source? }` 또는 바이너리 본문(WAV/WebM/PCM) | Gemini로 받아쓴(`transcribeWithGemini`) 질문을 바로 `/pickle/ask`와 같은 흐름으로 답변까지 만들고 `{ ok: true, transcribed: true, text, questionId, question, answer, source, model, mimeType, contextSources }`. `GEMINI_API_KEY` 없으면 `503 stt_unavailable`, 인식 실패 `502 stt_failed`, 답변 생성 실패 `502 answer_failed`(받아쓴 `text`·`questionId` 포함) |
| `GET /pickle/state` | 헤더 인증, 선택 `?limit=15`(최대 30) | `{ ok: true, service, version, mode: "standalone", updatedAt, count, activeQuestionId, active, questions }` — `/dcast/state`와 같은 질문 형식(최신 질문부터), 각 질문에 `hasPhoto` |
| `GET /pickle/photo` | 쿼리 `code` 또는 헤더 인증, `?path=<파일 경로>` | 평문 `1`(지금 올려도 됨) 또는 `0`(스크린샷 경로인데 캡처 창이 닫혀 있음) |
| `POST /pickle/photo` | 쿼리 `code` 또는 헤더 인증, `?path=<파일 경로>`, 바이너리 이미지 또는 JSON `{ data, mimeType }` | `{ ok: true, mimeType, bytes, capturedAt, isScreenshot }` — 메모리 5분 보관, 대기 중인 질문 즉시 깨움 |
| `DELETE /pickle/state` | 헤더 인증 | 저장된 질문·답변 기록을 모두 지우고 `{ ok: true, cleared }` (시험 후 정리용) |

- 단독 모드 질문 `status`는 `working`(답 만드는 중) → `done`(답 도착) 또는 `error`(답 생성 실패)입니다. 서버가 답을 만들던 중 재시작되면 그 질문은 불러올 때 `error`로 바뀝니다.
- 답변 프롬프트(`PICKLE_SYSTEM_PROMPT`)는 스마트 안경 화면을 전제로 “결론부터, 6줄·400자 이내 평문, 마크다운 금지, 오늘 날짜(Asia/Seoul) 기준 날짜 계산, 서버 데이터에 없는 내용은 지어내지 않기, 주식 현재가·수익률은 시세 데이터가 없으므로 모른다고 안내”를 지시합니다.

- **최대 보관 건수**: 서버는 통화 기록을 5,000건까지 보관합니다(`store.js` `MAX_CALLS = 5000`, 넘으면 오래된 것부터 삭제). `POST /calls/sync` 본문 한도는 16 MB이고, processor는 3,000건 이상도 2 MB 이하 청크로 나눠 보냅니다.
- **영속화**: `DB_PATH`(기본 `/tmp/calls-db.json`)에 원자적(임시 파일 → rename)으로 저장합니다. Render 무료 컨테이너는 재시작 시 `/tmp`가 비워지므로, processor가 실행될 때마다(신규 파일이 없어도) 전체 목록을 `/calls/sync`로 다시 밀어 넣어 복구합니다. 같은 `id`는 덮어쓰기(upsert)라 몇 번을 보내도 안전합니다.
- **NH 보유 종목 영속화**: `POST /nh/portfolio`로 저장한 포트폴리오는 `/tmp/nh-portfolio.json`에 원자적으로 기록되고, 재시작으로 `/tmp`가 비면 이미지에 포함된 `src/nh-default-portfolio.json`(G2 NH 주식 앱의 기본 포트폴리오와 동일)으로 자동 폴백합니다. 기본 포트폴리오는 재배포 후에도 사라지지 않습니다.
- **`POST /ask`**: `GEMINI_API_KEY`가 있으면 저장된 통화 기록 컨텍스트(최신 통화부터 최대 12,000자)와 함께 `gemini-2.5-flash`에 질문합니다. 키가 없거나 Gemini 호출이 실패하면 제목·참석자·요약·할 일·약속·전사에서 질문 키워드를 찾아(한국어 조사 제거) 관련 통화를 요약하는 폴백 답변을 반환합니다.
- **`POST /ask-audio`**: 오디오를 `inline_data`로 Gemini에 보내 (1) 질문 받아쓰기와 (2) 통화 기록 기반 답변을 JSON으로 받습니다. 원시 PCM(16 kHz s16le mono)은 서버가 44바이트 WAV 헤더를 붙여 보냅니다. `GEMINI_API_KEY`가 없으면 `source: "unavailable"`과 안내 메시지를 반환합니다.
- 최대 본문: JSON 4 MB, 오디오 15 MB. CORS 허용(`Access-Control-Allow-Origin: *`, 헤더 `Content-Type, x-access-key, Authorization`).

## 안경 앱 (`even-g2-app/`)

- **매니페스트**: `package_id` `com.leebyeongug.callsecretaryg2`, `name` `Call Secretary G2`, `version` `0.1.1`, `min_sdk_version` `0.0.16`, `min_app_version` `2.5.0`. 권한: `network`(whitelist `https://call-assistant-g2-relay.onrender.com`, `https://*.onrender.com`), `g2-microphone`.
- **폰 설정 화면** (`index.html` + `src/phone/settings.ts`):
  - 서버 주소·액세스 키를 저장합니다(Even 앱 WebView에서는 브리지 저장소, 브라우저 미리보기에서는 `localStorage`).
  - **저장** → `GET /health` + `GET /calls`로 연결을 확인하고 최근 통화 5건(날짜·제목 `[약속]` 배지·요약·참석자·약속)을 미리 보여줍니다. **연결 테스트**/**요약 새로고침** 버튼으로 다시 확인합니다.
  - **질문 테스트**: 텍스트 질문 → `POST /ask`, `🎤 음성 질문 (폰 마이크)` → 브리지 `audioControl(true, AudioInputSource.Phone)`(브라우저 미리보기에서는 `getUserMedia` + `MediaRecorder` WebM)로 녹음해 `POST /ask-audio` → 질문·답변·출처 표시.
- **안경 화면** (`src/glasses/controller.ts`):
  - **화면 구조(2컨테이너)**: 전체 화면 `TextContainerProperty` 2개를 씁니다 — ① `evt`(`containerID` 1, content `' '`, `isEventCapture: 1`, zOrder 1)는 투명한 입력 캡처 레이어, ② `main`(`containerID` 2, `isEventCapture: 0`, zOrder 2)는 실제 글자가 보이는 컨테이너입니다. 보이는 컨테이너가 입력을 캡처하면 안경 펌웨어가 스와이프마다 그 컨테이너를 자체 스크롤·바운스시켜 우리가 커서를 다시 그릴 때 화면이 흔들리므로, 스크롤이 없는 투명 레이어가 입력을 받고 `main`은 `textContainerUpgrade`로만 갱신합니다. 같은 내용이면 업그레이드를 보내지 않습니다. 앱이 열리면 먼저 `createStartUpPageContainer`로 '불러오는 중' 화면을 만들고, 서버가 잠들어 첫 요청이 실패하면 오류 화면을 보여 주고 8초마다 백그라운드 재시도합니다.
  - **화면 맞춤**: G2 캔버스 576×288(패딩 4 → 안쪽 568×280, 줄 높이 27px → **10줄**)에 맞춰 모든 줄을 미리 계산해 자릅니다(`src/lib/format.ts`: 글자 폭 표로 `WRAP_WIDTH` 560px 안에 줄바꿈, 페이지당 최대 7줄·700바이트). 펌웨어가 자체적으로 줄바꿈하거나 스크롤할 일이 없습니다. 글자 폭 표는 `@evenrealities/pretext`(개발용 의존성)로 실측 검증합니다.
  - **목록**: 헤더(`통화 비서 12/200 · 탭: 열기`) + 구분선 + **항상 3번째 줄에 고정된 `[음성 질문하기] · R1 길게`** + 통화 6줄 = 9줄. 최근 통화 최대 **200건**(서버는 5,000건까지 보관, `GET /calls?limit=200`으로 페이지 조회 가능), 커서가 가운데에 머물며 목록이 스크롤됩니다. 통화가 없으면 안내 텍스트(탭: 새로고침).
  - **상세**: 헤더(`2/7 · 날짜 · 제목`, 페이지 번호를 맨 앞에 두어 잘려도 남음) / 구분선 / 본문 7줄 / 푸터(`위아래: 페이지 · R1 길게: 질문 · 탭: 목록`). `[핵심 요약]` / `[약속 · 할 일]` / `[전사]`(화자 구분). 스크롤(위/아래)로 페이지 넘김, **탭 또는 두 번 탭 → 목록 복귀**.
  - **음성 질문**: 목록의 고정된 `[음성 질문하기]`를 선택하거나, **목록·상세·답변 화면 어디서든 R1 반지 길게 누르기(시작)/떼기(끝)** 로 안경 마이크(`AudioInputSource.Glasses`) 녹음 시작 → 열 수 없으면 폰 마이크(`AudioInputSource.Phone`)로 폴백. **탭: 질문 끝내기**(빈손 2번 탭 취소, 최대 30초 자동 종료) → PCM을 WAV로 감싸 `POST /ask-audio` → 답변 화면(`질문: …`, 답변, 출처는 헤더에 `답변 · 키워드 검색`/`안내` 등으로 표시). **탭 → 목록 복귀**.
  - 설정이 없으면 설정 안내 화면, 서버에 연결하지 못하면 오류 화면(탭: 다시 불러오기)을 표시합니다.

## processor (`processor/process_calls.py`)

환경변수: `GEMINI_API_KEY`(필수), `CALL_SERVER_URL`(선택), `CALL_ACCESS_KEY`(서버 `ACCESS_KEY`), `CALL_DATA_DIR`(기본 `<workspace>/data/call-assistant`), `CALL_FORCE_INLINE=1`(항상 inline base64 사용).

실행 예 (vault의 `GEMINI_API_KEY` 비밀값을 명령줄에서 이름으로 읽어 주입):

```bash
GEMINI_API_KEY="$GEMINI_API_KEY" \
CALL_SERVER_URL=https://call-assistant-g2-relay.onrender.com \
CALL_ACCESS_KEY=<Render ACCESS_KEY> \
python3 projects/call-assistant-g2/processor/process_calls.py
```

동작 순서:

1. `gog drive --account lbw555@gmail.com search "'1QQSIgYQJ_e8x-NEWKSHZM0wgi4h779yb' in parents and trashed = false" --raw-query --max 200`으로 `CallRecordings` 폴더를 조회하고, `nextPageToken`을 따라가며 **전체 페이지**를 모읍니다(최신순 유지, 3,000건 이상).
2. `data/call-assistant/processed_ids.json`에 없는 신규 오디오 파일(확장자·`audio/*` MIME 기준)만 최신순으로 고릅니다. 크기가 64 MiB를 넘어 내려받을 수 없는 파일(런타임 다운로드 응답 한도)은 건너뛰고 `data/call-assistant/skipped_oversized.json`에 id·이름·크기·사유를 기록해 다음 실행에서 다시 시도하지 않습니다. Gemini가 빈 응답을 돌려준 파일(`finishReason RECITATION` 등)은 빈 기록을 저장하지 않고 `data/call-assistant/failed_records.json`에 시도 횟수를 기록하며, 2회 실패한 파일은 대기열에서 제외합니다. 한 모델의 무료 일일 한도가 끝나면 다음 모델로 넘어갑니다(`GEMINI_FALLBACK_MODELS`, `CALL_GEMINI_MODELS` 환경변수로 덮어쓰기).
3. `gog drive --account lbw555@gmail.com download <id> --out data/call-assistant/audio/<id>_<파일명> --overwrite`로 받습니다.
4. Gemini `gemini-2.5-flash`에 보냅니다 — 14 MB 이하는 `inline_data`, 그보다 크면 Files API(리줌 가능 업로드 → ACTIVE 대기 → `file_data` → 삭제). 프롬프트가 JSON 하나만 출력하도록 요구합니다: `title`, `participants`, `summary`, `actionItems`, `events`(`{title,date,time,location}`), `transcript`(`{speaker,text}`).
5. 결과를 정규화해 `data/call-assistant/calls.json`에 누적(같은 id는 대체)하고 `processed_ids.json`을 갱신합니다. 받은 오디오 임시 파일은 처리 후 삭제합니다.
6. `CALL_SERVER_URL`이 있으면 `calls.json` 전체를 `POST /calls/sync`로 2 MB 이하 청크로 나눠 보냅니다(신규 파일이 없어도 매 실행마다 → 서버 재시작 복구). 저장 직전에 디스크의 `calls.json`·`processed_ids.json`을 다시 읽어 병합하므로 동시에 도는 배치/예약 작업의 기록을 덮어쓰지 않습니다.
7. stdout에 결과 JSON을 출력합니다:
   ```json
   {
     "ok": true,
     "processed": [{ "id": "…", "fileName": "…", "title": "…" }],
     "skipped": 0,
     "new_events": [{ "callId": "…", "fileName": "…", "callTitle": "…", "title": "…", "date": "…", "time": "…", "location": "…" }],
     "errors": [],
     "calls_total": 1,
     "synced": true
   }
   ```
   `new_events`를 보고 백곰이 사용자에게 캘린더 등록 여부를 확인합니다. 실패한 파일은 `errors`에 담고 다음 파일을 계속 처리합니다.

## 검증 결과 (이 작업 환경에서 실제 실행)

| 항목 | 결과 |
|---|---|
| 서버 테스트 (`cd server && node --test test/*.test.js`, node:test) | **108개 전체 통과** (2026-12-27 사진·캡처 테스트 11개 추가) — 정규화·upsert 멱등성·파일 영속화/손상 복구, 키워드 폴백·컨텍스트 한도·Gemini 요청/응답 목 모킹, PCM→WAV, HTTP `/health`·인증(401)·`/calls`·`/calls/sync`·`/ask`·`/ask-audio`·404/405/413/CORS·재시작 후 유지, `/nh/quotes` 시세, `/nh/portfolio` 기본값·인증 저장·디스크 재시작 복구·검증 오류, `/cal/*` 마운트(인증·sync·action·ack, 기존 라우트 유지), `/pickle/*` 단독 답변·사진 매칭(캡처 창·45초 대기·5분 보관·hasPhoto) |
| 안경 앱 테스트 (`cd even-g2-app && npm test`, vitest) | **49개 전체 통과** (5개 파일, v0.1.1) — 프로토콜 파서/설정 검증 8, 포맷/줄바꿈/페이지네이션 17(pretext 실측으로 모든 줄이 568px 안 1줄인지 검증), 오디오 6, API 클라이언트(실제 서버와 e2e) 4, `CallAssistantController` e2e 14(목록·200건 확대·고정 음성 줄·흔들림 방지 캡처 레이어·중복 렌더 생략·상세 페이지 넘김·R1 길게 누르기 상세/답변에서 음성 질문·폰 마이크 폴백·로딩 화면 먼저 그리기·미연결 오류 화면) |
| 안경 앱 빌드 (`npm run build`) | **성공** (`tsc --noEmit` + `vite build`, 번들 120KB 유지 — pretext는 테스트 전용) |
| `.ehpk` 패키징 (`npx evenhub pack app.json dist -o ../../../downloads/call-secretary-g2-v0.1.1.ehpk`) | **성공** — `downloads/call-secretary-g2-v0.1.1.ehpk` |
| processor 단위 테스트 (`cd processor && python3 -m unittest`) | **17개 전체 통과** — gog JSON 파싱·검색 명령·다운로드·파일 필터·프롬프트·Gemini inline/Files API 목 모킹·정규화·sync·전체 흐름·신규 없음·파일 오류 계속 |
| processor 실제 실행(Drive 조회, 키 없이 `--limit 0`) | **성공** — `CallRecordings` 폴더 현재 파일 0개, `{"ok": true, "processed": [], "calls_total": 0}` |

> 실제 통화 오디오로 Gemini 전사·요약을 돌리는 것과 G2 실기 테스트(마이크·목록·스크롤)는 이 환경에 오디오 파일·G2 기기가 없어 미실행입니다. `CallRecordings`에 통화를 올린 뒤 processor를 실행하면 됩니다.

## 다음 단계 (Render 배포 · Even Hub 업로드)

### 1) Render 배포

1. 저장소 https://github.com/lbw555-alt/call-assistant-g2 를 기준으로 Render → **New → Blueprint** → 저장소 선택 → Blueprint path `render.yaml` → **Apply**.
2. 환경변수 `ACCESS_KEY`(12자 이상 권장)와 `GEMINI_API_KEY`(vault의 Gemini 키)를 입력합니다. Render가 `PORT=10000`을 자동 주입합니다.
3. 배포 후 `https://call-assistant-g2-relay.onrender.com/health`가 `{"ok":true,"callsCount":0,"updatedAt":0}`을 반환하는지 확인합니다.
4. 서비스 이름을 다르게 정했다면 `even-g2-app/app.json`의 `permissions[0].whitelist`와 `src/lib/protocol.ts`의 `DEFAULT_SERVER_URL`을 실제 주소로 바꾸고 `npm run pack`으로 다시 패키징합니다.
5. Render 무료 플랜은 15분 무요청 시 슬립합니다(첫 요청이 수십 초 걸릴 수 있음). 재시작으로 `/tmp/calls-db.json`이 비면 processor를 한 번 실행해 `/calls/sync`로 전체 목록을 다시 올립니다.

### 2) Even Hub 앱 업로드 (브라우저 대신 CLI, 로그인 필요)

1. 대화형 터미널에서 Even Realities 계정 로그인: `npx evenhub login` (비밀번호 입력이 필요해 에이전트가 대신 못 함 — 사용자가 직접).
2. 업로드:
   ```bash
   cd even-g2-app
   npx evenhub create call-secretary-g2.ehpk --name "Call Secretary G2" --tagline "통화 요약·전사 읽기, 음성 질문"
   npx evenhub testers add <본인 이메일>
   npx evenhub promote 0.1.1 --to beta
   ```
   (아이콘은 생략 시 임시 아이콘이 들어가며, 정식 제출 시 24×24 PNG — 불투명 `#F4F4F4` 2×2 블록 규칙 — 를 `--icon icon.png`로 지정합니다.)
3. Even 앱 → Me → Beta tester → 설치 → 앱 실행 → 휴대폰 설정 화면에서 서버 주소·액세스 키 입력 → **저장** → **연결 테스트**로 통화 수 확인.
4. 안경에서 앱 실행 → 목록 → 통화 선택(상세) / `[음성 질문하기]`(질문 녹음 → 탭 → 답변).

## 사용 시 알아둘 점 / 한계

- **서버 저장소**: Render 무료 컨테이너의 `/tmp/calls-db.json`은 컨테이너가 재시작/재배포되면 사라집니다. processor가 실행될 때마다 전 목록을 다시 밀어 넣어 복구하지만, 오디오 원본은 Drive에 남아 있습니다.
- **`GEMINI_API_KEY`가 없을 때**: `/ask`는 키워드 검색 폴백으로 답하고, `/ask-audio`는 "GEMINI_API_KEY가 필요합니다" 안내를 반환합니다.
- **`ACCESS_KEY`가 없을 때**: 서버는 인증을 끄고 모든 요청을 허용합니다(로컬 개발 전용).
- **안경 마이크 녹음**: `audioControl(true, AudioInputSource.Glasses)`는 `createStartUpPageContainer` 성공 후에만 동작합니다. 실패하면 앱이 자동으로 `AudioInputSource.Phone`으로 폴백합니다. 녹음은 최대 30초, 0.2초 미만은 "너무 짧습니다"로 안내합니다.
- **설정 저장소**: 새 앱은 `callSecretaryServerUrl`/`callSecretaryAccessKey` 키에 저장하므로 이전 `Call Assistant G2`의 설정과 섞이지 않습니다. 처음 설치 후 폰 설정 화면에서 서버 주소(`https://call-assistant-g2-relay.onrender.com`)와 액세스 키(`call-assistant-g2`)를 다시 한 번 저장해야 합니다.
- **G2 TextContainer 한도**: 화면 안쪽 568×280(줄 높이 27px → 10줄)에 맞춰 본문 페이지를 7줄·700바이트 이하로 미리 접고, 각 줄은 560px 안으로 잘라 펌웨어 줄바꿈·스크롤을 유발하지 않습니다. `textContainerUpgrade` 총 길이는 950바이트 이하(SDK 2,000자 한도 및 시뮬레이터 999바이트 한도 아래).
- **Drive 폴더**: `CallRecordings`(`1QQSIgYQJ_e8x-NEWKSHZM0wgi4h779yb`, lbw555@gmail.com) — 3,000건 이상의 통화 녹음(.m4a)이 있으며, processor가 페이지네이션으로 전체를 조회합니다.
