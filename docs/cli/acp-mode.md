# ACP Mode

ACP (Agent Client Protocol) mode is a special operational mode of Gemini CLI
designed for programmatic control, primarily for IDE and other developer tool
integrations. It uses a JSON-RPC protocol over stdio to communicate between
Gemini CLI agent and a client.

To start Gemini CLI in ACP mode, use the `--acp` flag:

```bash
gemini --acp
```

## Agent Client Protocol (ACP)

ACP is an open protocol that standardizes how AI coding agents communicate with
code editors and IDEs. It addresses the challenge of fragmented distribution,
where agents traditionally needed custom integrations for each client. With ACP,
developers can implement their agent once, and it becomes compatible with any
ACP-compliant editor.

For a comprehensive introduction to ACP, including its architecture and
benefits, refer to the official
[ACP Introduction](https://agentclientprotocol.com/get-started/introduction)
documentation.

### Existing integrations using ACP

The ACP Agent Registry simplifies the distribution and management of
ACP-compatible agents across various IDEs. Gemini CLI is an ACP-compatible agent
and can be found in this registry.

For more general information about the registry, and how to use it with specific
IDEs like JetBrains and Zed, refer to the
[IDE Integration](../ide-integration/index.md) documentation.

You can also find more information on the official
[ACP Agent Registry](https://agentclientprotocol.com/get-started/registry) page.

## Architecture and protocol basics

ACP mode establishes a client-server relationship between your tool (the client)
and Gemini CLI (the server).

- **Communication:** The entire communication happens over standard input/output
  (stdio) using the JSON-RPC 2.0 protocol.
- **Client's role:** The client is responsible for sending requests (for
  example, prompts) and handling responses and notifications from Gemini CLI.
- **Gemini CLI's role:** In ACP mode, Gemini CLI listens for incoming JSON-RPC
  requests, processes them, and sends back responses.

The core of the ACP implementation can be found in
`packages/cli/src/acp/acpClient.ts`.

### Extending with MCP

ACP can be used with the Model Context Protocol (MCP). This lets an ACP client
(like an IDE) expose its own functionality as "tools" that the Gemini model can
use.

1.  The client implements an **MCP server** that advertises its tools.
2.  During the ACP `initialize` handshake, the client provides the connection
    details for its MCP server.
3.  Gemini CLI connects to the MCP server, discovers the available tools, and
    makes them available to the AI model.
4.  When the model decides to use one of these tools, Gemini CLI sends a tool
    call request to the MCP server.

This mechanism lets for a powerful, two-way integration where the agent can
leverage the IDE's capabilities to perform tasks. The MCP client logic is in
`packages/core/src/tools/mcp-client.ts`.

## Capabilities and supported methods

The ACP protocol exposes a number of methods for ACP clients (for example IDEs)
to control Gemini CLI.

### Core methods

- `initialize`: Establishes the initial connection and lets the client to
  register its MCP server.
- `authenticate`: Authenticates the user.
- `newSession`: Starts a new chat session.
- `loadSession`: Loads a previous session.
- `prompt`: Sends a prompt to the agent.
- `cancel`: Cancels an ongoing prompt.

### Session control

- `setSessionMode`: Allows changing the approval level for tool calls (for
  example, to `auto-approve`).
- `unstable_setSessionModel`: Changes the model for the current session.

### File system proxy

ACP includes a proxied file system service. This means that when the agent needs
to read or write files, it does so through the ACP client. This is a security
feature that ensures the agent only has access to the files that the client (and
by extension, the user) has explicitly allowed.

### Asking the user questions

The `ask_user` tool lets the agent ask the user to pick between options, type a
free-form answer, or do both at once. Over ACP it travels through
`session/request_permission`, because that is the only method that blocks the
turn until the user replies.

`session/request_permission` can only carry a flat list of options and returns a
single `optionId`, which cannot express a question with an automatically added
"Other" field, multi-select, free-form text, or several questions in one call.
The full question set therefore travels in the ACP reserved `_meta` field:

```jsonc
// agent -> client, params._meta
{
  "gxde-ai-core": {
    "askUser": {
      "questions": [
        {
          "header": "Approach",
          "question": "你希望我怎么做？",
          "type": "choice", // or "text", "yesno"
          "multiSelect": false,
          "placeholder": "请说明其他做法",
          "options": [
            { "label": "以 repo1 为基准", "description": "..." },
            { "label": "以 repo2 为基准", "description": "..." },
          ],
        },
      ],
    },
  },
}
```

To answer, the client returns the usual selected outcome with the answers keyed
by question index, matching the shape the terminal UI produces:

```jsonc
// client -> agent, response
{
  "outcome": {
    "outcome": "selected",
    "optionId": "ask_user/submit",
    "_meta": {
      "gxde-ai-core": {
        "askUser": { "answers": { "0": "以 repo1 为基准" } },
      },
    },
  },
}
```

Indexes that are missing, out of range or blank are dropped, so the client can
submit a partially answered set. Returning `{"outcome": "cancelled"}` cancels
the question, and the tool reports that the user dismissed it.

Clients that ignore `_meta` still work for the common case: a single plain
choice question is flattened into one permission option per choice, so picking
an option answers it. The question text is also rendered into the tool call
content, so it is visible in any client that displays tool call content.

## Debugging and telemetry

You can get insights into the ACP communication and the agent's behavior through
debugging logs and telemetry.

### Debugging logs

To enable general debugging logs, start Gemini CLI with the `--debug` flag:

```bash
gemini --acp --debug
```

### Telemetry

For more detailed telemetry, you can use the following environment variables to
capture telemetry data to a file:

- `GEMINI_TELEMETRY_ENABLED=true`
- `GEMINI_TELEMETRY_TARGET=local`
- `GEMINI_TELEMETRY_OUTFILE=/path/to/your/log.json`

This will write a JSON log file containing detailed information about all the
events happening within the agent, including ACP requests and responses. The
integration test `integration-tests/acp-telemetry.test.ts` provides a working
example of how to set this up.

## Usage and cost statistics

All provider protocols feed a session usage ledger. Query it with
`gxde-ai-core/session/billing`, passing `{ "sessionId": "..." }`. The response
contains `requestCount`, `unpricedRequests`, aggregate `tokens` (`input`,
`output`, `cachedRead`, `cachedWrite`), and `totals` grouped by currency. Each
currency total separates `reported` and `estimated` amounts.

Every `usage_update` also carries `_meta["gxde-ai-core/billing"]`, which
contains that snapshot plus the newly recorded `request`. Its stable `id`,
account, model, tokens, and optional `charge` let clients persist and
deduplicate charges independently of transcript edits, retries, and replacement
ACP sessions. A charge's `source` is `reported` or `estimated`. Unpriced
requests retain token statistics. Currencies are never converted or combined
into one amount. The legacy request-cost metadata remains available.

Reported provider charges take precedence. Otherwise, model metadata can supply
a `pricing` object with `currency`, `input`, `output`, and optional `cachedRead`
and `cachedWrite` rates per million tokens. Unspecified cache rates use the
input rate. ACP billing fetches official prices on demand for direct DeepSeek
and Mistral endpoints, using the DeepSeek Markdown price table and the
structured model/pricing JSON embedded in Mistral's official documentation. No
credentials or prompts are sent to documentation sites. Only validated token
prices with explicit currency/units are accepted; successful refreshes replace
the model and alias catalog. Relay accounts retain their own configured/reported
pricing.

Prices are cached in memory and under the active Core home directory's
`cache/pricing/` for five minutes, shared across sessions/process restarts.
Concurrent refreshes are deduplicated in-process. Downloads time out after five
seconds; failures retry after thirty seconds. Expired validated caches remain
usable with `stale: true`. If there is no validated cache, dated built-in
snapshots provide a last-resort estimate, also explicitly marked stale. A
removed model in a successfully refreshed catalog is left unpriced, rather than
silently using its previous rate. No price-fetch failure aborts the model
response.

Estimated `charge.pricing` persists the rates actually used (`currency`,
`input`, `output`, optional cache rates) and their provenance: `origin`
(`official`, `cache`, `builtin`, `configured`), `url`, `retrievedAt` or `asOf`,
and `stale`. Historical request amounts never change when prices refresh. AI See
only displays queried financial data for recognized official endpoints; local
estimates and relay totals are not automatic header fallbacks. See
[official provider billing capabilities](./provider-billing.md). DeepSeek
peak/off-peak prices are independently read from the official table and selected
at request time using Beijing time and the 2026–2027 holiday schedules. Changed
time-band policies are rejected rather than guessed; later years retain the
weekday schedule until holiday definitions are maintained.

The synchronous `UsageLedger.record` API retains built-in estimation for callers
that explicitly need an offline ledger; ACP uses `recordAsync` for live pricing.
Built-in snapshots are maintained in `packages/core/src/billing/pricing.ts`.
[Mistral pricing](https://docs.mistral.ai/inference/pricing?currency=usd),
[DeepSeek pricing](https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md).

The query returns the current ACP session's in-memory ledger. Clients retain
request records to preserve totals across process restarts. Older histories
without token and charge records cannot reconstruct past charges.

Provider-reported account totals and balances are available separately through
`gxde-ai-core/auth/providers/billing`, with optional `accountId` (the active
account is used by default). Its status is `available`, `unsupported`, or
`unavailable`. `used` and `remaining` values contain `amount` and `unit`, with
the scope and query source included. Results are cached for 30 seconds per
account, endpoint and credential. The account-list response also provides
`billingPolicies`, keyed by account ID, with `official`, `providerId`, `query`,
and `automatic`. Billing results include `official` and `providerId`, and may
include `quotas` (`id`, `window`, `usedPercent`) independently of monetary
values. Only verified official balance/plan-query policies are polled
automatically by AI See. Existing generic relay queries remain available for
explicit manual use.

The query supports DeepSeek balance and compatible New API usage endpoints. New
API site configuration determines whether quotas represent USD, CNY or custom
credits. Custom units and their exchange rates come from the endpoint
configuration; no relay domain, symbol or conversion rate is hard-coded.
Dashboard responses also preserve explicitly declared provider units, including
non-ISO credits. Unlimited quotas have no remaining balance. Legacy dashboard
values without a declared currency retain an unspecified provider unit. Account
totals must not be added to the per-conversation request ledger. Model discovery
also retains upstream `price_description` as `priceDescription` for display,
without inferring token prices from free text.

Model discovery preserves context limits from `context_window`,
`context_length`, `max_context_length` (Mistral), and `inputTokenLimit`
(Gemini). Configured context limits take precedence. Official Mistral Large 4
aliases default to 1,048,576 tokens and `mistral-large-2512` to 262,144,
matching `/v1/models` checked on 2026-12-01. This avoids the generic
32,768-token fallback inflating context usage percentages for existing Mistral
accounts without explicit limits.

Known Claude model versions also have built-in context defaults, including relay
IDs with routing prefixes and suffixes. Opus 5.5 and the other documented 1M
Claude models use 1,000,000 tokens; known older Claude 4 models use 200,000.
Configured/discovered limits override these defaults to allow relay-specific
limits. Unknown versions retain the generic fallback; model names sent to the
provider are unchanged. Reviewed on 2026-12-01 against
[Claude context windows](https://platform.claude.com/docs/en/build-with-claude/context-windows).

### Interrupted model streams

Transient socket failures (including Undici `UND_ERR_SOCKET` /
`TypeError: terminated`) and streams ending before a completion marker use the
existing bounded model-request retry policy. Cancellation is not retried. A
retry replaces only the incomplete model response; completed tool rounds are not
re-executed.

Before each model request, Core sends an empty `agent_message_chunk` with
`_meta["gxde-ai-core/stream"] = { "id": "<request UUID>", "phase": "start" }`.
Clients can snapshot the current assistant response. Before a retry of that
request, the same metadata is sent with `phase: "retry"`; clients restore that
snapshot before appending replacement chunks. Tool requests and per-attempt
usage are also cleared on retry. Clients that ignore this optional metadata
remain protocol compatible.

For a manual in-place retry after an interrupted request, send `session/prompt`
with an empty `prompt` and `_meta["gxde-ai-core/retry"]: true`. Core restores
the history checkpoint immediately before the failed model request and resends
that request's parts (including completed tool results), without replaying the
original user prompt or re-executing previous tool calls. The checkpoint is
session-local, replaced by a new prompt, and consumed after a successful retry.
If unavailable, Core returns an error instead of restarting the task.

A failed or cancelled turn can also be continued with an ordinary new prompt.
Core restores the same checkpoint and sends the unsent parts together with the
new message, so completed tool rounds and the original request are kept.
Requests the provider refused (HTTP 400, 413 or 422, or a context overflow) are
not carried along, because sending them again would fail again. Clients can
detect this through `sessions.resumesInterrupted` in the `gxde-ai-core`
capability metadata and should keep the session instead of creating a new one.

### Output limit

When a response reaches the output token limit, Core asks the model to continue,
up to three times in a row, and then ends the turn with `max_tokens`. A tool
call that was cut off is not run. Anthropic-protocol requests allow 32,000
output tokens by default and fall back to the lower cap a model or relay names.

### Shell call details

Tool call notifications include standard ACP `rawInput` so clients can retain
the exact shell command and any explicit `dir_path` independently of its display
title. Output-only updates do not replace these inputs. Terminal cell arrays
(`AnsiOutput`) are converted to text content, preserving line breaks,
indentation and Unicode while removing terminal right-padding. The same
conversion applies when restoring recorded tool calls.

When a shell command fails, its captured output is sent along with the error; a
nonzero exit code is reported as a failed tool call. The model's error response
also retains output, so both the UI and subsequent diagnosis can inspect it.
Clients should render output as selectable text, never HTML, and allow shell
calls without output to expand so their commands remain inspectable.

### Reading an explicitly requested path outside the workspace

Built-in `read_file`, `glob`, `grep_search`, `list_directory` and explicit
`read_many_files` include paths request ACP read permission before their normal
path validation when the requested file or directory is outside the workspace.
For example, a session rooted at `Project Iteration 3` can request read access
to `Project Iteration 2/app/src/test` and then copy those tests into its
workspace.

The permission dialog names the canonical path and scope. Approval grants read
access to that file, or that directory and its descendants, for this session. It
does not add a writable workspace root. Later native read/search calls reuse the
grant. Mutating tools retain their normal path and approval checks. New sessions
do not inherit these grants. The existing external attachment flow now accepts
directories as well as files.

A denial blocks retries of that path and its descendants for the current user
turn, including a denied external attachment. A subsequent user prompt can
request permission again. Cancellation never creates a grant. Internal workspace
and project-temp protections are not converted into external path permissions.

This flow does not change filesystem MCP servers' independent allowed-directory
lists or grant shell access. Use the built-in tools for the approved source
path; an MCP server may still reject it under that server's own configuration.

## GXDE Skill registration

Desktop callers can manage skills over the following extension methods (also
advertised in `initialize.agentCapabilities._meta['gxde-ai-core'].skills`):

| Method                           | Parameters                              |
| -------------------------------- | --------------------------------------- |
| `gxde-ai-core/skills/list`       | `scope`, optional `workspace`           |
| `gxde-ai-core/skills/install`    | above plus `source`, optional `subpath` |
| `gxde-ai-core/skills/setEnabled` | above plus `name`, `enabled`            |
| `gxde-ai-core/skills/remove`     | above plus `name`                       |

`scope` defaults to `user`. `workspace` scope requires an existing absolute
workspace directory supplied by the caller; operations never change the process
working directory. Installation accepts a local directory or `SKILL.md` path, a
`.skill` archive, or a Git repository URL (with optional `subpath` for a
repository subdirectory), and copies the skill and bundled resources into Core's
standard skills directory for that scope. Duplicate names are rejected rather
than overwritten. Removing an installed skill preserves its original source.
Skills discovered through `.agents/skills` can be toggled, but must be removed
at their source.

The list includes `name`, `description`, `location`, `managed`, and `enabled`.
`enabled` refers to the disabled list in the selected scope. Other scopes and
existing workspace trust/admin policies still apply to actual activation. The
registration API does not grant workspace trust or expose an install tool to the
model. Existing sessions refresh their skill catalog and activation tool before
the next turn after a registration change, including retries, without discarding
chat history or changing a running tool round.

### On-demand discovery for the agent

ACP sessions receive an enabled-skill catalog (names and descriptions only) in
turn-scoped `context_injector` context on their first model request. This
composes with caller-supplied context, and does not add messages to the
transcript. Every subsequent turn keeps short discovery guidance in the system
prompt:

- `list_skills({query?: string})` returns currently available names and
  descriptions. It is read-only, filters by case-insensitive substring, and uses
  the session's effective catalog, including workspace trust and disabled-skill
  rules.
- `activate_skill({name: string})` loads a chosen skill's instructions and
  resources under the existing activation permission policy.

The full catalog is not repeated in later system prompts or activation tool
schemas. New/loaded sessions get their own initial announcement; compaction can
recover the catalog through `list_skills`. A failed initial model request keeps
its announcement for retry. Internal commands do not consume the initial
announcement. Registration changes refresh the catalog before a later turn so
the discovery tool sees them. The ordinary interactive CLI retains its existing
catalog presentation.
