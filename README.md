# Codex Bridge

Codex Bridge는 사용자의 기존 ChatGPT/Codex 로그인을 로컬 OpenAI 호환 HTTP API로 연결하는 Windows 우선 프로젝트입니다. 일반 채팅·텍스트 생성, 제한된 사용자 비전(이미지) 입력, 엄격한 `json_schema` Structured Outputs가 기본 기능이며, 번역 전용 `/translate` API도 선택적으로 제공합니다.

이 저장소는 독립적인 커뮤니티 프로젝트이며 OpenAI의 공식 제품이나 공식 OpenAI API 서버가 아닙니다.

```text
OpenAI 호환 클라이언트
        ↓  localhost + local bearer token
Codex Bridge
        ↓  Codex App Server
사용자 자신의 ChatGPT/Codex 계정
```

이 프로젝트는 OpenAI API 전체를 복제하지 않습니다. 현재 목표는 GPT-5.6 계열의 안전한 텍스트 출력·비전 입력 호환 계층입니다.

## 지원 범위

| API | 상태 | 설명 |
| --- | --- | --- |
| `GET /v1/models` | 지원 | 현재 계정에 표시되는 GPT-5.6 모델만 반환 |
| `GET /v1/models/{id}` | 지원 | 공개 모델 ID 상세 조회 (없는 모델은 `404 model_not_found`) |
| `POST /v1/chat/completions` | 지원 | system/developer/user/assistant 텍스트 대화 및 user `image_url` 입력 |
| `POST /v1/responses` | 지원 | 문자열·message 텍스트 및 user `input_image` 입력 |
| Chat/Responses `stream: true` | 지원 | Codex의 실제 생성 delta를 SSE로 중계 (`include_usage` 지원) |
| Structured Outputs (`json_schema`) | 지원 | Chat `response_format`, Responses `text.format` 엄격 JSON Schema 출력 |
| system/developer 우선순위 | 지원 | App Server의 base/developer instructions로 전달 |
| 요청별 reasoning effort | 지원 | Chat `reasoning_effort`, Responses `reasoning.effort` |
| 출력·샘플링 호환 필드 | 호환 지원 | Chat `max_tokens`/`max_completion_tokens`/`temperature`/`top_p`, Responses `max_output_tokens`/`temperature`/`top_p` 검증·수용 |
| `POST /translate` | 선택 지원 | 번역 batching, cache, placeholder 보호 |
| `POST /v1/translate` | 선택 지원 | `/translate` 별칭 |

현재 지원하지 않는 기능:

- 오디오, 로컬 파일, Files API(`file_id`) 입력 및 `system`/`developer`/`assistant` 메시지의 이미지
- `response_format` / `text.format`의 `json_object` 및 `strict: false`
- function/tool calling 및 내장 도구
- `previous_response_id`, conversation, background response, 서버 측 response 저장
- 여러 응답을 생성하는 `n > 1`, `seed`, `logprobs: true`, 0이 아닌 penalty, 비어 있지 않은 `stop` 등 (단, `presence_penalty: 0`, `frequency_penalty: 0`, `logprobs: false`, `stop: []` 같은 기본 no-op 값과 명시적 `null`은 호환 수용)
- reasoning summary, mode, context 및 reasoning 내용 노출
- 임베딩, 이미지 생성, 오디오, 파인튜닝 등의 다른 OpenAI API

미지원 요청은 조용히 무시하지 않고 `400 invalid_request_error`로 반환합니다(비-JSON `Content-Type` 헤더가 명시된 경우 `415 unsupported_media_type`). advisory 파라미터와 마찬가지로 명시한 `null` 필드(`tools`, `tool_choice`, `n`, `modalities`, `response_format`, `stream_options`, `instructions`, `text`, `/translate`의 `model`·`source`·`target`·`style`·`context`·`glossary` 등)는 지정하지 않은 것과 같이 처리합니다.

Chat의 `system` 메시지는 Codex App Server의 `baseInstructions`로, `developer` 메시지와 Responses의 최상위 `instructions`는 `developerInstructions`로 전달합니다. 이전 `user`·`assistant` 메시지만 검증된 대화 기록으로 주입하므로 시스템 프롬프트가 일반 과거 대화로 약화되지 않습니다. 여러 system/developer 메시지는 같은 역할 안에서 요청 순서대로 결합됩니다. 이 지시들은 응답 내용과 형식을 제어하지만 브리지의 도구 비활성화, 읽기 전용, 네트워크 차단 같은 보안 제약은 바꿀 수 없습니다.

LunaTranslator를 비롯한 범용 OpenAI 호환 클라이언트는 요청에 `max_tokens`, `temperature`, `top_p`를 자동으로 넣습니다. Codex Bridge는 Chat의 `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`와 Responses의 `max_output_tokens`, `temperature`, `top_p`를 형식 검증 후 호환용 advisory 값으로 수용합니다. 현재 Codex App Server에는 이 값을 그대로 전달할 하드 제한 인자가 없으므로 실제 생성 한도나 샘플링을 보장하지는 않으며, 응답의 `X-Codex-Bridge-Advisory-Parameters` 헤더에 advisory로 처리한 null이 아닌 필드를 표시합니다. 브리지 자체의 설정된 출력 문자 안전 제한은 계속 적용됩니다.

Reasoning effort는 advisory가 아니라 실제 Codex turn 설정입니다. Chat은 `reasoning_effort`, Responses는 `reasoning: { "effort": "high" }`를 사용할 수 있습니다. 브리지는 선택 모델이 `GET /v1/models`에서 광고한 값을 요청 시작 전에 검증하고 `turn/start.effort`로 전달합니다. 실제 적용값은 `X-Codex-Bridge-Reasoning-Effort` 헤더와 Responses 결과의 `reasoning.effort`에서 확인할 수 있습니다. reasoning 과정 자체는 계속 외부로 내보내지 않습니다. `ultra`는 OpenAI 표준값이 아니라 Codex 모델 카탈로그가 광고하는 모델에서만 쓸 수 있는 확장값입니다.

가능할 때 Codex App Server가 보고한 사용량(단일 turn 임시 스레드의 `total` 우선, 없으면 `last`)을 OpenAI 호환 `usage` 필드로 변환합니다. 이 값에는 Codex 내부 지침과 context가 포함될 수 있어 일반 OpenAI API의 prompt/completion token과 동일한 비용 척도는 아닙니다. App Server가 사용량을 보내지 않으면 `usage`는 `null`입니다.

## 비전 입력

Chat Completions는 `user` 메시지의 `image_url` content part를, Responses는 `user` 메시지의 `input_image` content part를 받습니다. `system`, `developer`, `assistant` 메시지의 이미지와 로컬 파일 경로, `file_id`는 거부합니다.

- **지원 형식**: 단일 프레임 PNG, JPEG, WebP, GIF (애니메이션 APNG/WebP/GIF 거부). `image/jpg` 별칭을 수용하며 선언된 MIME 대신 실제 파일 시그니처(magic bytes) 기준으로 정규화합니다.
- **입력 방식**: 엄격한 canonical RFC 4648 base64 data URL 또는 공개 HTTP(S) URL(표준 포트 80/443 전용).
- **한도**: 요청당 최대 8장, 이미지당 decoded 5 MiB, 요청 전체 decoded 8 MiB, 한 축 최대 8192 px, 총 20 MP, 원격 다운로드 15초 제한·최대 3회 리다이렉트·동시 2건 제한.
- **`detail` 매핑**: 생략하거나 `auto`로 지정하면 `original`로 전달합니다. 현재 고정된 App Server 호환성 때문에 `low`는 `high`로 대체하고 응답 헤더에 `X-Codex-Bridge-Image-Detail-Fallback: low->high`를 표시합니다.
- **SSRF 차단 및 무저장 원칙**: 원격 이미지는 모든 DNS 레코드가 공개 주소인지 검증한 뒤 메모리에서만 다운로드·검사·data URL 정규화를 수행하며, 사설/loopback/내부 주소와 환경 프록시 우회를 차단합니다. 이미지 bytes, data URL, 원격 URL은 번역 캐시·디스크·로그에 저장하지 않지만 모델 처리를 위해 OpenAI Codex 서비스로 전송됩니다. 자세한 내용은 [SECURITY.md](SECURITY.md)를 참고하세요.

Chat Completions 비전 예시:

```js
const completion = await client.chat.completions.create({
  model: "gpt-5.6-sol",
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "이 이미지에 적힌 텍스트를 읽어줘." },
        { type: "image_url", image_url: { url: "data:image/png;base64,...", detail: "high" } },
      ],
    },
  ],
});
```

Responses 비전 예시:

```js
const response = await client.responses.create({
  model: "gpt-5.6-sol",
  input: [
    {
      role: "user",
      content: [
        { type: "input_text", text: "이 화면을 한 문장으로 요약해줘." },
        { type: "input_image", image_url: "https://example.com/sample.png" },
      ],
    },
  ],
});
```

## Structured Outputs (`json_schema`)

Chat Completions의 `response_format`과 Responses의 `text.format`에서 `type: "text"` 및 엄격한 `type: "json_schema"`를 지원합니다. 스키마는 Codex App Server의 `turn/start.outputSchema`로 전달됩니다.

- `name`은 1~64자의 ASCII 영문자·숫자·`_`·`-`만 허용합니다.
- `schema`는 65,536 bytes 이하, 중첩 깊이 16 이하의 JSON Schema 객체여야 합니다.
- `type: "json_object"`와 `strict: false`는 Codex App Server의 엄격 스키마 계약과 맞지 않으므로 `400 invalid_request_error`로 거부합니다.

```js
const completion = await client.chat.completions.create({
  model: "gpt-5.6-sol",
  messages: [{ role: "user", content: "서울의 국가와 인구를 JSON으로 알려줘." }],
  response_format: {
    type: "json_schema",
    json_schema: {
      name: "city_info",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          city: { type: "string" },
          country: { type: "string" },
        },
        required: ["city", "country"],
      },
    },
  },
});
```

## 일반 사용자용 Windows 설치

[최신 GitHub Release](https://github.com/vaporlocomotive-dev/codex-bridge/releases/latest)에서 `CodexBridge-*-windows-x64.zip`을 받으세요.

1. ZIP을 문서 폴더처럼 쓰기 가능한 위치에 완전히 압축 해제합니다.
2. `Start Codex Bridge.cmd`를 실행합니다.
3. 처음 실행할 때 브라우저에서 ChatGPT/Codex 로그인을 완료합니다.
4. 서버 창을 열어 둡니다.
5. `Copy Local API Key.cmd`를 실행합니다.
6. 원하는 OpenAI 호환 프로그램에 다음 값을 입력합니다.

```text
Base URL: http://127.0.0.1:8765/v1
API Key: 복사한 로컬 키
Model: GET /v1/models에서 보이는 gpt-5.6-* 모델
```

프로그램이 `/v1`을 자동으로 붙이면 Base URL을 `http://127.0.0.1:8765`로 입력하세요. ZIP에는 Node.js와 고정된 공식 Codex 런타임이 포함되므로 Node.js, npm, Git을 따로 설치할 필요가 없습니다.

배포 파일은 아직 코드 서명되지 않아 Windows SmartScreen 경고가 나타날 수 있습니다. Release의 `.sha256` 파일로 ZIP 무결성을 확인할 수 있습니다.

## OpenAI SDK 사용 예시

먼저 `Copy Local API Key.cmd`로 복사한 값을 환경 변수에 넣습니다.

```powershell
$env:CODEX_BRIDGE_API_KEY = "복사한 로컬 키"
```

JavaScript Chat Completions:

```js
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.CODEX_BRIDGE_API_KEY,
  baseURL: "http://127.0.0.1:8765/v1",
});

const completion = await client.chat.completions.create({
  model: "gpt-5.6-sol",
  messages: [{ role: "user", content: "한국의 수도는 어디야?" }],
});

console.log(completion.choices[0].message.content);
```

JavaScript Responses streaming:

```js
const stream = await client.responses.create({
  model: "gpt-5.6-sol",
  input: "세 문장으로 양자 얽힘을 설명해줘.",
  stream: true,
});

for await (const event of stream) {
  if (event.type === "response.output_text.delta") {
    process.stdout.write(event.delta);
  }
}
```

Python:

```python
from openai import OpenAI

client = OpenAI(
    api_key="복사한 로컬 키",
    base_url="http://127.0.0.1:8765/v1",
)

response = client.responses.create(
    model="gpt-5.6-sol",
    input="안녕하세요. 자신을 한 문장으로 소개해줘.",
)
print(response.output_text)
```

## 실제 스트리밍

Chat Completions는 OpenAI 호환 `chat.completion.chunk`와 `[DONE]`을 사용합니다. `stream_options: { include_usage: true }`를 지정하면 중간 chunk에 `usage: null`을 포함하고 `[DONE]` 직전에 사용량 chunk를 보냅니다. Responses는 typed SSE 이벤트를 사용합니다.

```text
response.created
response.in_progress
response.output_item.added
response.content_part.added
response.output_text.delta ...
response.output_text.done
response.content_part.done
response.output_item.done
response.completed
```

Codex App Server의 `item/agentMessage/delta`를 생성 중에 바로 전달합니다. commentary, reasoning, plan 및 도구 이벤트는 외부 응답에 포함하지 않습니다. Responses 스트리밍 형식은 [OpenAI Responses streaming 가이드](https://developers.openai.com/api/docs/guides/streaming-responses)를 따릅니다.

## Koharu 번역기

Koharu 0.61.2의 `OpenAI Compatible` provider와 바로 연결할 수 있습니다. Codex Bridge를 실행한 뒤 Koharu의 `Settings > API Keys > OpenAI Compatible`에 다음 값을 입력하세요.

```text
Base URL: http://127.0.0.1:8765/v1
API Key:  data/token.txt의 로컬 토큰 또는 Copy Local API Key.cmd로 복사한 값
```

API Key에 `Bearer `를 붙이지 마세요. provider 상태점이 초록색이 되면 LLM 선택기에서 검색된 `gpt-5.6-*` 모델을 선택합니다. Koharu는 인증된 `/v1/models`와 비스트리밍 `/v1/chat/completions`를 사용하며, 브리지의 `/translate` 캐시와 placeholder 보호는 적용되지 않습니다. OCR 텍스트와 이미지 입력은 모델 처리를 위해 OpenAI의 Codex 서비스로 전송됩니다.

자세한 절차와 문제 해결은 [Koharu 연결 가이드](integrations/koharu/README.md)를 참고하세요.

## 번역 기능과 LunaTranslator

LunaTranslator는 지원 클라이언트 중 하나일 뿐이며 프로젝트 전체가 Luna에 종속되지 않습니다. 대형 모델 범용 인터페이스에 같은 Base URL과 키를 입력하면 `/v1/chat/completions`를 사용할 수 있습니다. Luna가 기본 전송하는 `max_tokens`, `temperature`, `top_p`도 호환 처리되므로 별도로 제거할 필요가 없습니다.

Luna의 Prefill은 꺼야 합니다. 이 호환 계층은 최종 대화 입력이 `user` 메시지이기를 요구하며 assistant prefill을 지원하지 않습니다. `frequency_penalty`와 `repetition_penalty`도 0 또는 비활성화 상태로 두세요. Luna 등이 PNG 이미지를 `data:image/jpeg;base64,...`처럼 다른 MIME으로 선언해 보내더라도 브리지가 실제 파일 시그니처(magic bytes)를 검사해 올바른 MIME으로 정규화합니다.

Luna의 `사용자 정의 system prompt`는 Chat의 system 메시지로 받아 실제 App Server `baseInstructions`에 적용합니다. 설정 창에서 프롬프트 사용 스위치와 하단 `확인`을 누른 뒤 번역기를 다시 시작하면 별도의 user-message 반복 지시 없이도 대상 언어와 번역 규칙이 유지됩니다.

Luna의 `reasoning effort` 스위치와 `thinking.type`도 지원합니다. Luna 설정에 들어 있는 `xhign` 오타는 `xhigh`로 정규화합니다. `thinking.type=enabled`는 지정한 effort 또는 브리지 전역 기본값을 사용하고, `disabled`는 선택 모델이 완전 비활성화를 제공하지 않을 경우 지원되는 최저 단계로 내려갑니다. 전역 기본값의 `none`/`minimal`도 같은 방식으로 호환되지만, 요청에서 명시한 표준 effort가 선택 모델에서 지원되지 않으면 400을 반환합니다. fallback 시 `X-Codex-Bridge-Reasoning-Fallback` 헤더에 `none->low` 같은 실제 값을 표시합니다. `thinking.type=disabled`와 별도 effort가 함께 오면 disabled가 우선하고, `enabled`와 `none` 조합은 모순된 요청으로 거부합니다.

PocketRisu의 OpenAI 호환 프리셋도 지원합니다. `user`/`assistant` 메시지의 OpenAI `name`은 1~64자의 안전한 ASCII 이름만 허용한 뒤 텍스트·멀티모달 메시지 모두에서 `[speaker: ...]` 표기로 변환하며, 마지막 `user` 뒤에 붙는 `system`/`developer` 메시지는 생성 지시로 처리합니다. 임의 필드는 Codex App Server history에 그대로 전달하지 않습니다.

번역 정확성과 게임 문자열 보존이 중요하면 전용 API를 권장합니다.

```http
POST /translate
Authorization: Bearer <local-token>
Content-Type: application/json

{
  "model": "gpt-5.6-sol",
  "text": ["こんにちは", "HP: {hp}"],
  "source": "ja",
  "target": "ko",
  "context": ["게임 대사"],
  "glossary": { "勇者": "용사" },
  "style": "자연스러운 게임 대사"
}
```

`/translate`에는 다음 기능이 추가로 적용됩니다.

- 짧은 요청 micro-batching
- 동일 요청 in-flight deduplication
- 모델별 번역 cache
- 태그, 서식 코드, placeholder 보호 및 복원
- structured output 검증과 제한적 재시도

일반 Chat/Responses 요청과 이미지 입력은 개인정보가 평문 cache에 쌓이지 않도록 영구 cache를 사용하지 않습니다.

## 인증과 401

Codex 로그인과 로컬 HTTP API Key는 서로 다른 자격 증명입니다.

- Codex 로그인: 각 사용자가 브라우저에서 자신의 ChatGPT/Codex 계정으로 로그인
- 로컬 API Key: Codex Bridge가 `data/token.txt`에 생성하는 localhost 전용 bearer token

401이 발생하면:

1. 서버가 실행 중인지 확인합니다.
2. `Copy Local API Key.cmd`를 다시 실행합니다.
3. API Key 칸에는 값만 붙여넣고 `Bearer `를 직접 붙이지 않습니다.
4. 예전 키, 앞뒤 공백, `|` 구분자가 남아 있지 않은지 확인합니다.
5. Base URL이 `http://127.0.0.1:8765/v1`인지 확인합니다.

키는 사용자 PC마다 다릅니다. 배포 ZIP이나 GitHub 저장소에는 어떤 사용자의 토큰도 포함되지 않습니다.

## 소스에서 실행

요구 사항:

- Windows 10/11
- Node.js 24 이상 (선택적으로 [mise](https://mise.jdx.dev/installing-mise.html)로 자동 관리 가능)
- Codex를 사용할 수 있는 ChatGPT 계정

PowerShell(`npm.cmd`):

```powershell
git clone https://github.com/vaporlocomotive-dev/codex-bridge.git
cd codex-bridge
npm.cmd ci
npm.cmd run codex:login
.\start.cmd
```

선택적으로 `mise`를 사용할 수도 있습니다(`mise.toml`은 Node.js 24와 동일한 프로젝트 스크립트를 실행합니다):

```powershell
mise install
mise run setup
mise run codex:login
mise run start
```

확인:

```powershell
npm.cmd run codex:status
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\test-request.ps1
```

## 설정

`config.example.ps1`을 `config.ps1`로 복사한 뒤 필요한 값만 활성화하세요. `config.ps1`은 Git에서 무시됩니다.

주요 환경 변수:

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `CODEX_BRIDGE_HOME` | 현재 작업 디렉터리 | 기본 root 경로; 상대 `CODEX_BRIDGE_DATA_DIR`의 기준 |
| `CODEX_BRIDGE_DATA_DIR` | `<HOME>/data` | token·cache·runtime 저장 경로; 상대 경로는 `CODEX_BRIDGE_HOME` 기준 |
| `CODEX_BRIDGE_HOST` | `127.0.0.1` | loopback만 허용 |
| `CODEX_BRIDGE_PORT` | `8765` | HTTP 포트 |
| `CODEX_BRIDGE_MODEL` | 계정 기본값 | 기본 GPT-5.6 모델 |
| `CODEX_BRIDGE_REASONING_EFFORT` | `low` | 기본 추론 강도; 요청별 값이 우선 |
| `CODEX_BRIDGE_MAX_CONCURRENCY` | `4` | Chat/Responses 생성 풀과 `/translate` 배치 풀 각각의 동시 실행 상한(바디 읽기 풀도 각 `max(4, 2x)`로 분리) |
| `CODEX_BRIDGE_TIMEOUT_MS` | `90000` | 요청 제한 시간(본문 읽기 최대 30초, 원격 이미지 fetch 최대 15초) |
| `CODEX_BRIDGE_BODY_LIMIT` | `12582912` (12 MiB) | Chat/Responses 요청 본문 byte 상한(최대 16 MiB); `/translate`·`/v1/translate`는 1 MiB 상한 고정 |
| `CODEX_BRIDGE_MAX_TEXT_CHARS` | `12000` | `/translate` 필드별 문자 제한(Chat/Responses 입력 2배, 출력 4배 상한) |
| `CODEX_BRIDGE_TOKEN` | 자동 생성 | 고정 로컬 bearer token |
| `CODEX_BRIDGE_NO_AUTH` | `false` | 로컬 token 검사 비활성화 |
| `CODEX_BRIDGE_PERSIST_CACHE` | `true` | `/translate` cache 지속 여부 |

불리언 환경 변수는 `1`/`true`/`yes`/`on` 또는 `0`/`false`/`no`/`off`(대소문자 무시)만 허용하며, 그 외의 값은 시작 시 오류로 거부합니다.

v0.1의 `CODEX_TRANSLATOR_*` 변수는 호환용 fallback으로 계속 지원됩니다. 두 이름이 모두 있으면 `CODEX_BRIDGE_*`가 우선합니다. 기본 모델 별칭도 새 `codex-bridge`와 기존 `codex-translator`를 모두 지원합니다.

## 모델 정책

`GET /v1/models`는 Codex App Server의 실제 모델 목록을 조회한 뒤 보이는 `gpt-5.6-*` 모델만 반환합니다. 모델 제공 여부와 이름은 계정 및 Codex 서비스 상태에 따라 달라질 수 있습니다.

- HTTP 응답에는 공개 model ID를 사용합니다.
- App Server 실행에는 카탈로그가 제공한 실제 runtime model을 사용합니다.
- `GET /v1/models/{id}`에서 존재하지 않거나 비공개/비-GPT-5.6 모델 ID를 조회하면 `404` (`model_not_found`)를 반환합니다.
- 실행 요청에서 존재하지 않거나 GPT-5.6이 아닌 모델을 지정하면 `400`입니다.
- 계정에 GPT-5.6 모델이 하나도 없으면 실행 요청은 `503`입니다.

## 보안 경계

- HTTP 서버는 `127.0.0.1`, `::1`, `localhost`에만 bind할 수 있습니다.
- bearer 인증이 기본으로 활성화됩니다.
- 각 요청은 ephemeral Codex thread에서 실행됩니다.
- Codex thread는 read-only, network disabled, approval never로 고정됩니다.
- shell, MCP, plugins, apps, browser/computer use, memory, multi-agent, `view_image` 등 도구 기능은 비활성화됩니다.
- 요청이 임의 `cwd`, tool 또는 로컬 파일 접근 권한을 지정할 수 없습니다.
- 원격 이미지는 표준 포트(80/443)와 공개 IP만 허용하는 SSRF 차단 검증을 거치며, 이미지 데이터는 로컬 캐시나 로그에 남기지 않습니다.
- Codex 인증 파일은 HTTP API로 노출하지 않습니다.
- 일반 요청, 허용된 이미지 입력, 번역 원문은 모델 처리를 위해 OpenAI의 Codex 서비스로 전송됩니다.

이 서버를 `0.0.0.0`, LAN 또는 인터넷에 공개하는 용도로 사용하지 마세요. 자세한 내용은 [SECURITY.md](SECURITY.md)를 참고하세요.

## 개발과 검증

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run check
npm.cmd run release:windows
```

`mise`를 사용하는 경우 `mise run typecheck`, `mise run test`, `mise run build`, `mise run check`, `mise run release:windows`도 동일하게 동작합니다.

공식 Codex App Server는 현재 고정된 `@openai/codex` 버전과 함께 사용합니다. 인터페이스가 바뀔 수 있으므로 버전 업그레이드 시 [Codex App Server 문서](https://learn.chatgpt.com/docs/app-server), 모델 목록, 일반 생성, 비전 입력, Structured Outputs, 번역, 스트리밍을 모두 다시 검증해야 합니다.

기여 방법은 [CONTRIBUTING.md](CONTRIBUTING.md), 저장소 규칙은 [AGENTS.md](AGENTS.md), 제3자 라이선스는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)를 참고하세요.

## 라이선스

프로젝트가 작성한 코드는 [MIT License](LICENSE)입니다. 번들되는 Node.js와 OpenAI Codex 런타임은 각각의 원래 라이선스를 유지하며 Windows ZIP의 `licenses/`에 전문이 포함됩니다.
