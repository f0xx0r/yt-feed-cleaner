// ==UserScript==
// @name         YouTube Feed Cleaner (Age, Watched, Auto-Dubbed)
// @namespace    https://github.com/coblah/yt-feed-cleaner
// @version      1.3.1
// @description  Hides old videos, videos watched above a percentage threshold, and auto-dubbed videos on YouTube (skips channel, history and playlist pages)
// @homepageURL  https://github.com/coblah/yt-feed-cleaner
// @supportURL   https://github.com/coblah/yt-feed-cleaner/issues
// @downloadURL  https://raw.githubusercontent.com/coblah/yt-feed-cleaner/main/yt-feed-cleaner.user.js
// @updateURL    https://raw.githubusercontent.com/coblah/yt-feed-cleaner/main/yt-feed-cleaner.user.js
// @match        *://www.youtube.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Settings (change these from the Violentmonkey menu; they survive updates)
  // ---------------------------------------------------------------------------

  const DEFAULTS = {
    hideOld: true,
    minAgeMonths: 12, // YouTube shows "1 year ago" for anything 12-23 months old
    hideWatched: true,
    watchedThresholdPercent: 75,
    watchedMaxAgeDays: 60,
    hideDubbed: true,
    debugMode: false, // dim + outline cards instead of hiding them, and log why
  };

  const SETTINGS_KEY = 'yt_cleaner_settings_v1';
  const WATCHED_STORAGE_KEY = 'yt_recently_watched_v2';
  const DAY_MS = 24 * 60 * 60 * 1000;
  const SAVE_INTERVAL_MS = 5000;

  const settings = { ...DEFAULTS, ...(GM_getValue(SETTINGS_KEY, {}) || {}) };

  function saveSettings() {
    GM_setValue(SETTINGS_KEY, { ...settings });
  }

  // Outermost element wins when these are nested (e.g. a lockup inside a rich item).
  const CARD_SELECTORS = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-reel-item-renderer',
    'yt-lockup-view-model',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
  ].join(',');

  // Text in these parts of a card is never used for age/dub detection.
  const IGNORED_TEXT_SELECTORS = [
    'h3',
    '#video-title',
    '#video-title-link',
    '[class*="__title"]',
    '#description-text',
    '.metadata-snippet-container',
    '#channel-name',
  ].join(',');

  // Matches "2 years ago", "Streamed 3 years ago", "7 yr ago", "7y ago", "5 mo ago", "11 months ago".
  const AGE_REGEX = /(?:^|\s)(\d+)\s*(years?|yrs?|y|months?|mos?)\s+ago$/i;
  const DUB_TEXT_REGEX = /^(?:auto[- ]?dubbed|ai[- ]dubbed|dubbed)$/i;
  const DUB_LABEL_REGEX = /\b(?:auto[- ]?dubbed|ai[- ]dubbed)\b/i;
  const DUB_DATA_REGEX = /"isDubbed"\s*:\s*true|"dubbed"\s*:\s*true|AUTO_DUB|DUBBED_AUDIO/i;

  // ---------------------------------------------------------------------------
  // Page helpers
  // ---------------------------------------------------------------------------

  function isSkippedPage() {
    const p = location.pathname;
    return (
      p.startsWith('/@') ||
      p.startsWith('/channel/') ||
      p.startsWith('/c/') ||
      p.startsWith('/user/') ||
      p.startsWith('/playlist') ||
      p === '/feed/history' ||
      p === '/feed/library' ||
      p === '/feed/you' ||
      p === '/feed/playlists'
    );
  }

  function getPlayerElement() {
    return document.getElementById('movie_player');
  }

  function getMainVideo() {
    return (
      document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('#movie_player video')
    );
  }

  function isAdPlaying() {
    const p = getPlayerElement();
    return !!p && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting'));
  }

  // Only trusts an ID when the URL and the player agree, so progress can't be
  // filed under the wrong video while YouTube is switching between videos.
  function getCurrentVideoId() {
    if (location.pathname !== '/watch') return null;
    const urlId = new URLSearchParams(location.search).get('v');
    let playerId = null;
    try {
      const p = getPlayerElement();
      const api = p && (p.wrappedJSObject || p);
      playerId = api?.getVideoData?.()?.video_id || null;
    } catch {
      playerId = null;
    }
    if (urlId && playerId && urlId !== playerId) return null;
    return playerId || urlId || null;
  }

  // ---------------------------------------------------------------------------
  // Watched-progress storage (merged across tabs)
  // ---------------------------------------------------------------------------

  function prune(raw) {
    const now = Date.now();
    const maxAgeMs = settings.watchedMaxAgeDays * DAY_MS;
    const out = {};
    for (const [id, e] of Object.entries(raw || {})) {
      if (
        e &&
        typeof e === 'object' &&
        typeof e.percent === 'number' &&
        typeof e.updatedAt === 'number' &&
        now - e.updatedAt <= maxAgeMs
      ) {
        out[id] = { percent: Math.min(100, Math.max(0, e.percent)), updatedAt: e.updatedAt };
      }
    }
    return out;
  }

  function mergeEntry(a, b) {
    if (!a) return b;
    if (!b) return a;
    return { percent: Math.max(a.percent, b.percent), updatedAt: Math.max(a.updatedAt, b.updatedAt) };
  }

  let watchedCache = (() => {
    const raw = GM_getValue(WATCHED_STORAGE_KEY, {}) || {};
    const pruned = prune(raw);
    if (Object.keys(pruned).length !== Object.keys(raw).length) {
      GM_setValue(WATCHED_STORAGE_KEY, pruned);
    }
    return pruned;
  })();

  const dirtyIds = new Set();
  let lastFlush = 0;

  function flushWatched() {
    if (!dirtyIds.size) return;
    lastFlush = Date.now();
    // Re-read storage and merge, so another tab's progress is never overwritten.
    const stored = prune(GM_getValue(WATCHED_STORAGE_KEY, {}));
    for (const id of dirtyIds) {
      stored[id] = mergeEntry(stored[id], watchedCache[id]);
    }
    dirtyIds.clear();
    watchedCache = stored;
    GM_setValue(WATCHED_STORAGE_KEY, stored);
  }

  function markProgress(id, percent) {
    watchedCache[id] = { percent, updatedAt: Date.now() };
    dirtyIds.add(id);
    if (Date.now() - lastFlush >= SAVE_INTERVAL_MS) flushWatched();
  }

  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(WATCHED_STORAGE_KEY, (name, oldVal, newVal, remote) => {
      if (!remote) return;
      const threshold = settings.watchedThresholdPercent;
      const incoming = prune(newVal);
      for (const id of dirtyIds) incoming[id] = mergeEntry(incoming[id], watchedCache[id]);

      // Rescan only if another tab pushed a video over the threshold.
      const crossed = Object.entries(incoming).some(
        ([id, e]) => e.percent >= threshold && !(watchedCache[id]?.percent >= threshold)
      );
      watchedCache = incoming;
      if (crossed) scheduleFullScan();
    });
  }

  // ---------------------------------------------------------------------------
  // Recording progress on the watch page
  // ---------------------------------------------------------------------------

  // Ties the current media source to a video ID. Reset whenever the <video>
  // element starts loading something new (next video, an ad, etc.).
  let tracked = { video: null, src: null, id: null };

  function bindTracking(video) {
    tracked = {
      video,
      src: video.currentSrc || null,
      id: isAdPlaying() ? null : getCurrentVideoId(),
    };
  }

  function resetTracking(video) {
    tracked = { video, src: null, id: null };
  }

  // Counts only time actually played, so seeking to the end doesn't count.
  function playedPercent(video, duration) {
    let seconds = 0;
    const r = video.played;
    for (let i = 0; i < r.length; i++) seconds += r.end(i) - r.start(i);
    return Math.min(100, (seconds / duration) * 100);
  }

  function recordWatchProgress(video) {
    if (!video || video !== tracked.video || video.currentSrc !== tracked.src) return;
    if (!tracked.id) {
      // Metadata loaded before the ID was knowable; bind once it's unambiguous.
      if (!isAdPlaying()) tracked.id = getCurrentVideoId();
      if (!tracked.id) return;
    }
    if (isAdPlaying()) return;
    if (getCurrentVideoId() !== tracked.id) return;

    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return; // live streams etc.

    const pct = playedPercent(video, duration);
    if (pct < 1) return;

    const prev = watchedCache[tracked.id];
    if (prev && pct < prev.percent + 0.5) return; // no meaningful change
    markProgress(tracked.id, prev ? Math.max(prev.percent, pct) : pct);
  }

  function attachVideoListeners() {
    const video = getMainVideo();
    if (!video || video.dataset.ytCleanerBound === '1') return;
    video.dataset.ytCleanerBound = '1';

    const opts = { passive: true };
    video.addEventListener('loadstart', () => resetTracking(video), opts);
    video.addEventListener('emptied', () => resetTracking(video), opts);
    video.addEventListener('loadedmetadata', () => bindTracking(video), opts);
    video.addEventListener('timeupdate', () => recordWatchProgress(video), opts);
    video.addEventListener('pause', () => { recordWatchProgress(video); flushWatched(); }, opts);
    video.addEventListener('ended', () => { recordWatchProgress(video); flushWatched(); }, opts);

    if (video.readyState >= 1) bindTracking(video);
  }

  // ---------------------------------------------------------------------------
  // Card inspection
  // ---------------------------------------------------------------------------

  function extractVideoId(card) {
    const link = card.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
    if (!link) return null;
    try {
      const url = new URL(link.href, location.origin);
      if (url.pathname.startsWith('/shorts/')) {
        return url.pathname.split('/shorts/')[1]?.split('/')[0] || null;
      }
      // Playlists and mixes link to their first video; don't judge them by it.
      if (url.searchParams.has('list')) return null;
      return url.searchParams.get('v');
    } catch {
      return null;
    }
  }

  // Short pieces of metadata text (views, date, badges), excluding title/description.
  // YouTube sometimes splits one item over several nodes ("7" + "yr ago"), so the
  // text of the parent and grandparent elements is checked as well.
  function getMetaTexts(card) {
    const out = new Set();
    const addText = (raw) => {
      const text = (raw || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 60) return;
      for (const part of text.split(/\s*[•·]\s*/)) {
        if (part) out.add(part);
      }
    };
    const usable = (el) =>
      el && card.contains(el) && !el.closest(IGNORED_TEXT_SELECTORS) && !el.querySelector(IGNORED_TEXT_SELECTORS);

    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.nodeValue.trim()) continue;
      const el = n.parentElement;
      if (!usable(el)) continue;
      addText(n.nodeValue);
      addText(el.textContent);
      if (usable(el.parentElement)) addText(el.parentElement.textContent);
    }
    return [...out];
  }

  function isTooOld(texts) {
    for (const t of texts) {
      const m = t.match(AGE_REGEX);
      if (!m) continue;
      const n = parseInt(m[1], 10);
      const months = /^y/i.test(m[2]) ? n * 12 : n;
      if (months >= settings.minAgeMonths) return true;
    }
    return false;
  }

  function getCardProgressPercent(card) {
    const bar = card.querySelector(
      '#progress, .ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment, [class*="WatchedProgressBarSegment"]'
    );
    if (!bar) return null;

    const pctMatch = (bar.style?.width?.trim() || '').match(/^([\d.]+)%$/);
    if (pctMatch) return parseFloat(pctMatch[1]);

    const nowAttr = bar.getAttribute('aria-valuenow');
    if (nowAttr !== null && !Number.isNaN(parseFloat(nowAttr))) {
      const maxVal = parseFloat(bar.getAttribute('aria-valuemax') || '100') || 100;
      return (parseFloat(nowAttr) / maxVal) * 100;
    }

    const parent = bar.parentElement;
    if (parent) {
      const barW = bar.getBoundingClientRect().width;
      const parentW = parent.getBoundingClientRect().width;
      if (parentW > 0 && barW > 0) return Math.min(100, (barW / parentW) * 100);
    }
    return null;
  }

  function isRecentlyWatched(card, videoId) {
    const threshold = settings.watchedThresholdPercent;
    const entry = watchedCache[videoId];
    if (
      entry &&
      Date.now() - entry.updatedAt <= settings.watchedMaxAgeDays * DAY_MS &&
      entry.percent >= threshold
    ) {
      return true;
    }
    const cardPercent = getCardProgressPercent(card);
    return cardPercent !== null && cardPercent >= threshold;
  }

  function getPolymerData(card) {
    const raw = card.wrappedJSObject || card;
    return raw.data || raw.__data?.data || null;
  }

  function safeStringify(obj) {
    const seen = new WeakSet();
    try {
      return JSON.stringify(obj, (key, value) => {
        if (typeof value === 'object' && value !== null) {
          if (seen.has(value)) return undefined;
          seen.add(value);
        }
        return value;
      });
    } catch {
      return '';
    }
  }

  // The data check is expensive, so it runs at most once per video.
  const dubDataCache = new Map();

  function dataSaysDubbed(card, videoId) {
    if (dubDataCache.has(videoId)) return dubDataCache.get(videoId);
    const data = getPolymerData(card);
    if (!data || typeof data !== 'object') return false; // not populated yet; try later
    const result = DUB_DATA_REGEX.test(safeStringify(data));
    if (dubDataCache.size > 3000) dubDataCache.clear();
    dubDataCache.set(videoId, result);
    return result;
  }

  function isAutoDubbed(card, videoId, texts) {
    // Badges / metadata items that say exactly "Auto-dubbed" etc.
    if (texts.some((t) => DUB_TEXT_REGEX.test(t))) return true;

    // aria-labels, with the title removed so a title mentioning dubbing doesn't count.
    const title = (
      card.querySelector('#video-title, [class*="__title"], h3')?.textContent || ''
    ).trim();
    for (const el of card.querySelectorAll('[aria-label]')) {
      let label = el.getAttribute('aria-label') || '';
      if (title) label = label.split(title).join(' ');
      if (DUB_LABEL_REGEX.test(label)) return true;
    }

    return dataSaysDubbed(card, videoId);
  }

  function getHideReason(card, videoId) {
    const texts = getMetaTexts(card);
    if (settings.hideOld && isTooOld(texts)) return 'age';
    if (settings.hideWatched && isRecentlyWatched(card, videoId)) return 'watched';
    if (settings.hideDubbed && isAutoDubbed(card, videoId, texts)) return 'dubbed';
    return null;
  }

  // ---------------------------------------------------------------------------
  // Hiding
  // ---------------------------------------------------------------------------

  const DEBUG_TITLE_PREFIX = '[YT Feed Cleaner] hidden: ';

  function hideCard(card, reason, videoId) {
    card.dataset.ytCleanerHidden = reason;
    card.dataset.ytCleanerVid = videoId;
    if (settings.debugMode) {
      card.style.setProperty('opacity', '0.35', 'important');
      card.style.setProperty('outline', '2px dashed #e33', 'important');
      card.title = DEBUG_TITLE_PREFIX + reason;
      console.debug('[YT Feed Cleaner]', reason, videoId, card);
    } else {
      card.style.setProperty('display', 'none', 'important');
    }
  }

  function unhideCard(card) {
    if (!card.dataset.ytCleanerHidden) return;
    card.style.removeProperty('display');
    card.style.removeProperty('opacity');
    card.style.removeProperty('outline');
    if (card.title.startsWith(DEBUG_TITLE_PREFIX)) card.removeAttribute('title');
    delete card.dataset.ytCleanerHidden;
    delete card.dataset.ytCleanerVid;
  }

  function unhideAll() {
    for (const card of document.querySelectorAll('[data-yt-cleaner-hidden]')) unhideCard(card);
  }

  function evaluateCard(card) {
    if (!card.isConnected) return;
    if (isSkippedPage()) {
      unhideCard(card);
      return;
    }

    const videoId = extractVideoId(card);

    if (card.dataset.ytCleanerHidden) {
      // YouTube reuses card elements; only keep it hidden if it's the same video.
      if (videoId && videoId === card.dataset.ytCleanerVid) return;
      unhideCard(card);
    }
    if (!videoId) return;

    const reason = getHideReason(card, videoId);
    if (reason) hideCard(card, reason, videoId);
  }

  // ---------------------------------------------------------------------------
  // Batched processing
  // ---------------------------------------------------------------------------

  function outerCard(el) {
    let card = el?.closest?.(CARD_SELECTORS);
    if (!card) return null;
    let parent;
    while ((parent = card.parentElement?.closest(CARD_SELECTORS))) card = parent;
    return card;
  }

  const pending = new Set();
  let scheduled = false;
  let fullScanRequested = false;

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(processQueue);
  }

  function queue(card) {
    if (!card) return;
    pending.add(card);
    schedule();
  }

  function scheduleFullScan() {
    fullScanRequested = true;
    schedule();
  }

  function processQueue() {
    scheduled = false;
    attachVideoListeners();

    if (fullScanRequested) {
      fullScanRequested = false;
      for (const el of document.querySelectorAll(CARD_SELECTORS)) {
        const card = outerCard(el);
        if (card) pending.add(card);
      }
    }

    const cards = [...pending];
    pending.clear();
    for (const card of cards) evaluateCard(card);
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'characterData') {
        queue(outerCard(m.target.parentElement));
        continue;
      }
      queue(outerCard(m.target));
      for (const node of m.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches(CARD_SELECTORS)) {
          queue(outerCard(node));
        } else if (node.querySelector(CARD_SELECTORS)) {
          for (const el of node.querySelectorAll(CARD_SELECTORS)) queue(outerCard(el));
        }
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Menu
  // ---------------------------------------------------------------------------

  const menuIds = [];

  function applySettings() {
    saveSettings();
    registerMenu();
    unhideAll();
    scheduleFullScan();
  }

  function toggle(key) {
    settings[key] = !settings[key];
    applySettings();
  }

  function promptNumber(key, message, min, max) {
    const answer = prompt(`${message} (${min}-${max})`, String(settings[key]));
    if (answer === null) return;
    const n = Number(answer);
    if (!Number.isFinite(n) || n < min || n > max) {
      alert(`Please enter a number between ${min} and ${max}.`);
      return;
    }
    settings[key] = n;
    applySettings();
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (const id of menuIds.splice(0)) GM_unregisterMenuCommand(id);
    }
    const onOff = (v) => (v ? 'ON' : 'OFF');
    const add = (label, fn) => menuIds.push(GM_registerMenuCommand(label, fn));

    add(`Hide old videos: ${onOff(settings.hideOld)} (≥ ${settings.minAgeMonths} months)`, () => toggle('hideOld'));
    add(`Hide watched: ${onOff(settings.hideWatched)} (≥ ${settings.watchedThresholdPercent}%)`, () => toggle('hideWatched'));
    add(`Hide auto-dubbed: ${onOff(settings.hideDubbed)}`, () => toggle('hideDubbed'));
    add(`Debug mode (dim instead of hide): ${onOff(settings.debugMode)}`, () => toggle('debugMode'));
    add('Set minimum age in months…', () =>
      promptNumber('minAgeMonths', 'Hide videos at least this many months old', 1, 600)
    );
    add('Set watched threshold %…', () =>
      promptNumber('watchedThresholdPercent', 'Hide videos watched at least this %', 1, 100)
    );
    add('Clear watched history', () => {
      if (!confirm('Forget all locally tracked watch progress?')) return;
      watchedCache = {};
      dirtyIds.clear();
      GM_setValue(WATCHED_STORAGE_KEY, {});
      unhideAll();
      scheduleFullScan();
    });
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  window.addEventListener('yt-navigate-start', flushWatched);
  window.addEventListener('yt-navigate-finish', () => {
    attachVideoListeners();
    if (isSkippedPage()) unhideAll();
    scheduleFullScan();
    setTimeout(scheduleFullScan, 500); // catch late-rendering cards
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushWatched();
  });
  window.addEventListener('pagehide', flushWatched);

  registerMenu();
  attachVideoListeners();
  scheduleFullScan();

  observer.observe(document.querySelector('ytd-app') || document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
})();
