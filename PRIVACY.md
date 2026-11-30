# Privacy Policy — Run It Back

**Effective Date:** November 30, 2026

## 1. Overview
**Run It Back** is a browser extension for hands-free voice, hotkey, and media-key playback control on YouTube. The developer does not operate any backend server, does not collect personal information, and does not include analytics, advertising, or third-party tracking.

## 2. Microphone & Voice Data
- **User-Initiated Only:** Microphone listening is **off by default** and activates only when you click the microphone button or press the microphone toggle shortcut (`Shift+M`). You can turn it off at any time.
- **How Speech Recognition Works:** Voice recognition uses your browser's built-in **Web Speech API** (`SpeechRecognition` / `webkitSpeechRecognition`).
  - In Chrome/Edge's default cloud mode, your browser streams microphone audio directly to your browser vendor's speech recognition service (for example, Google) to convert speech into text. That transmission is handled by the browser itself under the browser vendor's privacy terms.
  - If you enable the experimental **On-device speech** setting and your browser supports a local speech pack, speech recognition runs locally on your device without sending audio over the network.
- **In-Memory Processing Only:** **Run It Back** inspects the returned text transcripts strictly in memory inside the active tab to match playback commands (such as `replay`, `loop`, `save`, `stop`, `start`, or volume adjustments) and immediately discards them. The extension **never** records audio files, **never** saves transcripts, **never** logs transcripts to the console by default, and **never** transmits voice data to the developer or any third party.

## 3. Locally Stored Data
All extension data remains on your device in Chrome's extension storage:

- **`chrome.storage.local`** (persists on your device until cleared or uninstalled):
  - **User Preferences:** Rewind/loop duration (`rewindSeconds`), wake-word requirement (`requireWakeWord`), on-device speech preference (`onDeviceSpeech`), and auto-ducking (`autoDuck`).
  - **Saved Timestamp Bookmarks:** Up to 30 user-saved timestamps (video ID, watch URL, video/chapter title, and timestamp) so you can jump back to saved sections.
  - **Widget Position:** The screen coordinates (`left`, `top`) of the draggable on-page HUD.
- **`chrome.storage.session`** (cleared automatically when the browser closes):
  - The numeric tab ID of the most recently controlled YouTube tab so hotkeys and voice commands can resume playback on a paused tab.

Extension data is **never** synced to developer servers, **never** written into YouTube's `localStorage`, and **never** shared, sold, or transferred to third parties.

## 4. Permissions Used
- **`storage`:** Stores your preferences, saved beat bookmarks, widget position, and temporary session tab-routing ID locally in Chrome extension storage.
- **Host access (`*://*.youtube.com/*`):** Injects the floating playback HUD and player bridge on YouTube pages, controls video playback, looping, and volume, and routes voice and hotkey commands to the active or audible YouTube tab.

## 5. Data Deletion & Contact
- You can delete all saved bookmarks at any time using **Clear** in the extension popup or **Clear All** in the on-page drawer.
- You can remove all stored extension preferences, bookmarks, and state at any time by uninstalling **Run It Back** from Chrome.
- Questions or privacy inquiries can be submitted via GitHub Issues: https://github.com/siddharth387-debug/flowstate-lofi/issues
