# Koharu 연결

이 가이드는 같은 Windows PC에서 실행하는 [Koharu](https://koharu.rs/)의 `OpenAI Compatible` provider를 Codex Bridge에 연결하는 방법을 설명합니다. Koharu 0.61.2의 모델 검색 및 비스트리밍 Chat Completions 요청 형식을 기준으로 검증합니다.

## 준비

Codex Bridge를 먼저 실행합니다.

```powershell
.\start.cmd
```

`mise`를 사용하는 경우에는 아래 명령으로도 실행할 수 있습니다.

```powershell
mise run start
```

다른 PowerShell 창에서 로컬 API Key를 클립보드에 복사합니다. 값은 화면에 출력하지 않습니다.

```powershell
(Get-Content -Raw .\data\token.txt).Trim() | Set-Clipboard
```

Windows 휴대용 ZIP을 사용한다면 `Start Codex Bridge.cmd`를 실행한 뒤 `Copy Local API Key.cmd`를 사용하면 됩니다.

## Koharu 설정

Koharu에서 `Settings > API Keys > OpenAI Compatible`을 열고 다음 값을 입력합니다.

```text
Base URL: http://127.0.0.1:8765/v1
API Key:  복사한 로컬 API Key
```

- API Key에는 `Bearer ` 접두사를 붙이지 않습니다.
- Koharu의 기본 `OpenAI` provider가 아니라 `OpenAI Compatible` provider를 사용합니다.
- Base URL은 `/v1`까지만 입력합니다. `/models`나 `/chat/completions`를 뒤에 붙이지 않습니다.
- 저장 후 provider 상태점이 초록색이 되면 LLM 선택기에서 검색된 `gpt-5.6-*` 모델 중 하나를 선택합니다. `codex-bridge` 별칭은 모델 목록에 노출되지 않습니다.

Koharu는 인증된 `GET /v1/models`로 모델을 검색하고, 선택한 모델로 비스트리밍 `POST /v1/chat/completions` 요청을 보냅니다. system 번역 지시와 OCR 텍스트(또는 이미지 입력)는 브리지의 일반 Chat 경로를 거쳐 Codex에 전달됩니다.

## 알아둘 점

- Koharu는 Codex Bridge의 `/translate` 경로를 호출하지 않으므로 번역 캐시, micro-batching, placeholder 보호는 적용되지 않습니다.
- Koharu가 보내는 `max_tokens`와 `temperature`가 있으면 브리지는 호환용 advisory 값으로 검증하고 수용합니다. `max_tokens`는 현재 Codex App Server의 하드 출력 제한을 보장하지 않습니다.
- 비전(이미지) 입력을 사용하는 경우 일반 Chat 경로는 요청당 최대 8장, 이미지당 5 MiB, 요청 전체 디코딩 기준 8 MiB 한도의 이미지 입력을 지원합니다.
- OCR로 추출된 번역 원문과 요청에 포함된 이미지는 모델 처리를 위해 OpenAI의 Codex 서비스로 전송됩니다. 완전한 로컬 번역 경로가 아닙니다.
- 브리지는 같은 PC의 loopback 연결만 허용합니다. Koharu Docker 또는 다른 PC에서 접근시키기 위해 LAN이나 `0.0.0.0`으로 공개하지 마세요.

## 문제 해결

- 상태점이 빨간색이면 Base URL에 `/v1`이 포함됐는지, 브리지가 실행 중인지 확인합니다.
- `401`이면 API Key를 다시 복사합니다. 앞뒤 공백과 `Bearer ` 접두사가 없어야 합니다.
- 모델이 표시되지 않으면 `npm.cmd run codex:status` 또는 `mise run codex:status`로 로그인을 확인하고 브리지를 다시 시작합니다.
- 페이지 번역이 timeout되면 Koharu의 provider read timeout과 `config.ps1`의 `CODEX_BRIDGE_TIMEOUT_MS`를 함께 점검합니다.
- 이미지가 포함된 요청이 본문 크기 제한에 걸리면 `config.ps1`의 `CODEX_BRIDGE_BODY_LIMIT`(기본 12 MiB, Chat/Responses 최대 16 MiB)를 확인합니다.

Koharu의 provider 동작은 [공식 OpenAI-compatible API 가이드](https://koharu.rs/how-to/use-openai-compatible-api/)에서 확인할 수 있습니다.
