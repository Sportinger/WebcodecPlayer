# Frame-Accurate Scrubbing in the Browser (Without WebCodecs)

A comprehensive survey of simpler HTML/JS approaches to frame-accurate scrubbing
for browser-based NLE (Non-Linear Editor) applications.

---

## Table of Contents

1. [Overview: The Core Problem](#1-overview-the-core-problem)
2. [HTML5 `<video>` Element Scrubbing](#2-html5-video-element-scrubbing)
3. [`requestVideoFrameCallback` for Frame-Accurate Work](#3-requestvideoframecallback-for-frame-accurate-work)
4. [Canvas-Based Scrubbing (Pre-Extracted Frames)](#4-canvas-based-scrubbing-pre-extracted-frames)
5. [MediaSource Extensions (MSE)](#5-mediasource-extensions-mse)
6. [FFmpeg.wasm for Client-Side Frame Extraction](#6-ffmpegwasm-for-client-side-frame-extraction)
7. [Video Encoding for Better Scrubbing](#7-video-encoding-for-better-scrubbing)
8. [Thumbnail / Filmstrip / Sprite Sheet Generation](#8-thumbnail--filmstrip--sprite-sheet-generation)
9. [Libraries and Frameworks](#9-libraries-and-frameworks)
10. [Real-World Browser NLE Architectures](#10-real-world-browser-nle-architectures)
11. [Performance Considerations](#11-performance-considerations)
12. [Approach Comparison Matrix](#12-approach-comparison-matrix)
13. [Recommended Architecture](#13-recommended-architecture)

---

## 1. Overview: The Core Problem

HTML5 `<video>` was designed for **playback**, not editing. The fundamental challenges:

- **No frame-number API**: The video element exposes `currentTime` (seconds), not frame indices.
- **No framerate exposure**: The browser doesn't tell you the video's FPS.
- **Seeking is keyframe-biased**: Browsers seek to the nearest keyframe, then decode forward. For long-GOP video (keyframes every 2-10 seconds), this causes visible latency.
- **No previous/next frame API**: `seekToNextFrame()` was Firefox-only and has been removed (Firefox 128+).
- **`currentTime` has floating-point imprecision**: At 23.976 FPS, frame duration is ~41.7ms, but `currentTime` updates ~every 40ms with slight drift.

The W3C has had an [open issue about frame-accurate seeking since 2011](https://github.com/w3c/media-and-entertainment/issues/4) -- still unresolved.

Despite these limitations, several practical approaches exist, each with different tradeoffs.

---

## 2. HTML5 `<video>` Element Scrubbing

### 2.1 Basic `currentTime` Seeking

The simplest approach: set `video.currentTime` in response to user input.

```js
const video = document.querySelector('video');
const slider = document.querySelector('input[type=range]');

slider.addEventListener('input', () => {
  video.currentTime = (slider.value / 100) * video.duration;
});
```

**How it works internally:**
1. Browser finds the nearest keyframe (I-frame) before the target time
2. Decodes all frames from that keyframe to the target
3. Displays the target frame
4. Fires the `seeked` event

### 2.2 Precision of `currentTime`

`currentTime` is a `double` (float64) -- plenty of numeric precision. The problem is **what the browser does with it**:

- Setting `currentTime = 1.0417` (frame 25 at 24fps) may land on frame 24 or 25 depending on internal rounding.
- After seeking, reading `currentTime` back may return a slightly different value than what you set.
- There is no guarantee you landed on the frame boundary you intended.

### 2.3 The `seeking` and `seeked` Events

```js
video.addEventListener('seeking', () => {
  // Seek started -- browser is decoding to target
  // UI: show loading indicator
});

video.addEventListener('seeked', () => {
  // Seek completed -- frame is displayed
  // UI: hide loading indicator, capture frame to canvas, etc.
});
```

**Latency reality**: Seeking within already-buffered ranges is fast (typically <50ms for short-GOP video). Seeking to unbuffered regions triggers a network fetch + decode -- 200-2000ms depending on GOP length and network speed.

### 2.4 `fastSeek()` vs `currentTime`

```js
// Fast but imprecise -- seeks to nearest keyframe only
video.fastSeek(targetTime);

// Slower but precise -- decodes to exact time
video.currentTime = targetTime;
```

`fastSeek()` jumps to the nearest sync point (keyframe) without decoding intermediate frames. This makes it faster but less accurate. Useful for scrubbing where you want responsiveness over precision, then snap to exact time on release.

**Browser support**: `fastSeek()` is available in Safari and Firefox. Chrome does not support it, so you need a fallback:

```js
function seekTo(video, time, fast = false) {
  if (fast && typeof video.fastSeek === 'function') {
    video.fastSeek(time);
  } else {
    video.currentTime = time;
  }
}
```

### 2.5 Frame-Stepping with `currentTime`

Without a real frame API, you can approximate frame stepping:

```js
const FPS = 24; // Must be known ahead of time
const FRAME_DURATION = 1 / FPS;

function stepForward(video) {
  video.currentTime = Math.min(
    video.duration,
    video.currentTime + FRAME_DURATION
  );
}

function stepBackward(video) {
  video.currentTime = Math.max(
    0,
    video.currentTime - FRAME_DURATION
  );
}
```

**Problem**: This is *approximate*. Due to floating-point math and browser rounding, you may skip frames or land on the same frame twice. For 23.976fps (common for film-origin content), the frame duration is `1001/24000` seconds -- an irrational number in decimal.

### 2.6 Limitations Summary

| Issue | Impact |
|-------|--------|
| No frame number API | Must calculate from time + known FPS |
| FPS not exposed by browser | Must be provided externally (metadata, ffprobe, etc.) |
| Floating-point currentTime | Frame identification is approximate |
| Keyframe-dependent seeking speed | Long GOPs = slow scrubbing |
| No backward frame step API | Must calculate time offset manually |
| Browser-specific behavior | Chrome, Firefox, Safari all behave slightly differently |

---

## 3. `requestVideoFrameCallback` for Frame-Accurate Work

### 3.1 What It Is

`requestVideoFrameCallback()` (rVFC) is a method on `HTMLVideoElement` that fires a callback **each time a new video frame is composited** for display. It provides frame-level metadata that `currentTime` alone cannot.

**Browser support**: All major browsers since October 2024 (Chrome 83+, Firefox 128+, Safari 15.4+).

### 3.2 The Metadata Object

```js
video.requestVideoFrameCallback((now, metadata) => {
  console.log({
    // When the frame was submitted for composition
    presentationTime: metadata.presentationTime,
    // The expected display time
    expectedDisplayTime: metadata.expectedDisplayTime,
    // The media timestamp of the displayed frame (seconds)
    mediaTime: metadata.mediaTime,
    // Total frames submitted so far (counter, not frame index!)
    presentedFrames: metadata.presentedFrames,
    // Width/height of the displayed frame
    width: metadata.width,
    height: metadata.height,
  });
});
```

**Key property**: `metadata.mediaTime` gives you the **presentation timestamp** of the currently displayed frame in seconds. This is more reliable than `video.currentTime` for identifying which frame is actually on screen.

### 3.3 Frame-Accurate Seeking with rVFC

The "angrycoding" technique uses rVFC to verify frame changes during seeking:

```js
function seekToFrame(video, targetFrameNumber, fps) {
  return new Promise((resolve) => {
    const targetTime = targetFrameNumber / fps;
    video.currentTime = targetTime;

    const checkFrame = (now, metadata) => {
      // metadata.mediaTime tells us which frame is actually displayed
      const actualFrame = Math.round(metadata.mediaTime * fps);
      if (actualFrame === targetFrameNumber) {
        resolve(metadata);
      } else {
        // Not there yet -- nudge forward slightly and try again
        video.currentTime += 0.001;
        video.requestVideoFrameCallback(checkFrame);
      }
    };

    video.requestVideoFrameCallback(checkFrame);
  });
}
```

### 3.4 Frame-by-Frame Stepping with rVFC

A more robust frame-stepping implementation:

```js
function stepToNextFrame(video, fps) {
  return new Promise((resolve) => {
    // Record the current mediaTime
    let startMediaTime = null;

    const onFrame = (now, metadata) => {
      if (startMediaTime === null) {
        // First callback: record where we are now
        startMediaTime = metadata.mediaTime;
        // Nudge forward by slightly more than one frame
        video.currentTime += (1 / fps) * 1.1;
        video.requestVideoFrameCallback(onFrame);
      } else if (metadata.mediaTime !== startMediaTime) {
        // We've moved to a different frame
        resolve(metadata);
      } else {
        // Same frame still -- keep nudging
        video.currentTime += 0.001;
        video.requestVideoFrameCallback(onFrame);
      }
    };

    video.requestVideoFrameCallback(onFrame);
  });
}
```

### 3.5 Continuous Monitoring During Playback

```js
let lastFrameNum = -1;

function onVideoFrame(now, metadata) {
  const frameNum = Math.round(metadata.mediaTime * FPS);

  if (frameNum !== lastFrameNum) {
    // New frame displayed -- update UI, draw to canvas, etc.
    updateTimecodeDisplay(frameNum, FPS);
    lastFrameNum = frameNum;
  }

  // Re-register for the next frame
  video.requestVideoFrameCallback(onVideoFrame);
}

video.requestVideoFrameCallback(onVideoFrame);
```

### 3.6 Caveats

- **Best-effort, not guaranteed**: rVFC runs on the main thread; video compositing runs on the compositor thread. The callback may be one vsync late.
- **Doesn't fire when paused**: You only get callbacks for frames that are actively composited. Seeking while paused requires waiting for the `seeked` event + one rVFC.
- **Frame rate mismatch**: The effective callback rate is the lesser of the video's FPS and the display's refresh rate. A 120fps video on a 60Hz monitor will skip callbacks for half the frames.

---

## 4. Canvas-Based Scrubbing (Pre-Extracted Frames)

This is the **most reliable approach** for truly frame-accurate scrubbing. The idea: extract all (or a range of) frames up front, store them as `ImageBitmap` objects, and paint them to a canvas during scrubbing.

### 4.1 Architecture

```
[Video File] --> [Hidden <video> element] --> [Extract frames via canvas]
                                                       |
                                                       v
                                              [ImageBitmap[] cache]
                                                       |
                                                       v
                                              [Visible <canvas>] <-- scrub input
```

### 4.2 Frame Extraction Implementation

```js
async function extractFrames(videoUrl, fps) {
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.preload = 'auto';

  await new Promise(resolve => {
    video.addEventListener('loadedmetadata', resolve, { once: true });
  });

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');

  const totalFrames = Math.floor(video.duration * fps);
  const frames = [];
  const frameDuration = 1 / fps;

  for (let i = 0; i < totalFrames; i++) {
    video.currentTime = i * frameDuration;

    // Wait for the seek to complete
    await new Promise(resolve => {
      video.addEventListener('seeked', resolve, { once: true });
    });

    // Draw the frame to canvas
    ctx.drawImage(video, 0, 0);

    // Convert to ImageBitmap for efficient GPU-backed storage
    const bitmap = await createImageBitmap(canvas);
    frames.push(bitmap);
  }

  return frames;
}
```

### 4.3 Scrubbing with Pre-Extracted Frames

```js
const displayCanvas = document.getElementById('display');
const displayCtx = displayCanvas.getContext('bitmaprenderer');
// Or: const displayCtx = displayCanvas.getContext('2d');

function scrubToFrame(frames, frameIndex) {
  const frame = frames[Math.max(0, Math.min(frameIndex, frames.length - 1))];
  // Using bitmaprenderer (most efficient, transfers ownership)
  displayCtx.transferFromImageBitmap(frame);
  // Or using 2d context:
  // displayCtx.drawImage(frame, 0, 0);
}

// Wire up to a slider
slider.addEventListener('input', () => {
  const frameIndex = Math.floor((slider.value / 100) * frames.length);
  scrubToFrame(frames, frameIndex);
});
```

### 4.4 Optimized Extraction with rVFC

Instead of seeking frame-by-frame (slow), you can play the video and capture each presented frame:

```js
async function extractFramesViaPlayback(videoUrl) {
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.playbackRate = 2.0; // Speed up extraction

  const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight);
  const ctx = canvas.getContext('2d');
  const frames = [];

  return new Promise((resolve) => {
    const captureFrame = (now, metadata) => {
      ctx.drawImage(video, 0, 0);
      createImageBitmap(canvas).then(bitmap => {
        frames.push({
          bitmap,
          time: metadata.mediaTime,
          index: frames.length
        });
      });

      if (!video.ended) {
        video.requestVideoFrameCallback(captureFrame);
      } else {
        resolve(frames);
      }
    };

    video.requestVideoFrameCallback(captureFrame);
    video.play();
  });
}
```

### 4.5 Memory Considerations

| Resolution | Bytes/Frame (RGBA) | 10s @ 24fps | 60s @ 24fps |
|-----------|-------------------|-------------|-------------|
| 640x360   | ~920 KB           | ~221 MB     | ~1.3 GB     |
| 1280x720  | ~3.7 MB           | ~888 MB     | ~5.3 GB     |
| 1920x1080 | ~8.3 MB           | ~2.0 GB     | ~12 GB      |

**Practical limit**: For 1080p, you can cache about 10-15 seconds of frames in a typical browser (2-4 GB memory budget). For longer videos, use a **sliding window** cache around the playhead.

### 4.6 Sliding Window Cache

```js
class FrameCache {
  constructor(maxFrames = 300) {
    this.cache = new Map(); // frameIndex -> ImageBitmap
    this.maxFrames = maxFrames;
  }

  add(index, bitmap) {
    // Evict oldest if at capacity
    if (this.cache.size >= this.maxFrames) {
      const oldest = this.cache.keys().next().value;
      this.cache.get(oldest).close(); // Free GPU memory
      this.cache.delete(oldest);
    }
    this.cache.set(index, bitmap);
  }

  get(index) {
    return this.cache.get(index);
  }

  has(index) {
    return this.cache.has(index);
  }

  // Pre-load frames around the playhead
  async preloadAround(video, centerFrame, fps, radius = 30) {
    for (let i = centerFrame - radius; i <= centerFrame + radius; i++) {
      if (i >= 0 && !this.has(i)) {
        video.currentTime = i / fps;
        await new Promise(r => video.addEventListener('seeked', r, { once: true }));
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext('2d').drawImage(video, 0, 0);
        const bitmap = await createImageBitmap(canvas);
        this.add(i, bitmap);
      }
    }
  }
}
```

### 4.7 Performance Reality

From real benchmarks:
- **15s 720p video**: ~9 seconds to extract 244 frames (first load), ~6 seconds cached
- **Scrubbing after extraction**: Instant -- no visible lag on desktop or mobile
- **`ImageBitmap` vs `<img>` elements**: `ImageBitmap` painted to canvas is significantly faster because the browser does less layout/compositing work

---

## 5. MediaSource Extensions (MSE)

### 5.1 What MSE Provides

MSE lets you feed raw media segments to a `<video>` element via JavaScript. This gives you control over:
- Which segments are buffered
- When and how data is fetched
- Buffer management and eviction

```js
const mediaSource = new MediaSource();
const video = document.querySelector('video');
video.src = URL.createObjectURL(mediaSource);

mediaSource.addEventListener('sourceopen', () => {
  const sourceBuffer = mediaSource.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');

  // Fetch and append segments
  fetch('/segment-001.m4s')
    .then(r => r.arrayBuffer())
    .then(data => sourceBuffer.appendBuffer(data));
});
```

### 5.2 MSE for Scrubbing: The Approach

Instead of loading the entire video, you can:
1. Pre-segment the video into small chunks (e.g., per-GOP or per-frame segments)
2. On scrub, fetch and append only the segment containing the target frame
3. Seek within the buffered segment

### 5.3 Why MSE Alone Doesn't Solve Frame Accuracy

MSE gives you **better control over what's buffered** but doesn't change the fundamental seeking behavior of `<video>`. You still face:
- `currentTime` precision issues
- Keyframe-dependent seeking
- No frame-number API

MSE is most useful in combination with other techniques -- e.g., ensuring the right data is buffered before seeking, or implementing adaptive quality for scrub previews.

### 5.4 MSE + Fragmented MP4 for Seek Optimization

Pre-fragmenting video with one fragment per keyframe lets you seek more precisely:

```bash
# Create a fragmented MP4 with short fragments
ffmpeg -i input.mp4 \
  -c:v libx264 -g 12 -keyint_min 12 \
  -movflags +frag_keyframe+empty_moov+default_base_moof \
  -f mp4 output-fragmented.mp4
```

### 5.5 Browser Support

MSE is supported in all major desktop browsers. **Not supported on iOS Safari** (iPhone). Supported on iPadOS Safari 13+.

---

## 6. FFmpeg.wasm for Client-Side Frame Extraction

### 6.1 What It Is

[FFmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) is the full FFmpeg compiled to WebAssembly. It runs entirely in the browser -- no server required.

### 6.2 Setup

```js
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

const ffmpeg = new FFmpeg();

// Load the WASM binary
await ffmpeg.load({
  coreURL: await toBlobURL('/ffmpeg-core.js', 'text/javascript'),
  wasmURL: await toBlobURL('/ffmpeg-core.wasm', 'application/wasm'),
});
```

**Required HTTP headers** (for SharedArrayBuffer):
```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

### 6.3 Extract a Single Frame at a Timestamp

```js
async function extractFrame(ffmpeg, videoData, timeSeconds) {
  // Write input to virtual filesystem
  await ffmpeg.writeFile('input.mp4', videoData);

  // Extract one frame at the given time
  await ffmpeg.exec([
    '-ss', String(timeSeconds),
    '-i', 'input.mp4',
    '-frames:v', '1',
    '-q:v', '2',
    'frame.jpg'
  ]);

  // Read the output
  const data = await ffmpeg.readFile('frame.jpg');
  const blob = new Blob([data], { type: 'image/jpeg' });
  return URL.createObjectURL(blob);
}
```

### 6.4 Extract Multiple Frames for Timeline Thumbnails

```js
async function extractTimelineThumbnails(ffmpeg, videoData, intervalSeconds, totalDuration) {
  await ffmpeg.writeFile('input.mp4', videoData);

  const thumbnails = [];
  for (let t = 0; t < totalDuration; t += intervalSeconds) {
    const filename = `thumb_${t.toFixed(2)}.jpg`;
    await ffmpeg.exec([
      '-ss', String(t),
      '-i', 'input.mp4',
      '-frames:v', '1',
      '-vf', 'scale=160:-1',  // Small thumbnails
      '-q:v', '5',
      filename
    ]);

    const data = await ffmpeg.readFile(filename);
    thumbnails.push({
      time: t,
      blob: new Blob([data], { type: 'image/jpeg' })
    });

    // Clean up to free memory
    await ffmpeg.deleteFile(filename);
  }

  return thumbnails;
}
```

### 6.5 Generate a Sprite Sheet

```js
async function generateSpriteSheet(ffmpeg, videoData, cols = 10, thumbWidth = 160) {
  await ffmpeg.writeFile('input.mp4', videoData);

  // Extract one frame per second, arrange in a grid
  await ffmpeg.exec([
    '-i', 'input.mp4',
    '-vf', `fps=1,scale=${thumbWidth}:-1,tile=${cols}x0`,
    '-q:v', '5',
    'spritesheet.jpg'
  ]);

  const data = await ffmpeg.readFile('spritesheet.jpg');
  return new Blob([data], { type: 'image/jpeg' });
}
```

### 6.6 Extract Video Metadata (FPS, Duration, etc.)

```js
// FFmpeg logs metadata to stderr during file analysis
ffmpeg.on('log', ({ message }) => {
  // Parse "Stream #0:0: Video: h264 ... 24 fps" etc.
  const fpsMatch = message.match(/(\d+(?:\.\d+)?)\s*fps/);
  if (fpsMatch) {
    console.log('FPS:', parseFloat(fpsMatch[1]));
  }
});

await ffmpeg.exec(['-i', 'input.mp4']);
```

### 6.7 Tradeoffs

| Pro | Con |
|-----|-----|
| True frame accuracy (FFmpeg seeks precisely) | Large WASM binary (~25 MB) |
| Can extract any frame from any codec | Slow: runs in software, single-threaded |
| Works with all container/codec formats | Requires COOP/COEP headers |
| No server needed | Blocks main thread (use Worker) |
| Can also re-encode, transcode, etc. | Memory-intensive for large files |

### 6.8 Performance Reality

- Initial WASM load: 2-5 seconds
- Extracting a single frame: 0.5-2 seconds (depends on how far from a keyframe)
- Extracting 100 thumbnails from a 60s video: 30-120 seconds
- **Not suitable for real-time scrubbing** -- use it for pre-extraction only

---

## 7. Video Encoding for Better Scrubbing

The #1 thing you can do to improve scrubbing performance is **encode your video with more keyframes**.

### 7.1 The FFmpeg "Mega Command" for Smooth Scrubbing

```bash
# Every-frame keyframe (maximum scrubbing smoothness, ~5x file size)
ffmpeg -i input.mp4 \
  -movflags faststart \
  -vcodec libx264 \
  -crf 23 \
  -g 1 \
  -pix_fmt yuv420p \
  output-scrub.mp4
```

Key parameters:
- `-g 1` -- keyframe every frame (all intra). This is the critical flag.
- `-movflags faststart` -- moves moov atom to beginning for instant browser playback.
- `-crf 23` -- constant quality (adjust for size/quality tradeoff).

### 7.2 Balanced Keyframe Interval

All-intra is overkill for most NLE scrubbing. A keyframe every 6-12 frames is usually sufficient:

```bash
# Keyframe every 12 frames (~2x file size increase)
ffmpeg -i input.mp4 \
  -movflags faststart \
  -vcodec libx264 \
  -crf 23 \
  -g 12 -keyint_min 12 \
  -pix_fmt yuv420p \
  output-scrub.mp4
```

### 7.3 File Size Impact

| Keyframe Interval | Relative File Size | Seek Latency |
|---|---|---|
| Every 250 frames (default) | 1x | High (must decode up to 250 frames) |
| Every 60 frames (2s @ 30fps) | ~1.2x | Moderate |
| Every 12 frames | ~2x | Low |
| Every frame (`-g 1`) | ~5x | Near-zero |

### 7.4 Dual-Quality Strategy

Many browser NLEs use two versions of each video:
1. **Proxy (scrubbing)**: Lower resolution, frequent keyframes, fast seeking
2. **Full quality (export)**: Original resolution, normal encoding

```bash
# Generate a scrub proxy
ffmpeg -i original-4k.mp4 \
  -vf scale=640:-1 \
  -movflags faststart \
  -vcodec libx264 \
  -crf 28 \
  -g 1 \
  -pix_fmt yuv420p \
  -an \
  proxy-640p.mp4
```

### 7.5 WebM for Firefox

Firefox handles MP4 scrubbing poorly in some cases. WebM (VP9) can be smoother:

```bash
ffmpeg -i input.mp4 \
  -vcodec libvpx-vp9 \
  -crf 30 -b:v 0 \
  -g 1 \
  output-scrub.webm
```

---

## 8. Thumbnail / Filmstrip / Sprite Sheet Generation

### 8.1 Why Sprite Sheets?

Instead of seeking the actual video, many NLEs show a **pre-generated filmstrip** in the timeline track. This serves two purposes:
1. Visual preview of content at each point in the timeline
2. Instant scrub preview (no decode latency)

### 8.2 Server-Side Generation (Recommended for Production)

```bash
# Generate a sprite sheet: 1 frame/second, 10 columns, 160px wide
ffmpeg -i input.mp4 \
  -vf "fps=1,scale=160:-1,tile=10x0" \
  -q:v 5 \
  spritesheet.jpg
```

### 8.3 Client-Side Generation (Canvas Approach)

```js
async function generateFilmstrip(videoUrl, thumbWidth = 120, intervalSec = 1) {
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.preload = 'auto';

  await new Promise(r => video.addEventListener('loadedmetadata', r, { once: true }));

  const aspectRatio = video.videoHeight / video.videoWidth;
  const thumbHeight = Math.round(thumbWidth * aspectRatio);
  const thumbCount = Math.ceil(video.duration / intervalSec);

  const strip = document.createElement('canvas');
  strip.width = thumbWidth * thumbCount;
  strip.height = thumbHeight;
  const ctx = strip.getContext('2d');

  for (let i = 0; i < thumbCount; i++) {
    video.currentTime = i * intervalSec;
    await new Promise(r => video.addEventListener('seeked', r, { once: true }));
    ctx.drawImage(video, i * thumbWidth, 0, thumbWidth, thumbHeight);
  }

  return strip;
}
```

### 8.4 WebVTT Thumbnail Metadata

The standard format for associating thumbnails with time ranges:

```vtt
WEBVTT

00:00.000 --> 00:05.000
spritesheet.jpg#xywh=0,0,160,90

00:05.000 --> 00:10.000
spritesheet.jpg#xywh=160,0,160,90

00:10.000 --> 00:15.000
spritesheet.jpg#xywh=320,0,160,90
```

Many video.js plugins (like `videojs-vtt-thumbnails`) consume this format directly.

### 8.5 Displaying Sprite Sheet Thumbnails

```js
function showThumbnailAtTime(spriteImg, time, interval, thumbWidth, thumbHeight, container) {
  const index = Math.floor(time / interval);
  const cols = Math.floor(spriteImg.width / thumbWidth);
  const col = index % cols;
  const row = Math.floor(index / cols);

  container.style.backgroundImage = `url(${spriteImg.src})`;
  container.style.backgroundPosition = `-${col * thumbWidth}px -${row * thumbHeight}px`;
  container.style.width = `${thumbWidth}px`;
  container.style.height = `${thumbHeight}px`;
}
```

---

## 9. Libraries and Frameworks

### 9.1 VideoFrame.js (Allen Sarkisyan)

A small library that adds SMPTE timecode and frame-based seeking to HTML5 video.

```js
import VideoFrame from 'VideoFrame';

const vf = new VideoFrame({
  id: 'myVideo',
  frameRate: 24,
  callback: function(response) {
    console.log('Current SMPTE:', vf.toSMPTE());
    console.log('Current frame:', vf.get());
  }
});

// Seek to a specific frame
vf.seekTo({ frame: 120 });

// Step forward/backward
vf.seekForward(1);  // +1 frame
vf.seekBackward(5); // -5 frames

// Get SMPTE timecode
console.log(vf.toSMPTE()); // "00:00:05:00"
```

**Limitations**: Relies on `currentTime` math internally, so inherits its precision issues. Works best in WebKit browsers (Chrome, Safari).

**GitHub**: [allensarkisyan/VideoFrame](https://github.com/allensarkisyan/VideoFrame)

### 9.2 Video.js

The dominant open-source video player. Not frame-accurate by default, but has a large plugin ecosystem:

- **[videojs-thumbnails](https://github.com/brightcove/videojs-thumbnails)**: Hover thumbnails on scrub bar
- **[videojs-vtt-thumbnails](https://github.com/dirkjanm/videojs-vtt-thumbnails)**: WebVTT-based thumbnails
- **[videojs-sprite-thumbnails](https://www.npmjs.com/package/videojs-sprite-thumbnails)**: Sprite sheet thumbnails

Video.js detects scrubbing (user dragging the progress bar handle) and provides seeking events, but does not provide frame-level APIs.

### 9.3 Plyr

Minimal, accessible video player. Clean API but no frame-level features. Good for basic playback with custom scrub UIs.

### 9.4 Remotion

React framework for creating videos programmatically. Provides a timeline with frame-accurate scrubbing because it renders React components at specific frame numbers -- completely bypassing the `<video>` element's limitations.

```jsx
// In Remotion, you work with frame numbers directly
export const MyVideo = () => {
  const frame = useCurrentFrame(); // exact frame number
  const { fps } = useVideoConfig();
  return <div>Frame: {frame}</div>;
};
```

**Tradeoff**: Remotion is designed for *creating* videos, not for editing imported video files. However, its `<Video>` component does handle seeking/scrubbing of source footage.

### 9.5 Twick (React SDK)

Open-source React SDK for building timeline-based video editors. Includes:
- `@twick/canvas` for live editing with drag-and-drop
- `@twick/timeline` for core timeline management
- `@twick/video-editor` for a complete editing interface

### 9.6 React Video Editor

Component library providing timeline with tracks, items, scrubbing, and resizing. Aimed at building custom video editing UIs.

---

## 10. Real-World Browser NLE Architectures

### 10.1 Kapwing

[Kapwing's architecture](https://web.dev/case-studies/kapwing) (documented in a web.dev case study):

- **Storage**: All user content lives on the client. IndexedDB provides persistent storage, with >90% of media requests fulfilled locally.
- **Caching**: Custom `idbCache` data structure minimizes IndexedDB accesses (local memory > IndexedDB).
- **Timeline thumbnails**: Generated on-demand. "Generating thumbnails is more resource intensive than waveforms, so quick decode on timeline pan/zoom is critical to performance."
- **Audio waveforms**: `AudioContext` + `OfflineAudioContext` render to `ArrayBuffer`, manually downsampled to 200Hz.
- **Philosophy**: High-performance editing requires content to live on the client, avoiding network whenever possible.

### 10.2 Clipchamp (now Microsoft Clipchamp)

[Clipchamp's architecture](https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html) (from W3C/SMPTE workshop):

- **Core engine**: FFmpeg compiled to WebAssembly, running entirely in-browser.
- **WebCodecs integration**: WebCodecs API wrapped into custom codec plugins within the FFmpeg WASM build. Codec stubs inside FFmpeg call out from WASM into JavaScript to use the WebCodecs API lifecycle.
- **Why WebCodecs**: Software-only decoding is too slow for real-time editing. WebCodecs provides access to hardware-accelerated decode/encode.
- **Full pipeline on client**: No server-side video processing.

### 10.3 Common Patterns Across Browser NLEs

| Pattern | Purpose |
|---------|---------|
| Proxy/offline editing | Low-res copies for scrubbing, full-res for export |
| IndexedDB storage | Persist media locally across sessions |
| Web Workers | Offload decode/extraction from main thread |
| Canvas rendering | Compositing multiple tracks, effects, overlays |
| Sprite sheet timelines | Instant visual preview without decode |
| Dual timeline | Thumbnails for overview, full frames for scrubbing |

---

## 11. Performance Considerations

### 11.1 Seeking Latency by Approach

| Approach | Typical Latency | Notes |
|----------|----------------|-------|
| `currentTime` (buffered, short GOP) | 10-50ms | Fast when data is already buffered |
| `currentTime` (buffered, long GOP) | 50-500ms | Must decode many frames from keyframe |
| `currentTime` (unbuffered) | 200-2000ms | Network fetch + decode |
| `fastSeek()` (keyframe snap) | 5-20ms | Nearest keyframe only, imprecise |
| Pre-extracted ImageBitmap cache | <1ms | Instant -- just paint to canvas |
| FFmpeg.wasm single frame | 500-2000ms | Too slow for interactive scrubbing |
| Sprite sheet lookup | <1ms | Instant -- CSS background-position |

### 11.2 Memory Budget Guidelines

- **Browser tab memory limit**: Typically 2-4 GB (varies by OS/browser)
- **ImageBitmap storage**: GPU-backed, more efficient than raw pixel arrays
- **Rule of thumb**: Budget ~500 MB for frame cache
  - 720p: ~135 frames (~5.6s @ 24fps)
  - 360p: ~540 frames (~22.5s @ 24fps)

### 11.3 Threading Strategy

```
Main Thread:     UI, canvas painting, scrub input handling
Worker 1:        Frame extraction (video element + canvas)
Worker 2:        FFmpeg.wasm operations (thumbnails, metadata)
```

Use `OffscreenCanvas` (transferred to worker) for extraction without blocking the UI. Note: `<video>` elements cannot be created in Workers, but you can transfer an `OffscreenCanvas` from main thread and use `drawImage` from the main thread, posting `ImageBitmap` results to the worker for storage.

### 11.4 Debouncing Scrub Input

Seeking on every pixel of mouse movement is wasteful. Debounce or throttle:

```js
let seekTimeout;
let lastSeekTime = 0;
const SEEK_THROTTLE_MS = 33; // ~30fps max seek rate

slider.addEventListener('input', () => {
  const now = performance.now();
  const targetTime = (slider.value / 100) * video.duration;

  if (now - lastSeekTime > SEEK_THROTTLE_MS) {
    // Immediate seek
    video.currentTime = targetTime;
    lastSeekTime = now;
  } else {
    // Debounced seek
    clearTimeout(seekTimeout);
    seekTimeout = setTimeout(() => {
      video.currentTime = targetTime;
      lastSeekTime = performance.now();
    }, SEEK_THROTTLE_MS);
  }
});
```

### 11.5 Cancelling In-Flight Seeks

When the user scrubs rapidly, you want to cancel stale seeks:

```js
let seekGeneration = 0;

async function seekToTime(video, time) {
  const myGeneration = ++seekGeneration;
  video.currentTime = time;

  return new Promise((resolve, reject) => {
    const onSeeked = () => {
      if (myGeneration === seekGeneration) {
        resolve();
      } else {
        reject(new Error('Seek cancelled'));
      }
    };
    video.addEventListener('seeked', onSeeked, { once: true });
  });
}
```

---

## 12. Approach Comparison Matrix

| Approach | Frame Accuracy | Scrub Smoothness | Memory Use | Setup Complexity | Best For |
|----------|---------------|-------------------|------------|-----------------|----------|
| `currentTime` only | Low (~) | Medium | Minimal | Very Low | Simple players, non-critical scrubbing |
| `currentTime` + rVFC | Medium | Medium | Minimal | Low | Frame-aware playback, monitoring |
| Pre-extracted frames | **High** | **Excellent** | **High** | Medium | NLE scrubbing (short clips) |
| FFmpeg.wasm extraction | **High** | N/A (too slow for real-time) | High | Medium | Batch thumbnail generation |
| All-intra encoding | Medium-High | **High** | Minimal | Low (re-encode) | When you control the source |
| Sprite sheet timeline | Low (1fps) | Excellent | Low | Medium | Timeline overview thumbnails |
| MSE + fragmented MP4 | Medium | Medium-High | Medium | High | Streaming scenarios |
| Hybrid (see below) | **High** | **Excellent** | Medium-High | Medium-High | **Production NLEs** |

---

## 13. Recommended Architecture

For a browser-based NLE without WebCodecs, the recommended approach is a **hybrid strategy**:

### Layer 1: Timeline Thumbnails (Sprite Sheet)
- Pre-generate a sprite sheet (1 frame/second, 160px wide) on upload
- Use for the timeline track filmstrip view
- Instant, zero decode latency, tiny memory footprint

### Layer 2: Scrub Preview (Pre-Extracted Frames)
- On clip selection, extract frames at full resolution for the visible timeline range
- Use a sliding-window `ImageBitmap` cache (~300-500 frames)
- Paint to canvas on scrub input
- Provides true frame-accurate scrubbing

### Layer 3: Playback (Standard `<video>` + rVFC)
- Use a `<video>` element for actual playback
- Monitor with `requestVideoFrameCallback` for frame-accurate position display
- Use a scrub-optimized proxy video (frequent keyframes, lower resolution)

### Layer 4: Export (Original Quality)
- Keep the original file in IndexedDB
- Use for final export / render

### Putting It Together

```
Upload
  |
  +---> [FFmpeg.wasm in Worker] ---> Sprite sheet (timeline thumbnails)
  |                             \--> Metadata (FPS, duration, timecodes)
  |
  +---> [FFmpeg.wasm or server] ---> Proxy video (640p, -g 1, all-intra)
  |
  +---> [IndexedDB] ---> Original file (for export)

Editing
  |
  +---> Timeline view: Sprite sheet CSS background-position
  |
  +---> Scrubbing: Pre-extracted ImageBitmap[] -> Canvas
  |     (extract on-demand with sliding window)
  |
  +---> Playback: <video> with proxy + rVFC monitoring
```

This layered approach gives you:
- **Instant timeline thumbnails** (sprite sheet)
- **Frame-accurate scrubbing** (pre-extracted frames)
- **Smooth playback** (proxy video)
- **Full quality export** (original file)

...all without WebCodecs.

---

## Sources

### Frame-Accurate Seeking Research
- [W3C: Frame accurate seeking of HTML5 MediaElement (Issue #4)](https://github.com/w3c/media-and-entertainment/issues/4)
- [Daiz: frame-accurate-ish -- Research on HTML5 video frame accuracy](https://github.com/Daiz/frame-accurate-ish)
- [Jordi Cenzano: Frame accurate video client in the browser](https://jordicenzano.github.io/frame-accurate-scrubbing/)
- [DMC: Frame Accurate Video Scrubbing in the Client](https://www.dmcinfo.com/blog/23297/frame-accurate-video-scrubbing-in-the-client/)
- [Matveev: Using requestVideoFrameCallback for accurate seek](https://www.linkedin.com/pulse/stupid-way-using-requestvideoframecallback-accurate-seek-matveev)
- [angrycoding: requestVideoFrameCallback prev-next frame stepping](https://github.com/angrycoding/requestVideoFrameCallback-prev-next)

### requestVideoFrameCallback
- [MDN: HTMLVideoElement.requestVideoFrameCallback()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
- [web.dev: Perform efficient per-video-frame operations](https://web.dev/articles/requestvideoframecallback-rvfc)
- [WICG: video-rvfc explainer](https://github.com/WICG/video-rvfc/blob/gh-pages/explainer.md)
- [Thomas Steiner: The requestVideoFrameCallback API](https://blog.tomayac.com/2020/05/15/the-requestvideoframecallback-api/)

### Canvas and Frame Extraction
- [Abhishek Ghosh: Playing with video scrubbing animations on the web](https://www.ghosh.dev/posts/playing-with-video-scrubbing-animations-on-the-web/)
- [MDN: Manipulating video using canvas](https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Manipulating_video_using_canvas)
- [Mux: Canvas -- do cool stuff with video in the browser](https://www.mux.com/blog/canvas-adding-filters-and-more-to-video-using-just-a-browser)
- [Patrick Young: react-video-scrubber](https://github.com/patrick-s-young/react-video-scrubber)

### FFmpeg.wasm
- [Transloadit: Extract thumbnails from videos in browsers with ffmpeg.wasm](https://transloadit.com/devtips/extract-thumbnails-from-videos-in-browsers-with-ffmpeg-wasm/)
- [Shotstack: FFmpeg.wasm -- What Is It and How to Use It](https://shotstack.io/learn/ffmpeg-wasm/)
- [GitHub: ffmpegwasm/ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)
- [Abhishek Khatri: Building a Browser-Based Video Editor with FFmpeg WASM](https://abhikhatri.com/blog/browser-video-editor-ffmpeg-wasm)

### Video Encoding and Keyframes
- [Jeff Pamer: Smooth Scrubbing Web Video FFmpeg Mega Command](https://gist.github.com/jeffpamer/f3134c5145238d0fd4752221b2d75eb7)
- [Eric Park: Smooth scrubbing videos](https://ericswpark.com/blog/2022/2022-11-07-smooth-scrubbing-videos/)
- [Muffin Man: Scrubbing videos using JavaScript](https://muffinman.io/blog/scrubbing-videos-using-javascript/)
- [Cloudinary: Keyframe Interval](https://cloudinary.com/glossary/keyframe-interval)

### Sprite Sheets and Thumbnails
- [FastPix: Video Previews -- Create Sprite Sheets for Streaming](https://www.fastpix.io/blog/create-video-previews-with-sprite-sheets-for-streaming)
- [Mux: Create timeline hover previews](https://docs.mux.com/guides/video/create-timeline-hover-previews)
- [Brightcove: videojs-thumbnails](https://github.com/brightcove/videojs-thumbnails)

### Libraries
- [Allen Sarkisyan: VideoFrame.js](https://github.com/allensarkisyan/VideoFrame)
- [Video.js Documentation](https://docs.videojs.com/player)
- [Twick: React SDK for Timeline-Based Video Editing](https://ncounterspecialist.github.io/twick/)
- [React Video Editor](https://www.reactvideoeditor.com/)
- [Remotion](https://www.remotion.dev/)

### Browser NLE Case Studies
- [web.dev: Kapwing -- Powerful video editing for the web](https://web.dev/case-studies/kapwing)
- [W3C: Clipchamp -- Improving in-browser video editing with WebCodecs](https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html)

### Browser APIs
- [MDN: HTMLMediaElement.fastSeek()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/fastSeek)
- [MDN: HTMLMediaElement.seekToNextFrame() (deprecated)](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/seekToNextFrame)
- [MDN: Media Source Extensions API](https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API)
- [W3C: Media Source Extensions specification](https://www.w3.org/TR/media-source-2/)
