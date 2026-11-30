// Run It Back - content script for YouTube (Trusted-Types safe, phonetic/fuzzy voice command engine)

(function () {
  // Remove any leftover UI from previous extension reloads so fresh listeners always attach
  ["lofi-voice-container", "lofi-voice-widget", "lofi-voice-toast"].forEach((id) => {
    const old = document.getElementById(id);
    if (old) old.remove();
  });

  let recognition = null;
  let isListening = false;
  let loopInterval = null;
  let loopStart = null;
  let loopEnd = null;
  let lastCommandTime = 0;
  let watchdogTimer = null;

  // Mic lifecycle state
  let recActive = false; // true between recognition onstart and onend
  let restartTimer = null;
  let netFailures = 0; // consecutive transient "network" errors
  let useLocalSpeech = false; // on-device recognition (no network round trip)

  // Latency measurement (performance.now() timestamps)
  let utteranceFirstSeenAt = 0;
  const latencySamples = [];

  function recordLatency(action, heard) {
    const t = performance.now();
    const fromPartial = utteranceFirstSeenAt ? Math.round(t - utteranceFirstSeenAt) : null;
    if (fromPartial !== null && fromPartial < 10000) {
      latencySamples.push(fromPartial);
      if (latencySamples.length > 50) latencySamples.shift();
    }
    const avg = latencySamples.length
      ? Math.round(latencySamples.reduce((a, b) => a + b, 0) / latencySamples.length)
      : null;
    console.log(
      `[Lofi Voice] "${heard}" -> ${action} | partial→action: ${fromPartial}ms | avg(${latencySamples.length}): ${avg}ms`
    );
    utteranceFirstSeenAt = 0;
  }

  // Run a command in THIS tab
  function executeAction(action, arg) {
    switch (action) {
      case "replay-section": replaySection(arg); break;
      case "toggle-loop": toggleLoopSection(); break;
      case "start-loop": startLoopSection(); break;
      case "stop-loop": if (loopStart !== null) stopLoopSection(); break;
      case "save-bookmark": saveBookmark(); break;
      case "pause": pauseMusic(); break;
      case "play": resumeMusic(); break;
      case "skip-ad": skipAd(); break;
      case "volume-step": adjustVolume(arg); break;
      case "set-volume": setExactVolume(arg); break;
      case "toggle-mic": toggleVoiceListening(); break;
      default: break;
    }
  }

  // Voice commands are routed through background.js so they hit the AUDIBLE YouTube tab,
  // not just whichever tab the mic happens to be on. Falls back to local if routing fails.
  function dispatchVoiceAction(action, arg) {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) {
        chrome.runtime.sendMessage({ type: "ROUTE_ACTION", action, arg }, (res) => {
          if (chrome.runtime.lastError || !res || !res.routed) {
            executeAction(action, arg);
          }
        });
        return;
      }
    } catch (e) {}
    executeAction(action, arg);
  }

  // Delta-cursor state so continuous recognition never re-triggers old words
  let currentResultIndex = -1;
  let consumedWords = [];

  // Smart volume ducking state (lowers YouTube volume briefly while you speak)
  let savedVolume = null;
  let duckRestoreTimer = null;

  let settings = {
    rewindSeconds: 30,
    requireWakeWord: false,
    wakeWord: "lofi",
    autoDuck: true,
    onDeviceSpeech: false
  };

  // ================= SAFE DOM BUILDER (NO innerHTML — YOUTUBE TRUSTED-TYPES SAFE) =================
  function createEl(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (k === "className") node.className = v;
      else if (k === "textContent") node.textContent = v;
      else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, v);
      }
    });
    children.forEach((child) => {
      if (typeof child === "string") {
        node.appendChild(document.createTextNode(child));
      } else if (child instanceof Node) {
        node.appendChild(child);
      }
    });
    return node;
  }

  function clearChildren(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  // ================= SAFE STORAGE (FALLBACK TO LOCALSTORAGE) =================
  function getStorage(key, fallback, callback) {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.storage) {
        chrome.storage.local.get([key], (res) => {
          if (chrome.runtime.lastError) {
            const raw = localStorage.getItem(key);
            callback(raw ? JSON.parse(raw) : fallback);
            return;
          }
          callback(res && res[key] !== undefined ? res[key] : fallback);
        });
        return;
      }
    } catch (e) {}
    try {
      const raw = localStorage.getItem(key);
      callback(raw ? JSON.parse(raw) : fallback);
    } catch (e) {
      callback(fallback);
    }
  }

  function setStorage(key, value, callback) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {}
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.storage) {
        chrome.storage.local.set({ [key]: value }, () => {
          if (callback) callback();
        });
        return;
      }
    } catch (e) {}
    if (callback) callback();
  }

  getStorage("lofiSettings", settings, (val) => {
    if (val) settings = { ...settings, ...val };
  });

  try {
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.storage) {
      chrome.storage.onChanged.addListener((changes) => {
        if (changes.lofiSettings && changes.lofiSettings.newValue) {
          settings = { ...settings, ...changes.lofiSettings.newValue };
        }
        if (changes.lofiBookmarks) {
          renderDrawerBookmarks();
        }
      });
    }
  } catch (e) {}

  // ================= YOUTUBE PLAYER HELPERS =================
  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    }
    return `${mins}:${String(rem).padStart(2, "0")}`;
  }

  function getVideo() {
    const mainVideo = document.querySelector("video.html5-main-video");
    if (mainVideo) return mainVideo;
    const videos = Array.from(document.querySelectorAll("video"));
    return videos.find((v) => v.readyState > 0 && v.duration > 0) || videos[0] || null;
  }

  function seekVideoTo(targetSeconds) {
    const video = getVideo();
    if (!video) return false;
    const maxDur = Number.isFinite(video.duration) ? video.duration : targetSeconds + 10;
    const clamped = Math.max(0, Math.min(targetSeconds, maxDur));
    video.currentTime = clamped;
    if (video.paused) {
      video.play().catch(() => {});
    }
    return true;
  }

  function getCurrentChapterName() {
    const chapterEl = document.querySelector(".ytp-chapter-title-content");
    if (chapterEl && chapterEl.textContent && chapterEl.textContent.trim()) {
      return chapterEl.textContent.trim();
    }
    return null;
  }

  // Tracks user's explicit volume choice (0.05 to 1.0) so auto-ducking never overwrites it
  let userVolume = null;
  let lastVolumeChangeTime = 0;

  // Briefly lowers music volume when user starts speaking so mic hears voice clearly
  function duckMusicBriefly() {
    if (!settings.autoDuck) return;
    // Don't duck for 2.5 seconds after a volume command so user hears the new volume level clearly!
    if (Date.now() - lastVolumeChangeTime < 2500) return;

    const video = getVideo();
    if (!video || video.paused || video.muted) return;

    if (savedVolume === null) {
      savedVolume = userVolume !== null ? userVolume : video.volume;
      video.volume = Math.max(0.08, savedVolume * 0.25);
    }

    clearTimeout(duckRestoreTimer);
    duckRestoreTimer = setTimeout(() => {
      restoreMusicVolume();
    }, 1200);
  }

  function restoreMusicVolume() {
    clearTimeout(duckRestoreTimer);
    const video = getVideo();
    if (userVolume !== null && video) {
      video.volume = userVolume;
      savedVolume = null;
      return;
    }
    if (savedVolume !== null) {
      if (video) {
        video.volume = savedVolume;
      }
      savedVolume = null;
    }
  }

  // ================= UI UPDATES, AUTO-HIDE & TOAST =================
  let idleHideTimer = null;
  let isWidgetHovered = false;
  let isWidgetDragging = false;

  function wakeUpWidget() {
    const container = document.getElementById("lofi-voice-container");
    if (!container) return;
    container.classList.remove("idle-hidden");

    clearTimeout(idleHideTimer);
    idleHideTimer = setTimeout(() => {
      const drawer = document.getElementById("lofi-bookmarks-drawer");
      const drawerOpen = drawer && drawer.classList.contains("open");
      if (!isWidgetHovered && !isWidgetDragging && !drawerOpen) {
        container.classList.add("idle-hidden");
      }
    }, 3200);
  }

  function showToast(message) {
    wakeUpWidget();
    let toast = document.getElementById("lofi-voice-toast");
    if (!toast) {
      toast = createEl("div", { id: "lofi-voice-toast" });
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => {
      toast.classList.remove("visible");
    }, 2800);
  }

  function updateWidgetUI(subtext) {
    wakeUpWidget();
    const micBtn = document.getElementById("lofi-voice-mic-btn");
    const titleEl = document.getElementById("lofi-widget-title");
    const subEl = document.getElementById("lofi-widget-sub");
    const loopBtn = document.getElementById("lofi-loop-btn");

    if (!micBtn) return;

    if (isListening) {
      micBtn.classList.add("listening");
      if (titleEl) titleEl.textContent = "🟢 Run It Back · Mic ON";
    } else {
      micBtn.classList.remove("listening");
      if (titleEl) titleEl.textContent = "⚪ Mic Off (Click 🎙️)";
    }

    if (subtext && subEl) {
      subEl.textContent = subtext;
    }

    if (loopBtn) {
      if (loopStart !== null && loopEnd !== null) {
        loopBtn.classList.add("active-loop");
        loopBtn.textContent = `🔁 ${formatTime(loopStart)}–${formatTime(loopEnd)}`;
      } else {
        loopBtn.classList.remove("active-loop");
        loopBtn.textContent = "🔁 Loop";
      }
    }
  }

  // ================= AD DETECTION & SKIP =================
  function isAdPlaying() {
    const player = document.getElementById("movie_player");
    return !!(player && player.classList.contains("ad-showing"));
  }

  function skipAd() {
    if (!isAdPlaying()) {
      showToast("ℹ️ No ad is playing right now");
      return;
    }
    const btn = document.querySelector(
      ".ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button, .ytp-ad-skip-button-container button"
    );
    if (btn && btn.offsetParent !== null) {
      // Same click a user would make on YouTube's own Skip button
      btn.click();
      showToast("⏭️ Ad skipped");
      updateWidgetUI("⏭️ Ad skipped");
    } else {
      showToast("⏳ Skip button not available yet (or this ad can't be skipped)");
      updateWidgetUI("⏳ Ad not skippable yet");
    }
  }

  // ================= CORE ACTIONS (REPLAY, LOOP, SAVE) =================
  function replaySection(customSeconds) {
    if (isAdPlaying()) {
      showToast("📢 Ad playing - say 'skip' to skip it");
      return;
    }
    restoreMusicVolume();
    const video = getVideo();
    if (!video) {
      showToast("⚠️ Open a YouTube video first!");
      return;
    }

    const jumpBack = customSeconds || Number(settings.rewindSeconds) || 30;
    const targetTime = Math.max(0, video.currentTime - jumpBack);
    seekVideoTo(targetTime);

    const chapter = getCurrentChapterName();
    const label = chapter ? ` • ${chapter}` : "";
    showToast(`⏪ Replayed ${jumpBack}s → ${formatTime(targetTime)}${label}`);
    updateWidgetUI(`⏪ Rewound to ${formatTime(targetTime)}`);
  }

  function startLoopSection() {
    if (isAdPlaying()) {
      showToast("📢 Ad playing - say 'skip' to skip it");
      return;
    }
    restoreMusicVolume();
    const video = getVideo();
    if (!video) {
      showToast("⚠️ Open a YouTube video first!");
      return;
    }

    const duration = Number(settings.rewindSeconds) || 30;
    loopEnd = Math.max(5, video.currentTime);
    loopStart = Math.max(0, loopEnd - duration);
    seekVideoTo(loopStart);

    clearInterval(loopInterval);
    loopInterval = setInterval(() => {
      const v = getVideo();
      if (!v || v.paused || loopStart === null || loopEnd === null) return;
      if (v.currentTime >= loopEnd || v.currentTime < loopStart - 2) {
        v.currentTime = loopStart;
      }
    }, 200);

    showToast(`🔁 Looping ${formatTime(loopStart)} – ${formatTime(loopEnd)}`);
    updateWidgetUI(`🔁 Looping ${formatTime(loopStart)}–${formatTime(loopEnd)}`);
  }

  function stopLoopSection() {
    restoreMusicVolume();
    clearInterval(loopInterval);
    loopInterval = null;
    loopStart = null;
    loopEnd = null;
    showToast("🔓 Loop Stopped");
    updateWidgetUI("🔓 Loop stopped");
  }

  function toggleLoopSection() {
    if (loopStart !== null && loopEnd !== null) {
      stopLoopSection();
    } else {
      startLoopSection();
    }
  }

  function saveBookmark() {
    restoreMusicVolume();
    const video = getVideo();
    if (!video) {
      showToast("⚠️ Open a YouTube video first!");
      return;
    }

    const timestamp = Math.floor(video.currentTime);
    const title = document.title.replace(" - YouTube", "").trim() || "YouTube Lofi Mix";
    const chapter = getCurrentChapterName();
    const urlObj = new URL(window.location.href);
    const videoId = urlObj.searchParams.get("v") || "live";

    const bookmark = {
      id: `${videoId}_${timestamp}_${Date.now()}`,
      videoId,
      title,
      chapter: chapter || title,
      timestamp,
      formattedTime: formatTime(timestamp),
      createdAt: Date.now()
    };

    getStorage("lofiBookmarks", [], (list) => {
      const updated = [bookmark, ...(Array.isArray(list) ? list : [])].slice(0, 30);
      setStorage("lofiBookmarks", updated, () => {
        showToast(`🔖 Beat Saved @ ${bookmark.formattedTime}!`);
        updateWidgetUI(`🔖 Saved @ ${bookmark.formattedTime}`);
        renderDrawerBookmarks(updated);
        const drawer = document.getElementById("lofi-bookmarks-drawer");
        if (drawer) drawer.classList.add("open");
      });
    });
  }

  // ================= PHONETIC + FUZZY INTENT CLASSIFIER =================
  // Converts any word into a consonant/phonetic skeleton so mumbled or half-baked words match!
  function phoneticSkeleton(word) {
    return word
      .toLowerCase()
      .replace(/[^a-z]/g, "")
      .replace(/ph/g, "f")
      .replace(/[bpv]/g, "p")
      .replace(/[ckq]/g, "k")
      .replace(/[dt]/g, "t")
      .replace(/[sz]/g, "s")
      .replace(/[lr]/g, "r")
      .replace(/[mn]/g, "n")
      .replace(/[aeiouyhw]/g, "")
      .replace(/(.)\1+/g, "$1");
  }

  // Levenshtein edit distance for fuzzy matching half-spoken words
  function editSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    return 1 - dp[m][n] / Math.max(m, n);
  }

  const INTENT_LEXICON = {
    STOP_LOOP: {
      phrases: [
        "stop loop",
        "end loop",
        "clear loop",
        "cancel loop",
        "no loop",
        "stop the loop",
        "exit loop",
        "stop repeating",
        "unloop"
      ],
      words: ["unloop", "unlock"],
      targets: ["unloop"]
    },
    SAVE: {
      phrases: [
        "save beat",
        "save this",
        "save it",
        "safe beat",
        "say beat",
        "same beat",
        "save the beat",
        "bookmark this",
        "mark this",
        "mark beat",
        "good beat",
        "nice beat",
        "keep this",
        "save song",
        "save track",
        "save drop"
      ],
      words: [
        "save",
        "saved",
        "saving",
        "safe",
        "shave",
        "bookmark",
        "bookmarks",
        "bookmarked",
        "mark",
        "favorite",
        "favourite",
        "keep"
      ],
      targets: ["save", "bookmark", "favorite"]
    },
    LOOP: {
      phrases: [
        "loop this",
        "look this",
        "luke this",
        "love this",
        "lock this",
        "lose this",
        "move this",
        "do this",
        "loop it",
        "look it",
        "loop section",
        "loop beat",
        "repeat this",
        "repeat section",
        "hold this"
      ],
      words: [
        "loop",
        "loops",
        "looping",
        "looped",
        "luke",
        "lup",
        "loom",
        "loose",
        "loot",
        "hoop",
        "group"
      ],
      targets: ["loop", "looping"]
    },
    REPLAY: {
      phrases: [
        "run it back",
        "play again",
        "go back",
        "we play",
        "free play",
        "three play",
        "read play",
        "red play",
        "real play",
        "pre play",
        "re play",
        "he play",
        "be play",
        "play back",
        "playback",
        "way back",
        "once more",
        "one more time",
        "play that again",
        "bring it back",
        "take it back",
        "jump back"
      ],
      words: [
        "replay",
        "re-play",
        "replayed",
        "replaying",
        "reply",
        "replied",
        "replace",
        "relay",
        "delay",
        "ebay",
        "ripley",
        "reflex",
        "reflect",
        "reload",
        "retake",
        "reset",
        "rewind",
        "rewound",
        "remind",
        "back",
        "again",
        "repeat",
        "repla",
        "rewin"
      ],
      targets: ["replay", "rewind", "repeat", "back", "again"]
    },
    STOP_MUSIC: {
      phrases: [
        "stop music",
        "stop the music",
        "stop video",
        "stop playing",
        "stop it",
        "pause music",
        "pause video",
        "pause it",
        "hold on",
        "wait a second",
        "shut up",
        "be quiet"
      ],
      words: [
        "stop",
        "stopped",
        "stopping",
        "top",
        "stab",
        "stuff",
        "stock",
        "stoop",
        "step",
        "pause",
        "paused",
        "pausing",
        "pass",
        "paws",
        "pos",
        "boss",
        "quiet",
        "mute",
        "halt",
        "wait"
      ],
      targets: ["stop", "pause", "quiet", "mute"]
    },
    PLAY_MUSIC: {
      phrases: [
        "start music",
        "play music",
        "play video",
        "resume music",
        "resume video",
        "keep going",
        "carry on",
        "go ahead"
      ],
      words: [
        "play",
        "playing",
        "start",
        "started",
        "star",
        "stark",
        "stat",
        "resume",
        "continue",
        "unpause"
      ],
      targets: ["play", "start", "resume", "continue"]
    },
    SKIP_AD: {
      phrases: ["skip ad", "skip add", "skip the ad", "skip this ad", "skip ads", "skip it", "next ad"],
      words: ["skip", "skipped", "skipping", "skit", "scrip", "skype", "ship", "skid"],
      targets: ["skip"]
    },
    VOLUME_DOWN: {
      phrases: [
        "volume down",
        "sound down",
        "turn it down",
        "turn down",
        "go down",
        "bring it down",
        "lower volume",
        "lower sound",
        "lover volume",
        "low volume",
        "low sound",
        "reduce volume",
        "reduce sound",
        "decrease volume",
        "decrease sound",
        "make it quieter",
        "make it low",
        "too loud",
        "background mode"
      ],
      words: [
        "lower",
        "low",
        "lover",
        "lore",
        "law",
        "slower",
        "blower",
        "mower",
        "floor",
        "down",
        "town",
        "dawn",
        "done",
        "softer",
        "soft",
        "quieter",
        "decrease",
        "reduce",
        "less",
        "dim",
        "minimum",
        "whisper"
      ],
      targets: ["lower", "lover", "softer", "quieter", "decrease", "reduce"]
    },
    VOLUME_UP: {
      phrases: [
        "volume up",
        "sound up",
        "turn it up",
        "turn up",
        "go up",
        "bring it up",
        "higher volume",
        "higher sound",
        "hire volume",
        "hire sound",
        "high volume",
        "high sound",
        "increase volume",
        "increase sound",
        "raise volume",
        "raise sound",
        "max volume",
        "full volume",
        "make it louder"
      ],
      words: [
        "higher",
        "hire",
        "hired",
        "fire",
        "hair",
        "wire",
        "tire",
        "flyer",
        "prior",
        "high",
        "hi",
        "louder",
        "loud",
        "cloud",
        "load",
        "lord",
        "up",
        "increase",
        "raise",
        "boost",
        "max",
        "maximum",
        "full"
      ],
      targets: ["higher", "hire", "louder", "increase", "boost"]
    }
  };

  let currentLevelPct = null;
  let volumeGuardVideo = null;

  function ensureVolumeGuard(v) {
    if (!v || volumeGuardVideo === v) return;
    volumeGuardVideo = v;
    v.addEventListener("volumechange", () => {
      // If user explicitly set a volume and we aren't currently ducking, prevent YouTube from resetting v.volume
      if (userVolume !== null && savedVolume === null && Math.abs(v.volume - userVolume) > 0.02) {
        v.volume = userVolume;
      }
    });
  }

  function applyHardwareVolume(targetPct) {
    clearTimeout(duckRestoreTimer);
    lastVolumeChangeTime = Date.now();
    savedVolume = null;

    const v = getVideo();
    if (!v) return 100;

    ensureVolumeGuard(v);

    const clampedPct = Math.max(5, Math.min(100, Math.round(targetPct)));
    currentLevelPct = clampedPct;

    const html5Vol = Math.max(0.05, Math.min(1.0, clampedPct / 100));
    userVolume = html5Vol;

    // 1. Tell YouTube's MAIN-world #movie_player controller to update its internal volume & UI slider
    try {
      window.dispatchEvent(
        new CustomEvent("lofi-yt-bridge", {
          detail: { type: "SET_VOLUME", volume: clampedPct }
        })
      );
    } catch (e) {}

    // 2. Directly set and enforce HTML5 <video> volume
    v.muted = false;
    v.volume = html5Vol;

    // Re-assert after 60ms in case YouTube's internal event handler tried to clamp it
    setTimeout(() => {
      if (v && userVolume !== null && savedVolume === null) {
        v.muted = false;
        v.volume = userVolume;
      }
    }, 60);

    return clampedPct;
  }

  function adjustVolume(delta) {
    const v = getVideo();
    if (currentLevelPct === null) {
      const base = userVolume !== null ? userVolume : v ? v.volume : 1;
      currentLevelPct = Math.round(base * 100);
    }
    const stepPct = Math.round(delta * 100);
    const nextPct = applyHardwareVolume(currentLevelPct + stepPct);
    const icon = delta < 0 ? "🔉" : "🔊";
    showToast(`${icon} Sound ${delta < 0 ? "Lowered" : "Raised"} → ${nextPct}%`);
    updateWidgetUI(`${icon} Volume: ${nextPct}%`);
  }

  function setExactVolume(percent) {
    const nextPct = applyHardwareVolume(percent);
    showToast(`🔊 Volume Set → ${nextPct}%`);
    updateWidgetUI(`🔊 Volume: ${nextPct}%`);
  }

  const SPOKEN_NUMBERS = {
    zero: 5,
    five: 5,
    ten: 10,
    fifteen: 15,
    twenty: 20,
    thirty: 30,
    forty: 40,
    fourty: 40,
    fifty: 50,
    sixty: 60,
    seventy: 70,
    eighty: 80,
    ninety: 90,
    hundred: 100,
    full: 100,
    max: 100,
    half: 50
  };

  function extractSpokenVolumePercent(fullPoolText, wordsPool) {
    // Don't treat "replay 30" or "back 30" as volume
    if (/(?:replay|re-play|reply|replace|rewind|back)\s+\d+/.test(fullPoolText)) {
      return null;
    }

    // 1. Match "volume 30", "sound 30", "valium 30", "value 30", "follow 30", "level 30", "set 30", "30%", "30 percent"
    const digitMatch = fullPoolText.match(
      /(?:volume|valium|value|column|follow|for you|sound|found|round|level|set|at)\s+(?:to\s+|at\s+)?(\d{1,3})|(\d{1,3})\s*(?:%|percent|per cent)/
    );
    if (digitMatch) {
      const n = parseInt(digitMatch[1] || digitMatch[2], 10);
      if (n >= 1 && n <= 150) return n;
    }

    // 2. Match "volume thirty", "sound fifty", etc.
    for (const [word, num] of Object.entries(SPOKEN_NUMBERS)) {
      const rx = new RegExp(
        `(?:volume|valium|value|column|follow|sound|found|level|set)\\s+(?:to\\s+|at\\s+)?${word}\\b|\\b${word}\\s+(?:percent|per cent)`
      );
      if (rx.test(fullPoolText)) {
        return num;
      }
    }

    // 3. Even if Google drops the word "volume" and only hears a standalone number like "30" or "thirty"
    for (const w of wordsPool) {
      const clean = w.replace(/%/g, "");
      if (/^\d{1,3}$/.test(clean)) {
        const n = parseInt(clean, 10);
        if (n >= 5 && n <= 150) return n;
      }
      if (SPOKEN_NUMBERS[clean] !== undefined && clean !== "full" && clean !== "max" && clean !== "half") {
        return SPOKEN_NUMBERS[clean];
      }
    }

    return null;
  }

  function pauseMusic() {
    restoreMusicVolume();
    const v = getVideo();
    if (!v) return;
    try {
      window.dispatchEvent(new CustomEvent("lofi-yt-bridge", { detail: { type: "PAUSE" } }));
    } catch (e) {}
    v.pause();
    showToast("⏸️ Music Stopped");
    updateWidgetUI("⏸️ Music paused");
  }

  function resumeMusic() {
    restoreMusicVolume();
    const v = getVideo();
    if (!v) return;
    const wasPaused = v.paused;
    try {
      window.dispatchEvent(new CustomEvent("lofi-yt-bridge", { detail: { type: "PLAY" } }));
    } catch (e) {}
    v.play().catch(() => {});
    showToast(wasPaused ? "▶️ Music Playing" : "▶️ Already playing");
    updateWidgetUI(wasPaused ? "▶️ Music playing" : "▶️ Already playing");
  }

  function classifyHalfBakedIntent(phrasesPool, wordsPool) {
    const joined = phrasesPool.join(" | ");

    // 1. Phrase match (check multi-word phrases first so "play again" -> REPLAY, "stop loop" -> STOP_LOOP)
    for (const [intent, data] of Object.entries(INTENT_LEXICON)) {
      if (data.phrases.some((p) => joined.includes(p))) {
        return { intent, reason: "phrase" };
      }
    }

    // 2. Direct & prefix word match (catches half-spoken words like "repla", "rewi", "bookm", "loo", "sto", "pau")
    for (const w of wordsPool) {
      if (w.length < 2) continue;
      if (INTENT_LEXICON.STOP_LOOP.words.includes(w)) return { intent: "STOP_LOOP", reason: w };
      if (INTENT_LEXICON.SAVE.words.includes(w) || w.startsWith("bookm") || w.startsWith("favo")) {
        return { intent: "SAVE", reason: w };
      }
      if (INTENT_LEXICON.LOOP.words.includes(w) || w.startsWith("loop")) {
        return { intent: "LOOP", reason: w };
      }
      if (
        INTENT_LEXICON.REPLAY.words.includes(w) ||
        w.startsWith("repla") ||
        w.startsWith("rewin") ||
        w.startsWith("re-pl")
      ) {
        return { intent: "REPLAY", reason: w };
      }
      if (INTENT_LEXICON.SKIP_AD.words.includes(w) || w.startsWith("skip")) {
        return { intent: "SKIP_AD", reason: w };
      }
      if (INTENT_LEXICON.STOP_MUSIC.words.includes(w) || w.startsWith("paus") || w.startsWith("stop")) {
        return { intent: "STOP_MUSIC", reason: w };
      }
      if (INTENT_LEXICON.PLAY_MUSIC.words.includes(w) || w.startsWith("resum")) {
        return { intent: "PLAY_MUSIC", reason: w };
      }
      if (INTENT_LEXICON.VOLUME_DOWN.words.includes(w) || w.startsWith("quieter") || w.startsWith("softer")) {
        return { intent: "VOLUME_DOWN", reason: w };
      }
      if (INTENT_LEXICON.VOLUME_UP.words.includes(w) || w.startsWith("louder") || w.startsWith("higher")) {
        return { intent: "VOLUME_UP", reason: w };
      }
    }

    // 3. Fuzzy Levenshtein + Phonetic Skeleton match (catches mumbled/half-baked words!)
    for (const w of wordsPool) {
      if (w.length < 3) continue;
      const skel = phoneticSkeleton(w);

      // Phonetic skeletons:
      // "rpl" = replay/ripley/replace/reply
      // "rwnt" / "rwnd" = rewind
      // "bkmrk" = bookmark
      // "stp" = stop
      if (skel === "rpl" || skel === "rpr" || skel === "rwnt" || skel === "rwn") {
        return { intent: "REPLAY", reason: `phonetic(${w})` };
      }
      if (skel === "bkmrk" || skel === "bknrk") {
        return { intent: "SAVE", reason: `phonetic(${w})` };
      }
      if (skel === "stp") {
        return { intent: "STOP_MUSIC", reason: `phonetic(${w})` };
      }

      // Edit similarity >= 0.72 against core targets
      for (const [intent, data] of Object.entries(INTENT_LEXICON)) {
        for (const target of data.targets) {
          if (editSimilarity(w, target) >= 0.72) {
            return { intent, reason: `fuzzy(${w}~${target})` };
          }
        }
      }
    }

    return null;
  }

  const INTENT_TO_ACTION = {
    STOP_LOOP: ["stop-loop"],
    SAVE: ["save-bookmark"],
    LOOP: ["start-loop"],
    REPLAY: ["replay-section"],
    STOP_MUSIC: ["pause"],
    PLAY_MUSIC: ["play"],
    SKIP_AD: ["skip-ad"],
    VOLUME_DOWN: ["volume-step", -0.25],
    VOLUME_UP: ["volume-step", 0.25]
  };

  const isStateIntent = (it) => it === "STOP_MUSIC" || it === "PLAY_MUSIC";

  // Find every command in a quickly-spoken phrase, in order (e.g. "replay stop" -> [REPLAY, STOP_MUSIC]).
  // Exact lexicon phrases are matched first (longest wins), then single words.
  function parseIntentSequence(words) {
    const clean = words.map((w) => w.replace(/[.,!?;:"]+/g, ""));
    const phraseList = [];
    for (const [intent, data] of Object.entries(INTENT_LEXICON)) {
      for (const p of data.phrases) phraseList.push({ intent, p, n: p.split(" ").length });
    }
    phraseList.sort((a, b) => b.n - a.n);

    const intents = [];
    let i = 0;
    while (i < clean.length) {
      let used = 1;
      let found = null;
      for (const { intent, p, n } of phraseList) {
        if (n > 1 && i + n <= clean.length && clean.slice(i, i + n).join(" ") === p) {
          found = intent;
          used = n;
          break;
        }
      }
      if (!found) {
        const m = classifyHalfBakedIntent([clean[i]], [clean[i]]);
        if (m) found = m.intent;
      }
      if (found) intents.push(found);
      i += used;
    }

    // Stop/Play are states: only the LAST one in the phrase matters (net effect), so no flicker
    let lastState = -1;
    intents.forEach((it, k) => {
      if (isStateIntent(it)) lastState = k;
    });
    return {
      rawCount: intents.length,
      intents: intents.filter((it, k) => !isStateIntent(it) || k === lastState).slice(0, 4)
    };
  }

  // Ignore an identical command repeated within 500ms (interim/final duplicates), but never block a different one
  let lastFiredAction = null;
  let lastFiredAt = 0;

  function processResultStream(resultIndex, latestResult) {
    if (resultIndex !== currentResultIndex) {
      currentResultIndex = resultIndex;
      consumedWords = [];
      utteranceFirstSeenAt = performance.now();
    }

    const primaryTranscript = (latestResult[0]?.transcript || "").toLowerCase().trim();
    if (!primaryTranscript) return;

    const allWords = primaryTranscript.split(/\s+/).filter(Boolean);
    const cleanAll = allWords.map((w) => w.replace(/[.,!?;:"]+/g, "")).filter(Boolean);
    if (cleanAll.length === 0) {
      if (latestResult.isFinal) utteranceFirstSeenAt = 0;
      return;
    }

    let prefixLen = 0;
    while (
      prefixLen < consumedWords.length &&
      prefixLen < cleanAll.length &&
      consumedWords[prefixLen] === cleanAll[prefixLen]
    ) {
      prefixLen++;
    }

    let newWords;
    if (prefixLen === consumedWords.length) {
      newWords = cleanAll.slice(prefixLen);
      if (newWords.length === 0) {
        if (latestResult.isFinal) utteranceFirstSeenAt = 0;
        return;
      }
    } else {
      const oldTail = consumedWords.slice(prefixLen).join("");
      const newTailWords = cleanAll.slice(prefixLen);
      const newTailJoined = newTailWords.join("");
      const isRevision =
        !newTailJoined ||
        (oldTail.length >= 3 &&
          newTailJoined.length >= 3 &&
          (phoneticSkeleton(oldTail) === phoneticSkeleton(newTailJoined) ||
            editSimilarity(oldTail, newTailJoined) >= 0.72 ||
            newTailJoined.startsWith(oldTail) ||
            oldTail.startsWith(newTailJoined)));
      if (isRevision) {
        consumedWords = cleanAll;
        if (latestResult.isFinal) utteranceFirstSeenAt = 0;
        return;
      }
      newWords = newTailWords;
      utteranceFirstSeenAt = performance.now();
    }

    if (!utteranceFirstSeenAt) utteranceFirstSeenAt = performance.now();

    // Collect top 10 alternative acoustic hypotheses for the newly spoken words
    const phrasesPool = [newWords.join(" ")];
    const wordsPool = [...newWords];

    for (let a = 1; a < latestResult.length; a++) {
      const altTranscript = (latestResult[a]?.transcript || "").toLowerCase().trim();
      if (!altTranscript) continue;
      const altWords = altTranscript.split(/\s+/).filter(Boolean);
      const tailSlice = altWords.slice(Math.max(0, altWords.length - (newWords.length + 1)));
      phrasesPool.push(tailSlice.join(" "));
      wordsPool.push(...tailSlice);
    }

    // Live UI feedback
    updateWidgetUI(`🎙️ "${newWords.slice(-4).join(" ")}"`);

    const now = Date.now();
    if (now - lastCommandTime < 120) return;

    const fullPoolText = phrasesPool.join(" ");

    if (settings.requireWakeWord) {
      const wake = (settings.wakeWord || "lofi").toLowerCase();
      if (!fullPoolText.includes(wake) && !fullPoolText.includes("lo-fi") && !fullPoolText.includes("low fi")) {
        if (latestResult.isFinal) {
          updateWidgetUI(`🔒 Wake word ON - say "${wake} stop" (turn off in popup)`);
        }
        return;
      }
    }

    let triggered = false;
    let firedAction = null;

    // Check custom volume e.g. "volume 30", "volume thirty", "30 percent", or standalone "30"
    const spokenVolPct = extractSpokenVolumePercent(fullPoolText, wordsPool);
    if (spokenVolPct !== null) {
      firedAction = "set-volume";
      dispatchVoiceAction("set-volume", spokenVolPct);
      triggered = true;
    }

    // Check custom seconds e.g. "replay 45" or "back 60"
    if (!triggered) {
      const numMatch = fullPoolText.match(/(?:replay|re-play|reply|replace|rewind|back)\s+(\d+)/);
      if (numMatch) {
        const secs = parseInt(numMatch[1], 10);
        if (secs > 0 && secs <= 600) {
          firedAction = "replay-section";
          dispatchVoiceAction("replay-section", secs);
          triggered = true;
        }
      }
    }

    if (!triggered && newWords.length >= 2) {
      // Several commands in one quick phrase, e.g. "replay stop" or "start stop start"
      const parsed = parseIntentSequence(newWords);
      if (parsed.rawCount >= 2) {
        const names = [];
        for (const intent of parsed.intents) {
          const mapped = INTENT_TO_ACTION[intent];
          if (!mapped) continue;
          names.push(mapped[0]);
          dispatchVoiceAction(mapped[0], mapped[1]);
        }
        if (names.length) {
          firedAction = names.join("+");
          triggered = true;
        }
      }
    }

    if (!triggered) {
      const match = classifyHalfBakedIntent(phrasesPool, wordsPool);
      if (match) {
        const mapped = INTENT_TO_ACTION[match.intent];
        if (mapped) {
          const sameAsLast = lastFiredAction === mapped[0] && now - lastFiredAt < 500;
          if (sameAsLast) {
            // duplicate of the command we just ran (interim -> final): consume it silently
            consumedWords = cleanAll;
            if (latestResult.isFinal) utteranceFirstSeenAt = 0;
            return;
          }
          firedAction = mapped[0];
          dispatchVoiceAction(mapped[0], mapped[1]);
          triggered = true;
        }
      }
    }

    if (triggered) {
      lastCommandTime = now;
      lastFiredAction = firedAction;
      lastFiredAt = now;
      consumedWords = cleanAll;
      recordLatency(firedAction, newWords.join(" "));
    } else if (latestResult.isFinal) {
      utteranceFirstSeenAt = 0;
      // Show on the widget when the mic heard something that isn't a command (helps debugging)
      updateWidgetUI(`✗ heard "${newWords.slice(-4).join(" ")}" - not a command`);
    }
  }

  // ================= SPEECH RECOGNITION LIFECYCLE =================
  function initSpeechRecognition() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      showToast("⚠️ Web Speech API not supported in this browser.");
      updateWidgetUI("Speech API unsupported");
      return null;
    }

    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 10;
    rec.lang = navigator.language && navigator.language.startsWith("en") ? navigator.language : "en-US";
    if (useLocalSpeech && "processLocally" in rec) rec.processLocally = true;

    rec.onstart = () => {
      recActive = true;
      currentResultIndex = -1;
      consumedWords = [];
      utteranceFirstSeenAt = 0;
      updateWidgetUI("Say: Replay • Loop • Save");
    };

    rec.onspeechstart = () => {
      if (!utteranceFirstSeenAt) utteranceFirstSeenAt = performance.now();
      wakeUpWidget();
      duckMusicBriefly();
    };

    rec.onspeechend = () => {
      restoreMusicVolume();
      wakeUpWidget();
    };

    rec.onresult = (event) => {
      netFailures = 0; // recognizer is clearly working
      wakeUpWidget();
      const idx = event.results.length - 1;
      if (idx < 0) return;
      const last = event.results[idx];
      console.log(
        `[Lofi Voice] heard ${last.isFinal ? "final" : "interim"}: "${last[0].transcript}" ` +
          `(idx=${idx}, ${useLocalSpeech ? "on-device" : "cloud"})`
      );
      processResultStream(idx, last);
    };

    rec.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") return;
      console.warn("[Lofi Voice] Speech Error:", event.error);
      if (event.error === "language-not-supported" || event.error === "phrases-not-supported") {
        if (useLocalSpeech) {
          useLocalSpeech = false;
          showToast("ℹ️ On-device speech unavailable - using cloud speech");
        }
        return; // onend restarts in cloud mode
      }
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        isListening = false;
        updateWidgetUI("❌ Mic Blocked (Allow in URL bar)");
        showToast("🎙️ Microphone blocked! Click the tune/lock icon next to youtube.com in the address bar and Allow Microphone.");
      } else if (event.error === "network") {
        // Transient network hiccups are common - retry with backoff instead of dying permanently
        netFailures += 1;
        if (netFailures >= 6) {
          isListening = false;
          updateWidgetUI("❌ Speech service unreachable");
          showToast("⚠️ Speech service keeps failing. Check your connection (Brave blocks Google speech - use Chrome/Edge).");
        } else {
          updateWidgetUI(`⚠️ Reconnecting speech (${netFailures}/6)...`);
        }
      } else if (event.error === "audio-capture") {
        isListening = false;
        updateWidgetUI("❌ No Mic Found");
        showToast("⚠️ No working microphone detected.");
      }
    };

    rec.onend = () => {
      recActive = false;
      restoreMusicVolume();
      if (isListening) {
        scheduleRestart(Math.min(2000, 40 * Math.pow(2, netFailures)));
      }
    };

    return rec;
  }

  // Restart the recognizer reliably: retries with backoff until it actually starts
  function scheduleRestart(delay) {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      if (!isListening || !recognition || recActive) return;
      try {
        if ("processLocally" in recognition) recognition.processLocally = useLocalSpeech;
        recognition.start();
      } catch (e) {
        // InvalidStateError etc. - try again with a longer delay instead of giving up silently
        scheduleRestart(Math.min(1500, Math.max(60, (delay || 40) * 2)));
      }
    }, delay);
  }

  // Use on-device speech recognition when available: removes the network round trip (lower latency)
  function setupOnDeviceSpeech() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!settings.onDeviceSpeech || !SR || typeof SR.available !== "function") return;
    if (!recognition || !("processLocally" in recognition)) return;

    const lang = recognition.lang;
    const enableLocal = () => {
      if (useLocalSpeech) return;
      useLocalSpeech = true;
      showToast("⚡ On-device speech enabled (lower latency)");
      try {
        recognition.abort(); // onend restarts it in on-device mode
      } catch (e) {}
    };

    SR.available({ langs: [lang], processLocally: true })
      .then(async (status) => {
        if (status === "available") {
          enableLocal();
        } else if ((status === "downloadable" || status === "downloading") && typeof SR.install === "function") {
          showToast("⬇️ Downloading on-device speech pack for lower latency...");
          const ok = await SR.install({ langs: [lang], processLocally: true });
          if (ok) enableLocal();
        }
      })
      .catch(() => {});
  }

  // Bluetooth Headset Hardware Media Button Integration (MediaSession API)
  // Lets you double-tap / press "Previous Track" on your Bluetooth earbuds from another room to Replay!
  function bindBluetoothMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler("previoustrack", () => {
        replaySection();
      });
      navigator.mediaSession.setActionHandler("seekbackward", () => {
        replaySection();
      });
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        toggleLoopSection();
      });
    } catch (e) {}
  }

  // Check if Chrome is accidentally listening to the Laptop Internal Mic instead of the Bluetooth Headset Mic
  async function checkBluetoothMicRouting() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter((d) => d.kind === "audioinput");
      const defaultMic = audioInputs.find((d) => d.deviceId === "default") || audioInputs[0];
      const btMic = audioInputs.find((d) =>
        /bluetooth|hands-free|headset|airpods|buds|rockerz|sony|jbl|bose|wh-|wf-/i.test(d.label)
      );

      if (defaultMic && defaultMic.label) {
        const isDefaultInternal = /internal|realtek|array|laptop|pc/i.test(defaultMic.label);
        if (isDefaultInternal && btMic) {
          showToast(
            `🎧 Tip: Chrome is using "${defaultMic.label}". Switch Chrome/Windows Mic to "${btMic.label}" for walk-away Bluetooth range!`
          );
        }
      }
    } catch (e) {}
  }

  // Auto-rebind speech recognition when Bluetooth headset connects/disconnects
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", () => {
      if (isListening && recognition) {
        try {
          recognition.abort(); // onend restarts it on the new default mic
        } catch (e) {}
      }
    });
  }

  // Synchronous user-gesture handler (NO async/await before recognition.start!)
  function toggleVoiceListening() {
    if (!recognition) {
      recognition = initSpeechRecognition();
      if (!recognition) return;
    }

    if (isListening) {
      isListening = false;
      clearInterval(watchdogTimer);
      clearTimeout(restartTimer);
      restoreMusicVolume();
      try {
        recognition.abort();
      } catch (e) {}
      showToast("⚪ Voice Control Off");
      updateWidgetUI("Click 🎙️ to start");
    } else {
      isListening = true;
      netFailures = 0;
      if (!settings.onDeviceSpeech) useLocalSpeech = false;
      updateWidgetUI("Starting mic...");
      bindBluetoothMediaSession();
      try {
        recognition.start();
        showToast("🟢 Mic ON! Say 'Replay', 'Loop', 'Save', 'Stop' or 'Start'");
      } catch (e) {
        // Already started
      }

      checkBluetoothMicRouting();
      setupOnDeviceSpeech();

      // Health check: never force-stop the recognizer; only revive it if it died silently
      clearInterval(watchdogTimer);
      let ticks = 0;
      watchdogTimer = setInterval(() => {
        ticks += 1;
        if (ticks % 12 === 0) bindBluetoothMediaSession();
        if (isListening && recognition && !recActive) {
          scheduleRestart(0);
        }
      }, 2000);
    }
  }

  // ================= SAVED BEATS DRAWER & WIDGET (100% CREATE-ELEMENT) =================
  function renderDrawerBookmarks(providedList) {
    const listEl = document.getElementById("lofi-drawer-list");
    const countBtn = document.getElementById("lofi-drawer-toggle-btn");
    if (!listEl) return;

    const render = (bookmarks) => {
      const items = Array.isArray(bookmarks) ? bookmarks : [];
      if (countBtn) {
        countBtn.textContent = `📂 (${items.length})`;
      }
      clearChildren(listEl);

      if (items.length === 0) {
        listEl.appendChild(
          createEl("div", {
            textContent: 'No saved beats yet. Click "🔖 Save" or say "Save"!',
            style: { fontSize: "11px", color: "#a1a1aa", padding: "4px 0" }
          })
        );
        return;
      }

      items.forEach((bm) => {
        const row = createEl(
          "div",
          {
            className: "lofi-drawer-item",
            onclick: () => {
              if (window.location.href.includes(bm.videoId) || bm.videoId === "live") {
                seekVideoTo(bm.timestamp);
                showToast(`⏩ Jumped to ${bm.formattedTime}`);
              } else {
                window.location.href = `https://www.youtube.com/watch?v=${bm.videoId}&t=${bm.timestamp}s`;
              }
            }
          },
          [
            createEl("span", {
              className: "lofi-drawer-item-title",
              title: bm.title || "",
              textContent: bm.chapter || bm.title || "Saved Beat"
            }),
            createEl("span", {
              className: "lofi-drawer-item-time",
              textContent: `▶ ${bm.formattedTime}`
            })
          ]
        );
        listEl.appendChild(row);
      });
    };

    if (providedList) {
      render(providedList);
    } else {
      getStorage("lofiBookmarks", [], render);
    }
  }

  function injectWidget() {
    if (document.getElementById("lofi-voice-container")) return;

    const drawerList = createEl("div", { id: "lofi-drawer-list" });
    const drawerHeader = createEl("div", { className: "lofi-drawer-header" }, [
      createEl("span", { textContent: "🔖 Saved Beat Drops" }),
      createEl("button", {
        className: "lofi-drawer-clear",
        id: "lofi-drawer-clear-btn",
        textContent: "Clear All",
        onclick: () => setStorage("lofiBookmarks", [], () => renderDrawerBookmarks([]))
      })
    ]);

    const drawer = createEl("div", { id: "lofi-bookmarks-drawer" }, [drawerHeader, drawerList]);

    const micBtn = createEl("button", {
      id: "lofi-voice-mic-btn",
      title: "Toggle Voice Control",
      textContent: "🎙️",
      onclick: toggleVoiceListening
    });

    const statusBox = createEl("div", { className: "lofi-widget-status" }, [
      createEl("span", {
        className: "lofi-widget-title",
        id: "lofi-widget-title",
        textContent: "⚪ Mic Off (Click 🎙️)"
      }),
      createEl("span", {
        className: "lofi-widget-sub",
        id: "lofi-widget-sub",
        textContent: "Say: Replay • Loop • Save"
      })
    ]);

    const replayBtn = createEl("button", {
      className: "lofi-quick-btn",
      id: "lofi-replay-btn",
      title: "Replay section (Alt+Shift+R)",
      textContent: "⏪ Replay",
      onclick: () => replaySection()
    });

    const loopBtn = createEl("button", {
      className: "lofi-quick-btn",
      id: "lofi-loop-btn",
      title: "Toggle Loop section (Alt+Shift+L)",
      textContent: "🔁 Loop",
      onclick: toggleLoopSection
    });

    const saveBtn = createEl("button", {
      className: "lofi-quick-btn",
      id: "lofi-save-btn",
      title: "Save current beat timestamp (Alt+Shift+B)",
      textContent: "🔖 Save",
      onclick: saveBookmark
    });

    const volDownBtn = createEl("button", {
      className: "lofi-quick-btn",
      id: "lofi-voldown-btn",
      title: "Lower volume -25% (or say 'Lower' / 'Down')",
      textContent: "🔉 -",
      onclick: () => adjustVolume(-0.25)
    });

    const volUpBtn = createEl("button", {
      className: "lofi-quick-btn",
      id: "lofi-volup-btn",
      title: "Raise volume +25% (or say 'Higher' / 'Up')",
      textContent: "🔊 +",
      onclick: () => adjustVolume(0.25)
    });

    const drawerToggleBtn = createEl("button", {
      className: "lofi-quick-btn",
      id: "lofi-drawer-toggle-btn",
      title: "View Saved Beats",
      textContent: "📂 (0)",
      onclick: () => drawer.classList.toggle("open")
    });

    const dragHandle = createEl("span", {
      className: "lofi-drag-handle",
      title: "Drag to move widget anywhere",
      textContent: "⋮⋮"
    });

    const widget = createEl("div", { id: "lofi-voice-widget" }, [
      dragHandle,
      micBtn,
      statusBox,
      replayBtn,
      loopBtn,
      saveBtn,
      volDownBtn,
      volUpBtn,
      drawerToggleBtn
    ]);

    const container = createEl("div", { id: "lofi-voice-container" }, [drawer, widget]);
    document.body.appendChild(container);

    // Restore saved dragged position if user moved it previously
    getStorage("lofiWidgetPos", null, (pos) => {
      if (pos && typeof pos.left === "number" && typeof pos.top === "number") {
        const clampedLeft = Math.max(8, Math.min(window.innerWidth - 120, pos.left));
        const clampedTop = Math.max(8, Math.min(window.innerHeight - 60, pos.top));
        container.style.left = `${clampedLeft}px`;
        container.style.top = `${clampedTop}px`;
        container.style.bottom = "auto";
        container.style.right = "auto";
      }
    });

    // Hovering wakes the widget up and keeps it visible while mouse is over it
    container.addEventListener("mouseenter", () => {
      isWidgetHovered = true;
      wakeUpWidget();
    });
    container.addEventListener("mouseleave", () => {
      isWidgetHovered = false;
      wakeUpWidget();
    });

    // Drag-and-drop support (grab anywhere on widget)
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let hasMoved = false;

    widget.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      isWidgetDragging = true;
      hasMoved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = container.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      container.classList.add("dragging");
      wakeUpWidget();
    });

    window.addEventListener("pointermove", (e) => {
      if (!isWidgetDragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        hasMoved = true;
      }
      if (!hasMoved) return;

      const rect = container.getBoundingClientRect();
      const newLeft = Math.max(6, Math.min(window.innerWidth - rect.width - 6, origLeft + dx));
      const newTop = Math.max(6, Math.min(window.innerHeight - rect.height - 6, origTop + dy));

      container.style.left = `${newLeft}px`;
      container.style.top = `${newTop}px`;
      container.style.bottom = "auto";
      container.style.right = "auto";
    });

    window.addEventListener("pointerup", () => {
      if (!isWidgetDragging) return;
      isWidgetDragging = false;
      container.classList.remove("dragging");
      if (hasMoved) {
        const rect = container.getBoundingClientRect();
        setStorage("lofiWidgetPos", { left: Math.round(rect.left), top: Math.round(rect.top) });
      }
      wakeUpWidget();
    });

    // Suppress accidental button click right after dragging the widget
    widget.addEventListener(
      "click",
      (e) => {
        if (hasMoved) {
          e.stopPropagation();
          e.preventDefault();
          hasMoved = false;
        }
      },
      true
    );

    renderDrawerBookmarks();
    wakeUpWidget();
  }

  // Also add single-key on-page shortcuts when not typing in search/comments:
  // Shift+R = Replay, Shift+L = Loop, Shift+S = Save Beat, Shift+M = Toggle Mic
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || (e.target && e.target.isContentEditable)) {
      return;
    }
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.key === "R" || e.key === "r") {
        e.preventDefault();
        replaySection();
      } else if (e.key === "L" || e.key === "l") {
        e.preventDefault();
        toggleLoopSection();
      } else if (e.key === "S" || e.key === "s") {
        e.preventDefault();
        saveBookmark();
      } else if (e.key === "M" || e.key === "m") {
        e.preventDefault();
        toggleVoiceListening();
      }
    }
  });

  // Handle messages from Popup or Background Hotkeys
  try {
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg.type === "EXECUTE_ACTION") {
          if (msg.action === "jump-to-time" && typeof msg.timestamp === "number") {
            seekVideoTo(msg.timestamp);
            showToast(`⏩ Jumped to saved beat (${formatTime(msg.timestamp)})`);
          } else {
            executeAction(msg.action, msg.arg);
          }
          sendResponse({ ok: true, isListening, loopActive: loopStart !== null });
        } else if (msg.type === "GET_STATUS") {
          sendResponse({
            isListening,
            loopActive: loopStart !== null,
            chapter: getCurrentChapterName()
          });
        }
        return true;
      });
    }
  } catch (e) {}

  injectWidget();
  document.addEventListener("yt-navigate-finish", injectWidget);
})();
