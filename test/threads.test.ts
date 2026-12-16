import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ChannelType, Collection, MessageType } from 'discord.js'
import { BridgeRuntime } from '../src/runtime/BridgeRuntime.js'
import { V2Directory } from '../src/v2/V2Directory.js'
import { APPLICATION_FLAGS } from '../src/runtime/discordConnection.js'
import { Logger } from '../src/log.js'
import type { PairWriter } from '../src/runtime/PairDirectory.js'
import { HarmonyHttpError, isAutomodBlocked, type HarmonyThread } from '../src/HarmonyClient.js'
import { silentLogger } from '../src/log.js'
import { ThreadSync } from '../src/runtime/threadSync.js'
import { FakeDiscordClient, appResponse, fakeTextChannel, fakeThread, fakeWebhook } from './fakeDiscord.js'

// Threads across the bridge (bridge 2.4 with the Harmony 1.7.5 gateway thread routes; thread
// starters from bridge 2.4.1 with Harmony 1.7.6).

const ALL = APPLICATION_FLAGS.GATEWAY_MESSAGE_CONTENT | APPLICATION_FLAGS.GATEWAY_GUILD_MEMBERS | APPLICATION_FLAGS.GATEWAY_PRESENCE
const writer: PairWriter = { link: async () => {}, linkMany: async () => [], unlink: async () => false }

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-threads-'))
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const thread = (over: Partial<HarmonyThread> = {}): HarmonyThread => ({
  id: 'ht-1', channel_id: 'h1', parent_message_id: 'hm-start', name: 'Plans',
  archived: false, locked: false, discord_thread_id: null, ...over,
})

async function setup() {
  const clients: FakeDiscordClient[] = []
  const fetchImpl = vi.fn(async (url: string | URL) => {
    const u = String(url)
    if (u.endsWith('/applications/@me')) return appResponse(ALL)()
    if (u.includes('/members')) return Response.json([])
    return new Response('not found', { status: 404 })
  })
  const log = new Logger('debug', '', true)
  const webhook = fakeWebhook()
  const runtime = new BridgeRuntime({
    mode: 'v2',
    directory: new V2Directory({
      bridge_id: 'b', server_id: 's', mode: 'self', discord_guild_id: 'g1',
      settings: { sync_member_list: true },
      pairs: [{ discord_channel_id: '1001', harmony_channel_id: 'h1', harmony_channel_name: 'general', direction: 'both' }],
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
  const h = runtime.harmony
  const spies = {
    sendMessage: vi.spyOn(h, 'sendMessage').mockImplementation(async () => ({ id: `hm-${Math.random().toString(36).slice(2, 8)}` })),
    merge: vi.spyOn(h, 'mergeMessageMetadata').mockResolvedValue(undefined),
    getMessage: vi.spyOn(h, 'getMessage').mockResolvedValue(null),
    lookupMessage: vi.spyOn(h, 'lookupMessageByDiscordId').mockResolvedValue(null),
    loadRecent: vi.spyOn(h, 'loadRecentMessages').mockResolvedValue([]),
    getEmojis: vi.spyOn(h, 'getEmojis').mockResolvedValue([]),
    createThread: vi.spyOn(h, 'createThread').mockImplementation(async (channelId, name, opts) =>
      thread({ id: 'ht-new', channel_id: channelId, name, discord_thread_id: opts?.discordThreadId ?? null })),
    lookupThread: vi.spyOn(h, 'lookupThreadByDiscordId').mockResolvedValue(null),
    getThread: vi.spyOn(h, 'getThread').mockResolvedValue(thread()),
    pairThread: vi.spyOn(h, 'pairThread').mockImplementation(async (_id, discordId) => discordId),
    op6: vi.spyOn(h, 'registerBridgeData').mockReturnValue(true),
  }
  await runtime.connectDiscord()
  const client = clients[0]
  const channel = fakeTextChannel(client, 'g1', '1001', { webhook })
  client.ready()
  h.emit('ready', { bot: { id: 'hb', username: 'bridge' } })
  await vi.advanceTimersByTimeAsync(0)
  return { runtime, client, channel, webhook, h: spies, rt: runtime as any, fetchImpl }
}

function discordMessage(over: Record<string, any> = {}) {
  return {
    id: 'dm-1',
    channelId: '1001',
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
  return {
    id: 'hm-1',
    channel_id: 'h1',
    thread_id: null,
    author: { id: 'hu-1', username: 'alice', display_name: 'Alice', nickname: null, avatar: null },
    content: 'hello',
    content_raw: [{ type: 'text', text: 'hello' }],
    metadata: {},
    ...over,
  }
}

describe('Discord → Harmony threads', () => {
  it('a reply in a Discord thread started from a bridged message lands in a Harmony thread on that message', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    rt.discordToHarmonyMessages.set('dm-start', 'hm-start')
    const dThread = fakeThread(client, channel, 'dm-start', { name: 'Plans' })

    await rt.onDiscordMessage(discordMessage({ id: 'dm-in-1', channelId: 'dm-start', channel: dThread, content: 'first reply' }))
    await rt.onDiscordMessage(discordMessage({ id: 'dm-in-2', channelId: 'dm-start', channel: dThread, content: 'second reply' }))

    expect(h.lookupThread).toHaveBeenCalledWith('h1', 'dm-start')
    expect(h.createThread).toHaveBeenCalledTimes(1)
    expect(h.createThread).toHaveBeenCalledWith('h1', 'Plans', { messageId: 'hm-start', discordThreadId: 'dm-start' })
    expect(h.sendMessage.mock.calls.map(c => [c[0], c[4]])).toEqual([['h1', 'ht-new'], ['h1', 'ht-new']])
    await runtime.stop()
  })

  it('a Discord thread with no bridged starter becomes a standalone Harmony thread; a paired one is reused', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const standalone = fakeThread(client, channel, 'dt-9', { name: 'Old thread' })
    await rt.onDiscordMessage(discordMessage({ id: 'dm-a', channelId: 'dt-9', channel: standalone }))
    expect(h.createThread).toHaveBeenCalledWith('h1', 'Old thread', { messageId: null, discordThreadId: 'dt-9' })

    h.lookupThread.mockResolvedValue(thread({ id: 'ht-known', discord_thread_id: 'dt-10' }))
    const known = fakeThread(client, channel, 'dt-10')
    await rt.onDiscordMessage(discordMessage({ id: 'dm-b', channelId: 'dt-10', channel: known, content: 'in the known thread' }))
    expect(h.createThread).toHaveBeenCalledTimes(1)
    expect(h.sendMessage.mock.calls.at(-1)![4]).toBe('ht-known')
    await runtime.stop()
  })

  it('does not relay Discord thread notices as messages, and pairs a new thread at once', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    await rt.onDiscordMessage(discordMessage({ id: 'dm-notice', type: MessageType.ThreadCreated, content: 'Plans' }))
    expect(h.sendMessage).not.toHaveBeenCalled()

    await rt.onDiscordThreadCreate(fakeThread(client, channel, 'dt-new', { name: 'Fresh' }))
    expect(h.createThread).toHaveBeenCalledWith('h1', 'Fresh', { messageId: null, discordThreadId: 'dt-new' })

    // The bridge's own threads mirror Harmony threads and are paired as they are created.
    await rt.onDiscordThreadCreate(fakeThread(client, channel, 'dt-own', { ownerId: 'bot-user' }))
    expect(h.createThread).toHaveBeenCalledTimes(1)
    await runtime.stop()
  })

  it('names the Harmony notice after the member who started the Discord thread', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const dana = {
      id: 'du-7', displayName: 'Dana', displayAvatarURL: () => 'https://cdn.example/m.png', joinedAt: null,
      user: { id: 'du-7', username: 'dana', discriminator: '0', globalName: null, displayAvatarURL: () => 'https://cdn.example/d.png' },
    }
    channel.guild.members = { fetch: vi.fn(async (id: string) => { if (id === 'du-7') return dana; throw new Error('Unknown Member') }) }

    await rt.onDiscordThreadCreate(fakeThread(client, channel, 'dt-owned', { name: 'Owned', ownerId: 'du-7' }))
    expect(h.createThread).toHaveBeenLastCalledWith('h1', 'Owned', {
      messageId: null,
      discordThreadId: 'dt-owned',
      discordUser: { id: 'du-7', username: 'dana', discriminator: '0', display_name: 'Dana', avatar_url: 'https://cdn.example/m.png' },
    })

    // An owner Discord no longer knows leaves the notice under the bridge.
    await rt.onDiscordThreadCreate(fakeThread(client, channel, 'dt-gone', { name: 'Gone', ownerId: 'du-8' }))
    expect(h.createThread).toHaveBeenLastCalledWith('h1', 'Gone', { messageId: null, discordThreadId: 'dt-gone' })
    await runtime.stop()
  })

  it('tells Harmony when the thread was created and who wrote a starter message it has no copy of', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    // Started on a message of an opted-out member, which the bridge left out of Harmony.
    const onLeftOut = fakeThread(client, channel, '1500000000000000300', { name: 'Dana says hi', ownerId: 'du-9' })
    onLeftOut.createdTimestamp = Date.UTC(2026, 10, 20, 10, 0, 0)
    onLeftOut.fetchStarterMessage = vi.fn(async () => ({ id: '1500000000000000300', author: { id: 'du-dana' } }))
    await rt.onDiscordThreadCreate(onLeftOut)
    expect(h.createThread).toHaveBeenLastCalledWith('h1', 'Dana says hi', {
      messageId: null,
      discordThreadId: '1500000000000000300',
      createdAt: '2026-11-20T10:00:00.000Z',
      starterDiscordUserId: 'du-dana',
    })

    // A bridged starter names its author on Harmony; a thread from before 2022 has its id's time.
    rt.discordToHarmonyMessages.set('1500000000000000400', 'hm-400')
    const onBridged = fakeThread(client, channel, '1500000000000000400', { name: 'Plans', ownerId: 'du-9' })
    onBridged.fetchStarterMessage = vi.fn(async () => ({ id: '1500000000000000400', author: { id: 'du-erin' } }))
    await rt.onDiscordThreadCreate(onBridged)
    expect(h.createThread).toHaveBeenLastCalledWith('h1', 'Plans', {
      messageId: 'hm-400',
      discordThreadId: '1500000000000000400',
      createdAt: new Date(Number((1500000000000000400n >> 22n) + 1420070400000n)).toISOString(),
    })
    expect(onBridged.fetchStarterMessage).not.toHaveBeenCalled()
    await runtime.stop()
  })

  it("gives the Harmony thread its Discord thread's auto-archive duration", async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const week = fakeThread(client, channel, '1500000000000000500', { name: 'Week long' })
    week.autoArchiveDuration = 10080
    await rt.onDiscordThreadCreate(week)
    expect(h.createThread).toHaveBeenLastCalledWith('h1', 'Week long', expect.objectContaining({ autoArchiveDuration: 10080 }))
    await runtime.stop()
  })

  it('routes edits and reactions in a Discord thread through the parent pair', async () => {
    const { rt, runtime, client, channel } = await setup()
    const dThread = fakeThread(client, channel, 'dt-1')
    expect(rt.discordPairId('dt-1', dThread)).toBe('1001')
    expect(rt.discordPairId('dt-1')).toBe('1001')
    expect(rt.discordPairId('1001')).toBe('1001')
    await runtime.stop()
  })
})

describe('private Discord threads', () => {
  const privateThread = (client: any, channel: any, id: string) => {
    const t = fakeThread(client, channel, id, { name: 'Secret' })
    t.type = ChannelType.PrivateThread
    return t
  }

  it('relays nothing from a private thread, even one paired by older code, and logs no warning', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const warn = vi.spyOn(rt.log, 'warn')
    h.lookupThread.mockResolvedValue(thread({ id: 'ht-old', discord_thread_id: 'dp-1' }))
    rt.threads.remember('dp-1', 'ht-old')
    const t = privateThread(client, channel, 'dp-1')

    await rt.onDiscordMessage(discordMessage({ id: 'dm-p', channelId: 'dp-1', channel: t, content: 'secret' }))
    await rt.onDiscordThreadCreate(t)
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.createThread).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    await runtime.stop()
  })

  it('harmonyThreadFor answers null for a cached private thread; discordThreadFor for a private fetch', async () => {
    const { rt, runtime, client, channel } = await setup()
    const t = privateThread(client, channel, 'dp-2')
    rt.threads.remember('dp-2', 'ht-9')
    expect(await rt.threads.harmonyThreadFor(t, 'h1')).toBeNull()
    expect(await rt.threads.discordThreadFor('ht-9', 'h1', channel)).toBeNull()
    await runtime.stop()
  })
})

describe('Harmony → Discord threads', () => {
  it('a reply in a Harmony thread on a bridged message starts the Discord thread there and posts into it', async () => {
    const { rt, runtime, channel, webhook, h } = await setup()
    rt.harmonyToDiscordMessages.set('hm-start', 'dm-start')

    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-r1', thread_id: 'ht-1', content: 'in thread', content_raw: [{ type: 'text', text: 'in thread' }] }))
    await rt.onHarmonyMessageCreate(harmonyMessage({ id: 'hm-r2', thread_id: 'ht-1', content: 'again', content_raw: [{ type: 'text', text: 'again' }] }))

    const starter = await channel.messages.fetch.mock.results[0].value
    expect(starter.startThread).toHaveBeenCalledWith({ name: 'Plans' })
    expect(h.pairThread).toHaveBeenCalledTimes(1)
    expect(h.pairThread).toHaveBeenCalledWith('ht-1', 'dm-start')
    expect(webhook.send.mock.calls.map(c => c[0].threadId)).toEqual(['dm-start', 'dm-start'])
    await runtime.stop()
  })

  it('a thread started on Harmony gets its Discord thread from the notice, on a message posted as its author', async () => {
    const { rt, runtime, channel, webhook, h } = await setup()
    h.getThread.mockResolvedValue(thread({ id: 'ht-2', parent_message_id: 'hm-notice', name: 'Standalone' }))
    await rt.onHarmonyMessageCreate(harmonyMessage({
      id: 'hm-notice', is_system: true, content: 'started a thread',
      metadata: { type: 'thread_created', thread_id: 'ht-2', thread_name: 'Standalone', standalone: true },
    }))
    expect(webhook.send).toHaveBeenCalledTimes(1)
    expect(webhook.send.mock.calls[0][0]).toMatchObject({ content: '-# started a thread', username: 'Alice', allowedMentions: { parse: [] } })
    expect(channel.threads.create).toHaveBeenCalledWith({ name: 'Standalone', startMessage: 'wh-1-msg-1' })
    expect(h.pairThread).toHaveBeenCalledWith('ht-2', 'wh-1-msg-1')
    await runtime.stop()
  })

  it('without a webhook, or when Discord refuses the thread on that message, the thread is created bare', async () => {
    const { rt, runtime, channel, webhook, h } = await setup()
    const notice = (threadId: string) => harmonyMessage({
      id: `hm-notice-${threadId}`, is_system: true, content: 'started a thread',
      metadata: { type: 'thread_created', thread_id: threadId, thread_name: 'Bare', standalone: true },
    })

    h.getThread.mockResolvedValue(thread({ id: 'ht-a', parent_message_id: 'hm-notice-ht-a', name: 'Bare' }))
    channel.threads.create.mockRejectedValueOnce(new Error('Missing Permissions'))
    await rt.onHarmonyMessageCreate(notice('ht-a'))
    expect(webhook.deleteMessage).toHaveBeenCalledWith('wh-1-msg-1')
    expect(channel.threads.create).toHaveBeenLastCalledWith({ name: 'Bare', type: 11 })

    vi.spyOn(rt, 'getOrCreateWebhook').mockResolvedValue(null)
    h.getThread.mockResolvedValue(thread({ id: 'ht-b', parent_message_id: 'hm-notice-ht-b', name: 'Bare' }))
    await rt.onHarmonyMessageCreate(notice('ht-b'))
    expect(webhook.send).toHaveBeenCalledTimes(1)
    expect(channel.threads.create).toHaveBeenLastCalledWith({ name: 'Bare', type: 11 })
    expect(h.pairThread.mock.calls.map(c => c[0])).toEqual(['ht-a', 'ht-b'])
    await runtime.stop()
  })

  it('a thread another bridge process paired first keeps that pair', async () => {
    const { rt, runtime, client, channel, webhook, h } = await setup()
    fakeThread(client, channel, 'dt-standing')
    h.getThread.mockResolvedValue(thread({ id: 'ht-3', parent_message_id: 'hm-x' }))
    h.pairThread.mockResolvedValue('dt-standing')
    const found = await runtime.threads.discordThreadFor('ht-3', 'h1', channel)
    expect(found?.id).toBe('dt-standing')
    const created = client.channels.cache.get('thread-1')
    expect(created).toBeUndefined()

    // A losing thread started on a message takes that message with it.
    h.getThread.mockResolvedValue(thread({ id: 'ht-4', parent_message_id: 'hm-y' }))
    const again = await runtime.threads.discordThreadFor('ht-4', 'h1', channel, true, { username: 'Alice' })
    expect(again?.id).toBe('dt-standing')
    expect(client.channels.cache.get('wh-1-msg-1')).toBeUndefined()
    expect(webhook.deleteMessage).toHaveBeenCalledWith('wh-1-msg-1')
    await runtime.stop()
  })

  it('edits and deletes in a Harmony thread reach the Discord thread, and never create one', async () => {
    const { rt, runtime, client, channel, webhook, h } = await setup()
    fakeThread(client, channel, 'dt-5')
    h.getThread.mockResolvedValue(thread({ id: 'ht-5', discord_thread_id: 'dt-5' }))
    rt.harmonyToDiscordMessages.set('hm-e', 'dm-e')
    rt.harmonyDiscordViaWebhook.set('hm-e', true)
    await rt.onHarmonyMessageUpdate(harmonyMessage({ id: 'hm-e', thread_id: 'ht-5', content: 'edited', content_raw: [{ type: 'text', text: 'edited' }] }))
    expect(webhook.editMessage.mock.calls[0][1]).toMatchObject({ threadId: 'dt-5' })

    await rt.onHarmonyMessageDelete(harmonyMessage({ id: 'hm-e', thread_id: 'ht-5' }))
    expect(webhook.deleteMessage).toHaveBeenCalledWith('dm-e', 'dt-5')

    h.getThread.mockResolvedValue(thread({ id: 'ht-6', discord_thread_id: null }))
    rt.harmonyToDiscordMessages.set('hm-f', 'dm-f')
    await rt.onHarmonyMessageUpdate(harmonyMessage({ id: 'hm-f', thread_id: 'ht-6', content: 'x', content_raw: [{ type: 'text', text: 'x' }] }))
    expect(channel.threads.create).not.toHaveBeenCalled()
    await runtime.stop()
  })
})

describe('a Discord thread whose title Harmony AutoMod refuses', () => {
  const blocked = () => new HarmonyHttpError("Blocked by the server's AutoMod", 403, 'AUTOMOD_BLOCKED')

  it('is asked of Harmony once until the Discord thread is renamed', async () => {
    let creates = 0
    const sync = new ThreadSync({
      harmony: {
        lookupThreadByDiscordId: async () => null,
        createThread: async () => {
          creates++
          throw blocked()
        },
        getThread: async () => null,
        pairThread: async () => null,
      } as any,
      harmonyMessageFor: async () => null,
      discordMessageFor: async () => null,
      log: silentLogger,
    })
    const t: any = { id: '1300000000000000001', name: 'title AutoMod blocks', ownerId: '77', type: 11, createdTimestamp: Date.now() }
    const outcome = () => sync.harmonyThreadFor(t, 'h1').then(() => 'relayed', e => (isAutomodBlocked(e) ? 'blocked' : 'failed'))

    const outcomes: string[] = []
    for (let i = 0; i < 5; i++) outcomes.push(await outcome())
    expect(outcomes).toEqual(['blocked', 'blocked', 'blocked', 'blocked', 'blocked'])
    expect(creates).toBe(1)

    t.name = 'renamed'
    expect(await outcome()).toBe('blocked')
    expect(creates).toBe(2)
  })

  it('its messages stay on Discord after one create, each counted as blocked, none logged as an error', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const create = h.createThread.getMockImplementation()!
    h.createThread.mockRejectedValue(blocked())
    const error = vi.spyOn(rt.log, 'error')
    const t = fakeThread(client, channel, 'dt-blocked', { name: 'Blocked title', ownerId: 'du-1' })

    await rt.onDiscordThreadCreate(t)
    for (let i = 1; i <= 5; i++) {
      await rt.onDiscordMessage(discordMessage({ id: `dm-b${i}`, channelId: 'dt-blocked', channel: t, content: `reply ${i}` }))
    }
    expect(h.createThread).toHaveBeenCalledTimes(1)
    expect(h.lookupThread).toHaveBeenCalledTimes(1)
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(rt.automodBlocked).toBe(5)
    expect(error).not.toHaveBeenCalled()

    // Renamed on Discord, the thread is asked for again and its messages flow.
    h.createThread.mockImplementation(create)
    t.name = 'Better title'
    await rt.onDiscordMessage(discordMessage({ id: 'dm-b6', channelId: 'dt-blocked', channel: t, content: 'after the rename' }))
    expect(h.createThread).toHaveBeenCalledTimes(2)
    expect(h.sendMessage.mock.calls.map(c => [c[0], c[4]])).toEqual([['h1', 'ht-new']])
    await runtime.stop()
  })
})

describe('a Discord thread Harmony refuses the bridge\'s bot (403, a channel permission)', () => {
  const noThreads = () => new HarmonyHttpError('Missing permission in this channel: create_public_threads', 403)

  it('is asked of Harmony once per 10 minutes, and again when renamed', async () => {
    const calls: string[] = []
    let starterFetches = 0
    const sync = new ThreadSync({
      harmony: {
        lookupThreadByDiscordId: async () => { calls.push('lookup'); return null },
        createThread: async () => { calls.push('create'); throw noThreads() },
        getThread: async () => null,
        pairThread: async () => null,
      } as any,
      harmonyMessageFor: async () => { calls.push('message lookup'); return null },
      discordMessageFor: async () => null,
      starterMessageAuthor: async () => { starterFetches++; return '42' },
      log: silentLogger,
    })
    const t: any = { id: '1300000000000000001', name: 'release notes', ownerId: '77', type: 11, createdTimestamp: Date.now() }
    const outcome = () => sync.harmonyThreadFor(t, 'h1').then(() => 'relayed', (e: any) => `${e.status} ${e.message}`)

    const outcomes: string[] = []
    for (let i = 0; i < 5; i++) outcomes.push(await outcome())
    expect(outcomes).toEqual(Array(5).fill('403 Missing permission in this channel: create_public_threads'))
    expect(calls).toEqual(['lookup', 'message lookup', 'create'])
    expect(starterFetches).toBe(1)

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await outcome()
    expect(calls.filter(c => c === 'create')).toHaveLength(2)

    t.name = 'renamed'
    await outcome()
    expect(calls.filter(c => c === 'create')).toHaveLength(3)
  })

  it('its messages stay on Discord: one create, one warning naming the permission, no error lines', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const create = h.createThread.getMockImplementation()!
    h.createThread.mockRejectedValue(noThreads())
    const warn = vi.spyOn(rt.log, 'warn')
    const error = vi.spyOn(rt.log, 'error')
    const t = fakeThread(client, channel, 'dt-refused', { name: 'Release notes', ownerId: 'du-1' })

    await rt.onDiscordThreadCreate(t)
    for (let i = 1; i <= 5; i++) {
      await rt.onDiscordMessage(discordMessage({ id: `dm-r${i}`, channelId: 'dt-refused', channel: t, content: `reply ${i}` }))
    }
    expect(h.createThread).toHaveBeenCalledTimes(1)
    expect(h.lookupThread).toHaveBeenCalledTimes(1)
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(warn.mock.calls.filter(c => String(c[0]).includes('dt-refused'))).toHaveLength(1)
    expect(warn.mock.calls.find(c => String(c[0]).includes('dt-refused'))![0]).toContain('create_public_threads')
    expect(error).not.toHaveBeenCalled()

    // Ten minutes on, with the permission granted, the thread and its next message cross.
    h.createThread.mockImplementation(create)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await rt.onDiscordMessage(discordMessage({ id: 'dm-r6', channelId: 'dt-refused', channel: t, content: 'granted' }))
    expect(h.createThread).toHaveBeenCalledTimes(2)
    expect(h.sendMessage.mock.calls.map(c => [c[0], c[4]])).toEqual([['h1', 'ht-new']])
    await runtime.stop()
  })

  it('a reply Harmony refuses in a paired thread holds its later messages for 10 minutes, with one warning', async () => {
    const { rt, runtime, client, channel, fetchImpl } = await setup()
    const t = fakeThread(client, channel, 'dt-noreply', { name: 'No replies' })
    rt.threads.remember('dt-noreply', 'ht-noreply')
    ;(rt.harmony.sendMessage as any).mockRestore()
    let refused = true
    const posts: unknown[] = []
    const answer = fetchImpl.getMockImplementation()!
    fetchImpl.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/v1/channels/h1/messages') && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)).thread_id)
        return refused
          ? Response.json({ error: 'Missing permission in this channel: send_messages_in_threads' }, { status: 403 })
          : Response.json({ id: 'hm-granted' })
      }
      return answer(url)
    })
    const warn = vi.spyOn(rt.log, 'warn')
    const error = vi.spyOn(rt.log, 'error')

    for (let i = 1; i <= 4; i++) {
      await rt.onDiscordMessage(discordMessage({ id: `dm-n${i}`, channelId: 'dt-noreply', channel: t, content: `reply ${i}` }))
    }
    expect(posts).toEqual(['ht-noreply'])
    expect(warn.mock.calls.filter(c => String(c[0]).includes('send_messages_in_threads'))).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()

    refused = false
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await rt.onDiscordMessage(discordMessage({ id: 'dm-n5', channelId: 'dt-noreply', channel: t, content: 'granted' }))
    expect(posts).toHaveLength(2)
    expect(rt.discordToHarmonyMessages.get('dm-n5')).toBe('hm-granted')
    await runtime.stop()
  })
})

describe('a 403 of Harmony that names no channel permission', () => {
  const unread = () => new HarmonyHttpError('Missing permission: send_messages', 403)

  /** A paired thread whose messages Harmony answers as `answers` says, in order; then it takes them. */
  async function relay(answers: Array<Error | null>) {
    const ctx = await setup()
    const t = fakeThread(ctx.client, ctx.channel, 'dt-busy', { name: 'Busy' })
    ctx.rt.threads.remember('dt-busy', 'ht-busy')
    ctx.h.sendMessage.mockImplementation(async () => {
      const answer = answers.shift()
      if (answer) throw answer
      return { id: 'hm-ok' }
    })
    const warn = vi.spyOn(ctx.rt.log, 'warn')
    const error = vi.spyOn(ctx.rt.log, 'error')
    let n = 0
    /** Relays one message; whether it was sent to Harmony. */
    const send = async () => {
      const before = ctx.h.sendMessage.mock.calls.length
      await ctx.rt.onDiscordMessage(discordMessage({ id: `dm-q${++n}`, channelId: 'dt-busy', channel: t, content: `reply ${n}` }))
      return ctx.h.sendMessage.mock.calls.length > before
    }
    const lines = (spy: typeof warn) => spy.mock.calls.map(c => String(c[0]))
    return { ...ctx, send, warnings: () => lines(warn).filter(l => l.includes('dt-busy')), errors: () => lines(error) }
  }

  it('costs its own message alone: the next one is sent', async () => {
    const { runtime, rt, send, warnings, errors } = await relay([unread()])
    expect([await send(), await send(), await send()]).toEqual([true, true, true])
    expect(rt.discordToHarmonyMessages.get('dm-q1')).toBeUndefined()
    expect(rt.discordToHarmonyMessages.get('dm-q2')).toBe('hm-ok')
    expect(warnings()).toEqual([])
    expect(errors()).toEqual(['Failed to bridge Discord → Harmony (dm-q1): Missing permission: send_messages'])
    await runtime.stop()
  })

  it('a second in a row holds the thread for 10 minutes; the warning names the answer', async () => {
    const noReplies = new HarmonyHttpError('Missing permission in this channel: send_messages_in_threads', 403)
    const { runtime, send, warnings } = await relay([unread(), unread(), noReplies])
    expect([await send(), await send(), await send()]).toEqual([true, true, false])
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toContain('Harmony answered 403')
    expect(warnings()[0]).toContain('Missing permission: send_messages')

    // Ten minutes on, Harmony names a channel permission: the thread is held at once, logged again.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect([await send(), await send()]).toEqual([true, false])
    expect(warnings()).toHaveLength(2)
    expect(warnings()[1]).toContain('Missing permission in this channel: send_messages_in_threads')
    await runtime.stop()
  })

  it('a message Harmony takes in between starts the count again', async () => {
    const { runtime, send, warnings } = await relay([unread(), null, unread(), null])
    expect([await send(), await send(), await send(), await send()]).toEqual([true, true, true, true])
    expect(warnings()).toEqual([])
    await runtime.stop()
  })

  it('a 503 never holds the thread', async () => {
    const down = () => new HarmonyHttpError('Channel access unavailable', 503)
    const { runtime, send, warnings } = await relay([down(), down(), down()])
    expect([await send(), await send(), await send(), await send()]).toEqual([true, true, true, true])
    expect(warnings()).toEqual([])
    await runtime.stop()
  })

  it('a refused creation is one refusal, whoever waited on it: the next message opens the thread', async () => {
    const { rt, runtime, client, channel, h } = await setup()
    const t = fakeThread(client, channel, 'dt-late', { name: 'Late', ownerId: 'du-1' })
    h.createThread.mockRejectedValueOnce(new HarmonyHttpError('Channel not visible to this bot', 403))
    const message = (i: number) => discordMessage({ id: `dm-w${i}`, channelId: 'dt-late', channel: t, content: `reply ${i}` })

    await Promise.all([rt.onDiscordThreadCreate(t), rt.onDiscordMessage(message(1)), rt.onDiscordMessage(message(2))])
    expect(h.createThread).toHaveBeenCalledTimes(1)
    expect(h.sendMessage).not.toHaveBeenCalled()

    await rt.onDiscordMessage(message(3))
    expect(h.createThread).toHaveBeenCalledTimes(2)
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    await runtime.stop()
  })
})

describe('a Harmony thread a moderator locked', () => {
  it('each Discord message in it is refused once by Harmony: no retry, one warning per thread, no error lines', async () => {
    const { rt, runtime, client, channel, h, fetchImpl } = await setup()
    const t = fakeThread(client, channel, 'dt-locked', { name: 'Locked' })
    rt.threads.remember('dt-locked', 'ht-locked')
    h.sendMessage.mockRestore()
    let locked = true
    const posts: unknown[] = []
    const answer = fetchImpl.getMockImplementation()!
    fetchImpl.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/v1/channels/h1/messages') && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)).thread_id)
        // Harmony 1.9.9, and 1.9.10 for relayed authors: a locked thread takes no relayed message.
        return locked ? Response.json({ error: 'Thread is locked' }, { status: 403 }) : Response.json({ id: 'hm-after' })
      }
      return answer(url)
    })
    const warn = vi.spyOn(rt.log, 'warn')
    const error = vi.spyOn(rt.log, 'error')

    for (let i = 1; i <= 3; i++) {
      await rt.onDiscordMessage(discordMessage({ id: `dm-l${i}`, channelId: 'dt-locked', channel: t, content: `reply ${i}` }))
    }
    expect(posts).toEqual(['ht-locked', 'ht-locked', 'ht-locked'])
    expect(warn.mock.calls.filter(c => String(c[0]).includes('ht-locked'))).toHaveLength(1)
    expect(error).not.toHaveBeenCalled()

    // Unlocked on Harmony, the next message lands.
    locked = false
    await rt.onDiscordMessage(discordMessage({ id: 'dm-l4', channelId: 'dt-locked', channel: t, content: 'unlocked' }))
    expect(posts).toHaveLength(4)
    expect(rt.discordToHarmonyMessages.get('dm-l4')).toBe('hm-after')
    await runtime.stop()
  })
})
