/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Records what you hear (desktop audio) + your mic, cuts it into one clip per speaker using Discord's
// speaking indicator, and transcribes each clip with a speech model running in a worker inside Discord.

import { Logger } from "@utils/Logger";
import { PluginNative } from "@utils/types";

const Native = VencordNative.pluginHelpers.VcTranscriber as PluginNative<typeof import("./native")>;
const logger = new Logger("VcTranscriber");

const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js";
const SPEECH_RATE = 16000;
const RING_SECONDS = 90;
const PAD_BEFORE = 0.35;
const PAD_AFTER = 0.4;
// Discord flips the speaking flag off on short pauses; wait this long before closing the clip
const HANGOVER_MS = 900;
// Whisper reads at most 30s at a time
const MAX_SEGMENT = 25;
const MIN_SEGMENT = 0.5;
const SILENCE_RMS = 0.004;
const JOB_TIMEOUT_MS = 45_000;
const WARMUP_TIMEOUT_MS = 60_000;
// older clips are skipped so the transcript catches up instead of lagging further behind
const MAX_QUEUE_WAIT_MS = 60_000;

export const isWhisper = (model: string) => model.includes("whisper");

// Each model runs one test clip on load, so a GPU that loads but can't actually run fails here, not mid-call
const WORKER_SRC = `
let asr;
const progress = p => { if (p.status === "progress") postMessage({ type: "progress", file: p.file, loaded: p.loaded, total: p.total }); };
const make = (pipeline, model, gpu) => pipeline("automatic-speech-recognition", model, gpu
    ? { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" }, progress_callback: progress }
    : { device: "wasm", dtype: "q8", progress_callback: progress });
async function load(model, gpu) {
    const { pipeline, env } = await import(${JSON.stringify(TRANSFORMERS_URL)});
    env.allowLocalModels = false;
    if (gpu && navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)) {
        try {
            asr = await make(pipeline, model, true);
            postMessage({ type: "warming" });
            await asr(new Float32Array(16000));
            return "GPU";
        } catch (e) { asr = null; postMessage({ type: "log", text: "GPU failed, using CPU: " + (e?.message ?? e) }); }
    }
    asr = await make(pipeline, model, false);
    await asr(new Float32Array(16000));
    return "CPU";
}
onmessage = async ({ data }) => {
    if (data.type === "load") {
        try { postMessage({ type: "ready", device: await load(data.model, data.gpu) }); }
        catch (e) { postMessage({ type: "fatal", text: String(e?.message ?? e) }); }
        return;
    }
    try {
        const out = await asr(data.audio, data.language ? { language: data.language, task: "transcribe" } : {});
        postMessage({ type: "result", id: data.id, text: out.text ?? "" });
    } catch (e) { postMessage({ type: "result", id: data.id, text: "", error: String(e?.message ?? e) }); }
};
`;

export interface EngineOptions {
    model: string;
    language: string;
    includeMe: boolean;
    selfId: string;
}

export interface EngineHooks {
    onStatus(text: string): void;
    /** a clip was cut; call the returned function once it's transcribed ("" = nothing said, note = why there's no text) */
    onSegment(userId: string, startedAt: number): (text: string, note?: string) => void;
}

// ---------- speech worker ----------

interface Result { text: string; error?: string; }

let worker: Worker | null = null;
let workerModel = "";
let workerGpu = false;
let workerReady: Promise<string> | null = null;
let warmTimer: ReturnType<typeof setTimeout> | undefined;
let onProgress: ((fraction: number) => void) | null = null;
const pending = new Map<number, (r: Result) => void>();
let nextJobId = 0;

function ensureWorker(model: string, gpu: boolean): Promise<string> {
    if (worker && workerModel === model && workerGpu === gpu) return workerReady!;
    disposeWorker();

    const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: "text/javascript" }));
    const w = worker = new Worker(url, { type: "module" });
    URL.revokeObjectURL(url);
    workerModel = model;
    workerGpu = gpu;

    const files = new Map<string, [number, number]>();
    const ready = workerReady = new Promise<string>((resolve, reject) => {
        w.onmessage = ({ data }) => {
            switch (data.type) {
                case "progress": {
                    files.set(data.file, [data.loaded ?? 0, data.total ?? 0]);
                    let loaded = 0, total = 0;
                    for (const [l, t] of files.values()) { loaded += l; total += t; }
                    onProgress?.(total ? loaded / total : 0);
                    break;
                }
                case "warming":
                    warmTimer = setTimeout(() => {
                        if (worker !== w) return;
                        logger.warn("GPU test clip hung, switching to CPU");
                        ensureWorker(model, false).then(resolve, reject);
                    }, WARMUP_TIMEOUT_MS);
                    break;
                case "ready": clearTimeout(warmTimer); resolve(data.device); break;
                case "fatal": reject(new Error(data.text)); break;
                case "log": logger.info(data.text); break;
                case "result":
                    pending.get(data.id)?.(data);
                    pending.delete(data.id);
                    break;
            }
        };
        w.onerror = e => reject(new Error(e.message || "The speech engine failed to load"));
    });
    ready.catch(() => { if (worker === w) disposeWorker(); });

    w.postMessage({ type: "load", model, gpu });
    return ready;
}

export function disposeWorker() {
    clearTimeout(warmTimer);
    worker?.terminate();
    worker = null;
    workerReady = null;
    workerModel = "";
    for (const done of pending.values()) done({ text: "", error: "speech engine restarted" });
    pending.clear();
}

function transcribe(audio: Float32Array, language: string) {
    return new Promise<Result>(resolve => {
        if (!worker) return resolve({ text: "", error: "speech engine stopped" });
        const id = nextJobId++;
        const model = workerModel;
        const timer = setTimeout(() => {
            pending.delete(id);
            resolve({ text: "", error: "timed out" });
            // a stuck run blocks every clip after it; start over on the CPU
            ensureWorker(model, false).catch(() => { });
        }, JOB_TIMEOUT_MS);
        pending.set(id, r => { clearTimeout(timer); resolve(r); });
        worker.postMessage({ type: "transcribe", id, audio, language }, [audio.buffer]);
    });
}

const queue: { audio: Float32Array; language: string; queuedAt: number; done(text: string, note?: string): void; }[] = [];
let pumping = false;

async function pump() {
    if (pumping) return;
    pumping = true;
    while (queue.length) {
        const job = queue.shift()!;
        if (Date.now() - job.queuedAt > MAX_QUEUE_WAIT_MS) {
            job.done("", "skipped, transcriber fell behind");
            continue;
        }
        try {
            await workerReady;
            const r = await transcribe(job.audio, job.language);
            if (r.error) {
                logger.error("Transcription failed:", r.error);
                job.done("", "couldn't transcribe");
            } else {
                job.done(cleanText(r.text));
            }
        } catch (e) {
            logger.error("Speech engine failed:", e);
            job.done("", "speech engine failed");
        }
    }
    pumping = false;
}

// Whisper "hears" these in noise and silence
const HALLUCINATIONS = /^(thanks? (you )?for watching|subtitles by|please subscribe|you|\.+)[.!]*$/i;

function cleanText(text: string) {
    const t = text.replace(/\[[^\]]*\]|\([^)]*\)|♪/g, "").replace(/\s+/g, " ").trim();
    return HALLUCINATIONS.test(t) ? "" : t;
}

// ---------- audio capture ----------

interface Tap {
    ring: Float32Array;
    written: number;
    disconnect(): void;
}

function makeTap(ctx: AudioContext, stream: MediaStream): Tap {
    const src = ctx.createMediaStreamSource(stream);
    // 1 input channel = Web Audio downmixes stereo to mono for us
    const node = ctx.createScriptProcessor(4096, 1, 1);
    const tap: Tap = {
        ring: new Float32Array(Math.ceil(ctx.sampleRate * RING_SECONDS)),
        written: 0,
        disconnect() { src.disconnect(); node.disconnect(); node.onaudioprocess = null; }
    };
    node.onaudioprocess = e => {
        const data = e.inputBuffer.getChannelData(0);
        const { ring } = tap;
        let w = tap.written % ring.length;
        for (let i = 0; i < data.length; i++) {
            ring[w++] = data[i];
            if (w === ring.length) w = 0;
        }
        tap.written += data.length;
    };
    src.connect(node);
    // a ScriptProcessor only runs while connected to the output; it outputs silence
    node.connect(ctx.destination);
    return tap;
}

/** audio between two ctx.currentTime points, resampled to 16 kHz for the speech model */
function slice(ctx: AudioContext, tap: Tap, from: number, to: number) {
    const rate = ctx.sampleRate;
    const end = tap.written;
    const now = ctx.currentTime;
    const a = Math.max(Math.round(end - (now - from) * rate), end - tap.ring.length + 1, 0);
    const b = Math.min(Math.round(end - (now - to) * rate), end);
    if (b <= a) return new Float32Array(0);

    const ratio = rate / SPEECH_RATE;
    const out = new Float32Array(Math.floor((b - a) / ratio));
    for (let i = 0; i < out.length; i++) {
        const s = a + Math.floor(i * ratio), e = a + Math.floor((i + 1) * ratio);
        let sum = 0;
        for (let j = s; j < e; j++) sum += tap.ring[j % tap.ring.length];
        out[i] = sum / Math.max(1, e - s);
    }
    return out;
}

function rms(audio: Float32Array) {
    let sum = 0;
    for (let i = 0; i < audio.length; i++) sum += audio[i] * audio[i];
    return Math.sqrt(sum / Math.max(1, audio.length));
}

async function captureHeard() {
    const sourceId = await Native.getScreenSourceId();
    if (!sourceId) throw new Error("No screen found to capture audio from");
    // Chromium only gives desktop audio together with a video track; keep it tiny
    return navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "desktop" } },
        video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: sourceId, maxWidth: 320, maxHeight: 180, maxFrameRate: 1 } }
    } as any);
}

// ---------- session ----------

interface Segment {
    start: number;
    startedAt: number;
    end?: number;
    timer?: ReturnType<typeof setTimeout>;
    /** continues a clip that was cut at MAX_SEGMENT, so no lead-in padding */
    cont?: boolean;
}

interface Session {
    ctx: AudioContext;
    heard: Tap;
    mic: Tap | null;
    streams: MediaStream[];
    segs: Map<string, Segment>;
    tick: ReturnType<typeof setInterval>;
    opts: EngineOptions;
    hooks: EngineHooks;
}

let session: Session | null = null;

export const isRunning = () => session !== null;
export const hasMic = () => !!session?.mic;

function cut(s: Session, userId: string, seg: Segment, to: number, keepGoing: boolean) {
    clearTimeout(seg.timer);
    if (keepGoing) s.segs.set(userId, { start: to, startedAt: Date.now(), cont: true });
    else s.segs.delete(userId);

    const tap = userId === s.opts.selfId ? s.mic : s.heard;
    if (!tap || to - seg.start < MIN_SEGMENT) return;

    const audio = slice(s.ctx, tap, seg.start - (seg.cont ? 0 : PAD_BEFORE), to + (keepGoing ? 0 : PAD_AFTER));
    if (audio.length < SPEECH_RATE * MIN_SEGMENT || rms(audio) < SILENCE_RMS) return;

    queue.push({
        audio,
        language: isWhisper(s.opts.model) ? s.opts.language : "",
        queuedAt: Date.now(),
        done: s.hooks.onSegment(userId, seg.startedAt)
    });
    pump();
}

export function onSpeaking(userId: string, speaking: boolean) {
    const s = session;
    if (!s || (userId === s.opts.selfId && !s.mic)) return;

    const now = s.ctx.currentTime;
    const seg = s.segs.get(userId);
    if (speaking) {
        if (seg) {
            clearTimeout(seg.timer);
            seg.timer = seg.end = undefined;
        } else {
            s.segs.set(userId, { start: now, startedAt: Date.now() });
        }
    } else if (seg && seg.end === undefined) {
        seg.end = now;
        seg.timer = setTimeout(() => {
            if (session === s && s.segs.get(userId) === seg) cut(s, userId, seg, seg.end!, false);
        }, HANGOVER_MS);
    }
}

export async function start(opts: EngineOptions, hooks: EngineHooks) {
    stop();
    hooks.onStatus("Starting…");
    onProgress = f => { if (session?.hooks === hooks) hooks.onStatus(`Downloading speech model… ${Math.round(f * 100)}%`); };
    const modelReady = ensureWorker(opts.model, isWhisper(opts.model));

    const ctx = new AudioContext();
    const streams: MediaStream[] = [];
    try {
        streams.push(await captureHeard());
        if (opts.includeMe) {
            try {
                streams.push(await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }));
            } catch (e) {
                logger.warn("No mic access, your own voice won't be transcribed", e);
            }
        }
        await ctx.resume();
    } catch (e) {
        streams.forEach(st => st.getTracks().forEach(t => t.stop()));
        ctx.close();
        throw e;
    }

    const s: Session = {
        ctx,
        heard: makeTap(ctx, streams[0]),
        mic: streams[1] ? makeTap(ctx, streams[1]) : null,
        streams,
        segs: new Map(),
        opts,
        hooks,
        tick: setInterval(() => {
            const now = ctx.currentTime;
            for (const [userId, seg] of s.segs)
                if (seg.end === undefined && now - seg.start > MAX_SEGMENT) cut(s, userId, seg, now, true);
        }, 1000)
    };
    session = s;
    hooks.onStatus("Loading speech model…");

    try {
        const device = await modelReady;
        if (session === s) hooks.onStatus(`Listening · ${device}${s.mic ? "" : " · your mic is off"}`);
    } catch (e) {
        if (session === s) stop();
        throw e;
    }
}

export function stop() {
    const s = session;
    if (!s) return;
    const now = s.ctx.currentTime;
    for (const [userId, seg] of s.segs) cut(s, userId, seg, seg.end ?? now, false);
    session = null;
    onProgress = null;
    clearInterval(s.tick);
    s.heard.disconnect();
    s.mic?.disconnect();
    s.streams.forEach(st => st.getTracks().forEach(t => t.stop()));
    s.ctx.close();
}
