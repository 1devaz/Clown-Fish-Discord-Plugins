/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decode, encode } from "@msgpack/msgpack";
import { IpcMainInvokeEvent } from "electron";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const api = "https://api.fish.audio";
type Transcript = { type: "draft" | "committed"; turn_index: number; text: string; language_code?: string; settled_text?: string };
type RecognitionMessage = Transcript | { type: "session_started" } |
    { type: "error"; error_type?: string; recoverable?: boolean };
type Session = {
    socket: WebSocket;
    transcripts: Transcript[];
    synthesis?: AbortController;
    reader?: ReadableStreamDefaultReader<Uint8Array>;
};

const sessions = new Map<number, Session>();
const observedSenders = new WeakSet<Electron.WebContents>();

async function apiKey() {
    const fromEnv = process.env.FISH_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    const envPath = process.env.VOICE_CHANGER_ENV_FILE || join(homedir(), "Desktop", "dtalky", ".env");
    const file = await readFile(envPath, "utf8").catch(() => "");
    const value = /^\s*(?:export\s+)?FISH_API_KEY\s*=\s*([^\r\n]*)/m.exec(file)?.[1].trim();
    if (value) return value.replace(/^(['"])(.*)\1$/, "$2");
    throw new Error("Set FISH_API_KEY in DtTalky's .env file.");
}

function close(id: number) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    session.synthesis?.abort();
    session.socket.terminate();
}

export async function startRecognition({ sender }: IpcMainInvokeEvent, language = "auto") {
    const key = await apiKey();
    if (sender.isDestroyed()) return;
    const id = sender.id;
    close(id);
    if (!observedSenders.has(sender)) {
        observedSenders.add(sender);
        sender.once("destroyed", () => close(id));
        sender.on("render-process-gone", () => close(id));
        sender.on("did-start-navigation", (_, __, isInPlace, isMainFrame) => {
            if (isMainFrame && !isInPlace) close(id);
        });
    }

    await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket("wss://api.fish.audio/v1/asr/realtime", {
            headers: { Authorization: `Bearer ${key}`, model: "transcribe-stream-2" },
            handshakeTimeout: 8000,
            perMessageDeflate: false,
            maxPayload: 1024 * 1024
        });
        const session: Session = { socket, transcripts: [] };
        sessions.set(id, session);
        const timeout = setTimeout(() => {
            reject(new Error("Fish Audio did not start recognition in time."));
            if (sessions.get(id) === session) close(id);
        }, 10000);
        socket.on("open", () => socket.send(encode({
            type: "config",
            audio: { format: "pcm_s16le", sample_rate: 16000, channels: 1 },
            language_hints: ["ar", "en"].includes(language) ? [language] : [],
            turn_detection: { mode: "vad", silence_timeout_ms: 600 },
            results: { drafts: true, diarize: false, tag_audio_events: false }
        })));
        socket.on("message", data => {
            try {
                if (!Buffer.isBuffer(data)) return;
                const message = decode(data) as RecognitionMessage;
                if (message.type === "session_started") {
                    clearTimeout(timeout);
                    resolve();
                } else if (message.type === "error" && !message.recoverable) {
                    reject(new Error(`Fish Audio rejected recognition (${message.error_type ?? "unknown error"}).`));
                    socket.terminate();
                } else if (message.type === "draft" || message.type === "committed") {
                    session.transcripts.push(message);
                    if (session.transcripts.length > 64) socket.terminate();
                }
            } catch {
                socket.terminate();
            }
        });
        socket.on("error", error => reject(new Error(`Fish Audio recognition failed: ${error.message}`)));
        socket.on("close", code => {
            clearTimeout(timeout);
            reject(new Error(`Fish Audio closed recognition (${code}).`));
            if (sessions.get(id) === session) close(id);
        });
    });
}

export function exchangeAudio({ sender }: IpcMainInvokeEvent, pcm: Uint8Array) {
    const session = sessions.get(sender.id);
    if (!session || session.socket.readyState !== WebSocket.OPEN) throw new Error("Fish Audio recognition disconnected.");
    if (pcm.byteLength !== 1280 || session.socket.bufferedAmount > 32000) throw new Error("Recognition fell behind.");
    session.socket.send(encode({ type: "audio", data: pcm }));
    return session.transcripts.splice(0);
}

export async function startSpeech({ sender }: IpcMainInvokeEvent, text: string, voiceId: string, language = "auto") {
    const session = sessions.get(sender.id);
    if (!session || session.synthesis) return false;
    if (!/^[a-f\d]{32}$/i.test(voiceId) || !text.trim() || text.length > 2000) throw new Error("Invalid voice or transcript.");
    const controller = new AbortController();
    session.synthesis = controller;
    try {
        const response = await fetch(`${api}/v1/tts`, {
            method: "POST",
            headers: { Authorization: `Bearer ${await apiKey()}`, "Content-Type": "application/json", model: "s3-pro" },
            body: JSON.stringify({ text, language, reference_id: voiceId, format: "pcm", sample_rate: 24000, latency: "balanced" }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])
        });
        if (!response.ok || !response.body) throw new Error(`Fish Audio speech failed (HTTP ${response.status}).`);
        session.reader = response.body.getReader();
        return true;
    } catch (error) {
        session.synthesis = undefined;
        controller.abort();
        throw error;
    }
}

export async function readSpeech({ sender }: IpcMainInvokeEvent) {
    const session = sessions.get(sender.id);
    if (!session?.reader) return null;
    const { value } = await session.reader.read();
    if (!value) {
        session.reader = undefined;
        session.synthesis = undefined;
    }
    return value ?? null;
}

export function stopRecognition({ sender }: IpcMainInvokeEvent) {
    close(sender.id);
}
