/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { Logger } from "@utils/Logger";
import { ModalRoot as ModalRootRaw, ModalSize } from "@utils/modal";
import definePlugin, { OptionType } from "@utils/types";
import type { Guild, RenderModalProps } from "@vencord/discord-types";
import { NotifyHighlights, UserNotificationSetting } from "@vencord/discord-types/enums";
import { findByPropsLazy } from "@webpack";
import {
    ActiveJoinedThreadsStore, ChannelRouter, ChannelStore, FluxDispatcher, GuildChannelStore,
    GuildReadStateStore, GuildStore, Menu, openModal, ReadStateStore,
    SelectedChannelStore, SelectedGuildStore, Tooltip, useEffect, UserGuildSettingsStore,
    UserStore, useState, useStateFromStores
} from "@webpack/common";

import { confirmDialog, toast } from "./ui";

const ModalRoot = ModalRootRaw as any;

type CpTheme = "dark" | "light";
function getHubTheme(): CpTheme {
    const qk = (Vencord.Plugins.plugins as Record<string, any>).VcQuickKick;
    return qk?.getHubTheme?.() === "light" ? "light" : "dark";
}
function setHubThemeGlobal(next: CpTheme) {
    const qk = (Vencord.Plugins.plugins as Record<string, any>).VcQuickKick;
    if (qk?.setHubTheme) qk.setHubTheme(next);
    else window.dispatchEvent(new CustomEvent("vc-cp-theme", { detail: next }));
}
function useCpTheme(): [CpTheme, () => void] {
    const [theme, setTheme] = useState<CpTheme>(getHubTheme);
    useEffect(() => {
        const onTheme = (e: Event) => setTheme((e as CustomEvent<CpTheme>).detail ?? getHubTheme());
        window.addEventListener("vc-cp-theme", onTheme);
        return () => window.removeEventListener("vc-cp-theme", onTheme);
    }, []);
    return [theme, () => setHubThemeGlobal(theme === "dark" ? "light" : "dark")];
}

const logger = new Logger("NotificationsKiller");
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v ?? {}));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const { updateGuildNotificationSettings } = findByPropsLazy("updateGuildNotificationSettings");

// ---------- settings ----------

const settings = definePluginSettings({
    silenceAllByDefault: {
        type: OptionType.BOOLEAN,
        description: "Kill notifications for ALL servers by default (except servers you explicitly allow)",
        default: false,
        onChange: () => refreshReadStates()
    },
    autoLockNewGuilds: {
        type: OptionType.BOOLEAN,
        description: "Automatically mute and suppress @everyone, @roles, highlights, and events when joining a new server",
        default: true
    },
    excludeMemberMentions: {
        type: OptionType.BOOLEAN,
        description: "Exclude members who directly @mention you (turn off to block even direct member tags)",
        default: true,
        onChange: () => refreshReadStates()
    },
    excludeBotMentions: {
        type: OptionType.BOOLEAN,
        description: "Also allow bots that directly @mention you (when excluding member @mentions)",
        default: false,
        onChange: () => refreshReadStates()
    },
    blockEveryoneAndRoles: {
        type: OptionType.BOOLEAN,
        description: "Block @everyone, @here, and @role notifications & badges in silenced servers",
        default: true,
        onChange: () => refreshReadStates()
    },
    hideUnreadBadges: {
        type: OptionType.BOOLEAN,
        description: "Hide red mention badges, white unread dots, Suggested channel pings, and taskbar badges for silenced servers",
        default: true,
        onChange: () => refreshReadStates()
    },
    blockDesktopAndSounds: {
        type: OptionType.BOOLEAN,
        description: "Block desktop notification popups, ping sounds, and taskbar flashes from silenced servers",
        default: true
    },
    autoAckMentions: {
        type: OptionType.BOOLEAN,
        description: "Sync read state to mobile: automatically mark blocked server pings as read",
        default: false
    },
    silencedGuilds: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, boolean>
    },
    allowedGuilds: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, boolean>
    }
});

// ---------- live pub/sub for popout, toolbar icon, and modal ----------

const listeners = new Set<() => void>();
const emit = () => listeners.forEach(fn => fn());

function useLive() {
    const [, force] = useState(0);
    useEffect(() => {
        const fn = () => force(x => x + 1);
        listeners.add(fn);
        return () => void listeners.delete(fn);
    }, []);
}

function refreshReadStates() {
    try { ReadStateStore?.emitChange?.(); } catch { /* store not ready */ }
    try { GuildReadStateStore?.emitChange?.(); } catch { /* store not ready */ }
    emit();
}

// ---------- server state helpers ----------

export function isGuildSilenced(guildId?: string | null): boolean {
    if (!guildId || guildId === "@me" || guildId === "null") return false;
    if (settings.store.silenceAllByDefault) {
        return !settings.store.allowedGuilds?.[guildId];
    }
    return !!settings.store.silencedGuilds?.[guildId];
}

function guildSilencedExplicitlyOrDefault(): boolean {
    if (settings.store.silenceAllByDefault) return true;
    return Object.values(settings.store.silencedGuilds ?? {}).some(Boolean);
}

function countSilencedGuilds(): number {
    const guilds = Object.keys(GuildStore?.getGuilds?.() ?? {});
    return guilds.filter(id => isGuildSilenced(id)).length;
}

function guildIconUrl(guild?: Guild | null, size = 64): string | null {
    if (!guild?.icon) return null;
    return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.webp?size=${size}`;
}

function isNativeLocked(guildId: string): boolean {
    try {
        return (
            UserGuildSettingsStore.isMuted(guildId) &&
            UserGuildSettingsStore.isSuppressEveryoneEnabled(guildId) &&
            UserGuildSettingsStore.isSuppressRolesEnabled(guildId) &&
            UserGuildSettingsStore.getMessageNotifications(guildId) === UserNotificationSetting.NO_MESSAGES &&
            UserGuildSettingsStore.getNotifyHighlights(guildId) === NotifyHighlights.DISABLED &&
            UserGuildSettingsStore.isMuteScheduledEventsEnabled(guildId)
        );
    } catch {
        return false;
    }
}

function applyNativeLock(guildId: string, silentToast = false) {
    if (!guildId || guildId === "@me" || guildId === "null") return;
    try {
        updateGuildNotificationSettings(guildId, {
            muted: true,
            message_notifications: UserNotificationSetting.NO_MESSAGES,
            suppress_everyone: true,
            suppress_roles: true,
            mute_scheduled_events: true,
            notify_highlights: NotifyHighlights.DISABLED,
            mobile_push: false
        });
        if (!silentToast) {
            const name = GuildStore.getGuild(guildId)?.name ?? "server";
            toast(`Locked Discord notification settings for ${name}`, "success");
        }
    } catch (e) {
        logger.error("Failed to update guild notification settings", guildId, e);
        if (!silentToast) toast("Couldn't update server notification settings", "failure");
    }
}

function applyNativeUnmute(guildId: string) {
    if (!guildId || guildId === "@me" || guildId === "null") return;
    try {
        updateGuildNotificationSettings(guildId, {
            muted: false,
            message_notifications: UserNotificationSetting.ONLY_MENTIONS
        });
    } catch (e) {
        logger.error("Failed to unmute guild", guildId, e);
    }
}

function setGuildSilenced(guildId: string, silence: boolean, syncNative = true) {
    if (!guildId || guildId === "@me" || guildId === "null") return;

    if (settings.store.silenceAllByDefault) {
        const nextAllowed = plain(settings.store.allowedGuilds);
        if (silence) delete nextAllowed[guildId];
        else nextAllowed[guildId] = true;
        settings.store.allowedGuilds = nextAllowed;
    } else {
        const nextSilenced = plain(settings.store.silencedGuilds);
        if (silence) nextSilenced[guildId] = true;
        else delete nextSilenced[guildId];
        settings.store.silencedGuilds = nextSilenced;
    }

    if (syncNative) {
        if (silence && !isNativeLocked(guildId)) applyNativeLock(guildId, true);
        else if (!silence && UserGuildSettingsStore.isMuted(guildId)) applyNativeUnmute(guildId);
    }

    refreshReadStates();
    const name = GuildStore.getGuild(guildId)?.name ?? "server";
    toast(silence ? `Notifications killed for ${name}` : `Allowed notifications for ${name}`, "success");
}

function setAllGuildsSilenced(silence: boolean) {
    const guildIds = Object.keys(GuildStore.getGuilds());
    if (silence) {
        settings.store.allowedGuilds = {};
        const next: Record<string, boolean> = {};
        for (const id of guildIds) next[id] = true;
        settings.store.silencedGuilds = next;
    } else {
        settings.store.silenceAllByDefault = false;
        settings.store.silencedGuilds = {};
        settings.store.allowedGuilds = {};
    }
    refreshReadStates();
    toast(silence ? `Killed notifications on all ${guildIds.length} servers` : "Restored notifications for all servers", "success");
}

function handleNewGuild(guildId: string | null) {
    if (!guildId || guildId === "@me" || guildId === "null") return;
    if (settings.store.autoLockNewGuilds || settings.store.silenceAllByDefault) {
        setTimeout(() => {
            if (settings.store.autoLockNewGuilds) applyNativeLock(guildId, true);
            if (settings.store.silenceAllByDefault) refreshReadStates();
        }, 600);
    }
}

// ---------- bulk native lockdown queue (rate-limit safe) ----------

interface BulkJob { done: number; total: number; stopping: boolean; }
let bulkJob: BulkJob | null = null;

async function lockAllSilencedNatively() {
    if (bulkJob) return toast("Already locking servers…", "failure");
    const targets = Object.keys(GuildStore.getGuilds()).filter(id => isGuildSilenced(id) && !isNativeLocked(id));
    if (!targets.length) return toast("All silenced servers already have native notifications locked", "success");

    const j: BulkJob = bulkJob = { done: 0, total: targets.length, stopping: false };
    emit();
    try {
        for (const gid of targets) {
            if (j.stopping) break;
            applyNativeLock(gid, true);
            j.done++;
            emit();
            if (j.done < j.total && !j.stopping) await sleep(450);
        }
        toast(j.stopping ? `Stopped after ${j.done} / ${j.total} servers` : `Locked native settings on ${j.done} server${j.done === 1 ? "" : "s"}`, "success");
    } finally {
        bulkJob = null;
        emit();
    }
}

// ---------- ack / badge clearing ----------

function collectUnreadChannels(onlySilenced: boolean) {
    if (!ReadStateStore) return [];
    const channels: Array<{ channelId: string; messageId: string | null; readStateType: number; }> = [];

    for (const guild of Object.values(GuildStore.getGuilds())) {
        if (onlySilenced && !isGuildSilenced(guild.id)) continue;
        const gc = GuildChannelStore.getChannels(guild.id);
        const list = [
            ...(gc?.SELECTABLE ?? []),
            ...(gc?.VOCAL ?? []),
            ...Object.values(ActiveJoinedThreadsStore?.getActiveJoinedThreadsForGuild?.(guild.id) ?? {})
                .flatMap(threads => Object.values(threads as Record<string, any>))
        ];
        for (const item of list as Array<{ channel: { id: string; }; }>) {
            const cid = item?.channel?.id;
            if (!cid) continue;
            const origHasUnread = origReadMethods.hasUnread ? origReadMethods.hasUnread(cid) : ReadStateStore.hasUnread(cid);
            const origMention = origReadMethods.getMentionCount ? origReadMethods.getMentionCount(cid) : ReadStateStore.getMentionCount(cid);
            if (!origHasUnread && !origMention) continue;
            channels.push({
                channelId: cid,
                messageId: ReadStateStore.lastMessageId(cid),
                readStateType: 0
            });
        }
    }
    return channels;
}

function clearServerBadges(onlySilenced = false) {
    const channels = collectUnreadChannels(onlySilenced);
    if (!channels.length) {
        refreshReadStates();
        return toast("No unread server badges to clear", "message");
    }
    FluxDispatcher.dispatch({
        type: "BULK_ACK",
        context: "APP",
        channels
    });
    refreshReadStates();
    toast(`Cleared badges across ${channels.length} channel${channels.length === 1 ? "" : "s"}`, "success");
}

let autoAckTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAutoAck() {
    if (!settings.store.autoAckMentions || autoAckTimer) return;
    autoAckTimer = setTimeout(() => {
        autoAckTimer = null;
        if (!settings.store.autoAckMentions) return;
        const channels = collectUnreadChannels(true);
        if (channels.length) {
            FluxDispatcher.dispatch({ type: "BULK_ACK", context: "APP", channels });
        }
    }, 2500);
}

// ---------- blocked ping tracking & classification ----------

type PingKind = "@everyone" | "@here" | "@role" | "@you" | "message";

interface BlockedEntry {
    id: string;
    guildId: string;
    guildName: string;
    channelId: string;
    channelName: string;
    authorName: string;
    kind: PingKind;
    snippet: string;
    time: number;
}

let totalBlockedCount = 0;
const blockedByGuild = new Map<string, number>();
const blockedLog: BlockedEntry[] = [];
const countedMessageIds = new Set<string>();
const MAX_LOG = 150;

function isDirectUserMention(message: any, me?: string): boolean {
    if (!me) return false;
    return Array.isArray(message?.mentions) && message.mentions.some((u: any) => u?.id === me);
}

function classifyPing(message: any): PingKind {
    const me = UserStore.getCurrentUser()?.id;
    if (isDirectUserMention(message, me)) return "@you";
    if (message?.mention_everyone) {
        return typeof message?.content === "string" && message.content.includes("@here") ? "@here" : "@everyone";
    }
    if (Array.isArray(message?.mention_roles) && message.mention_roles.length > 0) return "@role";
    return "message";
}

function isMessageBlocked(message: any): { block: boolean; kind: PingKind; guildId: string; } | null {
    if (!message?.channel_id) return null;
    const ch = ChannelStore.getChannel(message.channel_id) as any;
    if (!ch?.guild_id) return null;
    if (!isGuildSilenced(ch.guild_id)) return null;

    const me = UserStore.getCurrentUser()?.id;
    if (me && message.author?.id === me) return null;

    const kind = classifyPing(message);

    // Real members (or optionally bots) who directly @tag you are excluded when excludeMemberMentions is ON
    if (kind === "@you") {
        const isBot = !!message.author?.bot;
        if (settings.store.excludeMemberMentions && (!isBot || settings.store.excludeBotMentions)) {
            return null;
        }
    }

    if ((kind === "@everyone" || kind === "@here" || kind === "@role") && !settings.store.blockEveryoneAndRoles) {
        return null;
    }

    return { block: true, kind, guildId: ch.guild_id };
}

function recordBlocked(message: any, guildId: string, kind: PingKind) {
    if (!message?.id || countedMessageIds.has(message.id)) return;
    countedMessageIds.add(message.id);
    if (countedMessageIds.size > 500) {
        const first = countedMessageIds.values().next().value;
        if (first) countedMessageIds.delete(first);
    }

    totalBlockedCount++;
    blockedByGuild.set(guildId, (blockedByGuild.get(guildId) ?? 0) + 1);

    if (kind !== "message") {
        const ch = ChannelStore.getChannel(message.channel_id) as any;
        const guild = GuildStore.getGuild(guildId);
        const author = message.author;
        blockedLog.unshift({
            id: message.id,
            guildId,
            guildName: guild?.name ?? "Unknown server",
            channelId: message.channel_id,
            channelName: ch?.name ?? "channel",
            authorName: author?.globalName ?? author?.username ?? "Unknown",
            kind,
            snippet: String(message.content ?? "").replace(/\s+/g, " ").trim().slice(0, 140) || "(attachment / embed)",
            time: Date.now()
        });
        if (blockedLog.length > MAX_LOG) blockedLog.pop();
    }

    if (settings.store.autoAckMentions) scheduleAutoAck();
    emit();
}

// ---------- store wrappers for ReadStateStore & GuildReadStateStore ----------

interface SavedDescriptor {
    hadOwn: boolean;
    descriptor?: PropertyDescriptor;
}

const savedReadDescriptors = new Map<string, SavedDescriptor>();
const savedGuildReadDescriptors = new Map<string, SavedDescriptor>();
const origReadMethods: Record<string, (...args: any[]) => any> = {};
const origGuildReadMethods: Record<string, (...args: any[]) => any> = {};
let storesWrapped = false;
let wrapRetryTimer: ReturnType<typeof setTimeout> | null = null;

function wrapMethod(
    store: any,
    key: string,
    savedMap: Map<string, SavedDescriptor>,
    origMap: Record<string, (...args: any[]) => any>,
    wrapper: (orig: (...args: any[]) => any, ...args: any[]) => any
) {
    const raw = store?.[key];
    if (typeof raw !== "function" || savedMap.has(key)) return;
    const hadOwn = Object.prototype.hasOwnProperty.call(store, key);
    const descriptor = hadOwn ? Object.getOwnPropertyDescriptor(store, key) : undefined;
    savedMap.set(key, { hadOwn, descriptor });

    const boundOrig = raw.bind(store);
    origMap[key] = boundOrig;

    store[key] = function (...args: any[]) {
        try {
            return wrapper(boundOrig, ...args);
        } catch {
            return boundOrig(...args);
        }
    };
}

function unwrapAll(store: any, savedMap: Map<string, SavedDescriptor>, origMap: Record<string, (...args: any[]) => any>) {
    if (!store) return;
    for (const [key, info] of savedMap.entries()) {
        if (info.hadOwn && info.descriptor) {
            Object.defineProperty(store, key, info.descriptor);
        } else {
            delete store[key];
        }
        delete origMap[key];
    }
    savedMap.clear();
}

function shouldHideBadgesForGuild(guildId?: string | null): boolean {
    return settings.store.hideUnreadBadges && isGuildSilenced(guildId);
}

// Only force mentionCount=0 on read-state getters when member @mentions are NOT excluded.
// When member @mentions ARE excluded, ReadStateStore.MESSAGE_CREATE still blocks @everyone/@here/@role,
// while direct member @mentions increment mentionCount and keep their red badge.
function shouldHideMentionCountsForGuild(guildId?: string | null): boolean {
    return settings.store.hideUnreadBadges && !settings.store.excludeMemberMentions && isGuildSilenced(guildId);
}

function channelGuildId(channelId?: string | null): string | null {
    if (!channelId) return null;
    return (ChannelStore?.getChannel?.(channelId) as any)?.guild_id ?? null;
}

function installStoreWrappers() {
    if (storesWrapped) return;
    if (!ReadStateStore || !GuildReadStateStore || !ChannelStore || !GuildStore) {
        wrapRetryTimer = setTimeout(installStoreWrappers, 250);
        return;
    }
    storesWrapped = true;

    wrapMethod(ReadStateStore, "getMentionCount", savedReadDescriptors, origReadMethods, (orig, channelId, type) => {
        if (shouldHideMentionCountsForGuild(channelGuildId(channelId))) return 0;
        return orig(channelId, type);
    });

    wrapMethod(ReadStateStore, "getUnreadCount", savedReadDescriptors, origReadMethods, (orig, channelId, type) => {
        if (shouldHideBadgesForGuild(channelGuildId(channelId))) return 0;
        return orig(channelId, type);
    });

    wrapMethod(ReadStateStore, "hasUnread", savedReadDescriptors, origReadMethods, (orig, channelId, type) => {
        if (shouldHideBadgesForGuild(channelGuildId(channelId))) return false;
        return orig(channelId, type);
    });

    wrapMethod(ReadStateStore, "hasUnreadOrMentions", savedReadDescriptors, origReadMethods, (orig, channelId, type) => {
        const gid = channelGuildId(channelId);
        if (shouldHideMentionCountsForGuild(gid)) return false;
        if (shouldHideBadgesForGuild(gid)) {
            return (origReadMethods.getMentionCount?.(channelId, type) ?? 0) > 0;
        }
        return orig(channelId, type);
    });

    wrapMethod(ReadStateStore, "hasTrackedUnread", savedReadDescriptors, origReadMethods, (orig, channelId) => {
        if (shouldHideBadgesForGuild(channelGuildId(channelId))) return false;
        return orig(channelId);
    });

    wrapMethod(ReadStateStore, "hasUnreadPins", savedReadDescriptors, origReadMethods, (orig, channelId) => {
        if (shouldHideBadgesForGuild(channelGuildId(channelId))) return false;
        return orig(channelId);
    });

    wrapMethod(ReadStateStore, "isForumPostUnread", savedReadDescriptors, origReadMethods, (orig, channelId) => {
        if (shouldHideBadgesForGuild(channelGuildId(channelId))) return false;
        return orig(channelId);
    });

    wrapMethod(ReadStateStore, "isNewForumThread", savedReadDescriptors, origReadMethods, (orig, threadId, parentChannelId, guildId) => {
        if (shouldHideBadgesForGuild(guildId ?? channelGuildId(parentChannelId))) return false;
        return orig(threadId, parentChannelId, guildId);
    });

    wrapMethod(ReadStateStore, "getGuildChannelUnreadState", savedReadDescriptors, origReadMethods, (orig, channel, ...rest) => {
        const gid = channel?.guild_id;
        if (shouldHideMentionCountsForGuild(gid)) {
            return { mentionCount: 0, unread: false, isMentionLowImportance: true };
        }
        const res = orig(channel, ...rest);
        if (shouldHideBadgesForGuild(gid) && res) {
            return { ...res, unread: false };
        }
        return res;
    });

    wrapMethod(ReadStateStore, "getMentionChannelIds", savedReadDescriptors, origReadMethods, orig => {
        const ids: string[] = orig();
        if (!settings.store.hideUnreadBadges || settings.store.excludeMemberMentions) return ids;
        return ids.filter(cid => !isGuildSilenced(channelGuildId(cid)));
    });

    wrapMethod(GuildReadStateStore, "getMentionCount", savedGuildReadDescriptors, origGuildReadMethods, (orig, guildId) => {
        if (shouldHideMentionCountsForGuild(guildId)) return 0;
        return orig(guildId);
    });

    wrapMethod(GuildReadStateStore, "hasUnread", savedGuildReadDescriptors, origGuildReadMethods, (orig, guildId) => {
        if (shouldHideBadgesForGuild(guildId)) return false;
        return orig(guildId);
    });

    wrapMethod(GuildReadStateStore, "getGuildHasUnreadIgnoreMuted", savedGuildReadDescriptors, origGuildReadMethods, (orig, guildId) => {
        if (shouldHideBadgesForGuild(guildId)) return false;
        return orig(guildId);
    });

    wrapMethod(GuildReadStateStore, "getHighImportanceMentionCountForChannel", savedGuildReadDescriptors, origGuildReadMethods, (orig, guildId, channelId) => {
        if (shouldHideMentionCountsForGuild(guildId ?? channelGuildId(channelId))) return 0;
        return orig(guildId, channelId);
    });

    const subtractSilencedMentions = (origTotal: number) => {
        if (!settings.store.hideUnreadBadges || settings.store.excludeMemberMentions) return origTotal;
        let hidden = 0;
        for (const gid of Object.keys(GuildStore.getGuilds())) {
            if (isGuildSilenced(gid)) {
                hidden += origGuildReadMethods.getMentionCount?.(gid) ?? 0;
            }
        }
        return Math.max(0, origTotal - hidden);
    };

    wrapMethod(GuildReadStateStore, "getTotalMentionCount", savedGuildReadDescriptors, origGuildReadMethods, (orig, excludePrivateChannels) => {
        return subtractSilencedMentions(orig(excludePrivateChannels));
    });

    wrapMethod(GuildReadStateStore, "getTotalNotificationsMentionCount", savedGuildReadDescriptors, origGuildReadMethods, (orig, excludePrivateChannels) => {
        return subtractSilencedMentions(orig(excludePrivateChannels));
    });

    wrapMethod(GuildReadStateStore, "hasAnyUnread", savedGuildReadDescriptors, origGuildReadMethods, orig => {
        const res = orig();
        if (!res || !settings.store.hideUnreadBadges) return res;
        for (const gid of Object.keys(GuildStore.getGuilds())) {
            if (!isGuildSilenced(gid) && (origGuildReadMethods.hasUnread?.(gid) ?? false)) return true;
        }
        return (origGuildReadMethods.getPrivateChannelMentionCount?.() ?? 0) > 0;
    });

    refreshReadStates();
}

// ---------- header bar button & popout UI ----------

function BellShieldIcon({ active, size = 20 }: { active: boolean; size?: number; }) {
    return (
        <span className="vc-nk-toolbar-wrap">
            <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                <path d="M17 17H4a1 1 0 0 1-.8-1.6l1.3-1.7A5 5 0 0 0 5.5 10.6V9a6.5 6.5 0 0 1 11.4-4.2" />
                <path d="M18.5 11.4V9a6.5 6.5 0 0 0-.2-1.5" />
                <path d="M21 21 3 3" />
            </svg>
            {active && <span className="vc-nk-toolbar-dot" />}
        </span>
    );
}

function GuildAvatar({ guild, small }: { guild?: Guild | null; small?: boolean; }) {
    const url = guildIconUrl(guild, small ? 48 : 64);
    const cls = "vc-nk-server-icon" + (small ? " vc-nk-server-icon-sm" : "");
    if (url) return <img className={cls} src={url} alt="" loading="lazy" />;
    const letter = (guild?.name?.trim()?.[0] ?? "?").toUpperCase();
    return <span className={`${cls} vc-nk-server-letter`}>{letter}</span>;
}

function InfoIconBtn({ info, active, onClick }: { info: string; active: boolean; onClick(): void; }) {
    return (
        <Tooltip text={info}>
            {props => (
                <button
                    {...props}
                    type="button"
                    className={"vc-nk-info-btn" + (active ? " vc-nk-info-btn-on" : "")}
                    aria-label={info}
                    aria-expanded={active}
                    onMouseDown={e => e.stopPropagation()}
                    onClick={e => {
                        e.preventDefault();
                        e.stopPropagation();
                        onClick();
                    }}
                >
                    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="9.5" />
                        <path d="M12 16v-4.5" />
                        <path d="M12 8h.01" />
                    </svg>
                </button>
            )}
        </Tooltip>
    );
}

function InfoNote({ title, text, onClose }: { title: string; text: string; onClose(): void; }) {
    return (
        <div className="vc-nk-info-note" role="note">
            <span><b>{title}:</b> {text}</span>
            <button type="button" className="vc-nk-info-close" onClick={onClose} aria-label="Close info">✕</button>
        </div>
    );
}

function SwitchRow({
    id, label, info, indent, checked, activeInfo, onToggleInfo, onToggle
}: {
    id: string;
    label: string;
    info: string;
    indent?: boolean;
    checked: boolean;
    activeInfo: string | null;
    onToggleInfo(id: string): void;
    onToggle(): void;
}) {
    const isInfoOpen = activeInfo === id;
    return (
        <>
            <div
                className={"vc-nk-row" + (indent ? " vc-nk-row-sub-indent" : "")}
                role="switch"
                tabIndex={0}
                aria-checked={checked}
                onClick={onToggle}
                onKeyDown={e => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onToggle();
                    }
                }}
            >
                <span className="vc-nk-row-label">
                    <span>{label}</span>
                    <InfoIconBtn info={info} active={isInfoOpen} onClick={() => onToggleInfo(id)} />
                </span>
                <span className={"vc-nk-switch" + (checked ? " vc-nk-switch-on" : "")} />
            </div>
            {isInfoOpen && <InfoNote title={label} text={info} onClose={() => onToggleInfo(id)} />}
        </>
    );
}

function RulePill({
    id, label, info, checked, activeInfo, onToggleInfo, onToggle
}: {
    id: string;
    label: string;
    info: string;
    checked: boolean;
    activeInfo: string | null;
    onToggleInfo(id: string): void;
    onToggle(): void;
}) {
    const isInfoOpen = activeInfo === id;
    return (
        <div
            className={"vc-nk-rule-pill" + (checked ? " vc-nk-rule-pill-on" : "")}
            role="switch"
            tabIndex={0}
            aria-checked={checked}
            onClick={onToggle}
            onKeyDown={e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onToggle();
                }
            }}
        >
            <span className="vc-nk-rule-left">
                <span>{label}</span>
                <InfoIconBtn info={info} active={isInfoOpen} onClick={() => onToggleInfo(id)} />
            </span>
            <span className="vc-nk-rule-dot" />
        </div>
    );
}

const RULE_INFO: Record<string, { title: string; text: string; }> = {
    everyone: {
        title: "@everyone & @role",
        text: "Blocks @everyone, @here, and all @role pings from triggering alerts or badges in killed servers."
    },
    badges: {
        title: "Hide red badges",
        text: "Hides red mention counters, white unread dots, Suggested channel pings, and Windows taskbar counts for killed servers while keeping DMs untouched."
    },
    popups: {
        title: "Popups & sounds",
        text: "Suppresses Windows desktop notifications, in-app ping sounds, and taskbar flashes from killed servers."
    },
    mobile: {
        title: "Sync to mobile",
        text: "Automatically marks blocked server pings as read on Discord's servers so your phone doesn't keep showing red badges either."
    }
};

function NotificationsKillerPopout({ close, embedded, forcedTheme }: { close: () => void; embedded?: boolean; forcedTheme?: CpTheme; }) {
    const [ownTheme] = useCpTheme();
    const theme = forcedTheme ?? ownTheme;
    const s = settings.use([
        "silenceAllByDefault",
        "autoLockNewGuilds",
        "excludeMemberMentions",
        "excludeBotMentions",
        "blockEveryoneAndRoles",
        "hideUnreadBadges",
        "blockDesktopAndSounds",
        "autoAckMentions",
        "silencedGuilds",
        "allowedGuilds"
    ]);
    useLive();

    const [openInfo, setOpenInfo] = useState<string | null>(null);
    const toggleInfo = (id: string) => setOpenInfo(cur => (cur === id ? null : id));

    const currentGuildId = useStateFromStores([SelectedGuildStore, SelectedChannelStore], () => {
        return SelectedGuildStore.getGuildId() ?? channelGuildId(SelectedChannelStore.getChannelId());
    });
    const currentGuild = currentGuildId ? GuildStore.getGuild(currentGuildId) : null;
    const currentSilenced = currentGuild ? isGuildSilenced(currentGuild.id) : false;
    const currentLocked = currentGuild ? isNativeLocked(currentGuild.id) : false;
    const silencedCount = countSilencedGuilds();
    const totalGuilds = Object.keys(GuildStore.getGuilds()).length;
    const activeRuleInfo = openInfo ? RULE_INFO[openInfo] : undefined;

    return (
        <div className={embedded ? "vc-cp vc-nk-popout" : "vc-cp vc-cp-shell vc-nk-popout"} data-theme={theme} role="dialog" aria-label="Notifications Killer">
            {currentGuild && (
                <>
                    <div className="vc-cp-sec">
                        <span>Current server</span>
                        <span className={"vc-cp-chip" + (silencedCount > 0 ? " vc-cp-chip-green" : "")}>
                            {s.silenceAllByDefault ? `All (${silencedCount}/${totalGuilds})` : `${silencedCount} killed`}
                        </span>
                        {totalBlockedCount > 0 && (
                            <span className="vc-cp-chip vc-cp-chip-warn">{totalBlockedCount} blocked</span>
                        )}
                    </div>
                    <div className={"vc-nk-srv-row" + (currentSilenced ? " vc-nk-srv-row-on" : "")}>
                        <GuildAvatar guild={currentGuild} />
                        <div className="vc-nk-srv-info">
                            <span className="vc-nk-srv-name" title={currentGuild.name}>{currentGuild.name}</span>
                            <span className="vc-nk-srv-sub">
                                {currentSilenced
                                    ? `Killed${currentLocked ? " · Native locked" : " · Local shield"}`
                                    : "Notifications active"}
                            </span>
                        </div>
                        <InfoIconBtn
                            info="Kill or allow notifications for this server. Killing also locks Discord's mute, Nothing, @everyone, @roles, highlights & events."
                            active={openInfo === "current"}
                            onClick={() => toggleInfo("current")}
                        />
                        <button
                            className={"vc-cp-pill" + (currentSilenced ? " vc-cp-pill-green" : "")}
                            onClick={() => setGuildSilenced(currentGuild.id, !currentSilenced)}
                        >
                            {currentSilenced ? "Killed" : "Kill"}
                        </button>
                    </div>
                    {openInfo === "current" && (
                        <InfoNote
                            title={currentGuild.name}
                            text="Kills or allows notifications for this server. Killing also sets Discord's Mute, Nothing, Suppress @everyone/@roles, Highlights off, and Events muted."
                            onClose={() => setOpenInfo(null)}
                        />
                    )}
                </>
            )}

            <div className="vc-cp-sec"><span>Mode & exclusions</span></div>
            <SwitchRow
                id="all"
                label="Kill all servers by default"
                info="Kills notifications for every server you're in or join unless you explicitly allow it in Manage servers or right-click menu. DMs are never blocked."
                checked={s.silenceAllByDefault}
                activeInfo={openInfo}
                onToggleInfo={toggleInfo}
                onToggle={() => {
                    settings.store.silenceAllByDefault = !s.silenceAllByDefault;
                    refreshReadStates();
                }}
            />
            <SwitchRow
                id="autolock"
                label="Auto-lock newly joined servers"
                info="Whenever you join a new server, automatically turns on Discord's Mute, Nothing, Suppress @everyone/@here, Suppress Roles, Highlights off, and Mute Events."
                checked={s.autoLockNewGuilds}
                activeInfo={openInfo}
                onToggleInfo={toggleInfo}
                onToggle={() => { settings.store.autoLockNewGuilds = !s.autoLockNewGuilds; }}
            />
            <SwitchRow
                id="excludemembers"
                label="Exclude members who @mention you"
                info="Lets direct @username tags from real server members come through even in killed servers. Turn OFF to block even direct member tags."
                checked={s.excludeMemberMentions}
                activeInfo={openInfo}
                onToggleInfo={toggleInfo}
                onToggle={() => {
                    settings.store.excludeMemberMentions = !s.excludeMemberMentions;
                    refreshReadStates();
                }}
            />
            {s.excludeMemberMentions && (
                <SwitchRow
                    id="excludebots"
                    label="↳ Also allow bot @mentions"
                    info="When OFF, spammy bots (level-up, giveaway, welcome bots) that @tag you stay blocked while real human members still get through."
                    indent
                    checked={s.excludeBotMentions}
                    activeInfo={openInfo}
                    onToggleInfo={toggleInfo}
                    onToggle={() => {
                        settings.store.excludeBotMentions = !s.excludeBotMentions;
                        refreshReadStates();
                    }}
                />
            )}

            <div className="vc-cp-sec"><span>Blocking rules</span></div>
            <div className="vc-nk-rules-grid">
                <RulePill
                    id="everyone"
                    label="@everyone & @role"
                    info={RULE_INFO.everyone.text}
                    checked={s.blockEveryoneAndRoles}
                    activeInfo={openInfo}
                    onToggleInfo={toggleInfo}
                    onToggle={() => {
                        settings.store.blockEveryoneAndRoles = !s.blockEveryoneAndRoles;
                        refreshReadStates();
                    }}
                />
                <RulePill
                    id="badges"
                    label="Hide red badges"
                    info={RULE_INFO.badges.text}
                    checked={s.hideUnreadBadges}
                    activeInfo={openInfo}
                    onToggleInfo={toggleInfo}
                    onToggle={() => {
                        settings.store.hideUnreadBadges = !s.hideUnreadBadges;
                        refreshReadStates();
                    }}
                />
                <RulePill
                    id="popups"
                    label="Popups & sounds"
                    info={RULE_INFO.popups.text}
                    checked={s.blockDesktopAndSounds}
                    activeInfo={openInfo}
                    onToggleInfo={toggleInfo}
                    onToggle={() => { settings.store.blockDesktopAndSounds = !s.blockDesktopAndSounds; }}
                />
                <RulePill
                    id="mobile"
                    label="Sync to mobile"
                    info={RULE_INFO.mobile.text}
                    checked={s.autoAckMentions}
                    activeInfo={openInfo}
                    onToggleInfo={toggleInfo}
                    onToggle={() => {
                        settings.store.autoAckMentions = !s.autoAckMentions;
                        if (settings.store.autoAckMentions) scheduleAutoAck();
                    }}
                />
            </div>
            {activeRuleInfo && (
                <InfoNote title={activeRuleInfo.title} text={activeRuleInfo.text} onClose={() => setOpenInfo(null)} />
            )}

            {bulkJob && (
                <div className="vc-nk-job">
                    <span>Locking Discord settings… {bulkJob.done} / {bulkJob.total}</span>
                    <button onClick={() => { if (bulkJob) bulkJob.stopping = true; }}>Stop</button>
                </div>
            )}

            <div className="vc-nk-actions-row">
                <button className="vc-cp-pill vc-cp-pill-primary" onClick={() => { close(); openManageModal(); }}>
                    Manage servers…
                </button>
                <button className="vc-cp-pill" onClick={() => clearServerBadges(false)}>
                    Clear all badges
                </button>
            </div>
        </div>
    );
}

// ---------- Manage Servers & Blocked Log Modal ----------

type ModalTab = "servers" | "log";
type ServerFilter = "all" | "silenced" | "allowed";

function ago(time: number): string {
    const s = Math.max(0, Date.now() - time) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86_400)}d ago`;
}

function ManageModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const [theme, toggleTheme] = useCpTheme();
    const s = settings.use(["silenceAllByDefault", "silencedGuilds", "allowedGuilds"]);
    useLive();

    const [tab, setTab] = useState<ModalTab>("servers");
    const [filter, setFilter] = useState<ServerFilter>("all");
    const [query, setQuery] = useState("");
    const [selectedIdx, setSelectedIdx] = useState(0);

    const q = query.trim().toLowerCase();
    const allGuilds = Object.values(GuildStore.getGuilds()).sort((a, b) => a.name.localeCompare(b.name));
    const silencedCount = allGuilds.filter(g => isGuildSilenced(g.id)).length;

    const filteredGuilds = allGuilds.filter(g => {
        const sil = isGuildSilenced(g.id);
        if (filter === "silenced" && !sil) return false;
        if (filter === "allowed" && sil) return false;
        if (!q) return true;
        return g.name.toLowerCase().includes(q) || g.id.includes(q);
    });

    const filteredLog = blockedLog.filter(e => {
        if (!q) return true;
        return (
            e.guildName.toLowerCase().includes(q) ||
            e.channelName.toLowerCase().includes(q) ||
            e.authorName.toLowerCase().includes(q) ||
            e.snippet.toLowerCase().includes(q) ||
            e.kind.toLowerCase().includes(q)
        );
    });

    const rowCount = tab === "servers" ? filteredGuilds.length : filteredLog.length;
    const clampedIdx = rowCount ? Math.min(selectedIdx, rowCount - 1) : 0;

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === "ArrowDown" && rowCount) {
            e.preventDefault();
            setSelectedIdx(i => (i + 1) % rowCount);
        } else if (e.key === "ArrowUp" && rowCount) {
            e.preventDefault();
            setSelectedIdx(i => (i - 1 + rowCount) % rowCount);
        } else if (e.key === "Enter" && rowCount) {
            if (tab === "servers") {
                const g = filteredGuilds[clampedIdx];
                if (g) setGuildSilenced(g.id, !isGuildSilenced(g.id));
            } else {
                const item = filteredLog[clampedIdx];
                if (item) { ChannelRouter.transitionToChannel(item.channelId); modalProps.onClose(); }
            }
        }
    };

    return (
        <ModalRoot {...modalProps} size={ModalSize.MEDIUM} className="vc-cp-modal-root">
            <div className="vc-cp vc-cp-shell vc-cp-modal-shell" data-theme={theme} onKeyDown={onKeyDown}>
                <div className="vc-cp-searchbar">
                    <svg className="vc-cp-search-icon" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="11" cy="11" r="7" />
                        <path d="M21 21l-4.3-4.3" />
                    </svg>
                    <input
                        className="vc-cp-search-input"
                        value={query}
                        onChange={e => { setQuery(e.currentTarget.value); setSelectedIdx(0); }}
                        placeholder={tab === "servers" ? "Filter servers by name or ID…" : "Search blocked @everyone, @role, or @mentions…"}
                        autoFocus
                    />
                    {query && (
                        <button className="vc-cp-clear-x" onClick={() => setQuery("")} aria-label="Clear search">✕</button>
                    )}
                    <button className="vc-cp-theme-btn" onClick={toggleTheme} title="Switch Dark / White mode">
                        <span>{theme === "dark" ? "☀ Light" : "🌙 Dark"}</span>
                    </button>
                </div>

                <div className="vc-cp-tabs" role="tablist" aria-label="Notifications Killer views">
                    <button
                        role="tab"
                        aria-selected={tab === "servers"}
                        className={"vc-cp-tab" + (tab === "servers" ? " vc-cp-tab-on" : "")}
                        onClick={() => { setTab("servers"); setSelectedIdx(0); }}
                    >
                        <span>Servers</span>
                        <span className="vc-cp-sec-cnt">{silencedCount}/{allGuilds.length}</span>
                    </button>
                    <button
                        role="tab"
                        aria-selected={tab === "log"}
                        className={"vc-cp-tab" + (tab === "log" ? " vc-cp-tab-on" : "")}
                        onClick={() => { setTab("log"); setSelectedIdx(0); }}
                    >
                        <span>Blocked log</span>
                        <span className="vc-cp-sec-cnt">{blockedLog.length}</span>
                    </button>
                </div>

                <div className="vc-cp-pills">
                    {tab === "servers" ? (
                        <>
                            {(["all", "silenced", "allowed"] as ServerFilter[]).map(f => (
                                <button
                                    key={f}
                                    className={"vc-cp-pill" + (filter === f ? " vc-cp-pill-on" : "")}
                                    onClick={() => { setFilter(f); setSelectedIdx(0); }}
                                >
                                    {f === "silenced" ? "Killed" : f[0].toUpperCase() + f.slice(1)}
                                </button>
                            ))}
                            <span style={{ flex: 1 }} />
                            <button
                                className="vc-cp-pill vc-cp-pill-green"
                                onClick={() => confirmDialog({
                                    title: `Kill notifications on all ${allGuilds.length} servers?`,
                                    body: "Server notifications, @everyone/@here/role tags, and unread dots will be blocked on Desktop. Direct member @mentions follow your exclusion toggle. DMs are never touched.",
                                    confirmText: "Kill all",
                                    onConfirm: () => setAllGuildsSilenced(true)
                                })}
                            >
                                Kill all
                            </button>
                            <button
                                className="vc-cp-pill"
                                onClick={() => confirmDialog({
                                    title: "Allow notifications for all servers?",
                                    body: "Notifications Killer will stop blocking notifications for all servers (existing native Discord server mutes stay as they are).",
                                    confirmText: "Allow all",
                                    onConfirm: () => setAllGuildsSilenced(false)
                                })}
                            >
                                Allow all
                            </button>
                            <button className="vc-cp-pill" onClick={lockAllSilencedNatively} disabled={!!bulkJob}>
                                {bulkJob ? `Locking ${bulkJob.done}/${bulkJob.total}…` : "Lock native"}
                            </button>
                            <button className="vc-cp-pill" onClick={() => clearServerBadges(true)}>
                                Ack badges
                            </button>
                        </>
                    ) : (
                        <>
                            <span className="vc-cp-chip vc-cp-chip-warn">{totalBlockedCount} blocked this session</span>
                            <span style={{ flex: 1 }} />
                            <button
                                className="vc-cp-pill"
                                disabled={!blockedLog.length}
                                onClick={() => { blockedLog.length = 0; emit(); }}
                            >
                                Clear log
                            </button>
                        </>
                    )}
                </div>

                <div className="vc-cp-body">
                    {tab === "servers" && (
                        <>
                            <div className="vc-cp-sec">
                                <span>Servers</span>
                                <span className="vc-cp-sec-cnt">{filteredGuilds.length}</span>
                            </div>
                            {filteredGuilds.length === 0 ? (
                                <div className="vc-cp-empty">
                                    <div className="vc-cp-empty-title">No matches found</div>
                                    <div className="vc-cp-empty-sub">No servers match your current search or filter.</div>
                                    <button className="vc-cp-pill" onClick={() => { setQuery(""); setFilter("all"); }}>
                                        Clear filters
                                    </button>
                                </div>
                            ) : (
                                filteredGuilds.map((g, i) => {
                                    const silenced = isGuildSilenced(g.id);
                                    const muted = UserGuildSettingsStore.isMuted(g.id);
                                    const supEv = UserGuildSettingsStore.isSuppressEveryoneEnabled(g.id);
                                    const supRole = UserGuildSettingsStore.isSuppressRolesEnabled(g.id);
                                    const nothing = UserGuildSettingsStore.getMessageNotifications(g.id) === UserNotificationSetting.NO_MESSAGES;
                                    const locked = isNativeLocked(g.id);
                                    const blocked = blockedByGuild.get(g.id) ?? 0;

                                    const statusParts = [
                                        silenced ? (s.silenceAllByDefault ? "Killed (default)" : "Killed") : (s.silenceAllByDefault ? "Allowed" : "Active"),
                                        muted ? "Muted" : "Unmuted",
                                        nothing ? "Nothing" : "Mentions",
                                        supEv ? "@ev off" : null,
                                        supRole ? "@role off" : null
                                    ].filter(Boolean).join(" · ");

                                    return (
                                        <div
                                            key={g.id}
                                            className={"vc-cp-list-row" + (i === clampedIdx ? " vc-cp-list-row-sel" : "")}
                                            onMouseEnter={() => setSelectedIdx(i)}
                                        >
                                            <GuildAvatar guild={g} />
                                            <div className="vc-cp-list-main">
                                                <div className="vc-cp-list-line">
                                                    <span className="vc-cp-list-title" title={g.name}>{g.name}</span>
                                                    {blocked > 0 && <span className="vc-cp-chip vc-cp-chip-warn">{blocked} blocked</span>}
                                                </div>
                                                <div className="vc-cp-list-meta">{statusParts}</div>
                                            </div>
                                            <div className="vc-cp-list-actions">
                                                {silenced && !locked && (
                                                    <button
                                                        className="vc-cp-pill"
                                                        title="Apply Discord's Mute + Nothing + Suppress @everyone/@roles/Highlights"
                                                        onClick={() => applyNativeLock(g.id)}
                                                    >
                                                        Lock native
                                                    </button>
                                                )}
                                                <button
                                                    className={"vc-cp-pill" + (silenced ? " vc-cp-pill-green" : "")}
                                                    onClick={() => setGuildSilenced(g.id, !silenced)}
                                                >
                                                    {silenced ? "Killed" : "Kill"}
                                                </button>
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </>
                    )}

                    {tab === "log" && (
                        <>
                            <div className="vc-cp-sec">
                                <span>Blocked pings</span>
                                <span className="vc-cp-sec-cnt">{filteredLog.length}</span>
                            </div>
                            {filteredLog.length === 0 ? (
                                <div className="vc-cp-empty">
                                    <div className="vc-cp-empty-title">{blockedLog.length ? "No matches found" : "No blocked pings yet"}</div>
                                    <div className="vc-cp-empty-sub">
                                        {blockedLog.length
                                            ? "Try adjusting your search query."
                                            : "Blocked @everyone, @here, @role, and @mention pings will show up here."}
                                    </div>
                                    {query && (
                                        <button className="vc-cp-pill" onClick={() => setQuery("")}>Clear search</button>
                                    )}
                                </div>
                            ) : (
                                filteredLog.map((e, i) => (
                                    <div
                                        key={e.id}
                                        className={"vc-cp-list-row" + (i === clampedIdx ? " vc-cp-list-row-sel" : "")}
                                        onMouseEnter={() => setSelectedIdx(i)}
                                    >
                                        <span className="vc-cp-chip vc-cp-chip-danger">{e.kind}</span>
                                        <div className="vc-cp-list-main">
                                            <div className="vc-cp-list-line">
                                                <span className="vc-cp-list-title">{e.authorName}</span>
                                                <span className="vc-cp-list-meta">· {e.guildName} #{e.channelName}</span>
                                            </div>
                                            <div className="vc-cp-list-meta" title={e.snippet}>{e.snippet}</div>
                                        </div>
                                        <div className="vc-cp-list-actions">
                                            <span className="vc-cp-list-meta" title={new Date(e.time).toLocaleString()}>{ago(e.time)}</span>
                                            <button
                                                className="vc-cp-pill"
                                                onClick={() => { ChannelRouter.transitionToChannel(e.channelId); modalProps.onClose(); }}
                                            >
                                                Open ↗
                                            </button>
                                        </div>
                                    </div>
                                ))
                            )}
                        </>
                    )}
                </div>

                <div className="vc-cp-footer">
                    <div className="vc-cp-footer-hints">
                        <span className="vc-cp-hint"><span className="vc-cp-kbd">↑↓</span> Select</span>
                        <span className="vc-cp-hint"><span className="vc-cp-kbd">↵</span> {tab === "servers" ? "Toggle Kill" : "Open"}</span>
                        <span className="vc-cp-hint"><span className="vc-cp-kbd">ESC</span> Close</span>
                    </div>
                    <button className="vc-cp-theme-btn" onClick={modalProps.onClose}>Close</button>
                </div>
            </div>
        </ModalRoot>
    );
}

function openManageModal() {
    openModal(p => <ErrorBoundary><ManageModal modalProps={p} /></ErrorBoundary>);
}

// ---------- guild right-click context menu ----------

const makeGuildContextPatch: NavContextMenuPatchCallback = (children, { guild }: { guild?: Guild; }) => {
    if (!guild) return;
    const silenced = isGuildSilenced(guild.id);
    const group = findGroupChildrenByChildId("privacy", children) ?? findGroupChildrenByChildId("mute-guild", children);
    const item = (
        <Menu.MenuItem
            id="vc-notificationskiller-toggle"
            label={silenced ? "Notifications Killer: Allow server" : "Notifications Killer: Kill server"}
            action={() => setGuildSilenced(guild.id, !silenced)}
        />
    );
    if (group) {
        group.push(item);
    } else {
        children.push(<Menu.MenuSeparator />, item);
    }
};

// ---------- plugin definition ----------

export default definePlugin({
    name: "Notifications Killer",
    description: "Kill server notifications, @everyone/@here/role tags, and red unread badges while optionally keeping direct member @mentions",
    authors: [{ name: "you", id: 0n }],
    tags: ["Notifications", "Servers", "Customisation"],
    settings,

    contextMenus: {
        "guild-context": makeGuildContextPatch,
        "guild-header-popout": makeGuildContextPatch
    },

    toolboxActions: {
        "Notifications Killer": openManageModal,
        "Clear all server badges": () => clearServerBadges(false)
    },

    patches: [
        {
            // Block desktop notification popups, ping sounds, and taskbar flashes for blocked pings
            find: '"NotificationStore"',
            replacement: [
                {
                    match: /(\i\.\i\.getDesktopType\(\)===\i\.\i\.NEVER)\)/,
                    replace: "$&if($self.shouldBlockNotify(arguments[0]?.message,true))return;else "
                },
                {
                    match: /(sound:.{0,120}?,volume:)([^,}]+)/,
                    replace: "$1($self.shouldBlockNotify(arguments[0]?.message,false)?0:$2)"
                }
            ]
        },
        {
            // Prevent silenced servers from incrementing ReadStateStore on blocked messages
            find: '"ReadStateStore"',
            replacement: {
                match: /(?<=MESSAGE_CREATE:function\((\i)\){)/,
                replace: (_, props) => `if($self.shouldBlockReadState(${props}.message))return;`
            }
        },
        {
            // Auto-lock newly joined servers via invite
            find: ",acceptInvite(",
            replacement: {
                match: /INVITE_ACCEPT_SUCCESS.+?,(\i)=null!=.+?;/,
                replace: (m, guildId) => `${m}$self.onNewGuild(${guildId});`
            }
        },
        {
            // Auto-lock newly joined servers via guild join / discovery
            find: "{joinGuild:",
            replacement: {
                match: /guildId:(\i),lurker:(\i).{0,20}}\);/,
                replace: (m, guildId, lurker) => `${m}if(!${lurker})$self.onNewGuild(${guildId});`
            }
        }
    ],

    renderPanel(close: () => void, forcedTheme?: CpTheme) {
        return (
            <ErrorBoundary key="vc-notifications-killer" noop>
                <NotificationsKillerPopout close={close} embedded forcedTheme={forcedTheme} />
            </ErrorBoundary>
        );
    },

    openManage() {
        openManageModal();
    },

    clearAllBadges() {
        clearServerBadges(false);
    },

    getHubStatus() {
        const killed = countSilencedGuilds();
        const total = Object.keys(GuildStore?.getGuilds?.() ?? {}).length;
        return {
            active: settings.store.silenceAllByDefault || guildSilencedExplicitlyOrDefault(),
            killed,
            total,
            blocked: totalBlockedCount
        };
    },

    shouldBlockNotify(message: any, countIt = true): boolean {
        if (!settings.store.blockDesktopAndSounds) return false;
        const hit = isMessageBlocked(message);
        if (!hit) return false;
        if (countIt) recordBlocked(message, hit.guildId, hit.kind);
        return true;
    },

    shouldBlockReadState(message: any): boolean {
        if (!settings.store.hideUnreadBadges) return false;
        const hit = isMessageBlocked(message);
        if (!hit) return false;
        recordBlocked(message, hit.guildId, hit.kind);
        return true;
    },

    onNewGuild(guildId: string | null) {
        handleNewGuild(guildId);
    },

    flux: {
        GUILD_JOIN_REQUEST_UPDATE({ guildId, request, status }: { guildId: string; request: { user_id: string; }; status: string; }) {
            if (status === "APPROVED" && request?.user_id === UserStore.getCurrentUser()?.id) {
                handleNewGuild(guildId);
            }
        },
        MESSAGE_CREATE({ message, optimistic }: { message: any; optimistic?: boolean; }) {
            if (optimistic) return;
            const hit = isMessageBlocked(message);
            if (hit) recordBlocked(message, hit.guildId, hit.kind);
        }
    },

    start() {
        installStoreWrappers();
    },

    stop() {
        if (wrapRetryTimer) { clearTimeout(wrapRetryTimer); wrapRetryTimer = null; }
        if (autoAckTimer) { clearTimeout(autoAckTimer); autoAckTimer = null; }
        if (bulkJob) bulkJob.stopping = true;
        unwrapAll(ReadStateStore, savedReadDescriptors, origReadMethods);
        unwrapAll(GuildReadStateStore, savedGuildReadDescriptors, origGuildReadMethods);
        storesWrapped = false;
        refreshReadStates();
    }
});
