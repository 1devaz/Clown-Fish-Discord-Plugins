/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import definePlugin, { OptionType } from "@utils/types";
import { MediaEngineStore, SelectedChannelStore, TextInput, useEffect, useState, useStateFromStores } from "@webpack/common";

import { cableOutput, isMicrophone, relay, testCable } from "./engine";

const ahmed = "d83db6030d9c4eaba3453f37992b80d9";
let failed = false;
let running = false;
let status = "Off";
let current: { channel: string; controller: AbortController; } | undefined;
const listeners = new Set<() => void>();

function report(message: string) {
    if (message === status) return;
    status = message;
    console.info("[VoiceChanger]", message);
    listeners.forEach(listener => listener());
}

async function run(signal: AbortSignal) {
    let stream: MediaStream | undefined;
    try {
        const voice = settings.store.voiceId.trim();
        if (!/^[a-f\d]{32}$/i.test(voice)) throw new Error("Enter a valid Fish Audio voice model ID.");
        const devices = await navigator.mediaDevices.enumerateDevices();
        const microphones = devices.filter(isMicrophone);
        const preferred = settings.store.microphoneId;
        const windowsDefault = devices.find(device => device.kind === "audioinput" && device.deviceId === "default");
        const microphone = preferred
            ? microphones.find(device => device.deviceId === preferred)
            : microphones.find(device => device.groupId && device.groupId === windowsDefault?.groupId)
                ?? microphones.find(device => device.label && windowsDefault?.label.endsWith(device.label)) ?? microphones[0];
        if (!microphone) throw new Error("Choose an available physical microphone in VoiceChanger settings.");
        signal.throwIfAborted();
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { deviceId: { exact: microphone.deviceId }, channelCount: 1, echoCancellation: true, noiseSuppression: true }
        });
        signal.throwIfAborted();
        const sinkId = await cableOutput();
        signal.throwIfAborted();
        await relay(stream, sinkId, voice, signal, report, settings.store.language);
    } finally {
        stream?.getTracks().forEach(track => track.stop());
    }
}

function reconcile() {
    const enabled = running && settings.store.armed;
    const channel = enabled ? SelectedChannelStore.getVoiceChannelId() : null;
    const active = channel && !MediaEngineStore.isMute() && !MediaEngineStore.isDeaf();
    const inputId = MediaEngineStore.getInputDeviceId();
    const inputs = MediaEngineStore.getInputDevices();
    const discordMic = inputs[inputId] ?? Object.values(inputs).find(input => input.id === inputId || input.guid === inputId);
    const routed = /\bCABLE Output\b/i.test(discordMic?.name ?? "");
    const voiceActivity = MediaEngineStore.getMode() !== "PUSH_TO_TALK";
    if (current) {
        if (!active || !routed || !voiceActivity || current.channel !== channel) current.controller.abort();
        return;
    }
    if (failed) return;
    if (!active || !routed || !voiceActivity) {
        report(!enabled ? "Off" : !channel ? "Waiting for a voice channel or DM call" :
            !active ? "Paused while muted or deafened" : !routed ? "Select CABLE Output in Discord Voice & Video" :
                "Switch Discord to Voice Activity");
        return;
    }
    const session = { channel, controller: new AbortController() };
    current = session;
    report("Connecting to Fish Audio…");
    void run(session.controller.signal).catch(error => {
        if (session.controller.signal.aborted) return;
        failed = true;
        report(error instanceof Error ? error.message : "Voice Changer disconnected.");
    }).finally(() => {
        current = undefined;
        if (session.controller.signal.aborted) reconcile();
    });
}

const Controls = ErrorBoundary.wrap(() => {
    const [, refresh] = useState(0);
    const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
    const [voiceDraft, setVoiceDraft] = useState(settings.store.voiceId);
    const [testStatus, setTestStatus] = useState("");
    const channel = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getVoiceChannelId());
    const update = () => refresh(value => value + 1);
    useEffect(() => {
        const update = () => refresh(value => value + 1);
        let mounted = true;
        const list = () => void navigator.mediaDevices.enumerateDevices().then(result => {
            if (mounted) setDevices(result.filter(isMicrophone));
        }).catch(() => {});
        listeners.add(update);
        navigator.mediaDevices.addEventListener("devicechange", list);
        list();
        return () => {
            mounted = false;
            listeners.delete(update);
            navigator.mediaDevices.removeEventListener("devicechange", list);
        };
    }, []);
    const apply = () => {
        failed = false;
        current?.controller.abort();
        reconcile();
        update();
    };
    return (
        <div className="vc-changer-panel">
            <header><WaveIcon /> Voice Changer
                <button type="button" role="switch" aria-label="Enable Voice Changer" aria-checked={settings.store.armed}
                    className="vc-changer-switch" onClick={() => {
                        settings.store.armed = !settings.store.armed;
                        failed = false;
                        reconcile();
                        update();
                    }}>{settings.store.armed ? "On" : "Off"}</button>
            </header>
            <div className="vc-changer-status" role="status">{status}</div>
            <label htmlFor="vc-changer-language">Spoken language</label>
            <select id="vc-changer-language" value={settings.store.language}
                onChange={event => { settings.store.language = event.currentTarget.value; apply(); }}>
                <option value="auto">Match my speech</option><option value="ar">Arabic · العربية</option><option value="en">English</option>
            </select>
            <span>Physical microphone</span>
            <select aria-label="Physical microphone" value={settings.store.microphoneId}
                onChange={event => { settings.store.microphoneId = event.currentTarget.value; apply(); }}>
                <option value="">Windows default microphone</option>
                {devices.map((device, index) =>
                    <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${index + 1}`}</option>
                )}
            </select>
            <details><summary>{settings.store.voiceId === ahmed ? "Voice · Ahmed (Arabic)" : "Voice · Custom model"}</summary>
                <TextInput aria-label="Fish Audio voice model ID" value={voiceDraft}
                    onChange={value => setVoiceDraft(typeof value === "string" ? value : (value as React.ChangeEvent<HTMLInputElement>).currentTarget.value)} />
                <Button size="small" variant="secondary" disabled={!/^[a-f\d]{32}$/i.test(voiceDraft.trim())}
                    onClick={() => { settings.store.voiceId = voiceDraft.trim(); apply(); }}>Save voice</Button>
            </details>
            {failed && <Button size="small" variant="secondary" onClick={apply}>Reconnect</Button>}
            {!channel && <Button size="small" variant="secondary" disabled={testStatus === "Sending test tone…"} onClick={() => {
                setTestStatus("Sending test tone…");
                void testCable().then(() => setTestStatus("Test tone sent. Check the CABLE Output level in Discord’s Mic Test."))
                    .catch(error => setTestStatus(error.message));
            }}>Test cable output</Button>}
            {testStatus && <div role="status">{testStatus}</div>}
        </div>
    );
});

const settings = definePluginSettings({
    controls: { type: OptionType.COMPONENT, description: "Voice Changer", component: Controls },
    language: { type: OptionType.STRING, default: "auto", description: "Spoken language", hidden: true },
    microphoneId: { type: OptionType.STRING, description: "Hardware microphone ID", default: "", hidden: true },
    armed: { type: OptionType.BOOLEAN, description: "Start in calls when CABLE Output is selected", default: true, hidden: true },
    voiceId: {
        type: OptionType.STRING,
        description: "Fish Audio voice model ID. The default is Ahmed (Male, Arabic). Turn Voice Changer off and on to apply a change.",
        default: ahmed
    }
});

function WaveIcon() {
    return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 10v4m4-8v12m5-16v20m5-16v12m4-8v4" /></svg>;
}

export default definePlugin({
    name: "VoiceChanger",
    description: "Stream your speech in an Arabic Fish Audio voice into Discord calls through VB-CABLE.",
    authors: [{ name: "mrmiz", id: 0n }],
    settings,
    renderPanel() {
        return (
            <div className="vc-changer-popout">
                <Controls />
            </div>
        );
    },
    getHubStatus() {
        return { armed: settings.store.armed, status, active: !!current };
    },
    start() {
        running = true;
        failed = false;
        SelectedChannelStore.addChangeListener(reconcile);
        MediaEngineStore.addChangeListener(reconcile);
        reconcile();
    },
    stop() {
        SelectedChannelStore.removeChangeListener(reconcile);
        MediaEngineStore.removeChangeListener(reconcile);
        running = false;
        current?.controller.abort();
        report("Off");
    }
});
