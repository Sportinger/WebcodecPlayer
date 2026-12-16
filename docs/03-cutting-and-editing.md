# Video Cutting & Editing in the Browser (Without WebCodecs)

> Research document covering practical approaches to implementing video cutting,
> trimming, splitting, and non-linear editing in a browser-based application
> using simpler HTML/JS techniques.

---

## Table of Contents

1. [Non-Destructive Editing: In/Out Points](#1-non-destructive-editing-inout-points)
2. [Timeline Data Model](#2-timeline-data-model)
3. [EDL and Interchange Formats](#3-edl-and-interchange-formats)
4. [Keyframe Alignment and GOP Structure](#4-keyframe-alignment-and-gop-structure)
5. [Playback of Cut Segments](#5-playback-of-cut-segments)
6. [FFmpeg.wasm for Cutting and Remuxing](#6-ffmpegwasm-for-cutting-and-remuxing)
7. [MP4Box.js for Remuxing Without Re-encoding](#7-mp4boxjs-for-remuxing-without-re-encoding)
8. [Export Workflows: Client-Side vs Server-Side](#8-export-workflows-client-side-vs-server-side)
9. [Timeline UI Patterns](#9-timeline-ui-patterns)
10. [How Production Web Editors Work](#10-how-production-web-editors-work)
11. [Libraries and Tools](#11-libraries-and-tools)
12. [Practical Recommendations](#12-practical-recommendations)

---

## 1. Non-Destructive Editing: In/Out Points

### Core Concept

Non-destructive editing means the **original media files are never modified**. All edits
are stored as metadata -- a list of references to source files with in/out timestamps.
When you "cut" a video in an NLE, you are not actually splitting a file; you are creating
a pointer that says "play source.mp4 from 5.2s to 12.8s."

This is the same principle used by every professional NLE (Premiere, DaVinci Resolve,
Final Cut) and is the correct foundation for a browser-based editor.

### Data Representation

A clip on the timeline needs these properties:

```javascript
const clip = {
  id: 'clip-001',
  sourceId: 'source-abc',        // reference to the original media file
  sourceUrl: '/media/interview.mp4',

  // In/out points within the SOURCE media (seconds)
  sourceIn: 5.2,
  sourceOut: 12.8,

  // Position on the TIMELINE (seconds)
  timelineStart: 0.0,

  // Derived
  get duration() { return this.sourceOut - this.sourceIn; },  // 7.6s
  get timelineEnd() { return this.timelineStart + this.duration; },
};
```

### Why This Matters

- **Instant edits**: Changing an in/out point is a metadata update, not a file operation.
- **Unlimited undo**: Store edit history as a stack of state snapshots or operations.
- **No quality loss**: The source is never re-encoded until final export.
- **Small project files**: A complex edit sequence might be 50KB of JSON while
  referencing gigabytes of source media.

### Trimming vs Splitting

**Trimming** adjusts the in or out point of a clip:

```javascript
function trimClipEnd(clip, newSourceOut) {
  clip.sourceOut = Math.min(newSourceOut, getSourceDuration(clip.sourceId));
}
```

**Splitting** creates two clips from one:

```javascript
function splitClip(clip, splitTimeOnTimeline) {
  const splitPointInSource = clip.sourceIn + (splitTimeOnTimeline - clip.timelineStart);

  const left = {
    ...clip,
    id: generateId(),
    sourceOut: splitPointInSource,
  };

  const right = {
    ...clip,
    id: generateId(),
    sourceIn: splitPointInSource,
    timelineStart: splitTimeOnTimeline,
  };

  return [left, right];
}
```

---

## 2. Timeline Data Model

### Hierarchical Structure

A well-designed timeline data model follows the hierarchy used by professional editors
and interchange formats:

```
Project
  └── Timeline
        ├── Track (Video 1)
        │     ├── Clip A  [0s - 5s]
        │     ├── Clip B  [5s - 12s]
        │     └── Clip C  [14s - 20s]   ← gap at 12-14s
        ├── Track (Video 2 / overlay)
        │     └── Clip D  [3s - 8s]     ← overlays Track 1
        ├── Track (Audio 1)
        │     └── Clip E  [0s - 20s]
        └── Track (Audio 2)
              └── Clip F  [5s - 15s]
```

### Minimal Data Model in JavaScript

```javascript
const project = {
  id: 'project-001',
  name: 'My Edit',
  framerate: 30,                    // project framerate
  width: 1920,
  height: 1080,

  sources: [
    {
      id: 'src-001',
      filename: 'interview.mp4',
      duration: 120.5,              // seconds
      blob: null,                   // File/Blob reference or URL
    },
  ],

  timeline: {
    tracks: [
      {
        id: 'track-v1',
        type: 'video',
        clips: [
          {
            id: 'clip-001',
            sourceId: 'src-001',
            sourceIn: 0.0,          // seconds into source
            sourceOut: 5.0,
            timelineStart: 0.0,     // seconds on timeline
            // timelineEnd is derived: timelineStart + (sourceOut - sourceIn)
          },
          {
            id: 'clip-002',
            sourceId: 'src-001',
            sourceIn: 10.0,
            sourceOut: 22.5,
            timelineStart: 5.0,
          },
        ],
      },
      {
        id: 'track-a1',
        type: 'audio',
        clips: [
          // same structure, sourceId can reference audio-only files
        ],
      },
    ],
  },
};
```

### Key Design Decisions

| Decision | Recommendation | Why |
|----------|---------------|-----|
| Time units | Seconds (float) or rational time (numerator/denominator) | Seconds are simpler; rational time avoids float drift at high framerates |
| Track ordering | First track = topmost (highest z-index) | Matches Premiere/Resolve convention |
| Gaps | Implicit (gaps between clips are empty) vs explicit Gap objects | Implicit is simpler; explicit is needed for ripple edit logic |
| Immutable state | Use immutable updates (spread/structuredClone) | Enables undo/redo with state snapshots |

### Rational Time (for frame-accuracy)

If you need frame-accurate editing, use rational time instead of floating point:

```javascript
// Rational time avoids floating point errors
// e.g., frame 150 at 30fps = { value: 150, rate: 30 } = 5.0 seconds
const rationalTime = {
  value: 150,   // frame count or tick count
  rate: 30,     // frames per second (or ticks per second)
};

function toSeconds(rt) {
  return rt.value / rt.rate;
}

function fromSeconds(seconds, rate) {
  return { value: Math.round(seconds * rate), rate };
}

function addTime(a, b) {
  // Ensure same rate before adding
  if (a.rate !== b.rate) throw new Error('Rate mismatch');
  return { value: a.value + b.value, rate: a.rate };
}
```

This is the approach used by OpenTimelineIO (see section 3).

---

## 3. EDL and Interchange Formats

### Classic EDL (Edit Decision List)

EDL is a plain-text format from the tape era that describes a sequence of edits:

```
TITLE: MY_EDIT
FCM: NON-DROP FRAME

001  SOURCE01 V  C  01:00:05:12 01:00:12:24 01:00:00:00 01:00:07:12
002  SOURCE01 V  C  01:00:20:00 01:00:35:15 01:00:07:12 01:00:22:27
003  SOURCE02 V  C  00:00:00:00 00:00:10:00 01:00:22:27 01:00:32:27
```

Each line: `Edit# SourceReel Track TransitionType SourceIn SourceOut RecordIn RecordOut`

EDL concepts map directly to our data model:
- **Source In/Out** = `clip.sourceIn` / `clip.sourceOut`
- **Record In/Out** = `clip.timelineStart` / `clip.timelineEnd`
- **Reel** = `clip.sourceId`

### OpenTimelineIO (OTIO)

OTIO is the modern replacement for EDL, created by Pixar and maintained by the
Academy Software Foundation. OTIO files are **serialized as JSON**, making them
naturally accessible from JavaScript.

Key OTIO concepts:

```json
{
  "OTIO_SCHEMA": "Timeline.1",
  "name": "My Edit",
  "tracks": {
    "OTIO_SCHEMA": "Stack.1",
    "children": [
      {
        "OTIO_SCHEMA": "Track.1",
        "kind": "Video",
        "children": [
          {
            "OTIO_SCHEMA": "Clip.2",
            "name": "Interview Shot 1",
            "source_range": {
              "OTIO_SCHEMA": "TimeRange.1",
              "start_time": {
                "OTIO_SCHEMA": "RationalTime.1",
                "value": 150,
                "rate": 30.0
              },
              "duration": {
                "OTIO_SCHEMA": "RationalTime.1",
                "value": 225,
                "rate": 30.0
              }
            },
            "media_reference": {
              "OTIO_SCHEMA": "ExternalReference.1",
              "target_url": "file:///media/interview.mp4"
            }
          },
          {
            "OTIO_SCHEMA": "Gap.1",
            "source_range": {
              "OTIO_SCHEMA": "TimeRange.1",
              "start_time": { "value": 0, "rate": 30.0 },
              "duration": { "value": 60, "rate": 30.0 }
            }
          }
        ]
      }
    ]
  }
}
```

OTIO data model hierarchy:
- **Timeline** contains a **Stack** (of tracks)
- **Stack** children are **Track** objects
- **Track** children are **Clip**, **Gap**, **Stack**, or nested **Track**
- **Clip** has a `source_range` (TimeRange) and a `media_reference`
- **TimeRange** = start_time (RationalTime) + duration (RationalTime)
- **RationalTime** = value (frame/tick count) + rate (fps)

There are experimental JavaScript bindings for OTIO
([OpenTimelineIO-JS-Bindings](https://github.com/JeanChristopheMorinPerso/OpenTimelineIO-JS-Bindings))
and a WebAssembly build
([otio-wasm](https://github.com/JeanChristopheMorinPerso/otio-wasm)),
though both are works-in-progress. For a browser editor, implementing a
compatible subset of the OTIO JSON schema in plain JS is straightforward and
gives you interoperability with professional tools.

### Shotstack JSON Format

Shotstack uses a simpler JSON structure suitable for programmatic video editing:

```json
{
  "timeline": {
    "tracks": [
      {
        "clips": [
          {
            "asset": {
              "type": "video",
              "src": "https://example.com/video.mp4",
              "trim": 5.0
            },
            "start": 0,
            "length": 10,
            "transition": { "in": "fade", "out": "fade" }
          }
        ]
      }
    ]
  },
  "output": {
    "format": "mp4",
    "resolution": "hd"
  }
}
```

This is a good reference for a minimal, web-friendly timeline format.

---

## 4. Keyframe Alignment and GOP Structure

### Why This Matters for Cutting

Modern video codecs (H.264, H.265, VP9, AV1) use inter-frame compression:

```
GOP (Group of Pictures):

  I  P  B  B  P  B  B  P  B  B  I  P  B  B  ...
  ▲                              ▲
  Keyframe                       Next Keyframe
  (complete image)               (complete image)
```

- **I-frame (Keyframe)**: Contains a complete image. Can be decoded independently.
- **P-frame (Predicted)**: Contains only differences from previous frames.
- **B-frame (Bi-predicted)**: Contains differences from both previous and future frames.

**You can only cut losslessly at I-frame boundaries.** If you cut at a P or B frame,
you have two choices:

1. **Snap to nearest keyframe** -- fast, lossless, but imprecise (could be off by
   several seconds with long GOPs)
2. **Re-encode the frames between the cut point and the nearest keyframe** -- precise
   but slow and introduces a generation of quality loss for those frames

### GOP Sizes in Practice

| Source | Typical GOP | Impact |
|--------|------------|--------|
| Phone camera (iPhone/Android) | 1-2 seconds (30-60 frames) | Cuts can be off by up to 2s |
| Screen recording | Variable, often 2-5s | Very imprecise lossless cuts |
| Streaming content (YouTube) | 2-4 seconds | Similar imprecision |
| Professional camera | 0.5-1 second (12-15 frames) | More precise |
| All-intra (ProRes, etc.) | Every frame is a keyframe | Perfect lossless cuts |

### Smart Cut Strategy (LosslessCut approach)

LosslessCut implements a "smart cut" that combines both approaches:

```
Cut point
    ▼
I  P  B  B  P  B  B  P  B  B  I  P  B  B  ...
            ████████████████████
            ▲ re-encode ▲      ▲ lossless copy from here ▶
            cut point   next I-frame
```

1. Find the nearest keyframe BEFORE the cut point
2. Re-encode only the frames between the cut point and the next keyframe
3. Losslessly copy everything after that next keyframe

This gives frame-accurate cuts with minimal re-encoding.

### Finding Keyframes with FFmpeg

```bash
# List all keyframe timestamps
ffprobe -loglevel error -select_streams v:0 \
  -show_entries packet=pts_time,flags \
  -of csv=print_section=0 input.mp4 | awk -F',' '/K/ {print $1}'
```

With ffmpeg.wasm, you can run an equivalent probe to find keyframe positions
before offering cut points to the user.

### Practical Approach for a Browser Editor

For a simplified browser editor, the recommended approach:

1. **During editing**: Use non-destructive in/out points at any timestamp.
   Playback uses HTML5 `<video>` with `currentTime` seeking (good enough for preview).
2. **During export**: Use ffmpeg.wasm with `-c copy` for lossless cuts snapped
   to keyframes, or re-encode if frame-accurate cuts are needed.
3. **Show keyframe positions in the UI** (optional): Parse the file with mp4box.js
   to find sync sample (keyframe) positions and display them as markers on the timeline.

---

## 5. Playback of Cut Segments

### Approach 1: Single `<video>` Element with Seeking

The simplest approach: one `<video>` element, seek to each clip's `sourceIn`,
play until `sourceOut`, then seek to the next clip.

```javascript
class SimpleTimelinePlayer {
  constructor(videoElement) {
    this.video = videoElement;
    this.clips = [];
    this.currentClipIndex = 0;
    this.isPlaying = false;
  }

  setClips(clips) {
    // clips sorted by timelineStart
    this.clips = clips.sort((a, b) => a.timelineStart - b.timelineStart);
  }

  async play() {
    this.isPlaying = true;
    await this._playClip(this.currentClipIndex);
  }

  async _playClip(index) {
    if (index >= this.clips.length || !this.isPlaying) return;

    const clip = this.clips[index];
    this.currentClipIndex = index;

    // Load source if different from current
    if (this.video.src !== clip.sourceUrl) {
      this.video.src = clip.sourceUrl;
      await new Promise(resolve => {
        this.video.addEventListener('loadedmetadata', resolve, { once: true });
      });
    }

    // Seek to in-point
    this.video.currentTime = clip.sourceIn;
    await new Promise(resolve => {
      this.video.addEventListener('seeked', resolve, { once: true });
    });

    this.video.play();

    // Monitor playback, stop at out-point
    const checkTime = () => {
      if (!this.isPlaying) return;
      if (this.video.currentTime >= clip.sourceOut) {
        this.video.pause();
        this._playClip(index + 1);  // advance to next clip
        return;
      }
      requestAnimationFrame(checkTime);
    };
    requestAnimationFrame(checkTime);
  }

  pause() {
    this.isPlaying = false;
    this.video.pause();
  }
}
```

**Pros**: Dead simple, works everywhere, no special APIs.
**Cons**: Visible pause/stutter between clips due to seeking latency. Not suitable
for seamless playback.

### Approach 2: Dual Video Element Swap (Preloading)

Use two `<video>` elements. While one plays, the other preloads and seeks to
the next clip's in-point. Swap them at the transition.

```javascript
class DualVideoPlayer {
  constructor(container) {
    this.videos = [
      this._createVideo(container),
      this._createVideo(container),
    ];
    this.activeIndex = 0;
    this.clips = [];
    this.currentClipIndex = 0;
  }

  _createVideo(container) {
    const video = document.createElement('video');
    video.style.position = 'absolute';
    video.style.top = '0';
    video.style.left = '0';
    video.style.width = '100%';
    video.style.height = '100%';
    video.preload = 'auto';
    video.style.visibility = 'hidden';
    container.appendChild(video);
    return video;
  }

  get active()  { return this.videos[this.activeIndex]; }
  get standby() { return this.videos[1 - this.activeIndex]; }

  async play() {
    const clip = this.clips[this.currentClipIndex];
    await this._prepareVideo(this.active, clip);
    this._showVideo(this.active);
    this.active.play();

    // Pre-load next clip into standby
    this._preloadNext();

    this._monitorPlayback();
  }

  async _preloadNext() {
    const nextIndex = this.currentClipIndex + 1;
    if (nextIndex >= this.clips.length) return;
    const nextClip = this.clips[nextIndex];
    await this._prepareVideo(this.standby, nextClip);
  }

  async _prepareVideo(video, clip) {
    if (video.src !== clip.sourceUrl) {
      video.src = clip.sourceUrl;
      await new Promise(r => video.addEventListener('canplay', r, { once: true }));
    }
    video.currentTime = clip.sourceIn;
    await new Promise(r => video.addEventListener('seeked', r, { once: true }));
  }

  _showVideo(video) {
    this.videos.forEach(v => v.style.visibility = 'hidden');
    video.style.visibility = 'visible';
  }

  _swap() {
    this.active.pause();
    this.activeIndex = 1 - this.activeIndex;
    this.currentClipIndex++;
    this._showVideo(this.active);
    this.active.play();
    this._preloadNext();
    this._monitorPlayback();
  }

  _monitorPlayback() {
    const clip = this.clips[this.currentClipIndex];
    const check = () => {
      if (this.active.currentTime >= clip.sourceOut) {
        if (this.currentClipIndex + 1 < this.clips.length) {
          this._swap();
        } else {
          this.active.pause();
        }
        return;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }
}
```

**Pros**: Near-seamless transitions between clips from the same source.
**Cons**: Two video decoders active simultaneously; more memory. Still not perfectly
gapless -- there will be ~1 frame of black on some browsers.

### Approach 3: MediaSource Extensions (MSE)

MSE gives you low-level control over the media pipeline. You can feed individual
media segments to a `SourceBuffer` and achieve truly gapless playback.

```javascript
class MSEPlayer {
  constructor(videoElement) {
    this.video = videoElement;
    this.mediaSource = new MediaSource();
    this.video.src = URL.createObjectURL(this.mediaSource);
    this.sourceBuffer = null;

    this.mediaSource.addEventListener('sourceopen', () => {
      // MIME type must match your media exactly
      this.sourceBuffer = this.mediaSource.addSourceBuffer(
        'video/mp4; codecs="avc1.64001f, mp4a.40.2"'
      );
      // Use 'sequence' mode for gapless playback
      this.sourceBuffer.mode = 'sequence';
    });
  }

  async appendSegment(segmentData) {
    // segmentData is an ArrayBuffer containing a valid MP4 segment
    // (init segment first, then media segments)

    return new Promise((resolve, reject) => {
      this.sourceBuffer.addEventListener('updateend', resolve, { once: true });
      this.sourceBuffer.addEventListener('error', reject, { once: true });
      this.sourceBuffer.appendBuffer(segmentData);
    });
  }

  async loadAndPlay(segments) {
    // First, append initialization segment
    await this.appendSegment(segments.init);

    // Then append media segments
    for (const segment of segments.media) {
      await this.appendSegment(segment);
    }

    this.video.play();
  }
}
```

**Key MSE concepts for editing:**

- **Initialization segment**: Contains codec configuration (SPS/PPS for H.264).
  Must be appended first.
- **Media segments**: Contain actual encoded frames. Each must start with a keyframe.
- **`sequence` mode**: Segments are played in append order without gaps. This is
  critical for seamless cut playback.
- **`timestampOffset`**: Can shift segment timestamps to align them on the timeline.
- **Append window** (`appendWindowStart` / `appendWindowEnd`): Can trim segments
  during append, discarding frames outside the window.

**Pros**: Truly gapless playback. Industry-standard approach (used by YouTube, Netflix, etc.).
**Cons**: Requires pre-segmented media (each segment must start with a keyframe).
Complex to implement correctly. Need to handle codec string matching, buffering, etc.

### Approach 4: `requestVideoFrameCallback` for Precise Monitoring

For frame-accurate monitoring of playback position (useful with any of the above
approaches):

```javascript
function monitorFrameAccurate(video, onFrame) {
  function callback(now, metadata) {
    // metadata.mediaTime is the accurate presentation timestamp
    // metadata.presentedFrames is the frame count
    onFrame({
      mediaTime: metadata.mediaTime,
      presentedFrames: metadata.presentedFrames,
      expectedDisplayTime: metadata.expectedDisplayTime,
    });
    video.requestVideoFrameCallback(callback);
  }
  video.requestVideoFrameCallback(callback);
}

// Usage: detect when we've reached the out-point
monitorFrameAccurate(video, ({ mediaTime }) => {
  if (mediaTime >= currentClip.sourceOut) {
    advanceToNextClip();
  }
});
```

**Note**: `requestVideoFrameCallback` provides more accurate timing than polling
`video.currentTime` in a `requestAnimationFrame` loop, but the `<video>` element
still does not guarantee frame-accurate seeking. For true frame accuracy, WebCodecs
is required.

### Comparison Table

| Approach | Seamless | Complexity | Browser Support | Best For |
|----------|----------|-----------|----------------|----------|
| Single `<video>` + seeking | No | Low | Universal | Quick prototype |
| Dual `<video>` swap | Near | Medium | Universal | Good enough for most editors |
| MediaSource Extensions | Yes | High | Chrome, Firefox, Safari | Production quality |
| Canvas + decode | Yes | Very High | Chrome (WebCodecs) | Frame-accurate pro tools |

---

## 6. FFmpeg.wasm for Cutting and Remuxing

### Overview

[FFmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) is a WebAssembly port of
FFmpeg that runs entirely in the browser. It supports nearly all FFmpeg operations
including cutting, trimming, concatenation, re-encoding, and remuxing.

### Setup

```bash
npm install @ffmpeg/ffmpeg @ffmpeg/util
```

**Critical requirement**: FFmpeg.wasm v0.12+ requires `SharedArrayBuffer`, which
requires cross-origin isolation headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

For Vite, add to `vite.config.js`:

```javascript
export default {
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
};
```

### Basic Initialization

```javascript
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

const ffmpeg = new FFmpeg();

// Load with CDN-hosted core files
const baseURL = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm';
await ffmpeg.load({
  coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
  wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
});

// Optional: listen to progress
ffmpeg.on('progress', ({ progress, time }) => {
  console.log(`Progress: ${(progress * 100).toFixed(1)}% (time: ${time})`);
});

ffmpeg.on('log', ({ message }) => {
  console.log(`FFmpeg: ${message}`);
});
```

### Lossless Trim (Copy Codec)

```javascript
async function trimLossless(inputFile, startTime, endTime) {
  // Write input to virtual filesystem
  await ffmpeg.writeFile('input.mp4', await fetchFile(inputFile));

  // Trim with codec copy (no re-encoding, snaps to keyframes)
  await ffmpeg.exec([
    '-i', 'input.mp4',
    '-ss', startTime,       // e.g., '00:00:05.200'
    '-to', endTime,         // e.g., '00:00:12.800'
    '-c', 'copy',           // copy both video and audio codecs
    'output.mp4',
  ]);

  // Read the output
  const data = await ffmpeg.readFile('output.mp4');
  return new Blob([data], { type: 'video/mp4' });
}
```

**Important**: With `-c copy`, the actual cut points will snap to the nearest
keyframes. The start may be slightly before `startTime`, and there may be a brief
period of audio without video at the start.

### Frame-Accurate Trim (Re-encode)

```javascript
async function trimAccurate(inputFile, startTime, endTime) {
  await ffmpeg.writeFile('input.mp4', await fetchFile(inputFile));

  await ffmpeg.exec([
    '-ss', startTime,         // input seeking (fast, seeks to nearest keyframe)
    '-i', 'input.mp4',
    '-ss', '0',               // output-level trim for frame accuracy
    '-t', duration,           // duration of the segment
    '-c:v', 'libx264',       // re-encode video
    '-preset', 'fast',       // encoding speed vs quality tradeoff
    '-crf', '18',            // quality (lower = better, 18 is visually lossless)
    '-c:a', 'aac',           // re-encode audio
    '-b:a', '192k',
    'output.mp4',
  ]);

  const data = await ffmpeg.readFile('output.mp4');
  return new Blob([data], { type: 'video/mp4' });
}
```

### Concatenate Multiple Clips

```javascript
async function concatenateClips(clips) {
  // Write each clip's source to the virtual FS
  for (let i = 0; i < clips.length; i++) {
    await ffmpeg.writeFile(`input${i}.mp4`, await fetchFile(clips[i].file));
  }

  // First, trim each clip
  for (let i = 0; i < clips.length; i++) {
    await ffmpeg.exec([
      '-i', `input${i}.mp4`,
      '-ss', clips[i].startTime,
      '-to', clips[i].endTime,
      '-c', 'copy',
      `trimmed${i}.ts`,         // Use .ts (MPEG-TS) for concat protocol
    ]);
  }

  // Create concat list file
  const concatList = clips.map((_, i) => `file 'trimmed${i}.ts'`).join('\n');
  await ffmpeg.writeFile('concat.txt', concatList);

  // Concatenate using the concat demuxer
  await ffmpeg.exec([
    '-f', 'concat',
    '-safe', '0',
    '-i', 'concat.txt',
    '-c', 'copy',
    'output.mp4',
  ]);

  const data = await ffmpeg.readFile('output.mp4');
  return new Blob([data], { type: 'video/mp4' });
}
```

**Concat methods available in FFmpeg:**

| Method | When to Use | Re-encodes? |
|--------|------------|-------------|
| Concat demuxer (`-f concat`) | Same codec, resolution, framerate | No |
| Concat protocol (`concat:`) | MPEG-TS or similar raw-concat formats | No |
| Concat filter (`-filter_complex concat`) | Different codecs/resolutions | Yes |

### Performance Considerations

- **Re-encoding in the browser is slow**: A 1-minute 1080p clip might take 2-5
  minutes to re-encode depending on hardware. WASM is 3-10x slower than native FFmpeg.
- **Codec copy is fast**: Since it only remuxes, it runs at I/O speed.
- **Memory limits**: The browser typically limits WASM memory to ~2-4GB. Large
  files (>2GB) may fail. Consider processing in chunks.
- **No hardware acceleration**: ffmpeg.wasm uses software encoders only. No GPU.
- **Single-threaded by default**: The multi-threaded build requires SharedArrayBuffer.

---

## 7. MP4Box.js for Remuxing Without Re-encoding

### Overview

[MP4Box.js](https://github.com/gpac/mp4box.js) is a JavaScript library for parsing
and manipulating MP4 files. It can demux (extract tracks), segment (split into
MSE-compatible segments), and remux (repackage) without re-encoding.

### Key Capabilities

- Parse MP4 structure (boxes/atoms)
- Extract track metadata (codec info, dimensions, duration, sample table)
- Extract individual samples (encoded frames) with timestamps
- Create MP4 segments for MediaSource Extensions
- Find keyframe (sync sample) positions

### Finding Keyframe Positions

```javascript
import MP4Box from 'mp4box';

async function findKeyframes(fileBuffer) {
  const mp4boxFile = MP4Box.createFile();
  const keyframes = [];

  return new Promise((resolve, reject) => {
    mp4boxFile.onReady = (info) => {
      const videoTrack = info.tracks.find(t => t.type === 'video');
      if (!videoTrack) {
        reject(new Error('No video track found'));
        return;
      }

      // Get the sample table with sync sample info
      const trak = mp4boxFile.getTrackById(videoTrack.id);
      // Sync samples (keyframes) are listed in the stss box
      // Access via the parsed track info
      console.log('Video track info:', {
        codec: videoTrack.codec,
        duration: videoTrack.duration / videoTrack.timescale,
        nb_samples: videoTrack.nb_samples,
        width: videoTrack.video?.width,
        height: videoTrack.video?.height,
      });

      resolve(info);
    };

    mp4boxFile.onError = reject;

    // Feed the buffer
    fileBuffer.fileStart = 0;
    mp4boxFile.appendBuffer(fileBuffer);
    mp4boxFile.flush();
  });
}
```

### Extracting Samples Between Timestamps

```javascript
async function extractSamples(fileBuffer, trackId, startTime, endTime) {
  const mp4boxFile = MP4Box.createFile();
  const samples = [];

  return new Promise((resolve) => {
    mp4boxFile.onReady = (info) => {
      mp4boxFile.onSamples = (id, user, sampleArray) => {
        for (const sample of sampleArray) {
          const pts = sample.cts / sample.timescale;
          if (pts >= startTime && pts <= endTime) {
            samples.push({
              pts,
              dts: sample.dts / sample.timescale,
              duration: sample.duration / sample.timescale,
              isKeyframe: sample.is_sync,
              data: sample.data,
              size: sample.size,
            });
          }
        }
      };

      // Set extraction options
      mp4boxFile.setExtractionOptions(trackId, null, {
        nbSamples: 100,  // samples per callback
      });

      // Seek to start time
      mp4boxFile.seek(startTime, true); // true = use RAP (keyframe) alignment

      mp4boxFile.start();

      // Resolve after processing
      // (In practice, you'd need to detect when extraction is complete)
      setTimeout(() => resolve(samples), 1000);
    };

    fileBuffer.fileStart = 0;
    mp4boxFile.appendBuffer(fileBuffer);
    mp4boxFile.flush();
  });
}
```

### Creating MSE-Compatible Segments

This is where mp4box.js truly shines -- generating segments that can be fed
directly to MediaSource Extensions for playback:

```javascript
async function createSegments(fileBuffer) {
  const mp4boxFile = MP4Box.createFile();

  return new Promise((resolve) => {
    mp4boxFile.onReady = (info) => {
      const videoTrack = info.tracks.find(t => t.type === 'video');
      const segments = [];

      // Configure segmentation
      mp4boxFile.onSegment = (id, user, buffer, sampleNum, isLast) => {
        segments.push({
          buffer: buffer,
          sampleNum,
          isLast,
        });
        if (isLast) resolve(segments);
      };

      // Set segmentation options
      mp4boxFile.setSegmentOptions(videoTrack.id, null, {
        nbSamples: 30,  // ~1 second at 30fps per segment
      });

      // Get initialization segment
      const initSegs = mp4boxFile.initializeSegmentation();
      // initSegs[0].buffer contains the init segment

      mp4boxFile.start();
    };

    fileBuffer.fileStart = 0;
    mp4boxFile.appendBuffer(fileBuffer);
    mp4boxFile.flush();
  });
}
```

### When to Use MP4Box.js vs FFmpeg.wasm

| Feature | MP4Box.js | FFmpeg.wasm |
|---------|-----------|-------------|
| Parse MP4 structure | Excellent | Possible but heavyweight |
| Find keyframes | Yes (sample table) | Yes (ffprobe equivalent) |
| Generate MSE segments | Yes (primary use case) | No |
| Lossless trim | Partial (sample-level) | Yes (mature, well-tested) |
| Re-encode | No | Yes |
| Concat clips | No | Yes |
| Bundle size | ~200KB | ~25MB+ |
| Format support | MP4 only | Nearly all formats |

**Recommended combination**: Use MP4Box.js for parsing, keyframe detection, and
MSE segment generation. Use FFmpeg.wasm for actual cutting/export operations.

---

## 8. Export Workflows: Client-Side vs Server-Side

### Client-Side Export (Browser Only)

**How it works**: The entire cut/encode pipeline runs in the browser using
ffmpeg.wasm or WebCodecs.

```javascript
async function exportClientSide(project) {
  const ffmpeg = new FFmpeg();
  await ffmpeg.load();

  // Write all source files to virtual FS
  for (const source of project.sources) {
    await ffmpeg.writeFile(source.filename, await fetchFile(source.blob));
  }

  // Build FFmpeg filter graph from timeline
  const filterGraph = buildFilterGraph(project.timeline);

  // Execute
  await ffmpeg.exec([
    ...inputArgs,           // -i file1.mp4 -i file2.mp4 ...
    '-filter_complex', filterGraph,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '23',
    'output.mp4',
  ]);

  const data = await ffmpeg.readFile('output.mp4');
  const blob = new Blob([data], { type: 'video/mp4' });

  // Trigger download
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'export.mp4';
  a.click();
  URL.revokeObjectURL(url);
}
```

**Pros**:
- Complete privacy -- no media uploaded to servers
- No server costs
- Works offline

**Cons**:
- Slow (3-10x slower than native FFmpeg; no hardware acceleration in WASM)
- Memory limited (~2-4GB WASM heap)
- Browser may throttle or kill long-running tabs
- Limited to codecs compiled into the WASM build

### Server-Side Export

**How it works**: Send the project JSON (timeline + clip references) to a server
that runs native FFmpeg.

```javascript
// Client sends only the edit decision list + media references
async function exportServerSide(project) {
  // Upload source media (or reference already-uploaded files)
  const mediaUrls = await uploadSources(project.sources);

  // Send timeline as JSON
  const response = await fetch('/api/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      timeline: project.timeline,
      sources: mediaUrls,
      output: { format: 'mp4', resolution: '1080p' },
    }),
  });

  // Poll for completion or use WebSocket
  const { jobId } = await response.json();
  const result = await pollForCompletion(jobId);
  window.location.href = result.downloadUrl;
}
```

**Pros**:
- Fast (native FFmpeg with hardware acceleration)
- No memory limits
- Can handle 4K, long videos, complex effects
- Consistent performance regardless of user's hardware

**Cons**:
- Server costs (GPU instances are expensive)
- Privacy concerns (media uploaded to server)
- Requires network connectivity
- Latency (upload + processing + download)

### Hybrid Approach (Recommended)

This is what production editors like Kapwing use:

1. **Client-side for preview**: Use `<video>` elements and canvas for real-time
   preview of edits. No encoding needed for preview.
2. **Client-side for simple exports**: For simple cuts (no effects, no transitions),
   use ffmpeg.wasm with `-c copy` for near-instant lossless export.
3. **Server-side for complex exports**: When re-encoding is needed (different
   resolutions, effects, transitions), send the EDL to the server.

```javascript
async function exportSmart(project) {
  const needsReencode = projectNeedsReencode(project);

  if (!needsReencode) {
    // Simple cuts only -- do it client-side with codec copy
    return await exportClientSideLossless(project);
  }

  if (project.totalDuration < 60 && project.resolution <= 1080) {
    // Short video, try client-side re-encode
    return await exportClientSideReencode(project);
  }

  // Complex or long video -- use server
  return await exportServerSide(project);
}

function projectNeedsReencode(project) {
  // Re-encode needed if:
  // - Multiple sources with different codecs/resolutions
  // - Transitions or effects applied
  // - Output resolution differs from source
  // - Audio mixing required
  return project.hasTransitions ||
         project.hasEffects ||
         project.sourcesHaveDifferentCodecs ||
         project.outputResolution !== project.sourceResolution;
}
```

---

## 9. Timeline UI Patterns

### Core UI Elements

A video editing timeline UI needs these components:

```
┌─────────────────────────────────────────────────────────────┐
│  Timecode Ruler    |0:00    |0:05    |0:10    |0:15         │
├─────────────────────────────────────────────────────────────┤
│  ▶ V1  │██ Clip A ████│██ Clip B ██████████│   │██ Clip C █│
├─────────────────────────────────────────────────────────────┤
│  ▶ V2  │              │████ Overlay ███│                    │
├─────────────────────────────────────────────────────────────┤
│  ▶ A1  │████████████ Audio ██████████████████████████████████│
├─────────────────────────────────────────────────────────────┤
│  ▶ A2  │         │████ Music █████████████████│             │
├─────────────────────────────────────────────────────────────┤
│         ▲ Playhead (current time indicator)                 │
└─────────────────────────────────────────────────────────────┘
```

### Implementation with Canvas

Canvas-based timelines are preferred over DOM-based timelines for performance,
especially with many clips and zoom levels:

```javascript
class TimelineRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.pixelsPerSecond = 50;      // zoom level
    this.scrollX = 0;               // horizontal scroll offset
    this.tracks = [];
    this.playheadTime = 0;
  }

  render() {
    const { ctx, canvas } = this;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    this._drawRuler();
    this._drawTracks();
    this._drawPlayhead();
  }

  _drawRuler() {
    const { ctx } = this;
    const startTime = this.scrollX / this.pixelsPerSecond;
    const endTime = (this.scrollX + this.canvas.width) / this.pixelsPerSecond;

    ctx.fillStyle = '#2a2a2a';
    ctx.fillRect(0, 0, this.canvas.width, 30);

    // Draw tick marks and labels
    const interval = this._getTickInterval();
    for (let t = Math.floor(startTime / interval) * interval; t <= endTime; t += interval) {
      const x = this._timeToX(t);
      ctx.strokeStyle = '#666';
      ctx.beginPath();
      ctx.moveTo(x, 20);
      ctx.lineTo(x, 30);
      ctx.stroke();

      ctx.fillStyle = '#aaa';
      ctx.font = '11px monospace';
      ctx.fillText(this._formatTime(t), x + 2, 16);
    }
  }

  _drawTracks() {
    const trackHeight = 60;
    const trackGap = 2;

    this.tracks.forEach((track, i) => {
      const y = 30 + i * (trackHeight + trackGap);

      // Track background
      this.ctx.fillStyle = '#1a1a1a';
      this.ctx.fillRect(0, y, this.canvas.width, trackHeight);

      // Draw clips
      track.clips.forEach(clip => {
        this._drawClip(clip, y, trackHeight);
      });
    });
  }

  _drawClip(clip, y, height) {
    const x = this._timeToX(clip.timelineStart);
    const width = clip.duration * this.pixelsPerSecond;

    // Clip body
    this.ctx.fillStyle = clip.selected ? '#4a9eff' : '#3a7edd';
    this.ctx.fillRect(x, y + 2, width, height - 4);

    // Clip label
    this.ctx.fillStyle = '#fff';
    this.ctx.font = '12px sans-serif';
    this.ctx.fillText(clip.name, x + 6, y + height / 2 + 4);

    // Trim handles (visible on hover/select)
    if (clip.showHandles) {
      this.ctx.fillStyle = '#fff';
      this.ctx.fillRect(x, y + 2, 6, height - 4);             // left handle
      this.ctx.fillRect(x + width - 6, y + 2, 6, height - 4); // right handle
    }
  }

  _drawPlayhead() {
    const x = this._timeToX(this.playheadTime);
    this.ctx.strokeStyle = '#ff4444';
    this.ctx.lineWidth = 2;
    this.ctx.beginPath();
    this.ctx.moveTo(x, 0);
    this.ctx.lineTo(x, this.canvas.height);
    this.ctx.stroke();
  }

  _timeToX(time) {
    return time * this.pixelsPerSecond - this.scrollX;
  }

  _xToTime(x) {
    return (x + this.scrollX) / this.pixelsPerSecond;
  }

  _getTickInterval() {
    // Adaptive tick interval based on zoom
    if (this.pixelsPerSecond > 200) return 0.5;
    if (this.pixelsPerSecond > 100) return 1;
    if (this.pixelsPerSecond > 50) return 2;
    if (this.pixelsPerSecond > 20) return 5;
    return 10;
  }

  _formatTime(seconds) {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }
}
```

### Interaction Handling

```javascript
class TimelineInteraction {
  constructor(renderer) {
    this.renderer = renderer;
    this.dragState = null;

    renderer.canvas.addEventListener('mousedown', this._onMouseDown.bind(this));
    renderer.canvas.addEventListener('mousemove', this._onMouseMove.bind(this));
    renderer.canvas.addEventListener('mouseup', this._onMouseUp.bind(this));
    renderer.canvas.addEventListener('wheel', this._onWheel.bind(this));
  }

  _hitTest(x, y) {
    const time = this.renderer._xToTime(x);
    const trackHeight = 60;
    const trackGap = 2;
    const trackIndex = Math.floor((y - 30) / (trackHeight + trackGap));

    if (trackIndex < 0 || trackIndex >= this.renderer.tracks.length) {
      return { type: 'ruler', time };
    }

    const track = this.renderer.tracks[trackIndex];
    for (const clip of track.clips) {
      if (time >= clip.timelineStart && time <= clip.timelineEnd) {
        // Check if near edges (trim handles)
        const edgeThreshold = 5 / this.renderer.pixelsPerSecond; // 5px in time
        if (time - clip.timelineStart < edgeThreshold) {
          return { type: 'trim-left', clip, track, trackIndex };
        }
        if (clip.timelineEnd - time < edgeThreshold) {
          return { type: 'trim-right', clip, track, trackIndex };
        }
        return { type: 'clip', clip, track, trackIndex };
      }
    }

    return { type: 'empty', trackIndex, time };
  }

  _onMouseDown(e) {
    const rect = this.renderer.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = this._hitTest(x, y);

    switch (hit.type) {
      case 'ruler':
        // Seek playhead
        this.renderer.playheadTime = hit.time;
        this.dragState = { type: 'seek' };
        break;

      case 'clip':
        // Start dragging clip
        this.dragState = {
          type: 'move',
          clip: hit.clip,
          startX: x,
          originalStart: hit.clip.timelineStart,
        };
        break;

      case 'trim-left':
        this.dragState = {
          type: 'trim-in',
          clip: hit.clip,
          startX: x,
          originalSourceIn: hit.clip.sourceIn,
          originalTimelineStart: hit.clip.timelineStart,
        };
        break;

      case 'trim-right':
        this.dragState = {
          type: 'trim-out',
          clip: hit.clip,
          startX: x,
          originalSourceOut: hit.clip.sourceOut,
        };
        break;
    }
  }

  _onMouseMove(e) {
    if (!this.dragState) return;

    const rect = this.renderer.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const deltaX = x - this.dragState.startX;
    const deltaTime = deltaX / this.renderer.pixelsPerSecond;

    switch (this.dragState.type) {
      case 'seek':
        this.renderer.playheadTime = this.renderer._xToTime(x);
        break;

      case 'move':
        this.dragState.clip.timelineStart =
          Math.max(0, this.dragState.originalStart + deltaTime);
        // Snap to other clip edges (see snapping section below)
        break;

      case 'trim-in':
        // Adjust source in-point and timeline start together
        const newSourceIn = this.dragState.originalSourceIn + deltaTime;
        if (newSourceIn >= 0 && newSourceIn < this.dragState.clip.sourceOut) {
          this.dragState.clip.sourceIn = newSourceIn;
          this.dragState.clip.timelineStart =
            this.dragState.originalTimelineStart + deltaTime;
        }
        break;

      case 'trim-out':
        const newSourceOut = this.dragState.originalSourceOut + deltaTime;
        const maxDuration = getSourceDuration(this.dragState.clip.sourceId);
        if (newSourceOut > this.dragState.clip.sourceIn && newSourceOut <= maxDuration) {
          this.dragState.clip.sourceOut = newSourceOut;
        }
        break;
    }

    this.renderer.render();
  }

  _onMouseUp() {
    this.dragState = null;
  }

  _onWheel(e) {
    e.preventDefault();
    if (e.ctrlKey) {
      // Zoom
      const zoomFactor = e.deltaY > 0 ? 0.9 : 1.1;
      this.renderer.pixelsPerSecond *= zoomFactor;
      this.renderer.pixelsPerSecond = Math.max(5, Math.min(500,
        this.renderer.pixelsPerSecond));
    } else {
      // Scroll
      this.renderer.scrollX += e.deltaY;
      this.renderer.scrollX = Math.max(0, this.renderer.scrollX);
    }
    this.renderer.render();
  }
}
```

### Snap Points

Snap-to-grid and snap-to-edges make editing feel professional:

```javascript
function snapTime(time, snapTargets, threshold) {
  // threshold in seconds (e.g., 0.1s = snaps within 0.1 seconds)
  let closest = null;
  let closestDist = Infinity;

  for (const target of snapTargets) {
    const dist = Math.abs(time - target);
    if (dist < threshold && dist < closestDist) {
      closest = target;
      closestDist = dist;
    }
  }

  return closest !== null ? closest : time;
}

function getSnapTargets(tracks, excludeClipId) {
  const targets = [0]; // always snap to timeline start

  for (const track of tracks) {
    for (const clip of track.clips) {
      if (clip.id === excludeClipId) continue;
      targets.push(clip.timelineStart);
      targets.push(clip.timelineEnd);
    }
  }

  return targets;
}
```

### Edit Operations

**Ripple Edit**: When trimming a clip, all subsequent clips shift to fill/make room:

```javascript
function rippleTrimRight(track, clipIndex, newSourceOut) {
  const clip = track.clips[clipIndex];
  const oldDuration = clip.sourceOut - clip.sourceIn;
  clip.sourceOut = newSourceOut;
  const newDuration = clip.sourceOut - clip.sourceIn;
  const delta = newDuration - oldDuration;

  // Shift all subsequent clips
  for (let i = clipIndex + 1; i < track.clips.length; i++) {
    track.clips[i].timelineStart += delta;
  }
}
```

**Ripple Delete**: Remove a clip and close the gap:

```javascript
function rippleDelete(track, clipIndex) {
  const clip = track.clips[clipIndex];
  const duration = clip.sourceOut - clip.sourceIn;

  track.clips.splice(clipIndex, 1);

  // Shift subsequent clips left
  for (let i = clipIndex; i < track.clips.length; i++) {
    track.clips[i].timelineStart -= duration;
  }
}
```

**Split at Playhead**:

```javascript
function splitAtPlayhead(track, playheadTime) {
  const clipIndex = track.clips.findIndex(c =>
    playheadTime > c.timelineStart && playheadTime < c.timelineEnd
  );
  if (clipIndex === -1) return;

  const clip = track.clips[clipIndex];
  const [left, right] = splitClip(clip, playheadTime);

  track.clips.splice(clipIndex, 1, left, right);
}
```

---

## 10. How Production Web Editors Work

### Kapwing

- **Architecture**: Hybrid client/server. Uses React for the UI.
- **Preview**: Client-side using HTML5 `<video>` elements and Canvas for compositing.
- **Storage**: IndexedDB for local caching -- over 90% of media requests are served
  locally, reducing server load.
- **Export**: Server-side using native FFmpeg. The backend runs FFmpeg subprocesses
  (typically 16 threads each). Over 99.9% of projects export successfully.
- **Scale**: Handles 100k+ projects per day. Backend uses Docker containers with
  Flask/Gunicorn behind load balancers.
- **Key insight**: Client-side processing is reserved for images and very small jobs.
  Heavy video processing happens server-side.

### Clipchamp (Microsoft)

- **Architecture**: Fully client-side processing. The entire video processing
  pipeline runs in the browser.
- **Core engine**: FFmpeg compiled to WebAssembly is the "beating heart" of Clipchamp.
- **WebCodecs integration**: Clipchamp wraps the WebCodecs API into custom codec
  plugins within their FFmpeg WASM build. They created codec stubs inside FFmpeg
  that call out from WASM into JavaScript to use the VideoEncoder/VideoDecoder APIs
  for hardware-accelerated encode/decode.
- **Performance**: Leverages Chrome's WebAssembly SIMD support for demanding
  workloads like 4K decoding.
- **PWA**: Available as a Progressive Web App with 97% monthly install growth.
- **Key insight**: This is the most technically ambitious approach -- a full FFmpeg
  pipeline in the browser with WebCodecs for hardware acceleration. Only feasible
  with significant engineering investment.

### CapCut Web

- **Architecture**: Hybrid. Client-side preview with server-side rendering for export.
- **Timeline**: Canvas-based timeline with thumbnail filmstrips.
- **Key features**: Auto-captions (server-side AI), templates, effects.

### Omniclip (Open Source)

- **Architecture**: Fully client-side using WebCodecs + WebGL.
- **State management**: Unidirectional data flow (Actions -> State -> Controllers -> Views),
  similar to Redux without boilerplate.
- **Rendering**: WebGL for preview, WebCodecs for encode.
- **Export**: Supports up to 4K rendering in-browser.
- **GitHub**: [omni-media/omniclip](https://github.com/omni-media/omniclip)
- **Key insight**: Good reference implementation for a fully client-side editor,
  but uses WebCodecs (which we are trying to avoid for simplicity).

### Diffusion Studio (Open Source)

- **Architecture**: TypeScript library built on WebCodecs + WebGPU.
- **API**: Declarative timeline compositions with clip, layer, and composition controls.
- **Features**: Splitting, transitions, keyframing, effects, silence removal,
  captions, masking, audio ramps.
- **npm**: `@diffusionstudio/core`
- **GitHub**: [diffusionstudio/core](https://github.com/diffusionstudio/core)

### Common Patterns Across All Editors

1. **Non-destructive editing**: All use in/out points, never modify source files.
2. **Canvas-based filmstrips**: Timeline thumbnails are rendered to canvas (not DOM images).
3. **IndexedDB for caching**: Large media files cached locally.
4. **JSON project format**: Edit state is serializable JSON.
5. **Preview != Export**: Preview uses `<video>` + canvas compositing;
   export uses FFmpeg or WebCodecs.

---

## 11. Libraries and Tools

### Timeline UI Libraries

| Library | Type | Features |
|---------|------|----------|
| [animation-timeline-js](https://www.npmjs.com/package/animation-timeline-js) | Canvas, TS, no deps | Zoom, pan, snap, drag, keyframes. 10k+ events at 60fps |
| [wavesurfer.js](https://wavesurfer.xyz/) | Canvas, audio waveforms | Regions plugin for in/out points, timeline plugin, minimap |
| [React Video Editor](https://www.reactvideoeditor.com/) | React | Drag-and-drop timeline, trim, snap, zoom |
| [timeliner](https://github.com/zz85/timeliner) | Canvas, vanilla JS | Simple animation timeline, keyframe curves |

### Video Processing Libraries

| Library | Size | Key Use |
|---------|------|---------|
| [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) | ~25MB | Full FFmpeg in browser: cut, concat, re-encode, format conversion |
| [mp4box.js](https://github.com/gpac/mp4box.js) | ~200KB | MP4 parsing, sample extraction, MSE segment generation |
| [mux.js](https://github.com/videojs/mux.js) | ~100KB | MP4/FLV/TS transmuxing for MSE |
| [jsmuxer](https://github.com/nicedoc/jsMuxer) | ~50KB | Create MP4/WebM from raw H.264/AAC/VP9 data |

### Programmatic Video Creation

| Library | Approach |
|---------|----------|
| [Remotion](https://www.remotion.dev/) | React components as video frames. Server-side rendering (experimental client-side via @remotion/web-renderer) |
| [Diffusion Studio](https://github.com/diffusionstudio/core) | TypeScript SDK, WebCodecs-based, declarative timeline API |
| [Creatomate](https://creatomate.com/) | Cloud API, JSON template-based |
| [Shotstack](https://shotstack.io/) | Cloud API, JSON timeline model |

### Audio Visualization

[wavesurfer.js](https://wavesurfer.xyz/) is the standard for audio waveform
visualization in the browser:

```javascript
import WaveSurfer from 'wavesurfer.js';
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.js';
import TimelinePlugin from 'wavesurfer.js/dist/plugins/timeline.js';

const wavesurfer = WaveSurfer.create({
  container: '#waveform',
  waveColor: '#4a9eff',
  progressColor: '#1a5eaa',
  plugins: [
    RegionsPlugin.create(),
    TimelinePlugin.create({ container: '#timeline' }),
  ],
});

wavesurfer.load('/audio/music.mp3');

// Add a region (representing a clip's in/out range)
wavesurfer.on('ready', () => {
  const regions = wavesurfer.plugins[0];
  regions.addRegion({
    start: 5.0,
    end: 12.0,
    color: 'rgba(74, 158, 255, 0.3)',
    drag: true,
    resize: true,
  });
});
```

---

## 12. Practical Recommendations

### For a Simple Video Cutter/Trimmer

If you just need to let users trim a single video:

1. **UI**: Single `<video>` element + range slider or wavesurfer.js regions for
   in/out point selection.
2. **Preview**: Set `video.currentTime` to preview in/out points.
3. **Export**: ffmpeg.wasm with `-c copy` for lossless (keyframe-snapped) cuts,
   or `-c:v libx264` for frame-accurate cuts.
4. **Complexity**: Low. Can be built in a weekend.

### For a Multi-Clip Timeline Editor

If you need a basic NLE with multiple clips on a timeline:

1. **Data model**: Use the JSON structure from Section 2. Store in localStorage
   or IndexedDB.
2. **Timeline UI**: Canvas-based renderer (Section 9). Consider
   [animation-timeline-js](https://www.npmjs.com/package/animation-timeline-js)
   as a starting point.
3. **Preview playback**: Dual `<video>` element swap (Section 5, Approach 2).
   Good enough for most use cases.
4. **Edit operations**: Split, trim, delete, ripple edit (Section 9).
5. **Export**: ffmpeg.wasm concat demuxer for same-codec clips, or concat filter
   for mixed sources.
6. **Complexity**: Medium. 2-4 weeks for a solid prototype.

### For Production-Quality Seamless Playback

If you need gapless, professional-quality playback:

1. **Segmentation**: Use mp4box.js to generate MSE-compatible segments from source files.
2. **Playback**: MediaSource Extensions with `sequence` mode (Section 5, Approach 3).
3. **Timeline**: Canvas-based with thumbnail filmstrips (extract with ffmpeg.wasm or
   canvas capture from `<video>` element).
4. **Export**: Server-side FFmpeg for reliability, with client-side fallback for
   simple cuts.
5. **Complexity**: High. 1-3 months for a production-ready implementation.

### Architecture Decision Tree

```
Do you need frame-accurate cuts?
├── No → Use ffmpeg.wasm with -c copy (lossless, keyframe-snapped)
└── Yes
    ├── Short clips (<2 min) → Re-encode client-side with ffmpeg.wasm
    └── Long clips or 4K → Server-side FFmpeg rendering

Do you need gapless multi-clip playback?
├── No → Single <video> element with seeking
├── "Good enough" → Dual <video> element swap
└── Yes → MediaSource Extensions + mp4box.js segmentation

What's your timeline UI approach?
├── Simple trimmer → Range slider or wavesurfer.js regions
├── Single track → DOM-based clip elements with drag handles
└── Multi-track NLE → Canvas-based renderer (custom or library)
```

### Suggested Technology Stack

For a practical browser-based video editor without WebCodecs:

```
┌──────────────────────────────────┐
│           UI Layer               │
│  Canvas Timeline + HTML Controls │
│  (animation-timeline-js or       │
│   custom canvas renderer)        │
├──────────────────────────────────┤
│        State Management          │
│  Immutable JSON project model    │
│  Undo/redo with state snapshots  │
│  Persist to IndexedDB            │
├──────────────────────────────────┤
│       Playback Engine            │
│  Dual <video> swap               │
│  OR MediaSource Extensions       │
│  requestVideoFrameCallback       │
├──────────────────────────────────┤
│       Media Processing           │
│  mp4box.js → parse, keyframes,   │
│              MSE segments        │
│  ffmpeg.wasm → cut, concat,      │
│               re-encode, export  │
├──────────────────────────────────┤
│       File I/O                   │
│  File System Access API          │
│  IndexedDB for caching           │
│  Blob URLs for playback          │
└──────────────────────────────────┘
```

---

## Sources

- [FFmpeg.wasm GitHub](https://github.com/ffmpegwasm/ffmpeg.wasm)
- [FFmpeg.wasm Usage Docs](https://ffmpegwasm.netlify.app/docs/getting-started/usage/)
- [MP4Box.js GitHub](https://github.com/gpac/mp4box.js)
- [MediaSource Extensions API - MDN](https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API)
- [SourceBuffer.appendBuffer() - MDN](https://developer.mozilla.org/en-US/docs/Web/API/SourceBuffer/appendBuffer)
- [MSE SourceBuffer Sequence Mode - Chrome Blog](https://developer.chrome.com/blog/mse-sourcebuffer)
- [MSE Seamless Playback - web.dev](https://web.dev/mse-seamless-playback/)
- [requestVideoFrameCallback - web.dev](https://web.dev/articles/requestvideoframecallback-rvfc)
- [requestVideoFrameCallback - MDN](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
- [Frame-Accurate Seeking Issue - W3C](https://github.com/w3c/media-and-entertainment/issues/4)
- [Frame-Accurate Scrubbing Demo](https://jordicenzano.github.io/frame-accurate-scrubbing/)
- [Cut, Trim & Concatenate in FFmpeg Without Re-encoding](https://www.ffmpeg.media/articles/cut-trim-concatenate-without-reencoding)
- [Edit Decision List - Wikipedia](https://en.wikipedia.org/wiki/Edit_decision_list)
- [OpenTimelineIO Architecture](https://opentimelineio.readthedocs.io/en/latest/tutorials/architecture.html)
- [OpenTimelineIO File Format Spec](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-file-format-specification.html)
- [OpenTimelineIO Timeline Structure](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-timeline-structure.html)
- [OpenTimelineIO JS Bindings](https://github.com/JeanChristopheMorinPerso/OpenTimelineIO-JS-Bindings)
- [OTIO-WASM](https://github.com/JeanChristopheMorinPerso/otio-wasm)
- [Shotstack Core Concepts](https://shotstack.io/docs/guide/getting-started/core-concepts/)
- [Shotstack JSON Examples](https://github.com/shotstack/json-examples)
- [Kapwing: Powerful Video Editing for the Web - web.dev](https://web.dev/case-studies/kapwing)
- [Scaling Kapwing to 100k+ Projects a Day](https://www.kapwing.com/blog/how-we-built-it-scaling-to-100k-projects-a-day/)
- [Clipchamp WebCodecs Integration - W3C Workshop](https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html)
- [Clipchamp PWA Case Study - web.dev](https://web.dev/case-studies/clipchamp)
- [Omniclip GitHub](https://github.com/omni-media/omniclip)
- [Diffusion Studio GitHub](https://github.com/diffusionstudio/core)
- [Diffusion Studio Docs](https://docs.diffusion.studio/learn)
- [animation-timeline-js GitHub](https://github.com/ievgennaida/animation-timeline-control)
- [animation-timeline-js npm](https://www.npmjs.com/package/animation-timeline-js)
- [wavesurfer.js](https://wavesurfer.xyz/)
- [LosslessCut GitHub](https://github.com/mifi/lossless-cut)
- [LosslessCut Smart Cut Discussion](https://github.com/mifi/lossless-cut/issues/126)
- [Appending Videos with MediaSource Buffers](https://joshuatz.com/posts/2020/appending-videos-in-javascript-with-mediasource-buffers/)
- [Non-Linear Video Editor with WASM - W3C Workshop](https://www.w3.org/2021/03/media-production-workshop/talks/junyue-cao-non-linear-video-editor.html)
- [Building Browser Video Editor with FFmpeg WASM](https://abhikhatri.com/blog/browser-video-editor-ffmpeg-wasm)
- [FFmpeg.wasm Video Trimming App - Cloudinary](https://cloudinary.com/blog/guest_post/create-a-video-trimming-app-using-ffmpeg-wasm/)
- [JavaScript Video Editing Guide - IMG.LY](https://img.ly/blog/javascript-video-editing-guide/)
- [Remotion Docs](https://www.remotion.dev/docs/the-fundamentals)
- [React Video Editor](https://www.reactvideoeditor.com/features/timeline)
- [Fast Playback with Preload - web.dev](https://web.dev/fast-playback-with-preload/)
