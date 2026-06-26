// FocusTube — content script
// Replaces YouTube's homepage feed with a one-card-at-a-time deck. No grid of
// 100 options — just the top card. Watch it, or pass to the next. As you watch,
// it learns what's worth surfacing and quietly reshapes the deck.

(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Storage helpers
  // ---------------------------------------------------------------------------
  const store = {
    get: (keys) => chrome.storage.local.get(keys),
    set: (obj) => chrome.storage.local.set(obj),
  };

  let SETTINGS = {
    seriesMode: true,        // master on/off
    distractionFree: true,   // single-video home + hide up-next/shorts + blank canvas
    strictMode: false,       // commitment lock
    autoNext: true,
    minWatchMin: 10, minWatchPct: 0.8,
    skipThreshold: 0.3, likeThreshold: 0.7,
  };

  async function loadSettings() {
    const { settings } = await store.get("settings");
    if (settings) SETTINGS = { ...SETTINGS, ...settings };
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.commitment) {
      commitment = changes.commitment.newValue || null;
    }
    if (changes.resolvedVideoId) {
      resolvedVideoId = changes.resolvedVideoId.newValue || null;
    }
    // Keep the pinned card in sync across tabs.
    if (changes.currentCard) {
      currentCard = changes.currentCard.newValue || null;
      if (isHome()) refreshIfChanged();
    }
    if (changes.settings) {
      SETTINGS = { ...SETTINGS, ...changes.settings.newValue };
      // If strict mode is no longer active (master off or strict off), release.
      if (!strictOn() && commitment) clearCommitment();
      applyAll();
      setupLock();
    }
  });

  // ---------------------------------------------------------------------------
  // Series detection
  // ---------------------------------------------------------------------------
  const SERIES_RE = new RegExp(
    [
      "\\b(part|pt|episode|ep|lecture|lesson|chapter|module|unit|day|week|class|session|tutorial|series)\\b\\s*\\.?#?\\s*\\d+",
      "#\\s*\\d+\\b",
      "\\bep?\\s*\\d+\\b",
      "\\b\\d+\\s*(of|/)\\s*\\d+\\b",
      "\\b(s\\d+\\s*e\\d+)\\b",
    ].join("|"),
    "i"
  );
  const looksLikeSeriesTitle = (t) => !!t && SERIES_RE.test(t);

  function parseDuration(text) {
    if (!text) return 0;
    const parts = text.trim().split(":").map((n) => parseInt(n, 10));
    if (parts.some(isNaN)) return 0;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }

  // ---------------------------------------------------------------------------
  // Tile extraction (the hidden feed is our data source)
  // ---------------------------------------------------------------------------
  // Tag names YouTube has used (and keeps changing) for a feed item wrapper.
  const TILE_SEL =
    "ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, " +
    "yt-lockup-view-model, ytd-rich-grid-media, ytd-compact-video-renderer";

  // Read a card from a /watch anchor plus its surrounding tile, falling back to
  // whatever metadata we can scrape so we never silently drop a real video.
  function readCard(anchor, videoId, listId) {
    const tile = anchor.closest(TILE_SEL) || anchor.parentElement || anchor;

    const titleEl = tile.querySelector(
      "#video-title, a#video-title-link, yt-formatted-string#video-title, " +
      ".yt-lockup-metadata-view-model__title, h3 a, #video-title-link, " +
      "[id='video-title'], span[role='text']"
    );
    const channelEl = tile.querySelector(
      "ytd-channel-name #text, #channel-name #text, " +
      ".yt-content-metadata-view-model__metadata-text, .ytd-channel-name, " +
      "a[href^='/@'], a[href^='/channel/'], a[href^='/c/']"
    );
    const durEl = tile.querySelector(
      "ytd-thumbnail-overlay-time-status-renderer #text, .badge-shape-wiz__text, " +
      ".thumbnail-overlay-badge-shape #text, .ytp-time-duration, " +
      "badge-shape div, .yt-badge-shape__text"
    );
    // YouTube sets the thumbnail <img> alt to the video title — a reliable fallback.
    const img = tile.querySelector("img[alt], yt-image img, img.yt-core-image");

    const title =
      (titleEl?.textContent || "").trim() ||
      titleEl?.getAttribute("title") ||
      anchor.getAttribute("title") ||
      anchor.getAttribute("aria-label") ||
      (img?.getAttribute("alt") || "").trim() ||
      "";
    const channel = channelEl?.textContent?.trim() || "";
    const durationSec = parseDuration(durEl?.textContent || "");
    const isPlaylist =
      !!listId || !!tile.querySelector("[overlay-style='PLAYLIST'], .ytCollectionThumbnailFooter");
    const thumb = videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : "";

    return { title, channel, videoId, listId, durationSec, isPlaylist, thumb };
  }

  function videoIdFromHref(href) {
    try {
      const url = new URL(href, location.origin);
      return { videoId: url.searchParams.get("v") || "", listId: url.searchParams.get("list") || "" };
    } catch (_) {
      return { videoId: "", listId: "" };
    }
  }

  // ---------------------------------------------------------------------------
  // Deck building & ranking
  // ---------------------------------------------------------------------------
  let deck = [];              // ranked pool from the live scan (excludes seen + current)
  let currentCard = null;     // PERSISTED: the pinned spotlight card (survives refresh/tabs)
  const seenIds = new Set();  // PERSISTED: videos already shown / skipped / opened
  let skipHistory = [];       // recently skipped cards, for undo (this session)
  let watchLater = [];        // PERSISTED: saved-for-later cards
  let viewingSaved = false;   // showing the saved list instead of the spotlight
  let lastRefreshAt = 0;      // PERSISTED: throttle the manual refresh button
  const REFRESH_COOLDOWN = 6000;

  async function loadSpotlightState() {
    const { currentCard: cc, seenIds: s, watchLater: w, lastRefreshAt: lr } =
      await store.get(["currentCard", "seenIds", "watchLater", "lastRefreshAt"]);
    currentCard = cc || null;
    (Array.isArray(s) ? s : []).forEach((id) => seenIds.add(id));
    watchLater = Array.isArray(w) ? w : [];
    lastRefreshAt = lr || 0;
  }

  async function persistSpotlight() {
    await store.set({ currentCard, seenIds: [...seenIds].slice(-300), watchLater });
  }

  const isSaved = (id) => watchLater.some((c) => c.videoId === id);

  async function toggleSave(card) {
    if (isSaved(card.videoId)) {
      watchLater = watchLater.filter((c) => c.videoId !== card.videoId);
      await persistSpotlight();
      renderDeck();
      toast("Removed from your list");
      return;
    }
    watchLater.unshift({
      videoId: card.videoId, title: card.title, channel: card.channel,
      thumb: card.thumb, listId: card.listId || "", durationSec: card.durationSec || 0,
      isPlaylist: !!card.isPlaylist,
    });
    await persistSpotlight();
    renderDeck();
    // Also add to the user's real YouTube Watch Later (uses their logged-in session).
    const ok = await ytAddToWatchLater(card.videoId);
    toast(ok ? "Saved to Watch Later" : "Saved to your list");
  }

  // --- Add to the real YouTube "Watch Later" via YouTube's own session -------
  function getCookie(name) {
    const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]+)"));
    return m ? decodeURIComponent(m[1]) : "";
  }
  async function sha1Hex(str) {
    const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  function ytConfig() {
    const html = document.documentElement.innerHTML;
    const key = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
    const ver = (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) ||
                 html.match(/"clientVersion":"([^"]+)"/) || [])[1];
    return { key, ver };
  }
  async function ytAddToWatchLater(videoId) {
    try {
      const sapisid = getCookie("SAPISID") || getCookie("__Secure-3PAPISID");
      const { key, ver } = ytConfig();
      if (!sapisid || !key) return false; // not logged in / couldn't read config
      const origin = "https://www.youtube.com";
      const ts = Math.floor(Date.now() / 1000);
      const auth = `SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${sapisid} ${origin}`)}`;
      const r = await fetch(`${origin}/youtubei/v1/browse/edit_playlist?key=${key}`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          Authorization: auth,
          "X-Origin": origin,
          "X-Goog-AuthUser": "0",
        },
        body: JSON.stringify({
          context: { client: { clientName: "WEB", clientVersion: ver || "2.20240101.00.00" } },
          playlistId: "WL",
          actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: videoId }],
        }),
      });
      return r.ok;
    } catch (e) {
      console.warn("[Series] Watch Later add failed:", e);
      return false;
    }
  }

  // YouTube-style toast (dark pill, bottom-left).
  function toast(msg) {
    let t = document.getElementById("ft-toast");
    if (!t) { t = document.createElement("div"); t.id = "ft-toast"; document.documentElement.appendChild(t); }
    t.textContent = msg;
    t.classList.add("ft-show");
    clearTimeout(t._h);
    t._h = setTimeout(() => t.classList.remove("ft-show"), 2600);
  }

  function ensureCurrent() {
    if (!currentCard && deck.length) { currentCard = deck[0]; persistSpotlight(); }
  }

  function scanTiles() {
    // Anchor-driven: find every link to a watchable video, regardless of which
    // custom element YouTube currently wraps it in.
    const anchors = document.querySelectorAll('a[href*="/watch?v="]');
    const seen = new Set();
    const cards = [];
    let titleless = 0;
    anchors.forEach((a) => {
      const href = a.getAttribute("href") || "";
      const { videoId, listId } = videoIdFromHref(href);
      if (!videoId || seen.has(videoId)) return;
      const info = readCard(a, videoId, listId);
      seen.add(videoId);
      if (!info.title) { info.title = "(untitled video)"; titleless++; }
      cards.push(info);
    });
    console.debug(
      `[Series] ${anchors.length} watch-links → ${cards.length} cards` +
      (titleless ? ` (${titleless} without a readable title)` : "")
    );
    return cards;
  }

  function rankCards(cards, channels, videos) {
    return cards
      .filter((c) => !seenIds.has(c.videoId))
      .filter((c) => !currentCard || c.videoId !== currentCard.videoId)
      .filter((c) => videos[c.videoId]?.status !== "skipped")
      .filter((c) => {
        const ch = channels[c.channel];
        return !(ch && ch.score <= -2);
      })
      .map((c) => {
        const ch = channels[c.channel] || { score: 0 };
        const seriesish = c.isPlaylist || looksLikeSeriesTitle(c.title) || c.durationSec >= 20 * 60;
        let score = 0;
        if (seriesish) score += 3;
        if (c.isPlaylist) score += 2;
        if (c.durationSec >= 8 * 60) score += 1;
        score += Math.max(-1, Math.min(4, ch.score));
        return { ...c, score, seriesish };
      })
      .sort((a, b) => b.score - a.score);
  }

  async function rebuildDeck() {
    const { channels = {}, videos = {} } = await store.get(["channels", "videos"]);
    deck = rankCards(scanTiles(), channels, videos);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Replenish when the pool empties: nudge YouTube, and if still nothing, recycle
  // the "seen" set so previously-skipped cards can come back.
  let loading = false;
  async function dealMore() {
    if (loading) return;
    loading = true;
    nudgeFeedRender();
    await sleep(800);
    await rebuildDeck();
    if (!deck.length) { seenIds.clear(); await rebuildDeck(); }
    ensureCurrent();
    await persistSpotlight();
    loading = false;
    renderDeck();
  }

  // Explicit "give me a fresh feed" — drop the pin and reload to pull new recs.
  // Throttled so it can't be spammed (bad UX + hammers YouTube).
  async function refreshFeed() {
    if (Date.now() - lastRefreshAt < REFRESH_COOLDOWN) return;
    lastRefreshAt = Date.now();
    currentCard = null;
    await store.set({ currentCard: null, lastRefreshAt });
    location.reload();
  }

  // YouTube only renders feed rows once they scroll into view. Our overlay means
  // they never do — so jog the page to force them to render, then jump back.
  function nudgeFeedRender() {
    const y = window.scrollY;
    window.scrollTo(0, Math.max(1200, document.documentElement.scrollHeight));
    requestAnimationFrame(() => window.scrollTo(0, y));
  }

  // ---------------------------------------------------------------------------
  // The deck overlay (replaces the homepage)
  // ---------------------------------------------------------------------------
  let deckEl = null;
  const isHome = () => location.pathname === "/" || location.pathname === "/feed/subscriptions";
  const isWatch = () => location.pathname === "/watch";

  function ensureDeckEl() {
    if (deckEl) return;
    deckEl = document.createElement("div");
    deckEl.id = "ft-deck-overlay";
    document.documentElement.appendChild(deckEl);
  }

  function removeDeckEl() {
    if (deckEl) { deckEl.remove(); deckEl = null; }
  }

  function fmtDur(s) {
    if (!s) return "";
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(sec).padStart(2, "0")}`;
  }

  let renderedId = null; // what the overlay is currently showing

  function renderDeck() {
    if (!SETTINGS.seriesMode || !SETTINGS.distractionFree || !isHome()) {
      removeDeckEl();
      renderedId = null;
      return;
    }
    ensureDeckEl();
    ensureCurrent();

    if (!currentCard) {
      renderedId = "__loading__";
      deckEl.innerHTML = `
        <div class="ft-spot">
          <div class="ft-top"><span class="ft-logo">${ICON.play}<span>Series</span></span></div>
          <div class="ft-state">
            <div class="ft-spinner"></div>
            <p>Finding something worth your time…</p>
            <button id="ft-reload" class="ft-pass">Stuck? Tap to reload</button>
          </div>
        </div>`;
      const rl = deckEl.querySelector("#ft-reload");
      if (rl) rl.onclick = () => location.reload();
      return;
    }

    if (viewingSaved) { renderSaved(); return; }
    previewing = false; // fresh card, no stale preview state

    const c = currentCard;
    renderedId = c.videoId;
    const url = `/watch?v=${c.videoId}${c.listId ? `&list=${c.listId}` : ""}`;
    const canUndo = skipHistory.length > 0;
    const saved = isSaved(c.videoId);
    const refreshCooling = Date.now() - lastRefreshAt < REFRESH_COOLDOWN;

    deckEl.innerHTML = `
      <div class="ft-spot">
        <div class="ft-top">
          <span class="ft-logo">${ICON.play}<span>Series</span></span>
          <span class="ft-top-right">
            ${watchLater.length ? `<button class="ft-saved-link" id="ft-saved">Saved · ${watchLater.length}</button>` : ""}
            <button class="ft-iconbtn ${saved ? "ft-iconbtn-on" : ""}" id="ft-bookmark" title="Save to Watch Later (S)" aria-label="Save to Watch Later">${saved ? ICON.bookmarkFill : ICON.bookmark}</button>
            <button class="ft-iconbtn ${canUndo ? "" : "ft-iconbtn-off"}" id="ft-undo" title="Undo skip (U)" aria-label="Undo last skip">${ICON.undo}</button>
            <button class="ft-iconbtn ${refreshCooling ? "ft-iconbtn-cooling" : ""}" id="ft-refresh" title="Fresh feed (R)" aria-label="Refresh feed">${ICON.refresh}</button>
          </span>
        </div>

        <a class="ft-hero" href="${url}" aria-label="${escapeHtml(c.title)}">
          <div class="ft-hero-img" style="background-image:url('${c.thumb}')">
            ${c.isPlaylist ? `<span class="ft-tag">${ICON.stack}Playlist</span>` : ""}
            ${c.durationSec ? `<span class="ft-dur">${fmtDur(c.durationSec)}</span>` : ""}
            <span class="ft-hero-play">${ICON.play}</span>
          </div>
        </a>

        <div class="ft-hero-meta">
          <h1 class="ft-hero-title">${escapeHtml(c.title)}</h1>
          <p class="ft-hero-channel">${escapeHtml(c.channel)}</p>
          <p class="ft-hero-fact" id="ft-hero-fact"></p>
        </div>

        <div class="ft-actions">
          <a class="ft-watch" href="${url}" id="ft-watch">Start watching${ICON.arrow}</a>
          <button class="ft-pass" id="ft-pass">Not now</button>
        </div>

        <div class="ft-hint">
          <kbd>Enter</kbd> watch · <kbd>→</kbd> skip · <kbd>S</kbd> save · <kbd>U</kbd> undo${
            SETTINGS.strictMode ? '<span class="ft-hint-strict">Open a video and you\'re locked in until it\'s done.</span>' : ""
          }
        </div>
      </div>`;

    const watchEl = deckEl.querySelector("#ft-watch");
    const heroEl = deckEl.querySelector(".ft-hero");
    const open = (e) => { e.preventDefault(); openCurrent(c); };
    if (watchEl) watchEl.onclick = open;
    if (heroEl) wireHover(heroEl, c, open); // hover = preview, click = open
    const passBtn = deckEl.querySelector("#ft-pass");
    if (passBtn) passBtn.onclick = (e) => { e.preventDefault(); passCard(); };
    const undoBtn = deckEl.querySelector("#ft-undo");
    if (undoBtn) undoBtn.onclick = (e) => { e.preventDefault(); undoSkip(); };
    const refreshBtn = deckEl.querySelector("#ft-refresh");
    if (refreshBtn) refreshBtn.onclick = (e) => { e.preventDefault(); refreshFeed(); };
    // Re-enable the refresh button once its cooldown passes.
    if (refreshCooling) setTimeout(() => { if (renderedId === c.videoId) renderDeck(); }, REFRESH_COOLDOWN - (Date.now() - lastRefreshAt) + 50);
    const bm = deckEl.querySelector("#ft-bookmark");
    if (bm) bm.onclick = (e) => { e.preventDefault(); toggleSave(c); };
    const sv = deckEl.querySelector("#ft-saved");
    if (sv) sv.onclick = (e) => { e.preventDefault(); viewingSaved = true; renderedId = "__saved__"; renderDeck(); };

    loadTeaser(c);
  }

  // ---- Saved list (Watch Later) view ----------------------------------------
  function renderSaved() {
    renderedId = "__saved__";
    const rows = watchLater.length
      ? watchLater.map((c, i) => `
          <div class="ft-saved-row" data-i="${i}">
            <a class="ft-saved-thumb" href="/watch?v=${c.videoId}${c.listId ? `&list=${c.listId}` : ""}" data-open="${i}" style="background-image:url('${c.thumb}')">
              ${c.durationSec ? `<span class="ft-dur">${fmtDur(c.durationSec)}</span>` : ""}
            </a>
            <div class="ft-saved-meta">
              <div class="ft-saved-title">${escapeHtml(c.title)}</div>
              <div class="ft-saved-ch">${escapeHtml(c.channel)}</div>
            </div>
            <button class="ft-iconbtn ft-saved-x" data-remove="${i}" title="Remove" aria-label="Remove">${ICON.close}</button>
          </div>`).join("")
      : `<div class="ft-state"><p>Nothing saved yet.</p><p class="ft-sub-note">Press <kbd>S</kbd> or the bookmark on a card to save it for later.</p></div>`;

    deckEl.innerHTML = `
      <div class="ft-spot ft-spot-saved">
        <div class="ft-top">
          <span class="ft-logo">${ICON.play}<span>Saved</span></span>
          <button class="ft-iconbtn" id="ft-saved-close" title="Back" aria-label="Back">${ICON.close}</button>
        </div>
        <div class="ft-saved-list">${rows}</div>
        <a class="ft-saved-foot" href="/playlist?list=WL">Open Watch Later on YouTube${ICON.arrow}</a>
      </div>`;

    deckEl.querySelector("#ft-saved-close").onclick = () => { viewingSaved = false; renderedId = null; renderDeck(); };
    deckEl.querySelectorAll("[data-open]").forEach((a) => {
      a.onclick = (e) => { e.preventDefault(); const c = watchLater[+a.dataset.open]; if (c) openSaved(c); };
    });
    deckEl.querySelectorAll("[data-remove]").forEach((b) => {
      b.onclick = async (e) => {
        e.preventDefault();
        watchLater.splice(+b.dataset.remove, 1);
        await persistSpotlight();
        renderSaved();
      };
    });
  }

  function openSaved(card) {
    location.href = `/watch?v=${card.videoId}${card.listId ? `&list=${card.listId}` : ""}`;
  }

  // ---- Hover-to-preview (YouTube-style): muted, looping, plays in the
  // thumbnail after a brief hover; stops when the cursor leaves. Click opens.
  let hoverTimer = null, previewing = false, previewMuted = true;
  function wireHover(heroEl, card, openFn) {
    heroEl.addEventListener("click", openFn);
    heroEl.addEventListener("mouseenter", () => {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => { startPreview(card); previewing = true; }, 450);
    });
    heroEl.addEventListener("mouseleave", () => {
      clearTimeout(hoverTimer);
      if (previewing) { stopPreview(); previewing = false; }
    });
  }

  function startPreview(card) {
    const img = deckEl?.querySelector(".ft-hero-img");
    if (!img || img.querySelector(".ft-preview")) return;
    const wrap = document.createElement("div");
    wrap.className = "ft-preview";
    // loop=1 + playlist=<id> makes a single video loop endlessly.
    wrap.innerHTML = `
      <iframe allow="autoplay; encrypted-media" frameborder="0"
        src="https://www.youtube-nocookie.com/embed/${card.videoId}?autoplay=1&mute=${previewMuted ? 1 : 0}&controls=0&modestbranding=1&rel=0&playsinline=1&loop=1&playlist=${card.videoId}&enablejsapi=1"></iframe>
      <button class="ft-mute" title="Mute / unmute">${previewMuted ? ICON.muted : ICON.sound}</button>`;
    const mute = wrap.querySelector(".ft-mute");
    const iframe = wrap.querySelector("iframe");
    mute.addEventListener("click", (e) => {
      e.stopPropagation(); e.preventDefault();
      previewMuted = !previewMuted;
      iframe.contentWindow.postMessage(
        JSON.stringify({ event: "command", func: previewMuted ? "mute" : "unMute", args: [] }), "*");
      mute.innerHTML = previewMuted ? ICON.muted : ICON.sound;
    });
    img.appendChild(wrap);
  }

  function stopPreview() {
    deckEl?.querySelector(".ft-preview")?.remove();
  }

  // Insight: "what's this about / why watch", from description + transcript +
  // top comments. Free on-device AI when available; debounced; prefetches ahead.
  let insightTimer = null;
  function requestInsight(card, cb) {
    chrome.runtime.sendMessage(
      { type: "insight", videoId: card.videoId, title: card.title },
      (resp) => {
        if (chrome.runtime.lastError) return cb && cb(null);
        if (resp && resp.error) console.warn("[Series] insight failed:", resp.error);
        cb && cb(resp || null);
      }
    );
  }

  async function loadTeaser(card) {
    const fact = deckEl?.querySelector("#ft-hero-fact");
    if (!fact) return;
    fact.className = "ft-hero-fact";
    fact.textContent = ""; // stay quiet until there's a real write-up

    clearTimeout(insightTimer);
    insightTimer = setTimeout(() => {
      if (renderedId !== card.videoId) return; // user already moved on
      requestInsight(card, (resp) => {
        if (!resp || (!resp.text && !resp.comment)) return hideFact(card.videoId);
        paintFact(card.videoId, resp.text, resp.comment);
      });
      prefetchNext(); // warm the next couple of cards while they read this one
    }, 450);
  }

  // Fire-and-forget: ask the worker to compute+cache insights for upcoming cards.
  function prefetchNext() {
    deck.slice(0, 2).forEach((c) => requestInsight(c, null));
  }

  function paintFact(videoId, text, comment) {
    if (renderedId !== videoId) return; // card changed while we waited
    const fact = deckEl?.querySelector("#ft-hero-fact");
    if (!fact) return;
    fact.className = "ft-hero-fact";
    let html = text ? `<span class="ft-fact-body">${escapeHtml(text)}</span>` : "";
    if (comment) html += `<span class="ft-fact-quote">“${escapeHtml(comment)}”</span>`;
    fact.innerHTML = html;
  }

  function hideFact(videoId) {
    if (renderedId !== videoId) return;
    const fact = deckEl?.querySelector("#ft-hero-fact");
    if (fact) { fact.className = "ft-hero-fact"; fact.textContent = ""; }
  }

  // Keyboard flow (skipping is always free — only WATCHING gets committed).
  function onDeckKey(e) {
    if (!deckEl || !isHome()) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    const key = e.key.toLowerCase();
    // While viewing the saved list, only Escape (close) applies.
    if (viewingSaved) {
      if (e.key === "Escape") { e.preventDefault(); viewingSaved = false; renderedId = null; renderDeck(); }
      return;
    }
    if ((e.key === "ArrowLeft" || key === "u") && skipHistory.length) {
      e.preventDefault();
      undoSkip();
      return;
    }
    if (key === "r") { e.preventDefault(); refreshFeed(); return; }
    if (!currentCard) return;
    if (e.key === "Enter") {
      e.preventDefault();
      openCurrent(currentCard);
    } else if (e.key === "ArrowRight" || key === "n") {
      e.preventDefault();
      passCard();
    } else if (key === "s") {
      e.preventDefault();
      toggleSave(currentCard);
    }
  }

  // Open the pinned card — and advance the pin so coming back home shows the next.
  async function openCurrent(card) {
    if (!card) return;
    seenIds.add(card.videoId);
    await rebuildDeck();
    currentCard = deck[0] || null;
    await persistSpotlight();
    location.href = `/watch?v=${card.videoId}${card.listId ? `&list=${card.listId}` : ""}`;
  }

  async function passCard() {
    const c = currentCard;
    if (!c) return;
    seenIds.add(c.videoId);
    skipHistory.push(c);
    if (skipHistory.length > 8) skipHistory.shift();
    // A pass is a soft signal: nudge the channel down a touch (not a hard skip).
    const { channels = {} } = await store.get("channels");
    const ch = channels[c.channel] || { score: 0, watched: 0, skipped: 0 };
    ch.score = Math.max(-3, ch.score - 0.5);
    channels[c.channel] = ch;
    await store.set({ channels });

    await rebuildDeck();
    currentCard = deck[0] || null;
    await persistSpotlight();
    renderDeck();
    if (!currentCard) dealMore(); // pool empty → replenish
  }

  // Hinge-style undo: bring back the last card you skipped, make it current again.
  async function undoSkip() {
    const prev = skipHistory.pop();
    if (!prev) return;
    seenIds.delete(prev.videoId);
    // Reverse the channel nudge from the skip.
    const { channels = {} } = await store.get("channels");
    if (channels[prev.channel]) {
      channels[prev.channel].score = Math.min(4, channels[prev.channel].score + 0.5);
      await store.set({ channels });
    }
    currentCard = prev;
    await rebuildDeck();
    await persistSpotlight();
    renderDeck();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
    );
  }

  // ---------------------------------------------------------------------------
  // Shorts + watch-page sidebar hiding
  // ---------------------------------------------------------------------------
  const HIDE = "ft-hidden";

  function cleanChrome() {
    if (!SETTINGS.seriesMode || !SETTINGS.distractionFree) {
      document.querySelectorAll("." + HIDE).forEach((el) => el.classList.remove(HIDE));
      return;
    }
    // Shorts shelves everywhere.
    document
      .querySelectorAll(
        "ytd-rich-shelf-renderer[is-shorts], ytd-reel-shelf-renderer, " +
        "ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]), " +
        "ytd-guide-entry-renderer a[title='Shorts']"
      )
      .forEach((el) => el.classList.add(HIDE));
    // "Up next" / related on watch pages (keep an open playlist).
    if (isWatch()) {
      const hasPlaylist = location.search.includes("list=");
      document
        .querySelectorAll("ytd-watch-next-secondary-results-renderer, #related")
        .forEach((el) => el.classList.toggle(HIDE, !hasPlaylist));
      document.querySelectorAll(".ytp-autonav-endscreen-upnext-container").forEach((el) => el.classList.add(HIDE));
    }
  }

  // ---------------------------------------------------------------------------
  // Watch tracking — learn from what you actually watch
  // ---------------------------------------------------------------------------
  let tracker = null;
  const currentVideoId = () => new URLSearchParams(location.search).get("v");

  function pageVideoMeta() {
    const titleEl = document.querySelector("h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string");
    const channelEl = document.querySelector("ytd-channel-name#channel-name #text a, #owner #channel-name a");
    return {
      title: titleEl?.textContent?.trim() || document.title.replace(/ - YouTube$/, ""),
      channel: channelEl?.textContent?.trim() || "",
    };
  }

  function startTracking() {
    const videoId = currentVideoId();
    const video = document.querySelector("video.html5-main-video, video");
    if (!videoId || !video) return;
    if (tracker && tracker.videoId === videoId && tracker.video === video) return;
    finalizeTracking();

    // Resume the watched total from the persisted commitment, so a refresh can't
    // reset progress and a resume (&t=) won't trip the anti-scrub guard.
    const initMax = commitment && commitment.videoId === videoId ? commitment.watchedSec || 0 : 0;
    tracker = { videoId, video, maxSec: initMax, meta: pageVideoMeta() };
    const onTime = () => {
      if (tracker && tracker.video === video) tracker.maxSec = Math.max(tracker.maxSec, video.currentTime);
      updateLock();
    };
    const onEnded = () => {
      updateLock(); // watching to the end satisfies the commitment
      finalizeTracking();
      // Next episode of a real playlist → advance. Otherwise return to the
      // spotlight to choose deliberately, instead of YouTube autoplaying a pick.
      if (SETTINGS.seriesMode && SETTINGS.autoNext && location.search.includes("list=")) {
        advanceSeries();
      } else if (SETTINGS.seriesMode && SETTINGS.distractionFree) {
        location.href = "/";
      }
    };
    // Strict mode: block scrubbing ahead of what you've actually watched.
    const onSeeking = () => {
      if (!strictActive() || !commitment || commitmentMet(commitment)) return;
      if (video.currentTime > tracker.maxSec + 2) video.currentTime = tracker.maxSec;
    };
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("ended", onEnded);
    video.addEventListener("seeking", onSeeking);
    tracker.cleanup = () => {
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("seeking", onSeeking);
    };
  }

  async function finalizeTracking() {
    if (!tracker) return;
    const { videoId, video, maxSec, meta } = tracker;
    const duration = video.duration && isFinite(video.duration) ? video.duration : 0;
    if (tracker.cleanup) tracker.cleanup();
    tracker = null;
    if (!duration || maxSec < 1) return;

    const ratio = Math.min(1, maxSec / duration);
    const { videos = {}, channels = {}, stats = { liked: 0, skipped: 0, totalWatchedSec: 0 } } =
      await store.get(["videos", "channels", "stats"]);

    const prev = videos[videoId];
    const bestRatio = Math.max(ratio, prev?.ratio || 0);
    let status = "neutral";
    if (bestRatio >= SETTINGS.likeThreshold) status = "liked";
    else if (bestRatio <= SETTINGS.skipThreshold) status = "skipped";

    videos[videoId] = {
      title: meta.title, channel: meta.channel, ratio: bestRatio, status,
      durationSec: Math.round(duration), maxSec: Math.round(Math.max(maxSec, prev?.maxSec || 0)),
      lastWatched: Date.now(),
    };

    if (meta.channel) {
      const c = channels[meta.channel] || { score: 0, watched: 0, skipped: 0 };
      const prevStatus = prev?.status || "neutral";
      if (status !== prevStatus) {
        if (status === "liked") { c.score += 1; c.watched += 1; }
        else if (status === "skipped") { c.score -= 1; c.skipped += 1; }
        if (prevStatus === "liked") { c.score -= 1; c.watched = Math.max(0, c.watched - 1); }
        if (prevStatus === "skipped") { c.score += 1; c.skipped = Math.max(0, c.skipped - 1); }
      }
      channels[meta.channel] = c;
    }

    stats.totalWatchedSec += Math.round(maxSec);
    stats.liked = Object.values(videos).filter((v) => v.status === "liked").length;
    stats.skipped = Object.values(videos).filter((v) => v.status === "skipped").length;
    await store.set({ videos, channels, stats });
  }

  function advanceSeries() {
    if (!location.search.includes("list=")) return;
    const nextBtn = document.querySelector(".ytp-next-button");
    if (nextBtn) nextBtn.click();
  }

  // Turn OFF YouTube's autoplay so it never auto-loads a recommended video
  // (Premium keeps it on aggressively). Idempotent — safe to call repeatedly.
  function disableAutonav() {
    if (!SETTINGS.seriesMode || !isWatch()) return;
    const btn = document.querySelector(".ytp-autonav-toggle-button");
    if (btn && btn.getAttribute("aria-checked") === "true") btn.click();
  }

  // ---------------------------------------------------------------------------
  // Icons — Lucide (lucide.dev, ISC license), inlined so there's no network dep.
  // ---------------------------------------------------------------------------
  const lucide = (paths, opts = "") =>
    `<svg viewBox="0 0 24 24" ${opts || 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'} aria-hidden="true">${paths}</svg>`;
  const ICON = {
    play: lucide('<polygon points="6 3 20 12 6 21 6 3"/>', 'fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"'),
    lock: lucide('<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>'),
    check: lucide('<path d="M20 6 9 17l-5-5"/>'),
    stack: lucide('<path d="M12 12H3"/><path d="M16 6H3"/><path d="M12 18H3"/><path d="m16 12 5 3-5 3v-6Z"/>'),
    arrow: lucide('<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>'),
    undo: lucide('<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>'),
    refresh: lucide('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/>'),
    bookmark: lucide('<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/>'),
    bookmarkFill: lucide('<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z"/>', 'fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"'),
    sound: lucide('<path d="M11 4.7 6 9H2v6h4l5 4.3z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19.5 5a9 9 0 0 1 0 14"/>'),
    muted: lucide('<path d="M11 4.7 6 9H2v6h4l5 4.3z"/><path d="m23 9-6 6"/><path d="m17 9 6 6"/>'),
    close: lucide('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  };

  // ---------------------------------------------------------------------------
  // Blank Canvas — hide everything but the deck/player and the search bar
  // ---------------------------------------------------------------------------
  function applyBlankCanvas() {
    const on = SETTINGS.seriesMode && SETTINGS.distractionFree;
    document.documentElement.classList.toggle("ft-blank", on);
  }

  // ---------------------------------------------------------------------------
  // Strict Mode — a PERSISTED commitment that survives refresh & the back button
  // ---------------------------------------------------------------------------
  // The commitment lives in chrome.storage, so it can't be wiped by a refresh or
  // dodged with the back button. On every page load and navigation we re-enforce
  // it: if you're not on your committed video and haven't earned your way out,
  // the page is dragged straight back to it.
  let commitment = null; // { videoId, listId, requiredSec, watchedSec, createdAt } | null
  let resolvedVideoId = null; // a video already finished/abandoned — don't re-lock it
  let lastPersist = 0;

  const strictOn = () => SETTINGS.seriesMode && SETTINGS.strictMode;
  const strictActive = () => strictOn() && isWatch();

  async function loadCommitment() {
    const { commitment: c, resolvedVideoId: r } = await store.get(["commitment", "resolvedVideoId"]);
    commitment = c || null;
    resolvedVideoId = r || null;
  }

  async function markResolved(videoId) {
    resolvedVideoId = videoId || null;
    await store.set({ resolvedVideoId });
  }

  const commitmentMet = (c) => !!c && c.requiredSec > 0 && c.watchedSec >= c.requiredSec;

  async function persistCommitment(force) {
    const now = Date.now();
    if (!force && now - lastPersist < 1500) return;
    lastPersist = now;
    await store.set({ commitment });
  }

  async function clearCommitment() {
    commitment = null;
    await store.set({ commitment: null });
  }

  // The teeth of strict mode. Returns true if it is redirecting the page.
  function enforceCommitment() {
    if (!strictOn() || !commitment) return false;
    if (commitmentMet(commitment)) { clearCommitment(); return false; }
    const onIt = isWatch() && currentVideoId() === commitment.videoId;
    if (onIt) return false;
    const t = Math.floor(commitment.watchedSec || 0);
    const url =
      `/watch?v=${commitment.videoId}` +
      (commitment.listId ? `&list=${commitment.listId}` : "") +
      (t ? `&t=${t}s` : "");
    location.replace(url); // replace() so Back can't escape to the page we left
    return true;
  }

  // The moment you land on a video in strict mode, you're committed to it —
  // unless you already finished or gave up on this exact video.
  function maybeCreateCommitment() {
    if (!strictActive() || commitment) return;
    const vid = currentVideoId();
    if (!vid || vid === resolvedVideoId) return;
    commitment = {
      videoId: vid,
      listId: new URLSearchParams(location.search).get("list") || "",
      requiredSec: 0,
      watchedSec: 0,
      createdAt: Date.now(),
    };
    persistCommitment(true);
  }

  function fmtClock(s) {
    s = Math.max(0, Math.round(s));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, "0")}`;
  }

  function ensureLockBar() {
    let bar = document.getElementById("ft-lock");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "ft-lock";
      document.documentElement.appendChild(bar);
    }
    return bar;
  }
  function teardownLockBar() {
    const bar = document.getElementById("ft-lock");
    if (bar) bar.remove();
    lockMode = null;
  }
  // setupLock kept as the public entry point used by the orchestration code.
  function setupLock() {
    if (!strictActive()) { teardownLockBar(); return; }
    maybeCreateCommitment();
    updateLock();
  }

  function updateLock() {
    if (!strictActive()) { teardownLockBar(); return; }
    maybeCreateCommitment();
    if (!commitment) return;
    const v = tracker?.video;
    const duration = v && isFinite(v.duration) ? v.duration : 0;
    if (duration && !commitment.requiredSec) {
      // Whichever comes first: your minimum-minutes floor, or most of a short video.
      commitment.requiredSec = Math.min(SETTINGS.minWatchMin * 60, duration * SETTINGS.minWatchPct);
    }
    const watched = Math.max(commitment.watchedSec || 0, tracker?.maxSec || 0);
    commitment.watchedSec = watched;

    if (commitmentMet(commitment)) { finishCommitment(); return; }
    persistCommitment(false);
    paintCountdown(watched); // patch-only update; never rebuilds the button
  }

  async function finishCommitment() {
    const vid = commitment?.videoId;
    await clearCommitment();
    await markResolved(vid); // don't re-lock this video on the next timeupdate
    const { stats = {} } = await store.get("stats");
    stats.committed = (stats.committed || 0) + 1;
    stats.streak = (stats.streak || 0) + 1;
    await store.set({ stats });
    showFinal("done");
  }

  async function giveUp() {
    // Breaking a commitment resets the streak — loss aversion is the lever.
    const vid = commitment?.videoId;
    await clearCommitment();
    await markResolved(vid); // critical: stops the instant re-lock on next timeupdate
    const { stats = {} } = await store.get("stats");
    stats.streak = 0;
    await store.set({ stats });
    showFinal("gaveup");
  }

  // --- Lock bar rendering: build the structure ONCE per mode, then patch -------
  let lockMode = null; // "count" | "done" | "gaveup"
  const R = 13, CIRC = 2 * Math.PI * R;

  function mountCountdown() {
    const bar = ensureLockBar();
    bar.className = "";
    bar.innerHTML = `
      <span class="ft-ring">
        <svg viewBox="0 0 32 32" aria-hidden="true">
          <circle class="ft-ring-bg" cx="16" cy="16" r="${R}"/>
          <circle class="ft-ring-fg" cx="16" cy="16" r="${R}" stroke-dasharray="${CIRC.toFixed(1)}" stroke-dashoffset="${CIRC.toFixed(1)}"/>
        </svg>
        <span class="ft-ring-ic">${ICON.lock}</span>
      </span>
      <span class="ft-lock-text" id="ft-lock-text">Starting your focus session…</span>
      <button class="ft-lock-abandon" id="ft-abandon" type="button">
        <span class="ft-abandon-fill"></span>
        <span class="ft-abandon-label">Hold to give up</span>
      </button>`;
    wireAbandon(bar.querySelector("#ft-abandon"));
    lockMode = "count";
  }

  function paintCountdown(watched) {
    if (lockMode !== "count") mountCountdown();
    const bar = document.getElementById("ft-lock");
    if (!bar) return;
    const req = commitment?.requiredSec || 0;
    const pct = req ? Math.min(1, watched / req) : 0;
    const fg = bar.querySelector(".ft-ring-fg");
    if (fg) fg.setAttribute("stroke-dashoffset", (CIRC * (1 - pct)).toFixed(1));
    const text = bar.querySelector("#ft-lock-text");
    if (text) {
      text.innerHTML = req
        ? `<b>${fmtClock(req - watched)}</b> left before you can move on`
        : "Starting your focus session…";
    }
  }

  function showFinal(kind) {
    const bar = ensureLockBar();
    if (kind === "done") {
      bar.className = "ft-released";
      bar.innerHTML = `
        <span class="ft-lock-ic ok">${ICON.check}</span>
        <span class="ft-lock-text"><b>Done.</b> You finished what you started.</span>
        <a class="ft-lock-go" href="/">Next${ICON.arrow}</a>`;
    } else {
      bar.className = "ft-gaveup";
      bar.innerHTML = `
        <span class="ft-lock-text">Commitment released. Streak reset to 0.</span>
        <a class="ft-lock-go ghost" href="/">Leave${ICON.arrow}</a>`;
    }
    lockMode = kind;
  }

  // Hold-to-give-up: deliberate friction so bailing is a choice, not a reflex.
  function wireAbandon(btn) {
    if (!btn) return;
    const fill = btn.querySelector(".ft-abandon-fill");
    const HOLD_MS = 3000;
    let start = 0, raf = 0, held = false;
    const tick = () => {
      const pct = Math.min(1, (performance.now() - start) / HOLD_MS);
      fill.style.width = `${pct * 100}%`;
      if (pct >= 1) { held = true; giveUp(); return; }
      raf = requestAnimationFrame(tick);
    };
    const begin = (e) => { e.preventDefault(); held = false; start = performance.now(); cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); };
    const cancel = () => { if (held) return; cancelAnimationFrame(raf); fill.style.width = "0%"; };
    btn.addEventListener("mousedown", begin);
    btn.addEventListener("touchstart", begin, { passive: false });
    window.addEventListener("mouseup", cancel);
    btn.addEventListener("mouseleave", cancel);
    btn.addEventListener("touchend", cancel);
  }

  // Guards: block in-app navigation away, plus a Back/popstate backstop.
  function installLockGuards() {
    document.addEventListener(
      "click",
      (e) => {
        if (!strictOn() || !commitment || commitmentMet(commitment)) return;
        const a = e.target.closest("a[href]");
        const isNext = e.target.closest(".ytp-next-button, .ytp-prev-button");
        let leaving = !!isNext;
        if (a) {
          try {
            const dest = new URL(a.href, location.origin);
            if (dest.hostname.endsWith("youtube.com")) {
              const destV = dest.searchParams.get("v");
              if (dest.pathname !== "/watch" || destV !== commitment.videoId) leaving = true;
            }
          } catch (_) {}
        }
        if (leaving) { e.preventDefault(); e.stopPropagation(); flashLock(); }
      },
      true
    );

    // Back/forward button: re-enforce immediately.
    window.addEventListener("popstate", () => setTimeout(enforceCommitment, 0));

    window.addEventListener("beforeunload", (e) => {
      if (strictOn() && commitment && !commitmentMet(commitment)) {
        e.preventDefault();
        e.returnValue = "";
      }
    });
  }

  function flashLock() {
    const bar = document.getElementById("ft-lock");
    if (!bar) return;
    bar.classList.remove("ft-flash");
    void bar.offsetWidth;
    bar.classList.add("ft-flash");
  }

  // ---------------------------------------------------------------------------
  // Orchestration + SPA navigation
  // ---------------------------------------------------------------------------
  async function applyAll() {
    if (enforceCommitment()) return; // dragging back to the committed video
    cleanChrome();
    applyBlankCanvas();
    if (isHome()) {
      await rebuildDeck();
      ensureCurrent();
      if (!currentCard) nudgeFeedRender(); // kick YouTube into rendering its feed
      renderDeck();
    } else {
      removeDeckEl();
    }
    if (isWatch()) { startTracking(); disableAutonav(); }
    setupLock();
  }

  document.addEventListener("yt-navigate-start", finalizeTracking);
  window.addEventListener("yt-navigate-finish", applyAll);
  window.addEventListener("beforeunload", finalizeTracking);

  // Re-render only when the pinned card has actually changed (avoids flicker).
  function refreshIfChanged() {
    ensureCurrent();
    const nextId = currentCard ? currentCard.videoId : "__loading__";
    if (nextId !== renderedId) renderDeck();
  }

  // YouTube injects tiles lazily; re-scan the pool as they arrive on home.
  const observer = new MutationObserver(() => {
    if (!SETTINGS.seriesMode) return;
    clearTimeout(observer._t);
    observer._t = setTimeout(() => {
      cleanChrome();
      applyBlankCanvas();
      if (isHome() && deckEl) rebuildDeck().then(refreshIfChanged);
    }, 300);
  });

  async function init() {
    await loadSettings();
    await loadCommitment();
    await loadSpotlightState();
    installLockGuards();
    document.addEventListener("keydown", onDeckKey, true);
    // In fullscreen, get out of the way completely — just the video.
    document.addEventListener("fullscreenchange", () => {
      document.documentElement.classList.toggle("ft-fs", !!document.fullscreenElement);
    });
    if (enforceCommitment()) return; // wrong video on load → bounce before doing anything
    observer.observe(document.documentElement, { childList: true, subtree: true });
    await applyAll();
    // Keep retrying in case the feed is slow to populate. While there's no pinned
    // card on home, actively jog the page so YouTube renders its feed rows.
    let tries = 0;
    const t = setInterval(() => {
      if (isWatch()) { startTracking(); setupLock(); updateLock(); disableAutonav(); }
      if (isHome() && !currentCard) {
        nudgeFeedRender();
        rebuildDeck().then(refreshIfChanged);
      }
      if (++tries > 45) clearInterval(t);
    }, 700);
  }

  init();
})();
