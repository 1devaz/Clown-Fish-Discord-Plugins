/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { copyToClipboard } from "@utils/clipboard";
import definePlugin, { IconProps, OptionType } from "@utils/types";
import {
    ChannelStore, GuildMemberStore, GuildStore, IconUtils, SelectedChannelStore, showToast, useEffect, UserStore,
    useRef, useState, useStateFromStores, VoiceStateStore
} from "@webpack/common";

import { disposeWorker, onSpeaking, start, stop } from "./engine";

const settings = definePluginSettings({
    speechModel: {
        type: OptionType.SELECT,
        description: "Speech model. Downloaded once the first time you start, then works offline.",
        options: [
            { label: "English · fast and accurate (Moonshine base)", value: "onnx-community/moonshine-base-ONNX", default: true },
            { label: "English · fastest, for slow PCs (Moonshine tiny)", value: "onnx-community/moonshine-tiny-ONNX" },
            { label: "Any language · slower (Whisper base)", value: "onnx-community/whisper-base" },
            { label: "Any language · most accurate, needs a good graphics card (Whisper small)", value: "onnx-community/whisper-small" }
        ]
    },
    language: {
        type: OptionType.STRING,
        description: "Whisper only: language code like en, ar or fr. Leave empty to auto-detect each line.",
        default: ""
    },
    includeMe: {
        type: OptionType.BOOLEAN,
        description: "Also transcribe your own voice (uses your default mic)",
        default: true
    },
    autoStart: {
        type: OptionType.BOOLEAN,
        description: "Start transcribing automatically when you join a voice channel",
        default: false
    }
});

// ---------- transcript ----------

interface Line {
    id: number;
    kind: "speech" | "join" | "leave" | "info";
    userId?: string;
    name: string;
    text: string;
    time: number;
    pending?: boolean;
    /** text is a status like "couldn't transcribe", not speech */
    note?: boolean;
}

const MAX_LINES = 1000;

const state = {
    channelId: null as string | null,
    guildId: null as string | null,
    lines: [] as Line[],
    running: false,
    status: "Stopped"
};

let nextLineId = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

function useTranscript() {
    const [, force] = useState(0);
    useEffect(() => {
        const l = () => force(n => n + 1);
        listeners.add(l);
        return () => void listeners.delete(l);
    }, []);
    return state;
}

function displayName(userId: string) {
    const user = UserStore.getUser(userId);
    return (state.guildId && GuildMemberStore.getNick(state.guildId, userId)) || user?.globalName || user?.username || "Unknown";
}

// lines finish transcribing out of order, so keep them sorted by when the person started talking
function addLine(line: Omit<Line, "id">) {
    const full = { ...line, id: nextLineId++ };
    let i = state.lines.length;
    while (i > 0 && state.lines[i - 1].time > full.time) i--;
    state.lines = [...state.lines.slice(0, i), full, ...state.lines.slice(i)].slice(-MAX_LINES);
    emit();
    return full.id;
}

function updateLine(id: number, patch: Partial<Line> | null) {
    state.lines = patch
        ? state.lines.map(l => l.id === id ? { ...l, ...patch } : l)
        : state.lines.filter(l => l.id !== id);
    emit();
}

const addInfo = (text: string) => addLine({ kind: "info", name: "", text, time: Date.now() });

function setStatus(status: string) {
    state.status = status;
    emit();
}

async function startTranscribing(channelId: string) {
    if (state.running) return;
    if (state.channelId !== channelId) state.lines = [];
    state.channelId = channelId;
    state.guildId = ChannelStore.getChannel(channelId)?.guild_id ?? null;
    state.running = true;
    addInfo("Transcription started");

    const { speechModel, language, includeMe } = settings.store;
    try {
        await start(
            { model: speechModel, language: language.trim().toLowerCase(), includeMe, selfId: UserStore.getCurrentUser().id },
            {
                onStatus: setStatus,
                onSegment(userId, startedAt) {
                    const id = addLine({ kind: "speech", userId, name: displayName(userId), text: "", time: startedAt, pending: true });
                    return (text, note) => updateLine(id, text || note ? { text: text || note!, note: !text, pending: false } : null);
                }
            }
        );
    } catch (e: any) {
        stop();
        state.running = false;
        setStatus("Couldn't start");
        addInfo(`Couldn't start: ${e?.message ?? e}`);
        showToast({ text: "Transcriber couldn't start, see the panel", variant: "critical" });
    }
}

function stopTranscribing(reason = "Transcription stopped") {
    if (!state.running) return;
    stop();
    state.running = false;
    setStatus("Stopped");
    addInfo(reason);
}

const fmtTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function transcriptText() {
    const channel = state.channelId ? ChannelStore.getChannel(state.channelId) : null;
    const guild = state.guildId ? GuildStore.getGuild(state.guildId) : null;
    const head = [guild?.name, channel?.name].filter(Boolean).join(" · ");
    const body = state.lines
        .filter(l => !l.pending && !l.note)
        .map(l => `[${fmtTime(l.time)}] ${l.kind === "speech" ? `${l.name}: ${l.text}` : l.kind === "info" ? `— ${l.text}` : `— ${l.name} ${l.text}`}`);
    return [head, ...body].join("\n");
}

// ---------- UI ----------

function TranscriptIcon({ height = 20, width = 20, className }: IconProps) {
    return (
        <svg viewBox="0 0 24 24" width={width} height={height} className={className} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-9l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />
            <path d="M7 9h6M7 13h10" />
        </svg>
    );
}

function Member({ userId, guildId }: { userId: string; guildId: string | null; }) {
    const user = UserStore.getUser(userId);
    const name = (guildId && GuildMemberStore.getNick(guildId, userId)) || user?.globalName || user?.username || "Unknown";
    return (
        <div className="vc-tr-member" title={user?.username}>
            {user && <img className="vc-tr-member-avatar" src={IconUtils.getUserAvatarURL(user, false, 32)} alt="" />}
            <span className="vc-tr-member-name">{name}</span>
        </div>
    );
}

// role colors too dark to read on the black panel fall back to the default name color
function readableColor(hex?: string) {
    if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return undefined;
    const n = parseInt(hex.slice(1), 16);
    const luminance = 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
    return luminance < 70 ? undefined : hex;
}

function LineView({ line, guildId }: { line: Line; guildId: string | null; }) {
    if (line.kind !== "speech")
        return (
            <div className="vc-tr-event">
                <span>{line.kind === "info" ? line.text : `${line.name} ${line.text}`}</span>
                <span className="vc-tr-time">{fmtTime(line.time)}</span>
            </div>
        );

    const color = readableColor(guildId && line.userId ? GuildMemberStore.getMember(guildId, line.userId)?.colorString : undefined);
    return (
        <div className="vc-tr-line">
            <div className="vc-tr-line-text">
                <span className="vc-tr-name" style={color ? { color } : undefined}>{line.name}</span>
                <span className="vc-tr-colon">: </span>
                {line.pending
                    ? <span className="vc-tr-pending">…</span>
                    : <span className={line.note ? "vc-tr-note" : undefined}>{line.text}</span>}
            </div>
            <span className="vc-tr-time">{fmtTime(line.time)}</span>
        </div>
    );
}

function TranscriptPanel({ channelId }: { channelId: string | null; }) {
    const st = useTranscript();
    const channel = useStateFromStores([ChannelStore], () => channelId ? ChannelStore.getChannel(channelId) : null, [channelId]);
    const guildId = channel?.guild_id ?? null;
    const guild = useStateFromStores([GuildStore], () => guildId ? GuildStore.getGuild(guildId) : null, [guildId]);
    const memberKey = useStateFromStores([VoiceStateStore], () => channelId ? Object.keys(VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {}).join(",") : "", [channelId]);
    const members = memberKey ? memberKey.split(",") : [];

    const mine = !!channelId && st.channelId === channelId;
    const lines = (mine || !channelId) ? st.lines : [];
    const running = mine && st.running;

    const listRef = useRef<HTMLDivElement>(null);
    const stick = useRef(true);
    useEffect(() => {
        const el = listRef.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    }, [lines]);

    const icon = guild?.icon ? IconUtils.getGuildIconURL({ id: guild.id, icon: guild.icon, size: 64 }) : undefined;

    return (
        <div className="vc-tr-popout">
            <div className="vc-tr-head">
                {icon
                    ? <img className="vc-tr-guild" src={icon} alt="" />
                    : <div className="vc-tr-guild vc-tr-guild-fallback">{guild?.name?.[0] ?? "#"}</div>}
                <div className="vc-tr-titles">
                    <div className="vc-tr-title">{channel?.name ?? "Voice transcript"}</div>
                    <div className="vc-tr-status">
                        {running && <span className="vc-tr-dot" />}
                        {running ? st.status : !channelId ? "Join a voice channel to start" : mine && st.status !== "Stopped" ? st.status : "Not transcribing"}
                    </div>
                </div>
            </div>

            {members.length > 0 && (
                <div className="vc-tr-members">
                    {members.map(id => <Member key={id} userId={id} guildId={guildId} />)}
                </div>
            )}

            <div
                className="vc-tr-lines"
                ref={listRef}
                onScroll={e => {
                    const el = e.currentTarget;
                    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                }}
            >
                {lines.length
                    ? lines.map(l => <LineView key={l.id} line={l} guildId={guildId} />)
                    : <div className="vc-tr-empty">{channelId ? "Press Start, and what people say shows up here." : "Join a voice channel, then press Start."}</div>}
            </div>

            <div className="vc-tr-actions">
                <button className="vc-tr-btn vc-tr-secondary" disabled={!lines.length} onClick={() => { state.lines = []; emit(); }}>Clear</button>
                <button
                    className="vc-tr-btn vc-tr-secondary"
                    disabled={!lines.length}
                    onClick={() => {
                        copyToClipboard(transcriptText());
                        showToast({ text: "Transcript copied", variant: "success" });
                    }}
                >
                    Copy
                </button>
                {running
                    ? <button className="vc-tr-btn vc-tr-danger" onClick={() => stopTranscribing()}>Stop</button>
                    : <button className="vc-tr-btn vc-tr-primary" disabled={!channelId || st.running} onClick={() => channelId && startTranscribing(channelId)}>Start</button>}
            </div>
        </div>
    );
}


function TranscriptEmbedded() {
    const myChan = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId());
    return <TranscriptPanel channelId={myChan ?? null} />;
}

interface VoiceStateChange { userId: string; channelId?: string | null; oldChannelId?: string | null; }

export default definePlugin({
    name: "VcTranscriber",
    description: "Live transcript of who says what in your voice channel. Whisper runs inside Discord, so audio never leaves your PC.",
    authors: [{ name: "you", id: 0n }],
    settings,

    renderPanel() {
        return (
            <ErrorBoundary key="vc-vctranscriber-hub" noop>
                <TranscriptEmbedded />
            </ErrorBoundary>
        );
    },

    getHubStatus() {
        return { running: state.running, lines: state.lines.length };
    },

    flux: {
        SPEAKING({ userId, speakingFlags, context }: { userId: string; speakingFlags: number; context?: string; }) {
            if (context && context !== "default") return;
            onSpeaking(userId, speakingFlags !== 0);
        },

        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: VoiceStateChange[]; }) {
            const me = UserStore.getCurrentUser()?.id;
            for (const { userId, channelId, oldChannelId } of voiceStates) {
                if (userId === me) {
                    if (state.running && channelId !== state.channelId) stopTranscribing("You left the voice channel");
                    if (channelId && channelId !== oldChannelId && settings.store.autoStart) startTranscribing(channelId);
                    continue;
                }
                if (!state.running || !state.channelId) continue;
                if (channelId === state.channelId && oldChannelId !== state.channelId)
                    addLine({ kind: "join", userId, name: displayName(userId), text: "joined", time: Date.now() });
                else if (oldChannelId === state.channelId && channelId !== state.channelId)
                    addLine({ kind: "leave", userId, name: displayName(userId), text: "left", time: Date.now() });
            }
        }
    },

    stop() {
        stopTranscribing();
        disposeWorker();
    }
});
