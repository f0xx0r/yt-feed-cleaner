// ==UserScript==
// @name         YouTube Feed Cleaner (Age, Watched, Auto-Dubbed)
// @namespace    https://github.com/coblah/yt-feed-cleaner
// @version      1.7.0
// @description  Hides old videos, videos watched above a percentage threshold, auto-dubbed videos, playlists and podcasts on YouTube (skips channel, history and playlist pages). Adds one-click "Not interested" and "Don't recommend channel" buttons to cards.
// @homepageURL  https://github.com/f0xx0r/yt-feed-cleaner
// @supportURL   https://github.com/f0xx0r/yt-feed-cleaner/issues
// @downloadURL  https://raw.githubusercontent.com/f0xx0r/yt-feed-cleaner/main/yt-feed-cleaner.user.js
// @updateURL    https://raw.githubusercontent.com/f0xx0r/yt-feed-cleaner/main/yt-feed-cleaner.user.js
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
    hidePlaylists: true, // playlist and mix cards
    hidePodcasts: true, // podcast cards and "Podcasts" shelves
    showActionButtons: true, // "Not interested" / "Don't recommend channel" buttons on cards
    cardsPerRow: 4, // home/subscriptions grid; 0 = leave it to YouTube
    keepFeedLoading: true, // nudge a stalled feed and show a bar when YouTube's feed ends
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
    // Older playlist / mix renderers
    'ytd-playlist-renderer',
    'ytd-radio-renderer',
    'ytd-compact-playlist-renderer',
    'ytd-compact-radio-renderer',
    'ytd-grid-playlist-renderer',
    'ytd-grid-radio-renderer',
  ].join(',');

  const COLLECTION_TAGS = new Set([
    'YTD-PLAYLIST-RENDERER',
    'YTD-RADIO-RENDERER',
    'YTD-COMPACT-PLAYLIST-RENDERER',
    'YTD-COMPACT-RADIO-RENDERER',
    'YTD-GRID-PLAYLIST-RENDERER',
    'YTD-GRID-RADIO-RENDERER',
  ]);

  // Shelves (rows of cards with a heading) that can be hidden as a whole.
  const SHELF_SELECTORS = [
    'ytd-rich-section-renderer',
    'ytd-rich-shelf-renderer',
    'ytd-shelf-renderer',
    'ytd-horizontal-card-list-renderer',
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

  // Identifies what a card is: a single video, or a collection (playlist,
  // mix or podcast). `key` tracks which item a recycled card element shows.
  function getCardInfo(card) {
    const info = { key: null, videoId: null, listId: null, isCollection: COLLECTION_TAGS.has(card.tagName) };
    const link = card.querySelector('a[href*="/watch?v="], a[href*="/shorts/"], a[href*="/playlist?list="]');
    if (link) {
      try {
        const url = new URL(link.href, location.origin);
        if (url.pathname.startsWith('/shorts/')) {
          info.videoId = url.pathname.split('/shorts/')[1]?.split('/')[0] || null;
        } else {
          info.listId = url.searchParams.get('list');
          info.videoId = url.searchParams.get('v');
        }
      } catch {
        /* ignore */
      }
    }
    if (info.listId) info.isCollection = true;
    if (!info.isCollection && /^LOCKUP_CONTENT_TYPE_(?:PLAYLIST|PODCAST|ALBUM)$/.test(getLockupContentType(card) || '')) {
      info.isCollection = true;
    }
    if (info.isCollection) {
      info.key = 'list:' + (info.listId || info.videoId || '');
      if (info.key === 'list:') info.key = null;
    } else {
      info.key = info.videoId;
    }
    return info;
  }

  // New-style cards record what they are (video, playlist, podcast...) in their data.
  function getLockupContentType(card) {
    const candidates = [card, card.querySelector('yt-lockup-view-model')];
    for (const el of candidates) {
      if (!el) continue;
      const data = getPolymerData(el);
      const type = data?.contentType || data?.content?.lockupViewModel?.contentType;
      if (typeof type === 'string') return type;
    }
    return null;
  }

  const PODCAST_TEXT_REGEX = /^(?:view full podcast|podcast|\d[\d,.]*\s*[km]?\s+episodes?)$/i;
  const PLAYLIST_TEXT_REGEX = /^(?:view full (?:playlist|course)|mix|playlist|\d[\d,.]*\s*[km]?\s+(?:videos?|lessons?))$/i;

  function isPodcastCard(card, texts) {
    if (getLockupContentType(card) === 'LOCKUP_CONTENT_TYPE_PODCAST') return true;
    return texts.some((t) => PODCAST_TEXT_REGEX.test(t));
  }

  function getCollectionHideReason(card) {
    const texts = getMetaTexts(card);
    if (isPodcastCard(card, texts)) {
      return settings.hidePodcasts || settings.hidePlaylists ? 'podcast' : null;
    }
    return settings.hidePlaylists ? 'playlist' : null;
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
    // Podcast/playlist cards whose link doesn't reveal it, recognised by their labels.
    if (settings.hidePodcasts && texts.some((t) => PODCAST_TEXT_REGEX.test(t))) return 'podcast';
    if (settings.hidePlaylists && texts.some((t) => PLAYLIST_TEXT_REGEX.test(t))) return 'playlist';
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

  // ---------------------------------------------------------------------------
  // Action buttons ("Not interested" / "Don't recommend channel")
  // ---------------------------------------------------------------------------
  //
  // YouTube has no public API for these, so each button opens the card's own
  // ⋮ menu (kept invisible) and clicks the matching item. YouTube records the
  // feedback exactly as if you had clicked it yourself, and shows its usual
  // "Undo" notice in place of the card. Menu item text is matched in English.

  const ACTIONS = [
    {
      key: 'notInterested',
      label: 'Not interested',
      itemText: /^not interested$/i,
      icon: [['circle', { cx: 12, cy: 12, r: 9 }], ['line', { x1: 5.8, y1: 5.8, x2: 18.2, y2: 18.2 }]],
    },
    {
      key: 'dontRecommendChannel',
      label: "Don't recommend channel",
      itemText: /^don['’]t recommend (?:this )?channel$/i,
      icon: [['circle', { cx: 12, cy: 12, r: 9 }], ['line', { x1: 7, y1: 12, x2: 17, y2: 12 }]],
    },
  ];

  const MENU_BUTTON_SELECTORS = [
    '.yt-lockup-metadata-view-model__menu-button button',
    '[class*="lockup-metadata-view-model"][class*="menu-button"] button',
    'ytd-menu-renderer yt-icon-button#button button',
    'ytd-menu-renderer #button button',
    'ytd-menu-renderer yt-icon-button#button',
    'button[aria-label="More actions"]',
    'button[aria-label="Action menu"]',
  ];

  const MENU_ITEM_SELECTORS = [
    'ytd-menu-service-item-renderer',
    'ytd-menu-navigation-item-renderer',
    'yt-list-item-view-model',
    'tp-yt-paper-item',
    '[role="menuitem"]',
  ].join(',');

  const ACTIONS_CLASS = 'ytfc-actions';

  function injectStyles() {
    if (document.getElementById('ytfc-styles')) return;
    const style = document.createElement('style');
    style.id = 'ytfc-styles';
    style.textContent = `
      /* On the thumbnail: top-left, stacked, styled like YouTube's own overlay buttons */
      .ytfc-thumb-host { position: relative; }
      .${ACTIONS_CLASS}.ytfc-on-thumb {
        position: absolute; top: 8px; left: 8px; z-index: 10;
        display: flex; flex-direction: column; gap: 4px;
        opacity: 0; pointer-events: none; transition: opacity 0.15s;
      }
      ${CARD_SELECTORS.split(',').map((s) => `${s}:hover .${ACTIONS_CLASS}.ytfc-on-thumb`).join(',\n      ')},
      .${ACTIONS_CLASS}.ytfc-on-thumb:focus-within,
      .${ACTIONS_CLASS}.ytfc-on-thumb:has(.ytfc-busy, .ytfc-fail) {
        opacity: 1; pointer-events: auto;
      }
      .ytfc-on-thumb .ytfc-btn {
        width: 32px; height: 32px; padding: 0; border: none; border-radius: 50%;
        background: rgba(0, 0, 0, 0.6); color: #fff; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        transition: background 0.15s;
      }
      .ytfc-on-thumb .ytfc-btn:hover { background: rgba(0, 0, 0, 0.85); }
      .ytfc-on-thumb .ytfc-btn svg { width: 20px; height: 20px; }

      /* Fallback when a card has no thumbnail we recognise: end of the views/date row */
      .${ACTIONS_CLASS}.ytfc-in-row {
        display: inline-flex; align-items: center; gap: 2px;
        flex-shrink: 0; vertical-align: middle;
        margin: -4px 0 -4px auto; padding-left: 8px;
      }
      .ytfc-in-row .ytfc-btn {
        width: 24px; height: 24px; padding: 0; border: none; border-radius: 50%;
        background: transparent; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        color: var(--yt-spec-text-secondary, #aaa); opacity: 0.45;
        transition: opacity 0.15s, background 0.15s;
      }
      ${CARD_SELECTORS.split(',').map((s) => `${s}:hover .ytfc-in-row .ytfc-btn`).join(',\n      ')} { opacity: 0.85; }
      .ytfc-in-row .ytfc-btn:hover {
        opacity: 1 !important; color: var(--yt-spec-text-primary, #fff);
        background: var(--yt-spec-10-percent-layer, rgba(255, 255, 255, 0.1));
      }
      .ytfc-in-row .ytfc-btn svg { width: 16px; height: 16px; }

      .ytfc-btn svg {
        fill: none; stroke: currentColor;
        stroke-width: 2; stroke-linecap: round; pointer-events: none;
      }
      #ytfc-end-bar {
        display: flex; align-items: center; justify-content: center; gap: 16px;
        width: 100%; margin: 16px 0 48px; padding: 16px; box-sizing: border-box;
        font: 400 1.4rem/2rem Roboto, Arial, sans-serif;
        color: var(--yt-spec-text-secondary, #aaa);
        border-top: 1px solid var(--yt-spec-10-percent-layer, rgba(255, 255, 255, 0.1));
      }
      #ytfc-end-bar button {
        font: 500 1.4rem/2rem Roboto, Arial, sans-serif; cursor: pointer;
        padding: 6px 16px; border: none; border-radius: 18px;
        color: var(--yt-spec-text-primary, #fff);
        background: var(--yt-spec-badge-chip-background, rgba(255, 255, 255, 0.1));
      }
      #ytfc-end-bar button:hover { background: var(--yt-spec-10-percent-layer, rgba(255, 255, 255, 0.2)); }
      .ytfc-btn.ytfc-busy { opacity: 0.25 !important; pointer-events: none; }
      .ytfc-btn.ytfc-fail { opacity: 1 !important; color: #e33 !important; }
      html.ytfc-menu-hidden ytd-popup-container tp-yt-iron-dropdown,
      html.ytfc-menu-hidden tp-yt-iron-dropdown,
      html.ytfc-menu-hidden yt-sheet-view-model { opacity: 0 !important; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // Built with DOM calls, not innerHTML: YouTube blocks innerHTML strings (Trusted Types).
  function makeIcon(shapes) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of shapes) {
      const el = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      svg.appendChild(el);
    }
    return svg;
  }

  function findMenuButton(card) {
    for (const sel of MENU_BUTTON_SELECTORS) {
      for (const el of card.querySelectorAll(sel)) {
        if (!el.closest(`.${ACTIONS_CLASS}`)) return el;
      }
    }
    return null;
  }

  function isVisible(el) {
    return el.getClientRects().length > 0;
  }

  // Returns the element holding the item's text; clicking it bubbles up to
  // whichever ancestor YouTube attached its handler to.
  function findOpenMenuItem(regex) {
    for (const item of document.querySelectorAll(MENU_ITEM_SELECTORS)) {
      if (!item.closest('ytd-popup-container, tp-yt-iron-dropdown, yt-sheet-view-model')) continue;
      if (!isVisible(item)) continue;
      const text = (item.textContent || '').replace(/\s+/g, ' ').trim();
      if (!regex.test(text)) continue;
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (regex.test(n.nodeValue.trim()) && n.parentElement) return n.parentElement;
      }
      return item;
    }
    return null;
  }

  function waitFor(fn, timeoutMs) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        const result = fn();
        if (result || Date.now() - start >= timeoutMs) resolve(result || null);
        else setTimeout(tick, 50);
      };
      tick();
    });
  }

  function closeMenus() {
    const esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true };
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', esc));
    document.dispatchEvent(new KeyboardEvent('keydown', esc));
  }

  let actionBusy = false;

  async function runCardAction(card, action, button) {
    if (actionBusy) return;
    actionBusy = true;
    button.classList.add('ytfc-busy');
    button.classList.remove('ytfc-fail');
    document.documentElement.classList.add('ytfc-menu-hidden');

    let ok = false;
    try {
      const menuButton = findMenuButton(card);
      if (menuButton) {
        menuButton.click();
        const item = await waitFor(() => findOpenMenuItem(action.itemText), 2500);
        if (item) {
          item.click();
          ok = true;
        } else {
          closeMenus();
        }
      }
    } catch (err) {
      console.warn('[YT Feed Cleaner] action failed', err);
      closeMenus();
    } finally {
      setTimeout(() => document.documentElement.classList.remove('ytfc-menu-hidden'), 300);
      button.classList.remove('ytfc-busy');
      actionBusy = false;
    }

    if (!ok) {
      button.classList.add('ytfc-fail');
      button.title = `${action.label}: option not found in this card's menu`;
      setTimeout(() => {
        button.classList.remove('ytfc-fail');
        button.title = action.label;
      }, 2500);
    }
  }

  // The bottom metadata row (views • date), so the buttons never sit on top of
  // the title or other extensions' buttons next to the ⋮ menu.
  const METADATA_ROW_SELECTORS = [
    '.yt-content-metadata-view-model__metadata-row',
    '.yt-content-metadata-view-model-wiz__metadata-row',
    '#metadata-line',
  ].join(',');

  function findBottomRow(card) {
    const rows = [...card.querySelectorAll(METADATA_ROW_SELECTORS)].filter(
      (r) => !r.closest(IGNORED_TEXT_SELECTORS)
    );
    if (rows.length) return rows[rows.length - 1];

    // Fallback: whatever element holds the "... ago" text.
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    let last = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (el && /\bago$/i.test(n.nodeValue.trim()) && !el.closest(IGNORED_TEXT_SELECTORS)) last = el;
    }
    return last?.parentElement || null;
  }

  const THUMBNAIL_SELECTORS = [
    'yt-thumbnail-view-model',
    '.yt-lockup-view-model__content-image',
    '[class*="lockup-view-model"][class*="content-image"]',
    '[class*="ThumbnailContainer"]',
    'ytd-thumbnail',
    '#thumbnail',
  ];

  function findThumbnail(card) {
    for (const sel of THUMBNAIL_SELECTORS) {
      const el = card.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // Stops the thumbnail's link and YouTube's own handlers from reacting to the buttons.
  function swallow(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  function ensureActionButtons(card) {
    if (!settings.showActionButtons) return;
    if (card.querySelector(`.${ACTIONS_CLASS}`)) return;
    if (!findMenuButton(card)) return; // nothing for the buttons to drive

    const thumb = findThumbnail(card);
    const row = thumb ? null : findBottomRow(card);
    if (!thumb && !row) return; // not rendered yet; the observer will retry

    const wrap = document.createElement('span');
    wrap.className = `${ACTIONS_CLASS} ${thumb ? 'ytfc-on-thumb' : 'ytfc-in-row'}`;
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'auxclick', 'dblclick']) {
      wrap.addEventListener(type, (e) => e.stopPropagation());
    }
    for (const action of ACTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytfc-btn';
      btn.title = action.label;
      btn.setAttribute('aria-label', action.label);
      btn.appendChild(makeIcon(action.icon));
      btn.addEventListener('click', (e) => {
        swallow(e);
        runCardAction(card, action, btn);
      });
      wrap.appendChild(btn);
    }

    if (thumb) {
      if (getComputedStyle(thumb).position === 'static') thumb.classList.add('ytfc-thumb-host');
      thumb.appendChild(wrap);
    } else {
      row.appendChild(wrap);
    }
  }

  function removeAllActionButtons() {
    for (const el of document.querySelectorAll(`.${ACTIONS_CLASS}`)) el.remove();
  }

  // ---------------------------------------------------------------------------
  // Card evaluation
  // ---------------------------------------------------------------------------

  function evaluateCard(card) {
    if (!card.isConnected) return;
    if (isSkippedPage()) {
      unhideCard(card);
      return;
    }

    const info = getCardInfo(card);

    if (card.dataset.ytCleanerHidden) {
      // YouTube reuses card elements; only keep it hidden if it's the same item.
      if (info.key && info.key === card.dataset.ytCleanerVid) return;
      unhideCard(card);
    }
    if (!info.key) return;

    const reason = info.isCollection
      ? getCollectionHideReason(card)
      : getHideReason(card, info.videoId);
    if (reason) hideCard(card, reason, info.key);
    else if (!info.isCollection) ensureActionButtons(card);
  }

  // Hides whole shelves whose heading mentions podcasts.
  function evaluateShelves() {
    if (isSkippedPage()) return;
    for (const shelf of document.querySelectorAll(SHELF_SELECTORS)) {
      if (shelf.parentElement?.closest(SHELF_SELECTORS)) continue; // outermost only
      const heading = [...shelf.querySelectorAll('#title, #title-text, h2, [class*="shelf-header"] [class*="title"]')]
        .find((el) => !el.closest(CARD_SELECTORS));
      const title = (heading?.textContent || '').replace(/\s+/g, ' ').trim();
      const key = 'shelf:' + title;
      const hide = settings.hidePodcasts && /\bpodcasts?\b/i.test(title);

      if (hide) {
        if (shelf.dataset.ytCleanerVid !== key) {
          unhideCard(shelf);
          hideCard(shelf, 'podcast shelf', key);
        }
      } else if (shelf.dataset.ytCleanerHidden) {
        unhideCard(shelf);
      }
    }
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
    evaluateShelves();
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
  // Grid size
  // ---------------------------------------------------------------------------

  function applyGridStyle() {
    let style = document.getElementById('ytfc-grid-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'ytfc-grid-style';
      (document.head || document.documentElement).appendChild(style);
    }
    const n = Math.round(settings.cardsPerRow);
    style.textContent =
      n > 0
        ? `
      ytd-rich-grid-renderer {
        --ytd-rich-grid-items-per-row: ${n} !important;
        --ytd-rich-grid-posts-per-row: ${n} !important;
      }
      ytd-rich-grid-renderer > #contents > ytd-rich-item-renderer {
        width: calc(100% / ${n} - var(--ytd-rich-grid-item-margin, 16px) - 0.01px) !important;
        min-width: 0 !important;
        max-width: none !important;
      }`
        : '';
  }

  // ---------------------------------------------------------------------------
  // Feed loading
  // ---------------------------------------------------------------------------
  //
  // YouTube loads more cards when its loading spinner at the bottom of the
  // feed scrolls into view. If the spinner just sits there, it gets briefly
  // hidden and shown again so YouTube notices it. When YouTube stops sending
  // a spinner at all, its feed has ended: a bar says so and offers a reload.

  const END_BAR_ID = 'ytfc-end-bar';
  let spinnerState = { el: null, since: 0, nudges: 0 };
  let noSpinnerChecks = 0;

  function getHomeGrid() {
    if (location.pathname !== '/') return null;
    return (
      document.querySelector('ytd-browse[page-subtype="home"]:not([hidden]) ytd-rich-grid-renderer') ||
      document.querySelector('ytd-browse:not([hidden]) ytd-rich-grid-renderer')
    );
  }

  function removeEndBar() {
    document.getElementById(END_BAR_ID)?.remove();
  }

  function showEndBar(grid, contents) {
    const items = contents.querySelectorAll(':scope > ytd-rich-item-renderer');
    let hidden = 0;
    for (const item of items) if (item.dataset.ytCleanerHidden) hidden++;
    const text =
      `End of YouTube's recommendations: ${items.length - hidden} shown, ` +
      `${hidden} hidden by YT Feed Cleaner.`;

    let bar = document.getElementById(END_BAR_ID);
    if (bar && bar.parentElement === grid) {
      bar.querySelector('span').textContent = text;
      return;
    }
    bar?.remove();
    bar = document.createElement('div');
    bar.id = END_BAR_ID;
    const label = document.createElement('span');
    label.textContent = text;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Load a fresh batch';
    button.addEventListener('click', () => {
      window.scrollTo(0, 0);
      location.reload();
    });
    bar.append(label, button);
    grid.appendChild(bar);
  }

  function checkFeed() {
    if (!settings.keepFeedLoading || document.hidden) return;
    const grid = getHomeGrid();
    const contents = grid?.querySelector('#contents');
    if (!grid || !contents) {
      removeEndBar();
      noSpinnerChecks = 0;
      return;
    }

    const spinner = contents.querySelector(':scope > ytd-continuation-item-renderer');
    if (spinner) {
      noSpinnerChecks = 0;
      removeEndBar();
      const r = spinner.getBoundingClientRect();
      const inView = r.top < window.innerHeight + 300 && r.bottom > -300;
      if (!inView) {
        spinnerState = { el: spinner, since: 0, nudges: 0 };
      } else if (spinnerState.el !== spinner || !spinnerState.since) {
        spinnerState = { el: spinner, since: Date.now(), nudges: spinnerState.el === spinner ? spinnerState.nudges : 0 };
      } else if (Date.now() - spinnerState.since > 2000 && spinnerState.nudges < 5) {
        spinnerState.nudges++;
        spinnerState.since = Date.now();
        spinner.style.setProperty('display', 'none', 'important');
        requestAnimationFrame(() => requestAnimationFrame(() => spinner.style.removeProperty('display')));
      }
      return;
    }

    // No spinner for a few seconds in a row (not just mid-load): the feed has ended.
    if (!contents.querySelector(':scope > ytd-rich-item-renderer')) return;
    if (++noSpinnerChecks >= 3) showEndBar(grid, contents);
  }

  // ---------------------------------------------------------------------------
  // Menu
  // ---------------------------------------------------------------------------

  const menuIds = [];

  function applySettings() {
    saveSettings();
    registerMenu();
    applyGridStyle();
    if (!settings.keepFeedLoading) removeEndBar();
    if (!settings.showActionButtons) removeAllActionButtons();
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
    add(`Hide playlists & mixes: ${onOff(settings.hidePlaylists)}`, () => toggle('hidePlaylists'));
    add(`Hide podcasts: ${onOff(settings.hidePodcasts)}`, () => toggle('hidePodcasts'));
    add(`Card buttons (not interested / channel): ${onOff(settings.showActionButtons)}`, () =>
      toggle('showActionButtons')
    );
    add(`Debug mode (dim instead of hide): ${onOff(settings.debugMode)}`, () => toggle('debugMode'));
    add('Set minimum age in months…', () =>
      promptNumber('minAgeMonths', 'Hide videos at least this many months old', 1, 600)
    );
    add('Set watched threshold %…', () =>
      promptNumber('watchedThresholdPercent', 'Hide videos watched at least this %', 1, 100)
    );
    add(`Cards per row: ${settings.cardsPerRow || 'YouTube default'}…`, () =>
      promptNumber('cardsPerRow', 'Cards per row on the home and subscriptions grid, 0 for YouTube default', 0, 8)
    );
    add(`Keep feed loading: ${onOff(settings.keepFeedLoading)}`, () => toggle('keepFeedLoading'));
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

  injectStyles();
  applyGridStyle();
  setInterval(checkFeed, 1000);
  registerMenu();
  attachVideoListeners();
  scheduleFullScan();

  observer.observe(document.querySelector('ytd-app') || document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
})();
