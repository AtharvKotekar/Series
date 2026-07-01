# FocusTube — Series Mode for YouTube

Replaces YouTube's infinite homepage feed with a **one-card-at-a-time deck**.
No grid of 100 options — just the top card. Watch it, or pass to the next. It's
scarcity by design: one thing in front of you, you engage with it or move on.
As you watch, it **learns what's worth surfacing** and quietly reshapes the deck.

## What it does

- **Home becomes a deck** — the recommendation grid is replaced by a single
  card (with a stacked look behind it). One video at a time. "Watch this" opens
  it; "Not for me" deals the next card.
- **Series first** — the deck ranks playlists, multi-part series ("Part 3 /
  Episode 5 / Lecture 2"), and long-form to the top so you flow through
  sequential, hard-to-skim content.
- **Watch tracking** — measures how much of each video you actually finish.
- **Learns from skips vs. completions** — watch > 70% → "liked" (channel +1);
  watch < 30% → "skipped" (channel −1); passing a card nudges it down a touch.
  Heavily-skipped channels (−2 or worse) drop out of the deck entirely.
- **No "Up next" / Shorts** — the autoplay sidebar and Shorts are hidden too
  (playlists are kept on watch pages).
- **Auto-next** — flows you into the next video of a playlist when one ends.

### Strict Mode (the commitment device)

The deck removes choice paralysis, but skipping is still free. Strict Mode makes
the current video the only path forward — and it's **refresh-proof and
back-button-proof** because the commitment is saved to storage and re-enforced on
every page load and navigation:

- The deck's "Not for me" button disappears — one card, one option: **Watch this**.
- The moment you open a video you're *committed* to it. You must watch a minimum
  (default **10 minutes or 80% of the video, whichever is shorter**) before
  you're released.
- **You cannot leave.** Hit back, refresh, retype the URL, click another video,
  open the homepage — the page is dragged straight back to your committed video,
  resuming where you left off. Watch progress is persisted, so a refresh can't
  reset it.
- Scrubbing *ahead* snaps back (no fake-completing). A floating bar shows a
  progress ring and `4:12 left before you can move on`.
- Escape hatch with a cost: **hold "Give up" for 3s** — it resets your streak to 0.
- Every video you finish extends your **Streak**; the popup also shows total
  **Finished** and **Watched** time.

Set the minimum minutes in the popup. Strict Mode is **off by default**. Turning
it off releases any active commitment.

> Note: nothing in a browser extension can stop you from closing the tab or
> quitting the browser — that's the one true escape, and it's deliberate. Strict
> Mode kills every *in-YouTube* exit, which is where the slips actually happen.

### Blank Canvas

Hides everything but the deck/player and the search bar — no left guide, no
related, no comments, no chips, no Shorts. Just you and the one thing in front of
you. **Off by default.**

## Install (Chrome / Edge / Brave — takes 30 seconds)

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select this folder: `FocusTube`.
5. Open YouTube. You'll see the Focus Queue panel bottom-right. Click the
   toolbar icon for the dashboard and settings.

## Tuning

Click the FocusTube toolbar icon to toggle each feature, see your liked/skipped
stats, view your channel rankings, and reset the learning data.

## Honest limitations

- It cannot change YouTube's *server-side* algorithm — that data lives on
  Google's side. FocusTube controls what you **see**: it filters and reorders the
  page locally and curates its own queue from your real watch behaviour. The more
  you watch through it, the sharper its picture of what's worth your time.
- YouTube changes its HTML often. If filtering ever stops working after a YouTube
  update, the CSS selectors in `content.js` (`readTile`, `cleanFeed`) are where to
  patch.
- All data stays on your machine (`chrome.storage.local`). Nothing is sent
  anywhere.

## Files

| File | Role |
|------|------|
| `manifest.json` | Extension manifest (MV3) |
| `background.js` | Initialises default settings/storage |
| `content.js` | Feed cleaning, series detection, watch tracking, queue panel |
| `content.css` | Injected styles + the Focus Queue panel |
| `popup.html/css/js` | Toolbar dashboard & settings |
