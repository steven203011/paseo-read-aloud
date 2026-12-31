# Paseo Read Aloud

Listen to a Paseo reply and follow the narration in the original text. **Read aloud** highlights the sentence and the current English word or Chinese character. The player shows the same word, even when you open it from another chat.

[中文说明](OVERVIEW.zh-CN.md) · [Install](#install) · [Paseo discussion](https://github.com/getpaseo/paseo/discussions/14435)

![The same word highlighted in the original reply and the player, with a compact progress bar below](assets/read-along.png)

## Following a long reply

On desktop and supported browsers, the text moves up a few lines when the highlighted line reaches about two-thirds of the chat. The progress bar above the composer stays visible. Switch away and come back while following, and the reader brings the current line into view again.

Scroll away to read another paragraph without interrupting the audio. Click the **subtitle** or **Back to reading** to return without seeking. Following also resumes when you press Play, seek, or the narration catches up to text you scrolled ahead to. Pausing keeps the current word highlighted.

On iOS and Android, or if the original reply isn't loaded, tap the subtitle to open **Read along** with the surrounding text. Edge supplies word timings. Timing within a Chinese word and for voices without timestamps is approximate.

## Screenshots

### 1. Inline audiobook player under a reply
![Inline Read Aloud player under assistant reply](assets/inline-player.png)

### 2. Chapters TOC & live speed control
![Read Aloud Chapters TOC and 1.5x speed](assets/chapters-speed.png)

### 3. Cross-chat controls (Sidebar footer + Composer pill + Go to chat)
![Cross-chat Read Aloud controls with Go to chat](assets/cross-chat.png)

## Features

- **Zero-config free online voices** (`Ava`, `Emma`, `Andrew`, `Brian` via Microsoft Edge Neural) with native English & Chinese routing.
- **Optional Google HD voices** (`Aoede`, `Sulafat`, `Leda`, `Umbriel`) via your own Gemini API key or Google Cloud Text-to-Speech / Vertex AI key in **Settings → Plugins → Read Aloud** — complete with built-in audition buttons, 429 cooldown memory, same-reply model/language locking, and multi-passage batching.
- **Optional 100% private offline mode** (`Kokoro · Offline`) using local `sherpa-onnx` ONNX models on CPU.
- **Audiobook UX**: interactive seek bar with live heading + text preview on drag, `±15s` listening-time skip, live `0.8×–3×` speed on desktop/web with zero re-synthesis, automatic **Chapters** TOC from Markdown headings, per-reply resume bookmarks, and cross-chat **Sidebar footer** + **Composer pill** + **Go to chat** navigation.

## Prerequisites (on the Paseo daemon host)

Python 3.10 or later with `edge-tts` and `aiohttp`:

```bash
pip install edge-tts aiohttp
```

*(Optional, for local offline `Kokoro · Offline` synthesis: `pip install numpy sherpa-onnx` and place `kokoro-int8-multi-lang-v1_1` or `vits-melo-tts-zh_en` under `~/.paseo/models/local-speech/`.)*

## Install

For the latest release, install the Git tag:

```bash
paseo plugin add git:https://github.com/steven203011/paseo-read-aloud.git --ref v1.2.0
```

Or use the latest version approved by the Paseo registry, which may lag behind GitHub:

```bash
paseo plugin add steven203011/read-aloud
```

## Optional: Enable Google HD Voices (`Aoede`, `Sulafat`, `Leda`, `Umbriel`)

1. Open **Settings → Plugins → Read Aloud** in Paseo (or run `Configure Read Aloud Voices` from Command Center).
2. Paste a **Gemini API key** (from [Google AI Studio](https://aistudio.google.com/apikey)) and/or a **Google Cloud Text-to-Speech / Vertex AI API key**.
3. Click **Save**, then click **Test Aoede** to audition and set it as your default voice.

## Development

Use Node.js 22 or later and Python 3.10 or later with the online voice dependencies above.

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
