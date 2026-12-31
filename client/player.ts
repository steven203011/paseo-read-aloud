import type { PluginClientContext } from "@getpaseo/plugin/client";
import { initialBookmark, progressRpc, speakRpc, speechStream, SpeechBuffer, type AudioParts, type Bookmark } from "../shared/reader";
import { locate, prepare, type Article } from "./article";
import { alignWords, estimatedWord, timedWord, type ReadingWord } from "./read-along";

export interface Reply {
  id: string;
  agent: string;
  workspaceId?: string;
  text: string;
}

export interface Reading extends Bookmark {
  id: string;
  agent: string;
  workspaceId?: string;
  article: Article;
  phase: "loading" | "playing" | "paused" | "done" | "error";
  word?: ReadingWord;
  detached?: boolean;
  provider?: string;
  error?: string;
  warning?: string;
}

export type ClipOutput = (clip: AudioParts[number], offset: number, speed: number) => {
  done: Promise<void>;
  position(): number;
  setSpeed?(speed: number): void;
  stop(): void;
};

export const isRunning = (r: Reading) => r.phase === "playing" || r.phase === "loading";
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const streamIdleMs = 18_000;
const isGoogleVoiceId = (voice: string) =>
  voice === "aoede" || voice === "sulafat" || voice === "leda" || voice === "umbriel";
type DocLang = "zh" | "en";

export function detectArticleLang(article: Article): DocLang {
  const sample = article.passages.slice(0, 12).map((p) => p.text).join(" ");
  const cjk = (sample.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
  if (cjk === 0) return "en";
  return latin >= 30 && latin >= cjk * 5 ? "en" : "zh";
}

export interface SpeechBatch {
  text: string;
  start: number;
  end: number;
  lastIndex: number;
}

// A stream can include the rest of the paragraph without delaying its first sound.
export function buildSpeechBatches(article: Article, first: number, group: boolean, stream = false): SpeechBatch[] {
  const batches: SpeechBatch[] = [];
  const list = article.passages;
  let i = first;
  while (i < list.length) {
    const startPart = list[i];
    if (!group || (!stream && i === first)) {
      batches.push({ text: startPart.text, start: startPart.start, end: startPart.end, lastIndex: i });
      i++;
      continue;
    }
    let endIdx = i;
    let combined = startPart.text;
    while (endIdx + 1 < list.length && endIdx - i + 1 < 5) {
      const nextPart = list[endIdx + 1];
      if (nextPart.chapter !== startPart.chapter) break;
      if (stream && nextPart.end - startPart.start > 36) break;
      const sep = /[\u3400-\u9fff]$/.test(combined) ? "\n" : " ";
      if (combined.length + sep.length + nextPart.text.length > 520) break;
      combined += sep + nextPart.text;
      endIdx++;
    }
    batches.push({
      text: combined,
      start: startPart.start,
      end: list[endIdx].end,
      lastIndex: endIdx,
    });
    i = endIdx + 1;
  }
  return batches;
}
export interface PillPresentation {
  icon: "Volume2" | "Headphones";
  label: string;
  title: string;
  active: boolean;
}

export interface SidebarPresentation {
  icon: "Volume2" | "Headphones";
  label: string;
  running: boolean;
}

export function pillPresentation(reading: Reading | null, agentId: string): PillPresentation | null {
  if (!reading) return null;
  const running = isRunning(reading);
  const pct = Math.round(reading.fraction * 100);
  if (reading.agent === agentId) {
    return {
      icon: running ? "Volume2" : "Headphones",
      label: running ? `Reading ${pct}%` : reading.phase === "done" ? "Finished" : `Read Aloud ${pct}%`,
      title: "Read Aloud: control playback or pick another reply",
      active: running,
    };
  }
  if (running) {
    return {
      icon: "Volume2",
      label: `Playing ${pct}%`,
      title: "Read Aloud: playing from another chat — click to pause, stop, or jump back",
      active: true,
    };
  }
  return null;
}

export function sidebarPresentation(reading: Reading | null): SidebarPresentation | null {
  if (!reading) return null;
  const running = isRunning(reading);
  const pct = Math.round(reading.fraction * 100);
  return {
    icon: running ? "Volume2" : "Headphones",
    label: running ? `Reading · ${pct}%` : reading.phase === "done" ? "Read Aloud · Done" : `Paused · ${pct}%`,
    running,
  };
}

export function initialPopupMode(reading: Reading | null, agentId: string): "player" | "history" {
  return reading && (reading.agent === agentId || isRunning(reading)) ? "player" : "history";
}

export function agentDeepLink(hostId: string, agentId: string): string | null {
  const h = hostId.trim();
  const a = agentId.trim();
  if (!h || !a) return null;
  return `paseo://h/${encodeURIComponent(h)}/agent/${encodeURIComponent(a)}`;
}

// One player for the whole client, independent of virtualized chat rows and popovers.
export class Player {
  private current: Reading | null = null;
  private listeners = new Set<() => void>();
  private sources = new Set<() => boolean>();
  private revision = 0;
  private clip?: ReturnType<ClipOutput>;
  private progressTimer?: ReturnType<typeof setInterval>;
  private pendingNative?: Promise<void>;
  private cache = new Map<string, SpeechBuffer>();
  private streams = new Map<SpeechBuffer, () => void>();
  private prewarmed = new Set<string>();
  private defaults: Pick<Bookmark, "voice" | "speed"> = {
    voice: initialBookmark.voice,
    speed: initialBookmark.speed,
  };
  private lastSave = 0;
  private loadingBookmark = false;
  private activeBatches?: SpeechBatch[];

  constructor(private client: Pick<PluginClientContext, "playAudio" | "rpc" | "subscribe">,
              private output?: ClipOutput,
              private onStopAll?: () => void,
              private prepareClip?: (clip: AudioParts[number]) => void,
              private checkAgentAlive?: (agentId: string) => Promise<boolean>) {}

  snapshot = () => this.current;
  setWorkspaceId = (agentId: string, workspaceId: string | null | undefined) => {
    if (!workspaceId || !this.current || this.current.agent !== agentId || this.current.workspaceId === workspaceId) {
      return;
    }
    this.set({ ...this.current, workspaceId });
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  registerSource = (reveal: () => boolean) => {
    this.sources.add(reveal);
    return () => { this.sources.delete(reveal); };
  };
  detach = () => {
    if (this.current && !this.current.detached) this.set({ ...this.current, detached: true });
  };
  follow = () => {
    if (this.current?.detached) this.set({ ...this.current, detached: false });
  };
  reveal = () => {
    for (const show of this.sources) {
      if (show()) {
        this.follow();
        return true;
      }
    }
    return false;
  };
  private set(next: Reading | null) {
    this.current = next;
    for (const notify of this.listeners) notify();
  }

  private save() {
    const r = this.current;
    if (!r || this.loadingBookmark || !r.article.seconds) return;
    this.lastSave = Date.now();
    const { id, speed, voice, fraction } = r;
    this.defaults = { voice, speed };
    void this.client.rpc(progressRpc, {
      id, save: { fraction: fraction >= 1 ? 0 : fraction, voice, speed },
    }).catch(() => {
      if (this.current?.id === id) {
        this.set({ ...this.current, warning: "Progress couldn't be saved. Check your host connection." });
      }
    });
  }

  private interrupt() {
    this.revision++;
    this.loadingBookmark = false;
    clearInterval(this.progressTimer);
    this.progressTimer = undefined;
    this.clip?.stop();
    this.clip = undefined;
    this.onStopAll?.();
  }

  private canStream(voice: Bookmark["voice"]) {
    return isGoogleVoiceId(voice) && typeof this.client.subscribe === "function";
  }

  private audioKey(text: string, voice: Bookmark["voice"], speed: Bookmark["speed"], docLang: DocLang) {
    return `${this.output ? 1 : speed}:${voice}:${docLang}:${text}`;
  }

  private fetchAudio(
    text: string,
    voice: Bookmark["voice"],
    speed: Bookmark["speed"],
    docLang: DocLang,
    preferredModel?: string,
  ) {
    // Desktop adjusts playbackRate natively (supports 0.8x-3x live at 0ms), so synthesize canonical 1x audio.
    const synthSpeed: Bookmark["speed"] = this.output ? 1 : speed;
    const key = this.audioKey(text, voice, speed, docLang);
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const input = {
      text,
      speed: synthSpeed,
      voice,
      shortClips: !this.output,
      docLang,
      ...(preferredModel ? { preferredModel } : {}),
    };
    const buffer = new SpeechBuffer();
    this.cache.set(key, buffer);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      buffer.finish(error);
      this.streams.delete(buffer);
      if (buffer.error && this.cache.get(key) === buffer) this.cache.delete(key);
    };
    if (this.canStream(voice)) {
      try {
        const expire = () => {
          handle();
          finish(new Error("Audio stopped arriving. Check your connection and retry."));
        };
        const handle = this.client.subscribe(speechStream, input, clip => {
          // Paseo re-subscribes after a mobile reconnect and replays from index zero.
          if (buffer.finished || clip.index < buffer.clips.length) return;
          if (clip.index !== buffer.clips.length) {
            handle();
            finish(new Error("Missing audio. Please retry this passage."));
            return;
          }
          clearTimeout(timer);
          timer = setTimeout(expire, streamIdleMs);
          buffer.append([clip]);
        }, {
          onClosed: ({ error }) => finish(error),
        });
        if (!buffer.finished) {
          timer ??= setTimeout(expire, streamIdleMs);
          this.streams.set(buffer, () => {
            handle();
            finish(new Error("Reading stopped."));
          });
        }
        void handle.ready.catch(finish);
      } catch (error) {
        finish(error);
      }
    } else {
      void this.client.rpc(speakRpc, input).then(clips => {
        buffer.append(clips);
        finish();
      }, finish);
    }
    return buffer;
  }

  private prepareAhead(buffer: SpeechBuffer, index: number, revision: number) {
    if (!this.prepareClip || (!buffer.clips[index] && buffer.finished)) return;
    void buffer.wait(index).then(() => {
      if (revision === this.revision && buffer.clips[index]) this.prepareClip?.(buffer.clips[index]);
    });
  }

  /** Silently warm up passages 0 & 1 on hover/press-in for free Edge/Local voices (skip metered Google voices). */
  prewarm = (reply: Reply) => {
    if (isGoogleVoiceId(this.defaults.voice)) return;
    if (this.current?.id === reply.id || this.prewarmed.has(reply.id)) return;
    const article = prepare(reply.text);
    const docLang = detectArticleLang(article);
    const first = article.passages[0]?.text;
    if (!first) return;
    this.prewarmed.add(reply.id);
    if (this.prewarmed.size > 24) this.prewarmed.delete(this.prewarmed.values().next().value!);
    this.prepareAhead(this.fetchAudio(first, this.defaults.voice, this.defaults.speed, docLang), 0, this.revision);
    const second = article.passages[1]?.text;
    if (second) void this.fetchAudio(second, this.defaults.voice, this.defaults.speed, docLang);
  };

  close = () => {
    this.save();
    this.interrupt();
    this.activeBatches = undefined;
    for (const cancel of this.streams.values()) cancel();
    for (const [key, buffer] of this.cache) {
      if (buffer.clips.some(clip => clip.fallback)) this.cache.delete(key);
    }
    this.set(null);
  };

  /**
   * Immediately stop and purge all in-memory text, audio cache, and UI state when the source
   * agent or workspace has been archived, closed, or deleted — never writing a bookmark back.
   */
  discard = (agentId?: string) => {
    if (agentId) {
      const prefix = `${agentId}:`;
      for (const id of [...this.prewarmed]) {
        if (id.startsWith(prefix)) this.prewarmed.delete(id);
      }
      if (this.current?.agent !== agentId) return;
    }
    this.interrupt();
    this.activeBatches = undefined;
    for (const cancel of this.streams.values()) cancel();
    this.cache.clear();
    if (!agentId) {
      this.prewarmed.clear();
    }
    this.set(null);
  };

  discardWorkspace = (workspaceId: string) => {
    if (this.current?.workspaceId === workspaceId) {
      this.discard(this.current.agent);
    }
  };

  verifyCurrentAlive = async (): Promise<boolean> => {
    const r = this.current;
    if (!r || !this.checkAgentAlive) return true;
    const agentId = r.agent;
    let alive = true;
    try {
      alive = await this.checkAgentAlive(agentId);
    } catch {
      alive = true;
    }
    if (!alive && this.current?.agent === agentId) {
      this.discard(agentId);
    }
    return alive;
  };

  select = async ({ agent, workspaceId, id, text }: Reply) => {
    this.close();
    const article = prepare(text);
    const base = { fraction: 0, ...this.defaults, id, agent, ...(workspaceId ? { workspaceId } : {}), article };
    if (!article.seconds) {
      this.set({ ...base, phase: "error", error: "No readable text found (links and code blocks were skipped)." });
      return;
    }
    const revision = this.revision;
    this.loadingBookmark = true;
    this.set({ ...base, phase: "loading" });
    let saved: Bookmark = { fraction: 0, ...this.defaults };
    let warning: string | undefined;
    try {
      saved = await this.client.rpc(progressRpc, { id });
    } catch {
      warning = "Couldn't restore previous progress; starting from the beginning.";
    }
    if (revision !== this.revision) return;
    this.defaults = { voice: saved.voice, speed: saved.speed };
    this.loadingBookmark = false;
    this.play({ ...base, ...saved, phase: "loading", warning, detached: this.current?.detached });
  };

  pause = () => {
    if (!this.current || !isRunning(this.current)) return;
    this.save();
    this.interrupt();
    const r = this.current;
    this.set({ ...r, phase: "paused", word: r.word ?? estimatedWord(r.article, r.fraction) });
  };

  toggle = () => {
    const r = this.current;
    if (!r || !r.article.seconds) return;
    if (isRunning(r)) this.pause();
    else this.play({ ...r, fraction: r.fraction >= 1 ? 0 : r.fraction, detached: false });
  };

  seek = (fraction: number, resume: boolean) => {
    if (!this.current || !this.current.article.seconds || !Number.isFinite(fraction)) return;
    this.interrupt();
    const next = { ...this.current, fraction: clamp(fraction), detached: false, error: undefined };
    next.word = next.fraction < 1 ? estimatedWord(next.article, next.fraction) : undefined;
    this.set({ ...next, phase: next.fraction === 1 ? "done" : "paused" });
    this.save();
    if (resume && next.fraction < 1) this.play(next);
  };

  /** Jump by listening-time seconds (scaled by current playback speed so displayed time shifts by exact deltaSeconds). */
  skip = (deltaSeconds: number) => {
    const r = this.current;
    if (!r || !r.article.seconds || !Number.isFinite(deltaSeconds)) return;
    const delta = (deltaSeconds * r.speed) / r.article.seconds;
    this.seek(r.fraction + delta, isRunning(r));
  };

  configure = (update: Partial<Pick<Bookmark, "speed" | "voice">>) => {
    const r = this.current;
    if (!r) return;
    const next = { ...r, ...update };
    this.defaults = { voice: next.voice, speed: next.speed };
    const voiceChanged = update.voice !== undefined && update.voice !== r.voice;
    const speedChanged = update.speed !== undefined && update.speed !== r.speed;
    if (!voiceChanged && speedChanged && this.output) {
      // Live 0ms speed switch on desktop without restarting or re-synthesizing.
      this.clip?.setSpeed?.(next.speed);
      this.set(next);
      this.save();
      return;
    }
    if (isRunning(r)) this.play(next);
    else {
      for (const cancel of this.streams.values()) cancel();
      this.set(next);
    }
    this.save();
  };

  private play(r: Reading) {
    this.interrupt();
    const revision = this.revision;
    this.set({ ...r, phase: "loading", error: undefined });
    void this.read(r, revision).catch(error => {
      if (revision !== this.revision || !this.current) return;
      for (const cancel of this.streams.values()) cancel();
      this.set({ ...this.current, phase: "error", word: undefined,
        error: error instanceof Error ? error.message : "Playback failed. Please try again." });
    });
  }

  private async waitForClip(buffer: SpeechBuffer, index: number, revision: number) {
    if (!buffer.clips[index] && !buffer.finished) {
      if (this.current && this.current.phase !== "loading") this.set({ ...this.current, phase: "loading" });
      await buffer.wait(index);
    }
    if (revision !== this.revision) return;
    if (buffer.error) throw buffer.error;
    return buffer.clips[index];
  }

  private async read(r: Reading, revision: number) {
    if (this.checkAgentAlive) {
      const alive = await this.checkAgentAlive(r.agent).catch(() => true);
      if (revision !== this.revision) return;
      if (!alive) {
        this.discard(r.agent);
        return;
      }
    }
    const { article } = r;
    const docLang = detectArticleLang(article);
    const first = locate(article, r.fraction);
    const isGoogleVoice = isGoogleVoiceId(r.voice);
    const streaming = this.canStream(r.voice);
    // Reuse a buffered group on drag. For a cold seek, begin at the requested
    // paragraph rather than synthesizing the earlier paragraphs in its group.
    const previous = streaming ? this.activeBatches?.filter(batch => batch.lastIndex >= first) : undefined;
    const keyOf = (batch: SpeechBatch) => this.audioKey(batch.text, r.voice, r.speed, docLang);
    const reusable = previous?.[0] && previous[0].start <= article.passages[first].start &&
      this.cache.has(keyOf(previous[0]));
    const batches = reusable ? previous : buildSpeechBatches(article, first, isGoogleVoice, streaming);
    if (streaming && !reusable) this.activeBatches = batches;
    let lockedModel: string | undefined;
    const load = (index: number) => this.fetchAudio(batches[index].text, r.voice, r.speed, docLang, lockedModel);
    const keep = batches.slice(0, 2).map(batch => this.cache.get(keyOf(batch)));
    for (const [buffer, cancel] of this.streams) if (!keep.includes(buffer)) cancel();
    let next = load(0);

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      const buffer = next;
      if (!isGoogleVoice) {
        for (let j = bi + 1; j < Math.min(bi + 6, batches.length); j++) load(j);
      }
      const head = await this.waitForClip(buffer, 0, revision);
      if (!head || revision !== this.revision) return;
      lockedModel ??= head.model;
      if (bi + 1 < batches.length) {
        next = load(bi + 1);
        this.prepareAhead(next, 0, revision);
      }
      const fallbackClip = head.fallback ? head : undefined;
      const activeProvider = head.provider;
      if (this.current) {
        const fallbackMsg =
          fallbackClip?.fallbackReason || "Network unavailable — switched to Kokoro Offline voice.";
        let nextWarning = this.current.warning;
        if (fallbackClip) {
          nextWarning = fallbackMsg;
        } else if (nextWarning && !nextWarning.startsWith("Progress")) {
          nextWarning = undefined;
        }
        const nextProvider = fallbackClip ? "Fallback" : activeProvider;
        if (nextWarning !== this.current.warning || nextProvider !== this.current.provider) {
          this.set({ ...this.current, warning: nextWarning, provider: nextProvider });
        }
      }
      const span = batch.end - batch.start;
      const align = head.words?.length
        ? alignWords(article, locate(article, batch.start / article.seconds), batch.lastIndex)
        : undefined;
      const target = bi === 0 ? clamp((article.seconds * r.fraction - batch.start) / span) : 0;
      // Wait for the target, not for the whole passage. If the voice finishes
      // earlier than estimated, use the measured duration before discarding clips.
      while (!buffer.finished && buffer.seconds <= target * span) {
        await this.waitForClip(buffer, buffer.clips.length, revision);
        if (revision !== this.revision) return;
      }
      const seek = target * (buffer.finished ? buffer.seconds : span);
      let elapsed = 0;
      for (let ci = 0; ; ci++) {
        const clip = ci === 0 ? head : await this.waitForClip(buffer, ci, revision);
        if (revision !== this.revision) return;
        if (!clip) break;
        const cues = clip.words && align?.(clip.words);
        if (elapsed + clip.seconds <= seek) { elapsed += clip.seconds; continue; }
        this.prepareAhead(buffer, ci + 1, revision);
        if (this.pendingNative) await this.pendingNative;
        if (revision !== this.revision) return;
        const start = Date.now();
        const activeSpeed = this.current?.speed ?? r.speed;
        const playback = this.output ? this.output(clip, Math.max(0, seek - elapsed), activeSpeed) : {
          done: this.client.playAudio({ base64: clip.base64, mimeType: clip.mimeType || "audio/wav" }),
          position: () => (Date.now() - start) / 1000,
          stop: () => {}, // Native clip plays to end (short phrase).
        };
        this.clip = playback;
        if (!this.output) this.pendingNative = playback.done.then(() => {}, () => {});
        let lastTick = -Infinity;
        const tick = () => {
          if (revision !== this.revision || !this.current) return;
          const position = Math.min(clip.seconds, playback.position());
          const at = Math.max(seek, elapsed + position);
          const duration = buffer.finished ? buffer.seconds : Math.max(span, buffer.seconds + 1);
          const fraction = Math.max(this.current.fraction, clamp((batch.start + span * at / duration) / article.seconds));
          const word = (cues && timedWord(cues, position)) ?? estimatedWord(article, fraction);
          if (word === this.current.word && position - lastTick < 0.12) return;
          lastTick = position;
          this.set({ ...this.current, phase: "playing", fraction, word });
        };
        tick();
        const timer = this.progressTimer = setInterval(tick, 40);
        try {
          await playback.done;
        } finally {
          if (this.progressTimer === timer) {
            clearInterval(timer);
            this.progressTimer = undefined;
          }
        }
        if (revision !== this.revision) return;
        this.clip = undefined;
        this.pendingNative = undefined;
        elapsed += clip.seconds;
      }
      if (revision !== this.revision || !this.current) return;
      const done = bi === batches.length - 1;
      if (done) {
        this.set({ ...this.current, fraction: 1, phase: "done", word: undefined, detached: false });
      } else {
        this.set({ ...this.current, fraction: batch.end / article.seconds });
      }
      if (done || Date.now() - this.lastSave > 10_000) this.save();
    }
  }
}
