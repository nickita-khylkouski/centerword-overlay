(async () => {
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    opacity: 0.5,
    scale: 1
  });

  const OVERLAY_ROOT_ID = "centerword-overlay-root";
  const WORD_GAP_TOLERANCE_SECONDS = 0.06;
  const MIN_TOKEN_DURATION_SECONDS = 0.04;

  class CenterWordOverlayController {
    constructor() {
      this.settings = { ...DEFAULT_SETTINGS };
      this.video = null;
      this.videoId = "";
      this.wordCues = [];
      this.textTrackWordCues = [];
      this.currentCueIndex = -1;
      this.captionTrack = null;
      this.cueSourceLabel = "None";
      this.statusText = "Open a YouTube video with captions.";
      this.lastUrl = location.href;
      this.playerObserver = null;
      this.navigationInterval = null;
      this.rafHandle = 0;
      this.overlayHost = null;
      this.shadowRoot = null;
      this.wordElement = null;
      this.statusElement = null;
      this.fetchNonce = 0;
      this.isReloadingCaptions = false;
      this.textTrackList = null;
      this.boundTextTrackChange = () => {
        this.syncWordCuesFromTextTrack();
      };
    }

    async init() {
      this.settings = await loadSettings();
      this.installRuntimeListeners();
      this.installNavigationListeners();
      await this.handlePageChange({ forceReload: true });
      this.startRenderLoop();
    }

    installRuntimeListeners() {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "sync") {
          return;
        }

        let changed = false;
        for (const [key, change] of Object.entries(changes)) {
          if (key in DEFAULT_SETTINGS) {
            this.settings[key] = change.newValue;
            changed = true;
          }
        }

        if (changed) {
          this.applyVisualSettings();
        }
      });

      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || typeof message !== "object") {
          return false;
        }

        if (message.type === "centerword:get-status") {
          sendResponse(this.getStatusPayload());
          return false;
        }

        if (message.type === "centerword:refresh") {
          this.handlePageChange({ forceReload: true })
            .then(() => sendResponse(this.getStatusPayload()))
            .catch((error) => {
              console.error("CenterWord refresh failed", error);
              sendResponse({
                ...this.getStatusPayload(),
                statusText: `Refresh failed: ${error.message}`
              });
            });
          return true;
        }

        return false;
      });
    }

    installNavigationListeners() {
      window.addEventListener("yt-navigate-finish", () => {
        this.handleUrlMutation();
      });

      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
          this.handleUrlMutation();
        }
      });

      this.navigationInterval = window.setInterval(() => {
        this.handleUrlMutation();
      }, 750);
    }

    handleUrlMutation() {
      if (location.href === this.lastUrl) {
        return;
      }

      this.lastUrl = location.href;
      this.handlePageChange({ forceReload: true }).catch((error) => {
        console.error("CenterWord navigation handling failed", error);
      });
    }

    async handlePageChange({ forceReload }) {
      const videoId = getYouTubeVideoId(location);
      this.video = await waitForVideoElement(8000);

      if (!videoId) {
        this.detachTextTrackListeners();
        this.overlayHost?.remove();
        this.overlayHost = null;
        this.shadowRoot = null;
        this.wordElement = null;
        this.statusElement = null;
        this.videoId = "";
        this.captionTrack = null;
        this.wordCues = [];
        this.textTrackWordCues = [];
        this.cueSourceLabel = "None";
        this.currentCueIndex = -1;
        this.setStatus("Open a standard YouTube watch page.");
        return;
      }

      this.ensureOverlayHost();
      this.applyVisualSettings();

      if (!this.video) {
        this.videoId = videoId;
        this.captionTrack = null;
        this.wordCues = [];
        this.textTrackWordCues = [];
        this.cueSourceLabel = "None";
        this.currentCueIndex = -1;
        this.setStatus("Video element not found yet.");
        this.waitForLateVideoBootstrap(videoId);
        return;
      }

      if (!forceReload && this.videoId === videoId && (this.wordCues.length > 0 || this.textTrackWordCues.length > 0)) {
        return;
      }

      this.videoId = videoId;
      this.attachTextTrackListeners();
      if (this.syncWordCuesFromTextTrack()) {
        return;
      }
      await this.reloadCaptionsForCurrentVideo();
    }

    async waitForLateVideoBootstrap(expectedVideoId) {
      const lateVideo = await waitForVideoElement(15000);
      if (!lateVideo) {
        return;
      }

      if (this.videoId !== expectedVideoId || getYouTubeVideoId(location) !== expectedVideoId) {
        return;
      }

      this.video = lateVideo;
      this.ensureOverlayHost();
      this.applyVisualSettings();
      this.attachTextTrackListeners();

      if (!this.syncWordCuesFromTextTrack() && !this.wordCues.length) {
        await this.reloadCaptionsForCurrentVideo();
      }
    }

    async reloadCaptionsForCurrentVideo() {
      if (this.isReloadingCaptions) {
        return;
      }

      this.isReloadingCaptions = true;
      const fetchNonce = ++this.fetchNonce;
      this.currentCueIndex = -1;
      this.wordCues = [];
      this.captionTrack = null;
      this.cueSourceLabel = "None";
      this.setStatus("Loading YouTube captions...");

      try {
        const transcriptSegments = await loadTranscriptSegmentsFromPanel();
        if (fetchNonce !== this.fetchNonce) {
          return;
        }

        if (transcriptSegments.length) {
          this.wordCues = buildWordCues(transcriptSegments);
          this.cueSourceLabel = "Transcript panel";
          this.setStatus("");
          return;
        }

        const pageHtml = await fetch(location.href, {
          credentials: "same-origin",
          cache: "no-store"
        }).then(assertOkText);

        if (fetchNonce !== this.fetchNonce) {
          return;
        }

        const captionTracks = extractCaptionTracksFromWatchHtml(pageHtml);
        if (!captionTracks.length) {
          this.setStatus("No captions found for this video.");
          return;
        }

        const track = chooseBestCaptionTrack(captionTracks);
        const segments = await fetchCaptionSegments(track.baseUrl);
        if (fetchNonce !== this.fetchNonce) {
          return;
        }

        if (!segments.length) {
          this.setStatus("Caption track exists, but timed text could not be loaded.");
          return;
        }

        this.captionTrack = track;
        this.wordCues = buildWordCues(segments);
        this.cueSourceLabel = "Fetched transcript";

        if (!this.wordCues.length) {
          this.setStatus("Captions loaded, but no readable words were found.");
          return;
        }

        this.setStatus("");
      } catch (error) {
        console.error("CenterWord caption load failed", error);
        this.wordCues = [];
        this.captionTrack = null;
        this.currentCueIndex = -1;
        this.setStatus(`Caption load failed: ${error.message}`);
      } finally {
        this.isReloadingCaptions = false;
      }
    }

    ensureOverlayHost() {
      if (!this.videoId) {
        return;
      }

      const video = this.video || document.querySelector("video");
      const container = findVideoContainer(video);
      if (!container) {
        return;
      }

      if (this.overlayHost && this.overlayHost.isConnected && this.overlayHost.parentElement === container) {
        return;
      }

      this.overlayHost?.remove();

      const host = document.createElement("div");
      host.id = OVERLAY_ROOT_ID;
      host.style.position = "absolute";
      host.style.inset = "0";
      host.style.pointerEvents = "none";
      host.style.zIndex = "10000";
      host.style.display = "block";

      if (getComputedStyle(container).position === "static") {
        container.style.position = "relative";
      }

      this.shadowRoot = host.attachShadow({ mode: "open" });
      this.shadowRoot.innerHTML = `
        <style>
          :host {
            all: initial;
          }

          .centerword-layer {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            overflow: hidden;
            font-family: ui-rounded, "SF Pro Rounded", "Avenir Next", "Helvetica Neue", sans-serif;
          }

          .centerword-stack {
            max-width: min(82%, 960px);
            padding: 2rem 2.4rem;
            text-align: center;
          }

          .centerword-word {
            margin: 0;
            color: rgba(255, 255, 255, var(--cw-opacity));
            font-size: clamp(40px, calc(7vw * var(--cw-scale)), 118px);
            font-weight: 800;
            line-height: 0.92;
            letter-spacing: -0.05em;
            text-shadow:
              0 8px 28px rgba(0, 0, 0, 0.5),
              0 2px 10px rgba(0, 0, 0, 0.66);
            transition: opacity 100ms linear;
          }

          .centerword-word[data-hidden="true"] {
            opacity: 0;
          }

          .centerword-status {
            margin-top: 0.9rem;
            color: rgba(255, 255, 255, 0.68);
            font-size: 14px;
            font-weight: 600;
            letter-spacing: 0.02em;
            text-shadow: 0 2px 8px rgba(0, 0, 0, 0.8);
            display: none;
          }

          .centerword-status[data-hidden="true"] {
            display: none;
          }
        </style>
        <div class="centerword-layer">
          <div class="centerword-stack">
            <div class="centerword-word" data-hidden="true"></div>
            <div class="centerword-status" data-hidden="true"></div>
          </div>
        </div>
      `;

      this.overlayHost = host;
      this.wordElement = this.shadowRoot.querySelector(".centerword-word");
      this.statusElement = this.shadowRoot.querySelector(".centerword-status");
      container.appendChild(host);
    }

    applyVisualSettings() {
      if (!this.shadowRoot) {
        return;
      }

      this.shadowRoot.host.style.display = this.settings.enabled ? "block" : "none";
      this.shadowRoot.host.style.setProperty("--cw-opacity", String(clampNumber(this.settings.opacity, 0.15, 1)));
      this.shadowRoot.host.style.setProperty("--cw-scale", String(clampNumber(this.settings.scale, 0.7, 1.8)));
    }

    setStatus(text) {
      this.statusText = text;
      if (!this.statusElement) {
        return;
      }

      const hidden = text.trim() === "";
      this.statusElement.dataset.hidden = hidden ? "true" : "false";
      this.statusElement.textContent = text;
    }

    updateWordDisplay(word) {
      if (!this.wordElement) {
        return;
      }

      const hidden = !word;
      this.wordElement.dataset.hidden = hidden ? "true" : "false";
      this.wordElement.textContent = hidden ? "" : word;
    }

    startRenderLoop() {
      const tick = () => {
        try {
          this.ensureOverlayHost();
          this.render();
        } catch (error) {
          console.error("CenterWord render loop failed", error);
        }

        this.rafHandle = window.requestAnimationFrame(tick);
      };

      if (!this.rafHandle) {
        tick();
      }
    }

    render() {
      if (!this.overlayHost || !this.settings.enabled) {
        return;
      }

      if (!this.video || !this.video.isConnected) {
        this.video = document.querySelector("video");
        if (this.video && this.videoId) {
          this.attachTextTrackListeners();
        }
        if (this.video && this.videoId && !this.textTrackWordCues.length && !this.wordCues.length && !this.isReloadingCaptions) {
          this.ensureOverlayHost();
          this.reloadCaptionsForCurrentVideo().catch((error) => {
            console.error("CenterWord late render bootstrap failed", error);
          });
        }
      }

      const cues = this.textTrackWordCues.length ? this.textTrackWordCues : this.wordCues;
      if (!this.video || !cues.length) {
        this.updateWordDisplay("");
        return;
      }

      const currentTime = this.video.currentTime;
      const cueIndex = findCueIndexAtTime(cues, currentTime, this.currentCueIndex);
      this.currentCueIndex = cueIndex;

      if (cueIndex < 0) {
        this.updateWordDisplay("");
        return;
      }

      this.updateWordDisplay(cues[cueIndex].token);
    }

    getStatusPayload() {
      return {
        enabled: this.settings.enabled,
        statusText: this.statusText || "Ready",
        videoId: this.videoId,
        hasVideo: Boolean(this.video),
        cueCount: (this.textTrackWordCues.length || this.wordCues.length),
        captionTrackLabel: this.captionTrack?.label || "None",
        sourceLabel: this.textTrackWordCues.length ? "Native text track" : this.cueSourceLabel
      };
    }

    attachTextTrackListeners() {
      const textTracks = this.video?.textTracks;
      if (!textTracks) {
        return;
      }

      if (this.textTrackList === textTracks) {
        return;
      }

      this.detachTextTrackListeners();
      this.textTrackList = textTracks;

      if (typeof textTracks.addEventListener === "function") {
        textTracks.addEventListener("addtrack", this.boundTextTrackChange);
        textTracks.addEventListener("change", this.boundTextTrackChange);
      }

      for (let index = 0; index < textTracks.length; index += 1) {
        const track = textTracks[index];
        try {
          if (track.kind === "captions" || track.kind === "subtitles" || !track.kind) {
            track.mode = "hidden";
          }
          if (typeof track.addEventListener === "function") {
            track.addEventListener("cuechange", this.boundTextTrackChange);
          }
        } catch (error) {
          console.warn("CenterWord could not enable hidden text track mode", error);
        }
      }
    }

    detachTextTrackListeners() {
      const textTracks = this.textTrackList;
      if (!textTracks) {
        return;
      }

      if (typeof textTracks.removeEventListener === "function") {
        textTracks.removeEventListener("addtrack", this.boundTextTrackChange);
        textTracks.removeEventListener("change", this.boundTextTrackChange);
      }

      for (let index = 0; index < textTracks.length; index += 1) {
        const track = textTracks[index];
        if (typeof track.removeEventListener === "function") {
          track.removeEventListener("cuechange", this.boundTextTrackChange);
        }
      }

      this.textTrackList = null;
    }

    syncWordCuesFromTextTrack() {
      const textTracks = this.video?.textTracks;
      if (!textTracks || !textTracks.length) {
        this.textTrackWordCues = [];
        return false;
      }

      const track = chooseBestTextTrack(textTracks);
      if (!track) {
        this.textTrackWordCues = [];
        return false;
      }

      try {
        track.mode = "hidden";
      } catch (error) {
        console.warn("CenterWord could not force track hidden mode", error);
      }

      const cues = Array.from(track.cues || []);
      const wordCues = buildWordCuesFromNativeTrack(cues);
      if (!wordCues.length) {
        this.textTrackWordCues = [];
        return false;
      }

      this.textTrackWordCues = wordCues;
      this.cueSourceLabel = "Native text track";
      this.currentCueIndex = -1;
      this.setStatus("");
      return true;
    }
  }

  function clampNumber(value, min, max) {
    return Math.min(Math.max(Number(value), min), max);
  }

  function normalizeWhitespace(value) {
    return value.replace(/\s+/g, " ").trim();
  }

  async function loadSettings() {
    const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
    return {
      enabled: Boolean(stored.enabled),
      opacity: clampNumber(stored.opacity, 0.15, 1),
      scale: clampNumber(stored.scale, 0.7, 1.8)
    };
  }

  async function assertOkText(response) {
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }

    return response.text();
  }

  function getYouTubeVideoId(urlLike) {
    const url = urlLike instanceof URL ? urlLike : new URL(urlLike.href || String(urlLike), location.origin);
    if (url.pathname === "/watch") {
      return url.searchParams.get("v") || "";
    }

    const shortsMatch = url.pathname.match(/^\/shorts\/([^/?#]+)/);
    return shortsMatch ? shortsMatch[1] : "";
  }

  async function waitForVideoElement(timeoutMs) {
    const existing = document.querySelector("video");
    if (existing) {
      return existing;
    }

    return new Promise((resolve) => {
      const timeoutHandle = window.setTimeout(() => {
        observer.disconnect();
        resolve(document.querySelector("video"));
      }, timeoutMs);

      const observer = new MutationObserver(() => {
        const video = document.querySelector("video");
        if (!video) {
          return;
        }

        window.clearTimeout(timeoutHandle);
        observer.disconnect();
        resolve(video);
      });

      observer.observe(document.documentElement, {
        childList: true,
        subtree: true
      });
    });
  }

  function findVideoContainer(video) {
    if (!video) {
      return null;
    }

    return (
      video.closest("#movie_player") ||
      video.closest(".html5-video-player") ||
      video.closest("ytd-player") ||
      video.parentElement
    );
  }

  function chooseBestTextTrack(textTracks) {
    const preferredLanguage = (navigator.language || "en").toLowerCase();
    const tracks = Array.from(textTracks || []);
    if (!tracks.length) {
      return null;
    }

    const scoredTracks = tracks.map((track, index) => {
      const language = String(track.language || "").toLowerCase();
      let score = 0;

      if (track.kind === "captions" || track.kind === "subtitles" || !track.kind) {
        score += 20;
      }
      if (track.mode === "showing" || track.mode === "hidden") {
        score += 10;
      }
      if (language === preferredLanguage) {
        score += 15;
      } else if (preferredLanguage && language.startsWith(preferredLanguage.split("-")[0])) {
        score += 8;
      }
      if (language === "en") {
        score += 4;
      }

      return { track, index, score };
    });

    scoredTracks.sort((left, right) => right.score - left.score || left.index - right.index);
    return scoredTracks[0]?.track || null;
  }

  function extractCaptionTracksFromWatchHtml(html) {
    const marker = "\"captionTracks\":";
    const markerIndex = html.indexOf(marker);
    if (markerIndex < 0) {
      return [];
    }

    const arrayStartIndex = html.indexOf("[", markerIndex + marker.length);
    if (arrayStartIndex < 0) {
      return [];
    }

    const arrayLiteral = extractBalancedJsonArray(html, arrayStartIndex);
    if (!arrayLiteral) {
      return [];
    }

    const parsed = JSON.parse(arrayLiteral);
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map((track) => {
        const label = normalizeWhitespace(track?.name?.simpleText || track?.name?.runs?.map((item) => item.text).join(" ") || "Captions");
        return {
          ...track,
          label,
          baseUrl: decodeEscapedUrl(track?.baseUrl || "")
        };
      })
      .filter((track) => track.baseUrl);
  }

  async function loadTranscriptSegmentsFromPanel() {
    const panelWasAlreadyOpen = Boolean(findTranscriptPanelRoot());
    let openedByScript = false;

    if (!panelWasAlreadyOpen) {
      const openButton = findTranscriptOpenButton();
      if (!openButton) {
        return [];
      }

      openButton.click();
      openedByScript = true;
    }

    const panelRoot = await waitForCondition(() => {
      const panel = findTranscriptPanelRoot();
      if (!panel) {
        return null;
      }

      ensureTranscriptTabSelected(panel);
      const segments = extractTranscriptSegmentsFromPanel(panel);
      return segments.length ? panel : null;
    }, 8000);

    const segments = panelRoot ? extractTranscriptSegmentsFromPanel(panelRoot) : [];

    if (openedByScript) {
      closeTranscriptPanel(panelRoot);
    }

    return segments;
  }

  function findTranscriptOpenButton() {
    return Array.from(document.querySelectorAll("button, tp-yt-paper-button, yt-button-shape button"))
      .find((element) => normalizeWhitespace(element.innerText || element.textContent || "") === "Show transcript") || null;
  }

  function findTranscriptPanelRoot() {
    return Array.from(document.querySelectorAll("ytd-engagement-panel-section-list-renderer[visibility='ENGAGEMENT_PANEL_VISIBILITY_EXPANDED']"))
      .find((element) => {
        if (element.querySelector("transcript-segment-view-model, ytd-transcript-segment-renderer")) {
          return true;
        }

        const text = element.innerText || "";
        return text.includes("Search transcript") || text.includes("Transcript");
      }) || null;
  }

  function ensureTranscriptTabSelected(panelRoot) {
    if (!panelRoot) {
      return;
    }

    const transcriptTab = Array.from(panelRoot.querySelectorAll("button[role='tab'], chip-shape button[role='tab']"))
      .find((element) => normalizeWhitespace(element.innerText || element.textContent || "") === "Transcript");

    if (transcriptTab && transcriptTab.getAttribute("aria-selected") !== "true") {
      transcriptTab.click();
    }
  }

  function closeTranscriptPanel(panelRoot) {
    const closeButton = panelRoot?.querySelector("button[aria-label='Close']");
    closeButton?.click();
  }

  function extractTranscriptSegmentsFromPanel(panelRoot) {
    if (!panelRoot) {
      return [];
    }

    const modernSegments = Array.from(panelRoot.querySelectorAll("transcript-segment-view-model"))
      .map((node) => {
        const text = normalizeWhitespace(
          node.querySelector("[role='text']")?.textContent ||
          node.querySelector(".ytAttributedStringHost")?.textContent ||
          node.textContent ||
          ""
        );
        const start = parseClockValue(
          normalizeWhitespace(node.querySelector(".ytwTranscriptSegmentViewModelTimestamp")?.textContent || "")
        );

        if (!text || start == null) {
          return null;
        }

        return { start, text };
      })
      .filter(Boolean);

    if (modernSegments.length) {
      return withDerivedSegmentEnds(modernSegments);
    }

    const legacySegments = Array.from(panelRoot.querySelectorAll("ytd-transcript-segment-renderer"))
      .map((node) => {
        const text = normalizeWhitespace(
          node.querySelector("#segment-text")?.textContent ||
          node.querySelector("[role='text']")?.textContent ||
          node.textContent ||
          ""
        );
        const start = parseClockValue(
          normalizeWhitespace(
            node.querySelector("#start-offset")?.textContent ||
            node.querySelector(".segment-timestamp")?.textContent ||
            ""
          )
        );

        if (!text || start == null) {
          return null;
        }

        return { start, text };
      })
      .filter(Boolean);

    return withDerivedSegmentEnds(legacySegments);
  }

  function withDerivedSegmentEnds(segments) {
    return segments.map((segment, index) => {
      const nextStart = segments[index + 1]?.start;
      const estimatedDuration = estimateSegmentDuration(segment.text);
      return {
        start: segment.start,
        end: nextStart != null && nextStart > segment.start ? nextStart : segment.start + estimatedDuration,
        text: segment.text
      };
    });
  }

  function estimateSegmentDuration(text) {
    const wordCount = tokenizeTranscript(text).filter((token) => !isFastSeparatorToken(token)).length;
    return clampNumber(0.32 * Math.max(wordCount, 1), 1.2, 6);
  }

  async function waitForCondition(getValue, timeoutMs) {
    const startedAt = Date.now();

    while ((Date.now() - startedAt) < timeoutMs) {
      const value = getValue();
      if (value) {
        return value;
      }

      await new Promise((resolve) => window.setTimeout(resolve, 120));
    }

    return null;
  }

  function extractBalancedJsonArray(source, startIndex) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = startIndex; index < source.length; index += 1) {
      const char = source[index];

      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }

        if (char === "\\") {
          escaped = true;
          continue;
        }

        if (char === "\"") {
          inString = false;
        }

        continue;
      }

      if (char === "\"") {
        inString = true;
        continue;
      }

      if (char === "[") {
        depth += 1;
        continue;
      }

      if (char === "]") {
        depth -= 1;
        if (depth === 0) {
          return source.slice(startIndex, index + 1);
        }
      }
    }

    return "";
  }

  function decodeEscapedUrl(rawValue) {
    return rawValue.replace(/\\u0026/g, "&");
  }

  function chooseBestCaptionTrack(tracks) {
    const preferredLanguage = (navigator.language || "en").toLowerCase();

    const scoredTracks = tracks.map((track, index) => {
      const languageCode = String(track.languageCode || "").toLowerCase();
      const autoGenerated = track.kind === "asr";
      let score = 0;

      if (!autoGenerated) {
        score += 40;
      }

      if (languageCode === preferredLanguage) {
        score += 30;
      } else if (preferredLanguage && languageCode.startsWith(preferredLanguage.split("-")[0])) {
        score += 20;
      }

      if (languageCode === "en") {
        score += 10;
      }

      return { index, score, track };
    });

    scoredTracks.sort((left, right) => right.score - left.score || left.index - right.index);
    return scoredTracks[0].track;
  }

  async function fetchCaptionSegments(baseUrl) {
    const candidates = [
      `${baseUrl}&fmt=json3`,
      baseUrl,
      `${baseUrl}&fmt=vtt`,
      `${baseUrl}&fmt=ttml`,
      `${baseUrl}&fmt=srv3`
    ];

    for (const url of uniqueStrings(candidates)) {
      try {
        const response = await fetch(url, {
          credentials: "same-origin",
          cache: "no-store"
        });

        if (!response.ok) {
          continue;
        }

        const body = await response.text();
        if (!body.trim()) {
          continue;
        }

        const contentType = response.headers.get("content-type") || "";
        const segments = parseCaptionResponse(body, contentType);
        if (segments.length) {
          return segments;
        }
      } catch (error) {
        console.warn("CenterWord caption fetch attempt failed", url, error);
      }
    }

    return [];
  }

  function uniqueStrings(values) {
    return [...new Set(values.filter(Boolean))];
  }

  function parseCaptionResponse(body, contentType) {
    const trimmed = body.trim();

    if (contentType.includes("json") || trimmed.startsWith("{")) {
      return parseJson3Segments(trimmed);
    }

    if (trimmed.startsWith("WEBVTT")) {
      return parseVttSegments(trimmed);
    }

    if (trimmed.startsWith("<")) {
      return parseXmlSegments(trimmed);
    }

    return [];
  }

  function parseJson3Segments(body) {
    const payload = JSON.parse(body);
    const events = Array.isArray(payload.events) ? payload.events : [];

    return events
      .map((event) => {
        const text = normalizeWhitespace((event.segs || []).map((segment) => segment.utf8 || "").join(""));
        if (!text) {
          return null;
        }

        const start = Number(event.tStartMs || 0) / 1000;
        const duration = Math.max(Number(event.dDurationMs || 0) / 1000, 0);
        return {
          start,
          end: start + duration,
          text
        };
      })
      .filter(Boolean);
  }

  function parseXmlSegments(body) {
    const parser = new DOMParser();
    const documentNode = parser.parseFromString(body, "text/xml");
    if (documentNode.querySelector("parsererror")) {
      return [];
    }

    const transcriptNodes = [...documentNode.querySelectorAll("text")];
    if (transcriptNodes.length) {
      return transcriptNodes
        .map((node) => {
          const text = normalizeWhitespace(node.textContent || "");
          if (!text) {
            return null;
          }

          const start = Number(node.getAttribute("start") || 0);
          const duration = Number(node.getAttribute("dur") || 0);
          return {
            start,
            end: start + duration,
            text
          };
        })
        .filter(Boolean);
    }

    const ttmlNodes = [...documentNode.querySelectorAll("p")];
    return ttmlNodes
      .map((node) => {
        const text = normalizeWhitespace(node.textContent || "");
        if (!text) {
          return null;
        }

        const begin = parseClockValue(node.getAttribute("begin"));
        const end = parseClockValue(node.getAttribute("end"));
        const duration = parseClockValue(node.getAttribute("dur"));
        const start = begin ?? 0;
        const resolvedEnd = end ?? (duration != null ? start + duration : start);
        return {
          start,
          end: resolvedEnd,
          text
        };
      })
      .filter(Boolean);
  }

  function parseClockValue(rawValue) {
    if (!rawValue) {
      return null;
    }

    if (/^\d+(\.\d+)?s$/.test(rawValue)) {
      return Number(rawValue.slice(0, -1));
    }

    const match = rawValue.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
    if (!match) {
      return null;
    }

    const hours = Number(match[1] || 0);
    const minutes = Number(match[2] || 0);
    const seconds = Number(match[3] || 0);
    return (hours * 3600) + (minutes * 60) + seconds;
  }

  function parseVttSegments(body) {
    const blocks = body
      .split(/\r?\n\r?\n/)
      .map((block) => block.trim())
      .filter(Boolean);

    const segments = [];

    for (const block of blocks) {
      const lines = block.split(/\r?\n/).filter(Boolean);
      const timingLineIndex = lines.findIndex((line) => line.includes("-->"));
      if (timingLineIndex < 0) {
        continue;
      }

      const timingLine = lines[timingLineIndex];
      const [startRaw, endRaw] = timingLine.split("-->").map((part) => part.trim().split(/\s+/)[0]);
      const text = normalizeWhitespace(lines.slice(timingLineIndex + 1).join(" "));
      if (!text) {
        continue;
      }

      const start = parseVttTimestamp(startRaw);
      const end = parseVttTimestamp(endRaw);
      if (start == null || end == null) {
        continue;
      }

      segments.push({ start, end, text });
    }

    return segments;
  }

  function parseVttTimestamp(rawValue) {
    const match = rawValue.match(/^(?:(\d+):)?(\d+):(\d+)\.(\d+)$/);
    if (!match) {
      return null;
    }

    const hours = Number(match[1] || 0);
    const minutes = Number(match[2] || 0);
    const seconds = Number(match[3] || 0);
    const milliseconds = Number(match[4].padEnd(3, "0"));
    return (hours * 3600) + (minutes * 60) + seconds + (milliseconds / 1000);
  }

  function buildWordCues(segments) {
    const cues = [];

    for (const segment of segments) {
      const tokens = tokenizeTranscript(segment.text);
      if (!tokens.length) {
        continue;
      }

      const units = tokens.reduce((sum, token) => sum + durationUnits(token), 0);
      const rawDuration = Math.max((segment.end - segment.start) || 0, 0);
      const segmentDuration = Math.max(rawDuration, MIN_TOKEN_DURATION_SECONDS * units);
      let cursor = Math.max(segment.start || 0, 0);

      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const tokenDuration = Math.max(
          MIN_TOKEN_DURATION_SECONDS,
          segmentDuration * (durationUnits(token) / units)
        );
        const nextCursor = index === tokens.length - 1 ? (segment.start + segmentDuration) : (cursor + tokenDuration);

        cues.push({
          token,
          start: cursor,
          end: Math.max(nextCursor, cursor + MIN_TOKEN_DURATION_SECONDS)
        });

        cursor = nextCursor;
      }
    }

    return cues;
  }

  function buildWordCuesFromNativeTrack(cues) {
    return buildWordCues(
      cues
        .map((cue) => ({
          start: Number(cue.startTime || 0),
          end: Number(cue.endTime || 0),
          text: normalizeWhitespace(stripHtmlTags(String(cue.text || "")))
        }))
        .filter((cue) => cue.text)
    );
  }

  function stripHtmlTags(value) {
    return value.replace(/<[^>]*>/g, " ");
  }

  function tokenizeTranscript(text) {
    const tokens = [];
    let currentWord = "";
    const characters = Array.from(text);

    function flushCurrentWord() {
      if (!currentWord) {
        return;
      }

      tokens.push(currentWord);
      currentWord = "";
    }

    for (let index = 0; index < characters.length; index += 1) {
      const character = characters[index];
      if (/\s/u.test(character)) {
        flushCurrentWord();
        continue;
      }

      const previousCharacter = index > 0 ? characters[index - 1] : null;
      const nextCharacter = index < characters.length - 1 ? characters[index + 1] : null;

      if (isWordCharacter(character, previousCharacter, nextCharacter)) {
        currentWord += character;
        continue;
      }

      flushCurrentWord();
      tokens.push(character);
    }

    flushCurrentWord();
    return tokens;
  }

  function durationUnits(token) {
    return isFastSeparatorToken(token) ? 0.5 : 1;
  }

  function isFastSeparatorToken(token) {
    if (Array.from(token).length !== 1) {
      return false;
    }

    const [character] = Array.from(token);
    return !/\s/u.test(character) && !isWordCharacter(character, null, null);
  }

  function isWordCharacter(character, previousCharacter, nextCharacter) {
    if (character === "'" || character === "’") {
      return isAlphaNumeric(previousCharacter) && isAlphaNumeric(nextCharacter);
    }

    return isAlphaNumeric(character);
  }

  function isAlphaNumeric(character) {
    return typeof character === "string" && /^[\p{L}\p{N}]$/u.test(character);
  }

  function findCueIndexAtTime(cues, time, lastIndex) {
    if (!cues.length || Number.isNaN(time)) {
      return -1;
    }

    if (lastIndex >= 0 && lastIndex < cues.length) {
      const cue = cues[lastIndex];
      if (time >= cue.start && time < cue.end + WORD_GAP_TOLERANCE_SECONDS) {
        return lastIndex;
      }

      const nextCue = cues[lastIndex + 1];
      if (nextCue && time >= nextCue.start && time < nextCue.end + WORD_GAP_TOLERANCE_SECONDS) {
        return lastIndex + 1;
      }
    }

    let low = 0;
    let high = cues.length - 1;

    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const cue = cues[middle];

      if (time < cue.start) {
        high = middle - 1;
        continue;
      }

      if (time >= cue.end + WORD_GAP_TOLERANCE_SECONDS) {
        low = middle + 1;
        continue;
      }

      return middle;
    }

    return -1;
  }

  const controller = new CenterWordOverlayController();
  await controller.init();
})();
