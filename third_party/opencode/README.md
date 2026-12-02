# OpenCode document input port

- Upstream: https://github.com/anomalyco/opencode
- Revision: `8b3bb7dda472f62f0d5f5feca9db6d4799eca669`
- License: MIT; the unmodified upstream license is in [LICENSE](LICENSE).
- Upstream copyright: Copyright (c) 2025 opencode.

Adapted upstream sources:

- `packages/ai/src/protocols/openai-chat.ts`: `lowerMedia`, PDF `file` blocks.
- `packages/ai/src/protocols/anthropic-messages.ts`: `lowerMedia`, base64 PDF
  `document` blocks.
- `packages/ai/src/protocols/mistral-chat.ts`: `lowerMedia`, PDF `document_url`.
- `packages/core/src/aisdk.ts`: `toolMessage`, media travels separately from
  serialized tool output.
- `packages/core/src/tool/read-filesystem.ts`: 20 MiB media ingestion bound.

GXDE adaptations live in `packages/core/src/providers/documentContent.ts` (MIT).
`contentGenerator.ts` integrates this module with Core's Gemini-shaped parts,
provider account selection, tool-call pairing and streaming. Existing Core file
reading, ACP resource resolution and Gemini transport are reused. OpenCode's
Effect runtime, provider SDKs, filesystem implementation, model catalog, prompts
and application UI are not imported. The protocol mappings and tool-media
integration are covered by Core tests.

This port forwards documents to a capable model. It does not import a local PDF
text extractor, OCR engine, or general Office document converter.

Distribution: the full MIT notice is also embedded in root/package `NOTICE`.
Builds copy this license to `dist/licenses/opencode-LICENSE` and
`bundle/licenses/opencode-LICENSE`; standalone and Debian builds retain the
bundle sidecar licenses. Source notices and the upstream copyright are retained.
