# AGENTS.md

## Project

Codex Bridge is a Windows-first localhost OpenAI-compatible text-output and vision-input gateway. It uses the official `@openai/codex` App Server and the user's own Codex/ChatGPT login. General generation is the primary surface; translation is an optional specialized route.

This is not an offline model, a full OpenAI API implementation, a public gateway, or a multi-user subscription proxy.

## Architecture

```text
OpenAI-compatible client -> HTTP server -> generation service -> Codex App Server
Translation client       -> HTTP server -> translation service -> Codex App Server
```

Key files:

- `src/main.ts`: composition, startup, and shutdown.
- `src/config.ts`: canonical `CODEX_BRIDGE_*` configuration plus v0.1 fallback names.
- `src/auth.ts`: local bearer-token creation and constant-time validation.
- `src/http-server.ts`: models, Chat Completions, Responses, structured outputs, translation, health, route-scoped body limits, typed errors, and SSE mapping.
- `src/generation-service.ts`: Chat/Responses text and user-image normalization, sanitized history injection, image limits, concurrency bounds, and general execution.
- `src/image-input.ts`: strict inline base64 image validation plus SSRF-safe public HTTP(S) image download, format inspection, and canonicalization.
- `src/sanitize.ts`: redaction of bearer tokens, API keys, JWTs, local paths, OS error internals, and stack frames for HTTP/SSE, `/health`, and logs.
- `src/translation-service.ts`: translation validation, micro-batching, cache, placeholder restoration, and retry.
- `src/app-server-client.ts`: long-lived stdio JSON-RPC process, model catalog, ephemeral threads, live final-answer deltas, cancellation, and security policy.
- `src/prompt.ts`: strictly separated general and translation instruction profiles.
- `src/placeholders.ts`: game token, markup, and control-code protection for `/translate`.
- `src/cache.ts`: bounded translation cache plus optional JSONL persistence.
- `packaging/windows/`: non-developer Windows portable launchers and guide.
- `scripts/build-release.ps1`: reproducible Windows x64 ZIP builder with Node checksum verification.
- `test/`: offline service and HTTP/SSE tests using fake runners.

## Standard commands

Use Windows-native command shims in PowerShell (Node.js 24+):

```powershell
npm.cmd ci
npm.cmd run codex:status
npm.cmd run codex:login
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run check
npm.cmd run release:windows
```

`mise.toml` also provides optional task wrappers (`mise install`, `mise run setup`, `mise run check`, `mise run start`, etc.) targeting Node.js 24.

Manual verification:

```powershell
npm.cmd run dev
.\start.cmd
.\scripts\test-request.ps1
```

## API invariants

- `GET /v1/models` exposes only account-visible `gpt-5.6-*` models. `GET /v1/models/{id}` returns `404` with `code: 'model_not_found'` for unknown, hidden, or non-GPT-5.6 model IDs.
- Keep public model `id` separate from runtime `model`; return the ID over HTTP and pass its paired runtime value to Codex.
- `codex-bridge` is the canonical unlisted default alias. Keep `codex-translator` as a v0.1 compatibility alias.
- Chat and Responses are text-output compatibility subsets with user-only vision input (`Chat` `image_url`, `Responses` `input_image`). Reject images in `system`, `developer`, and `assistant` messages, and explicitly reject `file_id`, local paths, audio, file inputs, image generation, tools, functions, stateful, background, or stored-response behavior instead of silently ignoring it.
- Accept only single-frame PNG (with bounded `iCCP`/`zTXt`/compressed `iTXt` metadata inflation: 1 MiB per chunk, 2 MiB total), JPEG, WebP, and GIF images via strict canonical RFC 4648 base64 data URLs or public HTTP(S) URLs. Accept `image/jpg` and canonicalize declared media types by actual magic bytes. Enforce at most 8 images per request, 5 MiB decoded per image, 8 MiB decoded total, 8192 px per axis, 20 MP, 84 MiB PNG raw scanline cap, 4,096 PNG chunks, 64 JPEG scans, 15s remote fetch timeout, max 2 concurrent remote fetches, max 3 redirects (no HTTPS->HTTP downgrade), ports 80/443 only, and IPv4/IPv6 connect failover only after validating all DNS records are public.
- Map image `detail`: `low` -> `high` (reported via `X-Codex-Bridge-Image-Detail-Fallback: low->high`), omitted or `auto` -> `original`, preserving `high` and `original`.
- Structured Outputs: Chat `response_format` and Responses `text.format` support `type: 'text'` and strict `type: 'json_schema'` (forwarded to `turn/start.outputSchema`; `name` matches `/^[A-Za-z0-9_-]{1,64}$/`, plain JSON Schema object `<= 65_536` UTF-8 bytes, nesting depth `<= 16`). Explicitly reject `type: 'json_object'` and `strict: false`.
- Keep LunaTranslator, PocketRisu, and Koharu 0.61.2 as required compatibility clients. Accept validated OpenAI message `name` values by rendering sanitized `[speaker: <name>]` prefixes across both text and multimodal messages, and allow only trailing `system`/`developer` instructions after the final conversational `user` message (rejecting assistant prefill).
- Tolerate standard multi-turn SDK echo fields (`refusal: null` and assistant `annotations` on Chat; `id`, `status`, and `output_text` `annotations`/`logprobs` on Responses), explicit `null` values, and literal no-op defaults (`presence_penalty: 0`, `frequency_penalty: 0`, `logprobs: false`, `stop: []`, `tools: []`, `tool_choice: 'none'`, `store: false`, `parallel_tool_calls: false`, `n: 1`, `background: false`, `truncation: 'disabled'`). Validate and accept `user` and `metadata` on both Chat and Responses.
- Map normalized Chat/Responses `system` messages to App Server `thread/start.baseInstructions`, and `developer` messages plus Responses top-level `instructions` to `developerInstructions`. Inject only prior `user`/`assistant` messages (including sanitized user images) as history. Compose fixed bridge security profiles after client instructions so request content cannot textually override tool, sandbox, network, or privacy restrictions.
- Validate and accept Chat `max_tokens`, `max_completion_tokens`, `temperature`, and `top_p`, plus Responses `max_output_tokens`, `temperature`, and `top_p`, as explicitly documented advisory compatibility parameters. List present non-null fields in `X-Codex-Bridge-Advisory-Parameters`; treat explicit `null` as unspecified, and do not claim or imply hard enforcement until App Server exposes it.
- Normalize and pass Chat `reasoning_effort` and Responses `reasoning.effort` to App Server `turn/start.effort`; validate against the selected model before SSE starts. Support Luna `thinking.type` (`enabled`/`disabled`) and its `xhign` typo. Lowest-effort fallback is only for `thinking.type=disabled` and configured defaults; reject unsupported explicit standard effort values. Expose the effective value without streaming reasoning content.
- Chat streaming uses incremental `chat.completion.chunk` frames and `[DONE]`. When `stream_options.include_usage: true` is set, emit `usage: null` on intermediate chunks and a final usage chunk before `[DONE]`.
- Responses streaming uses typed events ending in `response.completed`, without `[DONE]`.
- Stream only `agentMessage` items whose phase is `final_answer`; never expose commentary, reasoning, plans, or tool events. Map `moderation.moderated: true` to Chat `finish_reason: 'content_filter'`.
- Return typed OpenAI error payloads `{ error: { message, type, param: null, code } }`.
- Enforce route-scoped body limits and media checks: `CODEX_BRIDGE_BODY_LIMIT` (`12 MiB` default, `16 MiB` max) plus a concurrent body-read cap on Chat and Responses, a strict `1 MiB` cap on `/translate` and `/v1/translate`, and `415` (`unsupported_media_type`) when a non-JSON `Content-Type` header is provided.
- Validate and resolve requests (including image fetches/inspection and JSON schemas) before sending SSE headers.
- General Chat/Responses generations and image inputs are not cached, persisted, logged, or micro-batched.
- `/translate` retains model-separated micro-batching, in-flight deduplication, persistent cache, structured output, and placeholder protection.

## Coding and tests

- Keep TypeScript strict (TypeScript 7), ESM/NodeNext, Node.js 24+, `.js` local import specifiers, and `noUncheckedIndexedAccess`.
- Keep HTTP validation at the boundary and use `InputError` for client errors.
- Reconstruct sanitized App Server history items; never forward arbitrary client-supplied Responses items.
- Inject `StructuredRunner` fakes in unit tests; offline tests must not require login or network.
- Add exact SSE event-order tests for streaming changes.
- Preserve concurrency and queue bounds, cancellation, timeouts, and `thread/unsubscribe` cleanup.
- Avoid dependencies when the Node.js standard library is sufficient.
- If translation prompts or semantics change, bump the `translation-v3` cache identity.

## Security invariants

Do not weaken these without explicit security review:

- HTTP remains loopback-only; never allow `0.0.0.0`, LAN, or public binds.
- Bearer authentication remains enabled by default. `CODEX_BRIDGE_NO_AUTH` is a local compatibility escape hatch only.
- Never log, expose, persist, or commit bearer tokens, Codex credentials, request text, image bytes/URLs, or cached translations.
- Initialize App Server with `capabilities: { experimentalApi: false }`, set `project_doc_max_bytes: 0`, and fail closed if `thread/start` reports non-empty `instructionSources`.
- All threads remain ephemeral, non-interactive, read-only, network-disabled, and `approvalPolicy: never`.
- Keep `@openai/codex` `0.179.0` tool/capability features disabled (`apps`, `plugins`, `browser_use`, `in_app_browser`, `computer_use`, `image_generation`, `memories`, `multi_agent`, `workspace_dependencies`, `goals`, `shell_tool`, `unified_exec`, `hooks`, `tool_suggest`, `view_image`, `sleep_tool`, `unified_exec_tty`, `multi_agent_v2`, `browser_use_external`, `browser_use_full_cdp_access`, `browser_annotation_api`, `code_mode_host`, `remote_plugin`, `plugin_sharing`, `shell_snapshot`, `skill_mcp_dependency_install`, `tool_call_mcp_elicitation`, `auth_elicitation`, `in_app_local_automation`, `model_catalog_lookup`, `network_proxy`, `external_agent_memory_import`, `daemon_auto_start`, `daemon_updates`, `pets`, `pets_creation`, `guardian_approval`, `command_sessions_world_state`, `recommended_plugins`), and decline all approval/elicitation callbacks including `applyPatchApproval` and `execCommandApproval`.
- Ignore request-controlled `cwd`, tools, permissions, and local paths.
- Require bearer authentication for model and operational endpoints except the intentionally minimal root and health routes.
- Never expose or copy Codex authentication files through HTTP or release assets.

## Configuration compatibility

Canonical names use `CODEX_BRIDGE_*`. v0.1 `CODEX_TRANSLATOR_*` names remain lower-priority fallbacks for one-step migration. When both are set, the canonical name wins. New documentation and examples must use only canonical names except migration notes and compatibility tests.

## Runtime data

Ignored runtime files:

- `data/token.txt`: local bearer token.
- `data/translations.jsonl`: plaintext `/translate` cache.
- `data/runtime/`: empty Codex working directory.
- `config.ps1`: optional local configuration and secrets.

General Chat/Responses content and image inputs must not be written to `translations.jsonl` or persisted to disk.

## Changes and releases

- Never commit `data/`, `config.ps1`, `.env`, `dist/`, `node_modules/`, logs, or temp files.
- Keep `package-lock.json` synchronized and `@openai/codex` pinned to an exactly tested version.
- Update README and config examples when endpoints, setup, defaults, or environment variables change.
- Keep repository-authored work under MIT and preserve third-party licenses.
- Portable releases must contain no credentials/cache/auth data, verify the Node archive checksum, and include license texts.
- Before committing, run `npm.cmd run check`, `git diff --check`, and PowerShell syntax checks.
- For App Server or streaming changes, run live Chat, Responses, and `/translate` smoke tests when credentials are available.
