# Blackbear G2 Suite (`com.leebyeongug.g2suite`)

Even Realities G2 안경 앱 — **Live 실시간 AI 대화·양방향 통역(한↔영)** + **실전형 회의록 녹음**을
한 메뉴에 통합한 앱. 서버는 `call-assistant-g2-relay`의 `/suite/*` 라우트이고, 폰 웹 대시보드는
`https://call-assistant-g2-relay.onrender.com/suite/`이다.

## 안경 조작

**첫 화면(메뉴)** — 위아래 스크롤로 선택, 탭 = 열기, 두 번 탭 = 앱 종료.

1. `Live · 일반 대화` — 탭 = 말하기 시작/끝내기(AI가 짧은 자막형 답변).
2. `Live · 한↔영 통역` — 탭 = 말하기 시작/끝내기. 한국어를 말하면 영어로, 영어를 말하면 한국어로
   번역문만 반환(폰 대시보드 TTS로 읽어 줌).
   - 위아래 스크롤: 이전 대화 페이지 보기
   - 길게 누르기: 폰 TTS 켜기/끄기 (서버 `/suite/live/tts`, 헤더에 `TTS ON/OFF`)
   - 두 번 탭: 메뉴로
3. `회의록 녹음`
   - 탭: 새 녹음 시작 (16 kHz PCM, **30초마다 청크로 나눠 스트리밍 업로드**)
   - 녹음 중 **한 번 탭: ★ 중요 시점 북마크** (`00:42` 식으로 저장)
   - 녹음 중 **길게: 일시정지 / 재개** (일시정지 시간은 총 길이에서 제외)
   - 녹음 중 **두 번 탭: 종료 확인 화면** → **길게: 저장하고 종료** / **두 번 탭: 취소하고 계속**
   - **5초 이하 녹음은 자동 폐기** (로컬 + 서버 모두 차단)
   - 저장이 끝나면 안경이 AI 정리 상태를 폴링하다가 완료된 요약을 보여 줌

## 서버 연동

- 기본 서버 주소와 액세스 키(`call-assistant-g2`)가 내장되어 바로 동작하며, Even 앱의 앱 화면(폰 설정 뷰)에서
  변경할 수 있다. 폰 설정 뷰에는 웹 대시보드 링크(`/suite/?code=…`)와 복사 버튼이 있다.
- 사용 API: `GET /suite/live/state`, `POST /suite/live/audio`, `POST /suite/live/tts`,
  `POST /suite/meetings/stream/start|:id/chunk|:id/finish|:id/cancel`, `GET /suite/meetings/:id`, `GET /suite/health`.

## 빌드 / 테스트

```bash
npm ci
npm test          # vitest (suite 서버와 통합 테스트 포함)
npm run build     # tsc --noEmit && vite build
npx evenhub pack app.json dist -o g2-suite.ehpk
```

GitHub Actions `.github/workflows/build-suite-ehpk.yml`가 push마다 위 과정을 실행하고
`g2-suite-ehpk` 아티팩트로 `.ehpk`를 올린다.
