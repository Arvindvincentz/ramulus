[简体中文](../../zh-CN/product/companion-memory.md)

# How a Companion remembers

Each Companion uses its own private memory. Ask it to remember something, change a preference, forget a detail or describe the conventions it remembers. Everyday use needs no visit to the Memory page.

## When memory is used

- **At the start of a conversation or on resume**, load a short list of core preferences and a topic index. Read the relevant topics as needed. Other Companions and Workbench Agents never receive these memories.
- **During a conversation**, the Companion answering the user decides what will matter later. It can save durable preferences, corrections and stable project conventions in the current turn. One-time requests stay in the conversation. This takes no extra model call per message.
- **During idle time**, the Host checks saved memory locally after about five minutes of inactivity by default. It can archive expired, unpinned notes locally. A model reviews saved notes only when a file nears capacity and the contents have changed since the last successful review. Each Companion can start at most one automatic review in 24 hours. A new message takes priority.
- **On a direct request to remember or forget**, act in the current turn and verify the result. Keep unrelated details in the same topic. Forgetting changes the memory used in future conversations. Existing chat history and recovery snapshots remain.

Turning off automatic memory stops automatic capture and idle reviews. You can still ask the Companion to remember, change or forget something. For example, if you discuss a language and later ask to save only a date format, only the date format should be saved. Read-only sessions cannot save changes.

## Do long conversations trigger reviews?

Long messages, turn counts, context compaction and completed matters do not trigger model reviews on their own. The Host sends no chat excerpts for background extraction. To organize notes immediately, open Memory and select **Organize memories** under **More actions**.

## When to involve the user

“Use English this time” applies once. “Use English from now on” updates the language preference. When unsure, preserve the existing memory. Ask a concrete question in the conversation only when the answer affects the task at hand.

Shared words never create a task. Background maintenance leaves pinned content alone, skips uncertain replacements and large deletions, and rejects credentials. Pending proposals from older versions cannot overwrite later edits. Correct a memory in conversation or open Memory to review, edit or forget it. Snapshots taken before changes support recovery.
