// ==UserScript==
// @name         YouTube Feed Cleaner (Age, Watched, Auto-Dubbed)
// @namespace    https://https://github.com/coblah/yt-feed-cleaner
// @homepageURL  https://https://github.com/coblah/yt-feed-cleaner
// @supportURL   https://https://github.com/coblah/yt-feed-cleaner/issues
// @downloadURL  https://raw.githubusercontent.com/coblah/yt-feed-cleaner/main/yt-feed-cleaner.user.js
// @updateURL    https://raw.githubusercontent.com/coblah/yt-feed-cleaner/main/yt-feed-cleaner.user.js
// @version      1.1.0
// @description  Hides 5+ year old videos, recently watched videos, and auto-dubbed videos on YouTube (skips channel pages)
// @match        *://www.youtube.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const CONFIG = {
    minAgeYears: 5,
    watchedMaxAgeDays: 60,
    debugDubbing: false,
  };

  const CARD_SELECTORS = [
    'ytd-rich-item-renderer',
    'ytd-compact-video-renderer',
    'ytd-video-renderer',
  ].join(',');

  const WATCHED_STORAGE_KEY = 'yt_recently_watched_v1';
  const AGE_REGEX = /\b(\d+)\s+years?\s+ago\b/i;

  function isChannelPage() {
    const path = location.pathname;
    return (
      path.startsWith('/@') ||
      path.startsWith('/channel/') ||
      path.startsWith('/c/') ||
      path.startsWith('/user/')
    );
  }

  function getWatchedMap() {
    const raw = GM_getValue(WATCHED_STORAGE_KEY, {});
    const now = Date.now();
    const maxAgeMs = CONFIG.watchedMaxAgeDays * 24 * 60 * 60 * 1000;
    const pruned = {};

    for (const [videoId, ts] of Object.entries(raw)) {
      if (typeof ts === 'number' && now - ts <= maxAgeMs) {
        pruned[videoId] = ts;
      }
    }
    return pruned;
  }

  let watchedCache = getWatchedMap();

  function recordCurrentVideo() {
    if (!location.pathname.startsWith('/watch')) return;
    const params = new URLSearchParams(location.search);
    const videoId = params.get('v');
    if (!videoId) return;

    watchedCache[videoId] = Date.now();
    GM_setValue(WATCHED_STORAGE_KEY, watchedCache);
  }

  function extractVideoId(card) {
    const link = card.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
    if (!link) return null;
    try {
      const url = new URL(link.href, location.origin);
      if (url.pathname.startsWith('/shorts/')) {
        return url.pathname.split('/shorts/')[1]?.split('/')[0] || null;
      }
      return url.searchParams.get('v');
    } catch {
      return null;
    }
  }

  function isTooOld(card) {
    const metadataNodes = card.querySelectorAll(
      '#metadata-line span, #metadata-line yt-formatted-string, .yt-content-metadata-view-model__metadata-text'
    );
    for (const node of metadataNodes) {
      const text = node.textContent?.trim() || '';
      const match = text.match(AGE_REGEX);
      if (match) {
        const years = parseInt(match[1], 10);
        if (years >= CONFIG.minAgeYears) {
          return true;
        }
      }
    }
    return false;
  }

  function isRecentlyWatched(card, videoId) {
    const progressBar = card.querySelector(
      'ytd-thumbnail-overlay-resume-playback-renderer, .ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment'
    );
    if (progressBar) {
      return true;
    }

    if (videoId && watchedCache[videoId]) {
      const maxAgeMs = CONFIG.watchedMaxAgeDays * 24 * 60 * 60 * 1000;
      if (Date.now() - watchedCache[videoId] <= maxAgeMs) {
        return true;
      }
    }

    return false;
  }

  function getPolymerData(card) {
    const raw = card.wrappedJSObject || card;
    return raw.data || raw.__data?.data || null;
  }

  function isAutoDubbed(card) {
    const ariaText = [
      card.getAttribute('aria-label') || '',
      card.querySelector('a#video-title, h3')?.getAttribute('aria-label') || '',
      card.textContent || '',
    ].join(' ');

    if (/\b(auto-?dubbed|dubbed\s+by\s+ai|ai\s+dubbed|translated\s+audio)\b/i.test(ariaText)) {
      return true;
    }

    const data = getPolymerData(card);
    if (!data || typeof data !== 'object') return false;

    if (CONFIG.debugDubbing && !card.dataset.ytDubLogged) {
      card.dataset.ytDubLogged = '1';
      console.debug('[YT Feed Cleaner] Card data sample:', data);
    }

    const serialized = safeStringify(data);
    if (!serialized) return false;

    if (
      /"isDubbed"\s*:\s*true/i.test(serialized) ||
      /"dubbed"\s*:\s*true/i.test(serialized) ||
      /AUTO_DUB|DUBBED_AUDIO|TRANSLATED_TITLE/i.test(serialized)
    ) {
      return true;
    }

    return false;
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

  function unhideCard(card) {
    card.style.removeProperty('display');
    delete card.dataset.ytCleanerHidden;
  }

  function evaluateCard(card) {
    if (!(card instanceof HTMLElement)) return;

    // Do not hide anything when browsing an individual creator's channel
    if (isChannelPage()) {
      unhideCard(card);
      return;
    }

    if (card.dataset.ytCleanerProcessed === '1') return;

    const videoId = extractVideoId(card);
    const hideReason =
      (isTooOld(card) && 'age') ||
      (isRecentlyWatched(card, videoId) && 'watched') ||
      (isAutoDubbed(card) && 'dubbed') ||
      null;

    if (hideReason) {
      card.style.setProperty('display', 'none', 'important');
      card.dataset.ytCleanerHidden = hideReason;
    } else {
      unhideCard(card);
    }
  }

  function scanAllCards(root = document) {
    const cards = root.querySelectorAll
      ? root.querySelectorAll(CARD_SELECTORS)
      : [];
    for (const card of cards) {
      delete card.dataset.ytCleanerProcessed;
      evaluateCard(card);
      card.dataset.ytCleanerProcessed = '1';
    }
  }

  window.addEventListener('yt-navigate-finish', () => {
    watchedCache = getWatchedMap();
    recordCurrentVideo();
    setTimeout(() => scanAllCards(document), 250);
  });

  const origPushState = history.pushState;
  history.pushState = function (...args) {
    const ret = origPushState.apply(this, args);
    recordCurrentVideo();
    return ret;
  };

  const observer = new MutationObserver((mutations) => {
    if (isChannelPage()) return;

    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches && node.matches(CARD_SELECTORS)) {
          evaluateCard(node);
          node.dataset.ytCleanerProcessed = '1';
        } else if (node.querySelectorAll) {
          scanAllCards(node);
        }
      }
    }
  });

  recordCurrentVideo();
  scanAllCards(document);

  const target = document.querySelector('ytd-app') || document.body;
  observer.observe(target, {
    childList: true,
    subtree: true,
  });
})();// ==UserScript==
// @name        New script
// @namespace   Violentmonkey Scripts
// @icon
// @version     1.0.0
//
// @match       *://example.org/*
// @grant       none
//
// @author      -
// @description
// ==/UserScript==
