import { WebSocket } from 'ws'
import { EventEmitter } from 'events'
import { Backoff, fetchWithRetry, type FetchLike, type RetryOptions } from './http.js'
import { Logger, errorText } from './log.js'
import type { PresenceDelta } from './runtime/presenceDeltas.js'

interface HarmonyMessage {
  id: string
  channel_id: string
  author: {
    id: string
    username: string
    avatar?: string
  }
  content: string
  timestamp: string
}

/** bot-gateway closes IDENTIFY with 4001 (missing token) or 4004 (rejected token). */
export const HARMONY_AUTH_CLOSE_CODES = new Set([4001, 4004])
/** bot-gateway closes a connection that sent more than 120 frames (op 1 excluded) in 60 s. */
export const HARMONY_RATE_LIMITED_CLOSE = 4008
const GATEWAY_FRAME_WINDOW_MS = 60_000

export class HarmonyHttpError extends Error {
  /** `code` of the gateway's error body, e.g. AUTOMOD_BLOCKED. */
  readonly code: string | null
  /** The gateway's error body, e.g. `missing_permissions`, `max_position`. */
  readonly details: Record<string, unknown>

  constructor(message: string, readonly status: number, code: string | null = null, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'HarmonyHttpError'
    this.code = code
    this.details = details
  }
}

/**
 * Feature names a gateway lists in READY and GET /users/@me (Harmony 1.9.7). A gateway that
 * omits a name, or the list, answers 404 on that feature's routes.
 */
export const CAPABILITY = {
  soundSync: 'bridge_sound_sync',
  emojiSync: 'bridge_emoji_sync',
  stickerSync: 'bridge_sticker_sync',
  historyImport: 'bridge_history_import',
  privacy: 'bridge_privacy',
  /** Harmony 1.9.10: forum routes, thread PATCH, THREAD_UPDATE and FORUM_UPDATE. */
  forums: 'bridge_forums',
} as const

/** A relay Harmony's AutoMod refused (403 `{code: "AUTOMOD_BLOCKED"}`); final, not retried. */
export function isAutomodBlocked(err: unknown): boolean {
  return err instanceof HarmonyHttpError && err.status === 403 && err.code === 'AUTOMOD_BLOCKED'
}

/**
 * A relay of an author who is opted out of the bridge (403 `{code: "BRIDGE_AUTHOR_OPTED_OUT"}`);
 * final, not retried.
 */
export function isAuthorOptedOut(err: unknown): boolean {
  return err instanceof HarmonyHttpError && err.status === 403 && err.code === 'BRIDGE_AUTHOR_OPTED_OUT'
}

/**
 * A send whose `reply_to` names no message of the channel: 400 `{code: "REPLY_OUT_OF_SCOPE"}` on
 * Harmony 1.9.7, a 500 with the trigger's text before it.
 */
export function isReplyOutOfScope(err: unknown): boolean {
  return err instanceof HarmonyHttpError
    && (err.code === 'REPLY_OUT_OF_SCOPE' || (err.status >= 500 && err.message.startsWith('REPLY_OUT_OF_SCOPE')))
}

/**
 * A relay whose Discord message id another bot already stored in the channel
 * (409 `{code: "DISCORD_MESSAGE_ID_TAKEN"}`); final, not retried.
 */
/** A message outside a thread sent to a Harmony forum (400 `{code: "FORUM_POST_REQUIRED"}`, Harmony 1.9.10); final. */
export function isForumPostRequired(err: unknown): boolean {
  return err instanceof HarmonyHttpError && err.status === 400 && err.code === 'FORUM_POST_REQUIRED'
}

/** A relay into a locked Harmony thread (403 "Thread is locked"); final, not retried. */
export function isThreadLocked(err: unknown): boolean {
  return err instanceof HarmonyHttpError && err.status === 403 && err.message === 'Thread is locked'
}

/**
 * A write Harmony refuses the bridge's bot in a channel (403 without `code`: "Missing permission
 * in this channel: <name>", "Missing permission: <flag>", "Channel not visible to this bot", "The
 * channel is not bridged by this bot"). Refusals with a `code` (AutoMod, opt-out, timeout) and a
 * locked thread are judged per message.
 */
export function isBotRefused(err: unknown): boolean {
  return err instanceof HarmonyHttpError && err.status === 403 && !err.code && !isThreadLocked(err)
}

/**
 * The bot lacks a channel permission. Every other isBotRefused answer can be one request's: a
 * gateway before 1.9.10 answers 403 when its access read fails, a proxy for one message's text.
 */
export function isChannelPermissionRefused(err: unknown): boolean {
  return isBotRefused(err) && (err as HarmonyHttpError).message.startsWith('Missing permission in this channel: ')
}

export function isDiscordMessageTaken(err: unknown): boolean {
  return err instanceof HarmonyHttpError && err.status === 409 && err.code === 'DISCORD_MESSAGE_ID_TAKEN'
}

export interface HarmonyClientOptions {
  log?: Logger
  fetchImpl?: FetchLike
  retry?: RetryOptions
  /** Reconnect delays after an ordinary disconnect. */
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  /** Reconnect delays after the gateway rejected the token. */
  authRetryBaseMs?: number
  authRetryMaxMs?: number
}

/**
 * Events: ready(data), connectionState(boolean), authFailed({code, reason}),
 * unreachable(error), rateLimited(info), gatewayRateLimited({code, reason}),
 * bridgeConfigUpdate(data), and the message/reaction events listed in handleEvent.
 */
export interface HarmonyServerEmoji {
  id: string
  name: string
  url: string | null
  discord_emoji_id: string | null
}

export interface HarmonyEmojiSyncRow {
  id: string
  name: string
  url: string | null
  discord_emoji_id: string | null
  removed: boolean
  /** The bridge imported the row and may remove it. False for a member's emoji, also one linked by name. */
  imported?: boolean
  /** The bridge removed the row and may restore it. False once a person removed it. */
  restorable?: boolean
}

export interface HarmonyStickerSyncRow {
  id: string
  name: string
  description: string
  url: string
  discord_sticker_id: string | null
  removed: boolean
}

/** Body of POST /servers/:id/sounds/discord. */
export interface DiscordSoundImport {
  /** Discord sound id. */
  id: string
  name: string
  /** 0 to 1. */
  volume: number
  emoji: string | null
  emojiId: string | null
}

/** Body of POST /servers/:id/stickers/discord. */
export interface DiscordStickerImport {
  /** Discord sticker id. */
  id: string
  name: string
  description: string
  /** Discord format_type: 1 PNG, 2 APNG, 3 Lottie, 4 GIF. */
  formatType: number
}

export interface HarmonyServerSound {
  id: string
  name: string
  emoji: string | null
  emoji_id: string | null
  /** numeric(3,2): PostgREST may answer a string such as "0.50". */
  volume: number | string
  discord_sound_id: string | null
}

/** A Harmony thread as the bot gateway answers it (Harmony 1.7.5). */
export interface HarmonyThread {
  id: string
  channel_id: string
  parent_message_id: string
  name: string
  archived: boolean
  /** Harmony 1.9.10: closed by Harmony's inactivity timer, not by a person. */
  auto_archived?: boolean
  /** Harmony 1.9.10: minutes without a message before Harmony closes it. */
  auto_archive_duration?: number
  locked: boolean
  discord_thread_id: string | null
  /** Forum posts (Harmony 1.9.10): tag ids of the post's forum, at most 5. */
  applied_tags?: string[]
  /** Forum posts (Harmony 1.9.10): one per forum. */
  pinned?: boolean
}

/** A tag of a Harmony forum (Harmony 1.9.10 forum_tags). Name 1 to 20 characters. */
export interface HarmonyForumTag {
  id: string
  name: string
  /** Unicode emoji, or null. */
  emoji: string | null
  /** Server emoji id, or null; never set together with `emoji`. */
  emoji_id: string | null
  /** Applying or removing it needs MANAGE_THREADS. */
  moderated: boolean
  position: number
}

/** A Harmony forum channel (channels.type 15) as GET /channels/:id/forum answers it. */
export interface HarmonyForum {
  channel_id: string
  require_tag: boolean
  tags: HarmonyForumTag[]
}

/** Fields of PATCH /channels/:id/forum; absent fields stay. */
export interface HarmonyForumSettings {
  require_tag?: boolean
  default_sort?: 'activity' | 'creation'
  default_layout?: 'list' | 'gallery'
  /** A unicode emoji, or null for none. */
  default_reaction_emoji?: string | null
}

/** Fields of PATCH /threads/:id; absent fields stay. */
export interface HarmonyThreadPatch {
  name?: string
  archived?: boolean
  locked?: boolean
  pinned?: boolean
  applied_tags?: string[]
  /** Minutes: 60, 1440, 4320 or 10080. */
  auto_archive_duration?: number
}

/** Discord's thread auto-archive durations, in minutes; Harmony 1.9.10 takes the same four. */
export const AUTO_ARCHIVE_DURATIONS: readonly number[] = [60, 1440, 4320, 10080]

/** `minutes` when Discord and Harmony both take it, else undefined. */
export function autoArchiveDuration(minutes: number | null | undefined): number | undefined {
  return typeof minutes === 'number' && AUTO_ARCHIVE_DURATIONS.includes(minutes) ? minutes : undefined
}

export class HarmonyClient extends EventEmitter {
  private ws: WebSocket | null = null
  private botToken: string
  private gatewayUrl: string
  private apiUrl: string
  private heartbeatInterval: NodeJS.Timeout | null = null
  /** Resets the reconnect backoff once a connection outlives a frame window after a 4008 close. */
  private stableTimer: NodeJS.Timeout | null = null
  private sessionId: string | null = null
  /** Cleared by disconnect(); the close handler reconnects only while set. */
  private reconnectEnabled: boolean = true
  private reconnectTimer: NodeJS.Timeout | null = null
  private readonly log: Logger
  private readonly fetchImpl: FetchLike
  private readonly retry: RetryOptions
  private readonly reconnectBackoff: Backoff
  private readonly authBackoff: Backoff
  private ready = false
  private authRejected = false
  /** Null until READY or GET /users/@me answered. */
  private capabilities: ReadonlySet<string> | null = null
  lastClose: { code: number; reason: string } | null = null

  constructor(
    botToken: string,
    gatewayUrl: string = 'ws://localhost:3002/gateway',
    apiUrl: string = 'http://localhost:3002',
    options: HarmonyClientOptions = {},
  ) {
    super()
    this.botToken = botToken
    this.gatewayUrl = gatewayUrl
    this.apiUrl = apiUrl.replace(/\/+$/, '')
    this.log = options.log ?? new Logger()
    this.fetchImpl = options.fetchImpl ?? fetch
    this.retry = options.retry ?? {}
    this.reconnectBackoff = new Backoff(options.reconnectBaseMs ?? 2_000, options.reconnectMaxMs ?? 60_000)
    this.authBackoff = new Backoff(options.authRetryBaseMs ?? 60_000, options.authRetryMaxMs ?? 15 * 60_000)
  }

  /** READY received and the socket is open. */
  isConnected(): boolean {
    return this.ready && this.ws?.readyState === WebSocket.OPEN
  }

  /** The gateway or REST rejected the token since the last READY. */
  isAuthRejected(): boolean {
    return this.authRejected
  }

  /** Whether the gateway lists the feature. False while the list is unknown. */
  hasCapability(name: string): boolean {
    return this.capabilities?.has(name) ?? false
  }

  capabilitiesKnown(): boolean {
    return this.capabilities !== null
  }

  /** A missing list is a gateway that predates capabilities: it has none. */
  private setCapabilities(raw: unknown): void {
    this.capabilities = new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [])
  }

  /** Reads the capabilities from GET /users/@me, for use before READY. */
  async loadCapabilities(): Promise<void> {
    const body = await this.getJson<{ capabilities?: unknown }>('/users/@me', 'Failed to fetch the bot user')
    this.setCapabilities(body?.capabilities)
  }

  async connect() {
    this.log.info(`Connecting to Harmony gateway ${this.gatewayUrl}`)

    this.reconnectEnabled = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    const ws = new WebSocket(this.gatewayUrl)
    this.ws = ws

    ws.on('open', () => {
      this.log.debug('Harmony gateway socket open')
      this.identify()
    })

    ws.on('message', (data) => {
      let payload: any
      try {
        payload = JSON.parse(data.toString())
      } catch {
        this.log.warn('Harmony gateway sent a non-JSON frame; ignored')
        return
      }
      this.handlePayload(payload)
    })

    ws.on('close', (code: number, reasonBuf: Buffer) => {
      if (this.ws !== ws) return
      const reason = reasonBuf?.toString() || ''
      this.lastClose = { code, reason }
      const wasReady = this.ready
      this.cleanup()
      if (wasReady) this.emit('connectionState', false)

      if (!this.reconnectEnabled) {
        this.log.info('Disconnected from Harmony gateway')
        return
      }

      let delay: number
      if (HARMONY_AUTH_CLOSE_CODES.has(code)) {
        this.authRejected = true
        delay = this.authBackoff.next()
        this.emit('authFailed', { code, reason })
        this.log.warn(
          `Harmony rejected the bridge token (close ${code}${reason ? ` "${reason}"` : ''}); retrying in ${Math.round(delay / 1000)} s`,
        )
      } else if (code === HARMONY_RATE_LIMITED_CLOSE) {
        delay = this.reconnectBackoff.next()
        this.emit('gatewayRateLimited', { code, reason })
        this.log.warn(`Harmony gateway closed the connection for sending too many frames (4008); reconnecting in ${Math.round(delay / 1000)} s`)
      } else {
        delay = this.reconnectBackoff.next()
        this.log.warn(
          `Harmony gateway closed (code ${code}${reason ? ` "${reason}"` : ''}); reconnecting in ${Math.round(delay / 1000)} s`,
        )
      }

      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        if (this.reconnectEnabled) {
          this.connect().catch(err => this.log.error('Harmony reconnect failed:', errorText(err)))
        }
      }, delay)
    })

    ws.on('error', (error) => {
      this.log.warn(`Harmony gateway connection error: ${errorText(error)}`)
      this.emit('unreachable', error)
    })
  }

  private identify() {
    if (!this.ws) return

    this.ws.send(JSON.stringify({
      op: 2, // IDENTIFY
      d: {
        token: this.botToken
      }
    }))
  }

  private handlePayload(payload: any) {
    if (payload.t === 'READY' || payload.type === 'READY') {
      this.sessionId = payload.d.session_id
      this.ready = true
      this.authRejected = false
      if (this.lastClose?.code === HARMONY_RATE_LIMITED_CLOSE) {
        // A 4008 loop keeps growing the delay until one connection survives a full frame window.
        if (this.stableTimer) clearTimeout(this.stableTimer)
        this.stableTimer = setTimeout(() => {
          this.stableTimer = null
          this.reconnectBackoff.reset()
        }, GATEWAY_FRAME_WINDOW_MS)
      } else {
        this.reconnectBackoff.reset()
      }
      this.authBackoff.reset()
      this.setCapabilities(payload.d.capabilities)
      this.log.info(`Harmony bot ready: ${payload.d.bot?.username}`)
      this.emit('ready', payload.d)
      this.emit('connectionState', true)

      const interval = payload.d.heartbeat_interval || 30000
      this.startHeartbeat(interval)
      return
    }

    switch (payload.op) {
      case 0: // DISPATCH
        this.handleEvent(payload.t, payload.d)
        break

      case 10: // HELLO
        if (payload.d?.heartbeat_interval) {
          this.startHeartbeat(payload.d.heartbeat_interval)
        }
        break

      case 11: // HEARTBEAT_ACK
        break
    }
  }

  private handleEvent(eventType: string, data: any) {
    switch (eventType) {
      case 'MESSAGE_CREATE':
        this.emit('messageCreate', data as HarmonyMessage)
        break

      case 'MESSAGE_UPDATE':
        this.log.debug('Harmony MESSAGE_UPDATE:', data?.id)
        this.emit('messageUpdate', data)
        break

      case 'MESSAGE_DELETE':
        this.log.debug('Harmony MESSAGE_DELETE:', data?.id)
        this.emit('messageDelete', data)
        break

      case 'REFRESH_ATTACHMENTS':
        this.emit('refreshAttachments', data)
        break

      case 'MESSAGE_REACTION_ADD':
        this.emit('reactionAdd', data)
        break

      case 'MESSAGE_REACTION_REMOVE':
        this.emit('reactionRemove', data)
        break

      case 'MEMBER_JOIN':
        this.emit('memberJoin', data)
        break

      case 'MEMBER_LEAVE':
        this.emit('memberLeave', data)
        break

      case 'BRIDGE_CONFIG_UPDATE':
        this.emit('bridgeConfigUpdate', data)
        break

      // Harmony 1.9.10: a thread's name, archive, lock, pin or tags changed.
      case 'THREAD_UPDATE':
        this.emit('threadUpdate', data as HarmonyThread)
        break

      // Harmony 1.9.10: a forum's settings or tag list changed.
      case 'FORUM_UPDATE':
        this.emit('forumUpdate', data as HarmonyForum)
        break

      default:
        this.log.debug(`Unhandled Harmony event: ${eventType}`)
    }
  }

  private startHeartbeat(interval: number) {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
    }

    this.heartbeatInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ op: 1 })) // HEARTBEAT
      }
    }, interval)
  }

  private cleanup() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = null
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer)
      this.stableTimer = null
    }
    this.sessionId = null
    this.ready = false
  }

  // ---------------------------------------------------------------------------
  // REST. Every call goes through fetchWithRetry: 429 honors Retry-After,
  // idempotent calls retry 5xx and network errors with backoff.
  // ---------------------------------------------------------------------------

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bot ${this.botToken}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    }
    const res = await fetchWithRetry(`${this.apiUrl}/api/v1${path}`, { ...init, headers }, {
      ...this.retry,
      fetchImpl: this.retry.fetchImpl ?? this.fetchImpl,
      onRateLimited: (info) => {
        this.log.debug(`Harmony 429 on ${init.method ?? 'GET'} ${path}; waiting ${info.waitMs} ms`)
        this.emit('rateLimited', info)
        this.retry.onRateLimited?.(info)
      },
    })
    if (res.status === 401) {
      this.authRejected = true
      this.emit('authFailed', { code: 401, reason: 'REST 401' })
    }
    return res
  }

  /** Throws HarmonyHttpError with the gateway's `error` text when the response is not ok. */
  private async expectOk(res: Response, fallback: string): Promise<Response> {
    if (res.ok) return res
    const errorData = await res.json().catch(() => ({})) as any
    const code = typeof errorData?.code === 'string' ? errorData.code : null
    const details = errorData && typeof errorData === 'object' ? errorData as Record<string, unknown> : {}
    throw new HarmonyHttpError(errorData?.error || `${fallback} (${res.status})`, res.status, code, details)
  }

  private async getJson<T>(path: string, fallback: string): Promise<T> {
    const res = await this.expectOk(await this.request(path), fallback)
    return res.json() as Promise<T>
  }

  private async sendJson<T>(method: string, path: string, body: unknown, fallback: string): Promise<T> {
    const res = await this.expectOk(
      await this.request(path, { method, body: JSON.stringify(body) }),
      fallback,
    )
    return res.json() as Promise<T>
  }

  /** `threadId`: a thread of `channelId` (Harmony 1.7.5 gateway). */
  async sendMessage(
    channelId: string,
    content: string | any[],
    metadata?: any,
    replyTo?: string | null,
    threadId?: string | null,
  ): Promise<any> {
    return this.sendJson('POST', `/channels/${channelId}/messages`, {
      content,
      metadata,
      reply_to: replyTo || undefined,
      ...(threadId ? { thread_id: threadId } : {}),
    }, 'Failed to send message')
  }

  /**
   * Creates a Harmony thread: on `messageId`, else standalone with a "started a thread" notice.
   * With `discordThreadId` the call is idempotent: the thread already paired comes back.
   */
  async createThread(
    channelId: string,
    name: string,
    opts: {
      messageId?: string | null
      discordThreadId?: string | null
      discordUser?: Record<string, unknown> | null
      createdAt?: string | null
      starterDiscordUserId?: string | null
      /** In a forum (Harmony 1.9.10) the thread is a post carrying these tags of the forum. */
      appliedTags?: string[] | null
      /** The Discord thread's, so Harmony 1.9.10 closes the thread when Discord does. */
      autoArchiveDuration?: number | null
    } = {},
  ): Promise<HarmonyThread> {
    return this.sendJson('POST', `/channels/${channelId}/threads`, {
      name,
      ...(opts.messageId ? { message_id: opts.messageId } : {}),
      ...(opts.discordThreadId ? { discord_thread_id: opts.discordThreadId } : {}),
      // The member who started the Discord thread names the Harmony notice (Harmony 1.7.6).
      ...(opts.discordUser ? { discord_user: opts.discordUser } : {}),
      // Harmony 1.9.8 titles the thread Thread when its starter, or the author of the message it
      // starts on, opted out, or opted back in after writing; earlier versions ignore both.
      ...(opts.createdAt ? { created_at: opts.createdAt } : {}),
      ...(opts.starterDiscordUserId ? { starter_discord_user_id: opts.starterDiscordUserId } : {}),
      ...(opts.appliedTags && opts.appliedTags.length > 0 ? { applied_tags: opts.appliedTags } : {}),
      ...(autoArchiveDuration(opts.autoArchiveDuration) ? { auto_archive_duration: opts.autoArchiveDuration } : {}),
    }, 'Failed to create thread')
  }

  /**
   * Changes a thread of a channel the bridge pairs (Harmony 1.9.10). Null when the gateway has no
   * such route (before 1.9.10) or the thread is gone.
   */
  async updateThread(threadId: string, patch: HarmonyThreadPatch): Promise<HarmonyThread | null> {
    const response = await this.request(`/threads/${threadId}`, { method: 'PATCH', body: JSON.stringify(patch) })
    if (response.status === 404) return null
    await this.expectOk(response, 'Failed to update thread')
    return response.json() as Promise<HarmonyThread>
  }

  /**
   * The forum a channel is (Harmony 1.9.10), or null: not a forum, or a gateway before forums.
   * Throws on any other failure.
   */
  async getForum(channelId: string): Promise<HarmonyForum | null> {
    const response = await this.request(`/channels/${channelId}/forum`)
    if (response.status === 404) return null
    await this.expectOk(response, 'Failed to read forum')
    return response.json() as Promise<HarmonyForum>
  }

  /**
   * A forum's settings (Harmony 1.9.10), by a bridge pairing it. Answers the forum, or null when the
   * gateway has no such route or the channel is no forum.
   */
  async updateForumSettings(channelId: string, settings: HarmonyForumSettings): Promise<HarmonyForum | null> {
    const response = await this.request(`/channels/${channelId}/forum`, { method: 'PATCH', body: JSON.stringify(settings) })
    if (response.status === 404) return null
    await this.expectOk(response, 'Failed to update forum settings')
    return response.json() as Promise<HarmonyForum>
  }

  async createForumTag(
    channelId: string,
    tag: { name: string; emoji?: string | null; moderated?: boolean },
  ): Promise<HarmonyForumTag> {
    return this.sendJson('POST', `/channels/${channelId}/forum/tags`, tag, 'Failed to create forum tag')
  }

  async updateForumTag(
    channelId: string,
    tagId: string,
    patch: { name?: string; emoji?: string | null; moderated?: boolean },
  ): Promise<HarmonyForumTag> {
    return this.sendJson('PATCH', `/channels/${channelId}/forum/tags/${tagId}`, patch, 'Failed to update forum tag')
  }

  async deleteForumTag(channelId: string, tagId: string): Promise<void> {
    const response = await this.request(`/channels/${channelId}/forum/tags/${tagId}`, { method: 'DELETE' })
    if (response.status === 404) return
    await this.expectOk(response, 'Failed to delete forum tag')
  }

  /** The Harmony thread paired with a Discord thread, or null. */
  async lookupThreadByDiscordId(channelId: string, discordThreadId: string): Promise<HarmonyThread | null> {
    const response = await this.request(
      `/channels/${channelId}/threads/lookup?discord_thread_id=${encodeURIComponent(discordThreadId)}`,
    )
    if (!response.ok) return null
    return response.json() as Promise<HarmonyThread>
  }

  async getThread(threadId: string): Promise<HarmonyThread | null> {
    const response = await this.request(`/threads/${threadId}`)
    if (!response.ok) return null
    return response.json() as Promise<HarmonyThread>
  }

  /** Pairs a Harmony thread with a Discord thread; answers the standing pair (409 carries it). */
  async pairThread(threadId: string, discordThreadId: string): Promise<string | null> {
    const response = await this.request(`/threads/${threadId}/discord`, {
      method: 'PUT',
      body: JSON.stringify({ discord_thread_id: discordThreadId }),
    })
    const body = await response.json().catch(() => ({})) as { discord_thread_id?: string | null }
    if (response.ok || response.status === 409) return body.discord_thread_id ?? null
    return null
  }

  /** The message, or null when there is none or the bot may not read it. Throws on any other failure. */
  async getMessage(messageId: string): Promise<any | null> {
    const response = await this.request(`/messages/${messageId}`)
    if (response.status === 404 || response.status === 403) return null
    await this.expectOk(response, 'Message read failed')
    return response.json()
  }

  /**
   * The live message of a channel holding a Discord message id (thread messages included), or null
   * when none does or the bot may not read it. Throws on any other failure.
   */
  async lookupMessageByDiscordId(channelId: string, discordMessageId: string): Promise<any | null> {
    const response = await this.request(
      `/channels/${channelId}/messages/lookup?discord_message_id=${encodeURIComponent(discordMessageId)}`,
    )
    if (response.status === 404 || response.status === 403) return null
    await this.expectOk(response, 'Message lookup failed')
    return response.json()
  }

  async mergeMessageMetadata(messageId: string, metadata: Record<string, unknown>): Promise<void> {
    const response = await this.request(`/messages/${messageId}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify({ metadata }),
    })
    await this.expectOk(response, 'Failed to merge metadata')
  }

  async silentUpdateMessageContent(messageId: string, content: any[]): Promise<void> {
    const response = await this.request(`/messages/${messageId}/content-silent`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
    })
    await this.expectOk(response, 'Silent update failed')
  }

  async fetchInvitePreview(code: string): Promise<{
    code: string
    invite_url: string
    server_name: string
    server_description?: string | null
    server_icon_url?: string | null
    member_count?: number | null
  } | null> {
    const response = await this.request(`/invites/${encodeURIComponent(code)}/preview`)
    if (!response.ok) return null
    return (await response.json()) as {
      code: string
      invite_url: string
      server_name: string
      server_description?: string | null
      server_icon_url?: string | null
      member_count?: number | null
    }
  }

  // ---------------------------------------------------------------------------
  // Server structure. Writes need manage_channels on the Harmony server; the
  // gateway enforces it.
  // ---------------------------------------------------------------------------

  async getServerInfo(serverId: string): Promise<any> {
    return this.getJson(`/servers/${serverId}`, 'Failed to fetch server info')
  }

  async getServerMembers(serverId: string, limit = 1000): Promise<any[]> {
    return this.getJson<any[]>(`/servers/${serverId}/members?limit=${limit}`, 'Failed to fetch server members')
  }

  async getServerChannels(serverId: string): Promise<any[]> {
    return this.getJson<any[]>(`/servers/${serverId}/channels`, 'Failed to fetch server channels')
  }

  async getServerCategories(serverId: string): Promise<any[]> {
    return this.getJson<any[]>(`/servers/${serverId}/categories`, 'Failed to fetch server categories')
  }

  async createCategory(serverId: string, name: string, order: number = 0): Promise<any> {
    return this.sendJson('POST', `/servers/${serverId}/categories`, { name, order }, 'Failed to create category')
  }

  async createChannel(
    serverId: string,
    opts: {
      name: string
      /** 0 text, 1 voice, 15 forum (Harmony 1.9.10). */
      type?: 0 | 1 | 15
      categoryId?: string | null
      description?: string | null
      order?: number
    },
  ): Promise<any> {
    return this.sendJson('POST', `/servers/${serverId}/channels`, {
      name: opts.name,
      type: opts.type ?? 0,
      category_id: opts.categoryId ?? null,
      description: opts.description ?? null,
      order: opts.order ?? 0,
    }, 'Failed to create channel')
  }

  async updateCategory(
    serverId: string,
    categoryId: string,
    opts: { order?: number; name?: string },
  ): Promise<any> {
    return this.sendJson('PATCH', `/servers/${serverId}/categories/${categoryId}`, opts, 'Failed to update category')
  }

  async updateChannel(
    channelId: string,
    opts: { order?: number; categoryId?: string | null },
  ): Promise<any> {
    const body: Record<string, unknown> = {}
    if (typeof opts.order === 'number') body.order = opts.order
    if (opts.categoryId !== undefined) body.category_id = opts.categoryId
    return this.sendJson('PATCH', `/channels/${channelId}`, body, 'Failed to update channel')
  }

  async getServerRoles(serverId: string): Promise<any[]> {
    return this.getJson<any[]>(`/servers/${serverId}/roles`, 'Failed to fetch server roles')
  }

  /**
   * `permissions` is a bigint bitmask in string form (JS numbers cannot hold
   * 30+ bits). The gateway strips the ADMINISTRATOR bit.
   */
  async createRole(
    serverId: string,
    opts: {
      name: string
      color?: string | null
      position?: number
      permissions?: string
      mentionable?: boolean
      hoist?: boolean
    },
  ): Promise<any> {
    return this.sendJson('POST', `/servers/${serverId}/roles`, {
      name: opts.name,
      color: opts.color ?? null,
      position: opts.position ?? 0,
      permissions: opts.permissions ?? '0',
      mentionable: opts.mentionable ?? true,
      hoist: opts.hoist ?? false,
    }, 'Failed to create role')
  }

  async updateRole(
    serverId: string,
    roleId: string,
    opts: {
      name?: string
      color?: string | null
      position?: number
      permissions?: string
      mentionable?: boolean
      hoist?: boolean
    },
  ): Promise<any> {
    return this.sendJson('PATCH', `/servers/${serverId}/roles/${roleId}`, opts, 'Failed to update role')
  }

  async deleteRole(serverId: string, roleId: string): Promise<void> {
    const response = await this.request(`/servers/${serverId}/roles/${roleId}`, { method: 'DELETE' })
    if (response.status !== 204) await this.expectOk(response, 'Failed to delete role')
  }

  async getChannelPermissionOverrides(channelId: string): Promise<any[]> {
    return this.getJson<any[]>(`/channels/${channelId}/permission-overrides`, 'Failed to fetch channel overrides')
  }

  async upsertChannelPermissionOverride(
    channelId: string,
    body: {
      target_type: 'role' | 'user'
      role_id?: string
      user_id?: string
      allow_permissions: string
      deny_permissions: string
    },
  ): Promise<any> {
    const response = await this.request(`/channels/${channelId}/permission-overrides`, {
      method: 'PUT',
      body: JSON.stringify(body),
    })
    if (response.status === 204) return null
    await this.expectOk(response, 'Failed to upsert channel override')
    return response.json()
  }

  async deleteChannelPermissionOverrideForRole(channelId: string, roleId: string): Promise<void> {
    const response = await this.request(
      `/channels/${channelId}/permission-overrides/role/${roleId}`,
      { method: 'DELETE' },
    )
    if (response.status !== 204) await this.expectOk(response, 'Failed to delete channel override')
  }

  async editMessage(messageId: string, content: string | any[]): Promise<any> {
    return this.sendJson('PATCH', `/messages/${messageId}`, { content }, 'Failed to edit message')
  }

  async deleteMessage(messageId: string): Promise<any> {
    const response = await this.request(`/messages/${messageId}`, { method: 'DELETE' })
    await this.expectOk(response, 'Failed to delete message')
    if (response.status === 204) {
      return { success: true }
    }
    return response.json()
  }

  async addReaction(channelId: string, messageId: string, emoji: string, metadata?: any): Promise<any> {
    const response = await this.request(`/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`, {
      method: 'PUT',
      body: JSON.stringify({ metadata: metadata || null }),
    })
    await this.expectOk(response, 'Failed to add reaction')
    if (response.status === 204) {
      return { success: true }
    }
    return response.json()
  }

  async removeReaction(
    channelId: string,
    messageId: string,
    emoji: string,
    discordUserId?: string,
  ): Promise<any> {
    const response = await this.request(`/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`, {
      method: 'DELETE',
      body: JSON.stringify(discordUserId ? { discord_user_id: discordUserId } : {}),
    })
    await this.expectOk(response, 'Failed to remove reaction')
    if (response.status === 204) {
      return { success: true }
    }
    return response.json()
  }

  /**
   * Emoji rows for `id` ({id, name, url, ...}). bot-gateway filters by `url`
   * only; without an `id` filter it answers every row, all of which the caller
   * may cache.
   */
  /** Harmony 1.6.16+ answers `?id=` with one emoji object; older versions with every row. */
  async getEmojis(id: string): Promise<Array<{ id: string; name: string | null; url: string | null }>> {
    const body = await this.getJson<unknown>(`/emojis?id=${encodeURIComponent(id)}`, 'Failed to fetch emojis')
    const rows = Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : []
    return rows as Array<{ id: string; name: string | null; url: string | null }>
  }

  /** Server emoji with their Discord links (Harmony 1.6.25+). */
  async getServerEmojis(serverId: string): Promise<HarmonyServerEmoji[]> {
    return this.getJson<HarmonyServerEmoji[]>(`/servers/${serverId}/emojis`, 'Failed to fetch server emojis')
  }

  /**
   * Imports a Discord emoji as a server emoji (Harmony 1.6.25+). Status `existing` for one
   * imported before, `linked` for a same-name server emoji that now carries the Discord id.
   */
  async importDiscordEmoji(
    serverId: string,
    emoji: { discordEmojiId: string; name: string; animated: boolean },
    update = false,
  ): Promise<HarmonyServerEmoji & { status: 'created' | 'existing' | 'linked' | 'updated'; removed?: boolean }> {
    return this.sendJson('POST', `/servers/${serverId}/emojis/discord`, {
      discord_emoji_id: emoji.discordEmojiId,
      name: emoji.name,
      animated: emoji.animated,
      // Only sent when true so an older Harmony sees the body it always did.
      ...(update ? { update: true } : {}),
    }, 'Failed to import emoji')
  }

  /** Every active emoji plus removed ones with a Discord link. The gateway never answers a partial list. */
  async getEmojiSyncState(serverId: string): Promise<{ limit: number; emojis: HarmonyEmojiSyncRow[] }> {
    const body = await this.getJson<{ limit?: unknown; emojis?: unknown }>(`/servers/${serverId}/emojis/discord`, 'Failed to fetch server emojis')
    if (typeof body?.limit !== 'number' || !Array.isArray(body.emojis)) {
      throw new HarmonyHttpError('Harmony answered an emoji list the bridge cannot read', 502, 'LIST_MALFORMED')
    }
    return { limit: body.limit, emojis: body.emojis as HarmonyEmojiSyncRow[] }
  }

  async removeServerEmoji(serverId: string, emojiId: string): Promise<void> {
    await this.expectOk(
      await this.request(`/servers/${serverId}/emojis/${emojiId}`, { method: 'DELETE' }),
      'Failed to delete emoji',
    )
  }

  /** Active stickers plus retired ones with a Discord link. The gateway never answers a partial list. */
  async getStickerSyncState(serverId: string): Promise<{ limit: number; stickers: HarmonyStickerSyncRow[] }> {
    const body = await this.getJson<{ limit?: unknown; stickers?: unknown }>(`/servers/${serverId}/stickers/discord`, 'Failed to fetch server stickers')
    if (typeof body?.limit !== 'number' || !Array.isArray(body.stickers)) {
      throw new HarmonyHttpError('Harmony answered a sticker list the bridge cannot read', 502, 'LIST_MALFORMED')
    }
    return { limit: body.limit, stickers: body.stickers as HarmonyStickerSyncRow[] }
  }

  /** Imports (or with `update`, refreshes) a Discord sticker as a server sticker. */
  async importDiscordSticker(
    serverId: string,
    s: DiscordStickerImport,
    update = false,
  ): Promise<HarmonyStickerSyncRow & { status: 'created' | 'existing' | 'updated' }> {
    return this.sendJson('POST', `/servers/${serverId}/stickers/discord`, {
      discord_sticker_id: s.id,
      name: s.name,
      description: s.description,
      format_type: s.formatType,
      ...(update ? { update: true } : {}),
    }, 'Failed to import sticker')
  }

  async removeServerSticker(serverId: string, stickerId: string): Promise<void> {
    await this.expectOk(
      await this.request(`/servers/${serverId}/stickers/${stickerId}`, { method: 'DELETE' }),
      'Failed to delete sticker',
    )
  }

  async getServerSounds(serverId: string): Promise<HarmonyServerSound[]> {
    const body = await this.getJson<unknown>(`/servers/${serverId}/sounds`, 'Failed to fetch server sounds')
    if (!Array.isArray(body)) throw new HarmonyHttpError('Harmony answered a sound list the bridge cannot read', 502, 'LIST_MALFORMED')
    return body as HarmonyServerSound[]
  }

  /** Imports (or with `update`, refreshes) a Discord soundboard sound as a server sound. */
  async importDiscordSound(
    serverId: string,
    sound: DiscordSoundImport,
    update: boolean,
  ): Promise<HarmonyServerSound & { status: 'created' | 'existing' | 'updated' }> {
    return this.sendJson('POST', `/servers/${serverId}/sounds/discord`, {
      discord_sound_id: sound.id,
      name: sound.name,
      emoji: sound.emoji,
      emoji_id: sound.emojiId,
      volume: sound.volume,
      update,
    }, 'Failed to import sound')
  }

  async deleteServerSound(serverId: string, soundId: string): Promise<void> {
    await this.expectOk(
      await this.request(`/servers/${serverId}/sounds/${soundId}`, { method: 'DELETE' }),
      'Failed to delete sound',
    )
  }

  async getGuildMembers(guildId: string): Promise<any[]> {
    return this.getJson<any[]>(`/guilds/${guildId}/members`, 'Failed to fetch guild members')
  }

  /** Recent messages of a channel; [] on failure. Restores message id mappings at startup. */
  async loadRecentMessages(channelId: string, limit: number = 100): Promise<any[]> {
    const response = await this.request(`/channels/${channelId}/messages?limit=${limit}`)
    if (!response.ok) {
      this.log.warn(`Failed to fetch recent messages for ${channelId} (${response.status})`)
      return []
    }
    return response.json() as Promise<any[]>
  }

  /**
   * REGISTER_BRIDGE_DATA (op 6): channel mappings and Discord members for the
   * frontend's bridged-user autosuggest. False when the socket is not open.
   */
  registerBridgeData(
    channels: Array<{
      harmonyChannelId: string
      discordChannelId: string
      members?: Array<{
        id: string
        username: string
        displayName: string
        avatarUrl: string
        bannerUrl?: string | null
        accentColor?: string | null
        harmonyRoleIds?: string[]
        roles?: Array<{
          id: string
          name: string
          color: string | null
          position: number
        }>
        joinedAt?: string | null
        createdAt?: string | null
        presenceStatus?: 'online' | 'away' | 'busy' | 'offline'
        customStatus?: { text: string; emoji: string | null } | null
        source: 'discord'
      }>
    }>,
    sharedMembers?: Array<{
      id: string
      username: string
      displayName: string
      avatarUrl: string
      bannerUrl?: string | null
      accentColor?: string | null
      harmonyRoleIds?: string[]
      roles?: Array<{
        id: string
        name: string
        color: string | null
        position: number
      }>
      joinedAt?: string | null
      createdAt?: string | null
      presenceStatus?: 'online' | 'away' | 'busy' | 'offline'
      customStatus?: { text: string; emoji: string | null } | null
      source: 'discord'
    }>,
  ): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.log.warn(`Cannot register bridge data: Harmony socket not open (state ${this.ws?.readyState})`)
      return false
    }

    const guildMembers = sharedMembers ?? channels.find(ch => ch.members?.length)?.members ?? []
    this.log.debug(`REGISTER_BRIDGE_DATA: ${channels.length} channel(s), ${guildMembers.length} member(s)`)

    this.ws.send(JSON.stringify({
      op: 6, // REGISTER_BRIDGE_DATA
      d: {
        channels,
        members: guildMembers,
      },
    }))
    return true
  }

  /**
   * BRIDGE_PRESENCE_UPDATE (op 7): `{updates: [{id, presenceStatus, customStatus}]}`,
   * `id` a Discord user id already registered with op 6. False before READY.
   */
  sendPresenceUpdates(updates: PresenceDelta[]): boolean {
    if (!this.isConnected()) return false
    this.ws!.send(JSON.stringify({
      op: 7, // BRIDGE_PRESENCE_UPDATE
      d: {
        updates: updates.map(u => ({ id: u.id, presenceStatus: u.presenceStatus, customStatus: u.customStatus })),
      },
    }))
    this.log.debug(`BRIDGE_PRESENCE_UPDATE: ${updates.length} member(s)`)
    return true
  }

  disconnect() {
    this.reconnectEnabled = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const wasReady = this.ready
    this.cleanup()
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      ws.close()
    }
    if (wasReady) this.emit('connectionState', false)
  }
}
