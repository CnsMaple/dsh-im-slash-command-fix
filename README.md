# IM slash command fix

Fixes [deepseek-harness discussion #14504](https://github.com/deepseek-ai/deepseek-harness/discussions/14504):
slash commands such as `/help`, `/status`, `/stop`, `/clear`, `/new` and the
`/compact` passthrough were all treated as ordinary messages in IM chats (Feishu/Lark,
QQ, ...) and never answered.

## Cause

`@deepseek-ai/dsh-im` parses commands with `parseCommand()`, which only inspects the
direct children of `<message>`. The connector/adapter runs `normalize()`
(`@deepseek-ai/satori-element`), which wraps plain text in a `<p>` paragraph, so
`/help` arrives as `<message><p><text>/help</text></p></message>`. `parseCommand()`
sees the paragraph instead of a text node and returns `undefined`.

## What this plugin does

It listens on `satori/receive` with `prepend: true`, so it runs before IM intake
(whose listener is appended). When a message's content is a single `<p>` paragraph that
begins with a `/name` command, it hoists that paragraph's children to the message level.
Intake's `parseCommand()` then finds the leading text node and parses the command.

- Only command-shaped messages are reshaped; ordinary messages and text such as
  `/new/project` or `hi /help` are untouched.
- Works for direct chats and for group `@bot /help` where the mention sits inside the
  same paragraph.
- Nothing under `node_modules` is edited, so the fix survives profile reinstalls and DSH
  upgrades, and it covers every IM adapter rather than one platform.
- Turn the plugin off to return to the stock behavior.

This is a local workaround until the parsing fix lands upstream in `@deepseek-ai/dsh-im`.
