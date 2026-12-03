import { describe, expect, it, vi } from 'vitest'
import { HarmonyClient, type HarmonyForum, type HarmonyForumTag } from '../src/HarmonyClient.js'
import { silentLogger } from '../src/log.js'
import { isAutoArchived, tagKey, toDiscordTags, toHarmonyTags, type DiscordForumTagLike } from '../src/runtime/forumSync.js'

const htag = (id: string, name: string, over: Partial<HarmonyForumTag> = {}): HarmonyForumTag => ({
  id, name, emoji: null, emoji_id: null, moderated: false, position: 0, ...over,
})
const dtag = (id: string, name: string, moderated = false): DiscordForumTagLike => ({ id, name, moderated, emoji: null })

const forum = (tags: HarmonyForumTag[]): HarmonyForum => ({ channel_id: 'h', require_tag: false, tags })

describe('forum tag mapping', () => {
  const discord = [dtag('d-bug', 'Bug'), dtag('d-q', 'Question'), dtag('d-only', 'Discord only'), dtag('d-mod', 'Staff', true)]
  const harmony = forum([htag('h-bug', 'bug'), htag('h-q', 'ＱＵＥＳＴＩＯＮ'), htag('h-only', 'Harmony only'), htag('h-mod', 'Staff', { moderated: true })])

  it('pairs names case- and width-insensitively', () => {
    expect(tagKey(' ＱＵＥＳＴＩＯＮ ')).toBe(tagKey('question'))
    expect(toHarmonyTags(['d-q', 'd-bug'], discord, harmony)).toEqual(['h-q', 'h-bug'])
    expect(toDiscordTags(['h-bug', 'h-q'], harmony, discord)).toEqual(['d-bug', 'd-q'])
  })

  it('keeps the tags the other side has no namesake for', () => {
    expect(toHarmonyTags(['d-only', 'd-bug'], discord, harmony, ['h-only', 'h-q'])).toEqual(['h-only', 'h-bug'])
    expect(toDiscordTags(['h-only'], harmony, discord, ['d-only', 'd-bug'])).toEqual(['d-only'])
  })

  it('a tag moderated on Harmony follows Discord only where Discord moderates it too', () => {
    expect(toHarmonyTags(['d-mod'], discord, harmony)).toEqual(['h-mod'])
    const loose = [dtag('d-mod', 'Staff', false)]
    expect(toHarmonyTags(['d-mod'], loose, harmony)).toEqual([])
    expect(toHarmonyTags([], loose, harmony, ['h-mod'])).toEqual(['h-mod'])
  })

  it('a post holds at most 5 tags', () => {
    const many = Array.from({ length: 7 }, (_, i) => dtag(`d${i}`, `t${i}`))
    const named = forum(Array.from({ length: 7 }, (_, i) => htag(`h${i}`, `T${i}`)))
    expect(toHarmonyTags(many.map(t => t.id), many, named)).toHaveLength(5)
    expect(toDiscordTags(named.tags.map(t => t.id), named, many)).toHaveLength(5)
  })
})

describe('isAutoArchived', () => {
  const at = Date.parse('2026-12-01T00:00:00Z')
  const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString()

  it('an archive autoArchiveDuration after the last message is Discord\'s', () => {
    expect(isAutoArchived({ id: snowflake(at - 1000), archived: true, lastMessageId: snowflake(at), autoArchiveDuration: 60, archiveTimestamp: at + 61 * 60_000 })).toBe(true)
    expect(isAutoArchived({ id: snowflake(at - 1000), archived: true, lastMessageId: snowflake(at), autoArchiveDuration: 60, archiveTimestamp: at + 59.5 * 60_000 })).toBe(true)
  })

  it('an earlier archive is a person closing the post', () => {
    expect(isAutoArchived({ id: snowflake(at - 1000), archived: true, lastMessageId: snowflake(at), autoArchiveDuration: 60, archiveTimestamp: at + 10 * 60_000 })).toBe(false)
    expect(isAutoArchived({ id: snowflake(at), archived: true, lastMessageId: null, autoArchiveDuration: 60, archiveTimestamp: null })).toBe(false)
    expect(isAutoArchived({ id: snowflake(at), archived: false, autoArchiveDuration: 60, archiveTimestamp: at + 61 * 60_000 })).toBe(false)
  })
})

describe('HarmonyClient forum routes (Harmony 1.9.10 gateway)', () => {
  function client(respond: (url: string, init: RequestInit) => Response) {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    const fetchImpl = vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined })
      return respond(String(url), init)
    })
    const c = new HarmonyClient('tok', 'ws://127.0.0.1:9/gateway', 'http://127.0.0.1:9', { log: silentLogger, fetchImpl: fetchImpl as any, retry: { attempts: 1 } })
    return { c, calls }
  }

  it('a gateway without forums, or a channel that is none, answers no forum', async () => {
    const { c, calls } = client(() => new Response('Cannot GET', { status: 404 }))
    expect(await c.getForum('h1')).toBeNull()
    expect(await c.updateThread('t1', { locked: true })).toBeNull()
    expect(calls.map(x => [x.method, x.url])).toEqual([
      ['GET', 'http://127.0.0.1:9/api/v1/channels/h1/forum'],
      ['PATCH', 'http://127.0.0.1:9/api/v1/threads/t1'],
    ])
  })

  it('sends tags with a new thread, and tag and thread changes as JSON', async () => {
    const { c, calls } = client(() => Response.json({ id: 'x' }))
    await c.createThread('h2', 'Post', { discordThreadId: '123', appliedTags: ['a', 'b'] })
    await c.createThread('h2', 'Bare', { discordThreadId: '124', appliedTags: [] })
    await c.updateThread('t1', { pinned: true, applied_tags: ['a'] })
    await c.createForumTag('h2', { name: 'Bug', emoji: '🐛', moderated: false })
    await c.updateForumTag('h2', 'a', { moderated: true })
    expect(calls.map(x => [x.method, x.url.replace('http://127.0.0.1:9/api/v1', ''), x.body])).toEqual([
      ['POST', '/channels/h2/threads', { name: 'Post', discord_thread_id: '123', applied_tags: ['a', 'b'] }],
      ['POST', '/channels/h2/threads', { name: 'Bare', discord_thread_id: '124' }],
      ['PATCH', '/threads/t1', { pinned: true, applied_tags: ['a'] }],
      ['POST', '/channels/h2/forum/tags', { name: 'Bug', emoji: '🐛', moderated: false }],
      ['PATCH', '/channels/h2/forum/tags/a', { moderated: true }],
    ])
  })

  it('emits THREAD_UPDATE and FORUM_UPDATE', () => {
    const { c } = client(() => Response.json({}))
    const seen: Array<[string, unknown]> = []
    c.on('threadUpdate', d => seen.push(['thread', d]))
    c.on('forumUpdate', d => seen.push(['forum', d]))
    ;(c as any).handleEvent('THREAD_UPDATE', { id: 't1', locked: true })
    ;(c as any).handleEvent('FORUM_UPDATE', { channel_id: 'h2', tags: [] })
    expect(seen).toEqual([['thread', { id: 't1', locked: true }], ['forum', { channel_id: 'h2', tags: [] }]])
  })
})
