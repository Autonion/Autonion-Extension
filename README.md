# Autonion Extension

Cross-device AI-powered browser automation — plan with AI, execute in the DOM.

## Overview
Autonion Extension is a browser extension that enables seamless cross-device browser automation powered by AI. It connects with local LLM servers and the Autonion ecosystem to provide reliable web automation, integrating with language models to plan and execute operations directly in the browser's Document Object Model (DOM).

## Features
- **AI-Powered Execution**: Interprets AI-generated plans to execute precise DOM interactions (clicks, text entry, navigation).
- **Cross-Device Integration**: Syncs seamlessly with the Autonion ecosystem (Desktop Agent and Android Companion).
- **ChatGPT & Gemini Support**: Includes dedicated content scripts to enhance interactions with OpenAI's ChatGPT and Google's Gemini.
- **Robust Automation Routing**: Differentiates browser operations from standard desktop automation tasks to ensure higher reliability and fault tolerance.
- **Flow Builder DOM nodes**: Pick source lists and destination fields across browser windows/profiles, preview row/column data, iterate named fields, and scroll selected containers with movement feedback. See the desktop project's `docs/flow-builder-browser.md` for the workflow and local example.

## Installation
The **1.0.2 development build** pairs with Autonion Agent **2.1.0** on Windows for Flow Builder. The older v1.0.1 tag reports 1.0.0 in its manifest and lacks the Flow Builder command. Desktop Agent support for macOS and Linux is planned for future releases after native integration and testing.

1. Extract `Autonion-Extension-1.0.2.zip` or use the matching source checkout.
2. Open your Chromium-based browser (Chrome, Edge, Brave, etc.) and navigate to `chrome://extensions/` (or equivalent).
3. Enable **Developer mode** in the top right corner.
4. Click **Load unpacked** and select the folder containing `manifest.json`.
5. After updating the folder, click **Reload** in every browser used by a flow. Check that the extension version is **1.0.2** and that the Agent lists the browser in the Flow Builder tab picker. Enable **Allow access to file URLs** only for workflows that use local HTML files.

## Permissions
The extension requests the following permissions to function:
- `activeTab` & `tabs`: For observing and interacting with current browser tabs.
- `scripting`: For injecting content scripts to execute DOM manipulations.
- `debugger`: Required for advanced browser automation tasks.
- `storage`: For saving configuration and states.
- `alarms`: For scheduling background synchronization tasks.

## Tests

With Node.js 20+ and Microsoft Edge installed, run `npm install` then `npm test`.
The Flow Builder tests launch an isolated headless Edge session; they do not use your existing browser profile or contact external websites.

**Build a release archive**

With Python 3.10+ and Node.js 20+ installed, run `python tools/build_release.py v1.0.2` from the repository root. The script rejects a tag that differs from the manifest. It extracts the ZIP, loads the packaged service worker with simulated browser APIs, and checks that a Flow Builder tab request receives a matching response. The ZIP and its SHA-256 checksum are written to `dist/`. Use the same tag and the verified ZIP when publishing.
