# Document input

Core forwards PDF bytes to the selected provider's native document input. It
uses OpenCode's protocol mappings adapted to Core's own content/tool interfaces.

## Read a local PDF

Ask Core to read a PDF path, or call `read_file` with
`{"file_path":"/absolute/path/report.pdf"}`. For `read_many_files`, explicitly
include the name or extension, such as `{"include":["reports/*.pdf"]}`; broad
source-code globs continue to skip PDFs. Read operations retain the existing
workspace, ignore-file and permission checks.

PDFs are binary document parts, not extracted lines: `start_line` and `end_line`
do not select PDF pages. Split a large document into smaller PDFs with an
external tool if needed. Core does not claim a PDF was understood merely because
its bytes were read; that requires a successful model response.

## ACP attachments and tool results

ACP clients can send an embedded `resource` whose `resource` has a `uri`,
`mimeType: "application/pdf"`, and base64 `blob`. Local `resource_link` paths
are handled by Core's existing file-reading path. AI See currently sends a
non-image attachment's local path so the agent can call `read_file`.

Media from a tool result is sent as separate model content rather than putting
base64 inside JSON text. Both sibling inline parts and inline media nested in a
function response are supported by the provider adapter. Tool-call IDs and tool
results remain paired, including multiple tools returning documents together.

## Provider routes and limits

| Route                              | PDF representation                                       |
| ---------------------------------- | -------------------------------------------------------- |
| OpenAI-compatible Chat Completions | `file` with `filename` and a base64 `file_data` data URI |
| Anthropic Messages                 | `document` with a base64 `application/pdf` source        |
| Mistral preset                     | `document_url` with a base64 PDF data URI                |
| Gemini                             | Existing native `inlineData` PDF handling                |

When a model rejects the document (HTTP 400, 404, 415 or 422), Core sends the
request again with the PDF's text instead and remembers this for the model. The
text comes from `pdftotext` (`poppler-utils` on Debian, `poppler` on Arch); if
it is missing or the PDF is a scan, the model is told so and the turn goes on.

For native input, the endpoint **and model** must support the corresponding PDF
input. Protocol compatibility alone is not a promise of document capability,
including at relay endpoints. Core does not download arbitrary `fileData` URIs
in the provider adapter. Use a local read or embedded resource instead.

Local reads already enforce a 20 MiB file bound. The port also rejects inline
PDFs over 20 MiB before sending OpenAI/Anthropic/Mistral requests, including ACP
blobs that bypass local reads. Providers can have lower file, page or token
limits. Invalid/unsupported media is an error, not a silently omitted
attachment.

Local OCR and Office conversion are not included. Scans need a model that
supports visual PDF input.

## Source and license

See [the OpenCode port record](../../third_party/opencode/README.md), which pins
the upstream revision and identifies source and adapted files. The MIT module's
copyright and full MIT license are preserved alongside the project's Apache-2.0
license; the complete notice ships in package and standalone distributions.
