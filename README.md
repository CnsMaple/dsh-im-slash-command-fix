# IM reply enhancer

An IM Host plugin for DeepSeek Harness with three reply capabilities. The first is the
original [deepseek-harness discussion #14504](https://github.com/deepseek-ai/deepseek-harness/discussions/14504)
fix; the other two are Feishu/Lark reply behaviours.

## 1. Slash-command fix (all IM adapters)

`@deepseek-ai/dsh-im` parses commands with `parseCommand()`, which only inspects the direct
children of `<message>`. The connector/adapter runs `normalize()`
(`@deepseek-ai/satori-element`), which wraps plain text in a `<p>` paragraph, so `/help`
arrives as `<message><p><text>/help</text></p></message>` and is treated as ordinary input.

This plugin listens on `satori/receive` with `prepend: true` (before IM intake's own
listener). When a message's content is a single `<p>` paragraph beginning with a `/name`
command, it hoists that paragraph's children to the message level, so `parseCommand()`
finds the leading text node. Only command-shaped messages are reshaped; things such as
`/new/project` or `hi /help` are untouched. Works for direct chats and group `@bot /help`.

## 2. Feedback reactions: OnIt → CheckMark (Feishu/Lark)

- When an admitted message is handed to an agent session, the bot adds the **OnIt**
  reaction to the user's message immediately.
- When that session's turn ends, the OnIt reaction is removed and **CheckMark** is added.

Wiring: the `im/message` waterfall (a `handled` outcome with sessions) starts the
flow; the `im/activity` event's `end` change settles every message of that session's
turn. The calls use the optional `Bot.createReaction` / `Bot.deleteReaction`
capabilities, which the Feishu/Lark adapter implements. Failure is logged and never
blocks message intake. Requires the Feishu app to have the
`im:message.reactions:write_only` and `im:message.reactions:read` scopes (the connector
lists them among its optional scopes).

Limits: state is in memory, so a process restart mid-turn can leave an OnIt behind;
settled message keys are remembered for a bounded window to avoid re-reacting.

## 3. Threaded replies by default (Feishu/Lark)

`dsh-im` already supports `ImSendOptions.thread: true`: the Lark adapter then sets
`reply_in_thread` on the reply to the quoted message. If the message is already in a
thread, replying stays in it; if it is on the main timeline, a new thread is created on
that message.

There is no built-in "default thread" setting, so this plugin wraps `ctx.im.send` and
`ctx.im.stream` while loaded: for a Lark chat, when a publication quotes a message
(`options.quote`) and names no `thread`, it adds `thread: true`. An explicit `thread`
is left alone, non-Lark chats are unaffected, and the originals are restored on unload.

The wrapper is an in-process method assignment, not a public extension point: a future
`dsh-im` release could change the method signatures it relies on.

## Install

This bundle is installed as a local link in the desktop profile (the `@local` package).
To reload its files after an in-place edit, call `plugin_manager` `set_plugin` with
`enabled: true` on its entry. Turning the bundle off restores stock behavior.
