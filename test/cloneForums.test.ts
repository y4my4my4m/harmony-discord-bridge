import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelFlags, ChannelType, ForumLayoutType, PermissionFlagsBits, SortOrderType } from 'discord.js'
import { PermissionSync } from '../src/PermissionSync.js'
import { PermissionSyncStore } from '../src/PermissionSyncStore.js'
import { handleInteraction } from '../src/runtime/commands.js'
import { ForumSync, discordForumSettings } from '../src/runtime/forumSync.js'
import { silentLogger } from '../src/log.js'
import type { HarmonyForum } from '../src/HarmonyClient.js'

// /bridge clone-server and /bridge sync-order with Discord forums, against a gateway with forums
// (capability bridge_forums, Harmony 1.9.10).

const SERVER = 'server-1'
const GUILD = 'guild-1'

/** bot-gateway's channel and forum routes in memory. `forums`: the gateway lists bridge_forums. */
function fakeHarmony(opts: { forums?: boolean; existing?: Array<{ id: string; name: string; type: number }> } = {}) {
  const harmonyForums = new Map<string, HarmonyForum>()
  for (const c of opts.existing ?? []) if (c.type === 15) harmonyForums.set(c.id, { channel_id: c.id, require_tag: false, tags: [] })
  let tag = 1
  const harmony = {
    hasCapability: (name: string) => opts.forums === true && name === 'bridge_forums',
    async getServerRoles() { return [{ id: 'everyone', name: 'everyone', position: 0, is_default: true }] },
    async getServerCategories() { return [] },
    async getServerChannels() { return (opts.existing ?? []).map(c => ({ ...c })) },
    async createCategory(_server: string, name: string) { return { id: `cat-${name}` } },
    async updateCategory() { return {} },
    createChannel: vi.fn(async (_server: string, o: any) => {
      const id = `hc-${o.name}`
      if (o.type === 15) harmonyForums.set(id, { channel_id: id, require_tag: false, tags: [] })
      return { id }
    }),
    updateChannel: vi.fn(async (_id: string, _patch: unknown) => ({})),
    updateForumSettings: vi.fn(async (id: string, settings: any) => {
      const forum = harmonyForums.get(id)!
      Object.assign(forum, settings)
      return forum
    }),
    getForum: vi.fn(async (id: string) => structuredClone(harmonyForums.get(id) ?? null)),
    createForumTag: vi.fn(async (id: string, t: any) => {
      const made = { id: `ht-${tag++}`, name: t.name, emoji: t.emoji ?? null, emoji_id: null, moderated: !!t.moderated, position: 0 }
      harmonyForums.get(id)!.tags.push(made)
      return made
    }),
    updateForumTag: vi.fn(),
    deleteForumTag: vi.fn(),
    updateThread: vi.fn(),
    getThread: vi.fn(),
    async getChannelPermissionOverrides() { return [] },
    async upsertChannelPermissionOverride() { return {} },
  }
  return harmony
}

function discordGuild() {
  const guild: any = { id: GUILD, name: 'Help Desk' }
  const base = (id: string, name: string, type: number, position: number) => ({
    id, name, type, position, parentId: null, guild, guildId: GUILD, permissionOverwrites: { cache: new Map() },
  })
  const support: any = {
    ...base('d-support', 'support', ChannelType.GuildForum, 1),
    topic: 'Be kind. Search before you post.',
    flags: { has: (bit: number) => (ChannelFlags.RequireTag & bit) === bit },
    defaultSortOrder: SortOrderType.CreationDate,
    defaultForumLayout: ForumLayoutType.GalleryView,
    defaultReactionEmoji: { id: null, name: '👍' },
    availableTags: [
      { id: 'dt-bug', name: 'Bug', moderated: false, emoji: { id: null, name: '🐛' } },
      { id: 'dt-staff', name: 'Staff pick', moderated: true, emoji: null },
    ],
    setAvailableTags: vi.fn(async (tags: any[]) => { support.availableTags = tags }),
  }
  const ideas: any = { ...base('d-ideas', 'ideas', ChannelType.GuildForum, 2), availableTags: [], setAvailableTags: vi.fn(), topic: null }
  const cache = new Map<string, any>([
    ['d-lobby', base('d-lobby', 'lobby', ChannelType.GuildText, 0)],
    ['d-support', support],
    ['d-ideas', ideas],
  ])
  guild.roles = { cache: new Map([[GUILD, { id: GUILD, name: '@everyone', position: 0, permissions: { bitfield: 0n }, guild }]]), fetch: async () => guild.roles.cache }
  guild.channels = { cache, fetch: async (id?: string) => id === undefined ? cache : cache.get(id) ?? null }
  return { guild, support, ideas }
}

async function runBridge(sub: string, guild: any, harmony: ReturnType<typeof fakeHarmony>, pairs: Array<{ discord: string; harmony: string; bidirectional: boolean }> = []) {
  const dir = {
    getBridgeForDiscordGuild: () => ({ harmonyServerId: SERVER }),
    isConfiguredDiscordGuild: () => true,
    runtimeSettings: () => ({ syncPermissions: false }),
    getAllMappings: () => [...pairs],
    getHarmonyChannel: (id: string) => pairs.find(p => p.discord === id)?.harmony ?? null,
  }
  const store = new PermissionSyncStore(join(mkdtempSync(join(tmpdir(), 'clone-forums-')), 's.yml'))
  const linked: string[] = []
  const rt: any = {
    mode: 'v2',
    dir,
    harmony,
    log: silentLogger,
    hooks: {},
    settings: () => ({ cloneRoles: false }),
    permissionSync: new PermissionSync(harmony as any, dir as any, store, silentLogger),
    forums: new ForumSync({ harmony: harmony as any, log: silentLogger, enabled: () => harmony.hasCapability('bridge_forums') }),
    writer: {
      async linkMany(_guild: string, added: Array<{ discord: string; harmony: string }>) {
        linked.push(...added.map(p => `${p.discord}->${p.harmony}`))
        pairs.push(...added.map(p => ({ discord: p.discord, harmony: p.harmony, bidirectional: true })))
        return added
      },
    },
  }
  const replies: string[] = []
  const reply = async ({ content }: { content: string }) => { replies.push(content) }
  await handleInteraction(rt, {
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    commandName: 'bridge',
    guild,
    member: { permissions: PermissionFlagsBits.Administrator.toString() },
    options: { getSubcommand: () => sub, getBoolean: () => null },
    deferReply: async () => {},
    editReply: reply,
    reply,
    followUp: reply,
  } as any)
  return { reply: replies.join('\n'), linked }
}

describe('/bridge clone-server with Discord forums', () => {
  it('creates a Harmony forum with the guidelines, pairs it, then gives it the Discord settings and tags', async () => {
    // A Harmony text channel named support is not reused for the forum; the Harmony forum ideas is.
    const harmony = fakeHarmony({ forums: true, existing: [{ id: 'h-support-text', name: 'support', type: 0 }, { id: 'h-ideas', name: 'ideas', type: 15 }] })
    const { guild } = discordGuild()
    const { reply, linked } = await runBridge('clone-server', guild, harmony)

    expect(harmony.createChannel.mock.calls.map(([, o]) => [o.name, o.type, o.description ?? null])).toEqual([
      ['lobby', 0, null],
      ['support', 15, 'Be kind. Search before you post.'],
    ])
    expect(linked).toEqual(['d-lobby->hc-lobby', 'd-support->hc-support', 'd-ideas->h-ideas'])
    expect(harmony.updateForumSettings.mock.calls).toEqual([
      ['hc-support', { require_tag: true, default_sort: 'creation', default_layout: 'gallery', default_reaction_emoji: '👍' }],
    ])
    expect(harmony.createForumTag.mock.calls).toEqual([
      ['hc-support', { name: 'Bug', emoji: '🐛', moderated: false }],
      ['hc-support', { name: 'Staff pick', emoji: null, moderated: true }],
    ])
    expect(reply).toContain('Forums given their Discord tags and settings: 1')
    expect(reply).not.toContain('failure')
  })

  it('leaves forums out against a gateway without forums', async () => {
    const harmony = fakeHarmony()
    const { guild } = discordGuild()
    const { linked } = await runBridge('clone-server', guild, harmony)

    expect(harmony.createChannel.mock.calls.map(([, o]) => o.name)).toEqual(['lobby'])
    expect(linked).toEqual(['d-lobby->hc-lobby'])
    expect(harmony.updateForumSettings).not.toHaveBeenCalled()
  })

  it('/bridge sync-order orders a paired forum', async () => {
    const harmony = fakeHarmony({ forums: true })
    const { guild } = discordGuild()
    await runBridge('sync-order', guild, harmony, [
      { discord: 'd-lobby', harmony: 'h-lobby', bidirectional: true },
      { discord: 'd-support', harmony: 'h-support', bidirectional: true },
    ])
    expect(harmony.updateChannel.mock.calls.map(([id]) => id)).toEqual(['h-lobby', 'h-support'])
  })
})

describe('discordForumSettings', () => {
  it('maps Discord defaults to Harmony defaults and leaves a custom reaction out', () => {
    expect(discordForumSettings({ flags: null, defaultSortOrder: null, defaultForumLayout: ForumLayoutType.NotSet, defaultReactionEmoji: { id: '1', name: 'blob' } }))
      .toEqual({ require_tag: false, default_sort: 'activity', default_layout: 'list', default_reaction_emoji: null })
  })
})
