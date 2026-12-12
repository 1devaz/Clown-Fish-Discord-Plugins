/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

const Native = VencordNative.pluginHelpers.VoiceChanger as PluginNative<typeof import("./native")>;
const inputRate = 16000;
const outputRate = 24000;
const frameSamples = 640;


type AudioSink = AudioContext & { setSinkId(deviceId: string): Promise<void>; };
async function routeAudio(context: AudioSink, deviceId: string) {
    if (typeof context.setSinkId === "function") {
        try {
            await context.setSinkId(deviceId);
            return { destination: context.destination, release() {} };
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "NotSupportedError")) throw error;
        }
    }
    const destination = context.createMediaStreamDestination();
    const player = new Audio();
    try {
        await player.setSinkId(deviceId);
        player.srcObject = destination.stream;
        await player.play();
    } catch (error) {
        destination.stream.getTracks().forEach(track => track.stop());
        throw error;
    }
    return { destination, release() {
        player.pause();
        player.srcObject = null;
        destination.stream.getTracks().forEach(track => track.stop());
    } };
}
type Transcript = Awaited<ReturnType<typeof Native.exchangeAudio>>[number];

export function isMicrophone(device: MediaDeviceInfo) {
    return device.kind === "audioinput" && device.deviceId !== "default" && device.deviceId !== "communications" &&
        !/VB-Audio Virtual Cable|\bCABLE (?:Input|Output)\b|\bStereo Mix\b/i.test(device.label);
}

export async function cableOutput() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const sink = devices.find(device => device.kind === "audiooutput" &&
        device.deviceId !== "default" && device.deviceId !== "communications" && /^CABLE Input\b/i.test(device.label));
    if (!sink) throw new Error("Playback device CABLE Input is unavailable. Check Windows sound settings and microphone access.");
    return sink.deviceId;
}

export async function testCable() {
    const output = new AudioContext() as AudioSink;
    let route: Awaited<ReturnType<typeof routeAudio>> | undefined;
    try {
        await output.resume();
        route = await routeAudio(output, await cableOutput());
        const oscillator = output.createOscillator();
        const volume = output.createGain();
        oscillator.frequency.value = 440;
        volume.gain.value = 0.2;
        oscillator.connect(volume).connect(route.destination);
        await new Promise<void>(resolve => {
            oscillator.onended = () => resolve();
            oscillator.start();
            oscillator.stop(output.currentTime + 2);
        });
    } finally {
        route?.release();
        await output.close();
    }
}

function nextWords(message: Transcript, previous: string[]) {
    const final = message.type === "committed";
    const text = (final ? message.text : message.settled_text)?.trim() ?? "";
    const words = text ? text.split(/\s+/) : [];
    // Already-spoken words cannot be corrected. Only advance the cursor, even if the server revises a draft.
    return words.slice(previous.length);
}

export async function relay(stream: MediaStream, sinkId: string, voiceId: string, signal: AbortSignal, report: (status: string) => void, language = "auto") {
    const input = new AudioContext({ sampleRate: inputRate });
    const output = new AudioContext() as AudioSink;
    let source: MediaStreamAudioSourceNode | undefined;
    let capture: ScriptProcessorNode | undefined;
    let stopped = false;
    let route: Awaited<ReturnType<typeof routeAudio>> | undefined;
    const closeAudio = () => {
        if (stopped) return;
        stopped = true;
        stream.getTracks().forEach(track => track.stop());
        source?.disconnect();
        capture?.disconnect();
        route?.release();
        void input.close();
        void output.close();
        void Native.stopRecognition();
    };
    signal.addEventListener("abort", closeAudio, { once: true });
    try {
        signal.throwIfAborted();
        await Promise.all([input.resume(), output.resume()]);
        route = await routeAudio(output, sinkId);
        const { destination } = route;
        if (signal.aborted) route.release();
        signal.throwIfAborted();
        await Native.startRecognition(language);
        if (signal.aborted) {
            await Native.stopRecognition();
            signal.throwIfAborted();
        }

        await new Promise<void>((resolve, reject) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
            stream.getAudioTracks()[0].onended = () => reject(new Error("Microphone disconnected."));
            source = input.createMediaStreamSource(stream);
            // One 40 ms frame per IPC call. The processor's silent output keeps capture running.
            capture = input.createScriptProcessor(1024, 1, 1);
            const pcm = new Int16Array(frameSamples);
            let used = 0;
            let pendingFrames = 0;
            let nextAudio = 0;
            let heardMicrophone = false;
            let playedSpeech = false;
            let turn = -1;
            let spoken: string[] = [];
            const queue: { text: string; language: string }[] = [];
            let speaking = false;

            const play = async () => {
                if (speaking) return;
                speaking = true;
                try {
                    while (!stopped && queue.length) {
                        const job = queue.shift()!;
                        let phrase = job.text;
                        while (queue[0]?.language === job.language && phrase.length + queue[0].text.length < 180) phrase += " " + queue.shift()!.text;
                        if (!(await Native.startSpeech(phrase, voiceId, job.language))) return;
                        let remainder: number | undefined;
                        for (let bytes = await Native.readSpeech(); bytes && !stopped; bytes = await Native.readSpeech()) {
                            const samples = Math.floor((bytes.length + Number(remainder !== undefined)) / 2);
                            if (!samples) {
                                if (bytes.length) remainder = bytes[0];
                                continue;
                            }
                            const audio = output.createBuffer(1, samples, outputRate);
                            const channel = audio.getChannelData(0);
                            let offset = 0;
                            for (let i = 0; i < samples; i++) {
                                const low = remainder ?? bytes[offset++];
                                const sample = low | (bytes[offset++] << 8);
                                remainder = undefined;
                                channel[i] = (sample >= 32768 ? sample - 65536 : sample) / 32768;
                            }
                            remainder = bytes[offset];
                            const node = output.createBufferSource();
                            node.buffer = audio;
                            node.connect(destination);
                            nextAudio = Math.max(nextAudio, output.currentTime + 0.045);
                            node.start(nextAudio);
                            nextAudio += audio.duration;
                            if (!playedSpeech) {
                                playedSpeech = true;
                                report("Voice sent to CABLE Input");
                            }
                        }

                    }
                } catch (error) {
                    reject(error);
                } finally {
                    speaking = false;
                }
            };

            capture.onaudioprocess = event => {
                const samples = event.inputBuffer.getChannelData(0);
                if (!heardMicrophone && samples.some(sample => Math.abs(sample) > 0.015)) {
                    heardMicrophone = true;
                    report("Microphone signal detected. Waiting for speech recognition…");
                }
                for (const sample of samples) {
                    pcm[used++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
                    if (used < frameSamples) continue;
                    used = 0;
                    if (pendingFrames >= 10) {
                        reject(new Error("Microphone streaming fell behind."));
                        return;
                    }
                    pendingFrames++;
                    void Native.exchangeAudio(new Uint8Array(pcm.buffer.slice(0))).then(messages => {
                        if (stopped) return;
                        for (const message of messages) {
                            if (message.turn_index < turn) continue;
                            if (message.turn_index > turn) {
                                turn = message.turn_index;
                                spoken = [];
                            }
                            const detected = message.language_code;
                            if (language !== "auto" && detected && detected !== language) {
                                report("Recognition heard another language. Check the spoken language setting.");
                                continue;
                            }
                            if (message.type === "draft" && !detected) continue;
                            const words = nextWords(message, spoken);
                            if (words.length < (message.type === "draft" ? 2 : 1)) continue;
                            const phrase = words.join(" ");
                            if (language === "ar" && /\p{L}/u.test(phrase) && !/\p{Script=Arabic}/u.test(phrase)) continue;
                            if (language === "en" && /\p{Script=Arabic}/u.test(phrase)) continue;
                            spoken.push(...words);
                            queue.push({ text: phrase, language: language === "auto" ? detected ?? "auto" : language });
                        }
                        void play();
                    }).catch(reject).finally(() => pendingFrames--);
                }
            };
            source.connect(capture);
            capture.connect(input.destination);
            report("Connected to Fish Audio. Speak to check your microphone.");
        });
    } finally {
        signal.removeEventListener("abort", closeAudio);
        closeAudio();
    }
}
