/**
 * IM reply enhancer — a Host-only plugin for DSH's IM stack.
 *
 * It keeps the original slash-command fix and adds two Feishu/Lark reply behaviours:
 *
 * 1. Feedback reactions. When an admitted message is handed to an agent session, the bot
 *    puts the "OnIt" reaction on the user's message. When the session's turn ends, the
 *    "OnIt" reaction is withdrawn and replaced by "CheckMark".
 *    Hooks: the im/message waterfall (handled outcome) and the im/activity event
 *    (change === 'end'). Both are public dsh-im events; the bot methods are the optional
 *    Bot.createReaction / Bot.deleteReaction capabilities, implemented by the Lark adapter.
 *
 * 2. Threaded replies by default (Lark only). dsh-im already supports
 *    ImSendOptions.thread === true (reply_in_thread on the quoted message). There is no
 *    config for a default, so this plugin wraps ctx.im.send / ctx.im.stream: whenever a
 *    Lark publication quotes a message and names no thread, it adds thread: true. A
 *    message inside a thread then stays there; a message on the main timeline gets a new
 *    thread rooted at that message. The wrapper is removed when the plugin unloads.
 *
 * Plus the original fix: dsh-im's parseCommand() only looks at the direct children of
 * <message>, while connector normalize() wraps plain text in a <p> paragraph. A
 * satori/receive listener (prepend: true) hoists a single command-bearing <p> to the
 * message level, so slash commands parse again (discussion #14504).
 *
 * No file under node_modules is edited; every hook is a runtime listener or a service
 * method wrapper restored on unload.
 */

export const name = 'im-reply-enhancer'
/** Activate only in profiles that run the IM `satori` service. */
export const inject = ['satori']

// -------------------------------------------------------------------------------------------------------------
// Slash-command fix (unchanged behaviour)
// -------------------------------------------------------------------------------------------------------------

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

function applySlashCommandFix(ctx) {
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

// -------------------------------------------------------------------------------------------------------------
// Feedback reactions (OnIt -> CheckMark)
// -------------------------------------------------------------------------------------------------------------

/** Feishu/Lark reaction emoji_type values (case-sensitive). */
const WORKING_EMOJI = 'OnIt'
const DONE_EMOJI = 'CheckMark'

/** Bounded memory of messages already settled, so a re-observed handled outcome does not re-open them. */
const MAX_SETTLED = 4096

/** The platform message id of a stored ImMessage. */
function messageIdOf(message) {
  const key = String(message?.key ?? '')
  const at = key.indexOf('|')
  return at < 0 ? key : key.slice(at + 1)
}

/** The adapter-level MessageRef of a stored ImMessage (Bot.createReaction wants { id, chat }). */
function messageRefOf(message) {
  return { id: messageIdOf(message), chat: message.chat.ref }
}

/** Whether this is a Feishu/Lark bot (bot ids are `lark:<appId>` / `qq:<id>`). */
function isLarkBot(bot) {
  return typeof bot?.id === 'string' && bot.id.startsWith('lark:')
}

function warn(ctx, ...args) {
  try { ctx?.logger?.warn?.('[im-reply-enhance]', ...args) } catch { /* logging is best effort */ }
}

/**
 * Install the feedback-reaction flow on the im service context.
 * @param scope - the Context scoped to the im service.
 */
function applyReactionFeedback(scope) {
  const ctx = scope
  /** messageKey -> { message, bot, sessions:Set<sessionId> } for messages that carry OnIt. */
  const pending = new Map()
  /** sessionId -> Set<messageKey> */
  const bySession = new Map()
  /** message keys already settled (bounded). */
  const settled = new Set()

  const rememberSettled = (key) => {
    settled.add(key)
    if (settled.size > MAX_SETTLED) {
      const oldest = settled.values().next().value
      if (oldest !== undefined) settled.delete(oldest)
    }
  }

  const addSession = (key, sessionId) => {
    if (sessionId === undefined || sessionId === null) return
    let set = bySession.get(sessionId)
    if (set === undefined) { set = new Set(); bySession.set(sessionId, set) }
    set.add(key)
    const entry = pending.get(key)
    if (entry !== undefined) entry.sessions.add(sessionId)
  }

  const track = (message, bot, sessionIds = []) => {
    try {
      const key = message?.key
      if (!key || settled.has(key)) return
      if (!isLarkBot(bot)) return
      if (typeof bot.createReaction !== 'function' || typeof bot.deleteReaction !== 'function') return
      if (pending.has(key)) {
        for (const sessionId of sessionIds) addSession(key, sessionId)
        return
      }
      const entry = { message, bot, sessions: new Set() }
      pending.set(key, entry)
      for (const sessionId of sessionIds) addSession(key, sessionId)
      Promise.resolve()
        .then(() => bot.createReaction(messageRefOf(message), WORKING_EMOJI))
        .catch((error) => warn(ctx, 'could not add OnIt reaction:', error))
    } catch (error) {
      warn(ctx, 'feedback reaction start failed:', error)
    }
  }

  const settle = (key) => {
    const entry = pending.get(key)
    if (entry === undefined || settled.has(key)) return
    pending.delete(key)
    for (const sessionId of entry.sessions) {
      const set = bySession.get(sessionId)
      if (set !== undefined) { set.delete(key); if (set.size === 0) bySession.delete(sessionId) }
    }
    rememberSettled(key)
    // Withdraw OnIt, then add CheckMark — regardless of whether the withdraw succeeded.
    void (async () => {
      try { await entry.bot.deleteReaction(messageRefOf(entry.message), WORKING_EMOJI) }
      catch (error) { warn(ctx, 'could not remove OnIt reaction:', error) }
      try { await entry.bot.createReaction(messageRefOf(entry.message), DONE_EMOJI) }
      catch (error) { warn(ctx, 'could not add CheckMark reaction:', error) }
    })()
  }

  // A handled im/message outcome is the earliest point where we know the message went to a session.
  scope.on('im/message', async (event, next) => {
    const outcome = await next()
    try {
      if (outcome?.kind === 'handled' && Array.isArray(outcome.sessions) && outcome.sessions.length > 0
          && !event.message?.command) {
        track(event.message, event.bot, outcome.sessions)
      }
    } catch (error) {
      warn(ctx, 'feedback reaction after im/message failed:', error)
    }
    return outcome
  })

  // A turn's activity is emitted for every hosted session: start opens it, end settles it.
  scope.on('im/activity', (activity, change) => {
    try {
      const sessionId = activity?.session?.sessionId
      if (change === 'start' && activity?.trigger !== undefined) {
        let bot
        try { bot = scope.im.bot(activity.trigger.chat.key) } catch { /* chat's bot not mounted */ }
        if (bot !== undefined) track(activity.trigger, bot, [sessionId])
        return
      }
      if (change !== 'end') return
      const keys = new Set(bySession.get(sessionId) ?? [])
      if (activity?.trigger?.key !== undefined) keys.add(activity.trigger.key)
      for (const key of [...keys]) settle(key)
    } catch (error) {
      warn(ctx, 'feedback reaction on im/activity failed:', error)
    }
  })
}

// -------------------------------------------------------------------------------------------------------------
// Thread-by-default wrapper (Feishu/Lark only)
// -------------------------------------------------------------------------------------------------------------

/** A Bot has thread semantics here when its chat key names a Lark bot. */
function isLarkChatKey(chat) {
  return typeof chat === 'string' && chat.startsWith('lark:')
}

/**
 * Add `thread: true` when a Lark publication quotes a message and names no thread.
 * The quoted message's thread is then kept (already-threaded) or newly created (main timeline).
 * @param chat - target chat key.
 * @param options - caller's ImSendOptions.
 * @returns the options to pass on (a fresh object when adding the default).
 */
function withThreadDefault(chat, options) {
  if (!isLarkChatKey(chat) || options === null || typeof options !== 'object') return options
  if (options.thread !== undefined || options.quote === undefined) return options
  return { ...options, thread: true }
}

/**
 * Wrap ctx.im.send / ctx.im.stream for the life of the plugin; restore them on unload.
 * @param scope - the Context scoped to the im service.
 */
function applyThreadDefault(scope) {
  const im = scope.im
  if (im === undefined || im === null) return

  scope.effect(() => {
    const originalSend = im.send
    const originalStream = im.stream
    let patchedSend = false
    let patchedStream = false

    if (typeof originalSend === 'function') {
      const wrappedSend = function (chat, content, options) {
        let next = options
        try { next = withThreadDefault(chat, options) } catch { /* never break a send for the default */ }
        return originalSend.call(im, chat, content, next)
      }
      try { im.send = wrappedSend; patchedSend = true }
      catch (error) { warn(scope, 'could not wrap ctx.im.send:', error) }
    }

    if (typeof originalStream === 'function') {
      const wrappedStream = function (chat, options) {
        let next = options
        try { next = withThreadDefault(chat, options) } catch { /* never break a stream for the default */ }
        return originalStream.call(im, chat, next)
      }
      try { im.stream = wrappedStream; patchedStream = true }
      catch (error) { warn(scope, 'could not wrap ctx.im.stream:', error) }
    }

    return () => {
      if (patchedSend) { try { im.send = originalSend } catch { /* ignore */ } }
      if (patchedStream) { try { im.stream = originalStream } catch { /* ignore */ } }
    }
  })
}

// -------------------------------------------------------------------------------------------------------------

/**
 * Mount the plugin.
 * @param ctx - Host context (only an active `satori` service is required; `im` is optional).
 */
export function apply(ctx) {
  applySlashCommandFix(ctx)

  // Optional dependency: the slash-command fix keeps working in profiles without the IM host.
  ctx.inject(['im'], (scope) => {
    applyReactionFeedback(scope)
    applyThreadDefault(scope)
  })
}
