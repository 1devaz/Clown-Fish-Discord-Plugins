/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ConnectSrc, CspPolicies } from "@main/csp";
import { desktopCapturer, IpcMainInvokeEvent } from "electron";

// Whisper model files (one-time download, then cached by Discord). Model files redirect to *.hf.co
CspPolicies["huggingface.co"] = ConnectSrc;
CspPolicies["*.huggingface.co"] = ConnectSrc;
CspPolicies["*.hf.co"] = ConnectSrc;

// desktop audio capture needs a screen source id, which only the main process can list
export async function getScreenSourceId(_: IpcMainInvokeEvent) {
    const [screen] = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
    return screen?.id ?? null;
}
