# Web search tool (`google_web_search`)

The `google_web_search` tool allows the Gemini agent to retrieve up-to-date
information, news, and facts from the internet via Google Search.

## Technical reference

The agent uses this tool when your request requires knowledge of current events
or specific online documentation not available in its internal training data.

### Arguments

- `query` (string, required): The search query to be executed.

## Technical behavior

- **Grounding:** Returns a generated summary based on search results.
- **Citations:** Includes source URIs and titles for factual grounding.
- **Processing:** The Gemini API processes the search results before returning a
  synthesized response to the agent.

## Use cases

- Researching the latest version of a software library or API.
- Finding solutions to recent software bugs or security vulnerabilities.
- Retrieving news or documentation updated after the model's knowledge cutoff.

## Next steps

- Follow the [Web tools guide](../cli/tutorials/web-tools.md) for practical
  usage examples.
- Explore the [Web fetch tool reference](./web-fetch.md) for direct URL access.

## DashScope fallback (`web_search`)

When Google Search is unreachable or returns no verifiable source URLs, GXDE AI
Core's system prompt directs the agent to Qwen Code's DashScope-backed
`web_search`. Google Search uses a Gemini-compatible account. With a different
chat provider, set `GEMINI_API_KEY` to send the search directly to Gemini. The
fallback works with a supported OpenAI-compatible DashScope or QwenCloud
account, or with a separate DashScope search key when using another chat
provider.

Set `WEB_SEARCH_API_KEY` (or `DASHSCOPE_API_KEY`) to use a dedicated key. By
default it uses the mainland China DashScope endpoint. Set `WEB_SEARCH_BASE_URL`
to the matching region's HTTPS Responses API base, for example
`https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. Searches and page
extraction are billed to the search key. The request contains the search query,
without chat history.

Options: `WEB_SEARCH_MODEL` (default `qwen3.8-flash`),
`WEB_SEARCH_EXTRACTOR=false` to disable opening result pages,
`WEB_SEARCH_TIMEOUT_MS` (default 120000), `WEB_SEARCH_MAX_PER_SESSION` (default
200), or `ENABLE_WEB_SEARCH=false` to disable the fallback.

AI See's settings window can save, replace, or clear a dedicated search key for
Gemini, DashScope, DeepSeek, Exa, or Perplexity. The next search reads the
updated key. The window displays only whether a dedicated key is saved. Removing
a saved key allows environment or supported account credentials to take effect
again.

For `web_search`, the optional `provider` parameter selects `dashscope`,
`deepseek`, `exa`, or `perplexity`. With no selection Core uses the first
configured provider in that order. DeepSeek can also reuse an official DeepSeek
account. The corresponding environment variables for the additional services are
`DEEPSEEK_API_KEY`, `EXA_API_KEY`, and `PERPLEXITY_API_KEY`.
