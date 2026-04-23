# CenterWord Overlay

CenterWord Overlay is a Chrome extension that moves YouTube transcript words into the center of the video instead of the default bottom subtitle rail.

It is built for fast playback. The overlay follows the actual `HTMLVideoElement.currentTime`, so speed changes from YouTube itself or from separate playback-speed extensions stay aligned with the video.

## What It Does

- shows one transcript token at a time in the center of the player
- defaults to 50% opacity so the video stays visible
- keeps punctuation as separate tokens, matching the original CenterWord pacing style
- works from YouTube's live caption sources instead of requiring a custom transcript file
- includes a popup for enable/disable, opacity, size, and manual reload

## How It Loads Captions

The extension tries caption sources in this order:

1. native `video.textTracks`
2. YouTube's transcript panel in the watch page DOM
3. direct timed-text fetch as a fallback

That ordering matters because YouTube's lower-level timed-text endpoints are inconsistent on some videos, while the visible transcript panel is still present and structured.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode**
3. Click **Load unpacked**
4. Select this repository folder

## Usage

1. Open a YouTube watch page with captions available
2. Click the extension icon
3. Leave `Overlay enabled` on
4. If the overlay does not appear immediately, click `Reload Captions On This Tab`

The popup status tells you which caption source was used:

- `Native text track`
- `Transcript panel`
- `Fetched transcript`

## Current Scope

- YouTube only
- Chrome / Chromium extension
- no remote service or backend

## Known Limits

- videos without captions still cannot display overlay text
- some caption chunks are multi-word phrases, so word timing inside a chunk is estimated
- Shorts support is not fully tuned yet

## Files

- `manifest.json`: Manifest V3 extension config
- `content.js`: caption discovery, parsing, timing, and overlay rendering
- `popup.html`
- `popup.js`: popup UI for settings and status

## Development

This repo is intentionally simple:

- no build step
- no framework
- plain Manifest V3 + content script

Reload the unpacked extension after changing the source files.
