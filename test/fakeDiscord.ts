import { EventEmitter } from 'events'
import { vi } from 'vitest'
import { ChannelFlags, Collection, Events, PermissionFlagsBits, type ClientOptions } from 'discord.js'

/** discord.js Client stand-in: the members BridgeRuntime and SharedDiscordClient touch. */
export class FakeDiscordClient extends EventEmitter {
  rest = Object.assign(new EventEmitter(), {
    put: vi.fn(async (_route: string, _body: unknown) => []),
    get: vi.fn(async (_route: string): Promise<unknown> => ({ items: [] })),
    post: vi.fn(async (_route: string, _opts?: unknown): Promise<unknown> => ({})),
    delete: vi.fn(async (_route: string): Promise<unknown> => undefined),
  })
  user: any = { id: 'bot-user', tag: 'bot#0001', username: 'bot', displayAvatarURL: () => null }
  application = { id: 'app-1' }
  guilds = {
    cache: new Map<string, any>(),
    fetch: vi.fn(async (id: string) => {
      const guild = this.guilds.cache.get(id)
      if (!guild) throw new Error(`Unknown guild ${id}`)
      return guild
    }),
  }
  channels = {
    cache: new Map<string, any>(),
    fetch: vi.fn(async (id: string) => this.channels.cache.get(id) ?? null),
  }
  login = vi.fn(async (_token: string) => 'token')
  destroy = vi.fn(async () => {})

  constructor(readonly options: ClientOptions) {
    super()
  }

  intents(): number[] {
    return this.options.intents as number[]
  }

  /** Adds a guild with text channels the bot can fully use. */
  addGuild(id: string, channelIds: string[] = []) {
    const me = { id: 'bot-user' }
    const channels = new Map<string, any>()
    for (const [i, channelId] of channelIds.entries()) {
      const channel = {
        id: channelId,
        name: `ch-${channelId}`,
        type: 0,
        guildId: id,
        parentId: null,
        rawPosition: i,
        isThread: () => false,
        permissionsFor: () => ({ has: (flag: bigint) => flag === PermissionFlagsBits.ViewChannel || flag === PermissionFlagsBits.SendMessages || flag === PermissionFlagsBits.ManageWebhooks }),
      }
      channels.set(channelId, channel)
      this.channels.cache.set(channelId, channel)
    }
    const guild = {
      id,
      name: `guild-${id}`,
      iconURL: () => null,
      members: { me, fetch: vi.fn(async () => new Collection()) },
      channels: { cache: channels },
      leave: vi.fn(async () => { this.guilds.cache.delete(id) }),
    }
    this.guilds.cache.set(id, guild)
    return guild
  }

  /** Emits ClientReady as discord.js does after login. */
  ready() {
    this.emit(Events.ClientReady, this)
  }
}

export function fakeMember(guildId: string, id: string, username = `user-${id}`) {
  return {
    id,
    guild: { id: guildId },
    displayName: username,
    avatar: null,
    displayAvatarURL: () => `https://cdn.example/${id}.png`,
    joinedAt: null,
    presence: null,
    user: {
      id,
      username,
      bot: false,
      avatar: null,
      banner: null,
      hexAccentColor: null,
      createdAt: new Date(0),
      bannerURL: () => null,
      displayAvatarURL: () => `https://cdn.example/${id}.png`,
    },
    roles: { cache: new Collection<string, any>() },
  }
}

/** discord.js Presence-shaped object. */
export function fakePresence(
  guildId: string,
  userId: string,
  status: string,
  activities: Array<{ type: number; name?: string; state?: string | null; emoji?: { name: string } | null }> = [],
) {
  return { guild: { id: guildId }, userId, status, activities }
}

/** /applications/@me body with the given flags. */
export function appResponse(flags: number) {
  return () => Response.json({ id: 'app-1', name: 'Bot', flags, bot: { id: 'bot-user', username: 'bot', avatar: null } })
}

/** Discord REST error as discord.js throws it. */
export function discordError(code: number, message = `Discord error ${code}`, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

export function fakeWebhook(id = 'wh-1') {
  let n = 0
  return {
    id,
    name: 'Harmony Bridge',
    token: 'wt',
    send: vi.fn(async (_payload: any): Promise<any> => ({ id: `${id}-msg-${++n}` })),
    editMessage: vi.fn(async (_id: string, _payload: any) => ({})),
    deleteMessage: vi.fn(async (_id: string) => {}),
  }
}

/**
 * Guild text channel with the members BridgeRuntime posts through: webhooks,
 * bot sends, message fetch/edit/delete. `perms` are the bot's permissions.
 */
export function fakeTextChannel(
  client: FakeDiscordClient,
  guildId: string,
  channelId: string,
  opts: { perms?: bigint[]; premiumTier?: number; webhook?: ReturnType<typeof fakeWebhook> | null } = {},
) {
  const perms = opts.perms ?? [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ManageWebhooks,
    PermissionFlagsBits.AttachFiles,
  ]
  let n = 0
  const webhooks: any[] = opts.webhook === null ? [] : [opts.webhook ?? fakeWebhook()]
  const created: any[] = []
  const reactions: string[] = []
  const channel: any = {
    id: channelId,
    name: `ch-${channelId}`,
    type: 0,
    guildId,
    parentId: null,
    rawPosition: 0,
    client,
    guild: { id: guildId, premiumTier: opts.premiumTier ?? 0, emojis: { cache: new Collection<string, any>() } },
    isTextBased: () => true,
    isThread: () => false,
    permissionsFor: () => ({ has: (flag: bigint) => perms.includes(flag) }),
    webhooks,
    created,
    reactions,
    fetchWebhooks: vi.fn(async () => new Collection(webhooks.map(w => [w.id, w]))),
    createWebhook: vi.fn(async () => {
      const w = fakeWebhook(`wh-new-${created.length + 1}`)
      created.push(w)
      webhooks.length = 0
      webhooks.push(w)
      return w
    }),
    send: vi.fn(async (_payload: any): Promise<any> => ({ id: `bot-msg-${++n}` })),
    messages: {
      fetch: vi.fn(async (id: string) => ({
        id,
        webhookId: null,
        author: { id: 'someone', bot: false, username: 'someone' },
        react: vi.fn(async (emoji: string) => { reactions.push(emoji) }),
        reactions: { cache: new Collection() },
        hasThread: false,
        thread: null,
        // A thread started from a message takes the message's id.
        startThread: vi.fn(async ({ name }: { name: string }) => fakeThread(client, channel, id, { name })),
      })),
      edit: vi.fn(async () => ({})),
      delete: vi.fn(async (_id: string) => {}),
    },
    threads: {
      fetch: vi.fn(async (id: string) => client.channels.cache.get(id) ?? null),
      // A thread started from a message takes the message's id.
      create: vi.fn(async ({ name, startMessage }: { name: string; startMessage?: string }) =>
        fakeThread(client, channel, startMessage ?? `thread-${++n}`, { name, ownerId: client.user?.id })),
    },
  }
  client.channels.cache.set(channelId, channel)
  return channel
}

/** A public thread under `parent`, cached on the client like discord.js threads. */
export function fakeThread(
  client: FakeDiscordClient,
  parent: any,
  id: string,
  opts: { name?: string; ownerId?: string | null; archived?: boolean; locked?: boolean } = {},
) {
  let n = 0
  const thread: any = {
    id,
    name: opts.name ?? `thread ${id}`,
    type: 11,
    guildId: parent.guildId,
    parentId: parent.id,
    parent,
    ownerId: opts.ownerId ?? 'someone',
    archived: opts.archived ?? false,
    locked: opts.locked ?? false,
    client,
    guild: parent.guild,
    isTextBased: () => true,
    isThread: () => true,
    send: vi.fn(async (_payload: any): Promise<any> => ({ id: `${id}-bot-msg-${++n}` })),
    setArchived: vi.fn(async (archived: boolean) => { thread.archived = archived }),
    delete: vi.fn(async () => { client.channels.cache.delete(id) }),
    messages: {
      fetch: vi.fn(async (mid: string) => ({ id: mid, webhookId: 'wh', author: { id: 'someone', bot: false, username: 'someone' } })),
      edit: vi.fn(async () => ({})),
      delete: vi.fn(async (_id: string) => {}),
    },
  }
  client.channels.cache.set(id, thread)
  return thread
}

/** A tag of a fake Discord forum. */
export interface FakeForumTag {
  id: string
  name: string
  moderated?: boolean
  emoji?: { id: string | null; name: string | null } | null
}

/**
 * A Discord forum (GUILD_FORUM): webhooks, tags and posts, no messages of its own. A webhook
 * send with `threadName` opens a post whose id is the message's, owned by the webhook.
 */
export function fakeForumChannel(
  client: FakeDiscordClient,
  guildId: string,
  channelId: string,
  opts: { perms?: bigint[]; webhook?: ReturnType<typeof fakeWebhook> | null; tags?: FakeForumTag[]; flags?: number } = {},
) {
  const perms = opts.perms ?? [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ManageWebhooks,
    PermissionFlagsBits.AttachFiles,
  ]
  const flags = opts.flags ?? 0
  // Discord refuses a post without tags in a forum with REQUIRE_TAG: 40067.
  const tagRequired = (appliedTags: string[] | undefined) => (flags & ChannelFlags.RequireTag) !== 0 && !appliedTags?.length
  const refusal = () => discordError(40067, 'A tag is required to create a forum post in this channel')
  let n = 0
  const channel: any = {
    id: channelId,
    name: `forum-${channelId}`,
    type: 15,
    flags: { has: (bit: number) => (flags & bit) === bit, bitfield: flags },
    guildId,
    parentId: null,
    rawPosition: 0,
    client,
    guild: { id: guildId, premiumTier: 0, emojis: { cache: new Collection<string, any>() } },
    isTextBased: () => false,
    isThread: () => false,
    permissionsFor: () => ({ has: (flag: bigint) => perms.includes(flag) }),
    availableTags: (opts.tags ?? []).map(t => ({ moderated: false, emoji: null, ...t })),
    setAvailableTags: vi.fn(async (tags: any[]) => {
      channel.availableTags = tags.map(t => ({
        id: t.id ?? `dtag-${String(t.name).toLowerCase()}`,
        name: t.name,
        moderated: !!t.moderated,
        emoji: t.emoji ?? null,
      }))
      return channel
    }),
    threads: {
      fetch: vi.fn(async (id: string) => client.channels.cache.get(id) ?? null),
      fetchActive: vi.fn(async () => ({
        threads: new Collection([...client.channels.cache.values()]
          .filter((c: any) => c.parentId === channelId && !c.archived)
          .map((c: any) => [c.id, c])),
      })),
      create: vi.fn(async ({ name, appliedTags }: { name: string; appliedTags?: string[] }) => {
        if (tagRequired(appliedTags)) throw refusal()
        return fakePost(client, channel, `post-${++n}`, { name, appliedTags, ownerId: client.user?.id })
      }),
    },
  }
  const opened = (hook: ReturnType<typeof fakeWebhook>) => {
    const send = hook.send
    hook.send = vi.fn(async (payload: any) => {
      if (payload?.threadName && tagRequired(payload.appliedTags)) throw refusal()
      const sent = await send(payload)
      if (payload?.threadName) {
        fakePost(client, channel, sent.id, { name: payload.threadName, appliedTags: payload.appliedTags ?? [], ownerId: hook.id })
        return { ...sent, channelId: sent.id }
      }
      return sent
    })
    return hook
  }
  const webhooks: any[] = opts.webhook === null ? [] : [opened(opts.webhook ?? fakeWebhook())]
  channel.webhooks = webhooks
  channel.fetchWebhooks = vi.fn(async () => new Collection(webhooks.map(w => [w.id, w])))
  channel.createWebhook = vi.fn(async () => {
    const w = opened(fakeWebhook(`wh-new-${++n}`))
    webhooks.length = 0
    webhooks.push(w)
    return w
  })
  client.channels.cache.set(channelId, channel)
  return channel
}

/** A post of a fake Discord forum: a public thread with tags, pin flag and edit(). */
export function fakePost(
  client: FakeDiscordClient,
  forum: any,
  id: string,
  opts: { name?: string; ownerId?: string | null; archived?: boolean; locked?: boolean; appliedTags?: string[]; pinned?: boolean } = {},
) {
  const post = fakeThread(client, forum, id, opts)
  let bits = opts.pinned ? 2 : 0
  post.appliedTags = [...(opts.appliedTags ?? [])]
  post.flags = { has: (bit: number) => (bits & bit) === bit, get bitfield() { return bits } }
  post.edit = vi.fn(async (o: any) => {
    if (o.name !== undefined) post.name = o.name
    if (o.archived !== undefined) post.archived = o.archived
    if (o.locked !== undefined) post.locked = o.locked
    if (o.appliedTags !== undefined) post.appliedTags = [...o.appliedTags]
    if (o.flags !== undefined) bits = o.flags
    return post
  })
  return post
}

/** A copy of a post's mirrored fields, as discord.js hands the old thread to ThreadUpdate. */
export function postSnapshot(post: any) {
  const bits = post.flags.bitfield
  return {
    ...post,
    appliedTags: [...post.appliedTags],
    flags: { has: (bit: number) => (bits & bit) === bit, bitfield: bits },
  }
}
