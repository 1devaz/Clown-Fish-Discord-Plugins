/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { insertTextIntoChatInputBox, openUserProfile, sendMessage } from "@utils/discord";
import { Logger } from "@utils/Logger";
import { ModalRoot as ModalRootRaw, ModalSize } from "@utils/modal";
import definePlugin, { IconProps, OptionType } from "@utils/types";
import type { RenderModalProps, User } from "@vencord/discord-types";
import {
    ChannelMemberStore, ChannelRouter, ChannelStore, ContextMenuApi, FluxDispatcher, GuildMemberStore, GuildStore, Menu, MessageActions, openModal, PermissionsBits, PermissionStore, Popout, RelationshipStore, RestAPI, SelectedChannelStore,
    Tooltip, UserStore, UserUtils, useEffect, useRef, useState, useStateFromStores, VoiceStateStore
} from "@webpack/common";

import { findComponentByCodeLazy } from "@webpack";

import { confirmDialog, Modal, Text, TextInput, toast } from "./ui";

const ModalRoot = ModalRootRaw as any;

const logger = new Logger("VcQuickKick");
/** deep plain copy: settings.store hands out live proxies, and proxies can't be saved to disk ("could not be cloned") */
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v ?? {}));

/** Discord's newer TextInput sometimes calls onChange with an event instead of the text */
const inputText = (v: any): string => typeof v === "string" ? v : v?.currentTarget?.value ?? v?.target?.value ?? "";

// ---------- settings ----------

const cmd = (description: string, def: string) => ({ type: OptionType.STRING as const, description, default: def });

const settings = definePluginSettings({
    action: {
        type: OptionType.SELECT,
        description: "What a left-click on the ✕ button does (right-click it for all actions)",
        options: [
            { label: "Reject (kick + can't rejoin)", value: "reject", default: true },
            { label: "Kick", value: "kick" }
        ]
    },
    autoReject: {
        type: OptionType.BOOLEAN,
        description: "Automatically reject people tagged with VcTagger when they join your VC",
        default: true
    },
    autoRejectOnlyWhenOwner: {
        type: OptionType.BOOLEAN,
        description: "Only auto-reject in VCs you created (where you're the first one in / you claimed it). Turn off to always try",
        default: false
    },
    deleteDelay: {
        type: OptionType.NUMBER,
        description: "Seconds before your command message is deleted (give the bot time to read it)",
        default: 2
    },
    confirmClick: {
        type: OptionType.BOOLEAN,
        description: "Ask before a left-click on the ✕ button kicks/rejects (protects against misclicks)",
        default: false
    },
    tileButton: {
        type: OptionType.BOOLEAN,
        description: "Show the ✕ button in the corner of each member square (the big cards in the call view)",
        default: true
    },
    alsoTag: {
        type: OptionType.BOOLEAN,
        description: "When you reject/kick someone with the button, also tag them in VcTagger",
        default: false
    },
    defaultPrefix: cmd("Default bot prefix ({p} in the commands below). Set a different one per server from the shield button → Server commands", ".v"),
    serverCommands: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, ServerConfig>
    },
    kickCommand: cmd("Kick command ({p} = prefix, {id} = user ID)", "{p} kick {id}"),
    rejectCommand: cmd("Reject command", "{p} reject {id}"),
    muteCommand: cmd("Text-mute command (mutes their chat in your VC)", "{p} tmute {id}"),
    unmuteCommand: cmd("Text-unmute command", "{p} tunmute {id}"),
    permitCommand: cmd("Permit command", "{p} permit {id}"),
    permitMessage: cmd("Message sent after permitting someone, so they get pinged ({id} = user ID, leave empty to disable)", "<@{id}> you've been permitted, you can rejoin the VC now 👋"),
    cownerCommand: cmd("Add co-owner command", "{p} cowner add {id}"),
    bulkDelay: {
        type: OptionType.NUMBER,
        description: "Seconds between commands when bulk kicking/rejecting (so the bot doesn't rate-limit you)",
        default: 1.5
    },
    bulkPerCommand: {
        type: OptionType.NUMBER,
        description: "How many user IDs the bot accepts in one kick/reject command (bulk sends e.g. .v reject id1 id2 id3)",
        default: 3
    },
    lockCommand: cmd("Lock command", "{p} lock"),
    unlockCommand: cmd("Unlock command", "{p} unlock"),
    hideCommand: cmd("Hide command", "{p} hide"),
    unhideCommand: cmd("Unhide command", "{p} unhide"),
    claimCommand: cmd("Claim command", "{p} claim"),
    nameCommand: cmd("Rename command ({text} = new name)", "{p} name {text}"),
    limitCommand: cmd("User limit command ({text} = number)", "{p} limit {text}"),
    hubTheme: {
        type: OptionType.CUSTOM,
        default: "dark" as HubTheme
    },
    recentSearches: {
        type: OptionType.CUSTOM,
        default: [] as RecentSearchItem[]
    }
});

interface ServerConfig { prefix?: string; commands?: Record<string, string>; detected?: string; detectedBot?: string; dialect?: string; }

type UserAction = "kick" | "reject" | "mute" | "unmute" | "permit" | "cowner";
type ChannelAction = "lock" | "unlock" | "hide" | "unhide" | "claim" | "name" | "limit";

const USER_ACTIONS: { id: UserAction; label: string; danger?: boolean; }[] = [
    { id: "reject", label: "Reject", danger: true },
    { id: "kick", label: "Kick", danger: true },
    { id: "mute", label: "Text mute (chat)" },
    { id: "unmute", label: "Text unmute (chat)" },
    { id: "permit", label: "Permit (allow in)" },
    { id: "cowner", label: "Add co-owner" }
];

const PAST: Record<UserAction, string> = { kick: "Kicked", reject: "Rejected", mute: "Text-muted", unmute: "Text-unmuted", permit: "Permitted", cowner: "Made co-owner:" };

// ---------- sending + auto-delete ----------

const pendingDeletes = new Map<string, number>(); // "channelId|content" -> expiry

const COMMAND_KEYS: { key: string; label: string; }[] = [
    { key: "kick", label: "Kick" }, { key: "reject", label: "Reject" }, { key: "mute", label: "Text mute" }, { key: "unmute", label: "Text unmute" },
    { key: "permit", label: "Permit" }, { key: "cowner", label: "Add co-owner" }, { key: "lock", label: "Lock" }, { key: "unlock", label: "Unlock" },
    { key: "hide", label: "Hide" }, { key: "unhide", label: "Unhide" }, { key: "claim", label: "Claim" }, { key: "name", label: "Rename" }, { key: "limit", label: "User limit" }
];

const currentGuildId = () => ChannelStore.getChannel(SelectedChannelStore.getVoiceChannelId()!)?.guild_id ?? null;

// ---------- per-bot dialects: some VC bots use different command words (e.g. Socialize uses
// "size" not "limit" and "ban" not "reject", and has no hide / text-mute / co-owner). When we
// recognise the bot from its slash commands, we auto-use its words and hide actions it lacks. ----------

interface Dialect {
    id: string;
    label: string;
    prefix?: string;
    match(cmds: string[]): boolean;
    commands: Partial<Record<string, string>>;
    unsupported: string[];
}

const DIALECTS: Dialect[] = [
    {
        id: "socialize",
        label: "Socialize (!voice)",
        prefix: "!v",
        match: cmds => cmds.includes("voice size") && cmds.includes("voice permit") && cmds.includes("voice ban"),
        commands: {
            reject: "{p} ban {id}",
            limit: "{p} size {text}"
        },
        unsupported: ["mute", "unmute", "hide", "unhide", "cowner"]
    }
];

const dialectById = (id?: string): Dialect | undefined => DIALECTS.find(d => d.id === id);
const guildDialect = (guildId = currentGuildId()): Dialect | undefined => dialectById((guildId ? settings.store.serverCommands?.[guildId] : undefined)?.dialect);
// a command the detected bot doesn't have, so we hide its button
const isUnsupported = (key: string): boolean => guildDialect()?.unsupported.includes(key) ?? false;

function detectDialect(guildId: string, bots: BotInfo[]) {
    const hit = DIALECTS.find(d => bots.some(b => d.match(b.commands)));
    const current = settings.store.serverCommands?.[guildId]?.dialect;
    if ((hit?.id ?? undefined) === (current ?? undefined)) return;
    const all: Record<string, ServerConfig> = plain(settings.store.serverCommands);
    const next: ServerConfig = { ...(all[guildId] ?? {}) };
    if (hit) next.dialect = hit.id; else delete next.dialect;
    all[guildId] = next;
    settings.store.serverCommands = all;
}

/** command template for the server you're in voice on: per-server override → global, with {p} / leading .v swapped for that server's prefix */
function getCommand(key: string, guildId = currentGuildId()): string {
    const cfg: ServerConfig = (guildId && settings.store.serverCommands?.[guildId]) || {};
    const dia = dialectById(cfg.dialect);
    const tpl = cfg.commands?.[key]?.trim() || dia?.commands[key] || (settings.store[`${key}Command`] as string);
    const prefix = cfg.prefix?.trim() || cfg.detected || dia?.prefix || settings.store.defaultPrefix?.trim() || ".v";
    return tpl.replace(/^(\{p\}|\.v)(?=\s|$)/, prefix).replaceAll("{p}", prefix);
}

function sendCommand(content: string): boolean {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId) {
        toast("You're not in a voice channel", "failure");
        return false;
    }
    const now = Date.now();
    pendingDeletes.forEach((expiry, key) => { if (expiry < now) pendingDeletes.delete(key); });
    pendingDeletes.set(`${channelId}|${content}`, now + 30_000);
    sendMessage(channelId, { content });
    return true;
}

// ---------- prefix auto-detect: someone sends "<prefix> <vc verb> ..." and a bot answers within a few seconds ----------

const VC_VERBS = "kick|reject|permit|lock|unlock|hide|unhide|claim|unclaim|limit|name|rename|tmute|tunmute|cowner|owner|transfer|ban|unban|mute|unmute|invite|sb|soundboard|activity|activities|status|bitrate";
const CANDIDATE_RE = new RegExp(`^(\\S{1,6})\\s+(?:${VC_VERBS})\\b`, "i");
/** channelId -> candidate prefix waiting for a bot reply */
const candidates = new Map<string, { prefix: string; until: number; }>();
/** guilds we've already shown a "Detected …" toast for this session (belt-and-braces against repeats) */
const notifiedGuilds = new Set<string>();

function learnPrefix(message: any) {
    const channel = ChannelStore.getChannel(message.channel_id);
    const guildId = channel?.guild_id;
    if (!guildId) return;

    // Already know this server's prefix (set by you, or detected before — even in a past session)?
    // Then stop: no more detecting, no more toasts. This is what prevents the repeating notification.
    const existing: ServerConfig | undefined = settings.store.serverCommands?.[guildId];
    if (existing?.prefix || existing?.detected) return;

    if (!message.author?.bot) {
        const prefix = message.content?.match(CANDIDATE_RE)?.[1];
        // a real prefix has a symbol in it (.v  !v  -vc  v!) — skips normal sentences like "pls kick him"
        if (prefix && /[^a-z0-9]/i.test(prefix) && !/^<[@#]/.test(prefix)) candidates.set(message.channel_id, { prefix, until: Date.now() + 8000 });
        return;
    }

    const cand = candidates.get(message.channel_id);
    if (!cand || cand.until < Date.now()) return;
    candidates.delete(message.channel_id);

    const all: Record<string, ServerConfig> = plain(settings.store.serverCommands);
    all[guildId] = { ...(all[guildId] ?? {}), detected: cand.prefix, detectedBot: message.author.id };
    settings.store.serverCommands = all;

    if (!notifiedGuilds.has(guildId)) {
        notifiedGuilds.add(guildId);
        toast(`Detected ${cand.prefix} as the VC bot prefix for ${GuildStore.getGuild(guildId)?.name ?? "this server"} — change it in ⚙️ Server commands if wrong`, "success");
    }
}

function onMessageCreate({ message, optimistic }: { message: any; optimistic?: boolean; }) {
    if (optimistic || !message?.id || !message.channel_id) return;
    try { learnPrefix(message); } catch (e) { logger.error("prefix detect failed", e); }
    if (message.author?.id !== UserStore.getCurrentUser()?.id) return;

    const key = `${message.channel_id}|${message.content}`;
    const expiry = pendingDeletes.get(key);
    if (!expiry) return;
    pendingDeletes.delete(key);
    if (expiry < Date.now()) return;

    setTimeout(() => MessageActions.deleteMessage(message.channel_id, message.id), Math.max(0, settings.store.deleteDelay) * 1000);
}

const displayName = (user?: User | null, fallback = "?") => (user as any)?.globalName ?? user?.username ?? fallback;

/** userId -> time, people you kicked/rejected this session (newest last) */
const removed = new Map<string, { kind: "kick" | "reject"; time: number; }>();
/** userId -> when you permitted them. Auto-reject skips them unless they were tagged AFTER that */
const permitted = new Map<string, number>();

function permitId(id: string): boolean {
    const template = getCommand("permit");
    if (!sendCommand(template.replaceAll("{id}", id))) return false;
    removed.delete(id);
    permitted.set(id, Date.now());
    const msg = (settings.store.permitMessage as string)?.trim();
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (msg && channelId) setTimeout(() => sendMessage(channelId, { content: msg.replaceAll("{id}", id) }), 800);
    toast(`Permitted ${displayName(UserStore.getUser(id), id)}`, "success");
    return true;
}

function runUserAction(kind: UserAction, user: User, auto = false) {
    if (kind === "permit") { permitId(user.id); return; }
    const template = getCommand(kind);
    if (!sendCommand(template.replaceAll("{id}", user.id))) return;
    if (kind === "kick" || kind === "reject") noteRemoved(kind, user.id, !auto);
    toast(`${auto ? "Auto-" : ""}${PAST[kind].toLowerCase().replace(/^./, c => auto ? c : c.toUpperCase())} ${displayName(user)}`, auto ? "failure" : "success");
}

/** bookkeeping after a kick/reject: recent list, permit list, optional VcTagger tag */
function noteRemoved(kind: "kick" | "reject", id: string, tag: boolean) {
    permitted.delete(id);
    removed.delete(id);
    removed.set(id, { kind, time: Date.now() });
    if (removed.size > 25) removed.delete(removed.keys().next().value!);

    if (tag && settings.store.alsoTag) {
        const s = Vencord.Settings.plugins.VcTagger;
        if (Vencord.Plugins.plugins.VcTagger?.started && !s.tags?.[id])
            s.tags = { ...plain(s.tags), [id]: { label: kind === "kick" ? "KICKED" : "REJECTED", date: Date.now() } };
    }
}

function runChannelAction(kind: ChannelAction, text?: string) {
    const content = getCommand(kind).replaceAll("{text}", text ?? "");
    if (!sendCommand(content)) return;
    if (kind === "claim") ownedChannel = SelectedChannelStore.getVoiceChannelId() ?? null;
    toast(`Sent: ${content}`, "success");
}

// left-click on a ✕ button
function quickAction(user: User) {
    const kind = settings.store.action === "kick" ? "kick" : "reject";
    if (!settings.store.confirmClick) return runUserAction(kind, user);
    confirmDialog({
        title: `${kind === "kick" ? "Kick" : "Reject"} ${displayName(user)}?`,
        body: kind === "kick"
            ? "They are removed from your VC but can join again."
            : "They are removed from your VC and can't come back until you permit them.",
        confirmText: kind === "kick" ? "Kick" : "Reject",
        danger: true,
        onConfirm: () => runUserAction(kind, user)
    });
}

// ---------- seen-before history (#5) ----------

interface Seen { count: number; last: number; channel: string; }
const SEEN_KEY = "VcQuickKick_meets";
let seen: Record<string, Seen> = {};
let seenDirty = false;
const MEET_MS = 2 * 60 * 1000;
/** userId -> timer that fires once you've been together for 2 minutes */
const togetherTimers = new Map<string, any>();

/** Call when you and userId are now in the same VC */
function startTogether(userId: string, channelId: string) {
    if (userId === UserStore.getCurrentUser()?.id || togetherTimers.has(userId)) return;
    togetherTimers.set(userId, setTimeout(() => {
        togetherTimers.delete(userId);
        // still together after 2 minutes?
        if (SelectedChannelStore.getVoiceChannelId() !== channelId) return;
        if (!VoiceStateStore.getVoiceStatesForChannel(channelId)?.[userId]) return;
        const prev = seen[userId];
        seen[userId] = { count: (prev?.count ?? 0) + 1, last: Date.now(), channel: ChannelStore.getChannel(channelId)?.name ?? "?" };
        seenDirty = true;
    }, MEET_MS));
}

function stopTogether(userId: string) {
    clearTimeout(togetherTimers.get(userId));
    togetherTimers.delete(userId);
}

function stopAllTogether() {
    togetherTimers.forEach(t => clearTimeout(t));
    togetherTimers.clear();
}

function ago(time: number) {
    const s = Math.max(0, Date.now() - time) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86_400)}d ago`;
}

function seenText(userId: string) {
    const s = seen[userId];
    return s ? `Met ${s.count}× · last ${ago(s.last)} in ${s.channel}` : "Not met before";
}

const quickLabel = () => settings.store.action === "kick" ? "Kick" : "Reject";

let saveTimer: any;
function startSaving() {
    saveTimer = setInterval(() => {
        if (!seenDirty) return;
        seenDirty = false;
        DataStore.set(SEEN_KEY, seen).catch(e => logger.error("save failed", e));
    }, 10_000);
}

// ---------- join log (#4) ----------

interface LogEntry { userId: string; type: "join" | "leave"; time: number; channel: string; }
const joinLog: LogEntry[] = [];
const logListeners = new Set<() => void>();
function addLog(e: LogEntry) {
    joinLog.unshift(e);
    if (joinLog.length > 300) joinLog.pop();
    logListeners.forEach(f => f());
}

const LOG_PAGE_SIZE = 15;

function avatarUrl(userId: string) {
    const u = UserStore.getUser(userId) as any;
    if (u?.getAvatarURL) return u.getAvatarURL(undefined, 64, false);
    return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(userId) >> 22n) % 6n)}.png`;
}

type LogFilter = "all" | "join" | "leave";
const LOG_FILTERS: { id: LogFilter; label: string; }[] = [{ id: "all", label: "All" }, { id: "join", label: "Joined" }, { id: "leave", label: "Left" }];

function JoinLogModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const [, force] = useState(0);
    const [page, setPage] = useState(0);
    const [filter, setFilter] = useState<LogFilter>("all");
    const [query, setQuery] = useState("");
    useEffect(() => {
        const f = () => force(x => x + 1);
        logListeners.add(f);
        return () => void logListeners.delete(f);
    }, []);
    const tagger = Vencord.Plugins.plugins.VcTagger as any;

    const q = query.trim().toLowerCase();
    const filtered = joinLog.filter(e => {
        if (filter !== "all" && e.type !== filter) return false;
        if (!q) return true;
        const u = UserStore.getUser(e.userId);
        return e.userId.includes(q) || displayName(u, "").toLowerCase().includes(q) || !!u?.username?.toLowerCase().includes(q);
    });
    const pages = Math.max(1, Math.ceil(filtered.length / LOG_PAGE_SIZE));
    const cur = Math.min(page, pages - 1);
    const rows = filtered.slice(cur * LOG_PAGE_SIZE, (cur + 1) * LOG_PAGE_SIZE);
    const clear = () => { joinLog.length = 0; logListeners.forEach(f => f()); };

    return (
        <Modal {...modalProps} title="VC join log" subtitle={`${joinLog.length} event${joinLog.length === 1 ? "" : "s"} this session · newest first`} size="md">
            {joinLog.length === 0
                ? <div className="vc-qk-empty">Nobody joined or left your VC yet in this session.</div>
                : (
                    <>
                        <div className="vc-qk-toolbar">
                            <TextInput value={query} onChange={v => { setQuery(inputText(v)); setPage(0); }} placeholder="Filter by name or ID…" autoFocus />
                            <div className="vc-qk-seg" role="group" aria-label="Event type">
                                {LOG_FILTERS.map(f => (
                                    <button key={f.id} className={filter === f.id ? "vc-qk-seg-on" : ""} aria-pressed={filter === f.id} onClick={() => { setFilter(f.id); setPage(0); }}>{f.label}</button>
                                ))}
                            </div>
                            <button className="vc-qk-table-action" onClick={clear}>Clear log</button>
                        </div>
                        {rows.length === 0 && <div className="vc-qk-empty">Nothing matches that filter.</div>}
                        {rows.length > 0 && (
                            <table className="vc-qk-table">
                                <thead>
                                    <tr>
                                        <th>User</th>
                                        <th>Event</th>
                                        <th>Channel</th>
                                        <th>Time</th>
                                        <th>ID</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((e, i) => {
                                        const u = UserStore.getUser(e.userId);
                                        const tag = tagger?.started ? tagger.getTag(e.userId) : null;
                                        return (
                                            <tr key={`${e.time}-${e.userId}-${i}`}>
                                                <td>
                                                    <div className="vc-qk-table-user">
                                                        <img
                                                            className="vc-qk-table-avatar"
                                                            src={avatarUrl(e.userId)}
                                                            alt=""
                                                            loading="lazy"
                                                            title="Click to view profile"
                                                            onClick={() => openUserProfile(e.userId)}
                                                        />
                                                        <div className="vc-qk-table-namecol">
                                                            <span
                                                                className="vc-quickkick-log-name vc-qk-table-link"
                                                                title={`Click to view profile · ${seenText(e.userId)}`}
                                                                onClick={() => openUserProfile(e.userId)}
                                                            >{displayName(u, e.userId)}</span>
                                                            {tag && <span className="vc-vctagger-badge vc-vctagger-compact">⚠ {tag.label}</span>}
                                                        </div>
                                                    </div>
                                                </td>
                                                <td><span className={e.type === "join" ? "vc-quickkick-in" : "vc-quickkick-out"}>{e.type === "join" ? "→ joined" : "← left"}</span></td>
                                                <td className="vc-quickkick-log-meta">{e.channel}</td>
                                                <td className="vc-quickkick-log-time" title={new Date(e.time).toLocaleString()}>{new Date(e.time).toLocaleTimeString()}</td>
                                                <td>
                                                    <span
                                                        className="vc-quickkick-log-id"
                                                        title="Click to mention them in the chat box"
                                                        onClick={() => {
                                                            insertTextIntoChatInputBox(`<@${e.userId}> `);
                                                            modalProps.onClose();
                                                            toast(`Added @${displayName(u, e.userId)} to the chat box`, "success");
                                                        }}
                                                    >{e.userId}</span>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                        {pages > 1 && (
                            <div className="vc-quickkick-pager">
                                <button disabled={cur === 0} onClick={() => setPage(0)} aria-label="First page">«</button>
                                <button disabled={cur === 0} onClick={() => setPage(cur - 1)}>‹ Prev</button>
                                <span>Page {cur + 1} / {pages}</span>
                                <button disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)}>Next ›</button>
                                <button disabled={cur >= pages - 1} onClick={() => setPage(pages - 1)} aria-label="Last page">»</button>
                            </div>
                        )}
                    </>
                )}
        </Modal>
    );
}

// ---------- search members (by user ID, username or nickname) ----------

interface FoundMember { id: string; username: string; globalName?: string; nick?: string; avatar?: string; }

function apiAvatarUrl(m: FoundMember) {
    if (m.avatar) return `https://cdn.discordapp.com/avatars/${m.id}/${m.avatar}.webp?size=64`;
    return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(m.id) >> 22n) % 6n)}.png`;
}

const ID_RE = /^\d{15,21}$/;

const memberOf = (guildId: string, id: string): FoundMember | null => {
    const u = UserStore.getUser(id) as any;
    if (!u) return null;
    return { id, username: u.username, globalName: u.globalName, nick: GuildMemberStore.getNick(guildId, id) ?? undefined, avatar: u.avatar };
};

// Everyone the client already has for this guild: people in its voice channels + any loaded members.
// Discord's /members/search endpoint is bot-only and the gateway name query isn't exposed to user
// clients, so a VC tool searches who's actually here — which is who you'd kick / permit anyway.
function localCandidateIds(guildId: string): string[] {
    const ids = new Set<string>();
    try { for (const uid of Object.keys(VoiceStateStore.getVoiceStates(guildId) ?? {})) ids.add(uid); } catch { /* store shape */ }
    try { for (const uid of GuildMemberStore.getMemberIds(guildId)) ids.add(uid); } catch { /* none loaded */ }
    // the server member list (sidebar) of channels you've opened — many more people than just voice
    for (const cid of [SelectedChannelStore.getChannelId(), SelectedChannelStore.getVoiceChannelId()]) {
        if (!cid) continue;
        try {
            for (const row of (ChannelMemberStore.getRows(guildId, cid) ?? []) as any[]) {
                const id = row?.user?.id ?? row?.userId;
                if (id) ids.add(id);
            }
        } catch { /* list not open */ }
    }
    return [...ids];
}

const HeaderBarIcon = findComponentByCodeLazy(".HEADER_BAR_BADGE_BOTTOM,", 'position:"bottom"');

function SearchGlassIcon() {
    return (
        <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.3-4.3" />
        </svg>
    );
}

interface ServerBrief { id: string; name: string; short: string; icon: string | null; }
interface GlobalHit { m: FoundMember; servers: ServerBrief[]; }

const userToMember = (u: any, guildId?: string): FoundMember => ({
    id: u.id, username: u.username, globalName: u.globalName,
    nick: guildId ? (GuildMemberStore.getNick(guildId, u.id) ?? undefined) : undefined, avatar: u.avatar
});

function serverBrief(gid: string, guild: any): ServerBrief {
    const name = guild?.name ?? "Unknown server";
    return {
        id: gid,
        name,
        short: name.trim().split(/\s+/)[0] || name,
        icon: guild?.icon ? `https://cdn.discordapp.com/icons/${gid}/${guild.icon}.webp?size=32` : null
    };
}

const nameMatches = (m: FoundMember, lower: string) =>
    m.username.toLowerCase().includes(lower) || m.globalName?.toLowerCase().includes(lower) || m.nick?.toLowerCase().includes(lower);

interface VoiceLoc { channelId: string; name: string; server: string; }

// which voice channel (if any) this user is in right now, across the servers you can see
function voiceLocation(userId: string): VoiceLoc | null {
    const cid = VoiceStateStore.getVoiceStateForUser(userId)?.channelId;
    if (!cid) return null;
    const ch = ChannelStore.getChannel(cid) as any;
    if (!ch) return null;
    const server = ch.guild_id ? (GuildStore.getGuild(ch.guild_id)?.name ?? "") : "";
    return { channelId: cid, name: ch.name ?? "voice", server };
}

const goToChannel = (channelId: string, close: () => void) => { ChannelRouter.transitionToChannel(channelId); close(); };

// Search every server you're in, then every user your client has cached anywhere (friends, DMs,
// anyone you've seen). Shows which of your servers each match is in. By-ID resolves anyone.
async function searchAllServers(query: string): Promise<GlobalHit[]> {
    const raw = query.trim();
    if (!raw) return [];
    const byId = ID_RE.test(raw);
    const lower = raw.toLowerCase();
    const hits = new Map<string, GlobalHit>();
    const guilds = GuildStore.getGuilds();

    const add = (m: FoundMember, server?: ServerBrief) => {
        const hit = hits.get(m.id) ?? { m, servers: [] };
        if (server && !hit.servers.some(s => s.id === server.id)) hit.servers.push(server);
        hits.set(m.id, hit);
    };

    // 1) people loaded in each of your servers (shows the server, with its name + nickname there)
    for (const gid in guilds) {
        const brief = serverBrief(gid, guilds[gid]);
        if (byId) {
            // only count servers the user is actually in — not every server you're in
            if (GuildMemberStore.isMember(gid, raw) || !!VoiceStateStore.getVoiceState(gid, raw)) {
                const m = memberOf(gid, raw);
                if (m) add(m, brief);
            }
        } else {
            for (const id of localCandidateIds(gid)) {
                const m = memberOf(gid, id);
                if (m && nameMatches(m, lower)) add(m, brief);
            }
        }
    }

    // 2) widen name search to every user cached anywhere (catches people not in a loaded member list)
    if (!byId) {
        const users = (UserStore as any).getUsers?.() ?? {};
        for (const id in users) {
            if (hits.has(id)) continue;
            const m = userToMember(users[id]);
            if (nameMatches(m, lower)) add(m);
            if (hits.size >= 100) break;
        }
    }

    // 3) a bare ID you share no server with still resolves, so you can act on anyone
    if (byId && !hits.has(raw)) {
        try {
            const u = await UserUtils.getUser(raw) as any;
            if (u) add(userToMember(u));
        } catch { /* not a real user id */ }
    }

    return [...hits.values()];
}

type QuickPreset = "in_voice" | "tagged" | "recent_met" | "current_guild" | "friends";

interface RecentSearchItem { id: string; username: string; globalName?: string; avatar?: string; when: number; context?: string; }

function loadRecentSearches(): RecentSearchItem[] {
    const raw = settings.store.recentSearches;
    return Array.isArray(raw) ? raw.slice(0, 12) : [];
}

function saveRecentSearch(m: FoundMember, context?: string) {
    const list = loadRecentSearches().filter(x => x.id !== m.id);
    list.unshift({ id: m.id, username: m.username, globalName: m.globalName, avatar: m.avatar, when: Date.now(), context });
    settings.store.recentSearches = list.slice(0, 12);
}

function gatherSpotlightPeople(): Array<{ m: FoundMember; inVc: boolean; }> {
    const out: Array<{ m: FoundMember; inVc: boolean; }> = [];
    const seenIds = new Set<string>();
    const me = UserStore.getCurrentUser()?.id;
    const push = (id: string, inVc: boolean) => {
        if (!id || id === me || seenIds.has(id) || out.length >= 7) return;
        const u = UserStore.getUser(id) as any;
        if (!u) return;
        seenIds.add(id);
        out.push({ m: userToMember(u), inVc });
    };

    const myVc = SelectedChannelStore.getVoiceChannelId();
    if (myVc) {
        for (const uid of Object.keys(VoiceStateStore.getVoiceStatesForChannel(myVc) ?? {})) push(uid, true);
    }
    for (const gid of Object.keys(GuildStore.getGuilds())) {
        if (out.length >= 7) break;
        for (const uid of Object.keys(VoiceStateStore.getVoiceStates(gid) ?? {})) {
            push(uid, true);
            if (out.length >= 7) break;
        }
    }
    for (const r of loadRecentSearches()) push(r.id, !!voiceLocation(r.id));
    for (const uid of Object.keys(seen).sort((a, b) => (seen[b]?.last ?? 0) - (seen[a]?.last ?? 0))) {
        push(uid, !!voiceLocation(uid));
    }
    return out;
}

function runQuickPreset(preset: QuickPreset): GlobalHit[] {
    const me = UserStore.getCurrentUser()?.id;
    const guilds = GuildStore.getGuilds();
    const hits = new Map<string, GlobalHit>();
    const addId = (uid: string, gid?: string) => {
        if (!uid || uid === me) return;
        const u = UserStore.getUser(uid) as any;
        if (!u) return;
        const m = gid ? (memberOf(gid, uid) ?? userToMember(u)) : userToMember(u);
        const h = hits.get(uid) ?? { m, servers: [] };
        if (gid && guilds[gid] && !h.servers.some(s => s.id === gid)) h.servers.push(serverBrief(gid, guilds[gid]));
        hits.set(uid, h);
    };

    if (preset === "in_voice") {
        for (const gid of Object.keys(guilds)) {
            for (const uid of Object.keys(VoiceStateStore.getVoiceStates(gid) ?? {})) addId(uid, gid);
        }
    } else if (preset === "tagged") {
        const tagger = (Vencord.Plugins.plugins as any).VcTagger;
        const tags = tagger?.settings?.store?.tags ?? {};
        for (const uid of Object.keys(tags)) addId(uid);
    } else if (preset === "recent_met") {
        for (const uid of Object.keys(seen).sort((a, b) => (seen[b]?.last ?? 0) - (seen[a]?.last ?? 0))) addId(uid);
    } else if (preset === "current_guild") {
        const gid = ChannelStore.getChannel(SelectedChannelStore.getChannelId()!)?.guild_id ?? currentGuildId();
        if (gid) for (const uid of localCandidateIds(gid).slice(0, 80)) addId(uid, gid);
    } else if (preset === "friends") {
        for (const uid of (RelationshipStore?.getFriendIDs?.() ?? []).slice(0, 80)) addId(uid);
    }
    return [...hits.values()];
}

function SearchMembersModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const [theme, toggleTheme] = useHubTheme();
    const [query, setQuery] = useState("");
    const [preset, setPreset] = useState<QuickPreset | null>(null);
    const [results, setResults] = useState<GlobalHit[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [recents, setRecents] = useState<RecentSearchItem[]>(loadRecentSearches);
    const inputRef = useRef<HTMLInputElement>(null);

    const spotlight = gatherSpotlightPeople();

    useEffect(() => {
        const q = query.trim();
        if (!q && !preset) { setResults(null); setLoading(false); return; }
        if (preset && !q) {
            setResults(runQuickPreset(preset));
            setLoading(false);
            setSelectedIdx(0);
            return;
        }
        setLoading(true);
        let stale = false;
        const timer = setTimeout(async () => {
            const r = await searchAllServers(q);
            if (stale) return;
            setResults(r);
            setLoading(false);
            setSelectedIdx(0);
        }, 250);
        return () => { stale = true; clearTimeout(timer); };
    }, [query, preset]);

    const sortedResults = results
        ? [...results]
            .map(h => ({ ...h, voice: voiceLocation(h.m.id) }))
            .sort((a, b) => Number(!!b.voice) - Number(!!a.voice))
        : [];

    const mention = (m: FoundMember, voice?: VoiceLoc | null) => {
        saveRecentSearch(m, voice ? `In ${voice.name}` : undefined);
        setRecents(loadRecentSearches());
        insertTextIntoChatInputBox(`<@${m.id}> `);
        modalProps.onClose();
        toast(`Added @${m.globalName ?? m.username} to the chat box`, "success");
    };

    const inspectProfile = (m: FoundMember, voice?: VoiceLoc | null) => {
        saveRecentSearch(m, voice ? `In ${voice.name}` : undefined);
        setRecents(loadRecentSearches());
        openUserProfile(m.id);
    };

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (!sortedResults.length) return;
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setSelectedIdx(i => (i + 1) % sortedResults.length);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setSelectedIdx(i => (i - 1 + sortedResults.length) % sortedResults.length);
        } else if (e.key === "Enter") {
            const hit = sortedResults[Math.min(selectedIdx, sortedResults.length - 1)];
            if (hit) {
                e.preventDefault();
                mention(hit.m, hit.voice);
            }
        }
    };

    const showHome = !query.trim() && !preset;
    const clampedIdx = sortedResults.length ? Math.min(selectedIdx, sortedResults.length - 1) : 0;

    return (
        <ModalRoot {...modalProps} size={ModalSize.SMALL} className="vc-fm-modal-root">
            <div className="vc-hub-cp vc-fm-shell" data-theme={theme} onKeyDown={onKeyDown}>
                <div className="vc-fm-topbar">
                    <button
                        className="vc-fm-icon-circle"
                        title={showHome ? "Jump to Join Log" : "Back to Discover"}
                        onClick={() => {
                            if (!showHome) { setQuery(""); setPreset(null); }
                            else { modalProps.onClose(); openModal(p => <ErrorBoundary><JoinLogModal modalProps={p} /></ErrorBoundary>); }
                        }}
                    >
                        {showHome ? (
                            <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                                <path d="M3 3v5h5" />
                                <path d="M12 7v5l3 2" />
                            </svg>
                        ) : (
                            <span style={{ fontSize: 12, fontWeight: 600 }}>←</span>
                        )}
                    </button>
                    <span className="vc-fm-top-title">Find Member</span>
                    <div className="vc-fm-top-right">
                        <button className="vc-hub-theme-btn" onClick={toggleTheme} title="Switch Dark / White mode">
                            {theme === "dark" ? "☀ Light" : "🌙 Dark"}
                        </button>
                        <button className="vc-fm-icon-circle" onClick={modalProps.onClose} aria-label="Close">✕</button>
                    </div>
                </div>

                <div className="vc-fm-hero">
                    {showHome && (
                        <div className="vc-fm-hero-sub">Search across every server — voice users appear first</div>
                    )}
                    <div className="vc-fm-pill-search">
                        <svg className="vc-hub-search-icon" width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="11" cy="11" r="7" />
                            <path d="M21 21l-4.3-4.3" />
                        </svg>
                        <input
                            ref={inputRef}
                            className="vc-hub-search-input"
                            value={query}
                            onChange={e => { setQuery(e.currentTarget.value); if (preset) setPreset(null); }}
                            placeholder="Name, nickname, or user ID…"
                            autoFocus
                        />
                        {(query || preset) && (
                            <button className="vc-hub-clear-x" onClick={() => { setQuery(""); setPreset(null); }} aria-label="Clear search">✕</button>
                        )}
                    </div>
                </div>

                <div className="vc-fm-body">
                    {showHome ? (
                        <>
                            {spotlight.length > 0 && (
                                <>
                                    <div className="vc-fm-section-label">Active in Voice & Recent</div>
                                    <div className="vc-fm-avatars">
                                        {spotlight.slice(0, 6).map(({ m, inVc }) => (
                                            <button
                                                key={m.id}
                                                className="vc-fm-avatar-btn"
                                                title={`${m.globalName ?? m.username}${inVc ? " (in voice)" : ""}`}
                                                onClick={() => setQuery(m.username)}
                                            >
                                                <span className={"vc-fm-avatar-ring" + (inVc ? " vc-fm-avatar-ring-vc" : "")}>
                                                    <img className="vc-fm-avatar-img" src={apiAvatarUrl(m)} alt="" loading="lazy" />
                                                </span>
                                                <span className="vc-fm-avatar-name">{m.globalName ?? m.username}</span>
                                            </button>
                                        ))}
                                    </div>
                                </>
                            )}

                            <div className="vc-fm-section-label">Quick Filters</div>
                            <div className="vc-fm-prompts">
                                <button className="vc-fm-prompt-chip" onClick={() => setPreset("in_voice")}>
                                    <span style={{ color: "#22c55e" }}>🔊</span> In Voice
                                </button>
                                <button className="vc-fm-prompt-chip" onClick={() => setPreset("tagged")}>
                                    <span style={{ color: "#f43f5e" }}>🏷</span> Tagged
                                </button>
                                <button className="vc-fm-prompt-chip" onClick={() => setPreset("recent_met")}>
                                    <span style={{ color: "#8b5cf6" }}>🕒</span> Recent
                                </button>
                                <button className="vc-fm-prompt-chip" onClick={() => setPreset("current_guild")}>
                                    <span style={{ color: "#3b82f6" }}>🛡</span> Server
                                </button>
                                <button className="vc-fm-prompt-chip" onClick={() => setPreset("friends")}>
                                    <span style={{ color: "#f59e0b" }}>🤝</span> Friends
                                </button>
                            </div>

                            <div className="vc-fm-features">
                                <button className="vc-fm-feature" onClick={() => inputRef.current?.focus()}>
                                    <span className="vc-fm-feature-ico vc-fm-ico-amber">
                                        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" /></svg>
                                    </span>
                                    <span>By ID</span>
                                </button>
                                <button className="vc-fm-feature" onClick={() => setPreset("in_voice")}>
                                    <span className="vc-fm-feature-ico vc-fm-ico-rose">
                                        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /></svg>
                                    </span>
                                    <span>In VC</span>
                                </button>
                                <button className="vc-fm-feature" onClick={() => { modalProps.onClose(); openBulk(); }}>
                                    <span className="vc-fm-feature-ico vc-fm-ico-violet">
                                        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /></svg>
                                    </span>
                                    <span>Bulk</span>
                                </button>
                                <button className="vc-fm-feature" onClick={() => { modalProps.onClose(); openModal(p => <ErrorBoundary><JoinLogModal modalProps={p} /></ErrorBoundary>); }}>
                                    <span className="vc-fm-feature-ico vc-fm-ico-cyan">
                                        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>
                                    </span>
                                    <span>Join Log</span>
                                </button>
                            </div>

                            {recents.length > 0 && (
                                <>
                                    <div className="vc-fm-recent-head">
                                        <span className="vc-fm-section-label" style={{ margin: 0 }}>Your Searches ›</span>
                                        <button
                                            className="vc-hub-pill"
                                            onClick={() => {
                                                settings.store.recentSearches = [];
                                                setRecents([]);
                                            }}
                                        >
                                            Clear
                                        </button>
                                    </div>
                                    <div className="vc-fm-recent-card">
                                        {recents.slice(0, 3).map(r => (
                                            <div key={r.id} className="vc-fm-recent-row" onClick={() => setQuery(r.id)}>
                                                <img className="vc-fm-recent-avatar" src={apiAvatarUrl(r)} alt="" loading="lazy" />
                                                <div className="vc-fm-result-main">
                                                    <span className="vc-fm-result-title">{r.globalName ?? r.username}</span>
                                                    <span className="vc-fm-result-sub">@{r.username}{r.context ? ` · ${r.context}` : ""} · {ago(r.when)}</span>
                                                </div>
                                                <span className="vc-hub-badge">Lookup ↗</span>
                                            </div>
                                        ))}
                                    </div>
                                </>
                            )}
                        </>
                    ) : loading ? (
                        <div className="vc-hub-empty">
                            <div className="vc-hub-empty-title">Searching…</div>
                            <div className="vc-hub-empty-sub">Checking loaded servers and cached members.</div>
                        </div>
                    ) : sortedResults.length === 0 ? (
                        <div className="vc-hub-empty">
                            <div className="vc-hub-empty-title">No matches found</div>
                            <div className="vc-hub-empty-sub">Try their exact user ID or username, or clear the active filter.</div>
                            <button className="vc-hub-pill" onClick={() => { setQuery(""); setPreset(null); }}>Clear filters</button>
                        </div>
                    ) : (
                        <>
                            <div className="vc-hub-sec">
                                <span>{preset ? preset.replace("_", " ") : "Matches"}</span>
                                <span className="vc-hub-sec-cnt">{sortedResults.length}</span>
                            </div>
                            {sortedResults.map(({ m, servers, voice }, i) => (
                                <div
                                    key={m.id}
                                    className={"vc-fm-result-row" + (i === clampedIdx ? " vc-fm-result-row-sel" : "")}
                                    onMouseEnter={() => setSelectedIdx(i)}
                                >
                                    <img
                                        className="vc-fm-recent-avatar"
                                        src={apiAvatarUrl(m)}
                                        alt=""
                                        loading="lazy"
                                        style={{ cursor: "pointer" }}
                                        onClick={() => inspectProfile(m, voice)}
                                    />
                                    <div className="vc-fm-result-main">
                                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                            <span className="vc-fm-result-title" onClick={() => inspectProfile(m, voice)}>
                                                {m.globalName ?? m.username}
                                            </span>
                                            <span className="vc-fm-result-sub">@{m.username}</span>
                                        </div>
                                        <div className="vc-fm-result-sub">
                                            {voice
                                                ? <span className="vc-qk-voice" onClick={() => goToChannel(voice.channelId, modalProps.onClose)}>🔊 {voice.name}{voice.server ? ` · ${voice.server}` : ""}</span>
                                                : <span>{servers.length ? servers.map(s => s.name).slice(0, 3).join(" · ") : m.id}</span>}
                                        </div>
                                    </div>
                                    <div className="vc-fm-result-actions">
                                        {voice && (
                                            <button className="vc-hub-pill vc-hub-badge-on" onClick={() => goToChannel(voice.channelId, modalProps.onClose)}>
                                                Go to VC
                                            </button>
                                        )}
                                        <button className="vc-hub-pill" onClick={() => mention(m, voice)}>Mention</button>
                                        <button className="vc-hub-pill" onClick={() => inspectProfile(m, voice)}>Profile</button>
                                    </div>
                                </div>
                            ))}
                        </>
                    )}
                </div>

                <div className="vc-hub-footer">
                    <div className="vc-hub-footer-hints">
                        <span className="vc-hub-hint"><span className="vc-hub-kbd">↑↓</span> Select</span>
                        <span className="vc-hub-hint"><span className="vc-hub-kbd">↵</span> Mention</span>
                        <span className="vc-hub-hint"><span className="vc-hub-kbd">ESC</span> Close</span>
                    </div>
                    <span>{theme === "dark" ? "Dark" : "White"} mode</span>
                </div>
            </div>
        </ModalRoot>
    );
}

const CLOWNFISH_ICON = "data:image/png;base64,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";

type HubView = "hub" | "vc" | "changer" | "transcript" | "nk";
type HubCategory = "all" | "voice" | "utility" | "notifications";
type HubTheme = "dark" | "light";

const getHubTheme = (): HubTheme => settings.store.hubTheme === "light" ? "light" : "dark";
const setHubTheme = (next: HubTheme) => {
    settings.store.hubTheme = next;
    window.dispatchEvent(new CustomEvent("vc-cp-theme", { detail: next }));
};
function useHubTheme(): [HubTheme, () => void] {
    const [theme, setTheme] = useState<HubTheme>(getHubTheme);
    useEffect(() => {
        const onTheme = (e: Event) => setTheme((e as CustomEvent<HubTheme>).detail ?? getHubTheme());
        window.addEventListener("vc-cp-theme", onTheme);
        return () => window.removeEventListener("vc-cp-theme", onTheme);
    }, []);
    return [theme, () => setHubTheme(theme === "dark" ? "light" : "dark")];
}

function ClownfishIcon() {
    return <img className="vc-hub-fish" src={CLOWNFISH_ICON} alt="" />;
}

function HubToolIcon({ kind, size = 16 }: { kind: "find" | "vc" | "changer" | "transcript" | "tagger" | "nk" | "bolt" | "broom"; size?: number; }) {
    const paths: Record<typeof kind, React.ReactNode> = {
        find: (
            <>
                <circle cx="11" cy="11" r="7" />
                <path d="M21 21l-4.3-4.3" />
            </>
        ),
        vc: <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />,
        changer: <path d="M3 10v4m4-8v12m5-16v20m5-16v12m4-8v4" />,
        transcript: (
            <>
                <path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-9l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />
                <path d="M7 9h6M7 13h10" />
            </>
        ),
        tagger: (
            <>
                <path d="M3 4h9l9 9-8 8-10-10z" />
                <circle cx="8" cy="8" r="1" />
            </>
        ),
        nk: (
            <>
                <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                <path d="M17 17H4a1 1 0 0 1-.8-1.6l1.3-1.7A5 5 0 0 0 5.5 10.6V9a6.5 6.5 0 0 1 11.4-4.2" />
                <path d="M18.5 11.4V9a6.5 6.5 0 0 0-.2-1.5" />
                <path d="M21 21 3 3" />
            </>
        ),
        bolt: <path d="M13 2 4 14h7l-1 8 9-12h-7z" />,
        broom: <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" />
    };
    return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            {paths[kind]}
        </svg>
    );
}

function VoiceManagerFallback({ close }: { close: () => void; }) {
    return (
        <div className="vc-hub-vc-empty">
            <div className="vc-hub-vc-msg">Not currently in a voice channel.</div>
            <div className="vc-hub-vc-btns">
                <button className="vc-hub-pill" onClick={() => { close(); openBulk(); }}>Bulk kick / permit</button>
                <button className="vc-hub-pill" onClick={() => { close(); openModal(p => <ErrorBoundary><JoinLogModal modalProps={p} /></ErrorBoundary>); }}>VC join log ({joinLog.length})</button>
                <button className="vc-hub-pill" onClick={() => { close(); openServerCommands(); }}>Server commands</button>
            </div>
        </div>
    );
}

function ClownfishHubPopout({ close }: { close: () => void; }) {
    const [theme, toggleTheme] = useHubTheme();
    const [view, setView] = useState<HubView>("hub");
    const [cat, setCat] = useState<HubCategory>("all");
    const [query, setQuery] = useState("");
    const [selectedIdx, setSelectedIdx] = useState(0);
    const [, tick] = useState(0);
    const myChan = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId());

    useEffect(() => {
        const t = setInterval(() => tick(x => x + 1), 1000);
        return () => clearInterval(t);
    }, []);

    const plugins = Vencord.Plugins.plugins as Record<string, any>;
    const voiceChanger = plugins.VoiceChanger;
    const transcriber = plugins.VcTranscriber;
    const tagger = plugins.VcTagger;
    const notifKiller = plugins["Notifications Killer"];

    const vcName = myChan ? (ChannelStore.getChannel(myChan) as any)?.name || "Voice" : null;
    const changerSt = voiceChanger?.started ? voiceChanger.getHubStatus?.() : null;
    const trSt = transcriber?.started ? transcriber.getHubStatus?.() : null;
    const tagSt = tagger?.started ? tagger.getHubStatus?.() : null;
    const nkSt = notifKiller?.started ? notifKiller.getHubStatus?.() : null;

    const tools: Array<{
        id: string;
        cat: Exclude<HubCategory, "all">;
        icon: "find" | "vc" | "changer" | "transcript" | "tagger" | "nk";
        name: string;
        desc: string;
        badge?: string;
        badgeKind?: "on" | "live" | "warn" | "off";
        disabled?: boolean;
        modal?: boolean;
        onClick(): void;
    }> = [
        {
            id: "find",
            cat: "utility",
            icon: "find",
            name: "Find Member",
            desc: "Search users across all servers",
            modal: true,
            onClick: () => { close(); openSearchMembers(); }
        },
        {
            id: "vc",
            cat: "voice",
            icon: "vc",
            name: "Voice Manager",
            desc: "Lock, hide, kick, bulk & join log",
            badge: vcName ? vcName : "Standby",
            badgeKind: vcName ? "on" : undefined,
            onClick: () => setView("vc")
        },
        {
            id: "changer",
            cat: "voice",
            icon: "changer",
            name: "Voice Changer",
            desc: "Fish Audio voice relay",
            badge: !voiceChanger?.started ? "Off" : changerSt?.active ? "Live" : changerSt?.armed ? "Ready" : "Off",
            badgeKind: !voiceChanger?.started ? "off" : changerSt?.active ? "on" : undefined,
            disabled: !voiceChanger?.started,
            onClick: () => setView("changer")
        },
        {
            id: "transcript",
            cat: "voice",
            icon: "transcript",
            name: "Voice Transcript",
            desc: "Live Whisper speech-to-text",
            badge: !transcriber?.started ? "Off" : trSt?.running ? "Live" : trSt?.lines ? `${trSt.lines} lines` : undefined,
            badgeKind: !transcriber?.started ? "off" : trSt?.running ? "live" : undefined,
            disabled: !transcriber?.started,
            onClick: () => setView("transcript")
        },
        {
            id: "tagger",
            cat: "utility",
            icon: "tagger",
            name: "Voice Tagger",
            desc: "Tagged users & VC join alerts",
            badge: !tagger?.started ? "Off" : tagSt?.count ? `${tagSt.count} tagged` : undefined,
            badgeKind: !tagger?.started ? "off" : undefined,
            disabled: !tagger?.started,
            modal: true,
            onClick: () => { close(); tagger?.openManage?.(); }
        },
        {
            id: "nk",
            cat: "notifications",
            icon: "nk",
            name: "Notifications Killer",
            desc: "Silence servers, @everyone & badges",
            badge: !notifKiller?.started ? "Off" : nkSt?.blocked ? `${nkSt.blocked} blocked` : nkSt?.killed ? `${nkSt.killed}/${nkSt.total}` : undefined,
            badgeKind: !notifKiller?.started ? "off" : nkSt?.blocked ? "warn" : nkSt?.active ? "on" : undefined,
            disabled: !notifKiller?.started,
            onClick: () => setView("nk")
        }
    ];

    const quickActions = [
        {
            id: "qa-nk-mgr",
            cat: "notifications" as const,
            icon: "bolt" as const,
            name: "Notifications Manager",
            desc: "All servers & blocked pings log",
            badge: "Modal",
            disabled: !notifKiller?.started,
            onClick: () => { close(); notifKiller?.openManage?.(); }
        },
        {
            id: "qa-nk-ack",
            cat: "notifications" as const,
            icon: "broom" as const,
            name: "Clear server badges",
            desc: "Mark all unread server channels read",
            badge: "Ack",
            disabled: !notifKiller?.started,
            onClick: () => { notifKiller?.clearAllBadges?.(); }
        }
    ];

    const q = query.trim().toLowerCase();
    const filteredTools = tools.filter(t => {
        if (cat !== "all" && t.cat !== cat) return false;
        if (!q) return true;
        return t.name.toLowerCase().includes(q) || t.desc.toLowerCase().includes(q);
    });
    const filteredQuick = quickActions.filter(a => {
        if (cat !== "all" && a.cat !== cat) return false;
        if (!q) return true;
        return a.name.toLowerCase().includes(q) || a.desc.toLowerCase().includes(q);
    });
    const combined = [...filteredTools, ...filteredQuick];
    const clampedIdx = combined.length ? Math.min(selectedIdx, combined.length - 1) : 0;

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (view !== "hub") {
            if (e.key === "Escape") { e.stopPropagation(); setView("hub"); }
            return;
        }
        if (e.key === "ArrowDown" && combined.length) {
            e.preventDefault();
            setSelectedIdx(i => (i + 1) % combined.length);
        } else if (e.key === "ArrowUp" && combined.length) {
            e.preventDefault();
            setSelectedIdx(i => (i - 1 + combined.length) % combined.length);
        } else if (e.key === "Enter" && combined.length) {
            e.preventDefault();
            const pick = combined[clampedIdx];
            if (pick && !pick.disabled) pick.onClick();
        }
    };

    const topTabs: Array<{ id: HubView | "find" | "tagger"; label?: string; icon?: "find" | "vc" | "changer" | "transcript" | "tagger" | "nk"; tooltip: string; dot?: "on" | "live"; disabled?: boolean; onClick(): void; }> = [
        { id: "hub", label: "All", tooltip: "All tools", onClick: () => setView("hub") },
        { id: "find", icon: "find", tooltip: "Find Member", onClick: () => { close(); openSearchMembers(); } },
        { id: "vc", icon: "vc", tooltip: "Voice Manager", dot: vcName ? "on" : undefined, onClick: () => setView("vc") },
        { id: "changer", icon: "changer", tooltip: "Voice Changer", dot: changerSt?.active ? "on" : undefined, disabled: !voiceChanger?.started, onClick: () => setView("changer") },
        { id: "transcript", icon: "transcript", tooltip: "Voice Transcript", dot: trSt?.running ? "live" : undefined, disabled: !transcriber?.started, onClick: () => setView("transcript") },
        { id: "tagger", icon: "tagger", tooltip: "Voice Tagger", disabled: !tagger?.started, onClick: () => { close(); tagger?.openManage?.(); } },
        { id: "nk", icon: "nk", tooltip: "Notifications Killer", dot: nkSt?.active ? "on" : undefined, disabled: !notifKiller?.started, onClick: () => setView("nk") }
    ];

    return (
        <div className="vc-hub-cp vc-hub-popout" data-theme={theme} role="dialog" aria-label="Plugins Hub" onKeyDown={onKeyDown}>
            <div className="vc-hub-searchbar">
                <img className="vc-hub-fish" src={CLOWNFISH_ICON} alt="" />
                {view === "hub" ? (
                    <input
                        className="vc-hub-search-input"
                        value={query}
                        onChange={e => { setQuery(e.currentTarget.value); setSelectedIdx(0); }}
                        placeholder="Search tools or actions…"
                        autoFocus
                    />
                ) : (
                    <span className="vc-hub-search-input" style={{ fontWeight: 600 }}>
                        {view === "vc" ? "Voice Manager" : view === "changer" ? "Voice Changer" : view === "transcript" ? "Voice Transcript" : "Notifications Killer"}
                    </span>
                )}
                {view === "hub" && query && (
                    <button className="vc-hub-clear-x" onClick={() => setQuery("")} aria-label="Clear search">✕</button>
                )}
                {view !== "hub" && (
                    <button className="vc-hub-theme-btn" onClick={() => setView("hub")}>← All</button>
                )}
                <button className="vc-hub-theme-btn" onClick={toggleTheme} title="Switch Dark / White mode">
                    {theme === "dark" ? "☀ Light" : "🌙 Dark"}
                </button>
            </div>

            <div className="vc-hub-tabs" role="tablist" aria-label="Tools">
                {topTabs.map(t => (
                    <button
                        key={t.id}
                        role="tab"
                        aria-selected={view === t.id}
                        title={t.tooltip}
                        disabled={t.disabled}
                        className={"vc-hub-tab" + (view === t.id ? " vc-hub-tab-on" : "")}
                        onClick={t.onClick}
                    >
                        {t.icon ? <HubToolIcon kind={t.icon} size={15} /> : <span>{t.label}</span>}
                        {t.dot && <span className={"vc-hub-tab-dot" + (t.dot === "live" ? " vc-hub-tab-dot-live" : "")} />}
                    </button>
                ))}
            </div>

            {view === "hub" && (
                <div className="vc-hub-pills" role="group" aria-label="Filter category">
                    {([
                        { id: "all", label: "All" },
                        { id: "voice", label: "Voice" },
                        { id: "utility", label: "Utility" },
                        { id: "notifications", label: "Notifications" }
                    ] as const).map(p => (
                        <button
                            key={p.id}
                            className={"vc-hub-pill" + (cat === p.id ? " vc-hub-pill-on" : "")}
                            onClick={() => { setCat(p.id); setSelectedIdx(0); }}
                        >
                            {p.label}
                        </button>
                    ))}
                </div>
            )}

            <div className={"vc-hub-body" + (view !== "hub" ? " vc-hub-subview" : "")}>
                {view === "hub" ? (
                    combined.length === 0 ? (
                        <div className="vc-hub-empty">
                            <div className="vc-hub-empty-title">No matches found</div>
                            <div className="vc-hub-empty-sub">No tools match "{query.trim()}".</div>
                            <button className="vc-hub-pill" onClick={() => { setQuery(""); setCat("all"); }}>Clear filters</button>
                        </div>
                    ) : (
                        <>
                            {filteredTools.length > 0 && (
                                <>
                                    <div className="vc-hub-sec">
                                        <span>Tools</span>
                                        <span className="vc-hub-sec-cnt">{filteredTools.length}</span>
                                    </div>
                                    {filteredTools.map((it, i) => (
                                        <button
                                            key={it.id}
                                            role="menuitem"
                                            className={"vc-hub-item" + (i === clampedIdx ? " vc-hub-item-sel" : "")}
                                            disabled={it.disabled}
                                            onMouseEnter={() => setSelectedIdx(i)}
                                            onClick={it.onClick}
                                        >
                                            <span className="vc-hub-item-icon"><HubToolIcon kind={it.icon} /></span>
                                            <span className="vc-hub-item-line">
                                                <span className="vc-hub-item-name">{it.name}</span>
                                                <span className="vc-hub-item-desc">· {it.desc}</span>
                                            </span>
                                            {it.badge && (
                                                <span className={"vc-hub-badge" + (it.badgeKind ? ` vc-hub-badge-${it.badgeKind}` : "")}>
                                                    {it.badge}
                                                </span>
                                            )}
                                            <span className="vc-hub-arrow">{it.modal ? "↗" : "›"}</span>
                                        </button>
                                    ))}
                                </>
                            )}
                            {filteredQuick.length > 0 && (
                                <>
                                    <div className="vc-hub-sec">
                                        <span>Quick actions</span>
                                        <span className="vc-hub-sec-cnt">{filteredQuick.length}</span>
                                    </div>
                                    {filteredQuick.map((it, j) => {
                                        const idx = filteredTools.length + j;
                                        return (
                                            <button
                                                key={it.id}
                                                role="menuitem"
                                                className={"vc-hub-item" + (idx === clampedIdx ? " vc-hub-item-sel" : "")}
                                                disabled={it.disabled}
                                                onMouseEnter={() => setSelectedIdx(idx)}
                                                onClick={it.onClick}
                                            >
                                                <span className="vc-hub-item-icon"><HubToolIcon kind={it.icon} /></span>
                                                <span className="vc-hub-item-line">
                                                    <span className="vc-hub-item-name">{it.name}</span>
                                                    <span className="vc-hub-item-desc">· {it.desc}</span>
                                                </span>
                                                <span className="vc-hub-badge">{it.badge}</span>
                                            </button>
                                        );
                                    })}
                                </>
                            )}
                        </>
                    )
                ) : (
                    <>
                        {view === "vc" && (myChan
                            ? <VcPanelContent channelId={myChan} close={close} />
                            : <VoiceManagerFallback close={close} />)}
                        {view === "changer" && (voiceChanger?.started
                            ? voiceChanger.renderPanel?.()
                            : <div className="vc-hub-vc-empty"><div className="vc-hub-vc-msg">Enable VoiceChanger in Vencord Plugins first.</div></div>)}
                        {view === "transcript" && (transcriber?.started
                            ? transcriber.renderPanel?.()
                            : <div className="vc-hub-vc-empty"><div className="vc-hub-vc-msg">Enable VcTranscriber in Vencord Plugins first.</div></div>)}
                        {view === "nk" && (notifKiller?.started
                            ? notifKiller.renderPanel?.(close, theme)
                            : <div className="vc-hub-vc-empty"><div className="vc-hub-vc-msg">Enable Notifications Killer in Vencord Plugins first.</div></div>)}
                    </>
                )}
            </div>

            <div className="vc-hub-footer">
                <div className="vc-hub-footer-hints">
                    {view === "hub" ? (
                        <>
                            <span className="vc-hub-hint"><span className="vc-hub-kbd">↑↓</span> Select</span>
                            <span className="vc-hub-hint"><span className="vc-hub-kbd">↵</span> Open</span>
                        </>
                    ) : (
                        <span className="vc-hub-hint"><span className="vc-hub-kbd">ESC</span> Back</span>
                    )}
                </div>
                <span>{theme === "dark" ? "Dark" : "White"} mode</span>
            </div>
        </div>
    );
}

function FindMembersToolbarButton() {
    const buttonRef = useRef(null);
    const [show, setShow] = useState(false);

    return (
        <Popout
            position="bottom"
            align="right"
            animation={Popout.Animation.SCALE}
            spacing={8}
            shouldShow={show}
            onRequestClose={() => setShow(false)}
            targetElementRef={buttonRef}
            renderPopout={({ closePopout }) => <ErrorBoundary><ClownfishHubPopout close={closePopout} /></ErrorBoundary>}
        >
            {(_, { isShown }) => (
                <HeaderBarIcon
                    ref={buttonRef}
                    className="vc-qk-toolbar-btn"
                    onClick={() => setShow(v => !v)}
                    tooltip={isShown ? null : "Tools: Find Member, Voice & Notifications"}
                    icon={ClownfishIcon}
                    selected={isShown}
                />
            )}
        </Popout>
    );
}

function openSearchMembers() {
    openModal(p => <ErrorBoundary><SearchMembersModal modalProps={p} /></ErrorBoundary>);
}

// ---------- bulk kick / reject ----------

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let bulkRunning = false;
let bulkStop = false;

async function runBulk(kind: "kick" | "reject", ids: string[]) {
    if (bulkRunning) return toast("A bulk action is already running", "failure");
    bulkRunning = true;
    bulkStop = false;
    try {
        const per = Math.max(1, Math.floor(settings.store.bulkPerCommand));
        const template = getCommand(kind);
        for (let i = 0; i < ids.length; i += per) {
            if (bulkStop) return toast(`Stopped after ${i} of ${ids.length}`, "failure");
            const chunk = ids.slice(i, i + per);
            if (!sendCommand(template.replaceAll("{id}", chunk.join(" ")))) return;
            chunk.forEach(id => noteRemoved(kind, id, true));
            if (i + per < ids.length) await sleep(Math.max(0.5, settings.store.bulkDelay) * 1000);
        }
        toast(`${PAST[kind]} ${ids.length} user${ids.length === 1 ? "" : "s"}`, "success");
    } finally {
        bulkRunning = false;
    }
}

async function runBulkPermit(ids: string[]) {
    if (bulkRunning) return toast("A bulk action is already running", "failure");
    bulkRunning = true;
    bulkStop = false;
    try {
        // the bot only takes one ID per permit, so one command each
        for (let i = 0; i < ids.length; i++) {
            if (bulkStop) return toast(`Stopped after ${i} of ${ids.length}`, "failure");
            if (!permitId(ids[i])) return;
            if (i < ids.length - 1) await sleep(Math.max(0.5, settings.store.bulkDelay) * 1000);
        }
        toast(`Permitted ${ids.length} user${ids.length === 1 ? "" : "s"}`, "success");
    } finally {
        bulkRunning = false;
    }
}

function BulkModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const me = UserStore.getCurrentUser()?.id;
    const myChan = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId());
    const inVcKey = useStateFromStores([VoiceStateStore], () => Object.keys((myChan && VoiceStateStore.getVoiceStatesForChannel(myChan)) ?? {}).filter(id => id !== me).join(","), [myChan]);
    const inVc = inVcKey ? inVcKey.split(",") : [];
    const recent = [...removed.keys()].reverse().filter(id => !inVc.includes(id));
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [extra, setExtra] = useState("");

    const extraIds = [...new Set(extra.match(/\d{15,21}/g) ?? [])].filter(id => id !== me);
    const ids = [...new Set([...inVc, ...recent].filter(id => picked.has(id)).concat(extraIds))];
    const flip = (id: string) => setPicked(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
    const go = (kind: "kick" | "reject" | "permit") => {
        if (!ids.length) return;
        modalProps.onClose();
        kind === "permit" ? runBulkPermit(ids) : runBulk(kind, ids);
    };
    const row = (id: string, note?: string) => (
        <label key={id} className="vc-quickkick-bulk-row">
            <input type="checkbox" checked={picked.has(id)} onChange={() => flip(id)} />
            <img className="vc-quickkick-log-avatar" src={avatarUrl(id)} alt="" />
            <span className="vc-quickkick-log-name">{displayName(UserStore.getUser(id), id)}</span>
            <span className="vc-quickkick-log-meta">{note ?? id}</span>
        </label>
    );

    return (
        <Modal
            {...modalProps}
            title={`Bulk kick / reject / permit (${ids.length} selected)`}
            size="md"
            actions={[
                { text: `Reject ${ids.length}`, variant: "critical-primary", onClick: () => go("reject"), disabled: !ids.length },
                { text: `Kick ${ids.length}`, variant: "secondary", onClick: () => go("kick"), disabled: !ids.length },
                { text: `Permit ${ids.length}`, variant: "primary", onClick: () => go("permit"), disabled: !ids.length }
            ] as any}
        >
            <div className="vc-quickkick-bulk">
                <Text variant="text-sm/semibold">In your VC</Text>
                {inVc.length === 0
                    ? <Text variant="text-md/normal">Nobody else is in your VC.</Text>
                    : (
                        <>
                            <div className="vc-quickkick-bulk-tools">
                                <button onClick={() => setPicked(p => new Set([...p, ...inVc]))}>Select all</button>
                                <button onClick={() => setPicked(p => new Set([...p].filter(id => !inVc.includes(id))))}>Clear</button>
                            </div>
                            {inVc.map(id => row(id))}
                        </>
                    )}
                {recent.length > 0 && (
                    <>
                        <Text variant="text-sm/semibold" style={{ marginTop: 10 }}>Recently removed (for permit)</Text>
                        <div className="vc-quickkick-bulk-tools">
                            <button onClick={() => setPicked(p => new Set([...p, ...recent]))}>Select all</button>
                            <button onClick={() => setPicked(p => new Set([...p].filter(id => !recent.includes(id))))}>Clear</button>
                        </div>
                        {recent.map(id => {
                            const rm = removed.get(id)!;
                            return row(id, `${rm.kind === "kick" ? "kicked" : "rejected"} ${new Date(rm.time).toLocaleTimeString()}`);
                        })}
                    </>
                )}
                <Text variant="text-sm/normal" style={{ marginTop: 8 }}>Extra user IDs or @mentions (people not in the VC):</Text>
                <textarea className="vc-quickkick-bulk-extra" value={extra} onChange={e => setExtra(e.currentTarget.value)} placeholder={"123456789012345678\n<@987654321098765432>"} />
            </div>
        </Modal>
    );
}

// ---------- per-server command setup ----------

// ---------- voice bot detection via the server's slash command index ----------

interface BotInfo { id: string; name: string; commands: string[]; }
const VOICE_HINT = /voice|vc|reject|permit|lock|unlock|claim|kick|limit|channel|room|temp/i;
const botCache = new Map<string, BotInfo[]>();

async function fetchVoiceBots(guildId: string): Promise<BotInfo[]> {
    if (botCache.has(guildId)) return botCache.get(guildId)!;
    try {
        const { body } = await RestAPI.get({ url: `/guilds/${guildId}/application-command-index` });
        const apps = new Map<string, string>((body?.applications ?? []).map((a: any) => [a.id, a.name]));
        const byApp = new Map<string, string[]>();
        for (const c of body?.application_commands ?? []) {
            if (c.type && c.type !== 1) continue; // chat commands only
            const names: string[] = [];
            const subs = (c.options ?? []).filter((o: any) => o.type === 1 || o.type === 2);
            if (!subs.length) names.push(c.name);
            for (const o of subs) {
                if (o.type === 1) names.push(`${c.name} ${o.name}`);
                else for (const so of o.options ?? []) names.push(`${c.name} ${o.name} ${so.name}`);
            }
            byApp.set(c.application_id, [...(byApp.get(c.application_id) ?? []), ...names]);
        }
        const bots = [...byApp]
            .filter(([id, cmds]) => VOICE_HINT.test(apps.get(id) ?? "") || cmds.filter(n => VOICE_HINT.test(n)).length >= 2)
            .map(([id, cmds]) => ({ id, name: apps.get(id) ?? "Unknown bot", commands: cmds.filter(n => VOICE_HINT.test(n)).concat(cmds.filter(n => !VOICE_HINT.test(n))) }));
        botCache.set(guildId, bots);
        detectDialect(guildId, bots);
        return bots;
    } catch (e) {
        logger.warn("couldn't load slash commands", e);
        return [];
    }
}

function ServerCommandsModal({ modalProps, guildId }: { modalProps: RenderModalProps; guildId: string; }) {
    const saved: ServerConfig = settings.store.serverCommands?.[guildId] ?? {};
    const [prefix, setPrefix] = useState(saved.prefix ?? "");
    const [cmds, setCmds] = useState<Record<string, string>>(saved.commands ?? {});
    const guildName = GuildStore.getGuild(guildId)?.name ?? "this server";
    const [, rerender] = useState(0);
    const forgetDetected = () => {
        const all: Record<string, ServerConfig> = plain(settings.store.serverCommands);
        if (all[guildId]) {
            delete all[guildId].detected;
            delete all[guildId].detectedBot;
        }
        settings.store.serverCommands = all;
        notifiedGuilds.delete(guildId);
        rerender(x => x + 1);
        toast("Forgot the detected prefix, it will be learned again from the next command", "success");
    };
    const usedPrefix = prefix.trim() || saved.detected || settings.store.defaultPrefix || ".v";
    const dia = dialectById(saved.dialect);
    const [bots, setBots] = useState<BotInfo[] | null>(null);
    useEffect(() => { fetchVoiceBots(guildId).then(setBots); }, [guildId]);
    const detectedBotName = saved.detectedBot && displayName(UserStore.getUser(saved.detectedBot), "a bot");

    const save = () => {
        try {
            const commands = Object.fromEntries(Object.entries(cmds).map(([k, v]) => [k, inputText(v).trim()]).filter(([, v]) => v));
            const all: Record<string, ServerConfig> = plain(settings.store.serverCommands);
            const cleanPrefix = inputText(prefix).trim();
            const next: ServerConfig = { ...all[guildId], prefix: cleanPrefix || undefined, commands };
            if (!next.prefix && !Object.keys(commands).length && !next.detected) delete all[guildId];
            else all[guildId] = next;
            settings.store.serverCommands = all;
            toast(`Saved commands for ${guildName}`, "success");
        } catch (e) {
            logger.error("saving server commands failed", e);
            toast("Couldn't save, see console (Ctrl+Shift+I)", "failure");
        }
        modalProps.onClose();
    };

    return (
        <Modal {...modalProps} title={`Bot commands · ${guildName}`} size="md" actions={[{ text: "Save", variant: "primary", onClick: save }]}>
            <div className="vc-quickkick-srv">
                <div className="vc-quickkick-srv-detect">
                    {saved.detected
                        ? <>🔍 Auto-detected prefix: <b>{saved.detected}</b>{detectedBotName ? <> (answered by <b>{detectedBotName}</b>)</> : null} <button className="vc-quickkick-srv-forget" onClick={forgetDetected} title="Wrong prefix? Forget it and detect again">Forget</button></>
                        : <>🔍 No prefix detected yet. Use any VC command once (e.g. <b>!v lock</b>) in this server and it will be learned when the bot replies.</>}
                </div>
                {dia && <div className="vc-quickkick-srv-detect">✅ Recognised this server's bot: <b>{dia.label}</b>. Its command words (e.g. <b>ban</b>, <b>size</b>) are used automatically and actions it doesn't have are hidden.</div>}
                {bots === null
                    ? <Text variant="text-xs/normal">Looking for voice bots…</Text>
                    : bots.length > 0 && (
                        <div className="vc-quickkick-srv-bots">
                            {bots.map(b => (
                                <div key={b.id}>
                                    <b>{b.name}</b> slash commands: {b.commands.slice(0, 25).map(c => <code key={c}>/{c}</code>)}{b.commands.length > 25 && " …"}
                                </div>
                            ))}
                        </div>
                    )}
                <Text variant="text-sm/normal" style={{ marginTop: 6 }}>Prefix override (empty = {saved.detected ? "detected" : "default"} <b>{saved.detected || settings.store.defaultPrefix || ".v"}</b>), e.g. <b>!v</b>, <b>-v</b>, <b>.vc</b></Text>
                <TextInput value={prefix} onChange={v => setPrefix(inputText(v))} placeholder={saved.detected || settings.store.defaultPrefix || ".v"} />
                <Text variant="text-sm/normal" style={{ marginTop: 10 }}>Only fill these if this server's bot uses different words. Empty = default shown in grey. Use <b>{"{id}"}</b> for the user ID, <b>{"{text}"}</b> for name/limit.</Text>
                {COMMAND_KEYS.map(({ key, label }) => (
                    <div key={key} className="vc-quickkick-srv-row">
                        <span>{label}</span>
                        <TextInput
                            value={cmds[key] ?? ""}
                            onChange={v => setCmds(c => ({ ...c, [key]: inputText(v) }))}
                            placeholder={(dia?.commands[key] || (settings.store[`${key}Command`] as string)).replace(/^(\{p\}|\.v)(?=\s|$)/, usedPrefix)}
                        />
                    </div>
                ))}
            </div>
        </Modal>
    );
}

function openServerCommands() {
    const guildId = currentGuildId();
    if (!guildId) return toast("Join a voice channel in the server first", "failure");
    openModal(p => <ErrorBoundary><ServerCommandsModal modalProps={p} guildId={guildId} /></ErrorBoundary>);
}

// ---------- prompt modal for rename / limit ----------

function PromptModal({ modalProps, title, placeholder, initial, onSubmit }: { modalProps: RenderModalProps; title: string; placeholder: string; initial?: string; onSubmit(v: string): boolean | void; }) {
    const [value, setValue] = useState(initial ?? "");
    // onSubmit returns false to keep the dialog open (invalid input)
    const submit = () => {
        const v = inputText(value).trim();
        if (!v) return toast("Type something first", "failure");
        if (onSubmit(v) !== false) modalProps.onClose();
    };
    return (
        <Modal {...modalProps} title={title} actions={[{ text: "Send", variant: "primary", onClick: submit }]}>
            <div style={{ padding: "8px 0" }}>
                <TextInput value={value} onChange={v => setValue(inputText(v))} onEnter={submit} placeholder={placeholder} autoFocus />
            </div>
        </Modal>
    );
}

const prompt = (title: string, placeholder: string, onSubmit: (v: string) => boolean | void, initial?: string) =>
    openModal(p => <ErrorBoundary><PromptModal modalProps={p} title={title} placeholder={placeholder} initial={initial} onSubmit={onSubmit} /></ErrorBoundary>);

// ---------- ✕ button next to voice users (#2) ----------

// ---------- real server mute / deafen (only works if Discord gives you the permission, e.g. as VC owner) ----------

function canVoiceMod(bit: bigint) {
    const chan = ChannelStore.getChannel(SelectedChannelStore.getVoiceChannelId()!);
    return !!chan && PermissionStore.can(bit, chan);
}

async function setVoiceFlag(user: User, flag: "mute" | "deaf", value: boolean) {
    const chan = ChannelStore.getChannel(SelectedChannelStore.getVoiceChannelId()!);
    if (!chan?.guild_id) return;
    try {
        await RestAPI.patch({ url: `/guilds/${chan.guild_id}/members/${user.id}`, body: { [flag]: value } });
        toast(`${value ? "Force " : "Un-"}${flag === "mute" ? "muted" : "deafened"} ${displayName(user)}`, "success");
    } catch (e: any) {
        toast(`Discord refused: ${e?.body?.message ?? e?.status ?? "no permission"}`, "failure");
    }
}

function openUserMenu(e: React.MouseEvent, user: User) {
    const voice = VoiceStateStore.getVoiceStateForUser(user.id) as any;
    const canMute = canVoiceMod(PermissionsBits.MUTE_MEMBERS);
    const canDeaf = canVoiceMod(PermissionsBits.DEAFEN_MEMBERS);
    ContextMenuApi.openContextMenu(e as any, () => (
        <Menu.Menu navId="vc-quickkick-user" onClose={ContextMenuApi.closeContextMenu} aria-label="VC actions">
            <Menu.MenuGroup label={displayName(user)}>
                {USER_ACTIONS.filter(a => !isUnsupported(a.id)).map(a => (
                    <Menu.MenuItem key={a.id} id={`vc-quickkick-${a.id}`} label={a.label} color={a.danger ? "danger" : undefined} action={() => runUserAction(a.id, user)} />
                ))}
            </Menu.MenuGroup>
            <Menu.MenuGroup label={canMute || canDeaf ? "Voice (everyone)" : "Voice — you don't have permission in this VC"}>
                <Menu.MenuItem
                    id="vc-quickkick-forcemute"
                    label={voice?.mute ? "Force unmute" : "Force mute"}
                    color="danger"
                    disabled={!canMute}
                    action={() => setVoiceFlag(user, "mute", !voice?.mute)}
                />
                <Menu.MenuItem
                    id="vc-quickkick-forcedeaf"
                    label={voice?.deaf ? "Force undeafen" : "Force deafen"}
                    color="danger"
                    disabled={!canDeaf}
                    action={() => setVoiceFlag(user, "deaf", !voice?.deaf)}
                />
            </Menu.MenuGroup>
        </Menu.Menu>
    ));
}

function KickButton({ user }: { user: User; }) {
    const myChan = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId());
    const inMyVc = useStateFromStores([VoiceStateStore], () => !!myChan && !!VoiceStateStore.getVoiceStatesForChannel(myChan)?.[user.id], [myChan, user.id]);
    const { action } = settings.use(["action"]);

    if (!inMyVc || user.id === UserStore.getCurrentUser()?.id) return null;

    const label = action === "kick" ? "Kick" : "Reject";
    return (
        <Tooltip text={<>{label} {displayName(user)} · right-click for more<br />{seenText(user.id)}</>}>
            {props => (
                <span
                    {...props}
                    className="vc-quickkick-btn"
                    role="button"
                    tabIndex={0}
                    aria-label={`${label} ${displayName(user)}`}
                    onMouseDown={e => e.stopPropagation()}
                    onClick={e => { e.preventDefault(); e.stopPropagation(); quickAction(user); }}
                    onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); quickAction(user); } }}
                    onContextMenu={e => { e.preventDefault(); e.stopPropagation(); openUserMenu(e, user); }}
                >
                    ✕
                </span>
            )}
        </Tooltip>
    );
}

// ---------- ✕ button on the big call cards ----------

const TILE_SEL = "[data-selenium-video-tile]";

/** find the user id behind a call card: data attribute first, then React props */
function tileUserId(tile: HTMLElement): string | null {
    const fromAttr = tile.getAttribute("data-selenium-video-tile")?.match(/\d{15,21}/)?.[0];
    if (fromAttr) return fromAttr;
    const key = Object.keys(tile).find(k => k.startsWith("__reactFiber$"));
    let fiber = key ? (tile as any)[key] : null;
    for (let i = 0; fiber && i < 15; i++, fiber = fiber.return) {
        const p = fiber.memoizedProps;
        const id = p?.participantUserId ?? p?.participant?.user?.id ?? p?.userId ?? p?.user?.id;
        if (typeof id === "string" && /^\d{15,21}$/.test(id)) return id;
    }
    return null;
}

function decorateTiles() {
    const myChan = SelectedChannelStore.getVoiceChannelId();
    const me = UserStore.getCurrentUser()?.id;
    const inVc = (myChan && VoiceStateStore.getVoiceStatesForChannel(myChan)) || {};

    document.querySelectorAll<HTMLElement>(TILE_SEL).forEach(tile => {
        const old = tile.querySelector<HTMLElement>(":scope > .vc-quickkick-tile-btn");
        const id = settings.store.tileButton ? tileUserId(tile) : null;
        const show = !!id && id !== me && !!inVc[id];

        if (!show) return void old?.remove();
        const title = `${quickLabel()} · right-click for more · ${seenText(id!)}`;
        if (old?.dataset.uid === id) {
            if (old.title !== title) old.title = title;
            return;
        }
        old?.remove();

        const btn = document.createElement("span");
        btn.className = "vc-quickkick-tile-btn";
        btn.dataset.uid = id!;
        btn.textContent = "✕";
        btn.title = title;
        btn.setAttribute("role", "button");
        const stop = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
        btn.addEventListener("mousedown", e => e.stopPropagation());
        btn.addEventListener("dblclick", stop);
        btn.addEventListener("click", e => {
            stop(e);
            const user = UserStore.getUser(id!);
            if (user) quickAction(user);
        });
        btn.addEventListener("contextmenu", e => {
            stop(e);
            const user = UserStore.getUser(id!);
            if (user) openUserMenu(e as any, user);
        });
        tile.appendChild(btn);
    });
}

let tileObserver: MutationObserver | null = null;
let tileQueued = false;
function queueDecorate() {
    if (tileQueued) return;
    tileQueued = true;
    requestAnimationFrame(() => { tileQueued = false; decorateTiles(); });
}

function startTiles() {
    tileObserver = new MutationObserver(queueDecorate);
    tileObserver.observe(document.body, { childList: true, subtree: true });
    queueDecorate();
}

function stopTiles() {
    tileObserver?.disconnect();
    tileObserver = null;
    document.querySelectorAll(".vc-quickkick-tile-btn").forEach(b => b.remove());
}

// ---------- VC control panel in the chat bar (#3) ----------

// managing / mixer icon for the chat-bar button
function ShieldIcon({ height = 22, width = 22, className }: IconProps) {
    return (
        <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"
            className={(className ? className + " " : "") + "vc-qk-ctrl-icon"}>
            <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
        </svg>
    );
}

// ---------- horizontal VC control panel ----------

const PANEL_ICONS: Record<string, string[]> = {
    lock: ["M6 11h12v9H6z", "M8 11V8a4 4 0 0 1 8 0v3"],
    unlock: ["M6 11h12v9H6z", "M8 11V8a4 4 0 0 1 7-2.6"],
    hide: ["M3 3l18 18", "M10.6 10.6a2 2 0 0 0 2.8 2.8", "M9.9 5.2A9 9 0 0 1 21 12a9.3 9.3 0 0 1-2.2 3M6.6 6.6A9 9 0 0 0 3 12s3 6 9 6a8.6 8.6 0 0 0 2.3-.3"],
    unhide: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
    claim: ["M4 7l4 5 4-7 4 7 4-5v10H4z"],
    rename: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"],
    limit: ["M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M9.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M22 21v-2a4 4 0 0 0-3-3.9"],
    bulk: ["M3 6h18", "M8 6V4h8v2", "M6 6l1 14h10l1-14"],
    cowner: ["M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2", "M19 8v6M22 11h-6"],
    permit: ["M9 12l2 2 4-4", "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z"],
    recent: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5", "M12 8v4l3 2"],
    gear: ["M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z", "M19.4 13.5a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1v.2a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-2.7-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0-1.1-2.7H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.1-2.7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H23a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"],
    log: ["M8 6h13M8 12h13M8 18h13", "M3 6h.01M3 12h.01M3 18h.01"],
    stop: ["M6 6h12v12H6z"],
    search: ["M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z", "M21 21l-4.35-4.35"]
};

function PanelIcon({ name }: { name: string; }) {
    return (
        <svg viewBox="0 0 24 24" width={22} height={22} fill="none" stroke="currentColor"
            strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            {PANEL_ICONS[name].map((d, i) => <path key={i} d={d} />)}
        </svg>
    );
}

type Tool = { icon: string; name: string; key?: string; keep?: boolean; on?: boolean; badge?: number; danger?: boolean; run(): void; };

// live state of the VC, read from the channel itself so it's right no matter who or what changed it
function useVcStatus(channelId: string) {
    const key = useStateFromStores([ChannelStore, VoiceStateStore], () => {
        const ch = ChannelStore.getChannel(channelId) as any;
        if (!ch) return "";
        let deny = 0n;
        try { deny = BigInt(ch.permissionOverwrites?.[ch.guild_id]?.deny ?? 0); } catch { /* unknown shape: treat as open */ }
        const count = Object.keys(VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {}).length;
        return [ch.name ?? "", count, ch.userLimit ?? 0, (deny & PermissionsBits.CONNECT) !== 0n ? 1 : 0, (deny & PermissionsBits.VIEW_CHANNEL) !== 0n ? 1 : 0].join("\n");
    }, [channelId]);
    const [name = "", count = "0", limit = "0", locked, hidden] = key.split("\n");
    return { name, count: Number(count), limit: Number(limit), locked: locked === "1", hidden: hidden === "1" };
}

const openBulk = () => openModal(p => <ErrorBoundary><BulkModal modalProps={p} /></ErrorBoundary>);

function VcPanelContent({ channelId, close }: { channelId: string; close: () => void; }) {
    const st = useVcStatus(channelId);
    const idPrompt = (title: string, onId: (id: string) => void) => prompt(title, "User ID or @mention", v => {
        const id = v.match(/\d{15,21}/)?.[0];
        if (!id) { toast("That's not a user ID", "failure"); return false; }
        onId(id);
    });

    const sections: { label: string; tools: Tool[]; }[] = [
        {
            label: "Channel",
            tools: [
                { icon: "lock", name: "Lock", keep: true, on: st.locked, run: () => runChannelAction("lock") },
                { icon: "unlock", name: "Unlock", keep: true, run: () => runChannelAction("unlock") },
                { icon: "hide", name: "Hide", key: "hide", keep: true, on: st.hidden, run: () => runChannelAction("hide") },
                { icon: "unhide", name: "Unhide", key: "unhide", keep: true, run: () => runChannelAction("unhide") },
                { icon: "rename", name: "Rename", run: () => prompt("Rename VC", "New channel name", v => runChannelAction("name", v), st.name) },
                {
                    icon: "limit", name: "User limit", run: () => prompt("User limit", "0 to 99 (0 = no limit)", v => {
                        const n = Number(v);
                        if (!Number.isInteger(n) || n < 0 || n > 99) { toast("Type a number from 0 to 99", "failure"); return false; }
                        runChannelAction("limit", String(n));
                    }, st.limit ? String(st.limit) : "")
                },
                { icon: "claim", name: "Claim", keep: true, run: () => runChannelAction("claim") }
            ]
        },
        {
            label: "People",
            tools: [
                bulkRunning
                    ? { icon: "stop", name: "Stop bulk action", danger: true, run: () => { bulkStop = true; } }
                    : { icon: "bulk", name: "Bulk kick / reject / permit", run: openBulk },
                ...(removed.size > 0 && !bulkRunning ? [{ icon: "recent", name: "Permit removed", badge: removed.size, run: openBulk }] : []),
                { icon: "permit", name: "Permit by ID", run: () => idPrompt("Permit user", id => permitId(id)) },
                { icon: "cowner", name: "Add co-owner", key: "cowner", run: () => idPrompt("Add co-owner", id => runUserAction("cowner", UserStore.getUser(id) ?? ({ id, username: id } as any as User))) },
                { icon: "search", name: "Search members", run: openSearchMembers }
            ]
        },
        {
            label: "More",
            tools: [
                { icon: "log", name: "Join log", badge: joinLog.length || undefined, run: () => openModal(p => <ErrorBoundary><JoinLogModal modalProps={p} /></ErrorBoundary>) },
                { icon: "gear", name: "Server commands", run: openServerCommands }
            ]
        }
    ];

    return (
        <div className="vc-qk-popout" role="menu" aria-label="VC controls">
            <div className="vc-qk-head">
                <span className="vc-qk-head-name" title={st.name}>{st.name || "Voice channel"}</span>
                <span className="vc-qk-chip">{st.count}{st.limit ? ` / ${st.limit}` : ""} in VC</span>
                {st.locked && <span className="vc-qk-chip vc-qk-chip-on">Locked</span>}
                {st.hidden && <span className="vc-qk-chip vc-qk-chip-on">Hidden</span>}
            </div>
            {sections.map(s => ({ ...s, tools: s.tools.filter(t => !(t.key && isUnsupported(t.key))) })).filter(s => s.tools.length).map(s => (
                <div key={s.label}>
                    <div className="vc-qk-label">{s.label}</div>
                    <div className="vc-qk-grid">
                        {s.tools.map(t => (
                            <button
                                key={t.icon}
                                role="menuitem"
                                className={"vc-qk-tool" + (t.on ? " vc-qk-on" : "") + (t.danger ? " vc-qk-danger" : "")}
                                onClick={() => { t.run(); if (!t.keep) close(); }}
                            >
                                <PanelIcon name={t.icon} />
                                <span>{t.name}</span>
                                {t.badge ? <span className="vc-qk-badge">{t.badge}</span> : null}
                            </button>
                        ))}
                    </div>
                </div>
            ))}
        </div>
    );
}

const PanelButton: ChatBarButtonFactory = ({ channel }) => {
    const myChan = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId());
    const buttonRef = useRef(null);
    const [show, setShow] = useState(false);
    if (!channel || channel.id !== myChan) return null;
    return (
        <Popout
            position="top"
            align="right"
            animation={Popout.Animation.SCALE}
            spacing={8}
            shouldShow={show}
            onRequestClose={() => setShow(false)}
            targetElementRef={buttonRef}
            renderPopout={({ closePopout }) => <ErrorBoundary><VcPanelContent channelId={channel.id} close={closePopout} /></ErrorBoundary>}
        >
            {() => (
                <ChatBarButton tooltip="VC controls" onClick={() => setShow(v => !v)}>
                    <span ref={buttonRef} className="vc-qk-ctrl-btn"><ShieldIcon /></span>
                </ChatBarButton>
            )}
        </Popout>
    );
};

// ---------- auto-reject (#1) + log + seen, from voice events ----------

const autoRejectCooldown = new Map<string, number>();

async function maybeAutoReject(userId: string, channelId: string) {
    if (!settings.store.autoReject) return;
    const tagger = Vencord.Plugins.plugins.VcTagger as any;
    if (!tagger?.started) return;
    if (settings.store.autoRejectOnlyWhenOwner && !iOwnThisVc(channelId)) return;
    if ((autoRejectCooldown.get(userId) ?? 0) > Date.now()) return;

    const tag = await tagger.getTagAsync(userId);
    if (!tag) return;
    // you permitted them after they were tagged -> let them in; tagged again after the permit -> reject
    const permittedAt = permitted.get(userId);
    if (permittedAt && (tag.date ?? 0) < permittedAt) return;
    // still in my VC?
    if (SelectedChannelStore.getVoiceChannelId() !== channelId) return;
    if (!VoiceStateStore.getVoiceStatesForChannel(channelId)?.[userId]) return;

    autoRejectCooldown.set(userId, Date.now() + 20_000);
    const user = UserStore.getUser(userId);
    if (user) runUserAction("reject", user, true);
}

/** Best guess: I own the VC if I was the first in it (no one else there when I joined) */
let ownedChannel: string | null = null;
function iOwnThisVc(channelId: string) {
    return ownedChannel === channelId;
}

// right-click any user (side chat, mentions, member list) -> permit / kick / reject
const userContextPatch: NavContextMenuPatchCallback = (children, { user }: { user?: User; }) => {
    if (!user || user.id === UserStore.getCurrentUser()?.id || !SelectedChannelStore.getVoiceChannelId()) return;
    children.push(
        <Menu.MenuGroup>
            <Menu.MenuItem id="vc-quickkick-ctx" label="VC actions">
                {USER_ACTIONS.filter(a => !isUnsupported(a.id)).map(a => (
                    <Menu.MenuItem key={a.id} id={`vc-quickkick-ctx-${a.id}`} label={a.label} color={a.danger ? "danger" : undefined} action={() => runUserAction(a.id, user)} />
                ))}
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "VcQuickKick",
    description: "One-click kick/reject in your VC, auto-reject tagged users, VC control panel, join log & 'seen before' history",
    authors: [{ name: "you", id: 0n }],
    settings,

    patches: [
        {
            find: "#{intl::GUEST_NAME_SUFFIX})]",
            replacement: {
                match: /(?=\i\?\?\i\.\i\.getName\((\i)\),.{0,80}?#{intl::GUEST_NAME_SUFFIX})/,
                replace: "$self.renderKickButton($1),"
            }
        },
        {
            // add a Find-members icon to the top-right toolbar (near inbox / help)
            find: '?"BACK_FORWARD_NAVIGATION":',
            replacement: {
                match: /(trailing:.{0,50}?)\i\.Fragment,(?=\{children:\[)/,
                replace: "$1$self.SearchTrailing,"
            }
        }
    ],

    contextMenus: {
        "user-context": userContextPatch
    },

    toolboxActions: {
        "VC join log": () => openModal(p => <ErrorBoundary><JoinLogModal modalProps={p} /></ErrorBoundary>)
    },

    chatBarButton: {
        icon: ShieldIcon,
        render: PanelButton
    },

    renderKickButton(user: User) {
        if (!user?.id) return null;
        return (
            <ErrorBoundary noop key="vc-quickkick">
                <KickButton user={user} />
            </ErrorBoundary>
        );
    },


    SearchTrailing({ children }: React.PropsWithChildren) {
        return (
            <>
                {children}
                <ErrorBoundary key="vc-qk-find" noop>
                    <FindMembersToolbarButton />
                </ErrorBoundary>
            </>
        );
    },

    getHubTheme() {
        return getHubTheme();
    },

    setHubTheme(next: HubTheme) {
        setHubTheme(next);
    },

    async start() {
        startTiles();
        FluxDispatcher.subscribe("MESSAGE_CREATE", onMessageCreate);
        seen = (await DataStore.get<Record<string, Seen>>(SEEN_KEY)) ?? {};
        startSaving();

        // count people already with me (e.g. after a reload)
        const chan = SelectedChannelStore.getVoiceChannelId();
        if (chan) Object.keys(VoiceStateStore.getVoiceStatesForChannel(chan) ?? {}).forEach(id => startTogether(id, chan));
    },

    stop() {
        stopTiles();
        FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessageCreate);
        clearInterval(saveTimer);
        stopAllTogether();
        if (seenDirty) DataStore.set(SEEN_KEY, seen);
        pendingDeletes.clear();
        candidates.clear();
        notifiedGuilds.clear();
        removed.clear();
        permitted.clear();
        autoRejectCooldown.clear();
        botCache.clear();
        ownedChannel = null;
        bulkStop = true;
    },

    flux: {
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: { userId: string; channelId?: string; oldChannelId?: string; }[]; }) {
            const myChan = SelectedChannelStore.getVoiceChannelId();
            const me = UserStore.getCurrentUser()?.id;
            if (!me) return;
            queueDecorate();

            for (const { userId, channelId, oldChannelId } of voiceStates) {
                try {
                    if (userId === me) {
                        if (channelId && channelId !== oldChannelId) {
                            stopAllTogether();
                            const others = Object.keys(VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {}).filter(id => id !== me);
                            ownedChannel = others.length === 0 ? channelId : null;
                            const g = ChannelStore.getChannel(channelId)?.guild_id;
                            if (g) void fetchVoiceBots(g).catch(() => {});
                            others.forEach(id => {
                                startTogether(id, channelId);
                                maybeAutoReject(id, channelId);
                            });
                        }
                        continue;
                    }
                    if (!myChan) continue;

                    const chanName = ChannelStore.getChannel(myChan)?.name ?? "?";
                    if (channelId === myChan && oldChannelId !== myChan) {
                        addLog({ userId, type: "join", time: Date.now(), channel: chanName });
                        startTogether(userId, myChan);
                        maybeAutoReject(userId, myChan);
                    } else if (oldChannelId === myChan && channelId !== myChan) {
                        addLog({ userId, type: "leave", time: Date.now(), channel: chanName });
                        stopTogether(userId);
                    }
                } catch (e) {
                    logger.error("voice update failed", e);
                }
            }
        }
    }
});
