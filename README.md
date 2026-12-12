# 🐠 Clown Fish — Discord Plugins for Vencord

[![Clown Fish Discord Plugins Overview](screenshots/plugin-overview.gif)](screenshots/plugin-overview.mp4)

> 🎥 **[Watch the full 1080p60 overview video (`plugin-overview.mp4`)](screenshots/plugin-overview.mp4)**

![VC Plugins](screenshots/banner.png)

A complete **Vencord** plugin suite for **Discord Desktop** featuring a unified **Clownfish Hub** command palette (**Dark & White mode**), **Notifications Killer**, **Find Member**, **Voice Manager**, **Voice Changer**, **Voice Transcript**, **Voice Tagger**, **SafeSend**, and **ColorText**.

---

### 🐠 1 · Clownfish Hub & Find Member (`VcQuickKick`)
One compact **Clownfish icon** in Discord's top-right titlebar (so long server names never get crowded) opens a **Dark & White mode** command-palette launcher (`↑↓`, `↵`, `ESC`, live search & category pills) for all your tools:

- **Find Member:** Search members by username, nickname, or user ID across every server you're in. Includes a compact discovery home with **Active in Voice & Recent** avatar circles, quick filters (`In Voice`, `Tagged`, `Recent`, `Server`, `Friends`), quick tools (`By ID`, `In VC`, `Bulk`, `Join Log`), and saved **Your Searches**.

![Clownfish Hub & Find Member](screenshots/clownfish-hub.png)

- **Voice Manager:** Lock, hide, claim, rename, set user limits, bulk kick / reject / permit, review a searchable VC join log, auto-detect bot prefixes/dialects, and one-click **✕** reject buttons on voice members and call tiles.

![Voice Manager](screenshots/voice-manager.png)

![Call view](screenshots/call-view.png)

![VC controls](screenshots/vc-controls.png)

![Join log and bulk actions](screenshots/manage.png)

### 🔕 2 · Notifications Killer (`notificationsKiller`)
True server notification, mass-ping, and badge silencer for Discord Desktop — fixes the red mention pills and `Suggested` channel pings that still leak through Discord's native mute:

- **Kill per-server or all servers by default** (DMs and friend requests are never blocked).
- **Native Discord Lockdown:** Automatically sets `Mute`, `Nothing`, `Suppress @everyone and @here`, `Suppress All Role @mentions`, `Suppress Highlights`, and `Mute New Events` (including when joining new servers).
- **Local Desktop & Badge Shield:** Stops desktop notification popups, ping sounds, taskbar flashes, red server/channel/Suggested badges, and white unread dots.
- **Member `@mention` Exclusions (ON/OFF):** Keep real members who directly `@tag` you coming through while blocking `@everyone`, `@here`, and `@role` spam — plus a separate toggle for bot `@mentions`.
- **Clickable `ⓘ` Info Icons & Dark/White Manager:** Searchable server list, bulk `Kill all` / `Allow all` / `Lock native` / `Ack badges`, optional mobile read-sync (`auto-ack`), and a live **Blocked Log** with jump-to-channel.

![Notifications Killer](screenshots/notifications-killer.png)

### 🏷 3 · Voice Tagger (`VcTagger`)
Tag users (or auto-detect keywords from your Discord notes on them), show colored warning badges in voice channels, member lists, and chat, get alerts when tagged users join your VC, and auto-reject them with **VcQuickKick**.

![Voice Tagger](screenshots/voice-tagger.png)

### 🎙 4 · Voice Changer (`voiceChanger.discordDesktop`)
Real-time Fish Audio voice relay for Discord voice channels and DM calls via VB-CABLE:

- Uses **Ahmed (Male, Arabic)** by default or any custom Fish Audio voice model ID.
- Choose your physical microphone and spoken language (`Match my speech`, Arabic, English) directly from the Clownfish Hub.
- Includes a built-in **Test cable output** check in settings.

![Voice Changer](screenshots/voice-changer.png)

### 📝 5 · Voice Transcript (`VcTranscriber`)
Live, private on-device speech-to-text inside Discord:

- Powered by **Moonshine / Whisper** running locally inside Discord — audio never leaves your PC.
- Shows who said what by nickname with timestamps, plus join/leave events, search/scroll, and 1-click **Copy**.

![Voice Transcript](screenshots/voice-transcript.png)

### 🔒 6 · SafeSend (`safeSend`)
Protect your messages in any text channel or DM:

- **Self-destruct timer:** Automatically delete your messages after `10s`, `1m`, `5m`, `1h`, or `24h` (persisted across restarts).
- **Edit logger warning:** Warns before editing and offers **Delete + resend** instead.
- **Bulk deleter:** Clean up your messages (or everyone's with Manage Messages) by time range in the background.

![SafeSend Showcase](screenshots/safesend-showcase.png)

![SafeSend](screenshots/safesend.png)

### 🎨 7 · ColorText (`colorText`)
Send colored, gradient, or rainbow ANSI text from the chat bar, or render styled text as a PNG image so mobile users see the exact colors too.

![ColorText Showcase](screenshots/colortext-showcase.png)

![ColorText](screenshots/colortext.png)

---

## Install

**1.** Install [Git](https://git-scm.com/download/win) and [Node.js](https://nodejs.org) (LTS), then open **PowerShell** and run:

```powershell
npm install -g pnpm
```

**2.** Clone Vencord and **Clown Fish — Discord Plugins**:

```powershell
cd $HOME\Desktop
git clone https://github.com/Vendicated/Vencord
git clone https://github.com/1devaz/Clown-Fish-Discord-Plugins vc-plugins
cd Vencord
```

Copy the plugin folders into `Vencord/src/userplugins`:

```powershell
Copy-Item ..\vc-plugins\notificationsKiller, ..\vc-plugins\vcQuickKick, ..\vc-plugins\vcTagger, ..\vc-plugins\vcTranscriber, ..\vc-plugins\safeSend, ..\vc-plugins\colorText, ..\vc-plugins\voiceChanger.discordDesktop -Destination src\userplugins -Recurse -Force
```

*(If you're using **VoiceChanger**, install its extra dependencies once inside `Vencord`: `pnpm add -Dw @msgpack/msgpack ws @types/ws` and set `FISH_API_KEY`.)*

**3.** Build and inject Vencord (pick your Discord install and press **Install**):

```powershell
pnpm install
pnpm build
pnpm inject
```

**4.** Fully quit Discord and reopen it. Go to **Settings → Vencord → Plugins** and enable:
- **VcQuickKick** *(includes the Clownfish Hub, Find Member & Voice Manager)*
- **Notifications Killer**
- **VcTagger**, **VcTranscriber**, **VoiceChanger**, **SafeSend**, **ColorText**

> **Already have Vencord?** Run step 2's `Copy-Item`, then `pnpm build`, and restart Discord. Your settings and themes are kept.

---

## Update

```powershell
cd $HOME\Desktop\Vencord
git -C ..\vc-plugins pull
Copy-Item ..\vc-plugins\notificationsKiller, ..\vc-plugins\vcQuickKick, ..\vc-plugins\vcTagger, ..\vc-plugins\vcTranscriber, ..\vc-plugins\safeSend, ..\vc-plugins\colorText, ..\vc-plugins\voiceChanger.discordDesktop -Destination src\userplugins -Recurse -Force
pnpm build
```

Then restart Discord.

---

## Voice Changer Setup Notes

1. Install **VB-Audio Virtual Cable** and set Discord's **Voice & Video → Input Device** to **CABLE Output (VB-Audio Virtual Cable)** with **Voice Activity** enabled.
2. Put your `FISH_API_KEY` in the environment (or `Desktop/dtalky/.env`, or set `VOICE_CHANGER_ENV_FILE`).
3. Open **Clownfish Hub → Voice Changer** to toggle On/Off, select your physical microphone, and pick your language.

## Notes

- Source code only: no `.exe`, no hidden binaries. VcTranscriber's one-time model download comes from Hugging Face and its speech runtime from jsDelivr.
- Client mods are against Discord's Terms of Service. Use at your own risk.
- License: GPL-3.0-or-later, same as Vencord.

---

## Keywords & Topics (SEO)

`clown fish discord plugins` · `clown fish discord pluggins` · `clownfish discord plugin` · `vencord plugins` · `vencord userplugins` · `discord desktop plugins` · `discord notification killer` · `discord mute everyone and here` · `discord block role mentions` · `discord hide red unread badge` · `discord stop suggested channel pings` · `discord disable server notifications permanently` · `discord find members across servers` · `discord search user id` · `discord voice channel manager` · `discord temp voice kick reject permit` · `discord voice changer vb cable` · `discord fish audio voice changer` · `discord live speech to text` · `discord whisper voice transcriber` · `discord voice tagger` · `discord self destruct messages` · `discord colored text ansi` · `discord command palette dark light mode`
