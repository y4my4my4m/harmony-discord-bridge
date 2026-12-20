# Harmony ↔ Discord bridge

Connects a Discord server with a [Harmony](https://github.com/y4my4my4m/harmony)
server. Messages, replies, mentions, reactions, files, custom emoji, edits and
deletions flow both ways between the channels you pair. People on Discord show
up in Harmony with their Discord name and picture, and Harmony users show up
in Discord the same way. See [What gets bridged](#what-gets-bridged) for the
details.

The bridge is a small program that logs in to Discord as a bot: either the
bot of your Harmony instance, or **your own Discord bot**.

## Three ways to use it

| | Your instance's bot | Your own bot, hosted by your instance | Your own bot, run it yourself |
|---|---|---|---|
| What you do | Click **Add to Discord** | Create a Discord bot, paste its token | Create a Discord bot, install Docker, run one command |
| Where it runs | On the Harmony instance's side | On the Harmony instance's side | Your PC, a home server, a NAS, a Raspberry Pi, a VPS… |
| Whose bot | The instance operator's | Yours (the operator holds its token) | Yours (only you hold its token) |
| Available | If the instance operator set up the instance bot | If the instance operator turned hosting on | Always |

All three start in Harmony: open your server, then **Server Settings →
Discord Bridge**. The page shows which options your instance offers and walks
you through the one you pick.

- **Your instance's bot** (recommended when offered): click **Add to
  Discord**, choose your Discord server, confirm. Back in Harmony, pair the
  channels. There is no bot to create and nothing to install.
- **Hosted, your own bot:** paste your Discord bot token into that page. Of
  this guide you only need [Create the Discord bot](#1-create-the-discord-bot)
  and [Privacy](#privacy).
- **Run it yourself:** follow the steps below.

## Run it yourself

### 1. Create the Discord bot

1. Go to <https://discord.com/developers/applications> and click **New
   Application**. Give it a name (this is the name people see in Discord).
2. Open **Bot** in the left menu.
   - Click **Reset Token**, then **Copy**. This is your `DISCORD_TOKEN`.
     Keep it secret: anyone with it controls your bot.
   - Under **Privileged Gateway Intents**, switch on:
     - **Message Content Intent**: required.
     - **Server Members Intent**: needed for the Discord member list in
       Harmony (on by default in the bridge settings).
     - **Presence Intent**: only if you turn on presence sync in Harmony.
   - Click **Save Changes**.
3. Invite the bot to your Discord server. Harmony's Discord Bridge page shows
   an invite link once the bridge has started. To make the link yourself,
   replace `YOUR_APPLICATION_ID` (from **General Information**) in:

   ```
   https://discord.com/api/oauth2/authorize?client_id=YOUR_APPLICATION_ID&permissions=2252126768196672&scope=bot%20applications.commands
   ```

   This grants View Channels, Send Messages, Embed Links, Attach Files, Read
   Message History, Add Reactions, Manage Messages, Manage Webhooks, Manage
   Threads, Create Public Threads, Send Messages in Threads and Pin Messages.
   Manage Messages lets a message deleted on Harmony (by a moderator or by
   Harmony's AutoMod) disappear from Discord too; the two thread permissions
   carry threads across (bridge 2.4); Pin Messages pins the history import
   notice (bridge 2.6); Manage Threads locks, closes, pins and tags forum posts
   (bridge 2.9). For `/bridge clone-server`, use `permissions=2252126768196688`
   (adds Manage Channels).

   | Bot | Permission integer |
   |---|---|
   | Your own bot (run yourself, or hosted by your instance) | `2252126768196672` (`2252126768196688` with Manage Channels for `/bridge clone-server`) |
   | The instance's bot (**Add to Discord**) | `326954773568` (adds Use External Emojis) |

   A bot added before bridge 2.4 lacks the thread permissions, one added
   before 2.6 lacks Pin Messages, and one added before 2.9 lacks Manage
   Threads, until it is added again with the link above (or **Add to
   Discord**).

### 2. Get a setup code from Harmony

In Harmony: **Server Settings → Discord Bridge → Run it yourself**. Copy the
setup code (it looks like `HB-XXXX-XXXX-XXXX`). A code works once and expires
after 30 minutes; you can always generate a new one.

### 3. Install Docker

- **Windows or macOS:** install [Docker Desktop](https://www.docker.com/products/docker-desktop/)
  and start it.
- **Linux, VPS, Raspberry Pi (64-bit OS):** run
  `curl -fsSL https://get.docker.com | sh` (then log out and back in, or put
  `sudo` in front of the `docker` commands below).
- **NAS (Synology, QNAP, Unraid, TrueNAS):** use its container app (e.g.
  Synology Container Manager). See [On a NAS](#on-a-nas).

### 4. Start the bridge

Open a terminal (Windows: **PowerShell**; macOS: **Terminal**) and run this
one line, with your three values filled in:

```
docker run -d --name harmony-bridge --restart unless-stopped -v harmony-bridge:/data -e HARMONY_URL=https://har.mony.lol -e HARMONY_SETUP_CODE=HB-XXXX-XXXX-XXXX -e DISCORD_TOKEN=paste-your-token-here ghcr.io/y4my4my4m/harmony-discord-bridge:latest
```

- `HARMONY_URL` is the address of your Harmony instance (what you type in
  the browser).
- The bridge keeps its Harmony credentials in the `harmony-bridge` volume, so
  the setup code is only needed this first time.
- It starts again by itself after a reboot.

Check that it runs:

```
docker logs harmony-bridge
```

Within a minute Harmony's Discord Bridge page shows the bot as connected. If
the bot is in exactly one Discord server, that server is picked
automatically; otherwise pick it there.

### 5. Pair channels

Pair a Discord channel with a Harmony channel either:

- in Harmony, on the Discord Bridge page, or
- in Discord: type `/bridge link` in the Discord channel and choose the
  Harmony channel from the list (needs the Discord **Administrator**
  permission).

New messages flow from then on.

### With docker compose

Instead of `docker run`, download [`docker-compose.yml`](docker-compose.yml),
fill in the three values and run `docker compose up -d` in its folder.

### On a NAS

Create a container from the image
`ghcr.io/y4my4my4m/harmony-discord-bridge:latest`:

- environment variables `HARMONY_URL`, `HARMONY_SETUP_CODE`, `DISCORD_TOKEN`;
- a folder or volume mounted at `/data`. A folder must be writable by user id
  1000 (`chown 1000:1000 <folder>`);
- restart policy "unless stopped" / "always".

### Updating

```
docker pull ghcr.io/y4my4my4m/harmony-discord-bridge:latest
docker rm -f harmony-bridge
```

Then run the same `docker run` line as before; `HARMONY_SETUP_CODE` can be
left out. With compose: `docker compose pull && docker compose up -d`.

### Removing

```
docker rm -f harmony-bridge
docker volume rm harmony-bridge
```

Then delete the bridge in Harmony's Discord Bridge page and, if you like, the
application in the Discord Developer Portal.

## Settings

All settings are environment variables (`-e NAME=value`).

| Variable | Needed | Meaning |
|---|---|---|
| `HARMONY_URL` | yes | Your Harmony address, e.g. `https://har.mony.lol`. On the same machine as Harmony you can point it at bot-gateway directly (`http://localhost:3002`). |
| `HARMONY_SETUP_CODE` | first start | One-time code from Server Settings → Discord Bridge. A different code later replaces the saved credentials. |
| `DISCORD_TOKEN` | yes | Your Discord bot token. |
| `DATA_DIR` | no | Where credentials are kept. Default `/data` in Docker, otherwise the `data` folder next to the program. |
| `LOG_LEVEL` | no | `error`, `warn`, `info` (default) or `debug`. Only `debug` prints message contents. |
| `HEALTH_PORT` | no | Port of the `/health` status endpoint, default `8080`. `off` disables it. |
| `MAX_UPLOAD_MB` | no | Harmony files up to this many megabytes per message are uploaded to Discord; bigger ones are sent as a link. Default `8`. Discord's own limit for the server applies on top. `0` sends every file as a link. |
| `HARMONY_MEDIA_ORIGIN` | no | For a bridge on the same machine as Harmony: where to download Harmony files from instead of the public address, e.g. `http://127.0.0.1:8000` (Supabase's Kong). Saves the round trip through the internet or Cloudflare. |
| `BRIDGE_IMPORT_POLL_MS` | no | How often the bridge looks for history import jobs while import is turned on, in milliseconds. Default `10000`, minimum `1000`. |
| `BRIDGE_IMPORT_PAGE_DELAY_MS` | no | Pause between pages of Discord history while importing, to stay gentle on Discord's rate limits. Default `1000`, `0` for none; at most `10000` is waited. |

Which channels are paired and what is synced (member list, presence,
reactions, edits, deletions) is set in Harmony's Discord Bridge page; the
bridge picks up changes within seconds.

Presence (online, away, busy, offline and the custom status of Discord
members) is light on the network: only real changes are sent, at most every
5 seconds, and only for people in the bridged member list. Games, music and
other activities are not sent at all.

## What gets bridged

**Files.** Pictures, videos, voice notes and other files posted on Harmony are
uploaded to Discord as real attachments, so Discord shows them like any other
upload. Pictures are fetched in a resized version (at most 1600 pixels) when
Harmony offers one. Files above `MAX_UPLOAD_MB` (8 MB by default) or above the
Discord server's limit are posted as a short link with the file name and size
instead, without a preview of the link. Discord voice messages and audio files
arrive in Harmony as audio you can play there; Discord stickers arrive as
pictures (animated "Lottie" stickers as the text `[sticker: name]`), or as real
Harmony stickers once `/bridge sync-stickers` has copied the server's stickers; forwarded
Discord messages arrive with an italic *↪ Forwarded* line.

**Custom emoji.** Harmony's custom emoji appear on Discord as real emoji, in
messages and as reactions. The bridge uploads each one the first time it is
used to its Discord application ("application emojis"; Discord allows 2000 per
application, the bridge keeps at most 1900 and removes the least recently used
ones). Emoji pictures larger than Discord's 256 KB limit are taken in a smaller
version from Harmony, or shown as `:name:` when none fits. Animated Discord
emoji used as reactions stay animated in Harmony.

**Mentions.** Mentioning a Discord person from Harmony pings them on Discord.
`@everyone` and `@here` ping on Discord when their Harmony author may use them
(Mention Everyone; Harmony 1.7.0 or later). Nobody else is pinged: Harmony
users mentioned by name and roles show as text and notify nobody on Discord.
Role mentions show as the Discord role when the role is synced (permission
sync), channel mentions as the Discord channel when it is paired; otherwise as
`@Role` and `#channel`. From Discord, channel mentions of paired channels and
role mentions that pinged on Discord arrive as real Harmony mentions (roles
when synced), and `@name` typed by hand becomes a Harmony mention, except
inside e-mail addresses and links. An `@everyone` or `@here` that pinged on
Discord arrives as the Harmony mention, which notifies Harmony members when
the bridge's bot holds Mention Everyone on the Harmony server; otherwise it
arrives as text. `@everyone` needs the Harmony default role, which the bridge
learns from permission sync or `clone-server`.

**Threads.** A thread on either side is a thread on the other (Harmony 1.7.5
or later). A Discord thread started from a bridged message becomes a Harmony
thread on that message's copy, and the other way round; a thread without a
starter message is a standalone thread. Threads are created on their first
message or as soon as they are started, and edits, deletes and reactions
inside them follow. Threads that existed before the bridge are picked up when
someone next writes in them. On Harmony 1.7.6 or later the "started a thread"
notice names the Discord member who started the thread. Discord credits every
thread the bridge creates to its bot; a standalone thread started on Harmony
therefore hangs off a short message posted as its Harmony author (through the
channel webhook), so the channel shows that author rather than "Harmony Bridge
started a thread". The bot needs Create Public Threads and Send Messages in
Threads on Discord.

**Forums.** A Discord forum pairs with a Harmony forum (Harmony 1.9.10 or
later). A post on either side is a post on the other, with its title, its
first message and its replies; edits, deletes and reactions follow as in
threads. A post started on Harmony opens on Discord with its first message,
posted as its Harmony author through the forum's webhook. Tags pair by name:
each forum gets the tag names the other has, a post carries the tags of the
same names, and a tag both forums have takes Harmony's moderated setting
(only members who manage threads apply it). In a Discord forum that requires
a tag, a post started on Harmony without a tag of a Discord name opens with
the forum's first tag anyone may apply (with Manage Threads, its first tag);
when there is none, the post stays on Harmony until its tags change and the
bridge logs it once. That tag stays on Discord only. A tag removed on Harmony,
a post's last included, is removed on Discord; should Discord refuse a post
of such a forum without a tag, the post gets the forum's first tag Harmony
did not remove. A tag deleted on one side while the bridge is stopped
comes back from the other side at its next start.
Titles, locking, closing and pinning a post follow both ways. Of a post closed
long ago, Discord's opening or closing always follows; a new title, lock, pin
or tag follows when the bridge has seen the post since it started. Discord
closing an idle post on its own closes nothing on Harmony.
A post Harmony titles "Thread" in place of its own (Harmony's
AutoMod blocked the title, or its starter opted out, was erased with
`/bridge-privacy` or had left before a history import) keeps its title on
Discord. A Discord forum paired with a
Harmony text channel, or with a Harmony before 1.9.10, carries posts as
threads without tags; a Harmony forum paired with a Discord text channel
carries posts as threads, and messages outside a thread stay where they were
written. On Discord the bot needs Manage Threads to lock, close, pin and tag
posts, and Manage Channels to change the forum's tag list; without them those
changes stay on their side and the bridge logs it once. History import brings
a paired forum's existing posts too, under the same instance setting (see
below).

**Harmony permissions.** Bots hold no roles on Harmony: @everyone's
permissions in a paired channel are the bridge bot's there. The bot needs to
see the channel (a channel hidden from @everyone needs the bot's **Channel
access** to include it) and to send messages in it, which covers the threads
and posts it carries and their replies. Locking, closing, pinning and tagging
a post from Discord also take Manage Threads in the channel, and changing a
forum's tag list Manage Channels; a bot installed with Manage Channels holds
both unless @everyone's override on the channel denies them. A Discord thread
Harmony refuses for a missing permission is logged once, naming the
permission; its messages stay on Discord, and the bridge asks again after 10
minutes, when the thread is renamed, or when it restarts.

**Moderation.** Deleting a Discord message removes its copy on Harmony,
including bulk deletes ("purge"). Deleting a Discord person's message on
Harmony removes it on Discord too, when the bot has the Manage Messages
permission there; bridges added before version 2.2 get it by adding the bot
again (**Add to Discord**, or the own-bot invite link above). Without it the message stays on Discord and the
bridge logs it once per channel.

**Spam protection.** One Discord person can send at most 8 messages per 10
seconds in a channel and 30 per minute across channels to Harmony; the same
text sent again within 30 seconds is dropped. Dropped messages are counted in
the log, without their contents. Harmony's AutoMod also applies its flood and
duplicate rules to each Discord person; a message it blocks is not retried
and is counted in the log the same way. A Discord thread or post whose
title it blocks opens on Harmony titled "Thread" and its messages cross,
each judged on its own; the title stays as written on Discord.

## Discord commands

- `/mention` (or `/m`): mention Harmony users from Discord, with autocomplete.
- `/bridge status`: paired channels and any problems, in plain language.
- `/bridge link` / `/bridge unlink`: pair or unpair the current channel.
- `/bridge clone-server`: create a Harmony channel for every Discord channel
  (and optionally the roles) and pair them. Never overwrites; safe to re-run.
  On Harmony 1.9.10 or later a Discord forum becomes a Harmony forum with its
  guidelines, settings (required tag, sort, layout, unicode default reaction)
  and tags; a Harmony channel is reused only for a channel of the same kind.
  A channel @everyone cannot view on Discord is hidden from @everyone on Harmony
  before it is paired; when that fails, it stays unpaired and the reply says so.
  The bridge bot relays a hidden channel only when the bot's **Channel access**
  in Harmony's server settings is set to selected channels that include it.
- `/bridge sync-order`: copy Discord's channel and category order to Harmony.
- `/bridge sync-perms`: copy Discord roles and the permissions of every linked channel to Harmony.
- `/bridge import-emojis [dry_run]`: shortcut for `sync-emojis mode:add` (Harmony 1.6.25+): copies the server's custom emoji into the Harmony server under the same names. A rerun adds only new ones; a Harmony emoji with the same name that isn't linked is reported as a name clash instead of being linked. Added emoji are one emoji on both sides, so reactions with it count together. On a Harmony before 1.9.7 it falls back to the older import, which links same-name emoji and copies at most 250 per run.
- `/bridge sync-emojis [mode] [dry_run]`: copy the Discord server's emoji to Harmony and keep them up to date (Harmony 1.9.7+).
- `/bridge sync-stickers [mode] [dry_run]`: the same for stickers (Harmony 1.9.7+). Lottie stickers, names under 2 characters and files Harmony refuses (over 512 KB, over 320 × 320, animation over 5 s, unsupported image) are skipped and listed. A dry run cannot tell which files Harmony will refuse. If "max stickers per server" is 0, server stickers are off and nothing happens.
- `/bridge sync-sounds [mode] [dry_run]`: the same for the soundboard (Harmony 1.9.7+). Harmony allows 48 sounds per server. A sound's custom emoji is carried over when that emoji is on Harmony; run `/bridge import-emojis` first.
- `/bridge import-history`: import a channel's old Discord messages into Harmony (Harmony 1.9.7+; see below). `action:` is `start` (default; asks before it begins), `status` or `cancel`; `scope:` is `channel` (default; inside a thread, its parent channel) or `all` bridged channels.
- `/bridge-privacy opt-out | opt-in | status | erase`: for every member, about their own messages (Harmony 1.9.7+; see [Privacy](#privacy)).

`/bridge` needs the Discord **Administrator** permission. `/bridge-privacy` needs none.

A command of a newer Harmony appears only when the instance has it: the bridge
asks the gateway which features it has and registers commands to match. After
an instance upgrade the new commands appear on the bridge's next connection.

### Sync modes

`sync-emojis`, `sync-stickers` and `sync-sounds` take the same `mode`:

| Mode | What it does |
|---|---|
| `merge` (default) | Adds what is new on Discord and updates what the bridge copied before (name; a sticker's description; a sound's volume and emoji). Removes nothing. |
| `mirror` | Merge, and removes what the bridge copied from a Discord item that has since been deleted there. Asks Confirm/Cancel first (60 s, only you can press), listing every removal. |
| `add` | Only adds what is new. |

- **A member's upload is never removed or replaced.** No mode removes or
  replaces an emoji, sticker or sound that someone uploaded on Harmony. When it
  has the name of a Discord one, the run lists a name clash and leaves both as
  they are: rename or delete the Harmony one to take Discord's. A member's emoji
  that `/bridge import-emojis` linked to a Discord emoji by name before 2.6.0 is
  renamed when the Discord emoji is.
- **Nothing follows Discord on its own.** A sticker, emoji or sound deleted on
  Discord stays on Harmony until someone runs the sync with `mode:mirror`.
- **What a person removed stays removed.** An emoji a Harmony moderator removed
  is not restored; one the bridge itself removed (mirror) comes back when the
  Discord emoji still exists. A sticker or sound a person deleted on Harmony,
  and an emoji an instance admin purged, are not copied again (Harmony 1.9.8+);
  the sync lists them as "left removed".
- Harmony enforces both rules as well and the bridge reports its refusals as
  "kept", not as failures.
- Removed emoji keep showing in old messages, and an instance administrator can
  restore them. A removed sticker leaves the sticker list; old messages keep
  showing it. Harmony keeps the 500 emoji and 60 stickers removed last and
  deletes older ones with their images. A removed sound is deleted.
- An emoji a person restored after the bridge removed it stays: mirror does
  not remove it again.
- `dry_run` lists the changes and makes none.
- Two Discord emoji or stickers with the same name (ignoring case): the older
  one is copied, the other is listed as skipped.
- Items beyond the server's emoji or sticker limit are skipped and listed.
- One run per server and kind at a time. A rerun finishes whatever failed.

## Importing old messages

Messages written before a channel was bridged can be copied into Harmony.

**Requirements**

- Harmony 1.9.7 or later, with history import turned on by the instance
  administrator (it is off by default). The setting has two levels: bridges
  run by their server's owner with their own Discord application, or every
  bridge (Harmony 1.9.8 and bridge 2.8.0), the instance's bot and own-bot
  hosted bridges included. A bridge Harmony does not admit shows no import
  command.
- In host mode the instance bot's bridges import one channel at a time between
  them, on their one Discord login; each own-bot hosted bridge imports one at
  a time of its own. `BRIDGE_IMPORT_POLL_MS` and `BRIDGE_IMPORT_PAGE_DELAY_MS`
  apply to every bridge of the process.
- The channel's pair brings Discord messages to Harmony (direction "both" or
  "Discord → Harmony"), and the Harmony channel is not encrypted.
- The bot has the **Message Content** intent and can read the channel's
  history on Discord.

**Starting one**

- In Discord: `/bridge import-history` in the channel, or `scope:all`. The
  command lists the channels and asks Confirm/Cancel before anything starts.
  It covers only channels whose history you can read yourself (View Channel
  and Read Message History); with `scope:all` the others are left out and
  named. Your Discord account is recorded as the one who
  started it. `action:status` shows the state, percent and number of messages;
  `action:cancel` stops it.
- In Harmony: Server settings → Discord Bridge, for one channel or all paired
  channels. A channel whose history @everyone cannot read on Discord (no View
  Channel or no Read Message History) is private: Harmony marks it with a lock
  and its start asks for a second confirmation naming the private channels.
  Without that confirmation (or from a Harmony before 1.9.8) the job fails with
  `discord_approval_required`; `/bridge import-history scope:all` on Discord
  then starts every channel the person running it can read, in one command.

When an import starts, the bot posts and pins one notice in the Discord
channel: the channel is bridged to Harmony, older messages are being copied,
and `/bridge-privacy` opts out or erases. The notice is sent silently (no push
notification), and the bot deletes Discord's "pinned a message" line its pin
adds. Each job posts it once; a job that finds the bot's notice among the pins
posts none, so with Pin Messages a channel keeps one notice. The import runs
all the same when the bot cannot post or pin (the log says so). A forum has no
messages to pin: the bot opens one post titled "Bridged to Harmony" there
instead, silently, and opens none while its post is among the forum's active or
latest archived posts.

There is no undo button. What is imported stays on Harmony until it is deleted
there, or until its author erases their own messages with `/bridge-privacy erase`.

**What is imported**

Normal messages and replies of current members of the Discord server, with
their original time, author, edit time, embeds, stickers, custom emoji and
attachments; pinned state (up to Harmony's 50 pins per channel; further pins
are skipped and counted); and public threads with their messages. Replies are
linked to their original afterwards. Voice and stage channels import their
text chat (they have no threads). A forum (bridge 2.9.0, Harmony 1.9.10)
imports its posts, active and archived: each post's title, first message and
replies, its tags (by name onto the Harmony forum's), and its lock, close and
pin; paired with a Harmony text channel, its posts import as threads. With
Harmony 1.9.10 a thread or post keeps its Discord auto-archive duration, and
one open on Discord stays open on Harmony until it has been idle that long.

Imported messages notify no one. A `@name`, `@everyone`, `@here` or role ping
in an imported message is plain text on Harmony.

**What is skipped**

- Messages of anyone who is not a member of the Discord server now: people
  who left or were banned, and deleted accounts.
- Messages of members who opted out with `/bridge-privacy`.
- Messages of bots and webhooks, and system messages (joins, boosts, pin
  notices and so on).
- Messages of the last five minutes, which the live relay carries.
- Private threads. They are never imported and never relayed live either:
  Harmony has no private threads, so everyone in the channel could read them.
- Reactions.
- Messages already in Harmony. An import can be re-run or resumed after a
  restart without duplicates.
- Forum, media and category channels: the job fails with
  `discord_channel_unsupported`.

The import's status counts the messages left out because of their author.

A bridge runs one import at a time, and the instance limits how many run at
once across its bridges; a job waits its turn. `BRIDGE_IMPORT_POLL_MS` and
`BRIDGE_IMPORT_PAGE_DELAY_MS` tune the pace. Stopping the bridge pauses a
running import at once; it resumes where it stopped.

## Troubleshooting

Harmony's Discord Bridge page and `/bridge status` list problems with the fix.
The same codes appear in `docker logs harmony-bridge` and at
`http://localhost:8080/health` (inside the container).

| Problem | What it means | Fix |
|---|---|---|
| `discord_token_invalid` | Discord rejected the bot token. | Developer Portal → Bot → **Reset Token**, then recreate the container with the new `DISCORD_TOKEN` (hosted: paste it in Harmony). |
| `intent_missing` | A Privileged Gateway Intent is off (Message Content, Server Members or Presence). | Developer Portal → Bot → switch the named intent on, **Save**. The bridge picks it up within a few minutes. |
| `no_guild` | The bot is in no Discord server. | Invite it with the link from step 1. |
| `guild_not_selected` | The bot is in several Discord servers. | Pick one in Harmony's Discord Bridge page. |
| `bot_not_in_guild` | The bot left (or was kicked from) the chosen Discord server. | Invite it again, or pick another server. With the instance's bot: click **Add to Discord** again. |
| `channel_not_visible` | The bot cannot see a paired Discord channel. | Give the bot **View Channel** on it (channel settings → Permissions). |
| `cannot_send` | The bot cannot post in a paired channel. | Give the bot **Send Messages** on it. |
| `cannot_manage_webhooks` | Harmony messages appear under the bot's name instead of the author's. | Give the bot **Manage Webhooks** on that channel. |
| `harmony_auth_failed` | Harmony rejected the bridge's credentials (bridge deleted, or a newer setup code was used elsewhere). | Generate a new setup code and recreate the container with it. |
| `harmony_channel_missing` | A paired Harmony channel was deleted. | Unpair it and pair another channel. |
| `harmony_channel_encrypted` | A paired Harmony channel is end-to-end encrypted; bridges cannot read it. | Pair a channel without end-to-end encryption. |
| `rate_limited` | Discord or Harmony slowed the bridge down; some messages were dropped after retries. | Usually passes by itself. |
| `discord_unreachable` | No connection to Discord. | Check the machine's internet connection. |
| `harmony_unreachable` | No connection to Harmony. | Check `HARMONY_URL` and the internet connection. |

Other messages:

- **"Harmony Discord bridge is not configured"**: `HARMONY_URL`,
  `HARMONY_SETUP_CODE` or `DISCORD_TOKEN` is missing.
- **"Harmony refused the setup code"**: the code was already used or is older
  than 30 minutes. Generate a new one.
- **"Cannot write /data/credentials.json"**: the `/data` folder is not
  writable. Use a named volume (`-v harmony-bridge:/data`) or
  `chown 1000:1000` the folder.

## Privacy

- **Members decide about their own messages** (Harmony 1.9.7+). Every member
  of the Discord server can run `/bridge-privacy`; only they see the answer.
  - `opt-out`: their messages, edits and reactions in this server are no longer
    sent to Harmony, and a history import skips them. Opting out also removes
    them from the Harmony server's Discord member list, and their presence is
    no longer sent. When another member mentions them, the mention reaches
    Harmony as plain text. A thread or forum post they start is titled
    "Thread" on Harmony and keeps their title on Discord. Deleting a message on Discord still deletes its
    Harmony copy. Messages already on Harmony stay.
  - `erase`: deletes their bridged and imported messages on Harmony for this
    server and opts them out. It asks first and cannot be undone. Their
    Discord messages are not touched.
  - `opt-in`: lets their messages through again, from then on. Earlier ones,
    erased or sent while opted out, are not copied afterwards, by history
    import either (Harmony 1.9.7).
  - `status`: shows where they stand.

  A Harmony server manager can also remove a Discord member from the bridge
  (Server settings → Discord Bridge). `opt-in` does not lift that; only a
  manager can restore them, and the command says so.
- The bridge reads every Discord channel the bot can see. **Give the bot
  access only to the channels you bridge**: deny its role View Channel
  elsewhere.
- With **hosted** bridges, the Harmony instance operator holds your bot token
  and could read any channel the bot can see. Run it yourself if that matters.
- With **the instance's bot**, the bot belongs to the instance operator, who
  could likewise read every Discord channel you give it access to.
- Logs contain ids and counts, not message contents, unless `LOG_LEVEL=debug`.
- Credentials are stored in `/data/credentials.json`, readable only by the
  bridge's user.

---

## For developers

### Layout

| Path | Role |
|---|---|
| `src/index.ts` | Entry: picks the mode (self, host, legacy v1), health endpoint, signals. |
| `src/env.ts` | Environment → launch plan; the "not configured" message. |
| `src/v2/launch.ts` | Self mode (probe, redeem, run one bridge) and host mode (run many). |
| `src/v2/endpoints.ts` | `HARMONY_URL` → bot-gateway REST and WebSocket URLs. |
| `src/v2/credentials.ts` | Setup-code redeem, `credentials.json` (0600). |
| `src/v2/BridgeApi.ts` | `/bridge/v2` client: redeem, config, status, pairs, hosted. |
| `src/v2/V2Bridge.ts` | One v2 bridge: config refresh (60 s + `BRIDGE_CONFIG_UPDATE`), status heartbeat (30 s). |
| `src/v2/V2Directory.ts` | `/config` as a pair directory; settings defaults. |
| `src/v2/HostRunner.ts` | Host mode reconciliation of `/hosted` (own-bot bridges). |
| `src/v2/WorkerHostedInstance.ts` | One own-bot bridge in a worker thread: heap limit, crash and hang restarts with backoff. |
| `src/v2/hostedWorker.ts` | Worker thread entry: one V2Bridge; protocol in `hostedWorkerProtocol.ts`. |
| `src/v2/InstanceHost.ts` | Host mode reconciliation of `/hosted/instance` (instance bot bridges). |
| `src/v2/selfCheck.ts` | Guild/channel permission snapshot, status payload. |
| `src/problems.ts` | Problem codes, detection, plain-language text. |
| `src/runtime/BridgeRuntime.ts` | One bridge: its Discord client (own or shared) + one Harmony connection; message, reaction, edit and delete bridging. |
| `src/runtime/discordConnection.ts` | One Discord client per token: intent selection, preflight, login, close codes, backoff. |
| `src/runtime/SharedDiscordClient.ts` | The instance bot: one client for many bridges, events routed by guild. |
| `src/runtime/presenceDeltas.ts` | Presence mapping and `BRIDGE_PRESENCE_UPDATE` batching. |
| `src/runtime/commands.ts` | Slash commands. |
| `src/runtime/PairDirectory.ts` | Interfaces shared by the YAML and API configurations. |
| `src/v1/runV1.ts`, `src/ChannelMapper.ts` | Legacy `bridge-config.yml`. |
| `src/HarmonyClient.ts` | bot-gateway WebSocket (IDENTIFY, events) and REST (`/api/v1`). |
| `src/MessageTranslator.ts` | Discord ↔ Harmony message parts. |
| `src/runtime/outboundMedia.ts` | Harmony files as Discord attachments: upload budget, render URLs, `HARMONY_MEDIA_ORIGIN`. |
| `src/runtime/appEmojis.ts` | Harmony custom emoji as Discord application emojis (upload, map in `/data/app-emojis`, LRU). |
| `src/runtime/antiSpam.ts` | Per Discord author rate limit and duplicate filter. |
| `src/http.ts` | Bounded retry (429 `Retry-After`, 5xx on idempotent calls), backoff. |

### From source

Node 20 or newer.

```bash
npm ci
HARMONY_URL=http://localhost:3002 HARMONY_SETUP_CODE=HB-... DISCORD_TOKEN=... DATA_DIR=./data npm run dev
npm test            # vitest
npm run typecheck
npm run build && npm start
```

`.env` in the working directory is read too.

### bot-gateway contract

`/bridge/v2` on bot-gateway (`<HARMONY_URL>/bot-gateway` behind the standard
proxy):

- `POST /redeem {code}` → bridge credentials (no auth).
- `GET /config`, `POST /status`, `POST /pairs`, `DELETE /pairs/:discord_channel_id`
  with `Authorization: Bot <harmony_token>`.
- `GET /hosted` and `GET /hosted/instance` with `X-Bridge-Host-Secret` (host
  mode).
- Gateway event `BRIDGE_CONFIG_UPDATE` triggers an immediate `/config` fetch.
- `/imports` (history import) and `/privacy` (opt-outs, erase), Harmony 1.9.7.
  `/config` says whether this bridge may import (`history_import`) and carries
  `privacy_version`, which changes with the server's opt-out list.

The gateway lists its features as `capabilities` in `READY` and
`GET /api/v1/users/@me`: `bridge_sound_sync`, `bridge_emoji_sync`,
`bridge_sticker_sync`, `bridge_history_import`, `bridge_privacy`. A feature
that is not listed is not offered.

Messages use the ordinary bot API (`/api/v1`) and WebSocket gateway. The
member list goes out as `REGISTER_BRIDGE_DATA` (op 6) when membership or
member details change; presence changes go out as `BRIDGE_PRESENCE_UPDATE`
(op 7, `{updates: [{id, presenceStatus, customStatus}]}`), at most every 5 s.

### Host mode (instance operators)

One container runs every bridge your instance hosts: the communities that
chose your instance's bot (see [below](#your-instances-bot)), and the ones
that pasted their own bot token (turn hosting on in the Harmony admin
settings). Set the same `BRIDGE_HOST_SECRET` on bot-gateway and here:

| Variable | Meaning |
|---|---|
| `BRIDGE_MODE` | `host` |
| `HARMONY_URL` | bot-gateway, e.g. `http://bot-gateway:3002` on the Docker network, or the public address. |
| `BRIDGE_HOST_SECRET` | Shared secret for `GET /bridge/v2/hosted`. |
| `HARMONY_PUBLIC_URL` | Public Harmony address, when `HARMONY_URL` points at bot-gateway directly. |
| `HARMONY_MEDIA_ORIGIN` | Kong as the container reaches it, e.g. `http://supabase-kong:8000` on the Docker network or `http://127.0.0.1:8000`. Files and emoji whose address starts with the public Harmony address are downloaded from here instead (same path and signed query). Kong routes by path, so the different host name does not matter. |
| `BRIDGE_HOSTED_ISOLATION` | `worker` (default): each own-bot bridge runs in its own thread. `inline`: all on the main thread. |
| `BRIDGE_HOSTED_HEAP_MB` | Memory limit of each own-bot bridge thread, in MB. Default `256`, minimum `64`. |
| `DATA_DIR`, `LOG_LEVEL`, `HEALTH_PORT`, `MAX_UPLOAD_MB`, `BRIDGE_IMPORT_POLL_MS`, `BRIDGE_IMPORT_PAGE_DELAY_MS` | As above. |

The container can run on any machine that reaches `HARMONY_URL`. The lists
are re-read every 60 s: new bridges start, removed ones stop, changed tokens
restart. `/health` is 200 while the lists load and reports each bridge.

Each own-bot bridge runs in its own thread with its own memory limit. A
bridge that runs out of memory, crashes, or stops responding for 2 minutes
ends alone and restarts after about 5 s, doubling to at most 5 minutes while it
keeps failing; the others keep running. `/health` shows each bridge's
`restarts` and `last_exit` (time and reason). A thread costs about 50 MB.
Instance bot bridges share one Discord login and run together on the main
thread, so the container's own memory limit is their safety net.

#### Your instance's bot

Nothing changes in the container: the same `BRIDGE_MODE=host` setup runs it
as soon as it is turned on in Harmony. Everything else is set in **Harmony →
Admin → Discord bridge**:

1. At <https://discord.com/developers/applications> create an application
   (the name is what communities see in Discord).
2. **OAuth2:** add the redirect URI shown on Harmony's admin page.
3. **Bot:** switch on **Public Bot** and **Requires OAuth2 Code Grant** (the
   bot then joins a Discord server only through Harmony's **Add to Discord**
   button). Under **Privileged Gateway Intents** switch on **Message Content
   Intent** (required) and **Server Members Intent** (member lists).
   **Presence Intent** only if you turn presence on in Harmony.
4. Copy the **Application ID**, the **Client Secret** (OAuth2) and the **Bot
   Token** (Bot → Reset Token) into Harmony's admin page, and switch the
   instance bot on.

The bot asks for View Channels, Send Messages, Read Message History, Embed
Links, Attach Files, Add Reactions, Use External Emojis, Manage Messages,
Manage Webhooks, Manage Threads, Create Public Threads and Send Messages in
Threads (permission integer `326954773568`, Harmony 1.9.10). Communities that
linked earlier lack the newer permissions until they click **Add to Discord**
again: before version 2.2 deletions on Harmony stay on Discord, before 2.4
threads do not cross, before 2.9 the lock, close, pin and tags of forum posts
made on Harmony stay on Harmony.

Harmony's custom emoji are uploaded to the instance bot's application and
shared by every community: one map in `/data/app-emojis/<application id>.json`.

All communities share one connection to Discord. Server Members is used when
any community syncs its member list; Presence only when the presence switch
in Harmony is on and a community syncs presence. Changing what is needed
reconnects the bot once for everyone; communities joining or leaving do not.

When a community deletes its bridge or links another Discord server, the bot
leaves the old Discord server after 10 minutes. It never leaves while Harmony
cannot be reached.

Discord limits a bot that is not verified to 100 servers. Past that, apply
for verification in the Developer Portal. The privileged intents (Message
Content is needed; Server Members for member lists; Presence is rarely
granted) are reviewed separately, once more than 10,000 people can see the
app across its servers (Discord's rule since June 2026; one large server can
cross it). The portal then gives the app or team owner 90 days to apply; the
bot keeps working during the review.

### Behavior notes

- Harmony → Discord posts through a channel webhook named "Harmony Bridge"
  (author name and avatar). Without Manage Webhooks, or when a webhook post
  fails for any reason, it posts as the bot, as `**Name**: message`. A webhook
  deleted on Discord is created again once. The webhook's own avatar is the
  Harmony instance icon.
- The author name is the Harmony server nickname, else the display name,
  else the username. Discord refuses names containing "clyde" or "discord";
  those words are removed, and an empty name becomes "Harmony user".
- Links the Harmony author marked "no preview" are posted as `<link>`; when
  every link in the message is like that, the Discord message carries
  SUPPRESS_EMBEDS.
- Pictures with a signed `render_url` (Harmony 1.6.16, JPEG and PNG in
  private storage) are uploaded from that resized version; when it fails,
  from `url`.
- Uploaded files are recorded in the Harmony message metadata
  (`discord_uploaded_files`, by storage path) so an edit does not add links
  for them.
- `REGISTER_BRIDGE_DATA` (op 6) goes out at most every 5 s and presence
  updates (op 7) at most every 5 s. bot-gateway closes a connection that sends
  more than 120 frames per minute (close code 4008); the bridge reconnects
  with a growing delay and reports `rate_limited`.
- Messages over 2000 characters are split at line breaks or spaces; code
  blocks are closed and reopened across the split.
- Edits, deletions and reactions on a message the bridge did not relay in this
  run (an imported one, or one from before a restart) are matched by the
  Discord ids stored in the Harmony message metadata (`discord_message_id`,
  `discord_message_ids`, `discord_via_webhook`), both ways, on Harmony 1.9.7 or
  later. On an older Harmony only messages relayed in this run follow.
- A Discord update that is not an edit (a thread started on the message,
  embeds loaded, a pin) is not relayed as one.
- A Harmony reaction shows as one bot reaction on Discord; it is removed when
  the last Harmony user removes theirs.
- Rate-limited requests are retried within bounds (`Retry-After`, at most 60 s
  per wait, 4 attempts); a message dropped after that is counted in the log
  and reported as `rate_limited`.

### Attachments

Discord CDN links expire (~24–72 h). The instance admin chooses the policy in
Admin Panel → Configuration → Chat → **Bridge attachments**
(`bridge_attachment_mode`), enforced by bot-gateway:

| Mode | Behavior |
|---|---|
| **link** (default) | Stores the Discord CDN URL; it breaks when it expires. |
| **refresh** | Re-signs an expired URL on demand when someone views it (no disk use). |
| **mirror** | Copies the file into Harmony storage on arrival (permanent, uses disk). |

### Legacy YAML configuration (v1)

Bridges set up before v2 use `config/bridge-config.yml` and keep working
unchanged; the bridge uses it when `HARMONY_URL` is not set. The file is
looked up at `./config/bridge-config.yml` in the working directory, then next
to the program (`BRIDGE_CONFIG` overrides the path). Copy
[`config/bridge-config.example.yml`](config/bridge-config.example.yml) to
start. Permission-sync state goes to `data/permission-sync.yml` beside the
`config` folder. The `/health` endpoint is off unless `HEALTH_PORT` is set
(the Docker image sets it).

`harmony:` takes three URLs:

- `gatewayUrl`: WebSocket, e.g. `wss://har.mony.lol/bot-gateway/gateway`, or
  `ws://localhost:3002/gateway` on the same machine.
- `apiUrl`: REST base without `/api/v1`, e.g. `https://har.mony.lol/bot-gateway`
  or `http://localhost:3002`.
- `baseUrl`: the public Harmony site (used for `@user@domain` mentions).

`bridges:` pairs several Discord servers with Harmony servers under one bot;
see the example file. Settings:

```yaml
settings:
  syncReactions: true
  syncEdits: false
  syncDeletes: false
  syncPresence: true      # needs Server Members + Presence intents
  cloneRoles: false
  syncPermissions: false  # mirror Discord role/channel overrides into Harmony
```

In Docker, mount `./config:/app/config` and `./data:/app/data` (writable by
uid 1000) and leave the v2 variables unset. Nginx/Caddy setup for bot-gateway:
[BOT_GATEWAY_SETUP.md](https://github.com/y4my4my4m/harmony/blob/master/docs/BOT_GATEWAY_SETUP.md).

## License

AGPL-3.0
