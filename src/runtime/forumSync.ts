import { ChannelFlags, ChannelType, ForumLayoutType, SortOrderType } from 'discord.js'
import { autoArchiveDuration, isAutomodBlocked } from '../HarmonyClient.js'
import type {
  HarmonyClient,
  HarmonyForum,
  HarmonyForumSettings,
  HarmonyForumTag,
  HarmonyThread,
  HarmonyThreadPatch,
} from '../HarmonyClient.js'
import { BoundedMap } from '../utils/BoundedMap.js'
import { errorText } from '../log.js'
import { PLACEHOLDER_THREAD_NAME, threadName } from './threadSync.js'

/** Discord and Harmony both: at most 5 tags on a post, 20 tags in a forum. */
export const POST_TAG_MAX = 5
export const FORUM_TAG_MAX = 20
/** A forum answer is kept 5 minutes; "not a forum" 10, so a gateway upgraded to 1.9.10 is seen. */
const FORUM_TTL_MS = 5 * 60_000
const NOT_FORUM_TTL_MS = 10 * 60_000
/** A failed read is not repeated for 30 s: Discord messages of every text pair ask. */
const READ_FAILED_TTL_MS = 30_000
/** Harmony post states kept in memory; the gateway holds the rest. */
const THREAD_STATE_CAP = 10_000
/** Discord's epoch, 2015-01-01T00:00:00Z, in Unix ms: a snowflake holds ms since it above bit 22. */
const DISCORD_EPOCH_MS = 1420070400000n
/** Discord archives an idle thread at or after autoArchiveDuration; an archive within a minute of it is Discord's. */
const AUTO_ARCHIVE_SLACK_MS = 60_000
/** Discord's refusal of a post without a tag in a forum with REQUIRE_TAG. */
export const DISCORD_TAG_REQUIRED = 40067

function discordCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'number' ? code : undefined
}

/** A Discord forum tag (API GuildForumTag). */
export interface DiscordForumTagLike {
  id: string
  name: string
  moderated: boolean
  emoji: { id: string | null; name: string | null } | null
}

/** A tag as ForumChannel.setAvailableTags takes it: no id for a new tag. */
export type DiscordForumTagData = Omit<DiscordForumTagLike, 'id'> & { id?: string }

/** A Discord forum post (a thread of a GUILD_FORUM) as forum sync reads it. */
export interface DiscordPostState {
  id: string
  name: string
  archived: boolean | null
  locked: boolean | null
  appliedTags: string[]
  flags?: { has(bit: number): boolean; bitfield?: number } | null
  archiveTimestamp?: number | null
  autoArchiveDuration?: number | null
  lastMessageId?: string | null
  createdTimestamp?: number | null
}

/** A Discord forum post: the fields forum sync reads and edits. */
export interface DiscordPostLike extends DiscordPostState {
  edit(options: DiscordPostEdit): Promise<unknown>
}

function postFlags(bits: number): { has(bit: number): boolean; bitfield: number } {
  return { has: (bit: number) => (bits & bit) === bit, bitfield: bits }
}

/** A copy of a post's mirrored fields; discord.js changes its thread object as events arrive. */
export function discordPostState(post: DiscordPostState): DiscordPostState {
  return {
    id: post.id,
    name: post.name,
    archived: post.archived,
    locked: post.locked,
    appliedTags: [...(post.appliedTags ?? [])],
    flags: postFlags(post.flags?.bitfield ?? (isPinnedPost(post) ? ChannelFlags.Pinned : 0)),
    archiveTimestamp: post.archiveTimestamp,
    autoArchiveDuration: post.autoArchiveDuration,
    lastMessageId: post.lastMessageId,
    createdTimestamp: post.createdTimestamp,
  }
}

/** A gateway THREAD_UPDATE payload (API channel object of a thread). */
export interface RawThread {
  id: string
  guild_id?: string
  parent_id?: string | null
  owner_id?: string | null
  type?: number
  name?: string
  flags?: number
  applied_tags?: string[]
  last_message_id?: string | null
  thread_metadata?: {
    archived?: boolean
    locked?: boolean
    archive_timestamp?: string | null
    auto_archive_duration?: number | null
    create_timestamp?: string | null
  }
}

/** A THREAD_UPDATE payload as a post; createdTimestamp as discord.js reads it (null before 2022). */
export function discordPostFromRaw(raw: RawThread): DiscordPostState {
  const meta = raw.thread_metadata ?? {}
  const time = (iso: string | null | undefined) => {
    const ms = iso ? Date.parse(iso) : NaN
    return Number.isFinite(ms) ? ms : null
  }
  return {
    id: raw.id,
    name: raw.name ?? '',
    archived: !!meta.archived,
    locked: !!meta.locked,
    appliedTags: Array.isArray(raw.applied_tags) ? [...raw.applied_tags] : [],
    flags: postFlags(typeof raw.flags === 'number' ? raw.flags : 0),
    archiveTimestamp: time(meta.archive_timestamp),
    autoArchiveDuration: meta.auto_archive_duration ?? null,
    lastMessageId: raw.last_message_id ?? null,
    createdTimestamp: time(meta.create_timestamp),
  }
}

export interface DiscordPostEdit {
  name?: string
  archived?: boolean
  locked?: boolean
  appliedTags?: string[]
  flags?: number
}

/** A Discord forum channel: the fields forum sync reads and edits. */
export interface DiscordForumLike {
  id: string
  type?: number
  flags?: { has(bit: number): boolean } | null
  availableTags: DiscordForumTagLike[]
  setAvailableTags(tags: DiscordForumTagData[], reason?: string): Promise<unknown>
  threads?: { fetchActive?(): Promise<{ threads: { values(): Iterable<DiscordPostLike> } }> }
}

/** Which way a pair's tag lists may change: the pair's direction. */
export interface TagSides {
  toDiscord: boolean
  toHarmony: boolean
}

const BOTH: TagSides = { toDiscord: true, toHarmony: true }

/** The fields of a Harmony post the bridge mirrors. */
interface PostState {
  name: string
  archived: boolean
  locked: boolean
  pinned: boolean
  applied_tags: string[]
  /** Undefined from a gateway before 1.9.10's auto_archive_duration. */
  auto_archive_duration?: number
}

export interface ForumSyncDeps {
  harmony: Pick<HarmonyClient, 'getForum' | 'createForumTag' | 'updateForumTag' | 'deleteForumTag' | 'updateThread' | 'getThread'>
  /** The gateway has forums (CAPABILITY.forums); without them no Harmony channel is one. */
  enabled(): boolean
  log: { info(msg: string): void; warn(msg: string): void; debug(msg: string): void }
  now?: () => number
}

export function isDiscordForum(channel: { type?: number } | null | undefined): boolean {
  return channel?.type === ChannelType.GuildForum
}

/** A Discord forum's settings as Harmony's forum takes them; a custom default reaction is left out. */
export function discordForumSettings(forum: {
  flags?: { has(bit: number): boolean } | null
  defaultSortOrder?: number | null
  defaultForumLayout?: number | null
  defaultReactionEmoji?: { id: string | null; name: string | null } | null
}): HarmonyForumSettings {
  const reaction = forum.defaultReactionEmoji
  return {
    require_tag: !!forum.flags?.has(ChannelFlags.RequireTag),
    default_sort: forum.defaultSortOrder === SortOrderType.CreationDate ? 'creation' : 'activity',
    default_layout: forum.defaultForumLayout === ForumLayoutType.GalleryView ? 'gallery' : 'list',
    default_reaction_emoji: reaction && !reaction.id && reaction.name ? reaction.name : null,
  }
}

/** Tags pair by name: Unicode-normalized, trimmed, case-insensitive. */
export function tagKey(name: string): string {
  return name.normalize('NFKC').trim().toLocaleLowerCase()
}

function byKey<T extends { name: string }>(tags: readonly T[]): Map<string, T> {
  const out = new Map<string, T>()
  for (const tag of tags) if (!out.has(tagKey(tag.name))) out.set(tagKey(tag.name), tag)
  return out
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)]
}

function sameList(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const x = a ?? []
  const y = b ?? []
  return x.length === y.length && x.every((v, i) => v === y[i])
}

function sameSet(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const x = new Set(a ?? [])
  const y = new Set(b ?? [])
  return x.size === y.size && [...x].every(v => y.has(v))
}

export function isPinnedPost(post: Pick<DiscordPostLike, 'flags'>): boolean {
  return !!post.flags?.has(ChannelFlags.Pinned)
}

/** Whether a Discord forum takes new posts only with a tag (REQUIRE_TAG). */
export function requiresTag(forum: Pick<DiscordForumLike, 'flags'>): boolean {
  return !!forum.flags?.has(ChannelFlags.RequireTag)
}

/**
 * The tag a post gets in a forum that requires one when none of its own map: the forum's first
 * tag anyone may apply, else its first tag for a bot that manages threads. Null when there is none.
 */
export function fallbackTag(tags: readonly DiscordForumTagLike[], managesThreads: boolean): string | null {
  return (tags.find(t => !t.moderated) ?? (managesThreads ? tags[0] : undefined))?.id ?? null
}

/** A Harmony post's tags and the Discord tags its post was refused with (null: none to give). */
function refusalKey(thread: Pick<HarmonyThread, 'applied_tags'>, tags: readonly string[] | null): string {
  return JSON.stringify([[...(thread.applied_tags ?? [])].sort(), tags ? [...tags].sort() : null])
}

/** Whether `post` holds every field `edit` set: Discord's THREAD_UPDATE for that edit. */
function isEchoOf(edit: DiscordPostEdit, post: DiscordPostState): boolean {
  if (edit.name !== undefined && post.name !== edit.name) return false
  if (edit.archived !== undefined && !!post.archived !== edit.archived) return false
  if (edit.locked !== undefined && !!post.locked !== edit.locked) return false
  if (edit.appliedTags !== undefined && !sameSet(post.appliedTags, edit.appliedTags)) return false
  if (edit.flags !== undefined && isPinnedPost(post) !== ((edit.flags & ChannelFlags.Pinned) !== 0)) return false
  return true
}

/** Discord's unicode tag emoji; custom emoji have no Harmony counterpart here. */
function unicodeEmoji(tag: Pick<DiscordForumTagLike, 'emoji'>): string | null {
  return tag.emoji && !tag.emoji.id && tag.emoji.name ? tag.emoji.name : null
}

function discordTagData(tag: DiscordForumTagLike): DiscordForumTagData {
  return { id: tag.id, name: tag.name, moderated: tag.moderated, emoji: tag.emoji ? { id: tag.emoji.id, name: tag.emoji.name } : null }
}

function discordTagFromHarmony(tag: HarmonyForumTag): DiscordForumTagData {
  return { name: tag.name, moderated: tag.moderated, emoji: tag.emoji ? { id: null, name: tag.emoji } : null }
}

/**
 * Harmony tags for a post whose Discord tags are `discordApplied`. A Harmony tag with a namesake on
 * Discord follows Discord, unless it is moderated on Harmony only: Discord let anyone set it, so
 * it keeps its Harmony state. Tags without a namesake keep their state from `current`.
 */
export function toHarmonyTags(
  discordApplied: readonly string[],
  discordTags: readonly DiscordForumTagLike[],
  forum: HarmonyForum,
  current: readonly string[] = [],
): string[] {
  const discordById = new Map(discordTags.map(t => [t.id, t]))
  const discordByKey = byKey(discordTags)
  const harmonyByKey = byKey(forum.tags)
  const harmonyById = new Map(forum.tags.map(t => [t.id, t]))
  const governed = (tag: HarmonyForumTag): boolean => {
    const twin = discordByKey.get(tagKey(tag.name))
    return !!twin && !(tag.moderated && !twin.moderated)
  }
  const fromDiscord = discordApplied
    .map(id => discordById.get(id))
    .map(d => (d ? harmonyByKey.get(tagKey(d.name)) : undefined))
    .filter((h): h is HarmonyForumTag => !!h && governed(h))
    .map(h => h.id)
  const kept = current.filter(id => {
    const tag = harmonyById.get(id)
    return !!tag && !governed(tag)
  })
  return unique([...kept, ...fromDiscord]).slice(0, POST_TAG_MAX)
}

/**
 * Discord tags for a post whose Harmony tags are `harmonyApplied`. A Discord tag with a namesake on
 * Harmony follows Harmony; one without keeps its state from `current`.
 */
export function toDiscordTags(
  harmonyApplied: readonly string[],
  forum: HarmonyForum,
  discordTags: readonly DiscordForumTagLike[],
  current: readonly string[] = [],
): string[] {
  const harmonyById = new Map(forum.tags.map(t => [t.id, t]))
  const harmonyByKey = byKey(forum.tags)
  const discordByKey = byKey(discordTags)
  const discordById = new Map(discordTags.map(t => [t.id, t]))
  const fromHarmony = harmonyApplied
    .map(id => harmonyById.get(id))
    .map(h => (h ? discordByKey.get(tagKey(h.name)) : undefined))
    .filter((d): d is DiscordForumTagLike => !!d)
    .map(d => d.id)
  const kept = current.filter(id => {
    const tag = discordById.get(id)
    return !!tag && !harmonyByKey.has(tagKey(tag.name))
  })
  return unique([...kept, ...fromHarmony]).slice(0, POST_TAG_MAX)
}

function snowflakeTime(id: string | null | undefined): number | null {
  if (!id || !/^[0-9]{1,20}$/.test(id)) return null
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS)
}

/**
 * Whether Discord archived an idle post on its own (autoArchiveDuration after its last message),
 * as opposed to a person closing it. Discord's archive of an idle post closes nothing on Harmony.
 */
export function isAutoArchived(post: Pick<DiscordPostLike, 'archived' | 'archiveTimestamp' | 'autoArchiveDuration' | 'lastMessageId' | 'createdTimestamp' | 'id'>): boolean {
  if (!post.archived || !post.archiveTimestamp || !post.autoArchiveDuration) return false
  const lastActivity = Math.max(
    snowflakeTime(post.lastMessageId) ?? 0,
    post.createdTimestamp ?? snowflakeTime(post.id) ?? 0,
  )
  if (lastActivity === 0) return false
  return post.archiveTimestamp - lastActivity >= post.autoArchiveDuration * 60_000 - AUTO_ARCHIVE_SLACK_MS
}

function stateOf(thread: HarmonyThread): PostState {
  return {
    name: thread.name,
    archived: !!thread.archived,
    locked: !!thread.locked,
    pinned: !!thread.pinned,
    applied_tags: Array.isArray(thread.applied_tags) ? thread.applied_tags : [],
    auto_archive_duration: thread.auto_archive_duration,
  }
}

/**
 * Forum channels across a bridged pair (Discord GUILD_FORUM, Harmony channels.type 15, Harmony
 * 1.9.10). Posts are threads (threadSync.ts); this adds the forum's tag list, a post's tags, and
 * its title, lock, close and pin. Tags pair by name. Each side's change is applied to the other
 * only where the other differs, so the change the bridge makes comes back as a no-op.
 */
export class ForumSync {
  private readonly forums = new Map<string, { forum: HarmonyForum | null; until: number }>()
  /**
   * Per Harmony forum, the tag list Discord was last brought in line with (reconcile, FORUM_UPDATE):
   * a FORUM_UPDATE diffs against it, not against the cache, which reads between events refresh.
   */
  private readonly aligned = new Map<string, HarmonyForum>()
  private readonly loading = new Map<string, Promise<HarmonyForum | null>>()
  private readonly posts = new BoundedMap<string, PostState>(THREAD_STATE_CAP)
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly warned = new BoundedMap<string, true>(THREAD_STATE_CAP)
  /**
   * Per Discord post, in the order they were sent, the edits of the bot whose THREAD_UPDATE has not
   * come back. `settled` once Discord answered the edit: Discord may send the event before that.
   */
  private readonly ownEdits = new BoundedMap<string, Array<{ edit: DiscordPostEdit; settled: boolean }>>(THREAD_STATE_CAP)
  /** Harmony posts whose Discord post cannot open: thread id → refusalKey of the attempt. */
  private readonly refused = new BoundedMap<string, string>(THREAD_STATE_CAP)
  /** Harmony posts the bridge gave a Discord tag of its own (fallbackTag): thread id → Discord tag id. */
  private readonly fallbacks = new BoundedMap<string, string>(THREAD_STATE_CAP)

  constructor(private readonly deps: ForumSyncDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private warnOnce(key: string, msg: string) {
    if (this.warned.has(key)) {
      this.deps.log.debug(msg)
      return
    }
    this.warned.set(key, true)
    this.deps.log.warn(msg)
  }

  /** Runs `run` after every earlier run of `key` settled. */
  serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = this.queues.get(key) ?? Promise.resolve()
    const next = before.catch(() => {}).then(run)
    const tail = next.catch(() => {})
    this.queues.set(key, tail)
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key) })
    return next
  }

  /** Settles once every run of `key` queued so far has. */
  async idle(key: string): Promise<void> {
    await (this.queues.get(key) ?? Promise.resolve()).catch(() => {})
  }

  /** The Harmony forum a channel is, or null (a text channel, or a gateway before 1.9.10). */
  async harmonyForum(channelId: string, fresh = false): Promise<HarmonyForum | null> {
    if (!this.deps.enabled()) return null
    const cached = this.forums.get(channelId)
    if (!fresh && cached && cached.until > this.now()) return cached.forum
    return this.readForum(channelId).catch(error => {
      this.deps.log.debug(`Forum of Harmony channel ${channelId} not read: ${errorText(error)}`)
      const forum = cached?.forum ?? null
      this.forums.set(channelId, { forum, until: this.now() + READ_FAILED_TTL_MS })
      return forum
    })
  }

  /** Reads a forum from the gateway into the cache; throws what the read throws. */
  private readForum(channelId: string): Promise<HarmonyForum | null> {
    if (!this.deps.enabled()) return Promise.resolve(null)
    const running = this.loading.get(channelId)
    if (running) return running
    const load = this.deps.harmony.getForum(channelId)
      .then(forum => {
        this.forums.set(channelId, { forum, until: this.now() + (forum ? FORUM_TTL_MS : NOT_FORUM_TTL_MS) })
        return forum
      })
      .finally(() => this.loading.delete(channelId))
    this.loading.set(channelId, load)
    return load
  }

  /** A forum as the gateway sent it. */
  noteHarmonyForum(forum: HarmonyForum) {
    this.forums.set(forum.channel_id, { forum, until: this.now() + FORUM_TTL_MS })
  }

  noteHarmonyThread(thread: HarmonyThread) {
    this.posts.set(thread.id, stateOf(thread))
  }

  private async postState(harmonyThreadId: string): Promise<PostState | null> {
    const known = this.posts.get(harmonyThreadId)
    if (known) return known
    const thread = await this.deps.harmony.getThread(harmonyThreadId)
    if (!thread) return null
    this.noteHarmonyThread(thread)
    return this.posts.get(harmonyThreadId) ?? null
  }

  // ---------------------------------------------------------------------------
  // Tag lists
  // ---------------------------------------------------------------------------

  private async setDiscordTags(discord: DiscordForumLike, tags: DiscordForumTagData[]) {
    try {
      await discord.setAvailableTags(tags.slice(0, FORUM_TAG_MAX), 'Harmony forum tags')
    } catch (error) {
      this.warnOnce(`tags:${discord.id}`, `Discord forum ${discord.id}: tags not updated (${errorText(error)}). The bot needs Manage Channels there.`)
    }
  }

  /**
   * Both forums end up with every tag name either has. A name on both sides takes Harmony's
   * moderation. Run when a pair is first seen: a tag deleted on one side while the bridge was
   * down comes back from the other. `sides`: the pair's directions. Throws when Harmony's forum
   * cannot be read.
   */
  reconcileTags(discord: DiscordForumLike, harmonyChannelId: string, sides: TagSides = BOTH): Promise<void> {
    return this.serialize(`tags:${harmonyChannelId}`, async () => {
      const forum = await this.readForum(harmonyChannelId)
      if (!forum) return
      this.aligned.set(harmonyChannelId, forum)
      const discordTags = [...discord.availableTags]
      const harmonyByKey = byKey(forum.tags)
      const discordByKey = byKey(discordTags)

      let changed = false
      const next = discordTags.map(tag => {
        const twin = harmonyByKey.get(tagKey(tag.name))
        if (!twin || twin.moderated === tag.moderated) return discordTagData(tag)
        changed = true
        return { ...discordTagData(tag), moderated: twin.moderated }
      })
      for (const tag of [...forum.tags].sort((a, b) => a.position - b.position)) {
        if (discordByKey.has(tagKey(tag.name)) || next.length >= FORUM_TAG_MAX) continue
        next.push(discordTagFromHarmony(tag))
        changed = true
      }
      if (changed && sides.toDiscord) await this.setDiscordTags(discord, next)
      if (!sides.toHarmony) return

      let created = 0
      for (const tag of discordTags) {
        if (harmonyByKey.has(tagKey(tag.name)) || forum.tags.length + created >= FORUM_TAG_MAX) continue
        await this.createHarmonyTag(harmonyChannelId, tag)
        created++
      }
      if (created === 0) return
      const latest = await this.readForum(harmonyChannelId).catch(() => null)
      if (latest) this.aligned.set(harmonyChannelId, latest)
    })
  }

  private async createHarmonyTag(harmonyChannelId: string, tag: DiscordForumTagLike) {
    try {
      await this.deps.harmony.createForumTag(harmonyChannelId, { name: tag.name, emoji: unicodeEmoji(tag), moderated: tag.moderated })
    } catch (error) {
      this.warnOnce(`htag:${harmonyChannelId}:${tagKey(tag.name)}`, `Harmony forum ${harmonyChannelId}: tag "${tag.name}" not created (${errorText(error)})`)
    }
  }

  /** Discord's tag list changed from `before`: Harmony adds, removes and renames the same names. */
  onDiscordTagsChanged(before: readonly DiscordForumTagLike[], discord: DiscordForumLike, harmonyChannelId: string): Promise<void> {
    return this.serialize(`tags:${harmonyChannelId}`, async () => {
      const forum = await this.harmonyForum(harmonyChannelId, true)
      if (!forum) return
      const after = discord.availableTags
      const harmonyByKey = byKey(forum.tags)
      const beforeById = new Map(before.map(t => [t.id, t]))
      const afterById = new Map(after.map(t => [t.id, t]))
      let touched = false
      const run = async (what: string, call: () => Promise<unknown>) => {
        touched = true
        try {
          await call()
        } catch (error) {
          this.deps.log.warn(`Harmony forum ${harmonyChannelId}: ${what} failed (${errorText(error)})`)
        }
      }

      for (const old of before) {
        if (afterById.has(old.id)) continue
        const twin = harmonyByKey.get(tagKey(old.name))
        if (twin && !after.some(t => tagKey(t.name) === tagKey(old.name))) {
          await run(`deleting tag "${twin.name}"`, () => this.deps.harmony.deleteForumTag(harmonyChannelId, twin.id))
        }
      }
      for (const tag of after) {
        const old = beforeById.get(tag.id)
        const twin = harmonyByKey.get(tagKey(tag.name))
        if (!old) {
          if (!twin) await run(`creating tag "${tag.name}"`, () => this.createHarmonyTag(harmonyChannelId, tag))
          continue
        }
        if (tagKey(old.name) !== tagKey(tag.name)) {
          const renamed = harmonyByKey.get(tagKey(old.name))
          if (renamed && !twin) {
            await run(`renaming tag "${renamed.name}"`, () => this.deps.harmony.updateForumTag(harmonyChannelId, renamed.id, { name: tag.name }))
            continue
          }
        }
        if (!twin) continue
        const patch: { moderated?: boolean; emoji?: string | null } = {}
        if (old.moderated !== tag.moderated && twin.moderated !== tag.moderated) patch.moderated = tag.moderated
        if (unicodeEmoji(old) !== unicodeEmoji(tag) && twin.emoji !== unicodeEmoji(tag) && !twin.emoji_id) patch.emoji = unicodeEmoji(tag)
        if (Object.keys(patch).length > 0) {
          await run(`updating tag "${twin.name}"`, () => this.deps.harmony.updateForumTag(harmonyChannelId, twin.id, patch))
        }
      }
      if (touched) await this.harmonyForum(harmonyChannelId, true)
    })
  }

  /**
   * Harmony's forum changed (FORUM_UPDATE): Discord adds, removes and renames the same names and
   * takes Harmony's moderation. A forum seen for the first time is reconciled instead.
   */
  async onHarmonyForumUpdate(forum: HarmonyForum, discord: DiscordForumLike, sides: TagSides = BOTH): Promise<void> {
    this.noteHarmonyForum(forum)
    const before = this.aligned.get(forum.channel_id)
    this.aligned.set(forum.channel_id, forum)
    if (!before) return this.reconcileTags(discord, forum.channel_id, sides)
    if (!sides.toDiscord) return
    return this.serialize(`tags:${forum.channel_id}`, async () => {
      const tags = discord.availableTags.map(discordTagData)
      const at = (name: string) => tags.findIndex(t => tagKey(t.name) === tagKey(name))
      const beforeById = new Map(before.tags.map(t => [t.id, t]))
      const afterById = new Map(forum.tags.map(t => [t.id, t]))
      let changed = false

      for (const old of before.tags) {
        if (afterById.has(old.id) || forum.tags.some(t => tagKey(t.name) === tagKey(old.name))) continue
        const i = at(old.name)
        if (i >= 0) {
          tags.splice(i, 1)
          changed = true
        }
      }
      for (const tag of [...forum.tags].sort((a, b) => a.position - b.position)) {
        const old = beforeById.get(tag.id)
        if (old && tagKey(old.name) !== tagKey(tag.name) && at(tag.name) < 0) {
          const i = at(old.name)
          if (i >= 0) {
            tags[i] = { ...tags[i], name: tag.name }
            changed = true
          }
        }
        const i = at(tag.name)
        if (i < 0) {
          if (tags.length < FORUM_TAG_MAX) {
            tags.push(discordTagFromHarmony(tag))
            changed = true
          }
          continue
        }
        if (tags[i].moderated !== tag.moderated) {
          tags[i] = { ...tags[i], moderated: tag.moderated }
          changed = true
        }
        const emojiChanged = old ? old.emoji !== tag.emoji : false
        if (emojiChanged && !tag.emoji_id && unicodeEmoji(tags[i]) !== tag.emoji) {
          tags[i] = { ...tags[i], emoji: tag.emoji ? { id: null, name: tag.emoji } : null }
          changed = true
        }
      }
      if (changed) await this.setDiscordTags(discord, tags)
    })
  }

  // ---------------------------------------------------------------------------
  // Posts
  // ---------------------------------------------------------------------------

  /** Harmony tags for a new Harmony post of a Discord post; none when Harmony's channel is no forum. */
  async harmonyTagsForPost(post: Pick<DiscordPostLike, 'appliedTags'>, discord: DiscordForumLike, harmonyChannelId: string): Promise<string[]> {
    if (!post.appliedTags?.length) return []
    const forum = await this.harmonyForum(harmonyChannelId)
    return forum ? toHarmonyTags(post.appliedTags, discord.availableTags, forum) : []
  }

  /**
   * Discord tags for a new Discord post of a Harmony thread; none when Harmony's channel is no
   * forum. A forum that requires a tag gives a post none of whose tags map its fallbackTag; null
   * when it has none to give.
   */
  async discordTagsForPost(
    thread: Pick<HarmonyThread, 'id' | 'applied_tags' | 'channel_id'>,
    discord: DiscordForumLike,
    managesThreads = false,
  ): Promise<string[] | null> {
    const applied = thread.applied_tags ?? []
    const forum = applied.length > 0 ? await this.harmonyForum(thread.channel_id) : null
    const tags = forum ? toDiscordTags(applied, forum, discord.availableTags) : []
    if (tags.length > 0 || !requiresTag(discord)) return tags
    const fallback = fallbackTag(discord.availableTags, managesThreads)
    if (!fallback) return null
    this.fallbacks.set(thread.id, fallback)
    return [fallback]
  }

  /** Whether the Discord post of `thread` was refused (refusePost) with the same tags on both sides. */
  postRefused(thread: Pick<HarmonyThread, 'id' | 'applied_tags'>, tags: readonly string[] | null): boolean {
    return this.refused.get(thread.id) === refusalKey(thread, tags)
  }

  /**
   * The Discord post of `thread` cannot open with `tags` (null: none to give). It is not tried
   * again until the post's Harmony tags, or the Discord tags it would get, change.
   */
  refusePost(thread: Pick<HarmonyThread, 'id' | 'applied_tags'>, tags: readonly string[] | null, why: string) {
    this.refused.set(thread.id, refusalKey(thread, tags))
    this.deps.log.warn(`Harmony thread ${thread.id} not bridged: ${why}. Its messages stay on Harmony until its tags change.`)
  }

  private setMarks(postId: string, marks: Array<{ edit: DiscordPostEdit; settled: boolean }>) {
    if (marks.length > 0) this.ownEdits.set(postId, marks)
    else this.ownEdits.delete(postId)
  }

  /** Edits a Discord post; Discord's THREAD_UPDATE for the edit is the bridge's own (takeOwnEdit). */
  private async editPost(post: Pick<DiscordPostLike, 'id' | 'edit'>, edit: DiscordPostEdit): Promise<void> {
    const mark = { edit, settled: false }
    this.setMarks(post.id, [...(this.ownEdits.get(post.id) ?? []), mark])
    try {
      await post.edit(edit)
      mark.settled = true
    } catch (error) {
      this.setMarks(post.id, (this.ownEdits.get(post.id) ?? []).filter(m => m !== mark))
      throw error
    }
  }

  /**
   * The edit of the bridge's that `after` is Discord's THREAD_UPDATE of, taken once; null for anyone
   * else's. Discord sends a post's THREAD_UPDATEs in the order of its changes: an update that echoes
   * no edit, or a later one, passes the answered edits before it, whose echoes did not come. Those
   * are dropped.
   */
  private takeOwnEdit(after: DiscordPostState): DiscordPostEdit | null {
    const marks = this.ownEdits.get(after.id)
    if (!marks) return null
    const i = marks.findIndex(m => isEchoOf(m.edit, after))
    this.setMarks(after.id, marks.filter((m, j) => j !== i && (!m.settled || (i >= 0 && j > i))))
    return i >= 0 ? marks[i].edit : null
  }

  /** `post` as the bridge's edits leave it: an edit whose echo has not come back sets its fields. */
  private viewOf(post: DiscordPostState): { name: string; archived: boolean; locked: boolean; appliedTags: string[]; bits: number } {
    const view = {
      name: post.name,
      archived: !!post.archived,
      locked: !!post.locked,
      appliedTags: [...(post.appliedTags ?? [])],
      bits: post.flags?.bitfield ?? (isPinnedPost(post) ? ChannelFlags.Pinned : 0),
    }
    for (const { edit } of this.ownEdits.get(post.id) ?? []) {
      if (edit.name !== undefined) view.name = edit.name
      if (edit.archived !== undefined) view.archived = edit.archived
      if (edit.locked !== undefined) view.locked = edit.locked
      if (edit.appliedTags !== undefined) view.appliedTags = [...edit.appliedTags]
      if (edit.flags !== undefined) view.bits = edit.flags
    }
    return view
  }

  /**
   * Harmony's post in Discord's terms: the state before an update of a post discord.js held no copy
   * of. Fields that differ from Harmony by design are taken as unchanged: the title of an opted-out
   * owner or one Harmony shows as PLACEHOLDER_THREAD_NAME, the auto-archive duration, and the tags
   * of a post Harmony holds untagged in a forum that requires one.
   */
  private harmonyView(
    after: DiscordPostState,
    current: PostState,
    forum: HarmonyForum | null,
    discord: DiscordForumLike | null,
    keepName: boolean,
  ): DiscordPostState {
    let appliedTags = after.appliedTags
    if (forum && discord) {
      const mapped = toDiscordTags(current.applied_tags, forum, discord.availableTags, after.appliedTags)
      if (mapped.length > 0 || !requiresTag(discord)) appliedTags = mapped
    }
    const bits = after.flags?.bitfield ?? 0
    return {
      ...after,
      name: keepName || current.name === PLACEHOLDER_THREAD_NAME ? after.name : current.name,
      archived: current.archived,
      locked: current.locked,
      appliedTags,
      flags: postFlags(current.pinned ? bits | ChannelFlags.Pinned : bits & ~ChannelFlags.Pinned),
    }
  }

  /**
   * A Discord post changed from `before` to `after`: Harmony's post takes the fields that changed
   * and differ from it. `before` null: discord.js held no copy of the post (harmonyView). `discord`
   * is the forum (tags, pin); null for a thread of a text channel paired with a Harmony forum.
   * `keepName`: the title is not sent (its author opted out).
   */
  async onDiscordPostUpdate(
    before: DiscordPostState | null,
    after: DiscordPostState,
    harmonyThreadId: string,
    harmonyChannelId: string,
    discord: DiscordForumLike | null,
    opts: { keepName?: boolean } = {},
  ): Promise<void> {
    if (!this.deps.enabled()) return
    // The bridge's own edit comes back with Discord's state at that edit, which a later edit or a
    // Harmony change may have passed: none of the fields it set reach Harmony.
    const own = this.takeOwnEdit(after) ?? {}
    const forum = await this.harmonyForum(harmonyChannelId)
    if (!forum && !discord) return
    const current = await this.postState(harmonyThreadId)
    if (!current) return
    before ??= this.harmonyView(after, current, forum, discord, !!opts.keepName)

    const patch: HarmonyThreadPatch = {}
    const name = threadName(after.name)
    if (!opts.keepName && own.name === undefined && before.name !== after.name && name !== current.name) patch.name = name
    if (own.locked === undefined && !!before.locked !== !!after.locked && !!after.locked !== current.locked) patch.locked = !!after.locked
    if (own.archived === undefined && !!before.archived !== !!after.archived && !!after.archived !== current.archived && !isAutoArchived(after)) {
      patch.archived = !!after.archived
    }
    const duration = autoArchiveDuration(after.autoArchiveDuration)
    if (duration && before.autoArchiveDuration !== after.autoArchiveDuration && duration !== current.auto_archive_duration) {
      patch.auto_archive_duration = duration
    }
    if (forum && discord) {
      const pinned = isPinnedPost(after)
      if (own.flags === undefined && isPinnedPost(before) !== pinned && pinned !== current.pinned) patch.pinned = pinned
      if (own.appliedTags === undefined && !sameSet(before.appliedTags, after.appliedTags)) {
        // The tag the bridge gave a post Harmony holds untagged is Discord's while it stays on.
        const given = this.fallbacks.get(harmonyThreadId)
        const chosen = given && before.appliedTags.includes(given) ? after.appliedTags.filter(id => id !== given) : after.appliedTags
        const tags = toHarmonyTags(chosen, discord.availableTags, forum, current.applied_tags)
        if (!sameSet(tags, current.applied_tags)) patch.applied_tags = tags
      }
    }
    if (Object.keys(patch).length === 0) return

    let sent = patch
    let updated: HarmonyThread | null
    try {
      updated = await this.deps.harmony.updateThread(harmonyThreadId, sent)
    } catch (error) {
      if (sent.name === undefined || !isAutomodBlocked(error)) throw error
      // Harmony's AutoMod refuses the title alone; the rest of the same Discord edit goes.
      this.warnOnce(`title:${after.id}`, `Harmony AutoMod refused the Discord title of post ${after.id}; Harmony keeps its own`)
      sent = { ...patch }
      delete sent.name
      if (Object.keys(sent).length === 0) return
      updated = await this.deps.harmony.updateThread(harmonyThreadId, sent)
    }
    if (!updated) {
      this.deps.log.debug(`Harmony thread ${harmonyThreadId} not updated: it is gone`)
      return
    }
    this.noteHarmonyThread(updated)
    this.deps.log.info(`Discord post ${after.id} → Harmony thread ${harmonyThreadId}: ${Object.keys(sent).join(', ')}`)
  }

  /**
   * Harmony's thread changed (THREAD_UPDATE): the Discord post takes its title, lock, close, pin and
   * tags where they differ from the state the bridge's edits left it in (viewOf). `discord` is the
   * forum; null for a Discord text channel's thread. `keepName`: the post's Discord owner opted
   * out; the Discord title changes only for a rename seen on Harmony. Harmony's
   * PLACEHOLDER_THREAD_NAME never reaches Discord. `managesThreads`: the bot holds Manage Threads in
   * the Discord forum.
   */
  async onHarmonyThreadUpdate(
    thread: HarmonyThread,
    post: DiscordPostLike,
    discord: DiscordForumLike | null,
    opts: { keepName?: boolean; managesThreads?: boolean } = {},
  ): Promise<void> {
    const seen = this.posts.get(thread.id)
    this.noteHarmonyThread(thread)
    const forum = discord ? await this.harmonyForum(thread.channel_id) : null
    const view = this.viewOf(post)
    const others: DiscordPostEdit = {}
    const name = threadName(thread.name)
    const renamed = !opts.keepName || (!!seen && seen.name !== thread.name)
    if (thread.name && thread.name !== PLACEHOLDER_THREAD_NAME && renamed && name !== view.name) others.name = name
    if (!!thread.locked !== view.locked) others.locked = !!thread.locked
    let pinning = false
    if (discord) {
      if (typeof thread.pinned === 'boolean' && thread.pinned !== ((view.bits & ChannelFlags.Pinned) !== 0)) {
        others.flags = thread.pinned ? view.bits | ChannelFlags.Pinned : view.bits & ~ChannelFlags.Pinned
        pinning = thread.pinned
      }
      if (forum && Array.isArray(thread.applied_tags)) {
        let tags = toDiscordTags(thread.applied_tags, forum, discord.availableTags, view.appliedTags)
        // A post Harmony holds untagged keeps the tag the bridge gave it in a forum that requires one.
        const given = this.fallbacks.get(thread.id)
        if (tags.length > 0) this.fallbacks.delete(thread.id)
        else if (given && requiresTag(discord) && sameList(view.appliedTags, [given])) tags = [given]
        if (!sameList(tags, view.appliedTags)) others.appliedTags = tags
      }
    }
    // Harmony's inactivity close stays on Harmony; Discord runs its own timer.
    const archive = !!thread.archived !== view.archived && !(thread.archived && thread.auto_archived) ? !!thread.archived : undefined
    if (Object.keys(others).length === 0 && archive === undefined) return

    const send = async (fields: DiscordPostEdit) => {
      // Discord edits an archived thread only while reopening it.
      if (view.archived && Object.keys(fields).length > 0) {
        await this.editPost(post, { ...fields, archived: false })
        if (archive !== false) await this.editPost(post, { archived: true })
      } else {
        await this.editPost(post, { ...fields, ...(archive !== undefined ? { archived: archive } : {}) })
      }
    }
    try {
      if (pinning && discord) await this.unpinOthers(discord, post.id)
      await send(others).catch(async error => {
        if (!discord || others.appliedTags?.length !== 0 || discordCode(error) !== DISCORD_TAG_REQUIRED) throw error
        // Discord refuses a post of this forum without a tag: it gets one Harmony did not remove.
        const fallback = fallbackTag(discord.availableTags.filter(t => !view.appliedTags.includes(t.id)), !!opts.managesThreads)
        if (fallback) {
          others.appliedTags = [fallback]
          this.fallbacks.set(thread.id, fallback)
        } else {
          delete others.appliedTags
          this.warnOnce(`tagless:${post.id}`, `Discord post ${post.id} keeps its tags: its forum requires a tag and has no other the bot may apply`)
        }
        if (Object.keys(others).length > 0 || archive !== undefined) await send(others)
      })
      this.deps.log.info(`Harmony thread ${thread.id} → Discord post ${post.id}: ${[...Object.keys(others), ...(archive !== undefined ? ['archived'] : [])].join(', ')}`)
    } catch (error) {
      this.warnOnce(`post:${discord?.id ?? post.id}`, `Discord post ${post.id} not updated (${errorText(error)}). The bot needs Manage Threads there.`)
    }
  }

  /** A forum pins one post: the one pinned before is unpinned first. */
  private async unpinOthers(discord: DiscordForumLike, keep: string) {
    const active = await discord.threads?.fetchActive?.().catch(() => null)
    if (!active) return
    for (const other of active.threads.values()) {
      if (other.id === keep || !isPinnedPost(other)) continue
      const bits = other.flags?.bitfield ?? ChannelFlags.Pinned
      await this.editPost(other, { flags: bits & ~ChannelFlags.Pinned }).catch(() => {})
    }
  }
}
