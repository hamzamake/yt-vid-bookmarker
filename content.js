// Auto-bookmarks the current timestamp of a YouTube video once playback
// passes 10 seconds and you've watched 10 seconds without skipping around, keeps it updated as you watch, jumps back to it when you
// reopen the video, and deletes it when the video finishes or you leave it in
// its last 10 seconds. Shorts are ignored.
// Jumping far from the bookmark only moves it once you keep watching there.
// Press B to jump back to the bookmark. "Hold bookmark" (Shift+Space, or the button next to the title)
// stops it moving while you rewatch an earlier part, until B or you watch past it.
//
// Each bookmark is stored under its own key ("bm:<videoId>") so a save is a
// single write that goes out immediately, even while the tab is closing.

(() => {
const MIN_VIDEO_TIME = 10;   // video time (seconds) that must be passed before bookmarking
const MIN_WATCH = 10;        // real seconds watched without seeking before a new bookmark is made (skimming doesn't count)
const SAVE_EVERY_MS = 2_000; // how often to update the bookmark afterwards
const TICK_MS = 1_000;
const RESUME_GUARD_MS = 5_000; // after resuming, keep overriding YouTube's own resume this long
const MAX_CORRECTIONS = 3;     // stop fighting after this many re-seeks (e.g. SponsorBlock skips)
const JUMP_DISTANCE = 30;      // seconds away from the bookmark that count as a big jump
const JUMP_CONFIRM = 10;       // seconds you must keep watching after a big jump before it's saved
const END_MARGIN = 10;         // leaving a video with this many seconds or fewer left counts as finished

let currentId = null;
let active = false;       // saving updates for this video
let last = null;          // latest position seen for the current video
let title = "";           // last known title of the current video
let linkTime = null;      // start time in the URL this video was opened with (?t= / ?start=)
let markerTime = null;    // bookmarked time to show on the progress bar
let lastSave = 0;
let saved = null;         // last bookmark loaded or written by this tab
let lookupDone = false;   // finished checking storage for an existing bookmark
let resumeTo = null;      // saved time to jump to, while resuming
let resumeDuration = 0;   // saved duration, to make sure the player has the right video
let resumeSeeked = false; // already jumped to resumeTo
let resumeUntil = 0;      // end of the guard window (0 = not counting down yet)
let resumeLastTime = null; // where the video was at the last check while guarding the resume
let corrections = 0;
let awayAt = null;        // position when the tab was hidden while paused, to restore if YouTube reloads the video
let stayPausedUntil = 0;  // synced while paused: undo YouTube starting the video until then
let mismatchSince = 0;    // when the player's video length first didn't match the bookmark
let finished = false;     // video played to the end and its bookmark was deleted
let removed = false;      // bookmark was removed elsewhere (website, popup): don't bring it back
let excluded = false;     // you chose "Don't bookmark" for this video
let held = false;         // "Hold bookmark" is on: rewatching an earlier part, don't move the bookmark
let prevTime = null;      // video time at the last record, to measure uninterrupted watching
let watched = 0;          // seconds actually watched since the last seek
let pendingJump = false;  // jumped far from the bookmark, waiting to see if you stay there
let toastTimer = 0;

const log = (...args) => console.log("[YT Bookmarker]", ...args);
const keyFor = (id) => `bm:${id}`;
const EXCLUDED = "excluded"; // {videoId: title} of videos never to bookmark, kept only on this PC

// When the extension is reloaded or updated, a fresh copy of this script is
// injected into open tabs. The old copy can no longer reach storage, so it
// steps aside: only the newest copy (whose token is on <html>) does anything.
const instance = Math.random().toString(36).slice(2);
document.documentElement.dataset.ytbInstance = instance;
let dead = false;
function alive() {
  if (dead) return false;
  let ok = document.documentElement.dataset.ytbInstance === instance;
  try { ok = ok && !!chrome.runtime?.id; } catch { ok = false; }
  if (!ok) {
    dead = true;
    clearInterval(timer);
    log("stopped (a newer copy of the extension took over)");
  }
  return ok;
}
// Add an event listener that only runs while this copy is alive.
function on(target, type, fn, capture = false) {
  target.addEventListener(type, (e) => { if (alive()) fn(e); }, capture);
}

function inMiniplayer() {
  const player = document.querySelector("#movie_player");
  return !!player && !!player.closest("ytd-miniplayer");
}

// Regular /watch pages, plus the miniplayer while you browse. Shorts never count.
function getVideoId() {
  if (location.pathname === "/watch") return new URLSearchParams(location.search).get("v");
  if (inMiniplayer()) {
    const flexy = document.querySelector("ytd-watch-flexy");
    return (flexy && flexy.getAttribute("video-id")) || null;
  }
  return null;
}

function getPlayer() {
  const player = document.querySelector("ytd-watch-flexy #movie_player") ||
                 document.querySelector("#movie_player");
  // Never use the Shorts player, even if YouTube left it in the page.
  if (!player || player.closest("ytd-shorts, ytd-reel-video-renderer")) return null;
  return player;
}

function getVideo() {
  const player = getPlayer();
  return player && player.querySelector("video.html5-main-video, video");
}

function isAdPlaying() {
  const player = getPlayer();
  return !!player && (player.classList.contains("ad-showing") ||
                      player.classList.contains("ad-interrupting"));
}

// Right after switching videos the URL changes before the player does, so make
// sure the player is really on this video (stops the old video's time leaking in).
function playerIsOn(id) {
  const flexy = document.querySelector("ytd-watch-flexy");
  const playing = flexy && flexy.getAttribute("video-id");
  return !playing || playing === id;
}

// The real video (not an ad, not the previous video) is loaded and seekable.
function videoReady(video) {
  return !!video && !!currentId && getVideoId() === currentId && !isAdPlaying() &&
         playerIsOn(currentId) && video.readyState >= 1 &&
         isFinite(video.duration) && video.duration > 0;
}

function readTitle() {
  if (location.pathname !== "/watch") return "";
  const el = document.querySelector("ytd-watch-metadata h1 yt-formatted-string") ||
             document.querySelector("h1.ytd-watch-metadata") ||
             document.querySelector("h1.title");
  return (el && el.textContent.trim()) ||
         document.title.replace(/^\(\d+\)\s*/, "").replace(/ - YouTube$/, "").trim();
}

function storageError(err) {
  log("storage failed", err);
}

async function readBookmark(id) {
  try {
    const result = await chrome.storage.local.get([keyFor(id), EXCLUDED]);
    return { b: result[keyFor(id)], excluded: !!result[EXCLUDED]?.[id] };
  } catch (err) {
    storageError(err);
    return {};
  }
}

function writeBookmark(b) {
  try {
    chrome.storage.local.set({ [keyFor(b.id)]: b }).catch(storageError);
  } catch (err) {
    storageError(err);
  }
}

function removeBookmark(id) {
  try {
    chrome.storage.local.remove(keyFor(id)).catch(storageError);
  } catch (err) {
    storageError(err);
  }
}

// Remember where the current video is. Runs on every timeupdate, which keeps
// firing in background tabs (unlike timers, which Chrome slows way down).
function record() {
  const video = getVideo();
  if (!videoReady(video) || !lookupDone || resumeTo != null || finished) return;
  trackWatching(video);
  const t = readTitle();
  if (t && t !== "YouTube") title = t;
  last = {
    id: currentId,
    title: title || "YouTube video",
    time: Math.floor(video.currentTime),
    duration: Math.floor(video.duration),
    link: linkTime,
  };
}

// Count how long you've watched without seeking (in real seconds, so 2x speed
// still means 10 real seconds). Normal playback moves forward a little each
// update; going backwards or leaping ahead was a seek.
function trackWatching(video) {
  const t = video.currentTime;
  const rate = video.playbackRate || 1;
  const step = prevTime == null ? -1 : t - prevTime;
  const playing = step >= 0 && step < 5 * rate;
  if (playing) watched += step / rate;
  else watched = 0;
  // Watched your way back up to a held bookmark: carry on bookmarking from there.
  if (held && playing && markerTime != null && prevTime < markerTime && t >= markerTime) {
    held = false;
    toast(`Caught up with your bookmark · bookmarking again`);
  }
  prevTime = t;
}

// Far away from the bookmark and not watched there long enough to count yet.
function isUnconfirmedJump(time) {
  return markerTime != null && Math.abs(time - markerTime) > JUMP_DISTANCE &&
         watched < JUMP_CONFIRM;
}

// Write the latest recorded position to storage.
function flush() {
  if (!active || !last || excluded || held) return;
  if (last.id === currentId && isUnconfirmedJump(last.time)) return;
  // Timer, hide and unload events can all fire without any new progress.
  if (saved && last.time === saved.time && last.duration === saved.duration &&
      last.title === saved.title && last.link === saved.link) return;
  saved = last;
  writeBookmark({ ...last, updatedAt: Date.now() });
  lastSave = Date.now();
  if (last.id === currentId) markerTime = last.time;
}

// Record the position and save it when it's time to.
function update() {
  record();
  if (!last || last.id !== currentId || finished || removed || excluded || held) return;
  if (!active && last.time > MIN_VIDEO_TIME && watched >= MIN_WATCH) {
    active = true;
    log(`bookmarking ${currentId} at ${formatTime(last.time)}`);
    flush();
  } else if (active) {
    const pending = isUnconfirmedJump(last.time);
    if (pending !== pendingJump) {
      pendingJump = pending;
      if (pending) {
        toast(`Bookmark kept at ${formatTime(markerTime)} · watch ${JUMP_CONFIRM}s here to move it · B to go back`);
      } else if (markerTime != null && Math.abs(last.time - markerTime) > JUMP_DISTANCE) {
        toast(`Bookmark moved to ${formatTime(last.time)}`);
        flush();
      }
    }
    if (Date.now() - lastSave >= SAVE_EVERY_MS) flush();
  }
}

// Leaving the video (another video, home page, closing the tab): if it was
// nearly over, count it as watched and delete its bookmark instead of saving.
function leave() {
  if (active && !held && last && last.duration && last.duration - last.time <= END_MARGIN) {
    removeBookmark(last.id);
    log(`left ${last.id} near the end, bookmark deleted`);
    active = false;
    last = null;
    return;
  }
  flush();
}

// Record and save right now (pause, seek, tab hidden, closing, ...).
function saveNow() {
  record();
  flush();
}

// Jump to the saved time, and keep winning for a few seconds in case YouTube
// applies its own (sometimes broken) resume position after us.
function tryResume() {
  if (resumeTo == null) return;
  const video = getVideo();
  if (!videoReady(video)) return;

  const now = Date.now();
  if (resumeDuration && Math.abs(video.duration - resumeDuration) > 2) {
    // Usually the old video is still loaded for a moment; if the length stays
    // different (e.g. the uploader edited the video), give up on resuming.
    if (!mismatchSince) mismatchSince = now;
    else if (now - mismatchSince > 5_000) endResume();
    return;
  }
  mismatchSince = 0;

  if (!resumeSeeked) {
    resumeSeeked = true;
    video.currentTime = resumeTo;
    log(`resumed ${currentId} at ${formatTime(resumeTo)}`);
    toast(`Resumed at ${formatTime(resumeTo)}`);
    return;
  }
  // Only count the guard down once the video is actually playing on screen.
  // Restored and background tabs don't start until you look at them, and
  // that's when YouTube applies its own resume position.
  // Buffering doesn't count: an unloaded tab can take a while to get going.
  if (!resumeUntil && !video.paused && video.readyState >= 3 && !document.hidden) resumeUntil = now + RESUME_GUARD_MS;
  if ((resumeUntil && now > resumeUntil) || corrections >= MAX_CORRECTIONS) return endResume();

  // Playing on from the bookmark is fine; only a sudden jump means YouTube
  // moved it. Then put it back where it was.
  const t = video.currentTime;
  const expected = resumeLastTime ?? resumeTo;
  const step = t - expected;
  if (step < -1 || step > 5 * (video.playbackRate || 1)) {
    corrections++;
    video.currentTime = expected;
    log(`YouTube moved the video, jumping back to ${formatTime(Math.floor(expected))}`);
    toast(`YouTube moved the video · back to ${formatTime(Math.floor(expected))}`);
  } else {
    resumeLastTime = t;
  }
}

function endResume() {
  resumeTo = null;
  resumeSeeked = false;
  resumeUntil = 0;
  resumeLastTime = null;
  mismatchSince = 0;
  awayAt = null;
}

// Chrome or YouTube can unload a paused video in a tab you left, and YouTube
// then reloads it at an older position. Coming back, guard where you were the
// same way as when a video is opened.
function guardReturn() {
  const was = awayAt;
  awayAt = null;
  if (!was || was.id !== currentId || !active || resumeTo != null) return;
  resumeTo = was.time;
  resumeDuration = was.duration;
  resumeSeeked = true; // normally still there, so only move it if YouTube did
  corrections = 0;
  tryResume();
}

// Blue marker on the progress bar at the bookmarked time. Re-drawn every tick
// because YouTube rebuilds the progress bar (ads, chapters, SponsorBlock, ...).
function drawMarker() {
  const player = getPlayer();
  const video = getVideo();
  const bar = player && player.querySelector(".ytp-progress-bar");
  let marker = document.querySelector(".ytb-bookmark-marker");

  const duration = video && video.duration;
  if (markerTime == null || !currentId || !bar || isAdPlaying() || !isFinite(duration) || duration <= 0) {
    if (marker) marker.remove();
    return;
  }
  if (!marker || marker.parentElement !== bar) {
    if (marker) marker.remove();
    marker = document.createElement("div");
    marker.className = "ytb-bookmark-marker";
    bar.appendChild(marker);
  }
  marker.style.left = `${Math.min(100, (markerTime / duration) * 100)}%`;
  marker.title = `Bookmarked at ${formatTime(markerTime)}`;
}

// Blue time display ("3:21 / 10:05"). The flag lives on <html> so YouTube
// re-rendering the player can't wipe it.
function setTimeDisplayBlue(on) {
  document.documentElement.toggleAttribute("data-ytb-bookmarked", on);
}

// Amber time display while a big jump is waiting to be confirmed.
function setTimeDisplayPending(on) {
  document.documentElement.toggleAttribute("data-ytb-pending", on);
}

// Short message in the corner of the player.
function toast(text) {
  const player = getPlayer();
  if (!player) return;
  let el = player.querySelector(".ytb-toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "ytb-toast";
    player.appendChild(el);
  }
  el.textContent = text;
  el.classList.add("ytb-show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("ytb-show"), 4_000);
}

// B: jump back to the bookmark (e.g. after skipping ahead by accident).
function jumpToBookmark() {
  const video = getVideo();
  if (markerTime == null || !videoReady(video)) return false;
  endResume();
  video.currentTime = markerTime;
  toast(`Back to bookmark at ${formatTime(markerTime)}${held ? " · bookmarking again" : ""}`);
  held = false;
  return true;
}

// The Hold / Don't bookmark buttons, in two places: the right end of the video
// title (above Like/Share), and the player's control bar right after the time,
// where they show and hide (and go fullscreen) along with YouTube's controls.
function drawButtons() {
  const ready = !!currentId && lookupDone;
  const row = ready && location.pathname === "/watch" && document.querySelector("ytd-watch-metadata #title");
  drawButtonBox("ytb-buttons", row, null, false);
  const time = ready && getPlayer()?.querySelector(".ytp-time-display");
  drawButtonBox("ytb-player-buttons", time && time.parentElement, time, true);
}

// Keep one box of buttons in parent (after anchor, or at the end), rebuilding
// it if YouTube re-rendered that spot or an older copy of this script made it.
function drawButtonBox(cls, parent, anchor, short) {
  let box = document.querySelector("." + cls);
  if (!parent) {
    if (box) box.remove();
    return;
  }
  const misplaced = !box || box.parentElement !== parent ||
                    (anchor && box.previousElementSibling !== anchor);
  if (misplaced || box.dataset.instance !== instance) {
    if (box) box.remove();
    box = document.createElement("div");
    box.className = cls;
    box.dataset.instance = instance;
    for (const fn of [toggleHold, toggleExcluded]) {
      const btn = document.createElement("button");
      btn.className = "ytb-btn";
      // Don't take focus on click, or Space would press this button instead of pausing.
      on(btn, "mousedown", (e) => e.preventDefault());
      on(btn, "click", (e) => { e.stopPropagation(); fn(); });
      box.appendChild(btn);
    }
    if (anchor) anchor.after(box);
    else parent.appendChild(box);
  }
  const [hold, exclude] = box.children;
  hold.hidden = !canHold();
  setButton(hold, held,
    held ? "▶ Bookmark from here" + (short ? "" : " (Shift+Space)") : "⏸ Hold bookmark" + (short ? "" : " (Shift+Space)"),
    held
      ? `Bookmark held at ${formatTime(markerTime)}. Press B to go back to it, or click / press Shift+Space to bookmark from here instead.`
      : "Keep the bookmark where it is while you rewatch an earlier part (Shift+Space). B or watching past it turns bookmarking back on.");
  setButton(exclude, excluded, excluded ? "Bookmark this video" : "🚫 Don't bookmark", excluded
    ? "This video is never bookmarked. Click to bookmark it again."
    : "Never bookmark this video (remembered on this PC only)");
}

function setButton(btn, lit, text, tip) {
  if (btn.textContent !== text) btn.textContent = text;
  btn.title = tip;
  btn.classList.toggle("ytb-on", lit);
}

// Holding only makes sense once there's a bookmark to hold.
function canHold() {
  return held || (!excluded && !finished && active && markerTime != null);
}

function toggleHold() {
  if (!canHold()) return false;
  if (held) {
    held = false;
    // Start the "kept watching" count over, so the bookmark only moves here
    // after you actually watch here (same as any big jump).
    prevTime = null;
    watched = 0;
    toast("Bookmarking again from here");
  } else {
    saveNow(); // pin the bookmark to exactly where you are first
    held = true;
    pendingJump = false;
    toast(`Bookmark held at ${formatTime(markerTime)} · press B to go back to it`);
  }
  drawButtons();
  return true;
}

async function toggleExcluded() {
  const id = currentId;
  if (!id) return;
  try {
    const { [EXCLUDED]: list = {} } = await chrome.storage.local.get(EXCLUDED);
    const adding = !(id in list);
    if (adding) list[id] = title || readTitle() || "YouTube video";
    else delete list[id];
    // Exclude first, so this tab stops saving before its bookmark goes.
    await chrome.storage.local.set({ [EXCLUDED]: list });
    if (adding) await chrome.storage.local.remove(keyFor(id));
  } catch (err) {
    storageError(err);
  }
}

function formatTime(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function switchTo(id) {
  // Save exactly where the previous video was left (or drop it if nearly done).
  leave();

  currentId = id;
  active = false;
  finished = false;
  removed = false;
  excluded = false;
  held = false;
  last = null;
  title = "";
  markerTime = null;
  lastSave = 0;
  saved = null;
  lookupDone = false;
  corrections = 0;
  stayPausedUntil = 0;
  prevTime = null;
  watched = 0;
  pendingJump = false;
  endResume();
  if (!id) return;

  const params = new URLSearchParams(location.search);
  linkTime = params.get("t") || params.get("start");

  readBookmark(id).then(({ b, excluded: skip }) => {
    if (id !== currentId || dead) return;
    excluded = !!skip;
    if (b && !excluded) {
      // Already bookmarked: keep it updated from the start.
      saved = b;
      active = true;
      title = b.title || "";
      markerTime = b.time;
      // A link with its own start time (e.g. ...&t=90s) wins over the bookmark,
      // but only if it's a new link. A restored, reloaded or back-navigated tab
      // still has the link it was first opened with, so the bookmark wins there.
      const newLink = linkTime != null && linkTime !== b.link;
      if (!newLink && b.time > 0) {
        resumeTo = b.time;
        resumeDuration = b.duration;
        tryResume();
      }
    }
    lookupDone = true;
  });
}

// Started watching again after it finished (replay or rewind).
function checkReplay() {
  const video = getVideo();
  if (finished && videoReady(video) && video.currentTime < video.duration - 5) finished = false;
}

function tick() {
  if (!alive()) return;
  const id = getVideoId();
  if (id !== currentId) switchTo(id);
  if (id) {
    tryResume();
    checkReplay();
    update();
  }
  setTimeDisplayBlue(!!id && !finished && (active || markerTime != null));
  setTimeDisplayPending(!!id && !finished && pendingJump);
  drawMarker();
  drawButtons();
}

// YouTube is a single-page app, so react to its navigation events
// and also run on a timer.
const timer = setInterval(tick, TICK_MS);
on(document, "yt-navigate-finish", tick);
tick();
log("loaded");

// Video events don't bubble, so listen in the capture phase.
for (const type of ["loadedmetadata", "canplay", "playing"]) {
  on(document, type, (e) => {
    if (resumeTo != null && e.target === getVideo()) tryResume();
  }, true);
}
on(document, "timeupdate", (e) => {
  if (e.target !== getVideo()) return;
  if (getVideoId() !== currentId) return tick();
  tryResume();
  checkReplay();
  update();
}, true);

// YouTube can start a paused video when a synced time moves it. Pause it again,
// unless you just clicked or pressed a key here (then it was you).
on(document, "play", (e) => {
  if (Date.now() < stayPausedUntil && e.target === getVideo() && getVideoId() === currentId &&
      !navigator.userActivation.isActive) e.target.pause();
}, true);

// If you seek yourself while we're resuming, stop overriding you.
on(document, "mousedown", (e) => {
  // Outside the player counts too: timestamps in comments, chapters, the transcript.
  if (resumeSeeked && e.target.closest &&
      (e.target.closest(".ytp-progress-bar-container") || !e.target.closest("#movie_player"))) endResume();
}, true);
on(document, "keydown", (e) => {
  // Only keys that seek: Space or K to start playing must not drop the guard.
  if (resumeSeeked && !isTyping(e) && /^(Arrow(Left|Right)|Home|End|[jl0-9,.])$/i.test(e.key)) endResume();
  // B jumps back to the bookmark, unless you're typing somewhere.
  if (isTyping(e) || e.key?.toLowerCase() !== "b" || e.ctrlKey || e.altKey || e.metaKey) return;
  if (jumpToBookmark()) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

function isTyping(e) {
  const t = e.target;
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

// Shift+Space holds the bookmark. YouTube treats Shift+Space like Space
// (play/pause), so swallow it on window in the capture phase, before any of
// YouTube's handlers, keydown and keyup both. Plain Space is left alone.
const isHoldKey = (e) => e.code === "Space" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
for (const type of ["keydown", "keypress", "keyup"]) {
  on(window, type, (e) => {
    if (!isHoldKey(e) || isTyping(e) || !getVideoId()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (type !== "keydown" || e.repeat) return;
    if (!toggleHold()) toast("No bookmark to hold yet");
  }, true);
}

// This video's bookmark was changed somewhere else while it's open here.
chrome.storage.onChanged.addListener((changes) => {
  if (!alive() || !currentId) return;
  // Excluded or un-excluded in the popup while it's open here.
  if (EXCLUDED in changes) {
    const now = !!changes[EXCLUDED].newValue?.[currentId];
    if (now !== excluded) {
      excluded = now;
      saved = null;
      held = false;
      active = false;
      removed = false;
      last = null;
      markerTime = null;
      pendingJump = false;
      endResume();
      toast(now ? "Won't bookmark this video" : "Bookmarking this video again");
      tick();
    }
  }
  const change = changes[keyFor(currentId)];
  if (!change || excluded) return;
  const b = change.newValue;

  // Removed (on the website or in the popup): stop saving it, or the next save
  // would bring it right back. Opening the video again starts over.
  if (!b) {
    saved = null;
    if (finished || removed || !active) return;
    removed = true;
    held = false;
    active = false;
    last = null;
    markerTime = null;
    pendingJump = false;
    endResume();
    removeBookmark(currentId); // in case a save from this tab slipped in after
    toast("Bookmark removed · reopen the video to bookmark it again");
    return;
  }
  // Put back (the popup's Undo): carry on saving.
  const websiteEdit = b.editedAt && b.editedAt !== change.oldValue?.editedAt;
  if (removed && !websiteEdit) {
    removed = false;
    active = true;
    markerTime = b.time;
    return;
  }
  // Added or re-timed on the website: go to that time, or this tab would save
  // its old position right over it.
  if (!websiteEdit) return;
  saved = b;
  removed = false;
  finished = false;
  corrections = 0;
  prevTime = null;
  watched = 0;
  active = true;
  held = false;
  last = null; // the old position, don't save it
  markerTime = b.time;
  pendingJump = false;
  endResume();
  resumeTo = b.time;
  resumeDuration = b.duration;
  if (getVideo()?.paused) stayPausedUntil = Date.now() + RESUME_GUARD_MS;
  tryResume();
  toast(`Bookmark changed on the website, moved to ${formatTime(b.time)}`);
});

// Any seek starts the "kept watching" count over.
on(document, "seeking", (e) => {
  if (e.target === getVideo()) { prevTime = null; watched = 0; }
}, true);

// Video finished: delete its bookmark.
on(document, "ended", (e) => {
  const video = getVideo();
  if (e.target !== video || !videoReady(video)) return;
  if (video.duration - video.currentTime > 1 || held) return;
  finished = true;
  active = false;
  last = null;
  markerTime = null;
  pendingJump = false;
  endResume();
  removeBookmark(currentId);
  log(`finished ${currentId}, bookmark deleted`);
}, true);

// Save right away when pausing, seeking, switching tabs, minimizing or closing.
on(document, "pause", (e) => { if (e.target === getVideo()) saveNow(); }, true);
on(document, "seeked", (e) => { if (e.target === getVideo()) saveNow(); }, true);
on(document, "visibilitychange", () => {
  if (!document.hidden) return guardReturn();
  saveNow();
  awayAt = resumeTo == null && getVideo()?.paused ? last : null;
});
// Started from the media keys while hidden: it's moving on, so the old spot is stale.
on(document, "playing", () => { if (document.hidden) awayAt = null; }, true);
on(window, "pagehide", () => { record(); leave(); });
on(window, "beforeunload", () => { record(); leave(); });

})();
