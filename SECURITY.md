# Security

## Intended deployment

Codex Bridge is designed for one user on one computer. It must remain bound to a loopback address and must not be exposed as a LAN, public, shared-account, resale, or hosted proxy service.

The bridge uses the user's local authentication through the official Codex runtime. It must never read, copy, return, bundle, or log Codex authentication files or tokens.

General requests, accepted image inputs, and translation source text are sent to OpenAI's Codex service for model processing. Do not submit content that your account or organization is not permitted to send to that service.

## Local secrets and cached text

- `data/token.txt` is the local bearer token protecting HTTP endpoints.
- `data/translations.jsonl` can contain `/translate` source text and translations in plaintext.
- `config.ps1` can contain local configuration or a custom bearer token.

These paths are ignored by Git. Never attach them to issues or support requests.

To rotate the local key, stop the bridge, remove `data/token.txt`, start again, and update every local client. Set `CODEX_BRIDGE_PERSIST_CACHE=false` to disable persistent translation caching. Remove `data/translations.jsonl` while stopped to clear it.

General Chat Completions and Responses content, including image inputs, is not written to the translation cache. Codex Bridge must not persist or log image bytes, data URLs, or remote image URLs.

## Image inputs

Vision compatibility is deliberately narrow. Chat Completions accepts `image_url` parts only in `user` messages, and Responses accepts `input_image` parts only in `user` messages. Images in `system`, `developer`, or `assistant` messages are rejected. Local paths, `file_id`, audio, image generation, and tool-mediated image access are not supported.

An image may be supplied either as a strict canonical RFC 4648 base64 data URL (enforcing canonical padding and zero trailing bits; `image/jpg` is accepted and canonicalized by magic bytes) or as a public HTTP(S) URL. Declared media types are never trusted by themselves; every image is inspected in memory and canonicalized by its actual file signature before App Server handoff.

Remote HTTP(S) downloads enforce strict SSRF and transport controls:

- Only standard ports `80` (`http:`) and `443` (`https:`) are allowed; URL credentials and fragments are rejected.
- Reserved and internal hostnames (`localhost`, `*.localhost`, `local`, `*.local`, `internal`, `*.internal`, `home.arpa`, `*.home.arpa`, `metadata.goog`, `instance-data`, `*.instance-data`) and all non-public IPv4/IPv6 ranges (private, loopback, CGNAT, link-local, cloud metadata `168.63.129.16`, benchmarking, documentation, multicast/reserved, ULA, Teredo/6to4, `3f00::/8`, and non-public IPv4-mapped IPv6) are blocked on the initial URL and on every redirect.
- All DNS records returned for a hostname must validate as public before any connection attempt. Connections use a pinned `lookup` callback, explicit TLS `servername` SNI (`rejectUnauthorized: true`), IPv4/IPv6 connect failover across validated public addresses, and `agent: false` so environment proxy settings cannot bypass SSRF checks.
- Raw response headers (`rawHeaders`) are inspected directly so duplicate `Location`, `Content-Length`, `Content-Type`, or `Content-Encoding` headers fail closed. Requests send `Accept-Encoding: identity` and reject non-identity `Content-Encoding`.
- Redirects are capped at 3 hops (no HTTPS-to-HTTP downgrade), remote fetches are bounded by a 15-second timeout and a max-2 concurrent fetch semaphore, and both `Content-Length` and streamed byte limits plus abort propagation are enforced.

Only single-frame PNG, JPEG, WebP, and GIF images are accepted (APNG, animated WebP, and multi-frame/looping GIFs are rejected). Parser and resource limits are enforced before SSE headers begin:

- At most 8 images per request, 5 MiB decoded per image, 8 MiB decoded total, 8192 pixels per axis, and 20 megapixels.
- Strict PNG CRC/structure checks, max 4,096 chunks, 84 MiB raw scanline cap, and bounded inflation for `iCCP`, `zTXt`, and compressed `iTXt` metadata chunks (1 MiB per chunk, 2 MiB total).
- Strict JPEG marker/frame/EOI checks (max 64 scans) and strict GIF/WebP structural validation.
- Zero image caching, disk persistence, or logging of image bytes, data URLs, or remote URLs.

The pinned Codex App Server does not faithfully implement every OpenAI image `detail` mode. Codex Bridge maps `low` to `high` and reports `X-Codex-Bridge-Image-Detail-Fallback: low->high`; omitted or `auto` detail is mapped to `original`. This affects processing cost and fidelity, not the image-input security boundary.

## Untrusted input

All messages, instructions, translation text, context, glossary values, metadata, image references, image bytes, schemas, and content parts are untrusted input. Security-sensitive changes must preserve:

- sanitized reconstruction of allowed text and user-image history items;
- explicit rejection of images in non-user roles and of tool, function, local-file, `file_id`, audio, image-generation, stateful, background, stored-response, `json_object`, and `strict: false` requests;
- strict inline-image validation and SSRF-safe public HTTP(S) fetching with redirect revalidation and zero image persistence or logging;
- separate general and translation instruction profiles;
- App Server initialization with `experimentalApi: false`, `project_doc_max_bytes: 0`, and a fail-closed `instructionSources` isolation check on `thread/start`;
- disabled shell, network, MCP, plugins, apps, browser/computer use, memory, hooks, and `@openai/codex` `0.179.0` tool/capability flags (`view_image`, `sleep_tool`, `unified_exec_tty`, `multi_agent_v2`, `browser_use_external`, `browser_use_full_cdp_access`, `browser_annotation_api`, `code_mode_host`, `remote_plugin`, `plugin_sharing`, `shell_snapshot`, `skill_mcp_dependency_install`, `tool_call_mcp_elicitation`, `auth_elicitation`, `in_app_local_automation`, `model_catalog_lookup`, `network_proxy`, `external_agent_memory_import`, `daemon_auto_start`, `daemon_updates`, `pets`, `pets_creation`, `guardian_approval`, `command_sessions_world_state`, `recommended_plugins`), plus declined approval and elicitation callbacks including `applyPatchApproval` and `execCommandApproval`;
- ephemeral read-only Codex threads;
- final-answer-only streaming;
- bounded Structured Outputs JSON Schema validation (`<= 65_536` bytes, depth `<= 16`) and translation structured-output and placeholder validation;
- bounded request, queue, concurrency, batch, and timeout limits;
- route-scoped HTTP `413 Payload Too Large` body-limit enforcement (`CODEX_BRIDGE_BODY_LIMIT`: 12 MiB default / 16 MiB max on Chat and Responses; strict 1 MiB cap on `/translate` and `/v1/translate`), a concurrent body-read cap on Chat/Responses, body-read timeouts, and `415 Unsupported Media Type` rejection when a non-JSON `Content-Type` header is provided;
- loopback `Host`, `Origin`, and `Sec-Fetch-Site` validation against DNS rebinding and cross-site browser requests, with no permissive CORS headers;
- allowlisted child-process environment variables and isolated `runtime/` working directory for Codex App Server subprocesses;
- redaction of bearer tokens, API keys, JWTs, local filesystem paths, OS error internals, and stack frames from HTTP/SSE errors, `/health`, and logs;
- turn interruption and unsubscribe cleanup after aborts and failures.

## Local API authentication

The local API Key is independent from the user's Codex login. It is generated separately on every installation unless overridden with `CODEX_BRIDGE_TOKEN`. Do not paste `Bearer ` into an application's API Key field unless that application explicitly requires a complete Authorization header.

`CODEX_BRIDGE_NO_AUTH=true` is intended only for incompatible localhost clients. It does not permit a non-loopback bind and should not be combined with a browser-accessible permissive CORS proxy.

## Reporting

Use GitHub private vulnerability reporting when available. For non-sensitive bugs, open a normal issue with a minimal synthetic reproduction.

Do not include Codex credentials, bearer tokens, private request text, cache contents, full environment dumps, or identifying local paths in reports.
