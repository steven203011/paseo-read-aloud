# Read Aloud

Listen to long agent replies in Paseo like an audiobook across desktop, web, and mobile.

Click **Read aloud** under any completed assistant reply to expand an inline player, or open the **Read Aloud** pill above the composer to browse completed replies in the conversation. Audio plays only when started by the user.

## Capabilities

- **Follow the narration**: The player highlights each English word or Chinese character. On desktop and supported browsers, the original reply also highlights the current sentence. When the active line reaches about two-thirds of the chat, the text moves up a few lines. The progress bar above the composer stays visible. Returning to the window or resizing it restores the reading position.
- **Browse without losing your place**: Scrolling away suspends automatic scrolling, not audio. Click the subtitle or **Back to reading** to return without seeking. Following resumes when you press Play, seek, or the voice catches up to text you scrolled ahead to. Pause retains the highlight; Stop clears it.
- **Scrubbing with live text preview**: Drag the seek bar to preview the heading and passage under your cursor; release to jump. Seeking while paused stays paused.
- **Listening-time skip and live speed**: Jump `-15s` / `+15s` scaled by the active playback speed (`0.8×–3×`). On desktop and web, speed switches apply live without re-synthesizing audio.
- **Chapters TOC and resume bookmarks**: Markdown headings become a jumpable **Chapters** list, and each reply saves its reading position, voice, and speed so you can resume where you left off.
- **Cross-chat playback controls**: When you switch to another chat or workspace, the global sidebar footer and composer pill continue showing playback progress with pause, stop, and **Go to chat** jump controls. If the source chat or workspace is closed, archived, or deleted, playback stops immediately and all in-memory text, audio cache, and cross-chat controls are cleared automatically. Command Center actions (`Stop Read Aloud`, `Pause / Resume Read Aloud`, `Configure Read Aloud Voices`) are available globally.
- **Three voice tiers**:
  - **Microsoft Edge Neural (`Ava`, `Emma`, `Andrew`, `Brian`)**: Default out-of-the-box online voices with no API key required; automatically routes English and Chinese text to native voices.
  - **Google HD (`Aoede`, `Sulafat`, `Leda`, `Umbriel`)**: Optional high-naturalness voices powered by your own **Gemini API key** (`gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts`) or **Google Cloud Text-to-Speech / Vertex AI API key** configured in **Settings → Plugins → Read Aloud**. Locks one model and language per reply and batches subsequent passages to reduce API requests.
  - **Kokoro Offline**: Local 24kHz CPU synthesis using `sherpa-onnx` when a local Kokoro (`kokoro-int8-multi-lang-v1_1`) or Melo (`vits-melo-tts-zh_en`) model is present in `<PASEO_HOME>/models/local-speech`.

## Setup and requirements

- Requires Paseo daemon 0.21.5 or later and app 0.21.0 or later. Works on Windows, macOS, and Linux daemons.
- Requires Python 3.10 or later on the daemon host. For online voices, install `edge-tts` and `aiohttp` in that Python environment (see the repository README for setup commands). For local offline synthesis, install `numpy` and `sherpa-onnx` and place supported model files in `<PASEO_HOME>/models/local-speech`.
- The plugin never downloads or installs Python packages or model files automatically.

## Data access, permissions, and limitations

- Adds client playback controls only and never sends messages to agents or modifies conversation history.
- Replaces completed `assistant_message` timeline items to render the inline player alongside Paseo's `Markdown` component, preserving `testID="assistant-message"` and a Copy button.
- **Reading position**: The highlight uses the current reply's rendered text on the device. Edge provides word timings; individual Chinese character timings within a word and timings for other voices are estimated. On iOS, Android, browsers without text highlight support, or when the reply isn't loaded, tap the subtitle to open the **Read along** panel instead.
- **Where text goes**: Edge voices send passages to Microsoft for speech synthesis. Hovering over or pressing **Read aloud** can prepare the first two passages before playback. Google HD uses Google's Gemini API (`generativelanguage.googleapis.com`), Vertex AI (`aiplatform.googleapis.com`), or Google Cloud Text-to-Speech (`texttospeech.googleapis.com`) with the key in plugin settings. Gemini can stream audio during synthesis. If Google is unavailable, playback may fall back to Edge. **Kokoro Offline** synthesizes passages locally. Highlighting and scrolling do not send any additional text.
- **Local storage and credentials**: `<PASEO_HOME>/read-aloud/progress.json` stores SHA-256 hashes of reply IDs, playback fraction, voice, and speed for the last 250 replies (never reply text). `<PASEO_HOME>/read-aloud/cooldowns.json` caches HTTP 429 retry timestamps. API keys are saved in Paseo's host plugin settings and passed to the local Python subprocess over stdin JSON only, never on command-line arguments or in logs.
- On iOS and Android native apps, audio plays in short natural phrases through Paseo's `playAudio` API; pausing finishes the current short phrase, and background playback when the OS suspends the app is not guaranteed.
