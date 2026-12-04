# Turn-scoped caller context

`context_injector` is an internal caller API for supplying reference text to one
turn. It is not a model-visible tool. The caller decides which context to
include on each request; there is no queue or persistent context setting.

## ACP callers

Include the following metadata in `session/prompt`:

```json
{
  "sessionId": "session-id",
  "prompt": [{ "type": "text", "text": "Check the current task" }],
  "_meta": {
    "gxde-ai-core/context_injector": {
      "text": "Caller-selected reference material for this turn."
    }
  }
}
```

Omit the metadata or supply an empty text string to omit injection. Invalid
payloads return an invalid-parameters error before starting the turn. Support is
advertised in `agentCapabilities._meta["gxde-ai-core"].contextInjector`.

The context applies to the main model's requests throughout this turn, including
tool continuations and automatic retries. A later prompt or manual retry must
explicitly supply its own text; previously supplied text is not reused.

## Embedded callers

Wrap and await the complete turn with the exported Core helper:

```ts
import { context_injector } from '@google/gemini-cli-core';

await context_injector(referenceText, async () => {
  for await (const event of client.sendMessageStream(...turnArguments)) {
    await handleEvent(event);
  }
});
```

Consume asynchronous generators inside the callback. Returning an unconsumed
generator does not run the turn while the context is active. Detached work
cannot continue reading the context after the callback finishes.

## Lifetime and isolation

The text is appended to temporary system instructions as caller-provided
reference data, without changing the stored system instruction or adding a
conversation message. It does not override system instructions or the user's
request. Context is isolated between concurrent callers and is not automatically
supplied to subagents or utility model requests.

This is an injection-lifetime guarantee, not a secrecy guarantee: normal request
tracing can contain the text, and model responses that quote it remain ordinary
conversation history.
