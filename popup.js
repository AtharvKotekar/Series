// FocusTube — popup dashboard logic

const $ = (sel) => document.querySelector(sel);

async function load() {
  const { settings = {}, channels = {}, stats = { liked: 0, skipped: 0, totalWatchedSec: 0 } } =
    await chrome.storage.local.get(["settings", "channels", "stats"]);

  // Stats — videos actually finished (committed or watched in full)
  $("#stat-committed").textContent = Math.max(stats.committed || 0, stats.liked || 0);

  // Toggles. strictMode defaults OFF; the rest default ON.
  const defaultOff = new Set(["strictMode"]);
  document.querySelectorAll("input[data-key]").forEach((input) => {
    const key = input.dataset.key;
    input.checked = defaultOff.has(key) ? settings[key] === true : settings[key] !== false;
    input.onchange = async () => {
      const { settings: cur = {} } = await chrome.storage.local.get("settings");
      cur[key] = input.checked;
      await chrome.storage.local.set({ settings: cur });
      if (key === "seriesMode") reflectMaster(input.checked);
    };
  });

  // Master on/off reflects across the whole panel.
  reflectMaster(settings.seriesMode !== false);

  // Minimum-watch minutes (strict mode)
  const minInput = $("#minWatchMin");
  if (minInput) {
    minInput.value = settings.minWatchMin ?? 10;
    minInput.onchange = async () => {
      const v = Math.max(1, Math.min(60, parseInt(minInput.value, 10) || 5));
      minInput.value = v;
      const { settings: cur = {} } = await chrome.storage.local.get("settings");
      cur.minWatchMin = v;
      await chrome.storage.local.set({ settings: cur });
    };
  }

  // OpenAI key (for Text mode)
  const oaInput = $("#openaiKey");
  const oaStatus = $("#openai-status");
  if (oaInput) {
    oaInput.value = settings.openaiKey || "";
    const reflect = () => {
      const has = !!oaInput.value.trim();
      oaStatus.textContent = has ? "Saved" : "";
      oaStatus.className = "keyfield-badge" + (has ? " ok" : "");
    };
    reflect();
    const save = async () => {
      const { settings: cur = {} } = await chrome.storage.local.get("settings");
      cur.openaiKey = oaInput.value.trim();
      await chrome.storage.local.set({ settings: cur });
      reflect();
    };
    oaInput.addEventListener("change", save);
    oaInput.addEventListener("blur", save);
  }
}

function reflectMaster(on) {
  $("#master-state").textContent = on ? "On" : "Off";
  $("#body").classList.toggle("off", !on);
}

$("#reset").addEventListener("click", async () => {
  if (!confirm("Reset all Series learning data (watch history, channel scores, queue)?")) return;
  await chrome.storage.local.set({
    videos: {},
    channels: {},
    stats: { liked: 0, skipped: 0, totalWatchedSec: 0, committed: 0, streak: 0 },
    commitment: null,
    currentCard: null,
    seenIds: [],
    insights: {},
    watchLater: [],
  });
  load();
});

load();
