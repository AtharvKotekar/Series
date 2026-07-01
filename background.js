// FocusTube — background service worker
// Sets up default settings and storage schema on install.

const DEFAULTS = {
  settings: {
    seriesMode: true,      // master on/off
    distractionFree: true, // single-video home + hide up-next/shorts + blank canvas
    strictMode: false,     // commitment lock: must watch a minimum before moving on
    killThumbnails: false, // replace thumbnails with an AI "what's inside" blurb
    autoNext: true,        // auto-advance through a playlist/series
    minWatchMin: 10,       // strict: minimum minutes before release...
    minWatchPct: 0.8,      // ...or this fraction of the video, whichever is shorter
    skipThreshold: 0.3,    // watched < 30% of a video => "skipped"
    likeThreshold: 0.7     // watched > 70% of a video => "liked"
  },
  videos: {},   // videoId -> { title, channel, ratio, status, durationSec, maxSec, lastWatched }
  channels: {}, // channel  -> { score, watched, skipped }
  stats: { liked: 0, skipped: 0, totalWatchedSec: 0, committed: 0, streak: 0 },
  commitment: null,
  resolvedVideoId: null,
  currentCard: null,
  seenIds: [],
  watchLater: [],
  lastRefreshAt: 0
};

async function ensureDefaults() {
  const current = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const patch = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (current[key] === undefined) patch[key] = DEFAULTS[key];
  }
  // Merge any newly-added setting keys without clobbering user choices.
  if (current.settings) {
    patch.settings = { ...DEFAULTS.settings, ...current.settings };
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

chrome.runtime.onInstalled.addListener(ensureDefaults);
chrome.runtime.onStartup.addListener(ensureDefaults);

// ---------------------------------------------------------------------------
// Video insight — "what's this about / why watch", from REAL signal:
// description + transcript + top comments. Synthesised, in priority order, by:
//   1) on-device Gemini Nano (free, private)  2) your Gemini key (optional)
//   3) raw description (no AI at all). Returns { text, comment }.
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "insight") {
    handleInsight(msg).then(sendResponse);
    return true; // keep the channel open for the async reply
  }
});

async function handleInsight({ videoId, title }) {
  try {
    const { settings = {}, insights = {} } = await chrome.storage.local.get(["settings", "insights"]);
    // Only trust a cached entry if it has a real AI write-up — so a video cached
    // before a key was added (comment-only) will retry now that the key exists.
    const cached = insights[videoId];
    if (cached && cached.text) return cached;

    const html = await fetchWatchHtml(videoId);
    const description = extractDescription(html);
    const [transcript, comments] = await Promise.all([fetchTranscript(html), fetchTopComments(html)]);
    const topComment = comments[0] || "";

    const source = buildSource(description, transcript, comments);
    let text = "";
    let backend = "none";
    let lastError = "";
    if (source) {
      // Priority: your OpenAI key → on-device Nano → your Gemini key.
      if (settings.openaiKey) {
        try {
          text = await openaiSummarize(settings.openaiKey, title, source);
          if (text) backend = "openai";
        } catch (e) {
          lastError = String(e && e.message ? e.message : e);
          console.warn("[Series] openai failed:", e);
        }
      }
      if (!text) { text = await nanoSynthesize(title, source); if (text) backend = "nano"; }
      if (!text && settings.geminiKey) {
        try {
          text = await geminiSynthesize(settings.geminiKey, title, source);
          if (text) backend = "gemini";
        } catch (e) {
          lastError = String(e && e.message ? e.message : e);
          console.warn("[Series] gemini failed:", e);
        }
      }
      // No raw-description fallback — show a real AI write-up or nothing at all.
    }

    // Precise reason so the UI can say what actually went wrong.
    let reason = "";
    if (!text) {
      if (!source) reason = "nosource";
      else if (lastError) reason = "aierror";
      else if (!settings.openaiKey && !settings.geminiKey) reason = "nokey";
      else reason = "empty";
    }

    console.debug(
      `[Series] insight ${videoId}: desc=${description.length} transcript=${transcript.length} ` +
      `comments=${comments.length} hasKey=${!!settings.openaiKey} → ${backend}, text=${text.length}${reason ? " reason=" + reason : ""}${lastError ? " err=" + lastError : ""}`
    );

    const result = { text, comment: topComment, reason, error: lastError };
    // Cache only when we got a real write-up — otherwise always retry.
    if (text) {
      insights[videoId] = { text, comment: topComment };
      const ids = Object.keys(insights);
      if (ids.length > 400) delete insights[ids[0]];
      await chrome.storage.local.set({ insights });
    }
    return result;
  } catch (e) {
    console.warn("[Series] insight error:", e);
    return { error: String(e && e.message ? e.message : e) };
  }
}

// --- Source gathering (all from youtube.com — free, no key) -----------------
// Send the user's cookies (credentials: include) so YouTube returns the full
// page with description + caption tracks, not a stripped/consent page.
async function fetchWatchHtml(videoId) {
  const r = await fetch(`https://www.youtube.com/watch?v=${videoId}`, { credentials: "include" });
  return r.text();
}

function unescapeJson(s) {
  return s.replace(/\\n/g, " ").replace(/\\r/g, " ").replace(/\\"/g, '"')
    .replace(/\\u0026/g, "&").replace(/\\\//g, "/").replace(/\\u003c/g, "<").replace(/\\u003e/g, ">");
}

function extractDescription(html) {
  const m = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
  if (m) return unescapeJson(m[1]).slice(0, 1200);
  // Fallbacks for when the JSON blob isn't present (e.g. a consent page).
  const og = html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/) ||
             html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/);
  return og ? decodeEntities(og[1]).slice(0, 1200) : "";
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#([0-9]+);/g, (_, n) => String.fromCharCode(+n));
}

// Captions/transcript — Google's own speech AI output, when the video has it.
async function fetchTranscript(html) {
  try {
    const m = html.match(/"captionTracks":(\[.*?\])/);
    if (!m) return "";
    const tracks = JSON.parse(m[1].replace(/\\u0026/g, "&"));
    const t = tracks.find((x) => (x.languageCode || "").startsWith("en")) || tracks[0];
    if (!t || !t.baseUrl) return "";
    const r = await fetch(t.baseUrl.replace(/\\u0026/g, "&"), { credentials: "omit" });
    const xml = await r.text();
    const text = [...xml.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map((x) => decodeEntities(x[1])).join(" ");
    return text.slice(0, 2000);
  } catch (_) {
    return "";
  }
}

// Top comments — the human "why watch" signal. Best-effort (YouTube's structure
// shifts); degrades silently to nothing.
async function fetchTopComments(html) {
  try {
    const apiKey = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
    const cver = (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) ||
                  html.match(/"clientVersion":"([^"]+)"/) || [])[1] || "2.20240101.00.00";
    const token = extractCommentToken(html);
    if (!apiKey || !token) return [];
    const r = await fetch(`https://www.youtube.com/youtubei/v1/next?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: cver } }, continuation: token }),
    });
    const j = await r.json();
    return parseComments(j).slice(0, 3);
  } catch (_) {
    return [];
  }
}

function extractCommentToken(html) {
  try {
    const m = html.match(/ytInitialData\s*=\s*({.+?});<\/script>/s) || html.match(/ytInitialData"?\]?\s*=\s*({.+?});\s*<\/script>/s);
    if (!m) return "";
    const data = JSON.parse(m[1]);
    const stack = [data];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      const isr = node.itemSectionRenderer;
      if (isr && isr.sectionIdentifier === "comment-item-section") {
        for (const c of isr.contents || []) {
          const t = c?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
          if (t) return t;
        }
      }
      for (const k in node) if (node[k] && typeof node[k] === "object") stack.push(node[k]);
    }
  } catch (_) {}
  return "";
}

function parseComments(j) {
  const out = [];
  // Current format: comment entity payloads.
  try {
    const muts = j?.frameworkUpdates?.entityBatchUpdate?.mutations || [];
    for (const m of muts) {
      const c = m?.payload?.commentEntityPayload?.properties?.content?.content;
      if (c) out.push(c.replace(/\s+/g, " ").trim());
    }
  } catch (_) {}
  // Older format: comment renderers.
  if (!out.length) {
    try {
      const stack = [j], seen = [];
      while (stack.length && out.length < 5) {
        const n = stack.pop();
        if (!n || typeof n !== "object") continue;
        const runs = n?.commentRenderer?.contentText?.runs;
        if (runs) out.push(runs.map((r) => r.text).join("").replace(/\s+/g, " ").trim());
        for (const k in n) if (n[k] && typeof n[k] === "object") stack.push(n[k]);
      }
    } catch (_) {}
  }
  return out.filter((c) => c && c.length > 4).map((c) => c.slice(0, 240));
}

function buildSource(description, transcript, comments) {
  const parts = [];
  if (description) parts.push("DESCRIPTION:\n" + description);
  if (transcript) parts.push("TRANSCRIPT (excerpt):\n" + transcript);
  if (comments.length) parts.push("TOP COMMENTS:\n- " + comments.join("\n- "));
  return parts.join("\n\n").slice(0, 4000);
}

// --- Synthesis backends -----------------------------------------------------
const SYS_PROMPT =
  "You're telling a friend what a YouTube video is actually about and why they might want to watch it. " +
  "Use ONLY the provided material (description, transcript, comments). Write 2 short, plain sentences: " +
  "first what it covers (concrete specifics — ideas, examples, names), then what people get out of it or " +
  "find interesting. No hype, no marketing, don't spoil the ending, don't judge whether it's worth it. " +
  "If the material is thin, just say what it appears to be about.";

async function nanoStatus() {
  try {
    if (typeof LanguageModel === "undefined") return "no";
    if (LanguageModel.availability) return await LanguageModel.availability();
    if (LanguageModel.capabilities) {
      const c = await LanguageModel.capabilities();
      return c.available === "readily" ? "available" : c.available === "after-download" ? "downloadable" : "no";
    }
  } catch (_) {}
  return "no";
}

// On-device Gemini Nano — free, private. Only used when the model is ready
// (we don't trigger the multi-GB download unprompted).
async function nanoSynthesize(title, source) {
  try {
    if ((await nanoStatus()) !== "available") return "";
    const session = await LanguageModel.create({
      initialPrompts: [{ role: "system", content: SYS_PROMPT }],
    });
    // Nano has a smaller context window than cloud models — keep the input lean.
    const out = await session.prompt(`Title: ${title}\n\nMaterial:\n${source.slice(0, 1800)}`);
    if (session.destroy) session.destroy();
    return (out || "").trim();
  } catch (e) {
    console.warn("[Series] on-device AI failed:", e);
    return "";
  }
}

// OpenAI (bring-your-own-key) — fast, cheap model. Called from the worker so the
// key/request never touches the page.
async function openaiSummarize(key, title, source) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0.4,
      max_tokens: 180,
      messages: [
        { role: "system", content: SYS_PROMPT },
        { role: "user", content: `Title: ${title}\n\nMaterial:\n${source.slice(0, 6000)}` },
      ],
    }),
  });
  if (!r.ok) throw new Error("OpenAI " + r.status);
  const j = await r.json();
  return (j?.choices?.[0]?.message?.content || "").trim();
}

async function geminiSynthesize(key, title, source) {
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
    encodeURIComponent(key);
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: `${SYS_PROMPT}\n\nTitle: ${title}\n\nMaterial:\n${source}` }] }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 160, thinkingConfig: { thinkingBudget: 0 } },
    }),
  });
  if (!r.ok) throw new Error("Gemini " + r.status);
  const j = await r.json();
  return (j?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
}
