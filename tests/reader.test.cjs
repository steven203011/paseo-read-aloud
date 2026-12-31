const { test } = require("node:test");
const assert = require("node:assert/strict");
const { prepare, locate, isReply } = require("../.test-build/client/article.js");
const { alignWords, captionSpan, estimatedWord, indexReply, timedWord } = require("../.test-build/client/read-along.js");
const {
  Player, pillPresentation, sidebarPresentation, initialPopupMode, agentDeepLink,
  buildSpeechBatches, detectArticleLang,
} = require("../.test-build/client/player.js");
const { audio, progressRpc, speechStream, initialBookmark, normalizeVoice, normalizeSpeed, speeds, skipSeconds } = require("../.test-build/shared/reader.js");

const next = () => new Promise(resolve => setImmediate(resolve));
const answer = { id: "a", agent: "one", text: "First paragraph.\nSecond paragraph.\nThird paragraph.\nFourth paragraph." };
const clips = [
  { base64: "one", seconds: 1, mimeType: "audio/mpeg" },
  { base64: "two", seconds: 1, mimeType: "audio/mpeg" },
];

function fakeHost(defaults = initialBookmark) {
  const saved = new Map();
  const plays = [];
  const host = {
    async rpc(contract, input) {
      if (contract !== progressRpc) return clips;
      if (input.save) saved.set(input.id, input.save);
      return saved.get(input.id) ?? defaults;
    },
    playAudio({ base64, mimeType }) {
      const { promise, resolve } = Promise.withResolvers();
      plays.push({ base64, mimeType, resolve });
      return promise;
    },
  };
  return { host, plays, saved };
}

function streamingHost() {
  const { host, plays, saved } = fakeHost({ ...initialBookmark, voice: "aoede" });
  const requests = [];
  const rpc = host.rpc;
  host.rpc = (contract, input) => {
    assert.equal(contract.name, progressRpc.name, "do not synthesize again before restoring the saved position");
    return rpc(contract, input);
  };
  host.subscribe = (contract, input, push, options) => {
    assert.equal(contract, speechStream);
    let index = 0;
    const request = {
      input, released: false,
      audio(base64, seconds = 1, options = {}) {
        push(speechStream.event.parse({ index: index++, base64, seconds, mimeType: "audio/wav", model: "active", ...options }));
      },
      reconnect() { index = 0; },
      close: error => options.onClosed({ error }),
    };
    requests.push(request);
    return Object.assign(() => { request.released = true; }, { ready: Promise.resolve() });
  };
  return { host, requests, plays, saved };
}

test("a short opener streams with its following lines, then the next chapter buffers while the first clip plays", async t => {
  const { host, requests, plays } = streamingHost();
  const p = new Player(host);
  t.after(p.close);
  const text = "早上好。\n今天我们沿河边散步。\n看看桥头的花店。\n## 午后\n回到街角。";
  await p.select({ ...answer, text });
  assert.equal(requests.length, 1);
  assert.match(requests[0].input.text, /^早上好。.*花店。$/s);
  requests[0].audio("first");
  await next();
  assert.equal(plays[0].base64, "first", "first sound must not wait for end of stream");
  assert.equal(requests[1].input.preferredModel, "active");
  assert.equal(requests[1].input.docLang, "zh");
  requests[1].audio("chapter");
  requests[1].close();
  requests[0].audio("continuation");
  requests[0].close();
  await next();
  assert.equal(plays.length, 1);
  for (const [i, expected] of ["first", "continuation", "chapter"].entries()) {
    assert.equal(plays[i].base64, expected);
    plays[i].resolve();
    await next();
  }
  assert.equal(p.snapshot().phase, "done");
  assert.equal(requests.length, 2);
  p.close();
});

test("a buffered seek reuses audio, starvation shows loading, and stopped or failed streams cannot play stale clips", async t => {
  const { host, requests, plays } = streamingHost();
  const p = new Player(host);
  t.after(p.close);
  await p.select(answer);
  requests[0].audio("old");
  await next();
  plays[0].resolve();
  await next();
  assert.equal(p.snapshot().phase, "loading");
  requests[0].reconnect();
  requests[0].audio("old");
  requests[0].audio("new");
  requests[0].close();
  await next();
  assert.equal(p.snapshot().phase, "playing");
  assert.equal(plays[1].base64, "new", "a replayed relay event must not repeat audio");
  p.pause();
  p.seek(0.72, false);
  plays[1].resolve();
  await next();
  assert.equal(plays.length, 2);
  p.toggle();
  await next();
  assert.equal(plays[2].base64, "new");
  assert.equal(requests.length, 1);
  plays[2].resolve();
  await next();
  await p.select({ ...answer, id: "b", text: "下一篇。" });
  requests.at(-1).close(new Error("Stream interrupted"));
  await next();
  assert.match(p.snapshot().error, /interrupted/);
  p.toggle();
  const later = requests.at(-1);
  p.close();
  assert.equal(later.released, true);
  later.audio("late");
  await next();
  assert.equal(plays.length, 3);
  assert.equal(p.snapshot(), null);
});

test("the mobile reader stops waiting on a silent relay and can retry without replaying late audio", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, requests, plays } = streamingHost();
  const p = new Player(host);
  t.after(p.close);
  await p.select(answer);
  t.mock.timers.tick(20_000);
  await next();
  assert.equal(requests[0].released, true);
  assert.equal(p.snapshot().phase, "error");
  p.toggle();
  requests[0].audio("stale");
  requests[1].audio("retry");
  requests[1].close();
  await next();
  assert.deepEqual(plays.map(x => x.base64), ["retry"]);
  plays[0].resolve();
});

test("a cold bookmark starts with the selected paragraph instead of generating already-read lines", async t => {
  const { host, requests, saved } = streamingHost();
  const p = new Player(host);
  t.after(p.close);
  saved.set(answer.id, { ...initialBookmark, voice: "aoede", fraction: 0.6 });
  await p.select(answer);
  assert.match(requests[0].input.text, /^Third paragraph\./);
  p.pause();
  p.toggle();
  assert.equal(requests.length, 1);
});

test("skipping chapters releases stale network requests even if more chapters follow", async t => {
  const { host, requests, plays } = streamingHost();
  const p = new Player(host);
  t.after(p.close);
  const text = Array.from({ length: 5 }, (_, i) => `## 第${i + 1}章\n一条小河穿过小镇。`).join("\n");
  await p.select({ ...answer, text });
  const { article } = p.snapshot();
  requests[0].audio("old");
  await next();
  assert.equal(requests.length, 2);
  p.seek(article.chapters[2].start / article.seconds, true);
  assert.ok(requests[0].released && requests[1].released);
  requests[1].audio("stale");
  requests[2].audio("target");
  plays[0].resolve();
  await next();
  assert.equal(plays[1].base64, "target");
  p.close();
  plays[1].resolve();
});

test("a seek beyond the buffered audio still plays the intended tail when a stream finishes early", async t => {
  const { host, requests, saved, plays } = streamingHost();
  saved.set("a", { ...initialBookmark, voice: "aoede", fraction: 0.78 });
  const p = new Player(host);
  t.after(p.close);
  await p.select({ ...answer, text: "一条跑得很快的小狗，绕着池塘走了一个上午，接着沿着河边的小路跑回了家。" });
  for (let i = 0; i < 5; i++) {
    requests[0].audio(`clip-${i}`);
    await next();
  }
  requests[0].close();
  await next();
  assert.equal(plays[0]?.base64, "clip-3");
  plays[0].resolve();
  await next();
  assert.equal(plays[1]?.base64, "clip-4");
  plays[1].resolve();
  await next();
  assert.equal(p.snapshot().phase, "done");
});

test("long Markdown keeps sections, reads tables by header and strips paths, code and URLs", () => {
  const chapter = n => `## ${n}. Forecast and Analysis\nBody [News](https://example.com/a) grew 15%.\n`;
  const a = prepare(
    Array.from({ length: 42 }, (_, i) => chapter(i + 1)).join("") +
    "|Company|Revenue|\n|---|---:|\n|Acme|$10B|\n\n~~~python\nprivate()\n~~~\n`C:\\private\\file.txt`"
  );
  const text = a.passages.map(p => p.text).join(" ");
  assert.match(text, /News.*15%/);
  assert.match(text, /Acme, Revenue: \$10B\./);
  assert.doesNotMatch(text, /private|https:|\|/);
  assert.equal(a.chapters.length, 42);
  for (const chapter of a.chapters) {
    assert.equal(a.passages[locate(a, chapter.start / a.seconds)].text, chapter.title);
  }
});

test("timeline markers and cancellation notices are not read, and natural sentences stay intact", () => {
  assert.equal(isReply("Info: Operation cancelled by user"), false);
  const text = "Before shipping a feature, review every scenario carefully and write a concise verification checklist.";
  for (const sentence of [text, "Additionally, " + text]) {
    const article = prepare("`00:10:49, 00:31:51–00:33:06, 03:14:13`\n" + sentence);
    assert.equal(article.passages.map(p => p.text).join(" "), sentence);
    // Natural sentences must NOT be shredded into choppy fragments
    assert.equal(article.passages.length, 1);
  }
});

test("timed speech follows the media clock, holds through silence and pause, and can return without seeking", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { host, requests } = streamingHost();
  const text = "## 今天\n今天听 Read Aloud。";
  let seconds = 0;
  const starts = [];
  const player = new Player(host, (_, offset) => {
    starts.push(offset);
    const { promise, resolve } = Promise.withResolvers();
    return { done: promise, position: () => seconds, stop: resolve, setSpeed() {} };
  });
  t.after(player.close);
  await player.select({ ...answer, text });
  const words = [
    { text: "今天", start: 0.1, duration: 0.4 },
    { text: "今天", start: 1.2, duration: 0.4 },
    { text: "听", start: 1.6, duration: 0.2 },
    { text: "Read", start: 1.9, duration: 0.4 },
    { text: "Aloud", start: 2.4, duration: 0.5 },
  ];
  requests[0].audio("edge", 3, { fallback: true, words });
  requests[0].close();
  await next();
  const current = s => {
    seconds = s;
    t.mock.timers.tick(160);
    const { article, word } = player.snapshot();
    return [word.passage, article.passages[word.passage].text.slice(word.start, word.end)];
  };
  assert.deepEqual(current(0.15), [0, "今"]);
  assert.deepEqual(current(0.33), [0, "天"]);
  assert.deepEqual(current(1.12), [0, "天"], "silence does not advance the cursor");
  assert.deepEqual(current(1.26), [1, "今"]);
  player.configure({ speed: 2 });
  assert.deepEqual(current(2), [1, "Read"]);
  player.detach();
  player.pause();
  const before = player.snapshot();
  assert.equal(before.detached, true);
  assert.deepEqual(current(2.65), [1, "Read"]);
  const remove = player.registerSource(() => true);
  assert.equal(player.reveal(), true);
  assert.equal(player.snapshot().fraction, before.fraction);
  assert.equal(player.snapshot().detached, false);
  assert.equal(player.snapshot().phase, "paused");
  assert.deepEqual(starts, [0]);
  remove();
  assert.equal(player.reveal(), false);
  player.seek(1, false);
  assert.equal(player.snapshot().word, undefined);
});

test("the text index skips synthesized list and table labels and points at the right repeated sentence", () => {
  const article = prepare([
    "1. **今天** 1 年。", "2. 明天 2 年。", "", "| 项目 | 结论 |", "|---|---|", "| A | 好 |", "| B | 好 |",
    "", "**结论**：两个都好。", "再读[这句](https://example.org)。再读这句。",
  ].join("\n"));
  const rendered = "今天 1 年。明天 2 年。A好B好结论：两个都好。再读这句。再读这句。";
  const map = indexReply(article, rendered);
  const cues = alignWords(article, 0, article.passages.length - 1)(
    article.passages.map((p, i) => ({ text: p.text, start: i, duration: 1 }))
  );
  const hit = word => {
    const range = map.get(word);
    return range ? rendered.slice(range.start, range.end) : "";
  };
  assert.equal(cues.map(c => hit(c.word)).join(""), "今天1年明天2年A好B好结论两个都好再读这句再读这句");
  const last = cues.at(-1).word;
  assert.equal(map.get(last).start, rendered.lastIndexOf("句"));
  assert.equal(hit(last.sentence), "再读这句。");
});

test("mobile word events may span several clips, and spoken English comparisons must not skip ahead", () => {
  const article = prepare("Read >100 req/s with more than one test. Then continue.");
  const align = alignWords(article, 0, 0);
  const events = words => words.split(" ").map((text, i) => ({ text, start: i, duration: 0.8 }));
  const first = align(events("Read more than 100 requests per second with"));
  assert.equal(timedWord(first, 3.2).key, "100");
  assert.equal(timedWord(first, 7.1).key, "with");
  const nextClip = align(events("more than one test Then continue"));
  assert.equal(timedWord(nextClip, 0.3).key, "more");
  assert.equal(timedWord(nextClip, 4.2).key, "then");
});

test("long untimed passages page through a narrow caption without truncating the active word", () => {
  const a = prepare("开头。" + "春天的早晨，沿河边散步，".repeat(12) + "最后一个字。\nDr. Miller’s boat sails. The trip continues.");
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const word = estimatedWord(a, i / 300);
    const text = a.passages[word.passage].text;
    const page = captionSpan(text, word, 16);
    assert.ok(page.start <= word.start && page.end >= word.end);
    assert.ok(page.end - page.start < 42);
    seen.add(text.slice(word.start, word.end));
  }
  for (const token of ["开", "晨", "字", "Miller’s", "continues"]) assert.ok(seen.has(token));
});

test("a pinned chat tracks long playback, returns from a hidden window and respects manual reading", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const Module = require("node:module");
  const load = Module._load;
  const path = require.resolve("../.test-build/client/web.js");
  t.mock.method(Module, "_load", function (request, ...args) {
    return request === "react-native" ? { Platform: { OS: "web" } } : load.call(this, request, ...args);
  });
  delete require.cache[path];
  const { followWebReply } = require(path);
  const markers = new Map([["other-plugin", new Set()]]);
  const row = { closest: () => null };
  const nodes = ["第一", "句。", "第二句。", "第三句。", "第四句。", "第五句。"].map(data => ({ data, parentElement: row }));
  const positions = [260, 260, 378, 528, 730, 1190];
  let offset = 1000, intent = false, pinned = true, cancelGlide = false;
  const scroll = Object.assign(new EventTarget(), {
    clientHeight: 500, scrollHeight: 1500, scrollTop: offset,
    getBoundingClientRect: () => ({ top: 0 }),
    scrollTo({ top, behavior }) {
      if (cancelGlide && behavior === "smooth") return;
      this.scrollTop = top;
      this.dispatchEvent(new Event("scroll"));
    },
  });
  const root = { closest: () => scroll };
  const container = { querySelector: () => root };
  scroll.addEventListener("wheel", e => { intent = e.deltaY < 0; });
  scroll.addEventListener("scroll", () => {
    if (intent && scroll.scrollTop < offset) pinned = false;
    offset = scroll.scrollTop;
  });
  let resize;
  const globals = {
    document: Object.assign(new EventTarget(), {
      head: { appendChild() {} }, createElement: () => ({ remove() {} }),
      createTreeWalker: () => {
        const iter = nodes.values();
        return { nextNode: () => iter.next().value };
      },
      createRange: () => ({
        setStart(node, i) { this.first = node; this.i = i; },
        setEnd(node, i) { this.last = node; this.j = i; },
        getBoundingClientRect() {
          const top = positions[nodes.indexOf(this.first)] - scroll.scrollTop;
          return { height: 20, top, bottom: top + 20 };
        },
      }),
    }),
    CSS: { highlights: markers }, Highlight: class extends Set {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { constructor(cb) { resize = cb; } observe() {} disconnect() { resize = undefined; } },
    WheelEvent: class extends Event { constructor(type, options) { super(type); this.deltaY = options.deltaY; } },
    window: Object.assign(new EventTarget(), { matchMedia: () => ({ matches: !cancelGlide }) }),
    requestAnimationFrame: callback => setTimeout(callback, 16),
    cancelAnimationFrame: timer => clearTimeout(timer),
  };
  for (const [k, v] of Object.entries(globals)) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
    t.after(() => { if (prev) Object.defineProperty(globalThis, k, prev); else delete globalThis[k]; });
  }
  t.after(() => { delete require.cache[path]; });
  const { host, saved } = fakeHost();
  saved.set(answer.id, { ...initialBookmark, voice: "ava" });
  const original = host.rpc;
  host.rpc = (contract, input) => contract === progressRpc ? original(contract, input)
    : Promise.resolve([{ base64: "spoken", seconds: 20, mimeType: "audio/mpeg" }]);
  let position = 0;
  const p = new Player(host, () => {
    const { promise, resolve } = Promise.withResolvers();
    return { done: promise, position: () => position, stop: resolve };
  });
  t.after(p.close);
  await p.select({ ...answer, text: nodes.map(n => n.data).join("") });
  await next();
  function advance(to) {
    position = to;
    t.mock.timers.tick(160);
  }
  const cleanup = followWebReply(container, p.snapshot().article, p, { accent: "green", accentForeground: "white" });
  if (pinned) scroll.scrollTop = 1000; // Caption changes ordinarily re-pin the Paseo viewport.
  assert.ok(scroll.scrollTop < 260);
  assert.ok(!p.snapshot().detached);
  const mark = kind => [...Array.from(markers).find(([id]) => id.endsWith(kind))[1]][0];
  assert.equal(mark("-sentence").first, nodes[0]);
  assert.equal(mark("-sentence").last, nodes[1]);
  assert.equal(mark("-word").j, 1);
  const firstTop = scroll.scrollTop;
  scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 1 }));
  scroll.scrollTop++;
  scroll.dispatchEvent(new Event("scroll"));
  t.mock.timers.tick(600);
  assert.ok(!p.snapshot().detached, "a one-pixel nudge must not disable the rest of the book");
  advance(4.2);
  assert.equal(mark("-word").first, nodes[2]);
  assert.ok(scroll.scrollTop === firstTop + 1, "no movement while the line is still comfortable");
  scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 250 }));
  scroll.scrollTop = 340;
  scroll.dispatchEvent(new Event("scroll"));
  t.mock.timers.tick(680);
  assert.ok(p.snapshot().detached, "scrolling ahead gives the user control");
  advance(8.2);
  assert.equal(scroll.scrollTop, 340);
  assert.ok(!p.snapshot().detached, "resume without a jump when speech catches up to the visible text");
  p.seek(0, true);
  await next();
  advance(0);
  cancelGlide = true;
  advance(8.2);
  t.mock.timers.tick(800);
  cancelGlide = false;
  assert.ok(scroll.scrollTop > firstTop + 80, "advance before the line hits the bottom of the screen");
  const mid = scroll.scrollTop;
  advance(9.3);
  assert.equal(scroll.scrollTop, mid, "a word change on the same line must not scroll");
  scroll.clientHeight = 0;
  advance(16.3);
  scroll.clientHeight = 500;
  document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(50);
  assert.ok(scroll.scrollTop > 850, "restore the current line even without a new word notification");
  scroll.clientHeight = 210;
  resize();
  t.mock.timers.tick(50);
  assert.ok(positions[5] - scroll.scrollTop < 150, "a shorter viewport keeps space after the current line");
  scroll.clientHeight = 500;
  // Chrome can apply the compositor scroll before the passive wheel listener.
  scroll.scrollTop = 200;
  scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
  scroll.dispatchEvent(new Event("scroll"));
  advance(18.2);
  t.mock.timers.tick(3500);
  assert.ok(p.snapshot().detached);
  assert.equal(scroll.scrollTop, 200, "do not fight somebody reading another paragraph");
  const fraction = p.snapshot().fraction;
  assert.ok(p.reveal());
  assert.ok(scroll.scrollTop > 850);
  assert.equal(p.snapshot().fraction, fraction);
  scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -700 }));
  scroll.scrollTop = 100;
  scroll.dispatchEvent(new Event("scroll"));
  t.mock.timers.tick(750);
  assert.ok(p.snapshot().detached);
  p.pause();
  assert.equal(scroll.scrollTop, 100);
  p.toggle();
  await next();
  advance(18.3);
  assert.ok(!p.snapshot().detached && scroll.scrollTop > 850, "resuming narration follows even within the same word");
  cleanup();
  assert.equal(resize, undefined);
  scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
  assert.equal(p.snapshot().detached, false);
  assert.deepEqual([...markers.keys()], ["other-plugin"]);
});

test("legacy voice IDs migrate seamlessly and Google HD voices normalize cleanly", () => {
  assert.equal(normalizeVoice("aoede"), "aoede");
  assert.equal(normalizeVoice("sulafat"), "sulafat");
  assert.equal(normalizeVoice("leda"), "leda");
  assert.equal(normalizeVoice("umbriel"), "umbriel");
  assert.equal(normalizeVoice("gacrux"), "aoede");
  assert.equal(normalizeVoice("fast"), "ava");
  assert.equal(normalizeVoice("soft"), "emma");
  assert.equal(normalizeVoice("male"), "andrew");
  assert.equal(normalizeVoice("xiaoxiao"), "ava");
  assert.equal(normalizeVoice("xiaoyi"), "emma");
  assert.equal(normalizeVoice("yunxi"), "andrew");
  assert.equal(normalizeVoice("yunjian"), "brian");
  assert.equal(normalizeVoice("brian"), "brian");
  assert.equal(normalizeVoice("local"), "local");
  assert.equal(normalizeVoice("unknown"), "ava");
});

test("pausing during synthesis rejects late audio; a paused seek resumes inside the selected passage", async () => {
  const { host, plays, saved } = fakeHost();
  const pending = Promise.withResolvers();
  const original = host.rpc;
  host.rpc = (c, i) => i.text === "First paragraph." ? pending.promise : original(c, i);
  const p = new Player(host);
  await p.select(answer);
  p.pause();
  p.seek(0.9, false);
  pending.resolve(clips);
  await next();
  assert.equal(plays.length, 0);
  assert.equal(p.snapshot().phase, "paused");
  assert.equal(saved.get("a").fraction, 0.9);
  p.toggle();
  await next();
  assert.equal(plays[0].base64, "two");
  assert.equal(plays[0].mimeType, "audio/mpeg");
  plays[0].resolve();
  await next();
  assert.equal(p.snapshot().phase, "done");
  assert.equal(saved.get("a").fraction, 0);
  p.close();
});

test("rapid seeks and switching conversations never queue stale native audio", async () => {
  const { host, plays, saved } = fakeHost();
  const p = new Player(host);
  await p.select(answer);
  await next();
  p.seek(0.3, true);
  await next();
  p.seek(0.7, true);
  await next();
  await p.select({ ...answer, id: "b", agent: "two", text: "New reply." });
  await next();
  assert.equal(plays.length, 1);
  plays[0].resolve();
  await next();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].base64, "one");
  assert.equal(p.snapshot().agent, "two");
  assert.equal(saved.get("a").fraction, 0.7);
  p.close();
  plays[1].resolve();
  await next();
  assert.equal(plays.length, 2);
});

test("desktop resumes at saved offset, releases old playback, and recovers from a speech error", async () => {
  const { host, saved } = fakeHost();
  saved.set("a", { ...initialBookmark, fraction: 0.6 });
  const output = [];
  let stopped = 0;
  let fail = true;
  const original = host.rpc;
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    if (fail) return Promise.reject(new Error("Host offline"));
    return Promise.resolve([{ base64: i.text, seconds: 10, mimeType: "audio/mpeg" }]);
  };
  const p = new Player(host, (clip, offset) => {
    const { promise, resolve } = Promise.withResolvers();
    output.push([clip.base64, Math.round(offset), clip.mimeType]);
    return { done: promise, position: () => offset, stop() { stopped++; resolve(); } };
  });
  await p.select(answer);
  await next();
  assert.equal(p.snapshot().error, "Host offline");
  fail = false;
  p.toggle();
  await next();
  assert.equal(output[0][0], "Third paragraph.");
  assert.equal(output[0][2], "audio/mpeg");
  p.seek(0.26, true);
  await next();
  assert.equal(stopped, 1);
  assert.equal(output[1][0], "Second paragraph.");
  assert.equal(output[1][2], "audio/mpeg");
  p.close();
  assert.equal(stopped, 2);
});

test("fallback clips surface custom fallbackReason or offline warning while continuing playback", async () => {
  const { host, plays } = fakeHost();
  const original = host.rpc;
  host.rpc = (c, i) => c === progressRpc
    ? original(c, i)
    : Promise.resolve([{
        base64: "wavdata",
        seconds: 1,
        mimeType: "audio/wav",
        fallback: true,
        fallbackReason: "Add a Google Cloud or Gemini API key in Settings → Plugins → Read Aloud.",
      }]);
  const p = new Player(host);
  await p.select({ id: "fb", agent: "one", text: "Offline fallback test." });
  await next();
  assert.equal(plays.length, 1);
  assert.equal(plays[0].mimeType, "audio/wav");
  assert.match(p.snapshot().warning || "", /Settings → Plugins → Read Aloud/);
  plays[0].resolve();
  await next();
  assert.equal(p.snapshot().phase, "done");
  p.close();
});

test("speed presets cover 1.5x/2x/2.5x/3x, live desktop speed switch needs zero re-synthesis, and hover prewarm hits cache", async () => {
  for (const s of [1.5, 2, 2.5, 3]) assert.ok(speeds.includes(s));
  assert.equal(normalizeSpeed(1.75), 1.5);
  assert.equal(normalizeSpeed(2.5), 2.5);
  assert.equal(normalizeSpeed(3), 3);

  const { host, saved } = fakeHost();
  const speakCalls = [];
  const original = host.rpc;
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    speakCalls.push(i);
    return Promise.resolve([{ base64: i.text, seconds: 5, mimeType: "audio/mpeg" }]);
  };
  let stopped = 0;
  const appliedSpeeds = [];
  const p = new Player(host, (clip, _offset, speed) => {
    const { promise, resolve } = Promise.withResolvers();
    appliedSpeeds.push(speed);
    return {
      done: promise,
      position: () => 0,
      setSpeed(nextSpeed) { appliedSpeeds.push(nextSpeed); },
      stop() { stopped++; resolve(); },
    };
  });

  const reply = { id: "fast-start", agent: "one", text: "First passage starts immediately." };
  // The default free Edge voice prewarms once without starting playback.
  p.prewarm(reply);
  await next();
  assert.equal(speakCalls.length, 1);
  assert.equal(speakCalls[0].voice, "ava");
  assert.equal(appliedSpeeds.length, 0);

  // Clicking Play reuses the prewarmed passage 0 without calling speakRpc again.
  await p.select(reply);
  await next();
  assert.equal(speakCalls.length, 1);
  assert.deepEqual(appliedSpeeds, [1]);

  // Live speed switches to 1.5x, 2x, 2.5x, 3x happen in-place with ZERO stops and ZERO re-synthesis!
  p.configure({ speed: 1.5 });
  p.configure({ speed: 2.5 });
  p.configure({ speed: 3 });
  assert.equal(stopped, 0);
  assert.equal(speakCalls.length, 1);
  assert.deepEqual(appliedSpeeds, [1, 1.5, 2.5, 3]);
  assert.equal(p.snapshot().speed, 3);

  // Switching to metered Google HD voice ("aoede") disables hover prewarm to protect API quota!
  p.configure({ voice: "aoede" });
  p.close();
  const reply2 = { id: "fast-start-google", agent: "one", text: "Google HD skips hover prewarm." };
  saved.set(reply2.id, { fraction: 0, voice: "aoede", speed: 1 });
  const callsBefore = speakCalls.length;
  p.prewarm(reply2);
  await next();
  assert.equal(speakCalls.length, callsBefore);
  await p.select(reply2);
  await next();
  assert.equal(speakCalls.length, callsBefore + 1);
  p.close();
});

test("skip jumps by 15s of listening time scaled by playback speed, clamps bounds, and stays silent when paused or done", async () => {
  assert.equal(skipSeconds, 15);
  const { host, saved } = fakeHost();
  const longText = Array.from({ length: 16 }, (_, i) =>
    `Paragraph ${i + 1}: This is a longer audiobook section designed to test fifteen-second skip accuracy across playback speeds and ensure total estimated duration exceeds two minutes.`
  ).join("\n");
  const starts = [];
  let stopped = 0;
  const original = host.rpc;
  host.rpc = (c, i) => c === progressRpc
    ? original(c, i)
    : Promise.resolve([{ base64: i.text, seconds: 10, mimeType: "audio/mpeg" }]);
  const p = new Player(host, (clip, offset, speed) => {
    const { promise, resolve } = Promise.withResolvers();
    starts.push({ text: clip.base64, offset, speed });
    return {
      done: promise,
      position: () => offset,
      setSpeed() {},
      stop() { stopped++; resolve(); },
    };
  });

  await p.select({ id: "skip-test", agent: "one", text: longText });
  await next();
  const total1x = p.snapshot().article.seconds;
  assert.ok(total1x > 100, `expected >100s article, got ${total1x}`);
  const displayed = () => p.snapshot().fraction * total1x / p.snapshot().speed;

  // Forward 15s twice rapidly at 1x -> displayed time jumps to exact 30s and keeps playing.
  p.skip(skipSeconds);
  p.skip(skipSeconds);
  await next();
  assert.ok(Math.abs(displayed() - 30) < 1e-6);
  assert.equal(p.snapshot().phase, "playing");

  // Back 15s at 1x -> exact 15s.
  p.skip(-skipSeconds);
  await next();
  assert.ok(Math.abs(displayed() - 15) < 1e-6);
  assert.equal(p.snapshot().phase, "playing");

  // At 2x speed, +15s shifts displayed listening time by exact +15s (= +30s in 1x timeline).
  p.configure({ speed: 2 });
  const before2x = displayed();
  p.skip(skipSeconds);
  await next();
  assert.ok(Math.abs((displayed() - before2x) - 15) < 1e-6);
  assert.equal(p.snapshot().phase, "playing");

  // Rewinding past 0 while playing clamps cleanly to 0 and keeps playing.
  p.skip(-999);
  await next();
  assert.equal(p.snapshot().fraction, 0);
  assert.equal(p.snapshot().phase, "playing");

  // Skipping while paused moves position & saves bookmark without starting audio.
  p.pause();
  const startsBeforePauseSkip = starts.length;
  p.skip(skipSeconds);
  await next();
  assert.equal(starts.length, startsBeforePauseSkip);
  assert.equal(p.snapshot().phase, "paused");
  assert.ok(Math.abs(displayed() - 15) < 1e-6);
  assert.ok(Math.abs(saved.get("skip-test").fraction - p.snapshot().fraction) < 1e-6);

  // Fast-forwarding past end lands on done (fraction 1) and persists 0 for next open.
  p.skip(9999);
  await next();
  assert.equal(p.snapshot().fraction, 1);
  assert.equal(p.snapshot().phase, "done");
  assert.equal(saved.get("skip-test").fraction, 0);

  // Rewinding from done steps back 15s into paused state without unexpectedly playing audio.
  p.skip(-skipSeconds);
  await next();
  assert.equal(starts.length, startsBeforePauseSkip);
  assert.equal(p.snapshot().phase, "paused");
  const expectedFromEnd = (total1x / 2) - 15;
  assert.ok(Math.abs(displayed() - expectedFromEnd) < 1e-6);
  assert.ok(stopped > 0);
  p.close();
});

test("cross-agent playback hides idle pill, stays visible while playing, and is stoppable from any pill, popup, or global sidebar", async () => {
  assert.equal(pillPresentation(null, "agent-b"), null);
  assert.equal(sidebarPresentation(null), null);
  assert.equal(initialPopupMode(null, "agent-b"), "history");

  const { host } = fakeHost();
  let stopAllCount = 0;
  let clipStopped = 0;
  const p = new Player(
    host,
    () => {
      const { promise, resolve } = Promise.withResolvers();
      return { done: promise, position: () => 0.4, stop() { clipStopped++; resolve(); } };
    },
    () => { stopAllCount++; },
  );

  await p.select({ id: "book-1", agent: "agent-a", text: "First longer section.\nSecond longer section.\nThird longer section." });
  await next();
  const playing = p.snapshot();
  assert.equal(playing.phase, "playing");

  // Viewing from ANOTHER agent B must show active playback status and open directly to player!
  const otherPill = pillPresentation(playing, "agent-b");
  assert.ok(otherPill);
  assert.equal(otherPill.icon, "Volume2");
  assert.equal(otherPill.active, true);
  assert.match(otherPill.label, /^Playing \d+%$/);
  assert.equal(initialPopupMode(playing, "agent-b"), "player");

  // Global sidebar row appears while playing.
  const bar = sidebarPresentation(playing);
  assert.ok(bar);
  assert.equal(bar.icon, "Volume2");
  assert.equal(bar.running, true);
  assert.match(bar.label, /^Reading · \d+%$/);

  // Pausing hides the pill on unrelated agent-b while keeping it on agent-a and in the global sidebar.
  p.pause();
  const paused = p.snapshot();
  assert.equal(pillPresentation(paused, "agent-b"), null);
  const pausedHere = pillPresentation(paused, "agent-a");
  assert.ok(pausedHere);
  assert.equal(pausedHere.active, false);
  assert.match(pausedHere.label, /^Read Aloud \d+%$/);
  assert.equal(initialPopupMode(paused, "agent-b"), "history");
  assert.equal(initialPopupMode(paused, "agent-a"), "player");
  assert.equal(sidebarPresentation(paused).running, false);
  assert.match(sidebarPresentation(paused).label, /^Paused · \d+%$/);

  // Closing from global sidebar/command stops everything and hides both pill and sidebar row.
  const stopAllBeforeClose = stopAllCount;
  p.close();
  assert.equal(p.snapshot(), null);
  assert.equal(pillPresentation(p.snapshot(), "agent-a"), null);
  assert.equal(sidebarPresentation(p.snapshot()), null);
  assert.ok(clipStopped >= 1);
  assert.ok(stopAllCount > stopAllBeforeClose);

  // Deep link builds valid Paseo internal route and rejects blank IDs.
  assert.equal(agentDeepLink("srv_abc", "agent-a"), "paseo://h/srv_abc/agent/agent-a");
  assert.equal(agentDeepLink("srv/1", "ag 2"), "paseo://h/srv%2F1/agent/ag%202");
  assert.equal(agentDeepLink("", "agent-a"), null);
  assert.equal(agentDeepLink("srv_abc", "  "), null);
});

test("rendered reply keeps testID=assistant-message around Markdown for quote plugins and native copy", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "index.client.tsx"), "utf8");
  assert.match(src, /<View\s+testID="assistant-message">\s*<Markdown>\{text\}<\/Markdown>\s*<\/View>/);
});

test("native seeking uses the host's horizontal gesture, follows the finger, and commits only on release", () => {
  const Module = require("node:module");
  const load = Module._load;
  const react = require("react");
  const path = require.resolve("../.test-build/client/controls.js");
  const previews = [];
  const seeks = [];
  const reading = { ...initialBookmark, id: "touch", phase: "playing", fraction: 0.5, article: prepare(answer.text) };
  const player = {
    snapshot: () => reading,
    pause: () => { reading.phase = "paused"; },
    seek: (at, resume) => seeks.push([at, resume]),
  };
  const nodes = [];
  function mount(el) {
    if (Array.isArray(el)) return el.forEach(mount);
    if (!el?.props) return;
    if (typeof el.type === "function") return mount(el.type(el.props));
    nodes.push(el);
    mount(el.props.children);
  }
  Module._load = (request, ...args) => {
    if (request === "react") return {
      ...react, useRef: current => ({ current }),
      useState: init => [init, v => { if (typeof v === "number") previews.push(v); }],
    };
    if (request === "react-native") return { View: "View", Text: "Text", Pressable: "Pressable", Platform: { OS: "ios" } };
    if (request === "@getpaseo/plugin/client/ui") return { ScrollView: "HostScrollView", Icon: "Icon" };
    return load(request, ...args);
  };
  try {
    delete require.cache[path];
    const { Controls } = require(path);
    mount(Controls({ theme: { colors: {} }, player, reading }));
    const bar = nodes.find(n => n.props.accessibilityRole === "adjustable").props;
    bar.onLayout({ nativeEvent: { layout: { width: 300 } } });
    const surface = nodes.find(n => n.type === "HostScrollView" && n.props.horizontal && n.props.scrollEnabled !== false);
    assert.ok(surface, "the iOS and Android panel gestures must yield to the seek surface");
    const events = surface.props;
    const touch = x => ({ nativeEvent: { locationX: x, pageX: x - 300 + 45 } });
    const scroll = x => ({ nativeEvent: { contentOffset: { x }, layoutMeasurement: { width: 300 } } });
    const hit = events.children.props;
    events.onScroll(scroll(300));
    hit.onTouchStart(touch(450));
    events.onScrollBeginDrag(scroll(300));
    events.onScroll(scroll(210));
    assert.equal(previews.at(-1), 0.8);
    events.onScroll(scroll(390));
    assert.equal(previews.at(-1), 0.2);
    assert.equal(seeks.length, 0);
    events.onScrollEndDrag(scroll(420));
    events.onScroll(scroll(450));
    assert.deepEqual(seeks, [[0.1, true]]);
    events.onScroll(scroll(300));
    hit.onTouchStart(touch(375));
    hit.onPress(touch(375));
    assert.deepEqual(seeks.at(-1), [0.25, false]);
    hit.onTouchStart(touch(450));
    events.onScrollBeginDrag(scroll(300));
    events.onScrollEndDrag(scroll(90));
    assert.deepEqual(seeks.at(-1), [1, false]);
  } finally {
    Module._load = load;
    delete require.cache[path];
  }
});

test("webOutput enforces single active audio element and clears src/load on stopAllWebAudio", async () => {
  const Module = require("node:module");
  const origLoad = Module._load;
  const instances = [];
  let revoked = 0;
  class FakeAudio {
    constructor() {
      this.src = "";
      this.preload = "";
      this.readyState = 1;
      this.currentTime = 0;
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.onended = null;
      this.onerror = null;
      this.onloadedmetadata = null;
      this.paused = false;
      this.loaded = 0;
      this.playCalls = 0;
      instances.push(this);
    }
    play() {
      this.playCalls++;
      return new Promise((_, reject) => { this._rejectPlay = reject; });
    }
    pause() {
      this.paused = true;
      this._rejectPlay?.(new Error("AbortError"));
    }
    load() {
      this.loaded++;
    }
  }
  globalThis.window = {
    Audio: FakeAudio,
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: {
      createObjectURL: () => `blob:fake-${instances.length}`,
      revokeObjectURL: () => { revoked++; },
    },
  };
  Module._load = function (request, parent, isMain) {
    if (request === "react-native") return { Platform: { OS: "web" } };
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve("../.test-build/client/web.js")];
    const { webOutput, stopAllWebAudio } = require("../.test-build/client/web.js");
    const out = webOutput();
    assert.equal(typeof out, "function");

    const clip1 = out({ base64: Buffer.from("abc").toString("base64"), seconds: 5, mimeType: "audio/mpeg" }, 0, 1);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].playCalls, 1);

    // Starting clip2 automatically tears down clip1 even if caller forgot to stop clip1!
    const clip2 = out({ base64: Buffer.from("def").toString("base64"), seconds: 5, mimeType: "audio/mpeg" }, 0, 1.5);
    await clip1.done;
    assert.equal(instances[0].paused, true);
    assert.equal(instances[0].src, "");
    assert.equal(instances[0].loaded, 1);
    assert.equal(instances.length, 2);

    // Global emergency stopAllWebAudio silences clip2 cleanly without throwing AbortError.
    stopAllWebAudio();
    await clip2.done;
    assert.equal(instances[1].paused, true);
    assert.equal(instances[1].src, "");
    assert.equal(instances[1].loaded, 1);
    assert.equal(revoked, 2);
  } finally {
    Module._load = origLoad;
    delete globalThis.window;
  }
});

test("Player deep-prefetches 5 passages ahead for Edge, 1 ahead for Google HD, and prepareWebClip reuses pre-decoded Audio element", async () => {
  const { host, saved } = fakeHost();
  saved.set("deep-prefetch-google", { voice: "aoede", speed: 1, fraction: 0 });
  saved.set("deep-prefetch-edge", { voice: "ava", speed: 1, fraction: 0 });
  const requested = [];
  const original = host.rpc;
  const prepared = [];
  const p = new Player(
    host,
    () => {
      const { promise, resolve } = Promise.withResolvers();
      return { done: promise, position: () => 0, stop() { resolve(); } };
    },
    undefined,
    (clip) => prepared.push(clip.base64),
  );
  const lines = Array.from({ length: 8 }, (_, i) => `Line ${i + 1} content.`).join("\n");
  // Google HD voice (aoede) starts with passage 0 alone, locks model, then prefetches 1 merged batch (lines 2..6)!
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    requested.push(i);
    return Promise.resolve([{
      base64: Buffer.from(i.text).toString("base64"),
      seconds: 4,
      mimeType: "audio/mpeg",
      model: i.voice === "aoede" ? "gemini-3.1-flash-tts-preview" : undefined,
    }]);
  };
  await p.select({ id: "deep-prefetch-google", agent: "one", text: lines });
  await next();
  await next();
  const googleInputs = requested.filter(i => i.voice === "aoede");
  assert.equal(googleInputs.length, 2);
  assert.equal(googleInputs[0].text, "Line 1 content.");
  assert.match(googleInputs[1].text, /Line 2 content\..*Line 6 content\./);
  assert.equal(googleInputs[1].preferredModel, "gemini-3.1-flash-tts-preview");
  assert.equal(googleInputs[0].docLang, "en");
  p.close();

  // Verify buildSpeechBatches never crosses chapter boundaries and detectArticleLang locks Chinese replies with English snippets to "zh".
  const mixedDoc = prepare("## 第一章\n你好世界。\nPlaying 10% Gemini TTS.\n第二句内容。\n## 第二章\n新章节开始。");
  assert.equal(detectArticleLang(mixedDoc), "zh");
  const batches = buildSpeechBatches(mixedDoc, 0, true);
  assert.equal(batches[0].text, "第一章");
  assert.ok(batches.some((b) => b.text.includes("你好世界") && !b.text.includes("第二章")));

  // Free Edge voice (ava) prefetches 5 passages ahead (passage 0 + next 5 = 6).
  requested.length = 0;
  prepared.length = 0;
  await p.select({ id: "deep-prefetch-edge", agent: "one", text: lines });
  await next();
  await next();
  assert.equal(requested.filter(i => i.voice === "ava").length, 6);
  assert.ok(prepared.includes(Buffer.from("Line 2 content.").toString("base64")));
  p.close();

  // Verify prepareWebClip reuses the pre-buffered Audio element instead of constructing a new one.
  const Module = require("node:module");
  const origLoad = Module._load;
  const instances = [];
  let revoked = 0;
  class FakeAudio {
    constructor() {
      this.src = ""; this.preload = ""; this.readyState = 1; this.currentTime = 0;
      this.playbackRate = 1; this.defaultPlaybackRate = 1;
      this.onended = null; this.onerror = null; this.onloadedmetadata = null;
      this.paused = false; this.loaded = 0; this.playCalls = 0;
      instances.push(this);
    }
    play() { this.playCalls++; return new Promise((_, reject) => { this._rejectPlay = reject; }); }
    pause() { this.paused = true; this._rejectPlay?.(new Error("AbortError")); }
    load() { this.loaded++; }
  }
  globalThis.window = {
    Audio: FakeAudio,
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: { createObjectURL: () => `blob:pre-${instances.length}`, revokeObjectURL: () => { revoked++; } },
  };
  Module._load = (req, parent, isMain) => req === "react-native" ? { Platform: { OS: "web" } } : origLoad.call(Module, req, parent, isMain);
  try {
    delete require.cache[require.resolve("../.test-build/client/web.js")];
    const { webOutput, prepareWebClip, stopAllWebAudio } = require("../.test-build/client/web.js");
    const out = webOutput();
    const nextClip = { base64: Buffer.from("next-line").toString("base64"), seconds: 4, mimeType: "audio/mpeg" };
    prepareWebClip(nextClip);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].preload, "auto");
    assert.equal(instances[0].playCalls, 0);

    // Playing nextClip reuses the already-decoded instance[0] (still only 1 Audio instance!).
    const playing = out(nextClip, 0, 1.5);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].playCalls, 1);
    assert.equal(instances[0].playbackRate, 1.5);

    stopAllWebAudio();
    await playing.done;
    assert.equal(revoked, 1);

    const wav = n => ({ base64: Buffer.concat([Buffer.alloc(40), Buffer.of(n), Buffer.alloc(40)]).toString("base64"), seconds: 1, mimeType: "audio/wav" });
    const first = wav(1), second = wav(2);
    prepareWebClip(first);
    prepareWebClip(second);
    const different = out(second, 0, 1);
    assert.equal(instances[1].playCalls, 0, "equal length WAVs can share headers and silent tails, not content");
    assert.equal(instances[2].playCalls, 1);
    stopAllWebAudio();
    await different.done;
  } finally {
    Module._load = origLoad;
    delete globalThis.window;
  }
});

test("English markdown preserves comparisons (<5ms / >100), abbreviations, curly apostrophes, and multi-sentence prosody", () => {
  const md = [
    "Good afternoon! Dr. Miller noted that U.S. markets don’t react well when latency isn’t under <5ms or >100 req/s (e.g. during peak traffic).",
    "Real <b>HTML tags</b> and <br/> still vanish, while “quoted sentences.” stay intact with natural flow.",
  ].join(" ");
  const article = prepare(md);
  const joined = article.passages.map((p) => p.text).join(" ");
  // Comparisons must NOT be swallowed by HTML stripping.
  assert.match(joined, /under <5ms or >100 req\/s/);
  // Real HTML tags must still be removed.
  assert.doesNotMatch(joined, /<b>|<\/b>|<br\/>/);
  // Abbreviations, curly apostrophes, and closing quotes stay intact without garbled splits.
  assert.match(joined, /Dr\. Miller/);
  assert.match(joined, /don’t/);
  assert.match(joined, /“quoted sentences\.”/);
  // Multi-sentence English paragraph (~240 chars) stays as one smooth passage for natural intonation.
  assert.equal(article.passages.length, 1);
});

test("Python speech worker routes native Conversation en-US voices, handles mixed text, fixes mobile splitting, and normalizes Kokoro English", () => {
  const { execFileSync } = require("node:child_process");
  const { worker } = require("../.test-build/server/worker.js");
  const py = process.platform === "win32" ? "python.exe" : "python3";
  // Load only the pure functions from worker without running asyncio.run(main()).
  const workerLib = worker.replace(/\nasyncio\.run\(main\(\)\)\s*$/, "\n");
  const probe = [
    workerLib,
    `import json`,
    `results = {`,
    `  "en_ava": resolve_edge_voices("ava", "Good afternoon! How does the pacing feel today?"),`,
    `  "en_andrew": resolve_edge_voices("andrew", "Warm native American voice check."),`,
    `  "en_emma": resolve_edge_voices("emma", "Clear conversational American English."),`,
    `  "en_brian": resolve_edge_voices("brian", "Approachable and casual tone."),`,
    `  "en_mixed": resolve_edge_voices("ava", "This entire paragraph is written in natural English, except for one tiny tag (朗读) in the middle."),`,
    `  "zh_short": resolve_edge_voices("ava", "测试 API latency 问题"),`,
    `  "zh_full": resolve_edge_voices("andrew", "今天我们来测试语音朗读效果。"),`,
    `  "mobile_en": split_mobile_phrases("Good afternoon! Dr. Miller noted that U.S. markets don't react well when API latency exceeds 5ms, e.g. during busy trading hours, so smooth phrasing really matters."),`,
    `  "mobile_zh": split_mobile_phrases("今天我们来测试手机端长句子的朗读分段效果，确保不会触发正则表达式异常，也不会意外退回到本地离线中文模型。"),`,
    `  "speech_norm": prepare_speech_text("Latency under <5ms or >100 req/s -- plus <10ms at 1.5× speed!", "en"),`,
    `  "kokoro_norm": normalize_english_for_kokoro("In 2026, Dr. Miller saw 99.8% uptime and $4.25 million across U.S. API servers at 1.5× speed."),`,
    `  "pcm_wav_dur": round(wav_from_pcm_or_wav(bytes(48000), "audio/L16;codec=pcm;rate=24000")[1], 3),`,
    `  "zh_doc_en_bullet": resolve_edge_voices("ava", "Playing 25% Gemini TTS", "zh"),`,
    `  "retry_sec": parse_retry_delay_seconds('{"retryDelay": "10044s"}'),`,
    `}`,
    `print(json.dumps(results, ensure_ascii=False))`,
  ].join("\n");
  const out = execFileSync(py, ["-I", "-u", "-X", "utf8", "-", "."], { input: probe, encoding: "utf8" });
  const r = JSON.parse(out.trim());

  assert.deepEqual(r.en_ava, ["en-US-AvaNeural", null]);
  assert.deepEqual(r.en_andrew, ["en-US-AndrewNeural", null]);
  assert.deepEqual(r.en_emma, ["en-US-EmmaNeural", null]);
  assert.deepEqual(r.en_brian, ["en-US-BrianNeural", null]);
  assert.deepEqual(r.en_mixed, ["en-US-AvaMultilingualNeural", "en-US-AvaNeural"]);
  assert.deepEqual(r.zh_short, ["zh-CN-XiaoxiaoNeural", null]);
  assert.deepEqual(r.zh_full, ["zh-CN-YunxiNeural", null]);

  assert.ok(Array.isArray(r.mobile_en) && r.mobile_en.length >= 2);
  assert.ok(!r.mobile_en.some((p) => /\bDr\.$|\bU\.S\.$|\be\.g\.$/.test(p)));
  assert.ok(Array.isArray(r.mobile_zh) && r.mobile_zh.length >= 2);

  assert.equal(r.speech_norm, "Latency under 5ms or more than 100 requests per second — plus less than 10ms at 1.5x speed!");
  assert.match(r.kokoro_norm, /twenty twenty six/);
  assert.match(r.kokoro_norm, /Doctor Miller/);
  assert.match(r.kokoro_norm, /ninety nine point eight percent/);
  assert.match(r.kokoro_norm, /four point two five million dollars/);
  assert.match(r.kokoro_norm, /u s/);
  assert.match(r.kokoro_norm, /a p i/);
  assert.match(r.kokoro_norm, /one point five x/);
  assert.equal(r.pcm_wav_dur, 1.0);
  assert.deepEqual(r.zh_doc_en_bullet, ["zh-CN-XiaoxiaoNeural", null]);
  assert.equal(r.retry_sec, 10044);
});

test("Edge keeps word timing in seconds through synthesis and the audio contract", () => {
  const { execFileSync } = require("node:child_process");
  const { worker } = require("../.test-build/server/worker.js");
  const probe = worker.replace(/\nasyncio\.run\(main\(\)\)\s*$/, "\n") + String.raw`
class Stub:
    class Communicate:
        def __init__(self, text, **kwargs):
            assert kwargs["boundary"] == "WordBoundary"
        async def stream(self):
            yield {"type": "WordBoundary", "text": "今天", "offset": 1000000, "duration": 3500000}
            yield {"type": "audio", "data": b"chunk"}
edge_tts = Stub
edge_timing = {"boundary":"WordBoundary"}
mp3_duration_seconds = lambda _: 1
print(json.dumps([asyncio.run(_edge_stream_once("今天", "voice", "+0%", None))]))
`;
  const payload = execFileSync(process.platform === "win32" ? "python.exe" : "python3",
    ["-I", "-u", "-X", "utf8", "-", "."], { input: probe, encoding: "utf8" });
  const [clip] = audio.parse(JSON.parse(payload));
  assert.deepEqual(clip.words, [{ text: "今天", start: 0.1, duration: 0.35 }]);
  assert.equal(Buffer.from(clip.base64, "base64").toString(), "chunk");
});

test("one mobile Google request streams playable WAV before completion, preserving every word and PCM sample", () => {
  const { execFileSync } = require("node:child_process");
  const { worker } = require("../.test-build/server/worker.js");
  const probe = worker.replace(/\nasyncio\.run\(main\(\)\)\s*$/, "\n") + String.raw`
text = "河畔的早晨\n清早，来河边散步的人们逐渐多了起来。沿途能看见不少刚发芽的小树，枝头能听见鸟鸣。"
pcm = (b"\x00\x12" * 18000 + b"\x00\x00" * 6000) * 6
calls, messages = [], []
runtime_config["geminiApiKey"] = "example"
model_cooldowns.clear()
finished = False

def record(event):
    messages.append((finished, event))

class Response:
    status = 200
    async def __aenter__(self):
        self.content = self
        return self
    async def __aexit__(self, *args):
        return False
    async def iter_chunked(self, size):
        global finished
        for start in range(0, len(pcm), 24000):
            data = base64.b64encode(pcm[start:start+24000]).decode()
            part = {"inlineData":{"data":data,"mimeType":"audio/L16;codec=pcm;rate=24000"}}
            line = b"data: " + json.dumps({"candidates":[{"content":{"parts":[part]}}]}).encode() + b"\r\n\r\n"
            yield line[:19]
            yield line[19:]
        finished = True
        yield b'data: {"candidates":[{"finishReason":"STOP"}]}\n\n'

class Session:
    closed = False
    def post(self, url, **kwargs):
        calls.append((url,kwargs["json"]["contents"][0]["parts"][0]["text"]))
        return Response()

google_session = Session()
send_response = record
asyncio.run(handle_request({"reqId":3,"stream":True,"input":{"voice":"aoede","shortClips":True,"text":text,"speed":1,"docLang":"zh","strict":True}}))
assert len(calls) == 1 and calls[0][1] == text, ("one request including the heading", len(calls))
assert messages and not messages[0][0] and messages[0][1].get("partial"), "first audio waited for the entire reply"
assert messages[-1][0] and not messages[-1][1].get("partial")
chunks = []
for _, msg in messages:
    for clip in msg["parts"]:
        assert clip["seconds"] <= 2.5
        assert "Aoede" in clip["provider"]
        with wave.open(io.BytesIO(base64.b64decode(clip["base64"])), "rb") as w:
            chunks.append(w.readframes(w.getnframes()))
assert b"".join(chunks) == pcm
`;
  execFileSync(process.platform === "win32" ? "python.exe" : "python3",
    ["-I", "-u", "-X", "utf8", "-", "."], { input: probe, encoding: "utf8" });
});

test("discarding a removed agent or workspace stops audio, wipes cache, clears all UI state, and never saves a bookmark", async t => {
  const { host, plays, saved } = fakeHost();
  let stoppedAll = 0;
  let saveCalls = 0;
  const baseRpc = host.rpc;
  host.rpc = (contract, input) => {
    if (contract === progressRpc && input.save) saveCalls++;
    return baseRpc(contract, input);
  };
  const p = new Player(host, undefined, () => { stoppedAll++; });
  t.after(p.close);

  await p.select({ id: "agent-a:msg1:40", agent: "agent-a", workspaceId: "ws-1", text: "First paragraph.\nSecond paragraph." });
  await next();
  assert.equal(p.snapshot().phase, "playing");
  assert.ok(sidebarPresentation(p.snapshot()));
  assert.ok(pillPresentation(p.snapshot(), "agent-a"));

  // Unrelated agent/workspace removal must not disturb current playback.
  p.discard("agent-other");
  p.discardWorkspace("ws-other");
  assert.equal(p.snapshot().agent, "agent-a");

  // Archiving/deleting the active agent immediately stops playback and clears UI without saving.
  const savesBefore = saveCalls;
  p.discard("agent-a");
  assert.equal(p.snapshot(), null);
  assert.equal(sidebarPresentation(p.snapshot()), null);
  assert.equal(pillPresentation(p.snapshot(), "agent-a"), null);
  assert.ok(stoppedAll >= 1);
  assert.equal(saveCalls, savesBefore, "discard must not save bookmark back for a deleted agent");
  assert.equal(saved.has("agent-a:msg1:40"), false);

  // Archiving the workspace also immediately discards playback for agents in that workspace.
  plays[0].resolve();
  await next();
  await p.select({ id: "agent-b:msg2:40", agent: "agent-b", workspaceId: "ws-2", text: "Third paragraph.\nFourth paragraph." });
  await next();
  p.discardWorkspace("ws-2");
  assert.equal(p.snapshot(), null);
  plays[1].resolve();
});

test("resuming a paused reply from a deleted or archived agent purges it immediately without playing audio", async t => {
  const { host, plays } = fakeHost();
  let alive = true;
  const p = new Player(host, undefined, undefined, undefined, async () => alive);
  t.after(p.close);

  await p.select({
    id: "gone-agent:m1:30",
    agent: "gone-agent",
    workspaceId: "ws-1",
    text: "First paragraph for pause testing.\n## Chapter 2\nSecond paragraph still unread.",
  });
  await next();
  p.pause();
  plays[0].resolve();
  await next();
  assert.equal(p.snapshot().phase, "paused");

  // Source agent is now archived or deleted while paused.
  alive = false;
  p.toggle();
  await next();
  await next();
  assert.equal(p.snapshot(), null, "resuming a deleted agent must clear the player instead of playing");
  assert.equal(plays.length, 1, "must never play audio after the source agent is gone");
});

test("server broadcasts agent.archive.after & workspace.archive.after over agentRemovalStream and verifies liveness via agentAliveRpc", async t => {
  const { agentAliveRpc, agentRemovalStream } = require("../.test-build/shared/reader.js");
  const { Speech } = require("../.test-build/server/speech.js");
  const contribute = require("../.test-build/index.server.js").default;
  t.mock.method(Speech.prototype, "warmup", () => {});

  const handlers = new Map();
  const hooks = new Map();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { googleCloudApiKey: "", geminiApiKey: "", geminiModel: "gemini-3.8-flash-tts" } }),
      subscribe: () => () => {},
    }),
    handle: (contract, handler) => handlers.set(contract, handler),
    addHook: (name, handler) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  });
  t.after(stop);

  const pushed = [];
  const ac = new AbortController();
  const cleanupSub = handlers.get(agentRemovalStream)({}, {
    signal: ac.signal,
    push: async (ev) => { pushed.push(ev); },
  });
  await hooks.get("agent.archive.after")({ agent: { id: "ag-deleted" }, archivedAt: "2026-12-31T00:00:00Z" });
  await hooks.get("workspace.archive.after")({ workspace: { id: "ws-deleted" } });
  await next();
  assert.deepEqual(pushed, [
    { kind: "agent", id: "ag-deleted" },
    { kind: "workspace", id: "ws-deleted" },
  ]);
  cleanupSub?.();

  const makePaseo = (agentsMap, wsMap) => ({
    agents: {
      ref: (id) => ({
        refresh: async () => agentsMap[id] ?? null,
      }),
    },
    workspaces: {
      ref: (id) => ({
        refresh: async () => wsMap[id] ?? null,
      }),
    },
  });

  const aliveHandler = handlers.get(agentAliveRpc);
  assert.deepEqual(
    await aliveHandler(
      { agentId: "ag-live" },
      { paseo: makePaseo({ "ag-live": { agent: { id: "ag-live", archivedAt: null, workspaceId: "ws-live" } } }, { "ws-live": { id: "ws-live" } }) },
    ),
    { alive: true },
  );
  assert.deepEqual(
    await aliveHandler(
      { agentId: "ag-arch" },
      { paseo: makePaseo({ "ag-arch": { agent: { id: "ag-arch", archivedAt: "2026-12-31T00:00:00Z", workspaceId: "ws-live" } } }, { "ws-live": { id: "ws-live" } }) },
    ),
    { alive: false },
  );
  assert.deepEqual(
    await aliveHandler({ agentId: "ag-gone" }, { paseo: makePaseo({}, {}) }),
    { alive: false },
  );
  assert.deepEqual(
    await aliveHandler(
      { agentId: "ag-in-arch-ws" },
      { paseo: makePaseo({ "ag-in-arch-ws": { agent: { id: "ag-in-arch-ws", archivedAt: null, workspaceId: "ws-gone" } } }, {}) },
    ),
    { alive: false },
  );
});
