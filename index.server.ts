import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Speech } from "./server/speech";
import {
  agentAliveRpc, agentRemovalStream, bookmark, initialBookmark, normalizeSpeed, normalizeVoice, progressRpc, speakRpc, speechStream,
  voiceSettings, type AgentRemovalEvent, type Bookmark,
} from "./shared/reader";

const DEFAULTS_KEY = "_defaults";

function readBookmarks(file: string): Record<string, Bookmark> {
  if (!existsSync(file)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const result: Record<string, Bookmark> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      const fraction = typeof item.fraction === "number" && Number.isFinite(item.fraction)
        ? Math.max(0, Math.min(1, item.fraction)) : 0;
      const parsed = bookmark.safeParse({
        voice: normalizeVoice(item.voice),
        speed: normalizeSpeed(item.speed),
        fraction,
      });
      if (parsed.success) result[key] = parsed.data;
    }
    return result;
  } catch {
    return {};
  }
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const speech = new Speech(join(home, "models", "local-speech"));

  const applyEnvAndSettings = (
    values?: { googleCloudApiKey?: string; geminiApiKey?: string; geminiModel?: string },
  ) => {
    speech.configure({
      googleCloudApiKey:
        values?.googleCloudApiKey?.trim() || process.env.GOOGLE_CLOUD_TTS_API_KEY?.trim() || "",
      geminiApiKey:
        values?.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || "",
      geminiModel: values?.geminiModel?.trim() || "gemini-3.8-flash-tts",
    });
  };
  applyEnvAndSettings();

  let stopSettings: (() => void) | undefined;
  if (typeof server.registerSettings === "function") {
    const settings = server.registerSettings(voiceSettings);
    void settings.read().then((state) => {
      if (state.status === "ready") applyEnvAndSettings(state.values);
    }).catch(() => {});
    stopSettings = settings.subscribe((state) => {
      if (state.status === "ready") applyEnvAndSettings(state.values);
    });
  }

  speech.warmup();
  const dir = join(home, "read-aloud");
  const file = join(dir, "progress.json");
  server.handle(speakRpc, (input) => speech.speak(input));
  server.handle(speechStream, async (input, { push, signal }) => {
    const buffer = speech.request(input, signal);
    for (let index = 0; !signal.aborted; index++) {
      await buffer.wait(index);
      if (signal.aborted) return;
      if (buffer.error) throw buffer.error;
      const clip = buffer.clips[index];
      if (!clip) return;
      await push({ ...clip, index });
    }
  });
  const removalListeners = new Set<(event: AgentRemovalEvent) => void>();
  const emitRemoval = (event: AgentRemovalEvent) => {
    for (const listener of [...removalListeners]) {
      listener(event);
    }
  };
  const stopHooks: Array<() => void> = [];
  if (typeof server.addHook === "function") {
    stopHooks.push(
      server.addHook("agent.archive.after", async ({ agent }) => {
        emitRemoval({ kind: "agent", id: agent.id });
      }),
    );
    stopHooks.push(
      server.addHook("workspace.archive.after", async ({ workspace }) => {
        emitRemoval({ kind: "workspace", id: workspace.id });
      }),
    );
  }
  server.handle(agentRemovalStream, (_input, { push, signal }) => {
    const listener = (event: AgentRemovalEvent) => {
      if (!signal.aborted) {
        void push(event).catch(() => {});
      }
    };
    removalListeners.add(listener);
    return () => {
      removalListeners.delete(listener);
    };
  });
  server.handle(agentAliveRpc, async ({ agentId }, { paseo }) => {
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      if (!refreshed || refreshed.agent.archivedAt) {
        return { alive: false };
      }
      const wsId = refreshed.agent.workspaceId;
      if (wsId) {
        const ws = await paseo.workspaces.ref(wsId).refresh();
        if (!ws || (ws as { archivedAt?: string | null }).archivedAt) {
          return { alive: false };
        }
      }
      return { alive: true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/not\s*found|does\s*not\s*exist|unknown\s*agent|archived/i.test(msg)) {
        return { alive: false };
      }
      return { alive: true };
    }
  });
  server.handle(progressRpc, ({ id, save }) => {
    const key = createHash("sha256").update(id).digest("hex");
    const entries = readBookmarks(file);
    const defaults = entries[DEFAULTS_KEY];
    if (!save) {
      if (entries[key]) return entries[key];
      return defaults ? { fraction: 0, voice: defaults.voice, speed: defaults.speed } : initialBookmark;
    }
    delete entries[key];
    entries[key] = save;
    delete entries[DEFAULTS_KEY];
    entries[DEFAULTS_KEY] = { fraction: 0, voice: save.voice, speed: save.speed };
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(Object.entries(entries).slice(-251))));
    renameSync(`${file}.tmp`, file);
    return save;
  });
  return () => {
    for (const stop of stopHooks.reverse()) stop();
    removalListeners.clear();
    stopSettings?.();
    speech.close();
  };
}
