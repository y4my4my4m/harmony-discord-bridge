import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ChannelFlags, Collection, Events, MessageType, PermissionFlagsBits } from 'discord.js'
import { BridgeRuntime } from '../src/runtime/BridgeRuntime.js'
import { V2Directory } from '../src/v2/V2Directory.js'
import { APPLICATION_FLAGS } from '../src/runtime/discordConnection.js'
import { Logger } from '../src/log.js'
import type { PairWriter } from '../src/runtime/PairDirectory.js'
import { HarmonyHttpError, type HarmonyForum, type HarmonyForumTag, type HarmonyThread } from '../src/HarmonyClient.js'
import {
  FakeDiscordClient,
  appResponse,
  discordError,
  fakeForumChannel,
  fakePost,
  fakeTextChannel,
  fakeWebhook,
  postSnapshot,
} from './fakeDiscord.js'

// Forum pairs (Harmony 1.9.10 gateway, capability bridge_forums): Discord GUILD_FORUM
// 2001 ↔ Harmony forum h2. Also Discord text 1001 ↔ Harmony text h1, and Discord text 3001 ↔
// Harmony forum h3.

const ALL = APPLICATION_FLAGS.GATEWAY_MESSAGE_CONTENT | APPLICATION_FLAGS.GATEWAY_GUILD_MEMBERS | APPLICATION_FLAGS.GATEWAY_PRESENCE
const writer: PairWriter = { link: async () => {}, linkMany: async () => [], unlink: async () => false }

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-forums-'))
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const tag = (id: string, name: string, over: Partial<HarmonyForumTag> = {}): HarmonyForumTag => ({
  id, name, emoji: null, emoji_id: null, moderated: false, position: 0, ...over,
})

const thread = (over: Partial<HarmonyThread> = {}): HarmonyThread => ({
  id: 'ht-1', channel_id: 'h2', parent_message_id: 'hn-1', name: 'Release plan',
  archived: false, locked: false, discord_thread_id: null, applied_tags: [], pinned: false, ...over,
})

/** Harmony's forums as the gateway holds them; tag writes change them. */
function harmonyForums(initial: Record<string, HarmonyForumTag[]>) {
  const forums = new Map<string, HarmonyForum>(
    Object.entries(initial).map(([id, tags]) => [id, { channel_id: id, require_tag: false, tags }]),
  )
  return {
    forums,
    get: async (channelId: string) => {
      const f = forums.get(channelId)
      return f ? structuredClone(f) : null
    },
    create: async (channelId: string, t: { name: string; emoji?: string | null; moderated?: boolean }) => {
      const made = tag(`ht-${t.name.toLowerCase()}`, t.name, { emoji: t.emoji ?? null, moderated: !!t.moderated })
      forums.get(channelId)!.tags.push(made)
      return made
    },
    update: async (channelId: string, id: string, patch: Partial<HarmonyForumTag>) => {
      const t = forums.get(channelId)!.tags.find(x => x.id === id)!
      Object.assign(t, patch)
      return t
    },
    remove: async (channelId: string, id: string) => {
      const f = forums.get(channelId)!
      f.tags = f.tags.filter(x => x.id !== id)
    },
  }
}

async function setup(opts: {
  harmonyTags?: HarmonyForumTag[]
  discordTags?: Array<{ id: string; name: string; moderated?: boolean }>
  h2IsForum?: boolean
  webhook?: ReturnType<typeof fakeWebhook> | null
  capabilities?: string[]
  /** The Discord forum's channel flags. */
  forumFlags?: number
  /** The bot's permissions in the Discord forum. */
  forumPerms?: bigint[]
} = {}) {
  const clients: FakeDiscordClient[] = []
  const fetchImpl = vi.fn(async (url: string | URL) => {
    const u = String(url)
    if (u.endsWith('/applications/@me')) return appResponse(ALL)()
    if (u.includes('/members')) return Response.json([])
    return new Response('not found', { status: 404 })
  })
  const log = new Logger('debug', '', true)
  const runtime = new BridgeRuntime({
    mode: 'v2',
    directory: new V2Directory({
      bridge_id: 'b', server_id: 's', mode: 'self', discord_guild_id: 'g1',
      settings: { sync_member_list: true },
      pairs: [
        { discord_channel_id: '1001', harmony_channel_id: 'h1', harmony_channel_name: 'general', direction: 'both' },
        { discord_channel_id: '2001', harmony_channel_id: 'h2', harmony_channel_name: 'help', direction: 'both' },
        { discord_channel_id: '3001', harmony_channel_id: 'h3', harmony_channel_name: 'ideas', direction: 'both' },
      ],
      harmony_channels: [],
    }),
    writer,
    discordToken: 'dtok',
    harmony: { token: 'htok', gatewayUrl: 'ws://127.0.0.1:9/gateway', apiUrl: 'http://127.0.0.1:9', baseUrl: 'https://h.example' },
    permissionStorePath: join(dir, 'permission-sync.yml'),
    log,
    fetchImpl,
    media: { maxUploadBytes: 8 * 1024 * 1024, mediaOrigin: null },
    appEmojiDir: null,
    createDiscordClient: (options) => {
      const c = new FakeDiscordClient(options)
      c.addGuild('g1', [])
      clients.push(c)
      return c as any
    },
  })
  const store = harmonyForums({
    ...(opts.h2IsForum === false ? {} : { h2: opts.harmonyTags ?? [tag('ht-bug', 'bug'), tag('ht-idea', 'Idea')] }),
    h3: [],
  })
  const h = runtime.harmony
  let created = 0
  const spies = {
    sendMessage: vi.spyOn(h, 'sendMessage').mockImplementation(async () => ({ id: `hm-${Math.random().toString(36).slice(2, 8)}` })),
    merge: vi.spyOn(h, 'mergeMessageMetadata').mockResolvedValue(undefined),
    getMessage: vi.spyOn(h, 'getMessage').mockResolvedValue(null),
    lookupMessage: vi.spyOn(h, 'lookupMessageByDiscordId').mockResolvedValue(null),
    loadRecent: vi.spyOn(h, 'loadRecentMessages').mockResolvedValue([]),
    getEmojis: vi.spyOn(h, 'getEmojis').mockResolvedValue([]),
    createThread: vi.spyOn(h, 'createThread').mockImplementation(async (channelId, name, o) =>
      thread({ id: `ht-new-${++created}`, channel_id: channelId, name, discord_thread_id: o?.discordThreadId ?? null, applied_tags: o?.appliedTags ?? [] })),
    lookupThread: vi.spyOn(h, 'lookupThreadByDiscordId').mockResolvedValue(null),
    getThread: vi.spyOn(h, 'getThread').mockResolvedValue(thread()),
    pairThread: vi.spyOn(h, 'pairThread').mockImplementation(async (_id, discordId) => discordId),
    updateThread: vi.spyOn(h, 'updateThread').mockImplementation(async (id, patch) => thread({ id, ...patch })),
    getForum: vi.spyOn(h, 'getForum').mockImplementation(store.get),
    createForumTag: vi.spyOn(h, 'createForumTag').mockImplementation(store.create),
    updateForumTag: vi.spyOn(h, 'updateForumTag').mockImplementation(store.update),
    deleteForumTag: vi.spyOn(h, 'deleteForumTag').mockImplementation(store.remove),
    op6: vi.spyOn(h, 'registerBridgeData').mockReturnValue(true),
  }
  ;(h as any).setCapabilities(opts.capabilities ?? ['bridge_forums'])
  await runtime.connectDiscord()
  const client = clients[0]
  const webhook = opts.webhook === undefined ? fakeWebhook() : opts.webhook
  const forum = fakeForumChannel(client, 'g1', '2001', {
    webhook,
    tags: opts.discordTags ?? [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-question', name: 'Question' }],
    flags: opts.forumFlags,
    perms: opts.forumPerms,
  })
  const text = fakeTextChannel(client, 'g1', '1001', { webhook: fakeWebhook('wh-text') })
  const textToForum = fakeTextChannel(client, 'g1', '3001', { webhook: fakeWebhook('wh-ideas') })
  client.ready()
  await vi.advanceTimersByTimeAsync(0)
  return { runtime, client, forum, text, textToForum, webhook: forum.webhooks[0], h: spies, store, rt: runtime as any }
}

/** Settles handlers the runtime starts without awaiting them. */
async function flush() {
  for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(0)
}

/** Both sides up: forum pairs reconcile their tag lists. */
async function harmonyUp(runtime: BridgeRuntime) {
  runtime.harmony.emit('ready', { bot: { id: 'hb', username: 'bridge' } })
  await flush()
}

function discordMessage(over: Record<string, any> = {}) {
  return {
    id: 'dm-1',
    channelId: '2001',
    guildId: 'g1',
    partial: false,
    type: MessageType.Default,
    author: { id: 'du-1', bot: false, username: 'dana', discriminator: '0', globalName: null, displayAvatarURL: () => 'https://cdn.example/d.png' },
    member: { displayName: 'Dana', displayAvatarURL: () => 'https://cdn.example/m.png' },
    content: 'hi',
    attachments: new Collection(),
    stickers: new Collection(),
    embeds: [],
    mentions: { users: new Collection(), roles: new Collection(), channels: new Collection(), repliedUser: null },
    reference: null,
    messageSnapshots: new Collection(),
    flags: { has: () => false },
    guild: null,
    ...over,
  }
}

function harmonyMessage(over: Record<string, any> = {}) {
  const text = over.content ?? 'hello'
  return {
    id: 'hm-1',
    channel_id: 'h2',
    thread_id: null,
    author: { id: 'hu-1', username: 'alice', display_name: 'Alice', nickname: null, avatar: null },
    content: text,
    content_raw: [{ type: 'text', text }],
    metadata: {},
    ...over,
  }
}

describe('forum tag lists', () => {
  it('reconcile both ways by name once both sides are up; a shared name takes Harmony moderation', async () => {
    const { runtime, forum, h, store } = await setup({
      harmonyTags: [tag('ht-bug', 'bug', { moderated: true }), tag('ht-idea', 'Idea', { emoji: '💡' })],
      discordTags: [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-question', name: 'Question', moderated: true }],
    })
    await harmonyUp(runtime)

    expect(forum.setAvailableTags).toHaveBeenCalledTimes(1)
    expect(forum.availableTags.map((t: any) => [t.name, t.moderated, t.emoji?.name ?? null])).toEqual([
      ['Bug', true, null], ['Question', true, null], ['Idea', false, '💡'],
    ])
    expect(h.createForumTag).toHaveBeenCalledWith('h2', { name: 'Question', emoji: null, moderated: true })
    expect(store.forums.get('h2')!.tags.map(t => t.name)).toEqual(['bug', 'Idea', 'Question'])
    // Harmony forum h3 pairs with a Discord text channel: no tag list there.
    expect(h.createForumTag).toHaveBeenCalledTimes(1)
  })

  it('a Discord tag added, renamed or removed changes the Harmony namesake', async () => {
    const { runtime, rt, forum, h, store } = await setup({
      harmonyTags: [tag('ht-bug', 'Bug'), tag('ht-question', 'Question'), tag('ht-old', 'Old')],
      discordTags: [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-question', name: 'Question' }, { id: 'dt-old', name: 'Old' }],
    })
    await harmonyUp(runtime)
    h.createForumTag.mockClear()

    const before = forum.availableTags.map((t: any) => ({ ...t }))
    forum.availableTags = [
      { id: 'dt-bug', name: 'Bug', moderated: true, emoji: null },
      { id: 'dt-question', name: 'Help', moderated: false, emoji: null },
      { id: 'dt-docs', name: 'Docs', moderated: false, emoji: { id: null, name: '📄' } },
    ]
    await rt.onDiscordForumUpdate({ availableTags: before }, forum)

    expect(h.deleteForumTag).toHaveBeenCalledWith('h2', 'ht-old')
    expect(h.updateForumTag).toHaveBeenCalledWith('h2', 'ht-question', { name: 'Help' })
    expect(h.updateForumTag).toHaveBeenCalledWith('h2', 'ht-bug', { moderated: true })
    expect(h.createForumTag).toHaveBeenCalledWith('h2', { name: 'Docs', emoji: '📄', moderated: false })
    expect(store.forums.get('h2')!.tags.map(t => [t.name, t.moderated])).toEqual([['Bug', true], ['Help', false], ['Docs', false]])
  })

  it('a tag removed on Discord before the pair was first reconciled stays removed', async () => {
    const { rt, forum, h, store } = await setup({
      harmonyTags: [tag('ht-bug', 'Bug'), tag('ht-old', 'Old')],
      discordTags: [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-old', name: 'Old' }],
    })
    const before = forum.availableTags.map((t: any) => ({ ...t }))
    forum.availableTags = [{ id: 'dt-bug', name: 'Bug', moderated: false, emoji: null }]
    await rt.onDiscordForumUpdate({ availableTags: before }, forum)

    expect(h.deleteForumTag).toHaveBeenCalledWith('h2', 'ht-old')
    expect(forum.setAvailableTags).not.toHaveBeenCalled()
    expect(store.forums.get('h2')!.tags.map(t => t.name)).toEqual(['Bug'])
  })

  it('FORUM_UPDATE adds, renames, removes and moderates the Discord namesakes', async () => {
    const { runtime, forum, store } = await setup({
      harmonyTags: [tag('ht-bug', 'Bug'), tag('ht-question', 'Question')],
      discordTags: [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-question', name: 'Question' }],
    })
    await harmonyUp(runtime)
    expect(forum.setAvailableTags).not.toHaveBeenCalled()

    store.forums.set('h2', {
      channel_id: 'h2', require_tag: false,
      tags: [tag('ht-bug', 'Bug', { moderated: true }), tag('ht-howto', 'How to', { position: 1 })],
    })
    runtime.harmony.emit('forumUpdate', await store.get('h2'))
    await flush()

    expect(forum.setAvailableTags).toHaveBeenCalledTimes(1)
    expect(forum.availableTags.map((t: any) => [t.id, t.name, t.moderated])).toEqual([
      ['dt-bug', 'Bug', true], ['dtag-how to', 'How to', false],
    ])
  })

  it('a tag Harmony renamed is renamed on Discord although a read between saw the new name first', async () => {
    const { runtime, rt, forum, store } = await setup({
      harmonyTags: [tag('ht-bug', 'Bug'), tag('ht-q', 'Question')],
      discordTags: [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-q', name: 'Question' }],
    })
    await harmonyUp(runtime)
    store.forums.get('h2')!.tags[1].name = 'Help'
    // An unrelated Discord change reads Harmony's forum before FORUM_UPDATE arrives.
    const before = forum.availableTags.map((t: any) => ({ ...t }))
    forum.availableTags = forum.availableTags.map((t: any) => t.id === 'dt-bug' ? { ...t, moderated: true } : t)
    await rt.onDiscordForumUpdate({ availableTags: before }, forum)

    runtime.harmony.emit('forumUpdate', await store.get('h2'))
    await flush()

    expect(forum.availableTags.map((t: any) => [t.id, t.name])).toEqual([['dt-bug', 'Bug'], ['dt-q', 'Help']])
  })

  it('a reconcile that could not read Harmony runs again on the pair\'s next use', async () => {
    const { runtime, rt, client, forum, h } = await setup({ harmonyTags: [tag('ht-bug', 'Bug'), tag('ht-idea', 'Idea')] })
    h.getForum.mockRejectedValueOnce(new HarmonyHttpError('Bad gateway', 502))
    await harmonyUp(runtime)
    expect(forum.setAvailableTags).not.toHaveBeenCalled()

    await rt.onDiscordThreadCreate(fakePost(client, forum, 'dp-r', { appliedTags: ['dt-bug'] }))

    expect(forum.availableTags.map((t: any) => t.name)).toEqual(['Bug', 'Question', 'Idea'])
    expect(h.createThread.mock.calls[0][2]).toMatchObject({ appliedTags: ['ht-bug'] })
  })

  it('Discord tags the bot may not change are logged once, not retried in a loop', async () => {
    const { runtime, forum } = await setup({ harmonyTags: [tag('ht-new', 'New')], discordTags: [] })
    forum.setAvailableTags.mockRejectedValue(discordError(50013, 'Missing Permissions', 403))
    const warn = vi.spyOn(runtime.log, 'warn')
    await harmonyUp(runtime)
    runtime.harmony.emit('forumUpdate', { channel_id: 'h2', require_tag: false, tags: [tag('ht-new', 'New'), tag('ht-two', 'Two')] })
    await flush()
    expect(forum.setAvailableTags).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls.filter(c => String(c[0]).includes('Manage Channels'))).toHaveLength(1)
  })
})

describe('Discord forum posts → Harmony', () => {
  it('a Discord post opens a Harmony post with its tags, and its starting message goes in it', async () => {
    const { runtime, rt, client, forum, h } = await setup()
    await harmonyUp(runtime)
    const post = fakePost(client, forum, 'dp-1', { name: 'Crash on start', appliedTags: ['dt-bug', 'dt-question'] })

    await rt.onDiscordThreadCreate(post)
    await rt.onDiscordMessage(discordMessage({ id: 'dp-1', channelId: 'dp-1', channel: post, content: 'It crashes' }))
    await rt.onDiscordMessage(discordMessage({ id: 'dm-2', channelId: 'dp-1', channel: post, content: 'Same here' }))

    expect(h.createThread).toHaveBeenCalledTimes(1)
    // The starting message is inside the post: no message to hang the Harmony thread on.
    expect(h.createThread).toHaveBeenCalledWith('h2', 'Crash on start', {
      messageId: null, discordThreadId: 'dp-1', appliedTags: ['ht-bug', 'ht-question'],
    })
    expect(h.sendMessage.mock.calls.map(c => [c[0], c[4]])).toEqual([['h2', 'ht-new-1'], ['h2', 'ht-new-1']])
    expect(h.sendMessage.mock.calls[0][1]).toEqual([{ type: 'text', text: 'It crashes' }])
  })

  it('a Discord change of a post whose Harmony post is being created follows once it is there', async () => {
    const { runtime, rt, client, forum, h } = await setup()
    await harmonyUp(runtime)
    const post = fakePost(client, forum, 'dp-3', { name: 'New post', appliedTags: ['dt-bug'], ownerId: 'du-1' })
    const create = h.createThread.getMockImplementation()!
    let finish!: (failed?: Error) => void
    h.createThread.mockImplementation((...args) => new Promise((resolve, reject) => {
      finish = failed => { if (failed) reject(failed); else resolve(create(...args)) }
    }))
    h.getThread.mockResolvedValue(thread({ id: 'ht-new-1', name: 'New post', applied_tags: ['ht-bug'], discord_thread_id: 'dp-3' }))
    const change = async (over: Record<string, unknown>) => {
      const before = postSnapshot(post)
      await post.edit(over)
      return rt.onDiscordThreadUpdate(before, post)
    }

    // A creation that fails leaves nothing to change.
    let creating = rt.onDiscordThreadCreate(post)
    await flush()
    let changing = change({ locked: true })
    await flush()
    finish(new HarmonyHttpError('Bad gateway', 502))
    await Promise.all([creating, changing])
    expect(h.updateThread).not.toHaveBeenCalled()

    creating = rt.onDiscordThreadCreate(post)
    await flush()
    changing = change({ locked: false, appliedTags: ['dt-question'] })
    await flush()
    const closing = change({ archived: true })
    await flush()
    expect(h.updateThread).not.toHaveBeenCalled()
    finish()
    await Promise.all([creating, changing, closing])
    // Both bring the post as Discord holds it once the creation ends: closed.
    expect(h.updateThread.mock.calls).toEqual([
      ['ht-new-1', { applied_tags: ['ht-question'], archived: true }], ['ht-new-1', { archived: true }],
    ])
  })

  it('quick Discord changes around the creation of a Harmony post end at the newest value on both sides', async () => {
    // How many of the three changes come before the create request is built; the rest come while it runs.
    for (const early of [3, 2, 1, 0]) {
      const { runtime, rt, client, forum, h } = await setup()
      await harmonyUp(runtime)
      const post = fakePost(client, forum, 'dp-q', { name: 'First', appliedTags: ['dt-bug'], ownerId: 'du-1' })
      let looked!: () => void
      h.lookupThread.mockImplementationOnce(() => new Promise(resolve => { looked = () => resolve(null) }))
      let harmony!: HarmonyThread
      let stored!: () => void
      h.createThread.mockImplementation((channelId, name, o) => new Promise(resolve => {
        harmony = thread({ id: 'ht-q', channel_id: channelId, name, discord_thread_id: 'dp-q', applied_tags: o?.appliedTags ?? [] })
        stored = () => resolve(structuredClone(harmony))
      }))
      h.getThread.mockImplementation(async () => structuredClone(harmony))
      h.updateThread.mockImplementation(async (_id, patch) => {
        harmony = { ...harmony, ...patch }
        return structuredClone(harmony)
      })

      const running = [rt.onDiscordThreadCreate(post)]
      await flush()
      const changes = [{ name: 'Second' }, { name: 'Third' }, { appliedTags: ['dt-question'] }]
      const change = async (over: Record<string, unknown>) => {
        const before = postSnapshot(post)
        Object.assign(post, over)
        running.push(rt.onDiscordThreadUpdate(before, post))
        await flush()
      }
      for (const over of changes.slice(0, early)) await change(over)
      looked()
      await flush()
      for (const over of changes.slice(early)) await change(over)
      stored()
      await Promise.all(running)
      runtime.harmony.emit('threadUpdate', structuredClone(harmony))
      await flush()

      expect([harmony.name, harmony.applied_tags]).toEqual(['Third', ['ht-question']])
      expect([post.name, post.appliedTags]).toEqual(['Third', ['dt-question']])
    }
  })

  it('a Discord forum paired with a Harmony text channel still bridges posts, as threads without tags', async () => {
    const { runtime, rt, client, forum, h } = await setup({ h2IsForum: false })
    await harmonyUp(runtime)
    const post = fakePost(client, forum, 'dp-2', { name: 'Untagged', appliedTags: ['dt-bug'] })

    await rt.onDiscordThreadCreate(post)

    expect(h.createThread).toHaveBeenCalledWith('h2', 'Untagged', { messageId: null, discordThreadId: 'dp-2' })
    expect(h.createForumTag).not.toHaveBeenCalled()
  })

  it('a Discord message outside a thread does not reach a Harmony forum', async () => {
    const { runtime, rt, h } = await setup()
    await harmonyUp(runtime)

    await rt.onDiscordMessage(discordMessage({ id: 'dm-top', channelId: '3001', channel: { id: '3001', isThread: () => false } }))
    await rt.onDiscordMessage(discordMessage({ id: 'dm-text', channelId: '1001', content: 'in a text channel', channel: { id: '1001', isThread: () => false } }))

    expect(h.sendMessage.mock.calls.map(c => c[0])).toEqual(['h1'])
  })
})

describe('a Harmony forum on a gateway without forum routes', () => {
  it('a top-level Discord message Harmony refuses (FORUM_POST_REQUIRED) stops later ones, with one warning', async () => {
    const { runtime, rt, h } = await setup({ capabilities: [] })
    await harmonyUp(runtime)
    const warn = vi.spyOn(runtime.log, 'warn')
    h.sendMessage.mockRejectedValueOnce(new HarmonyHttpError('A forum takes messages in its posts', 400, 'FORUM_POST_REQUIRED'))
    const topLevel = (id: string, content: string) =>
      discordMessage({ id, channelId: '3001', content, channel: { id: '3001', isThread: () => false } })

    await rt.onDiscordMessage(topLevel('dm-a', 'first'))
    await rt.onDiscordMessage(topLevel('dm-b', 'second'))

    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls.filter(c => String(c[0]).includes('is a forum'))).toHaveLength(1)
  })
})

describe('Harmony forum posts → Discord', () => {
  it('the first message of a Harmony post opens the Discord post with its title and tags; later ones go in it', async () => {
    const { runtime, rt, client, webhook, h } = await setup()
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-7', applied_tags: ['ht-bug', 'ht-idea'] }))

    // The notice opens nothing: a Discord post opens with its first message.
    await rt.onHarmonyMessageCreate(harmonyMessage({
      id: 'hn-7', is_system: true, content: 'started a thread',
      metadata: { type: 'thread_created', thread_id: 'ht-7', standalone: true },
    }))
    expect(webhook.send).not.toHaveBeenCalled()

    await Promise.all([
      rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-s', thread_id: 'ht-7', content: 'Here is the plan' })),
      rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-r', thread_id: 'ht-7', content: 'Looks good' })),
    ])

    expect(webhook.send).toHaveBeenCalledTimes(2)
    expect(webhook.send.mock.calls[0][0]).toMatchObject({
      content: 'Here is the plan', username: 'Alice', threadName: 'Release plan', appliedTags: ['dt-bug', 'dtag-idea'],
    })
    expect(webhook.send.mock.calls[0][0].threadId).toBeUndefined()
    expect(webhook.send.mock.calls[1][0]).toMatchObject({ content: 'Looks good', threadId: 'wh-1-msg-1' })
    expect(h.pairThread).toHaveBeenCalledTimes(1)
    expect(h.pairThread).toHaveBeenCalledWith('ht-7', 'wh-1-msg-1')
    expect(client.channels.cache.get('wh-1-msg-1')?.appliedTags).toEqual(['dt-bug', 'dtag-idea'])
  })

  it('the post the bridge opened is not bridged back when Discord announces it', async () => {
    const { runtime, rt, client, h } = await setup()
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-8' }))

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-8', thread_id: 'ht-8', content: 'Hello' }))
    // Without the pair in memory, only the owner check keeps the post from being looked up.
    ;(rt.threads as any).toHarmony.clear()
    await rt.onDiscordThreadCreate(client.channels.cache.get('wh-1-msg-1'))

    expect(h.lookupThread).not.toHaveBeenCalled()
    expect(h.createThread).not.toHaveBeenCalled()
  })

  it('a pair Harmony does not store holds in memory: the next message goes in the same post', async () => {
    const { runtime, rt, webhook, h } = await setup()
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-14' }))
    h.pairThread.mockResolvedValue(null)
    const warn = vi.spyOn(runtime.log, 'warn')

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-14a', thread_id: 'ht-14', content: 'one' }))
    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-14b', thread_id: 'ht-14', content: 'two' }))

    expect(h.pairThread).toHaveBeenCalledTimes(2)
    expect(webhook.send.mock.calls.map((c: any[]) => [c[0].threadName ?? null, c[0].threadId ?? null])).toEqual([
      ['Release plan', null], [null, 'wh-1-msg-1'],
    ])
    expect(warn.mock.calls.filter(c => String(c[0]).includes('did not store the pair'))).toHaveLength(1)
  })

  it('a lock Harmony made while the post was opening reaches the new post', async () => {
    const { runtime, rt, client, h } = await setup()
    await harmonyUp(runtime)
    h.getThread
      .mockResolvedValueOnce(thread({ id: 'ht-15' }))
      .mockResolvedValueOnce(thread({ id: 'ht-15' }))
      .mockResolvedValue(thread({ id: 'ht-15', locked: true }))

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-15', thread_id: 'ht-15', content: 'Hi' }))

    expect(client.channels.cache.get('wh-1-msg-1').locked).toBe(true)
  })

  it('a post Discord announces while the bridge is still opening it is paired with that Harmony thread', async () => {
    const { runtime, rt, client, webhook, h } = await setup()
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-9' }))
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const send = webhook.send
    webhook.send = vi.fn(async (payload: any) => { await gate; return send(payload) })

    const opening = rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-9', thread_id: 'ht-9', content: 'Hello' }))
    await vi.waitFor(() => expect(webhook.send).toHaveBeenCalled())
    // Discord's announcement names an owner the bridge does not recognise.
    const announced = rt.threads.harmonyThreadFor({ ...fakePost(client, client.channels.cache.get('2001'), 'wh-1-msg-1', { ownerId: 'unknown' }) }, 'h2')
    release()
    await opening

    expect(await announced).toBe('ht-9')
    expect(h.createThread).not.toHaveBeenCalled()
  })

  it('without a webhook the bot opens the post with the author named', async () => {
    const { runtime, rt, forum, h } = await setup({ webhook: null })
    forum.createWebhook.mockRejectedValue(discordError(50013, 'Missing Permissions', 403))
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-10', applied_tags: ['ht-bug'] }))

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-10', thread_id: 'ht-10', content: 'Bot opened' }))

    expect(forum.threads.create).toHaveBeenCalledTimes(1)
    const opts = forum.threads.create.mock.calls[0][0]
    expect(opts).toMatchObject({ name: 'Release plan', appliedTags: ['dt-bug'] })
    expect(opts.message.content).toContain('Alice')
    expect(opts.message.content).toContain('Bot opened')
    expect(h.pairThread).toHaveBeenCalledWith('ht-10', 'post-1')
  })

  it('a post locked, closed or pinned on Harmony before its first message opens so on Discord', async () => {
    const { runtime, rt, client, h } = await setup()
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-11', locked: true, pinned: true }))

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-11', thread_id: 'ht-11', content: 'Rules' }))

    const post = client.channels.cache.get('wh-1-msg-1')
    expect(post.locked).toBe(true)
    expect(post.flags.has(2)).toBe(true)
  })

  it('a Harmony message outside a post does not reach a Discord forum', async () => {
    const { runtime, rt, webhook, forum } = await setup()
    await harmonyUp(runtime)

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-top', thread_id: null, content: 'top level' }))

    expect(webhook.send).not.toHaveBeenCalled()
    expect(forum.threads.create).not.toHaveBeenCalled()
  })
})

describe('post state', () => {
  async function paired(ownerId: string | null = null) {
    const ctx = await setup()
    await harmonyUp(ctx.runtime)
    const post = fakePost(ctx.client, ctx.forum, 'dp-5', { name: 'Paired', appliedTags: ['dt-bug'], ownerId })
    ctx.rt.threads.remember('dp-5', 'ht-5')
    ctx.h.getThread.mockResolvedValue(thread({ id: 'ht-5', name: 'Paired', applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    return { ...ctx, post }
  }

  it('THREAD_UPDATE locks, pins and retags the Discord post; the post pinned before is unpinned', async () => {
    const { runtime, client, forum, post } = await paired()
    const other = fakePost(client, forum, 'dp-other', { pinned: true })

    runtime.harmony.emit('threadUpdate', thread({
      id: 'ht-5', name: 'Paired', locked: true, pinned: true, applied_tags: ['ht-idea'], discord_thread_id: 'dp-5',
    }))
    await flush()

    expect(other.edit).toHaveBeenCalledWith({ flags: 0 })
    expect(post.edit).toHaveBeenCalledTimes(1)
    expect(post.edit).toHaveBeenCalledWith({ locked: true, flags: 2, appliedTags: ['dtag-idea'] })
  })

  it('THREAD_UPDATE on a closed Discord post reopens it to edit, then closes it again', async () => {
    const { runtime, post } = await paired()
    post.archived = true

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Renamed', archived: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await vi.advanceTimersByTimeAsync(0)

    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ name: 'Renamed', archived: false }, { archived: true }])
  })

  it("THREAD_UPDATE keeps the Discord title of an opted-out member's post; a rename on Harmony reaches it", async () => {
    const { runtime, rt, post } = await paired('du-1')
    rt.optOuts.add('du-1')

    // Harmony titles the post of a member who opted out 'Thread'.
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Thread', locked: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await flush()
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Thread', locked: false, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true }, { locked: false }])
    expect(post.name).toBe('Paired')

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Release plan', locked: false, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit).toHaveBeenLastCalledWith({ name: 'Release plan' })
    expect(post.name).toBe('Release plan')
  })

  it('THREAD_UPDATE of a post whose owner did not opt out gives the Discord post its Harmony title', async () => {
    const { runtime, post } = await paired('du-2')

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Renamed on Harmony', locked: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit).toHaveBeenCalledWith({ name: 'Renamed on Harmony', locked: true })
  })

  it("Harmony's placeholder title 'Thread' never reaches Discord; the rest of the update does", async () => {
    const { runtime, post } = await paired('du-2')

    // An AutoMod-blocked Discord title, an erased member's or a departed starter's post: 'Thread' on Harmony.
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Thread', locked: true, applied_tags: ['ht-idea'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true, appliedTags: ['dtag-idea'] }])

    // Harmony's idle close of the closed Discord post, and a pin after it.
    post.archived = true
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Thread', archived: true, auto_archived: true, locked: true, applied_tags: ['ht-idea'], discord_thread_id: 'dp-5' }))
    await flush()
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Thread', archived: true, auto_archived: true, locked: true, pinned: true, applied_tags: ['ht-idea'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([
      { locked: true, appliedTags: ['dtag-idea'] }, { flags: 2, archived: false }, { archived: true },
    ])
    expect(post.name).toBe('Paired')

    // A title given on Harmony reaches Discord.
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Crash on start', archived: true, auto_archived: true, locked: true, pinned: true, applied_tags: ['ht-idea'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit.mock.calls.slice(3).map((c: any[]) => c[0])).toEqual([{ name: 'Crash on start', archived: false }, { archived: true }])
  })

  it("a Discord text channel's thread keeps its title when its Harmony post is titled 'Thread'", async () => {
    const { runtime, rt, client, textToForum } = await setup()
    await harmonyUp(runtime)
    const t = fakePost(client, textToForum, 'dt-blocked', { name: 'title with a blocked word' })
    rt.threads.remember('dt-blocked', 'ht-16')

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-16', channel_id: 'h3', name: 'Thread', locked: true, discord_thread_id: 'dt-blocked' }))
    await flush()
    expect(t.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true }])
    expect(t.name).toBe('title with a blocked word')
  })

  it("THREAD_UPDATE closed by Harmony's inactivity timer leaves the Discord post open", async () => {
    const { runtime, post } = await paired()

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Paired', archived: true, auto_archived: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit).not.toHaveBeenCalled()

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-5', name: 'Paired', archived: true, auto_archived: true, locked: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true }])
  })

  it('a Discord lock, close, pin or retag reaches Harmony; the bridge\'s own change does not come back', async () => {
    const { runtime, rt, post, h } = await paired()
    post.autoArchiveDuration = 4320

    const before = postSnapshot(post)
    await post.edit({ locked: true, archived: true, flags: 2, appliedTags: ['dt-question'] })
    post.archiveTimestamp = Date.now()
    post.createdTimestamp = Date.now() - 60_000
    await rt.onDiscordThreadUpdate(before, post)

    expect(h.updateThread).toHaveBeenCalledTimes(1)
    expect(h.updateThread).toHaveBeenCalledWith('ht-5', {
      locked: true, archived: true, pinned: true, applied_tags: ['ht-question'],
    })

    // Harmony's THREAD_UPDATE for that change: the Discord post already matches.
    runtime.harmony.emit('threadUpdate', thread({
      id: 'ht-5', name: 'Paired', locked: true, archived: true, pinned: true, applied_tags: ['ht-question'], discord_thread_id: 'dp-5',
    }))
    await flush()
    expect(post.edit).toHaveBeenCalledTimes(1)

    // Discord's echo of a change the bridge made from Harmony.
    const echoBefore = postSnapshot(post)
    await post.edit({ locked: false })
    runtime.harmony.emit('threadUpdate', thread({
      id: 'ht-5', name: 'Paired', locked: false, archived: true, pinned: true, applied_tags: ['ht-question'], discord_thread_id: 'dp-5',
    }))
    await flush()
    await rt.onDiscordThreadUpdate(echoBefore, post)
    expect(h.updateThread).toHaveBeenCalledTimes(1)
  })

  it("a Discord rename Harmony's AutoMod refuses leaves the title; the lock of the same edit still goes", async () => {
    const { runtime, rt, post, h } = await paired()
    h.updateThread.mockImplementation(async (id, patch) => {
      if (patch.name?.includes('blocked')) throw new HarmonyHttpError("Blocked by the server's AutoMod", 403, 'AUTOMOD_BLOCKED')
      return thread({ id, ...patch })
    })
    const warn = vi.spyOn(runtime.log, 'warn')
    const error = vi.spyOn(runtime.log, 'error')

    let before = postSnapshot(post)
    await post.edit({ name: 'blocked words', locked: true })
    await rt.onDiscordThreadUpdate(before, post)
    before = postSnapshot(post)
    await post.edit({ name: 'more blocked words', locked: false })
    await rt.onDiscordThreadUpdate(before, post)

    expect(h.updateThread.mock.calls).toEqual([
      ['ht-5', { name: 'blocked words', locked: true }], ['ht-5', { locked: true }],
      ['ht-5', { name: 'more blocked words', locked: false }], ['ht-5', { locked: false }],
    ])
    expect(warn.mock.calls.filter(c => String(c[0]).includes('dp-5'))).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()
  })

  it("the title Harmony kept over a Discord one its AutoMod refused stays off Discord until Harmony's changes", async () => {
    for (const together of [true, false]) {
      const { runtime, rt, post, h } = await paired()
      let harmony = thread({ id: 'ht-5', name: 'Paired', applied_tags: ['ht-bug'], discord_thread_id: 'dp-5' })
      h.updateThread.mockImplementation(async (_id, patch) => {
        if (patch.name?.includes('blocked')) throw new HarmonyHttpError("Blocked by the server's AutoMod", 403, 'AUTOMOD_BLOCKED')
        harmony = { ...harmony, ...patch }
        return structuredClone(harmony)
      })
      const harmonyUpdate = async (over: Partial<HarmonyThread> = {}) => {
        harmony = { ...harmony, ...over }
        runtime.harmony.emit('threadUpdate', structuredClone(harmony))
        await flush()
      }
      const discordChange = async (over: Record<string, unknown>) => {
        const before = postSnapshot(post)
        Object.assign(post, over)
        await rt.onDiscordThreadUpdate(before, post)
      }

      // Renamed and locked in one Discord edit, or locked on Harmony later.
      await discordChange({ name: 'blocked words', ...(together ? { locked: true } : {}) })
      await harmonyUpdate({ locked: true })
      expect([post.name, post.locked]).toEqual(['blocked words', true])
      await harmonyUpdate({ locked: false })
      expect([post.name, post.locked]).toEqual(['blocked words', false])

      // A Discord title Harmony takes, and then a rename on Harmony back to the title it had kept.
      await discordChange({ name: 'Crash on start' })
      expect(harmony.name).toBe('Crash on start')
      await harmonyUpdate({ name: 'Paired' })
      expect(post.name).toBe('Paired')

      // Renamed on Harmony after a refusal, the post takes that title.
      await discordChange({ name: 'more blocked words' })
      await harmonyUpdate({ name: 'Solved: crash' })
      expect(post.name).toBe('Solved: crash')
    }
  })

  it("a Discord post's new auto-archive duration reaches Harmony once", async () => {
    const { rt, post, h } = await paired()
    post.autoArchiveDuration = 1440

    const before = postSnapshot(post)
    post.autoArchiveDuration = 10080
    await rt.onDiscordThreadUpdate(before, post)
    expect(h.updateThread.mock.calls).toEqual([['ht-5', { auto_archive_duration: 10080 }]])

    // A duration Harmony does not take is left out.
    const odd = postSnapshot(post)
    post.autoArchiveDuration = 30
    await rt.onDiscordThreadUpdate(odd, post)
    expect(h.updateThread).toHaveBeenCalledTimes(1)
  })

  it('Discord archiving an idle post closes nothing on Harmony', async () => {
    const { rt, post, h } = await paired()
    const lastMessage = Date.parse('2026-12-01T00:00:00Z')
    post.createdTimestamp = lastMessage - 3_600_000
    post.lastMessageId = ((BigInt(lastMessage) - 1420070400000n) << 22n).toString()
    post.autoArchiveDuration = 1440

    const before = postSnapshot(post)
    post.archived = true
    post.archiveTimestamp = lastMessage + 1440 * 60_000 + 5 * 60_000
    await rt.onDiscordThreadUpdate(before, post)

    expect(h.updateThread).not.toHaveBeenCalled()
  })

  it('a tag moderated on Harmony alone is not applied from Discord', async () => {
    const ctx = await setup({
      harmonyTags: [tag('ht-bug', 'Bug'), tag('ht-staff', 'Staff pick', { moderated: true })],
      discordTags: [{ id: 'dt-bug', name: 'Bug' }, { id: 'dt-staff', name: 'Staff pick' }],
    })
    // The bot cannot moderate the Discord tag: it stays unmoderated there.
    ctx.forum.setAvailableTags.mockRejectedValue(discordError(50013, 'Missing Permissions', 403))
    await harmonyUp(ctx.runtime)
    const post = fakePost(ctx.client, ctx.forum, 'dp-6', { appliedTags: ['dt-bug'] })
    ctx.rt.threads.remember('dp-6', 'ht-6')
    ctx.h.getThread.mockResolvedValue(thread({ id: 'ht-6', applied_tags: ['ht-bug'] }))

    const before = postSnapshot(post)
    await post.edit({ appliedTags: ['dt-bug', 'dt-staff'] })
    await ctx.rt.onDiscordThreadUpdate(before, post)

    expect(ctx.h.updateThread).not.toHaveBeenCalled()
  })

  it('a thread of a Discord text channel paired with a Harmony forum follows lock and close', async () => {
    const { runtime, rt, client, textToForum, h } = await setup()
    await harmonyUp(runtime)
    const t = fakePost(client, textToForum, 'dt-text', { name: 'Idea' })
    rt.threads.remember('dt-text', 'ht-12')
    h.getThread.mockResolvedValue(thread({ id: 'ht-12', channel_id: 'h3', name: 'Idea' }))

    const before = postSnapshot(t)
    await t.edit({ locked: true })
    await rt.onDiscordThreadUpdate(before, t)
    expect(h.updateThread).toHaveBeenCalledWith('ht-12', { locked: true })

    // Text channel ↔ text channel threads are not mirrored.
    const plain = fakePost(client, client.channels.cache.get('1001'), 'dt-plain')
    rt.threads.remember('dt-plain', 'ht-13')
    const b2 = postSnapshot(plain)
    await plain.edit({ locked: true })
    await rt.onDiscordThreadUpdate(b2, plain)
    expect(h.updateThread).toHaveBeenCalledTimes(1)
  })

  it('a gateway without forums (before Harmony 1.9.10) is asked nothing about forums', async () => {
    const { runtime, rt, client, forum, webhook, h } = await setup({ capabilities: [] })
    await harmonyUp(runtime)
    expect(h.getForum).not.toHaveBeenCalled()
    expect(forum.setAvailableTags).not.toHaveBeenCalled()

    // Discord posts still become Harmony threads, without tags.
    const post = fakePost(client, forum, 'dp-old', { name: 'Old gateway', appliedTags: ['dt-bug'] })
    await rt.onDiscordThreadCreate(post)
    expect(h.createThread).toHaveBeenCalledWith('h2', 'Old gateway', { messageId: null, discordThreadId: 'dp-old' })

    // A Harmony thread still opens a Discord post with its first message.
    h.getThread.mockResolvedValue(thread({ id: 'ht-old', applied_tags: undefined, pinned: undefined }))
    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-old', thread_id: 'ht-old', content: 'Hi' }))
    expect(webhook.send.mock.calls[0][0]).toMatchObject({ threadName: 'Release plan' })
    expect(webhook.send.mock.calls[0][0].appliedTags).toBeUndefined()

    // Lock and close stay on Discord: the gateway has no thread updates.
    const before = postSnapshot(post)
    await post.edit({ locked: true })
    rt.threads.remember('dp-old', 'ht-new-1')
    await rt.onDiscordThreadUpdate(before, post)
    expect(h.updateThread).not.toHaveBeenCalled()
    expect(h.getForum).not.toHaveBeenCalled()
  })
})

describe('a Discord post discord.js holds no copy of', () => {
  // Closed before the bridge started, or swept from discord.js's cache 4 h after its close:
  // discord.js caches the post on its THREAD_UPDATE and emits no ThreadUpdate.
  async function uncached(opts: { harmony?: Partial<HarmonyThread>; post?: Record<string, any>; forumFlags?: number } = {}) {
    const ctx = await setup({ forumFlags: opts.forumFlags })
    await harmonyUp(ctx.runtime)
    const post = fakePost(ctx.client, ctx.forum, 'dp-u', { name: 'Paired', archived: true, appliedTags: ['dt-bug'], ownerId: 'du-3', ...opts.post })
    ctx.client.channels.cache.delete('dp-u')
    ctx.rt.threads.remember('dp-u', 'ht-u')
    ctx.h.getThread.mockResolvedValue(thread({
      id: 'ht-u', name: 'Paired', archived: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-u', ...opts.harmony,
    }))
    /** The gateway's THREAD_UPDATE of the post, as discord.js hands it to Events.Raw. */
    const raw = (over: { name?: string; archived?: boolean; locked?: boolean; tags?: string[] }) => {
      ctx.client.emit(Events.Raw, {
        op: 0, t: 'THREAD_UPDATE', s: 1,
        d: {
          id: 'dp-u', guild_id: 'g1', parent_id: '2001', owner_id: 'du-3', type: 11, flags: 0, last_message_id: null,
          name: over.name ?? post.name,
          applied_tags: over.tags ?? post.appliedTags,
          thread_metadata: {
            archived: over.archived ?? post.archived, locked: over.locked ?? post.locked,
            auto_archive_duration: 1440, archive_timestamp: new Date().toISOString(),
          },
        },
      })
    }
    return { ...ctx, post, raw }
  }

  it('a Discord reopen reaches Harmony', async () => {
    const { raw, h } = await uncached()

    raw({ archived: false })
    await flush()
    expect(h.updateThread.mock.calls).toEqual([['ht-u', { archived: false }]])
  })

  it('a Discord close reaches Harmony', async () => {
    const { raw, h } = await uncached({ harmony: { archived: false } })

    raw({ archived: true })
    await flush()
    expect(h.updateThread.mock.calls).toEqual([['ht-u', { archived: true }]])
  })

  it('a lock, rename and retag in the same Discord edit follow with it when the bridge saw the post before', async () => {
    // discord.js swept the post since it closed, or since the bridge fetched it for a Harmony change.
    for (const seen of ['closing', 'fetched']) {
      const { runtime, rt, client, post, raw, h } = await uncached()
      if (seen === 'closing') await rt.onDiscordThreadUpdate({ ...postSnapshot(post), archived: false }, post)
      else {
        client.channels.cache.set('dp-u', post)
        runtime.harmony.emit('threadUpdate', await h.getThread('ht-u'))
        await flush()
        client.channels.cache.delete('dp-u')
      }
      expect(post.edit).not.toHaveBeenCalled()
      expect(h.updateThread).not.toHaveBeenCalled()

      raw({ archived: false, locked: true, name: 'Crash on start', tags: ['dt-question'] })
      await flush()
      expect(h.updateThread.mock.calls).toEqual([
        ['ht-u', { name: 'Crash on start', locked: true, archived: false, applied_tags: ['ht-question'] }],
      ])
    }
  })

  it('what Harmony moderators changed on Harmony alone stays when Discord reopens the post', async () => {
    const harmony = { name: 'Solved: paired', locked: true, pinned: true, applied_tags: ['ht-bug', 'ht-idea'] }
    for (const seenBefore of [false, true]) {
      const { rt, post, raw, h } = await uncached({ harmony })
      if (seenBefore) await rt.onDiscordThreadUpdate({ ...postSnapshot(post), archived: false }, post)

      raw({ archived: false })
      await flush()
      expect(h.updateThread.mock.calls).toEqual([['ht-u', { archived: false }]])
    }
  })

  it('a Harmony lock Discord refused the bot stays when a Discord member replies to the old post', async () => {
    const { runtime, client, post, raw, h } = await uncached()
    client.channels.cache.set('dp-u', post)
    post.edit = vi.fn(async () => { throw discordError(50013, 'Missing Permissions', 403) })
    runtime.harmony.emit('threadUpdate', thread({
      id: 'ht-u', name: 'Paired', archived: true, locked: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-u',
    }))
    await flush()
    expect(post.edit).toHaveBeenCalledTimes(1)
    client.channels.cache.delete('dp-u')

    raw({ archived: false })
    await flush()
    expect(h.updateThread.mock.calls).toEqual([['ht-u', { archived: false }]])
  })

  it('a Discord unlock of a post the bridge locked reaches Harmony', async () => {
    for (const echoes of [true, false]) {
      const { runtime, client, post, raw, h } = await uncached()
      client.channels.cache.set('dp-u', post)
      runtime.harmony.emit('threadUpdate', thread({
        id: 'ht-u', name: 'Paired', archived: true, locked: true, applied_tags: ['ht-bug'], discord_thread_id: 'dp-u',
      }))
      await flush()
      expect([post.archived, post.locked]).toEqual([true, true])
      client.channels.cache.delete('dp-u')
      if (echoes) {
        raw({ archived: false, locked: true })
        raw({ archived: true, locked: true })
        await flush()
      }
      expect(h.updateThread).not.toHaveBeenCalled()

      raw({ archived: false, locked: false })
      await flush()
      expect(h.updateThread.mock.calls).toEqual([['ht-u', { locked: false, archived: false }]])
    }
  })

  it("Harmony's placeholder title and a required-tag forum's own tag are not taken as changes", async () => {
    const { raw, h } = await uncached({
      forumFlags: ChannelFlags.RequireTag,
      harmony: { name: 'Thread', applied_tags: [] },
      post: { name: 'title with a blocked word', appliedTags: ['dt-question'] },
    })

    raw({ archived: false })
    await flush()
    expect(h.updateThread.mock.calls).toEqual([['ht-u', { archived: false }]])
  })

  it("a post discord.js holds is left to its ThreadUpdate; an unpaired thread is asked for once and left", async () => {
    const { client, forum, raw, h } = await uncached()
    client.channels.cache.set('dp-u', fakePost(client, forum, 'dp-u', { name: 'Paired', archived: true }))

    raw({ archived: false })
    await flush()
    expect(h.updateThread).not.toHaveBeenCalled()

    client.emit(Events.Raw, {
      op: 0, t: 'THREAD_UPDATE', s: 2,
      d: { id: 'dp-other', guild_id: 'g1', parent_id: '2001', type: 11, name: 'Other', thread_metadata: { archived: false, locked: false } },
    })
    await flush()
    expect(h.lookupThread.mock.calls).toEqual([['h2', 'dp-other']])
    expect(h.updateThread).not.toHaveBeenCalled()
  })
})

describe("Discord's echoes of the bridge's own post edits", () => {
  const DAY = 86_400_000
  const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString()

  /**
   * A paired post, closed on both sides unless `archived` is false, whose last message is `idleMs`
   * old. Harmony answers each PATCH with a THREAD_UPDATE; Discord answers each edit with a
   * THREAD_UPDATE of the post before and after it.
   */
  async function pairedPost(idleMs: number, archived = true) {
    const ctx = await setup()
    await harmonyUp(ctx.runtime)
    const now = Date.now()
    const post = fakePost(ctx.client, ctx.forum, 'dp-c', { name: 'Release plan', archived, appliedTags: ['dt-bug'] })
    Object.assign(post, {
      autoArchiveDuration: 1440, lastMessageId: snowflake(now - idleMs), createdTimestamp: now - 4 * DAY,
      archiveTimestamp: archived ? now - 2 * DAY : null,
    })
    ctx.rt.threads.remember('dp-c', 'ht-c')
    let harmony = thread({ id: 'ht-c', archived, applied_tags: ['ht-bug'], discord_thread_id: 'dp-c', auto_archive_duration: 1440 })
    const fromHarmony: HarmonyThread[] = []
    ctx.h.getThread.mockImplementation(async () => structuredClone(harmony))
    ctx.h.updateThread.mockImplementation(async (_id, patch) => {
      harmony = { ...harmony, ...patch, ...(patch.archived === false ? { auto_archived: false } : {}) }
      fromHarmony.push(structuredClone(harmony))
      return structuredClone(harmony)
    })
    const fromDiscord: Array<[any, any]> = []
    const edit = post.edit
    post.edit = vi.fn(async (o: any) => {
      const before = postSnapshot(post)
      await edit(o)
      if (o.archived !== undefined && o.archived !== before.archived) post.archiveTimestamp = Date.now()
      fromDiscord.push([before, postSnapshot(post)])
      return post
    })
    /** A moderator's change on Harmony, as its THREAD_UPDATE reaches the bridge. */
    const harmonyChange = async (over: Partial<HarmonyThread>) => {
      harmony = { ...harmony, ...over }
      ctx.runtime.harmony.emit('threadUpdate', structuredClone(harmony))
      await flush()
    }
    /** Hands every echo to the bridge until both sides are quiet; answers the echoes still queued after `rounds`. */
    const drain = async (rounds = 6) => {
      for (let i = 0; i < rounds && (fromDiscord.length > 0 || fromHarmony.length > 0); i++) {
        while (fromDiscord.length > 0) {
          const [before, after] = fromDiscord.shift()!
          await ctx.rt.onDiscordThreadUpdate(before, after)
        }
        while (fromHarmony.length > 0) {
          ctx.runtime.harmony.emit('threadUpdate', fromHarmony.shift()!)
          await flush()
        }
      }
      return fromDiscord.length + fromHarmony.length
    }
    return { ...ctx, post, fromDiscord, harmonyChange, drain, harmonyNow: () => harmony }
  }

  it('a lock on a post closed and idle for days leaves both sides closed; Harmony is sent nothing', async () => {
    const { post, h, harmonyChange, drain, harmonyNow } = await pairedPost(3 * DAY)

    await harmonyChange({ locked: true })
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true, archived: false }, { archived: true }])

    expect(await drain()).toBe(0)
    expect(h.updateThread).not.toHaveBeenCalled()
    expect(post.edit).toHaveBeenCalledTimes(2)
    expect([post.archived, post.locked]).toEqual([true, true])
    expect([harmonyNow().archived, harmonyNow().locked]).toEqual([true, true])
  })

  it('a retag of a recently active closed post sends Harmony nothing and does not loop', async () => {
    const { post, h, harmonyChange, drain, harmonyNow } = await pairedPost(60 * 60_000)

    await harmonyChange({ applied_tags: ['ht-idea'] })
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ appliedTags: ['dtag-idea'], archived: false }, { archived: true }])

    expect(await drain()).toBe(0)
    expect(h.updateThread).not.toHaveBeenCalled()
    expect(post.edit).toHaveBeenCalledTimes(2)
    expect([post.archived, post.appliedTags]).toEqual([true, ['dtag-idea']])
    expect([harmonyNow().archived, harmonyNow().applied_tags]).toEqual([true, ['ht-idea']])
  })

  it('echoes that reach the bridge after Discord answered every edit are its own too', async () => {
    const { post, h, rt, harmonyChange, fromDiscord } = await pairedPost(60 * 60_000, false)

    await harmonyChange({ locked: true })
    await harmonyChange({ locked: false })
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true }, { locked: false }])

    // discord.js applies an edit's answer to its cache first: an echo's "before" is the cache.
    let cache = postSnapshot(post)
    for (const [, after] of fromDiscord.splice(0)) {
      await rt.onDiscordThreadUpdate(cache, after)
      cache = after
    }
    expect(h.updateThread).not.toHaveBeenCalled()
  })

  it('a Discord change after the echoes reaches Harmony', async () => {
    const { post, h, rt, harmonyChange, drain } = await pairedPost(3 * DAY)
    await harmonyChange({ locked: true })
    await drain()

    const before = postSnapshot(post)
    post.archived = false
    await rt.onDiscordThreadUpdate(before, post)
    expect(h.updateThread.mock.calls).toEqual([['ht-c', { archived: false }]])
  })

  it("an edit whose echo never came stops being the bridge's own at the post's next Discord change", async () => {
    const { post, h, rt, harmonyChange, fromDiscord } = await pairedPost(60 * 60_000, false)
    await harmonyChange({ locked: true })
    fromDiscord.length = 0

    // A Discord moderator unlocks, then locks again at once.
    let before = postSnapshot(post)
    post.locked = false
    await rt.onDiscordThreadUpdate(before, post)
    before = postSnapshot(post)
    post.locked = true
    await rt.onDiscordThreadUpdate(before, post)
    expect(h.updateThread.mock.calls).toEqual([['ht-c', { locked: false }], ['ht-c', { locked: true }]])
  })

  it('echoes that arrive long after Discord answered are the bridge\'s own: a closed post stays closed on Harmony', async () => {
    for (const idleMs of [3 * DAY, 60 * 60_000]) {
      const { post, h, harmonyChange, drain, harmonyNow } = await pairedPost(idleMs)

      await harmonyChange({ locked: true })
      expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ locked: true, archived: false }, { archived: true }])
      // Discord's gateway resumes a dead session: the echoes come 31 s and more after the edits.
      await vi.advanceTimersByTimeAsync(31_000)
      expect(await drain()).toBe(0)

      expect(h.updateThread).not.toHaveBeenCalled()
      expect([post.archived, post.locked]).toEqual([true, true])
      expect([harmonyNow().archived, harmonyNow().locked]).toEqual([true, true])
    }
  })
})

describe('Harmony changes to one post while a Discord edit of it is under way', () => {
  it('each is measured against the state the edit before it left: a quick rename and revert end on both sides', async () => {
    const { runtime, client, forum, rt, h } = await setup()
    await harmonyUp(runtime)
    const post = fakePost(client, forum, 'dp-r', { name: 'A' })
    rt.threads.remember('dp-r', 'ht-r')
    h.getThread.mockResolvedValue(thread({ id: 'ht-r', name: 'A', discord_thread_id: 'dp-r' }))
    // Discord's thread rename rate limit holds the first edit.
    let release!: () => void
    const limited = new Promise<void>(r => { release = r })
    const edit = post.edit
    post.edit = vi.fn(async (o: any) => {
      if (o.name === 'B') await limited
      return edit(o)
    })

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-r', name: 'B', discord_thread_id: 'dp-r' }))
    await flush()
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-r', name: 'A', discord_thread_id: 'dp-r' }))
    await flush()
    release()
    await flush()

    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ name: 'B' }, { name: 'A' }])
    expect(post.name).toBe('A')
  })
})

describe('a Discord forum that requires a tag', () => {
  const REQUIRE_TAG = ChannelFlags.RequireTag
  const MANAGES_THREADS = [
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageWebhooks,
    PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ManageThreads,
  ]

  it("an untagged Harmony post opens with the forum's first tag anyone may apply, and keeps it", async () => {
    const { runtime, rt, client, webhook, h } = await setup({
      harmonyTags: [tag('ht-staff', 'Staff', { moderated: true })],
      discordTags: [{ id: 'dt-staff', name: 'Staff', moderated: true }, { id: 'dt-question', name: 'Question' }],
      forumFlags: REQUIRE_TAG,
    })
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-20', applied_tags: [] }))

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-20', thread_id: 'ht-20', content: 'No tags here' }))

    expect(webhook.send).toHaveBeenCalledTimes(1)
    expect(webhook.send.mock.calls[0][0]).toMatchObject({ threadName: 'Release plan', appliedTags: ['dt-question'] })
    const post = client.channels.cache.get('wh-1-msg-1')
    expect(post.appliedTags).toEqual(['dt-question'])
    expect(post.edit).not.toHaveBeenCalled()

    // A Harmony change to the untagged post leaves its Discord tag on.
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-20', name: 'Renamed', applied_tags: [], discord_thread_id: 'wh-1-msg-1' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ name: 'Renamed' }])
    expect(post.appliedTags).toEqual(['dt-question'])
  })

  it("a Discord member's retag of a post opened with the bridge's tag gives Harmony the member's tag alone", async () => {
    const { runtime, rt, client, h } = await setup({
      harmonyTags: [tag('ht-staff', 'Staff', { moderated: true })],
      discordTags: [{ id: 'dt-staff', name: 'Staff', moderated: true }, { id: 'dt-question', name: 'Question' }, { id: 'dt-idea', name: 'Idea' }],
      forumFlags: REQUIRE_TAG,
    })
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-24', applied_tags: [] }))
    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-24', thread_id: 'ht-24', content: 'No tags here' }))
    const post = client.channels.cache.get('wh-1-msg-1')
    expect(post.appliedTags).toEqual(['dt-question'])

    const before = postSnapshot(post)
    post.appliedTags = ['dt-question', 'dt-idea']
    await rt.onDiscordThreadUpdate(before, post)
    expect(h.updateThread.mock.calls).toEqual([['ht-24', { applied_tags: ['ht-idea'] }]])

    // Tagged on Harmony, the post needs the bridge's tag no more.
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-24', applied_tags: ['ht-idea'], discord_thread_id: 'wh-1-msg-1' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ appliedTags: ['dt-idea'] }])
  })

  it('with every tag moderated, a bot that manages threads applies the first', async () => {
    const { runtime, rt, webhook, h } = await setup({
      harmonyTags: [tag('ht-staff', 'Staff', { moderated: true }), tag('ht-team', 'Team', { moderated: true })],
      discordTags: [{ id: 'dt-staff', name: 'Staff', moderated: true }, { id: 'dt-team', name: 'Team', moderated: true }],
      forumFlags: REQUIRE_TAG,
      forumPerms: MANAGES_THREADS,
    })
    await harmonyUp(runtime)
    h.getThread.mockResolvedValue(thread({ id: 'ht-23', applied_tags: [] }))

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-23', thread_id: 'ht-23', content: 'Staff only' }))

    expect(webhook.send).toHaveBeenCalledTimes(1)
    expect(webhook.send.mock.calls[0][0]).toMatchObject({ threadName: 'Release plan', appliedTags: ['dt-staff'] })
  })

  it('with no tag the bot may apply, a post is given up once: one log line, no Discord call', async () => {
    const ctx = await setup({
      harmonyTags: [tag('ht-staff', 'Staff', { moderated: true }), tag('ht-idea', 'Idea')],
      discordTags: [{ id: 'dt-staff', name: 'Staff', moderated: true }],
      forumFlags: REQUIRE_TAG,
    })
    // The bot cannot add Harmony's tags to the Discord forum.
    ctx.forum.setAvailableTags.mockRejectedValue(discordError(50013, 'Missing Permissions', 403))
    await harmonyUp(ctx.runtime)
    ctx.h.getThread.mockResolvedValue(thread({ id: 'ht-21', applied_tags: [] }))
    const warn = vi.spyOn(ctx.runtime.log, 'warn')
    const error = vi.spyOn(ctx.runtime.log, 'error')
    const posts = (id: string) => ctx.rt.onHarmonyMessageCreate(harmonyMessage({ id, thread_id: 'ht-21', content: id }))

    for (const id of ['hm-21a', 'hm-21b', 'hm-21c']) await posts(id)

    expect(ctx.webhook.send).not.toHaveBeenCalled()
    expect(ctx.forum.threads.create).not.toHaveBeenCalled()
    expect(warn.mock.calls.filter(c => String(c[0]).includes('ht-21'))).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()

    // Its tags change, still with none Discord has: one more line, still no Discord call.
    ctx.h.getThread.mockResolvedValue(thread({ id: 'ht-21', applied_tags: ['ht-idea'] }))
    await posts('hm-21d')
    await posts('hm-21e')
    expect(ctx.webhook.send).not.toHaveBeenCalled()
    expect(warn.mock.calls.filter(c => String(c[0]).includes('ht-21'))).toHaveLength(2)
  })

  /** A post tagged Resolved on both sides of a forum pair whose Discord forum requires a tag. */
  async function resolvedPost() {
    const ctx = await setup({
      harmonyTags: [tag('ht-res', 'Resolved'), tag('ht-idea', 'Idea')],
      discordTags: [{ id: 'dt-res', name: 'Resolved' }, { id: 'dt-idea', name: 'Idea' }],
      forumFlags: REQUIRE_TAG,
    })
    await harmonyUp(ctx.runtime)
    const post = fakePost(ctx.client, ctx.forum, 'dp-30', { name: 'Help', appliedTags: ['dt-res'] })
    ctx.rt.threads.remember('dp-30', 'ht-30')
    ctx.h.getThread.mockResolvedValue(thread({ id: 'ht-30', name: 'Help', applied_tags: [], discord_thread_id: 'dp-30' }))
    return { ...ctx, post }
  }

  it("a post's last tag removed on Harmony goes on Discord too, and a later Discord retag does not bring it back", async () => {
    const { runtime, rt, post, h } = await resolvedPost()

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-30', name: 'Help', applied_tags: [], discord_thread_id: 'dp-30' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([{ appliedTags: [] }])

    const before = postSnapshot(post)
    post.appliedTags = ['dt-idea']
    await rt.onDiscordThreadUpdate(before, post)
    expect(h.updateThread.mock.calls).toEqual([['ht-30', { applied_tags: ['ht-idea'] }]])
  })

  it('when Discord keeps such a post tagged, it gets a tag Harmony did not remove, and the rest of the update goes', async () => {
    const { runtime, post } = await resolvedPost()
    const edit = post.edit
    post.edit = vi.fn(async (o: any) => {
      if (o.appliedTags?.length === 0) throw discordError(40067, 'A tag is required to create a forum post in this channel')
      return edit(o)
    })

    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-30', name: 'Help', locked: true, applied_tags: [], discord_thread_id: 'dp-30' }))
    await flush()
    expect(post.edit.mock.calls.map((c: any[]) => c[0])).toEqual([
      { locked: true, appliedTags: [] }, { locked: true, appliedTags: ['dt-idea'] },
    ])
    expect([post.locked, post.appliedTags]).toEqual([true, ['dt-idea']])

    // The tag the bridge gave stays while Harmony holds the post untagged.
    runtime.harmony.emit('threadUpdate', thread({ id: 'ht-30', name: 'Help', locked: false, applied_tags: [], discord_thread_id: 'dp-30' }))
    await flush()
    expect(post.edit.mock.calls.slice(2).map((c: any[]) => c[0])).toEqual([{ locked: false }])
  })

  it('a post Discord refuses for want of a tag is not tried again until its tags change', async () => {
    const { runtime, rt, forum, webhook, h } = await setup()
    await harmonyUp(runtime)
    // The bridge reads no REQUIRE_TAG on the forum; Discord refuses all the same.
    forum.flags = { has: () => false, bitfield: 0 }
    const refused = discordError(40067, 'A tag is required to create a forum post in this channel')
    webhook.send.mockRejectedValue(refused)
    forum.threads.create.mockRejectedValue(refused)
    h.getThread.mockResolvedValue(thread({ id: 'ht-22', applied_tags: [] }))
    const warn = vi.spyOn(runtime.log, 'warn')
    const error = vi.spyOn(runtime.log, 'error')
    const posts = (id: string) => rt.onHarmonyMessageCreate(harmonyMessage({ id, thread_id: 'ht-22', content: id }))

    for (const id of ['hm-22a', 'hm-22b', 'hm-22c']) await posts(id)

    expect(webhook.send).toHaveBeenCalledTimes(1)
    expect(forum.threads.create).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls.filter(c => String(c[0]).includes('ht-22'))).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()

    // Tagged on Harmony, it is tried again.
    h.getThread.mockResolvedValue(thread({ id: 'ht-22', applied_tags: ['ht-bug'] }))
    await posts('hm-22d')
    expect(webhook.send).toHaveBeenCalledTimes(2)
    expect(webhook.send.mock.calls[1][0]).toMatchObject({ appliedTags: ['dt-bug'] })
  })
})
