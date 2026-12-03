# Conversation history and workspace rewind

ACP clients can record Code turns in an explicitly selected project folder by
adding metadata to `session/prompt`:

```json
{
  "_meta": {
    "gxde-ai-core/history": {
      "conversationId": "stable-client-conversation-id",
      "messageIndex": 0
    }
  }
}
```

`messageIndex` is the zero-based position of the user message in the client's
visible history. Keep the conversation ID stable when rebuilding an ACP session
or restarting Core. Include the same metadata for in-place retries.

Mutating tools record before/after snapshots in Core's private shadow Git
repository. The journal persists under the project's private runtime directory.
Snapshots and tool execution are serialized per workspace so concurrent recorded
Code conversations do not absorb each other's tool changes. Git must be
installed; the workspace does not need a user Git repository. The user's commits
and index are not used or reset. Workspace roots that contain Core runtime
storage (such as the home directory) are rejected to avoid recursively
snapshotting that storage. GXDE AI See uses history-only rewind in Code sessions
without a selected folder.

To remove the selected user turn and everything after it, first call the
extension method `gxde-ai-core/history/rewind`:

```json
{
  "cwd": "/absolute/workspace/path",
  "conversationId": "stable-client-conversation-id",
  "messageIndex": 0,
  "files": true
}
```

The response contains the reverted workspace-relative paths in `files`. Reverse
patches are checked together against a temporary index before applying the final
patch to the working tree. Conflicting later edits cause an error without
changing files or consuming the journal. Unrelated files and nonconflicting
later edits remain in place. Stop all recorded turns in that workspace before
rewinding.

Only after a successful response should the client truncate its visible history
and discard the old ACP session. Replay the retained messages into a fresh
session when sending the edited prompt. A failed model stream's in-place retry
is a continuation and should not rewind completed tools.

With `files: false`, Core discards the selected journal entries while leaving
the files unchanged. Use this for history-only edits or messages predating this
feature. File rewind rejects an unrecorded target turn rather than implying that
older changes have been restored. A process interruption that prevents the
after-tool snapshot from completing also requires history-only rewind; its
persistent pending entry prevents false success after restarting Core.

The journal covers completed tool execution inside the workspace, including
partial writes from failed tools. Git-ignored files, files outside the
workspace, changes made later by background processes, external services,
commits made by shell commands, and model billing cannot be undone by this
feature. Manual edits made concurrently during an individual tool operation
cannot be reliably attributed to their author; avoid editing the same files
while a mutating tool is running. This feature is not a replacement for backups
or user version control.
