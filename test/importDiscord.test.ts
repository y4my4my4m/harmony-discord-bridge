import { describe, expect, it, vi } from 'vitest'
import { ChannelType, Collection, MessageFlags, MessageType, PermissionFlagsBits } from 'discord.js'
import { discordImportAccess, FORUM_NOTICE_TEXT, FORUM_NOTICE_TITLE, IMPORT_NOTICE_MARKER, IMPORT_NOTICE_TEXT } from '../src/runtime/importDiscord.js'
import { FakeDiscordClient, discordError } from './fakeDiscord.js'

const SNOW = (n: number) => String(1_000_000_000_000_000_000n + BigInt(n))

function thread(id: string, parentId: string, archivedAt: number | null, over: Record<string, unknown> = {}) {
  return {
    id, parentId, name: `t${id}`, ownerId: 'u1', createdAt: new Date(1_700_000_000_000),
    archived: archivedAt !== null, locked: false,
    archivedAt: archivedAt === null ? null : new Date(archivedAt),
    archiveTimestamp: archivedAt,
    ...over,
  }
}

function setup(opts: { manageThreads?: boolean; active?: any[]; publicPages?: any[][]; privatePages?: any[][] } = {}) {
  const client = new FakeDiscordClient({ intents: [] } as any)
  const guild = client.addGuild('g1', ['c1'])
  const channel = guild.channels.cache.get('c1')
  channel.guild = guild
  channel.isTextBased = () => true
  channel.permissionsFor = () => ({ has: (f: bigint) => f === PermissionFlagsBits.ManageThreads ? opts.manageThreads === true : true })
  ;(guild.channels as any).fetchActiveThreads = vi.fn(async () => ({
    threads: new Collection((opts.active ?? []).map((t: any) => [t.id, t])),
  }))
  const calls: any[] = []
  const pages = { public: [...(opts.publicPages ?? [[]])], private: [...(opts.privatePages ?? [[]])] }
  channel.threads = {
    fetchArchived: vi.fn(async (o: any) => {
      calls.push(o)
      const page = pages[o.type as 'public' | 'private'].shift() ?? []
      return { threads: new Collection(page.map((t: any) => [t.id, t])), hasMore: pages[o.type as 'public' | 'private'].length > 0 }
    }),
  }
  const access = discordImportAccess(() => client as any, () => 'g1')
  return { client, channel, guild, access, calls }
}

describe('discordImportAccess.fetchPage', () => {
  it('fetches 100 messages before the cursor, newest first', async () => {
    const { channel, access } = setup()
    const msgs = [3, 1, 2].map(i => ({ id: SNOW(i) }))
    channel.messages = { fetch: vi.fn(async () => new Collection(msgs.map(m => [m.id, m]))) }
    const page = await access.fetchPage('c1', SNOW(9))
    expect(channel.messages.fetch).toHaveBeenCalledWith({ limit: 100, cache: false, before: SNOW(9) })
    expect(page.map((m: any) => m.id)).toEqual([SNOW(3), SNOW(2), SNOW(1)])
  })

  it('omits before for the first page and reaches threads not in the cache', async () => {
    const { client, access } = setup()
    const fetch = vi.fn(async () => new Collection())
    client.channels.fetch.mockResolvedValueOnce({ guildId: 'g1', isTextBased: () => true, messages: { fetch } } as any)
    await access.fetchPage('thread-9', undefined)
    expect(fetch).toHaveBeenCalledWith({ limit: 100, cache: false })
  })

  it('reports an unknown channel as Discord 10003 so the job fails readably', async () => {
    const { access } = setup()
    await expect(access.fetchPage('nope', undefined)).rejects.toMatchObject({ code: 10003 })
  })

  it('keeps fetched messages out of the client cache the live relay uses', async () => {
    const { channel, access } = setup()
    channel.messages = { fetch: vi.fn(async () => new Collection()) }
    await access.fetchPage('c1', undefined)
    await access.starterMessageAuthor('c1', SNOW(5))
    expect(channel.messages.fetch.mock.calls.map((c: any[]) => c[0].cache)).toEqual([false, false])
  })
})

describe('discordImportAccess channel checks', () => {
  it('refuses a channel of another guild the bot is in', async () => {
    const { client, access } = setup()
    const other = client.addGuild('g2', ['x1']).channels.cache.get('x1')
    other.isTextBased = () => true
    other.messages = { fetch: vi.fn(async () => new Collection()) }
    await expect(access.fetchPage('x1', undefined)).rejects.toMatchObject({ importError: 'discord_channel_unsupported' })
    expect(other.messages.fetch).not.toHaveBeenCalled()
  })

  it('refuses a category, which holds no messages', async () => {
    const { channel, access } = setup()
    channel.type = ChannelType.GuildCategory
    channel.isTextBased = () => false
    await expect(access.fetchPage('c1', undefined)).rejects.toMatchObject({ importError: 'discord_channel_unsupported' })
    await expect(access.fetchPins('c1')).rejects.toMatchObject({ importError: 'discord_channel_unsupported' })
    await expect(access.listThreads('c1', null)).rejects.toMatchObject({ importError: 'discord_channel_unsupported' })
  })

  it('refuses a thread where a paired channel is expected, and a private thread everywhere', async () => {
    const { client, access } = setup()
    const base = { guildId: 'g1', isTextBased: () => true, isThread: () => true, messages: { fetch: vi.fn(async () => new Collection()) } }
    client.channels.cache.set('t1', { ...base, id: 't1', type: ChannelType.PublicThread })
    client.channels.cache.set('t2', { ...base, id: 't2', type: ChannelType.PrivateThread })
    await expect(access.fetchPins('t1')).rejects.toMatchObject({ importError: 'discord_channel_unsupported' })
    await expect(access.fetchPage('t1', undefined)).resolves.toEqual([])
    await expect(access.fetchPage('t2', undefined)).rejects.toMatchObject({ importError: 'discord_channel_unsupported' })
  })
})

describe('discordImportAccess.fetchMembers', () => {
  it('asks the guild once for all the ids and answers the members it has', async () => {
    const { guild, access } = setup()
    const member = { id: 'u1' }
    guild.members.fetch = vi.fn(async () => new Collection([['u1', member]])) as any
    const found = await access.fetchMembers('c1', ['u1', 'gone'])
    expect(guild.members.fetch).toHaveBeenCalledTimes(1)
    expect((guild.members.fetch as any).mock.calls[0][0]).toMatchObject({ user: ['u1', 'gone'] })
    expect([...found.keys()]).toEqual(['u1'])
    expect(found.get('u1')).toBe(member)
  })

  it('lets a failed request reject', async () => {
    const { guild, access } = setup()
    guild.members.fetch = vi.fn(async () => { throw new Error('GuildMembersTimeout') }) as any
    await expect(access.fetchMembers('c1', ['u1'])).rejects.toThrow('GuildMembersTimeout')
  })
})

describe('discordImportAccess.everyoneCanView', () => {
  it('answers the effective View Channel and Read Message History permissions of @everyone', async () => {
    const { channel, guild, access } = setup()
    const everyone = { id: 'g1' }
    ;(guild as any).roles = { everyone }
    let granted = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]
    channel.permissionsFor = vi.fn((who: unknown) => ({ has: (f: bigint) => who === everyone && granted.includes(f) }))
    expect(await access.everyoneCanView('c1')).toBe(true)
    granted = [PermissionFlagsBits.ViewChannel]
    expect(await access.everyoneCanView('c1')).toBe(false)
    granted = [PermissionFlagsBits.ReadMessageHistory]
    expect(await access.everyoneCanView('c1')).toBe(false)
  })

  it('answers false when the @everyone role cannot be read', async () => {
    const { access } = setup()
    expect(await access.everyoneCanView('c1')).toBe(false)
  })
})

describe('discordImportAccess.ensureNotice', () => {
  function noticeSetup(pins: any[], after: any[] = []) {
    const t = setup()
    const sent: any[] = []
    const pin = vi.fn(async () => {})
    t.channel.messages = {
      fetchPins: vi.fn(async () => ({ items: pins.map(message => ({ message, pinnedTimestamp: 1 })), hasMore: false })),
      fetch: vi.fn(async () => new Collection(after.map(m => [m.id, m]))),
    }
    t.channel.send = vi.fn(async (payload: any) => { sent.push(payload); return { id: 'n1', pin } })
    return { ...t, sent, pin }
  }

  const pinLine = (over: Record<string, unknown> = {}) => ({
    id: 'p1', type: MessageType.ChannelPinnedMessage, author: { id: 'bot-user' }, reference: { messageId: 'n1' },
    delete: vi.fn(async () => {}), ...over,
  })

  it('posts the notice silently without pings and pins it when the channel has none', async () => {
    const { access, sent, pin } = noticeSetup([{ author: { id: 'someone' }, content: 'pinned by a member' }])
    await access.ensureNotice('c1')
    expect(sent).toEqual([{ content: IMPORT_NOTICE_TEXT, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications }])
    expect(pin).toHaveBeenCalledTimes(1)
    expect(IMPORT_NOTICE_TEXT.startsWith(IMPORT_NOTICE_MARKER)).toBe(true)
    expect(IMPORT_NOTICE_TEXT).toContain('bridged to Harmony')
    expect(IMPORT_NOTICE_TEXT).toContain('older messages are being copied')
    expect(IMPORT_NOTICE_TEXT).toContain('`/bridge-privacy`')
  })

  it('posts nothing when the bot already has its notice pinned', async () => {
    const { access, channel, pin } = noticeSetup([{ author: { id: 'bot-user' }, content: `${IMPORT_NOTICE_MARKER} An earlier wording.` }])
    await access.ensureNotice('c1')
    expect(channel.send).not.toHaveBeenCalled()
    expect(pin).not.toHaveBeenCalled()
  })

  it('does not take a member message with the same words for its notice', async () => {
    const { access, channel } = noticeSetup([{ author: { id: 'someone' }, content: IMPORT_NOTICE_TEXT }])
    await access.ensureNotice('c1')
    expect(channel.send).toHaveBeenCalledTimes(1)
  })

  it('deletes the "pinned a message" line its own pin posted, and no other message', async () => {
    const own = pinLine()
    const other = pinLine({ id: 'p2', reference: { messageId: 'someone-else' } })
    const member = { id: 'm1', type: MessageType.Default, author: { id: 'someone' }, delete: vi.fn() }
    const { access, channel } = noticeSetup([], [member, other, own])
    await access.ensureNotice('c1')
    expect(channel.messages.fetch).toHaveBeenCalledWith({ after: 'n1', limit: 10, cache: false })
    expect(own.delete).toHaveBeenCalledTimes(1)
    expect(other.delete).not.toHaveBeenCalled()
    expect(member.delete).not.toHaveBeenCalled()
  })

  it('keeps the pinned notice when the pin line cannot be read or deleted', async () => {
    const line = pinLine({ delete: vi.fn(async () => { throw discordError(50013, 'Missing Permissions') }) })
    const failing = noticeSetup([], [line])
    await expect(failing.access.ensureNotice('c1')).resolves.toBeUndefined()
    expect(failing.pin).toHaveBeenCalledTimes(1)

    const unreadable = noticeSetup([])
    unreadable.channel.messages.fetch = vi.fn(async () => { throw discordError(50001, 'Missing Access') })
    await expect(unreadable.access.ensureNotice('c1')).resolves.toBeUndefined()
  })

  it('rejects when the notice cannot be pinned', async () => {
    const { access, pin } = noticeSetup([])
    pin.mockRejectedValue(discordError(50013, 'Missing Permissions'))
    await expect(access.ensureNotice('c1')).rejects.toMatchObject({ code: 50013 })
  })
})

describe('discordImportAccess.fetchPins', () => {
  it('answers no pins for a channel type that rejects the endpoint, but rethrows other errors', async () => {
    const { channel, access } = setup()
    channel.messages = { fetchPins: vi.fn().mockRejectedValueOnce(discordError(50024, 'Cannot execute action on this channel type')) }
    expect(await access.fetchPins('c1')).toEqual(new Set())
    channel.messages = { fetchPins: vi.fn().mockRejectedValueOnce(discordError(50013, 'Missing Permissions')) }
    await expect(access.fetchPins('c1')).rejects.toMatchObject({ code: 50013 })
  })

  it('collects pinned ids across pages', async () => {
    const { channel, access } = setup()
    channel.messages = {
      fetchPins: vi.fn()
        .mockResolvedValueOnce({ items: [{ message: { id: 'a' }, pinnedTimestamp: 20 }, { message: { id: 'b' }, pinnedTimestamp: 10 }], hasMore: true })
        .mockResolvedValueOnce({ items: [{ message: { id: 'c' }, pinnedTimestamp: 5 }], hasMore: false }),
    }
    expect(await access.fetchPins('c1')).toEqual(new Set(['a', 'b', 'c']))
    expect(channel.messages.fetchPins.mock.calls[1][0].before).toEqual(new Date(10))
    expect(channel.messages.fetchPins.mock.calls[0][0]).toEqual({ cache: false })
  })
})

describe('discordImportAccess threads', () => {
  it.each([['voice', ChannelType.GuildVoice], ['stage', ChannelType.GuildStageVoice]])(
    'ends the listing after the active list in a %s channel, which has no thread manager',
    async (_name, type) => {
      const { channel, access } = setup({ active: [thread('11', 'c1', null), thread('99', 'other', null)] })
      channel.type = type
      delete channel.threads
      const first = await access.listThreads('c1', null)
      expect(first.threads.map(t => t.id)).toEqual(['11'])
      expect(first.next).toBeNull()
    },
  )

  it('ends a resumed archived listing in a voice channel without calling Discord', async () => {
    const { channel, access } = setup({})
    channel.type = ChannelType.GuildVoice
    delete channel.threads
    const page = await access.listThreads('c1', { list: 'public', before: '2024-01-01T00:00:00.000Z' })
    expect(page).toEqual({ threads: [], next: null })
  })

  it('lists active threads of the channel only, newest first, then moves to archived public', async () => {
    const { access } = setup({
      active: [thread('11', 'c1', null), thread('13', 'c1', null), thread('99', 'other', null), thread('12', 'c1', null)],
    })
    const first = await access.listThreads('c1', null)
    expect(first.threads.map(t => t.id)).toEqual(['13', '12', '11'])
    expect(first.next).toEqual({ list: 'public', before: null })
  })

  it('pages archived public threads newest-archived first with a before cursor', async () => {
    const { access, calls } = setup({
      publicPages: [[thread('1', 'c1', 5000), thread('2', 'c1', 9000), thread('3', 'c1', 7000)], [thread('4', 'c1', 1000)]],
    })
    const p1 = await access.listThreads('c1', { list: 'public', before: null })
    expect(p1.threads.map(t => t.id)).toEqual(['2', '3', '1'])
    expect(p1.next).toEqual({ list: 'public', before: new Date(5000).toISOString() })
    expect(calls[0]).toMatchObject({ type: 'public', limit: 100 })
    expect(calls[0].before).toBeUndefined()

    const p2 = await access.listThreads('c1', p1.next)
    expect(calls[1].before).toBe(new Date(5000).toISOString())
    expect(p2.threads.map(t => t.id)).toEqual(['4'])
    // Last public page without Manage Threads: nothing further.
    expect(p2.next).toBeNull()
  })

  it('drops private threads from the active list and counts them', async () => {
    const { access } = setup({
      active: [thread('11', 'c1', null), thread('12', 'c1', null, { type: ChannelType.PrivateThread }), thread('99', 'other', null, { type: ChannelType.PrivateThread })],
    })
    const first = await access.listThreads('c1', null)
    expect(first.threads.map(t => t.id)).toEqual(['11'])
    expect(first.skippedPrivate).toBe(1)
  })

  it('ends after the public list even with Manage Threads, and never asks for private ones', async () => {
    const t = setup({ manageThreads: true, publicPages: [[thread('1', 'c1', 5000)]], privatePages: [[thread('7', 'c1', 4000)]] })
    const pub = await t.access.listThreads('c1', { list: 'public', before: null })
    expect(pub.threads.map(x => x.id)).toEqual(['1'])
    expect(pub.next).toBeNull()
    expect(t.calls.filter(c => c.type === 'private')).toHaveLength(0)
  })

  it('a private thread in the archived list is filtered and counted', async () => {
    const t = setup({ publicPages: [[thread('1', 'c1', 5000), thread('2', 'c1', 4000, { type: ChannelType.PrivateThread })]] })
    const pub = await t.access.listThreads('c1', { list: 'public', before: null })
    expect(pub.threads.map(x => x.id)).toEqual(['1'])
    expect(pub.skippedPrivate).toBe(1)
  })

  it('a cursor saved by older code in the private list lists nothing', async () => {
    const t = setup({ manageThreads: true, privatePages: [[thread('7', 'c1', 4000)]] })
    expect(await t.access.listThreads('c1', { list: 'private', before: null })).toEqual({ threads: [], next: null })
    expect(t.calls).toHaveLength(0)
  })

  it('starterMessageAuthor: the author of the message with the thread id, null on 10008', async () => {
    const { channel, access } = setup()
    channel.messages = { fetch: vi.fn(async () => ({ id: '5', author: { id: '77' } })) }
    expect(await access.starterMessageAuthor('c1', '5')).toBe('77')
    channel.messages = { fetch: vi.fn(async () => { throw discordError(10008) }) }
    expect(await access.starterMessageAuthor('c1', '5')).toBeNull()
    channel.messages = { fetch: vi.fn(async () => { throw discordError(50001) }) }
    await expect(access.starterMessageAuthor('c1', '5')).rejects.toMatchObject({ code: 50001 })
  })
})

describe('discordImportAccess on a Discord forum', () => {
  /** c1 as a forum: posts only, no messages or pins of its own. */
  function forumSetup(opts: { active?: any[]; publicPages?: any[][] } = {}) {
    const t = setup(opts)
    t.channel.type = ChannelType.GuildForum
    t.channel.isTextBased = () => false
    delete t.channel.messages
    t.channel.threads.create = vi.fn(async (_o: any) => ({ id: 'notice-post' }))
    return t
  }
  const notice = (id: string, archivedAt: number | null) => thread(id, 'c1', archivedAt, { name: FORUM_NOTICE_TITLE, ownerId: 'bot-user' })

  it('answers no messages and no pins of the forum itself, and reads its @everyone access', async () => {
    const { access, guild } = forumSetup()
    ;(guild as any).roles = { everyone: { id: 'g1' } }
    await expect(access.fetchPage('c1', undefined)).resolves.toEqual([])
    await expect(access.fetchPins('c1')).resolves.toEqual(new Set())
    await expect(access.everyoneCanView('c1')).resolves.toBe(true)
  })

  it('opens a silent notice post once; an active or archived one of the bot counts', async () => {
    const { access, channel } = forumSetup()
    await access.ensureNotice('c1')
    expect(channel.threads.create).toHaveBeenCalledWith({
      name: FORUM_NOTICE_TITLE,
      message: { content: FORUM_NOTICE_TEXT, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressNotifications },
    })
    expect(FORUM_NOTICE_TEXT).toContain('older posts are being copied')

    const active = forumSetup({ active: [notice('50', null)] })
    await active.access.ensureNotice('c1')
    expect(active.channel.threads.create).not.toHaveBeenCalled()

    const archived = forumSetup({ publicPages: [[notice('51', 9000)]] })
    await archived.access.ensureNotice('c1')
    expect(archived.channel.threads.create).not.toHaveBeenCalled()

    // A member's post of the same title is not the bot's notice.
    const member = forumSetup({ active: [thread('52', 'c1', null, { name: FORUM_NOTICE_TITLE })] })
    await member.access.ensureNotice('c1')
    expect(member.channel.threads.create).toHaveBeenCalledTimes(1)
  })

  it('lists the posts, active then archived, without the bot\'s notice post', async () => {
    const { access } = forumSetup({
      active: [thread('11', 'c1', null), notice('50', null), thread('12', 'c1', null)],
      publicPages: [[thread('3', 'c1', 7000), notice('51', 9000), thread('2', 'c1', 8000)]],
    })
    const first = await access.listThreads('c1', null)
    expect(first.threads.map(t => t.id)).toEqual(['12', '11'])
    expect(first.next).toEqual({ list: 'public', before: null })
    const archived = await access.listThreads('c1', first.next)
    expect(archived.threads.map(t => t.id)).toEqual(['2', '3'])
  })

  it('reads a post\'s starting message inside the post', async () => {
    const { access, client } = forumSetup()
    const fetch = vi.fn(async () => ({ author: { id: 'dana' } }))
    client.channels.cache.set('77', { id: '77', guildId: 'g1', type: ChannelType.PublicThread, parentId: 'c1', isTextBased: () => true, isThread: () => true, messages: { fetch } })
    await expect(access.starterMessageAuthor('c1', '77')).resolves.toBe('dana')
    expect(fetch).toHaveBeenCalledWith({ message: '77', cache: false, force: true })
  })
})
