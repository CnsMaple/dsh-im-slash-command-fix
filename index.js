/**
 * IM slash-command fix (deepseek-harness discussion #14504).
 *
 * Problem: `@deepseek-ai/dsh-im` parses slash commands with `parseCommand()`, which only
 * looks at the DIRECT children of `<message>`. After the connector/adapter runs
 * `normalize()` (from `@deepseek-ai/satori-element`), plain text is wrapped in a
 * `<p>` paragraph: `/help` arrives as `<message><p><text>/help</text></p></message>`.
 * `parseCommand()` sees the `<p>` as the head (not a `text` node) and returns
 * undefined, so every command is treated as ordinary model input.
 *
 * Fix: register a listener on `satori/receive` with `{ prepend: true }`. The IM intake's
 * own `satori/receive` listener is appended (not prepended), so this one always runs first.
 * For a message whose content is a single `<p>` paragraph that begins with a `/name`
 * command, its children are hoisted to the message level, so intake's `parseCommand()`
 * finds the leading `text` node and parses the command. Non-command messages, multi-block
 * messages, and command-like text such as `/new/project` or `hi /help` are left untouched.
 *
 * Only the in-memory element tree handed to intake is reshaped; nothing under node_modules
 * is patched, so the fix survives reinstalls and upgrades and applies to every adapter.
 */
export const name = 'im-slash-command-fix'
/** Activate only in profiles that run the IM `satori` service. */
export const inject = ['satori']

/** `/name` token: letters, digits, `_`, `.`, `-`, followed by whitespace or end-of-text. */
const COMMAND_NAME = /^\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?=$|\s)/

/** Whether a leading child is stripped before the command: a self-mention or blank text. */
function isLeadingDecoration(child, selfId) {
  if (!child || typeof child !== 'object') return false
  if (child.type === 'at') return child.attrs?.id === selfId
  return child.type === 'text' && String(child.attrs?.content ?? '').trim() === ''
}

/**
 * The command name that parseCommand() would read from these children, or undefined.
 * Mirrors dsh-im's logic (skip leading self-mentions/blank text, require a leading text run).
 */
function leadingCommandName(children, selfId) {
  const index = children.findIndex((child) => !isLeadingDecoration(child, selfId))
  const head = children[index]
  if (!head || head.type !== 'text') return undefined
  const text = String(head.attrs?.content ?? '').replace(/^\s+/, '')
  const match = COMMAND_NAME.exec(text)
  return match ? match[1] : undefined
}

/**
 * Hoist a single command-bearing `<p>` paragraph to the message level.
 * Returns the original content when no change is needed.
 */
function hoistCommandParagraph(content, selfId) {
  if (!content || content.type !== 'message' || !Array.isArray(content.children)) return content
  const children = content.children
  // A self-mention or blank text node may sit at message level before the paragraph.
  let i = 0
  while (i < children.length && isLeadingDecoration(children[i], selfId)) i++
  const head = children[i]
  if (!head || head.type !== 'p' || !Array.isArray(head.children)) return content
  if (leadingCommandName(head.children, selfId) === undefined) return content
  const merged = [...children.slice(0, i), ...head.children, ...children.slice(i + 1)]
  return { ...content, children: merged }
}

/**
 * Mount the intake pre-processor.
 * @param ctx - Host context (only an active `satori` service is required).
 */
export function apply(ctx) {
  ctx.on('satori/receive', (session) => {
    // Never let this listener break intake: any unexpected shape is ignored.
    try {
      const message = session?.event?.message
      if (!message || !message.content || message.content.type !== 'message') return
      const selfId = session?.bot?.selfId
      const fixed = hoistCommandParagraph(message.content, selfId)
      if (fixed !== message.content) {
        // Replace the message on the event envelope (a fresh object); the original tree is not mutated.
        session.event.message = { ...message, content: fixed }
      }
    } catch {
      /* ignore malformed input */
    }
  }, { prepend: true })
}
