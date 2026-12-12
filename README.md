# <img src="screenshots/clown-fish.png" width="34" align="absmiddle" alt="Clown Fish" /> Clown Fish — Discord Plugins for Vencord

[![Clown Fish Discord Plugins Overview](screenshots/plugin-overview.gif)](screenshots/plugin-overview.mp4)

> 🎥 **[Watch the full 1080p60 overview video (`plugin-overview.mp4`)](screenshots/plugin-overview.mp4)**

A complete **8-plugin Vencord suite** for **Discord Desktop**: **Notifications Killer**, **Voice Manager**, **Find Member**, **SafeSend**, **Voice Tagger**, **Voice Changer**, **Voice Transcript**, and **ColorText**.

---

### 🔕 1 · Notifications Killer (`notificationsKiller`)
True server notification, mass-ping, and badge silencer for Discord Desktop — fixes the red mention pills and `Suggested` channel pings that still leak through Discord's native mute:

- **Kill per-server or all servers by default** (DMs and friend requests are never blocked).
- **Native Discord Lockdown:** Automatically sets `Mute`, `Nothing`, `Suppress @everyone and @here`, `Suppress All Role @mentions`, `Suppress Highlights`, and `Mute New Events` (including when joining new servers).
- **Local Desktop & Badge Shield:** Stops desktop notification popups, ping sounds, taskbar flashes, red server/channel/Suggested badges, and white unread dots.
- **Member `@mention` Exclusions (ON/OFF):** Keep real members who directly `@tag` you coming through while blocking `@everyone`, `@here`, and `@role` spam — plus a separate toggle for bot `@mentions`.
- **Clickable `ⓘ` Info Icons & Dark/White Manager:** Searchable server list, bulk `Kill all` / `Allow all` / `Lock native` / `Ack badges`, optional mobile read-sync (`auto-ack`), and a live **Blocked Log** with jump-to-channel.

![Notifications Killer](screenshots/notifications-killer.png)

### 🎛 2 · Voice Manager (`VcQuickKick`)
Run your voice channels without typing bot commands:

- Lock, hide, claim, rename, and set user limits directly from one compact panel.
- Bulk kick, reject, or permit users (including **Permit removed** & **Permit by ID**), add co-owners, and put one-click **✕** reject buttons right on voice members and call tiles.
- Automatically detect server VC bot prefixes/dialects (including `Socialize (!voice)`), review a searchable **VC Join Log**, and **Auto-reject tagged users**.

![Voice Manager](screenshots/voice-manager.png)

### 🔍 3 · Find Member (`VcQuickKick`)
Search members by display name, username, or user ID across every server you're in:

- Compact **Dark & White mode** discovery UI showing **Active in Voice & Recent** avatar circles, live **Recent Met** list with channel names, and one-click **Go to VC**, **Mention**, and **Profile** buttons.
- Includes **Quick Filters** (`In Voice`, `Tagged`, `Recent`, `Server`, `Friends`), **Quick Tools** (`By ID`, `In VC`, `Bulk`, `Join Log`), and saved **Your Searches**.

![Find Member](screenshots/find-member.png)

### 🔒 4 · SafeSend (`safeSend`)
Protect your messages in any text channel or DM:

- **Self-destruct timer:** Automatically delete your messages after `10s`, `1m`, `5m`, `1h`, or `24h` (persisted across restarts).
- **Edit logger warning:** Warns before editing and offers **Delete + resend** instead.
- **Bulk deleter:** Clean up your messages (or everyone's with Manage Messages) by time range in the background.

![SafeSend](screenshots/safesend-showcase.png)

### 🏷 5 · Voice Tagger (`VcTagger`)
Tag users (or auto-detect keywords from your Discord notes on them), show colored warning badges in voice channels, member lists, and chat, get alerts when tagged users join your VC, and auto-reject them with **VcQuickKick**.

![Voice Tagger](screenshots/voice-tagger.png)

### 🎙 6 · Voice Changer (`voiceChanger.discordDesktop`)
Real-time Fish Audio voice relay for Discord voice channels and DM calls via VB-CABLE:

- Uses **Ahmed (Male, Arabic)** by default or any custom Fish Audio voice model ID.
- Choose your physical microphone and spoken language (`Match my speech`, Arabic, English) directly from the header launcher.
- Includes auto-pause on mute/deafen and a built-in **Test cable output** check in settings.

![Voice Changer](screenshots/voice-changer.png)

### 📝 7 · Voice Transcript (`VcTranscriber`)
Live, private on-device speech-to-text inside Discord:

- Powered by **Moonshine / Whisper** running locally inside Discord — audio never leaves your PC.
- Shows who said what by nickname with timestamps, plus join/leave events, search/scroll, and 1-click **Copy**.

![Voice Transcript](screenshots/voice-transcript.png)

### 🎨 8 · ColorText (`colorText`)
Send colored, gradient, or rainbow ANSI text from the chat bar, or render styled text as a PNG image so mobile users see the exact colors too.

![ColorText](screenshots/colortext-showcase.png)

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
- **Notifications Killer**
- **VcQuickKick** *(includes Voice Manager & Find Member)*
- **SafeSend**, **VcTagger**, **VoiceChanger**, **VcTranscriber**, **ColorText**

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
