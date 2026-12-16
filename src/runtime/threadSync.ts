import { ChannelType, type AnyThreadChannel, type TextChannel } from 'discord.js'
import { HarmonyHttpError, isAutomodBlocked, isBotRefused, isChannelPermissionRefused, type HarmonyClient } from '../HarmonyClient.js'
import { BoundedMap } from '../utils/BoundedMap.js'
import { errorText } from '../log.js'

/** Pairs kept in memory; the gateway holds the rest (discord_bridge_threads). */
const THREAD_PAIR_CAP = 10_000
/** Discord thread names: 1 to 100 characters. */
const THREAD_NAME_MAX = 100
/** A Discord thread Harmony refused the bridge's bot is asked for again after this long. */
const REFUSAL_RETRY_MS = 10 * 60_000
/**
 * Harmony's title for a thread whose own it does not show: AutoMod blocked it, its starter was
 * erased, left before a history import, or opted out.
 */
export const PLACEHOLDER_THREAD_NAME = 'Thread'

/** The Harmony author a Discord thread is posted as. */
export interface ThreadAuthor {
  username: string
  avatarURL?: string
}

/** The message a standalone Discord thread starts from. */
export interface ThreadAnchor {
  id: string
  remove(): Promise<unknown>
}

type DiscordThreadLike = Pick<AnyThreadChannel, 'id' | 'name' | 'ownerId' | 'type'> & {
  createdTimestamp?: number | null
  autoArchiveDuration?: number | null
  parentId?: string | null
  parent?: { type?: number } | null
  appliedTags?: string[]
}

/** Whether a Discord thread is a forum post (a thread of a GUILD_FORUM). */
export function isForumPost(thread: { parent?: { type?: number } | null } | null | undefined): boolean {
  return thread?.parent?.type === ChannelType.GuildForum
}

/** Discord's epoch, 2015-01-01T00:00:00Z, in Unix ms: a snowflake holds ms since it above bit 22. */
const DISCORD_EPOCH_MS = 1420070400000n

/** When a Discord thread was created: Discord's timestamp, or its id's time for threads before 2022. */
function threadCreatedAt(thread: DiscordThreadLike): string | null {
  if (typeof thread.createdTimestamp === 'number') return new Date(thread.createdTimestamp).toISOString()
  if (!/^[0-9]{1,20}$/.test(thread.id)) return null
  return new Date(Number((BigInt(thread.id) >> 22n) + DISCORD_EPOCH_MS)).toISOString()
}

/**
 * Whether threads can exist in a Discord channel. Voice and stage channels have a text chat
 * but no thread manager.
 */
export function supportsThreads(channel: { type?: number; threads?: unknown } | null | undefined): boolean {
  if (!channel) return false
  if (channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice) return false
  return channel.threads !== undefined && channel.threads !== null
}

/**
 * Whether a Discord channel is a private thread. Harmony has no private threads (every thread
 * is visible to the whole channel), so these never cross the bridge in either direction.
 */
export function isPrivateThread(channel: { type?: number } | null | undefined): boolean {
  return channel?.type === ChannelType.PrivateThread
}

export interface ThreadSyncDeps {
  harmony: Pick<HarmonyClient, 'createThread' | 'lookupThreadByDiscordId' | 'getThread' | 'pairThread'>
  /** The Harmony discord_user of the member who started a Discord thread, or null. */
  threadStarter?(thread: DiscordThreadLike): Promise<Record<string, unknown> | null>
  /** The Discord id of the author of the message a Discord thread starts on, or null. */
  starterMessageAuthor?(thread: DiscordThreadLike): Promise<string | null>
  /** Posts a standalone thread's starting message as `author`; null when it cannot. */
  postAnchor?(parent: TextChannel, author: ThreadAuthor): Promise<ThreadAnchor | null>
  /** The Harmony message a Discord message was bridged to, or null. */
  harmonyMessageFor(discordMessageId: string, harmonyChannelId: string): Promise<string | null>
  /** The Discord message a Harmony message was bridged to, or null. */
  discordMessageFor(harmonyMessageId: string, harmonyChannelId: string): Promise<string | null>
  /** Drops a mapping whose Harmony message is gone. */
  forgetHarmonyMessage?(harmonyMessageId: string): void
  /** Harmony tags for the Harmony post of a Discord forum post (forumSync.ts). */
  forumPostTags?(thread: DiscordThreadLike, harmonyChannelId: string): Promise<string[]>
  /** Settles once posts the bridge is creating in the Discord forum `forumId` are paired. */
  forumPostsSettled?(forumId: string): Promise<void>
  log: { info(msg: string): void; warn(msg: string): void; debug(msg: string): void }
  now?: () => number
}

export function threadName(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim()
  return (trimmed || PLACEHOLDER_THREAD_NAME).slice(0, THREAD_NAME_MAX)
}

/**
 * Threads across a bridged channel pair. A Discord thread maps to a Harmony thread of the
 * paired channel and back; either side's thread is created on first use. A Discord thread
 * started from a message shares that message's id, so its Harmony thread hangs off the
 * bridged copy of the message; a Harmony thread on a bridged message starts the Discord
 * thread on the Discord copy. One creation runs per thread at a time.
 */
export class ThreadSync {
  private readonly toHarmony = new BoundedMap<string, string>(THREAD_PAIR_CAP)
  private readonly toDiscord = new BoundedMap<string, string>(THREAD_PAIR_CAP)
  private readonly pending = new Map<string, Promise<string | null>>()
  /**
   * Discord threads Harmony refused (403): id → the thread name refused, the refusal, and when it
   * lapses. A title AutoMod blocked holds until the thread is renamed; a refusal of the bridge's
   * bot also lapses after REFUSAL_RETRY_MS.
   */
  private readonly refusals = new BoundedMap<string, { name: string; error: unknown; until: number }>(THREAD_PAIR_CAP)
  /** Discord threads whose refusal of the bridge's bot was logged: id → the line. */
  private readonly refusalLogged = new BoundedMap<string, string>(THREAD_PAIR_CAP)
  /**
   * Discord threads with a refusal that names no channel permission, and no write Harmony took
   * since: id → the first such refusal.
   */
  private readonly firstRefusals = new BoundedMap<string, unknown>(THREAD_PAIR_CAP)

  constructor(private readonly deps: ThreadSyncDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** The refusal holding for `thread`, or undefined. */
  private refusalOf(thread: Pick<DiscordThreadLike, 'id' | 'name'>): { error: unknown } | undefined {
    const held = this.refusals.get(thread.id)
    return held && held.name === thread.name && held.until > this.now() ? held : undefined
  }

  /**
   * Harmony refused the bridge's bot a write in `thread` (isBotRefused). A missing channel
   * permission holds the thread at once; any other refusal holds it from the second in a row. Of a
   * held thread nothing is asked for until it is renamed, REFUSAL_RETRY_MS pass, or the bridge
   * restarts; the hold is logged once per answer. Returns whether the thread is held.
   */
  refuse(thread: Pick<DiscordThreadLike, 'id' | 'name'>, error: unknown, harmonyChannelId: string): boolean {
    const line = `Harmony answered 403 for Discord thread ${thread.id} (Harmony channel ${harmonyChannelId}): ${errorText(error)}`
    if (this.refusalOf(thread)) {
      this.deps.log.debug(line)
      return true
    }
    if (!isChannelPermissionRefused(error)) {
      const first = this.firstRefusals.get(thread.id)
      if (first === undefined) this.firstRefusals.set(thread.id, error)
      // A refused creation rejects with one error for every message that waited on it.
      if (first === undefined || first === error) return false
    }
    this.refusals.set(thread.id, { name: thread.name, error, until: this.now() + REFUSAL_RETRY_MS })
    if (this.refusalLogged.get(thread.id) === line) {
      this.deps.log.debug(line)
      return true
    }
    this.refusalLogged.set(thread.id, line)
    this.deps.log.warn(`${line}. Its messages stay on Discord; the bridge asks again in 10 minutes or when the thread is renamed.`)
    return true
  }

  /** Harmony took a write in a Discord thread's Harmony thread. */
  accepted(discordThreadId: string): void {
    this.firstRefusals.delete(discordThreadId)
  }

  remember(discordThreadId: string, harmonyThreadId: string): void {
    this.toHarmony.set(discordThreadId, harmonyThreadId)
    this.toDiscord.set(harmonyThreadId, discordThreadId)
  }

  /** Cached Harmony thread of a Discord thread, without a lookup. */
  knownHarmonyThread(discordThreadId: string): string | undefined {
    return this.toHarmony.get(discordThreadId)
  }

  /** Cached Discord thread of a Harmony thread, without a lookup. */
  knownDiscordThread(harmonyThreadId: string): string | undefined {
    return this.toDiscord.get(harmonyThreadId)
  }

  /** The running creation of a Discord thread's Harmony thread, settled when it fails too; undefined without one. */
  creating(discordThreadId: string): Promise<unknown> | undefined {
    return this.pending.get(`d:${discordThreadId}`)?.catch(() => null)
  }

  private once(key: string, run: () => Promise<string | null>): Promise<string | null> {
    const running = this.pending.get(key)
    if (running) return running
    const started = run().finally(() => this.pending.delete(key))
    this.pending.set(key, started)
    return started
  }

  /** The Harmony thread for a Discord thread whose parent is paired with `harmonyChannelId`. */
  async harmonyThreadFor(thread: DiscordThreadLike, harmonyChannelId: string): Promise<string | null> {
    if (isPrivateThread(thread)) return null
    const refused = this.refusalOf(thread)
    if (refused) throw refused.error
    const cached = this.toHarmony.get(thread.id)
    if (cached) return cached
    return this.once(`d:${thread.id}`, async () => {
      const post = isForumPost(thread)
      // A post the bridge is creating for a Harmony thread is paired once its creation settles.
      if (post && thread.parentId && this.deps.forumPostsSettled) {
        await this.deps.forumPostsSettled(thread.parentId)
        const paired = this.toHarmony.get(thread.id)
        if (paired) return paired
      }
      const found = await this.deps.harmony.lookupThreadByDiscordId(harmonyChannelId, thread.id)
      if (found) {
        this.remember(thread.id, found.id)
        return found.id
      }
      // A forum post's starting message is inside it, under the post's id: the post starts standalone.
      let starter = post ? null : await this.deps.harmonyMessageFor(thread.id, harmonyChannelId)
      const appliedTags = post ? await this.deps.forumPostTags?.(thread, harmonyChannelId).catch(() => []) ?? [] : []
      const discordUser = await this.deps.threadStarter?.(thread).catch(() => null) ?? null
      const createdAt = threadCreatedAt(thread)
      // Discord titles a thread on a message from the message. Its Harmony copy names its author;
      // a message the bridge left out (an opted-out author's) is named here.
      const create = async (messageId: string | null) => {
        const starterDiscordUserId = messageId ? null : await this.deps.starterMessageAuthor?.(thread).catch(() => null) ?? null
        return this.deps.harmony.createThread(harmonyChannelId, threadName(thread.name), {
          messageId,
          discordThreadId: thread.id,
          ...(discordUser ? { discordUser } : {}),
          ...(createdAt ? { createdAt } : {}),
          ...(starterDiscordUserId ? { starterDiscordUserId } : {}),
          ...(appliedTags.length > 0 ? { appliedTags } : {}),
          ...(thread.autoArchiveDuration ? { autoArchiveDuration: thread.autoArchiveDuration } : {}),
        }).catch(error => {
          if (isAutomodBlocked(error)) {
            this.refusals.set(thread.id, { name: thread.name, error, until: Infinity })
            this.deps.log.warn(`Harmony AutoMod refused the title of Discord thread ${thread.id}; its messages stay on Discord until it is renamed`)
          } else if (isBotRefused(error)) {
            this.refuse(thread, error, harmonyChannelId)
          }
          throw error
        })
      }
      let created
      try {
        created = await create(starter)
      } catch (error) {
        // 404: the mapped starter is gone from the channel (erased, purged, or a re-paired
        // channel's). The thread starts standalone.
        if (!starter || !(error instanceof HarmonyHttpError) || error.status !== 404) throw error
        this.deps.log.debug(`Harmony message ${starter} is gone; Discord thread ${thread.id} starts standalone`)
        this.deps.forgetHarmonyMessage?.(starter)
        starter = null
        created = await create(null)
      }
      this.refusals.delete(thread.id)
      this.accepted(thread.id)
      this.remember(thread.id, created.id)
      this.deps.log.info(`Discord thread ${thread.id} → Harmony thread ${created.id}${starter ? ` on ${starter}` : ''}`)
      return created.id
    })
  }

  /**
   * The Discord thread for a Harmony thread of the channel paired with `parent`. `create`:
   * a Harmony thread without a pair gets a new Discord thread; otherwise it answers null (an
   * edit, delete or reaction never creates one). An archived Discord thread is reopened; a
   * locked one is not. `author` is the Harmony thread's creator, whom a new standalone
   * Discord thread is posted as. A Discord forum post starts with its first message, so in a
   * forum this creates none.
   */
  async discordThreadFor(
    harmonyThreadId: string,
    harmonyChannelId: string,
    parent: TextChannel,
    create = true,
    author: ThreadAuthor | null = null,
  ): Promise<AnyThreadChannel | null> {
    if (!supportsThreads(parent)) {
      this.deps.log.debug(`Harmony thread ${harmonyThreadId}: Discord channel ${parent?.id} has no threads; not bridged`)
      return null
    }
    if ((parent as { type?: number }).type === ChannelType.GuildForum) create = false
    const id = this.toDiscord.get(harmonyThreadId) ?? await this.once(`h:${harmonyThreadId}:${create}`, async () => {
      const info = await this.deps.harmony.getThread(harmonyThreadId)
      if (!info) return null
      if (info.discord_thread_id) {
        this.remember(info.discord_thread_id, harmonyThreadId)
        return info.discord_thread_id
      }
      if (!create) return null
      const { thread: created, discard } = await this.createDiscordThread(info.name, info.parent_message_id, harmonyChannelId, parent, author)
      // Another bridge process may have paired the thread first; its pair stands.
      const standing = await this.deps.harmony.pairThread(harmonyThreadId, created.id)
      if (standing && standing !== created.id) {
        await discard()
        this.remember(standing, harmonyThreadId)
        return standing
      }
      this.remember(created.id, harmonyThreadId)
      this.deps.log.info(`Harmony thread ${harmonyThreadId} → Discord thread ${created.id}`)
      return created.id
    })
    if (!id) return null

    const thread = await parent.threads.fetch(id).catch(() => null)
    if (!thread) {
      this.deps.log.warn(`Discord thread ${id} of Harmony thread ${harmonyThreadId} is gone`)
      return null
    }
    if (isPrivateThread(thread)) {
      this.deps.log.debug(`Discord thread ${id} of Harmony thread ${harmonyThreadId} is private; not bridged`)
      return null
    }
    if (thread.archived && !thread.locked) await thread.setArchived(false).catch(() => {})
    return thread
  }

  private async createDiscordThread(
    name: string,
    harmonyStarterId: string,
    harmonyChannelId: string,
    parent: TextChannel,
    author: ThreadAuthor | null,
  ): Promise<{ thread: AnyThreadChannel; discard(): Promise<void> }> {
    const made = (thread: AnyThreadChannel, anchor: ThreadAnchor | null = null) => ({
      thread,
      discard: async () => {
        await thread.delete().catch(() => {})
        await anchor?.remove().catch(() => {})
      },
    })
    const starterId = await this.deps.discordMessageFor(harmonyStarterId, harmonyChannelId)
    const starter = starterId ? await parent.messages.fetch(starterId).catch(() => null) : null
    if (starter) {
      if (starter.hasThread && starter.thread) return made(starter.thread)
      return made(await starter.startThread({ name: threadName(name) }))
    }
    // A thread created without a message is announced in the channel as started by the bot;
    // one started from a message posted as the Harmony author is not.
    const anchor = author && this.deps.postAnchor ? await this.deps.postAnchor(parent, author) : null
    if (anchor) {
      try {
        return made(await parent.threads.create({ name: threadName(name), startMessage: anchor.id }), anchor)
      } catch (error) {
        await anchor.remove().catch(() => {})
        this.deps.log.warn(`Thread from message ${anchor.id} failed (${errorText(error)}); creating it without one`)
      }
    }
    return made(await parent.threads.create({ name: threadName(name), type: ChannelType.PublicThread }))
  }
}
