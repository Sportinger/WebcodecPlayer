# Browser-Based NLE Architecture (Without WebCodecs)

> **Goal**: What is the simplest, most practical architecture for building a non-linear video editor that runs entirely in the browser, using proven web APIs instead of WebCodecs?

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Rendering Approaches Compared](#2-rendering-approaches-compared)
3. [Recommended Rendering Pipeline](#3-recommended-rendering-pipeline)
4. [State Management](#4-state-management)
5. [Audio Handling](#5-audio-handling)
6. [Timeline & Playback Engine](#6-timeline--playback-engine)
7. [File Handling & Storage](#7-file-handling--storage)
8. [Export Pipeline](#8-export-pipeline)
9. [Worker Architecture](#9-worker-architecture)
10. [Mobile & Cross-Browser Considerations](#10-mobile--cross-browser-considerations)
11. [Open-Source Browser NLE Projects](#11-open-source-browser-nle-projects)
12. [Commercial Browser NLEs](#12-commercial-browser-nles)
13. [Recommended Tech Stack](#13-recommended-tech-stack)
14. [The Simplest Architecture That Works](#14-the-simplest-architecture-that-works)
15. [Sources](#15-sources)

---

## 1. Architecture Overview

### The Core Problem

A browser NLE must solve four hard problems simultaneously:
1. **Preview**: Composite multiple video/audio/text/image layers in real-time
2. **Interact**: Let users drag, trim, split, reorder clips on a timeline
3. **Manage**: Track all state changes with undo/redo
4. **Export**: Produce a final video file from the composition

### High-Level Architecture

```
 ┌──────────────────────────────────────────────────────────────┐
 │                        UI Layer                              │
 │  ┌─────────────┐  ┌──────────────┐  ┌────────────────────┐  │
 │  │   Preview    │  │   Timeline   │  │   Inspector /      │  │
 │  │   Canvas     │  │   (tracks,   │  │   Properties       │  │
 │  │              │  │    clips)    │  │   Panel             │  │
 │  └──────┬───────┘  └──────┬───────┘  └────────┬───────────┘  │
 │         │                 │                    │              │
 ├─────────┴─────────────────┴────────────────────┴──────────────┤
 │                     State Management                          │
 │         (Zustand / Redux + Undo/Redo middleware)              │
 │                                                               │
 │  ┌─────────────────────────────────────────────────────────┐  │
 │  │  Project State: tracks[], clips[], effects[], markers[] │  │
 │  │  Playback State: currentTime, isPlaying, zoom, scroll   │  │
 │  │  UI State: selection, tool, panel visibility             │  │
 │  └─────────────────────────────────────────────────────────┘  │
 ├───────────────────────────────────────────────────────────────┤
 │                     Engine Layer                              │
 │  ┌────────────┐  ┌────────────┐  ┌─────────────────────┐     │
 │  │  Playback   │  │  Rendering │  │  Audio Engine       │     │
 │  │  Clock      │  │  Pipeline  │  │  (Web Audio API)    │     │
 │  │  (rAF +     │  │  (Canvas / │  │                     │     │
 │  │   rVFC)     │  │   WebGL)   │  │                     │     │
 │  └────────────┘  └────────────┘  └─────────────────────┘     │
 ├───────────────────────────────────────────────────────────────┤
 │                   Storage / I/O Layer                         │
 │  ┌────────────┐  ┌────────────┐  ┌─────────────────────┐     │
 │  │  OPFS /     │  │  File      │  │  Export Worker      │     │
 │  │  IndexedDB  │  │  System    │  │  (FFmpeg.wasm /     │     │
 │  │             │  │  Access    │  │   MediaRecorder)    │     │
 │  └────────────┘  └────────────┘  └─────────────────────┘     │
 └───────────────────────────────────────────────────────────────┘
```

---

## 2. Rendering Approaches Compared

### Option A: `<video>` Elements + CSS Compositing

**How it works**: Multiple `<video>` elements positioned/transformed with CSS, using the browser's own compositor for GPU acceleration.

```
┌─────────────────────────────┐
│  Container (position:relative)  │
│  ┌─────────────────────────┐│
│  │ <video> layer 0 (base)  ││
│  ├─────────────────────────┤│
│  │ <video> layer 1 (PiP)   ││  CSS: position:absolute,
│  ├─────────────────────────┤│       transform, opacity,
│  │ <div> text overlay       ││       mix-blend-mode
│  ├─────────────────────────┤│
│  │ <canvas> graphics        ││
│  └─────────────────────────┘│
└─────────────────────────────┘
```

| Pros | Cons |
|------|------|
| Zero rendering code needed | No pixel-level compositing control |
| Browser handles GPU compositing | Can't apply custom shaders/filters |
| Native playback controls work | Synchronizing multiple videos is hard |
| Extremely simple to implement | iOS limits to ONE video at a time |
| Hardware-decoded video | Can't capture composite for export |
| CSS transforms are GPU-accelerated | No frame-accurate scrubbing |

**Verdict**: Good for simple overlays and quick prototypes. Falls apart for real compositing, multi-track, or export.

---

### Option B: Canvas 2D Compositing

**How it works**: Hidden `<video>` elements feed frames to a single `<canvas>` via `drawImage()`, composited per-frame with `requestAnimationFrame` or `requestVideoFrameCallback`.

```
 Hidden <video> elements (decode only)
     │          │           │
     ▼          ▼           ▼
 drawImage  drawImage   drawImage
     │          │           │
     ▼          ▼           ▼
 ┌──────────────────────────────┐
 │     Single <canvas> output    │
 │   (globalCompositeOperation,  │
 │    globalAlpha, transforms)   │
 └──────────────────────────────┘
```

| Pros | Cons |
|------|------|
| Full pixel control | CPU-bound compositing (no shaders) |
| Simple API (drawImage, fillText) | Performance drops with many layers |
| Can capture via captureStream() | No custom blend modes beyond built-in |
| Works in all browsers | globalCompositeOperation is limited |
| Good enough for 2-4 layers at 1080p | Color space handling is basic |

**Verdict**: The practical sweet spot for most browser NLEs. Simple, debuggable, exportable. This is what most open-source projects actually use.

---

### Option C: WebGL Compositing

**How it works**: Video frames uploaded as textures, composited with custom fragment shaders. Libraries like BBC VideoContext provide a graph-based pipeline.

```
 Hidden <video> elements
     │          │           │
     ▼          ▼           ▼
 gl.texImage2D (upload as texture)
     │          │           │
     ▼          ▼           ▼
 ┌──────────────────────────────┐
 │    WebGL Shader Pipeline      │
 │  ┌─────────┐  ┌──────────┐  │
 │  │ Effect   │  │ Composite│  │
 │  │ Shaders  │→ │ Shader   │  │
 │  │ (blur,   │  │ (alpha,  │  │
 │  │  color)  │  │  blend)  │  │
 │  └─────────┘  └──────────┘  │
 │           Final framebuffer   │
 └──────────────────────────────┘
```

| Pros | Cons |
|------|------|
| GPU-accelerated compositing | Significantly more complex code |
| Custom shaders (blur, chroma key) | WebGL context uses 5-10x more memory |
| Handles many layers efficiently | Shader debugging is painful |
| Professional-grade effects | Video texture upload can bottleneck |
| Used by BBC VideoContext, Rendley | Inconsistent across GPU/OS/browser |

**Verdict**: Necessary for effects-heavy editors (chroma key, color grading, transitions). Overkill if you just need cut/trim/overlay.

---

### Option D: Media Source Extensions (MSE)

**How it works**: JavaScript constructs a MediaSource, appends video segments to SourceBuffers, and the `<video>` element plays the assembled stream.

| Pros | Cons |
|------|------|
| Native video element playback | Must re-encode/remux segments |
| Hardware-decoded, efficient | Complex buffer management |
| Good for streaming/adaptive | Seeking to unbuffered ranges pauses |
| Mature, widely supported | Not supported on iOS (iPhone) |

**Verdict**: MSE is designed for streaming, not editing. Useful as a playback optimization (pre-assembled preview), but not a general compositing solution.

---

### Option E: Hybrid (Recommended)

**How it works**: Combine approaches based on the task:

| Task | Best Approach |
|------|---------------|
| Preview playback | Hidden `<video>` + Canvas 2D `drawImage` |
| Text overlays | Canvas 2D `fillText` / `drawImage` of pre-rendered text |
| Transitions/effects | WebGL shaders (if needed) OR Canvas 2D filters |
| Thumbnails/waveforms | OffscreenCanvas in Web Worker |
| Export | Canvas `captureStream()` + MediaRecorder, or FFmpeg.wasm |
| Audio | Web Audio API graph (independent of video rendering) |

---

## 3. Recommended Rendering Pipeline

### The Practical Composite Loop

```javascript
// Core rendering loop - runs at display refresh rate
function renderFrame(timestamp) {
  const currentTime = playbackClock.getCurrentTime();

  // 1. Clear canvas
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // 2. For each track (bottom to top = painter's algorithm)
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (!clip.isActiveAt(currentTime)) continue;

      const clipTime = currentTime - clip.startTime + clip.inPoint;

      switch (clip.type) {
        case 'video':
          // Hidden <video> element, seeked to clipTime
          ctx.globalAlpha = clip.opacity;
          ctx.drawImage(clip.videoElement,
            clip.x, clip.y, clip.width, clip.height);
          break;

        case 'image':
          ctx.drawImage(clip.imageElement,
            clip.x, clip.y, clip.width, clip.height);
          break;

        case 'text':
          ctx.font = clip.font;
          ctx.fillStyle = clip.color;
          ctx.fillText(clip.text, clip.x, clip.y);
          break;
      }

      ctx.globalAlpha = 1.0;
    }
  }

  // 3. Schedule next frame
  if (isPlaying) {
    requestAnimationFrame(renderFrame);
  }
}
```

### Using requestVideoFrameCallback for Frame Accuracy

`requestVideoFrameCallback` (rVFC) fires when a new video frame is actually sent to the compositor, providing much better synchronization than `requestAnimationFrame`:

```javascript
// Per-video synchronization
videoElement.requestVideoFrameCallback((now, metadata) => {
  // metadata.mediaTime = exact video time of this frame
  // metadata.presentedFrames = frame counter
  // Use this to sync canvas drawing to actual video frames
  drawVideoToCanvas(videoElement, metadata.mediaTime);
  videoElement.requestVideoFrameCallback(callback); // re-register
});
```

**Key difference**: `requestAnimationFrame` targets display refresh (60Hz). `requestVideoFrameCallback` targets the video's actual frame rate, which matters for 24fps or 30fps content.

### Performance Targets

| Metric | Target | Reality |
|--------|--------|---------|
| Composite latency | < 16ms (60fps) | 2-4 layers at 1080p achievable |
| Seek response | < 100ms | Depends on video codec/keyframes |
| Timeline scrub | < 50ms per frame | Requires thumbnail cache |
| Memory per video | ~50-100MB decoded | Browser manages decode buffer |

---

## 4. State Management

### Project Data Model

The project state is the single source of truth. Every UI component reads from it; every user action dispatches a change to it.

```typescript
interface Project {
  id: string;
  name: string;
  resolution: { width: number; height: number };
  frameRate: number;
  duration: number;  // computed from tracks

  tracks: Track[];
  assets: Asset[];   // media files referenced by clips
}

interface Track {
  id: string;
  type: 'video' | 'audio' | 'text' | 'image';
  clips: Clip[];
  muted: boolean;
  locked: boolean;
  visible: boolean;
}

interface Clip {
  id: string;
  trackId: string;
  assetId: string;          // reference to source media

  // Timeline position
  startTime: number;        // where clip starts on timeline
  duration: number;         // how long it appears

  // Source trim
  inPoint: number;          // trim start within source
  outPoint: number;         // trim end within source

  // Transform
  x: number; y: number;
  width: number; height: number;
  rotation: number;
  opacity: number;

  // Effects
  effects: Effect[];

  // Text-specific
  text?: string;
  font?: string;
  color?: string;
}

interface Asset {
  id: string;
  name: string;
  type: 'video' | 'audio' | 'image';
  fileHandle?: FileSystemFileHandle;  // File System Access API
  blobUrl?: string;                   // fallback
  duration?: number;
  width?: number;
  height?: number;
  thumbnails?: ImageBitmap[];         // pre-generated
  waveform?: Float32Array;            // pre-generated
}
```

### State Management: Zustand + Zundo

Modern browser NLEs (OpenCut, FreeCut) have converged on **Zustand** over Redux for state management. It is simpler, has less boilerplate, and pairs naturally with React.

```
┌──────────────────────────────────────────┐
│              Zustand Store               │
│                                          │
│  ┌──────────┐  ┌───────────────────────┐ │
│  │ Project  │  │  Playback State       │ │
│  │ State    │  │  - currentTime        │ │
│  │ (tracks, │  │  - isPlaying          │ │
│  │  clips,  │  │  - playbackRate       │ │
│  │  assets) │  │                       │ │
│  └────┬─────┘  └───────────────────────┘ │
│       │                                  │
│  ┌────┴──────────────────────────────┐   │
│  │  Zundo Middleware (undo/redo)     │   │
│  │  - Tracks history of project      │   │
│  │    state changes                  │   │
│  │  - < 700 bytes                    │   │
│  │  - Configurable depth             │   │
│  └───────────────────────────────────┘   │
└──────────────────────────────────────────┘
```

**Why Zustand over Redux?**
- No action creators, reducers, or provider boilerplate
- Works outside React (useful for engine/worker code)
- Zundo undo/redo middleware is < 700 bytes
- Used by FreeCut, OpenCut, and other production NLEs
- Selective subscriptions prevent unnecessary re-renders

**Key pattern**: Separate project state (undoable) from playback state (not undoable). You don't want every frame tick creating an undo entry.

### Alternative: Zustand-Travel

For editors that need fine-grained undo with JSON patches (more memory-efficient than full snapshots), `zustand-travel` provides structural sharing:

```
Action → Compute JSON Patch → Store patch (tiny)
Undo   → Apply inverse patch → Restore state
```

---

## 5. Audio Handling

### Web Audio API Architecture

```
┌─────────────────────────────────────────────────────┐
│                  AudioContext                         │
│                                                      │
│  ┌──────────┐   ┌──────────┐   ┌──────────┐        │
│  │ Audio    │   │ Audio    │   │ Audio    │        │
│  │ Track 1  │   │ Track 2  │   │ Track 3  │        │
│  │          │   │          │   │          │        │
│  │ source → │   │ source → │   │ source → │        │
│  │ gain   → │   │ gain   → │   │ gain   → │        │
│  │ panner   │   │ panner   │   │ panner   │        │
│  └────┬─────┘   └────┬─────┘   └────┬─────┘        │
│       │              │              │               │
│       └──────────────┼──────────────┘               │
│                      ▼                               │
│              ┌───────────────┐                       │
│              │  Master Gain  │                       │
│              │     Node      │                       │
│              └───────┬───────┘                       │
│                      ▼                               │
│              ┌───────────────┐                       │
│              │ AnalyserNode  │ ← for meters/waveform │
│              └───────┬───────┘                       │
│                      ▼                               │
│              ┌───────────────┐                       │
│              │  Destination  │                       │
│              └───────────────┘                       │
└─────────────────────────────────────────────────────┘
```

### Audio as Timing Master

The most reliable approach is to use `audioContext.currentTime` as the master clock. Video frames are then selected based on the audio position, not the other way around.

```javascript
class PlaybackClock {
  constructor(audioContext) {
    this.audioCtx = audioContext;
    this.startOffset = 0;        // timeline position when play started
    this.audioStartTime = 0;     // audioContext.currentTime when play started
  }

  play(fromTime) {
    this.startOffset = fromTime;
    this.audioStartTime = this.audioCtx.currentTime;
  }

  getCurrentTime() {
    return this.startOffset +
      (this.audioCtx.currentTime - this.audioStartTime);
  }
}
```

### Waveform Generation

Kapwing's approach is proven: use `OfflineAudioContext` to decode audio offline, then downsample to ~200Hz for waveform display.

```javascript
async function generateWaveform(audioBuffer, samplesPerSecond = 200) {
  const rawData = audioBuffer.getChannelData(0);
  const blockSize = Math.floor(audioBuffer.sampleRate / samplesPerSecond);
  const waveform = new Float32Array(
    Math.ceil(rawData.length / blockSize)
  );

  for (let i = 0; i < waveform.length; i++) {
    const start = i * blockSize;
    let sum = 0;
    for (let j = start; j < start + blockSize && j < rawData.length; j++) {
      sum += Math.abs(rawData[j]);
    }
    waveform[i] = sum / blockSize;
  }

  return waveform;  // Draw this on a <canvas> in the timeline
}
```

### Key Libraries

| Library | Purpose | Notes |
|---------|---------|-------|
| **wavesurfer.js** | Waveform display + playback | Most popular, Canvas-based |
| **waveform-playlist** | Multi-track audio editor | Inspired by Audacity, React + Tone.js |
| **Tone.js** | Audio effects/synthesis | 20+ built-in effects, AudioWorklet |
| **BBC waveform-data.js** | Waveform data manipulation | Used by BBC's peaks.js |

---

## 6. Timeline & Playback Engine

### Timeline Data Flow

```
User Interaction (drag, trim, split)
         │
         ▼
┌─────────────────┐
│  Action Creator  │  e.g., moveClip(clipId, newStart)
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  State Update    │  Zustand store updates tracks/clips
│  + Undo snapshot │  Zundo captures previous state
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  React Re-render │  Timeline UI re-renders affected tracks
│  (selective)     │  Preview canvas redraws current frame
└─────────────────┘
```

### Timeline UI: Canvas vs DOM

**Canvas-based timeline** (used by DesignCombo, most commercial editors):
- Better performance with hundreds of clips
- Custom rendering of waveforms, thumbnails
- Must implement own hit-testing, scrolling, zooming
- More code, more control

**DOM-based timeline** (used by some simpler editors):
- Easier to build (divs with CSS widths)
- Native drag-and-drop
- Performance degrades with many clips
- CSS handles scroll/zoom naturally

**Recommendation**: Start with DOM for rapid prototyping, migrate the timeline to Canvas when you hit performance limits (typically 50+ clips or when rendering waveforms).

### Thumbnail Generation

Pre-generate thumbnails for the timeline using a hidden `<video>` element:

```javascript
async function generateThumbnails(videoUrl, interval = 1.0) {
  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  await new Promise(r => video.addEventListener('loadedmetadata', r));

  const canvas = new OffscreenCanvas(160, 90);  // thumbnail size
  const ctx = canvas.getContext('2d');
  const thumbnails = [];

  for (let t = 0; t < video.duration; t += interval) {
    video.currentTime = t;
    await new Promise(r => video.addEventListener('seeked', r, { once: true }));
    ctx.drawImage(video, 0, 0, 160, 90);
    const bitmap = await createImageBitmap(canvas);
    thumbnails.push({ time: t, bitmap });
  }

  return thumbnails;
}
```

### Playback Synchronization Strategy

The hardest part of a browser NLE is keeping multiple `<video>` elements in sync. Strategies:

1. **Single master clock** (recommended): Use `audioContext.currentTime` or `performance.now()` as the reference. On each rAF, compute the target time. Seek any video that has drifted > 1 frame.

2. **Tolerance-based sync**: Accept that videos will be 1-2 frames out of sync. For most social media content, this is imperceptible.

3. **Pre-render to canvas**: For perfectly synchronized playback, pause all videos, seek to target frame, wait for `seeked` events, draw all to canvas, advance. This gives frame accuracy but stutters on slow hardware.

---

## 7. File Handling & Storage

### Storage Architecture

```
┌─────────────────────────────────────────────────────┐
│                  Browser Storage                     │
│                                                      │
│  ┌─────────────────────┐  ┌──────────────────────┐  │
│  │  OPFS               │  │  IndexedDB           │  │
│  │  (Origin Private    │  │                      │  │
│  │   File System)      │  │  - Project metadata  │  │
│  │                     │  │  - Clip definitions  │  │
│  │  - Video files      │  │  - Effect params     │  │
│  │  - Audio files      │  │  - Thumbnail cache   │  │
│  │  - Image assets     │  │  - Waveform data     │  │
│  │  - Export output     │  │  - User preferences  │  │
│  │                     │  │                      │  │
│  │  WHY: 2-7x faster   │  │  WHY: Structured     │  │
│  │  than IDB for large │  │  queries, indexing   │  │
│  │  binary files       │  │                      │  │
│  └─────────────────────┘  └──────────────────────┘  │
│                                                      │
│  ┌─────────────────────────────────────────────────┐ │
│  │  File System Access API (optional, Chrome-only) │ │
│  │  - Direct read/write to user's local files      │ │
│  │  - No copy needed = instant "import"            │ │
│  │  - Drag-and-drop returns FileSystemFileHandle   │ │
│  └─────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────┘
```

### Storage Recommendations

| Data Type | Storage | Rationale |
|-----------|---------|-----------|
| Video/audio files | OPFS | 2-7x faster than IDB for large binaries |
| Project state | IndexedDB | Structured, queryable, small |
| Thumbnails | IndexedDB or OPFS | Depends on volume |
| Waveform data | IndexedDB | Small Float32Arrays |
| User preferences | localStorage | Tiny, synchronous reads OK |
| Temporary export | OPFS | Large output files |

### Import Flow

```
User drags file  ──or──  File picker
      │                       │
      ▼                       ▼
  DataTransferItem     showOpenFilePicker()
  .getAsFileSystemHandle()    │
      │                       │
      ▼                       ▼
  FileSystemFileHandle (if supported)
  ──or── File object (fallback)
      │
      ▼
  Copy to OPFS (for persistence)
  ──and──
  Create object URL for <video> src
      │
      ▼
  Generate thumbnails + waveform (in Worker)
      │
      ▼
  Store asset metadata in IndexedDB
```

### Kapwing's Lesson: Cache Locally

Kapwing stores media in IndexedDB and serves 90%+ of media requests from local cache. They also maintain an in-memory `idbCache` data structure to minimize IndexedDB lookups, since RAM access is faster than IDB queries.

---

## 8. Export Pipeline

### Option 1: MediaRecorder + Canvas captureStream()

The simplest export path. Plays the composition in real-time and records the canvas output.

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Playback    │ ──▶ │  Canvas      │ ──▶ │ MediaRecorder│
│  Engine      │     │  Composite   │     │              │
│  (real-time) │     │  (rAF loop)  │     │  VP8/VP9     │
└──────────────┘     └──────┬───────┘     │  WebM output │
                            │             └──────────────┘
                     captureStream()
```

| Pros | Cons |
|------|------|
| Simple, ~20 lines of code | Real-time only (5 min video = 5 min export) |
| No extra libraries | WebM output (not MP4 natively) |
| Streams to a Blob | Quality limited by real-time performance |
| Works in all Chromium browsers | Drops frames if tab is backgrounded |
| | No MP4 in Chrome/Safari (WebM only) |
| | Resolution limits on mobile |

### Option 2: FFmpeg.wasm

Full FFmpeg compiled to WebAssembly. Runs in a Web Worker.

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Project     │ ──▶ │  FFmpeg.wasm │ ──▶ │  MP4 / WebM  │
│  Definition  │     │  (Worker)    │     │  output file │
│              │     │              │     │              │
│  + source    │     │  Trim, concat│     │  Download or │
│    files     │     │  filter,     │     │  share       │
│              │     │  encode      │     │              │
└──────────────┘     └──────────────┘     └──────────────┘
```

| Pros | Cons |
|------|------|
| Full FFmpeg capabilities | 3-10x slower than native FFmpeg |
| MP4, MOV, WebM, GIF output | ~25MB WASM download |
| Filters, transitions, text | Memory-intensive for long videos |
| Runs in Worker (non-blocking) | SharedArrayBuffer requires COOP/COEP headers |
| No server needed | Complex filter graph syntax |

### Option 3: Hybrid (Recommended)

```
Quick preview export  →  MediaRecorder (fast, lower quality)
Final export          →  FFmpeg.wasm (slower, full quality MP4)
```

### Export Performance Expectations

| Approach | 1 min 1080p video | Format |
|----------|-------------------|--------|
| MediaRecorder | ~1 min (real-time) | WebM |
| FFmpeg.wasm | ~3-10 min | MP4 |
| Server-side FFmpeg | ~10-30 sec | Any |

---

## 9. Worker Architecture

### What to Offload to Workers

```
┌──────────────────────────────────────────────────────┐
│  Main Thread                                          │
│  - UI rendering (React/DOM)                           │
│  - Canvas composite (rAF loop)                        │
│  - User interaction handling                          │
│  - State management (Zustand)                         │
│  - Web Audio API (must be main thread for some ops)   │
└──────────────┬───────────────────────────────────────┘
               │ postMessage / transferable objects
               ▼
┌──────────────────────────────────────────────────────┐
│  Worker 1: Thumbnail Generator                        │
│  - Receives video file references                     │
│  - Uses OffscreenCanvas to extract frames             │
│  - Returns ImageBitmap array (transferable)           │
│                                                       │
│  Worker 2: Waveform Generator                         │
│  - Decodes audio via OfflineAudioContext               │
│  - Computes amplitude data                            │
│  - Returns Float32Array (transferable)                │
│                                                       │
│  Worker 3: Export Worker                               │
│  - Runs FFmpeg.wasm                                   │
│  - Reports progress via postMessage                   │
│  - Returns Blob when complete                         │
│                                                       │
│  Worker 4: Auto-save Worker                           │
│  - Serializes project state                           │
│  - Writes to IndexedDB / OPFS                         │
│  - Debounced, non-blocking                            │
└──────────────────────────────────────────────────────┘
```

### OffscreenCanvas for Worker Rendering

OffscreenCanvas enables canvas rendering in Web Workers, keeping the main thread free for UI:

- Performance improvement: ~4x faster in workers (0.20ms vs 0.80ms per operation in benchmarks)
- Continues rendering even when tab is backgrounded
- Supported in all modern browsers (Chrome 69+, Firefox 105+, Safari 16.4+)

### Transferable Objects

Always use transferable objects when passing large data between threads:

```javascript
// Instead of copying (slow):
worker.postMessage({ pixels: imageData });

// Transfer ownership (instant):
worker.postMessage({ pixels: imageData }, [imageData.buffer]);

// ImageBitmap is also transferable:
const bitmap = await createImageBitmap(canvas);
worker.postMessage({ thumb: bitmap }, [bitmap]);
```

---

## 10. Mobile & Cross-Browser Considerations

### iOS Safari Limitations (Critical)

| Limitation | Impact | Workaround |
|-----------|--------|------------|
| **One video at a time** | Cannot play multiple `<video>` elements simultaneously | Pre-composite to single stream, or use frame-by-frame canvas rendering |
| **No autoplay without user gesture** | Can't auto-start preview | Require tap-to-play |
| **No playbackRate manipulation** | Can't speed up/slow down | Use Web Audio API for audio speed, manual frame stepping for video |
| **No MSE on iPhone** | Cannot use Media Source Extensions | Fall back to regular `<video>` src |
| **WebKit-only engine** | All iOS browsers behave like Safari | Test exclusively in Safari |
| **Memory pressure** | Aggressive tab eviction with large media | Keep decoded frame count low |

### Browser Support Matrix

| Feature | Chrome | Firefox | Safari | Edge |
|---------|--------|---------|--------|------|
| Canvas 2D | Full | Full | Full | Full |
| WebGL 2 | Full | Full | Full | Full |
| Web Audio API | Full | Full | Full | Full |
| OffscreenCanvas | Full | Full | 16.4+ | Full |
| OPFS | Full | Partial | Full | Full |
| File System Access | Full | No | No | Full |
| MediaRecorder | Full | Full | 14.6+ | Full |
| requestVideoFrameCallback | Full | Partial | 15.4+ | Full |
| SharedArrayBuffer | Full* | Full* | Full* | Full* |

\* Requires COOP/COEP headers

### Mobile Performance Guidelines

1. **Limit canvas resolution**: Use CSS to display larger, but render at device-appropriate resolution
2. **Reduce concurrent videos**: Max 1-2 on mobile
3. **Smaller thumbnails**: 80x45 instead of 160x90
4. **Lazy-load waveforms**: Only generate for visible timeline region
5. **Debounce timeline scrubbing**: Don't seek on every pixel of drag
6. **Use `will-change: transform`** sparingly: Too many promoted layers crash mobile browsers

---

## 11. Open-Source Browser NLE Projects

### Tier 1: Production-Ready Frameworks

| Project | Tech Stack | Architecture | Stars | Notes |
|---------|-----------|--------------|-------|-------|
| **[Remotion](https://github.com/remotion-dev/remotion)** | React, TypeScript | Deterministic React rendering. Each frame is a React component render at a specific time. "Lies to the browser about time." | 21k+ | Best for programmatic video. Not a traditional NLE UI. |
| **[Rendley SDK](https://docs.rendley.com/)** | TypeScript, Web Components | WebGL for rendering, WebCodecs for encode/decode, FFmpeg.wasm fallback. Runs on 7-year-old Android. | - | Commercial SDK, open-source. Most polished. |
| **[Diffusion Studio Core](https://github.com/diffusionstudio/core)** | TypeScript | Pixi.js-inspired architecture. Canvas 2D + WebCodecs. Declarative timeline. | 3k+ | Good for building NLE engines on top of. |
| **[DesignCombo](https://github.com/designcombo/react-video-editor)** | React, Remotion, TypeScript | Canvas-based timeline system with Remotion for rendering. CapCut/Canva clone. | 5k+ | Most complete open-source NLE UI. |

### Tier 2: Functional Open-Source NLEs

| Project | Tech Stack | Architecture | Notes |
|---------|-----------|--------------|-------|
| **[OmniClip](https://github.com/omni-media/omniclip)** | TypeScript, @benev/slate | Unidirectional data flow (Actions -> State -> Controllers -> Views). WebGL preview, WebCodecs encode. | Privacy-first, 4K capable. |
| **[OpenCut](https://opencut.dev/)** | Next.js, TypeScript, Zustand | Dual-layer storage (OPFS + IndexedDB). Docker dev environment. 27k+ GitHub stars. | CapCut alternative. Privacy-first. |
| **[FreeCut](https://github.com/walterlow/freecut)** | React, Zustand + Zundo | Multi-track timeline with undo/redo. Keyframe animations. | Good reference for state management. |
| **[OpenReel Video](https://github.com/Augani/openreel-video)** | Browser-native | 100% browser-based, no watermarks. | Simpler feature set. |
| **[Framecrafter](https://github.com/framecrafter/framecrafter)** | TypeScript | Plugin-based extensible architecture. Designed to avoid WASM performance tradeoffs. | Early stage. |

### Tier 3: Libraries & Engines (Not Full NLEs)

| Project | Purpose | Architecture |
|---------|---------|--------------|
| **[BBC VideoContext](https://github.com/bbc/VideoContext)** | WebGL video compositing | Graph-based node pipeline inspired by Web Audio API. Effect/Compositing/Transition nodes with GLSL shaders. |
| **[Etro.js](https://github.com/etro-js/etro)** | Video editing framework | Layer-based, GLSL effects, keyframe animation support. Canvas rendering. |
| **[waveform-playlist](https://github.com/naomiaro/waveform-playlist)** | Multi-track audio editor | React + Tone.js, canvas waveform rendering. Audacity-inspired. |
| **[wavesurfer.js](https://wavesurfer.xyz/)** | Audio waveform display | Canvas-based, spectrogram support, plugin architecture. |
| **[Twick](https://github.com/ncounterspecialist/twick)** | React video editor SDK | Timeline editor, AI captions, MP4 export. Open-source. |

### Architecture Patterns Across Projects

The most successful open-source browser NLEs share these patterns:

1. **TypeScript throughout** (strict mode, no `any`)
2. **Unidirectional data flow** (actions -> state -> view)
3. **Zustand for state** (not Redux)
4. **Canvas for timeline rendering** (not DOM elements for clips)
5. **OPFS for media storage** (not IndexedDB for large files)
6. **Web Workers for heavy computation** (thumbnails, waveforms, export)
7. **WebGL for preview** when effects are needed, **Canvas 2D** otherwise

---

## 12. Commercial Browser NLEs

### Architecture Analysis

#### Kapwing
- **Key insight**: 90%+ of media served from IndexedDB local cache
- **Audio waveforms**: OfflineAudioContext + downsample to 200Hz
- **Storage**: IndexedDB with in-memory cache layer (`idbCache`)
- **Future direction**: WebGL for performance + extended functionality
- **Source**: [web.dev case study](https://web.dev/case-studies/kapwing)

#### Clipchamp (Microsoft)
- **Architecture**: Full client-side processing pipeline
- **Core tech**: FFmpeg compiled to WebAssembly + WebCodecs codec plugins
- **Key innovation**: WebCodecs API wrapped as FFmpeg codec stubs that call JS→WebCodecs lifecycle
- **Benefit**: Hardware-accelerated encoding on low-spec Chromebooks
- **Source**: [W3C Workshop talk](https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html)

#### CapCut Web (ByteDance)
- **Architecture**: C++ editing engine compiled to WASM via Emscripten
- **Key tech**: WASM SIMD for ~300% performance boost, WebCodecs for decode
- **Scale**: 1M+ video/graphic templates ported to web
- **Result**: 83% improvement in SEO traffic after web launch
- **Source**: [web.dev case study](https://web.dev/case-studies/capcut)

#### VEED.io
- **Architecture**: Cloud-based, browser UI
- **Processing**: Mix of client-side and server-side
- **AI integration**: Deep-learning STT models (98% accuracy)
- **Limitation**: Slower with longer videos and many layers

#### img.ly (CreativeEditor SDK / CE.SDK)
- **Architecture**: Two-layer: CreativeEngine (headless rendering) + CreativeEditor UI
- **Framework support**: React, Angular, Vue, Svelte, and mobile (React Native, Flutter)
- **Video**: Relies on WebCodecs (Chromium-only for video editing mode)

### Lesson from Commercial NLEs

```
Simple editors (VEED)     → Server-side processing, browser is thin client
Mid-range (Kapwing)       → Client-heavy with IndexedDB caching, progressive
                            enhancement with WebGL/WebCodecs
Full NLEs (CapCut, Clipchamp) → C++/WASM engine, WebCodecs for HW acceleration
```

For a practical indie project, the Kapwing approach is the right target: client-side first, progressive enhancement, caching everywhere.

---

## 13. Recommended Tech Stack

### For a Practical, Buildable Browser NLE

```
┌─────────────────────────────────────────────────────────┐
│  RECOMMENDED TECH STACK                                  │
├─────────────────────────────────────────────────────────┤
│                                                          │
│  UI Framework:     React 18+ (or Vanilla if preferred)   │
│  State:            Zustand + Zundo (undo/redo)           │
│  Language:         TypeScript (strict)                    │
│  Build:            Vite                                   │
│                                                          │
│  Preview Render:   Canvas 2D (drawImage from <video>)    │
│                    + WebGL for effects (optional)         │
│                                                          │
│  Timeline UI:      Canvas-based (custom, or              │
│                    @designcombo/timeline)                 │
│                                                          │
│  Audio:            Web Audio API                         │
│  Waveforms:        wavesurfer.js or custom canvas        │
│                                                          │
│  Storage:          OPFS (media files)                    │
│                    IndexedDB (project data, thumbnails)   │
│                                                          │
│  File Import:      File System Access API                │
│                    + drag-and-drop fallback               │
│                                                          │
│  Export:           MediaRecorder (quick/preview)          │
│                    FFmpeg.wasm (final/quality)            │
│                                                          │
│  Workers:          Thumbnail gen, waveform gen,           │
│                    FFmpeg export, auto-save               │
│                                                          │
│  Styling:          Tailwind CSS                          │
│                                                          │
└─────────────────────────────────────────────────────────┘
```

### What NOT to Use

| Technology | Why Not |
|-----------|---------|
| Redux | Too much boilerplate for this use case |
| WebCodecs (initially) | Complex, Chromium-only, not needed for MVP |
| Server-side processing | Adds infrastructure cost and latency |
| React Native / Electron | Stick to browser-first for simplicity |
| Three.js | Overkill unless you need 3D compositing |
| MSE | Designed for streaming, not editing |

---

## 14. The Simplest Architecture That Works

### Phase 1: Minimum Viable NLE

Build this first. It covers 80% of use cases with 20% of the complexity.

```
┌─────────────────────────────────────────────────┐
│                    App Shell                     │
│                                                  │
│  ┌────────────────────────────────────────────┐  │
│  │  Preview Panel                              │  │
│  │  ┌──────────────────────────────────────┐   │  │
│  │  │  <canvas> (composition output)       │   │  │
│  │  │                                      │   │  │
│  │  │  ← draws from hidden <video>         │   │  │
│  │  │    elements via drawImage()          │   │  │
│  │  └──────────────────────────────────────┘   │  │
│  │  [Play] [Pause] [|<] [>|]                   │  │
│  └────────────────────────────────────────────┘  │
│                                                  │
│  ┌────────────────────────────────────────────┐  │
│  │  Timeline Panel                             │  │
│  │  ┌──────────────────────────────────────┐   │  │
│  │  │ V1 [==clip A==]    [==clip B==]      │   │  │
│  │  │ V2      [===clip C===]               │   │  │
│  │  │ A1 [~~~~~audio~~~~~]                 │   │  │
│  │  │    ▲ playhead                        │   │  │
│  │  └──────────────────────────────────────┘   │  │
│  └────────────────────────────────────────────┘  │
│                                                  │
│  ┌────────────────────────────────────────────┐  │
│  │  Media Bin          │  Inspector            │  │
│  │  [thumb] [thumb]    │  Clip properties      │  │
│  │  [thumb] [thumb]    │  - trim in/out        │  │
│  │  [+ Import]         │  - opacity, position  │  │
│  └────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────┘
```

### Phase 1 Feature Set

- Import video/audio/image files (drag-and-drop + file picker)
- 2-3 video tracks + 1-2 audio tracks
- Cut, trim, split, delete clips
- Drag clips to reorder / move between tracks
- Basic text overlay (position, font, color)
- Play/pause with audio sync
- Export via MediaRecorder (WebM)
- Undo/redo
- Auto-save to IndexedDB

### Phase 1 Technical Implementation

```
Hidden <video> per clip  ──▶  Canvas 2D drawImage  ──▶  Display
         │
Web Audio API per clip   ──▶  AudioContext          ──▶  Speakers
         │
Zustand store            ──▶  React UI              ──▶  Timeline + Inspector
         │
IndexedDB               ──▶  Project persistence
```

**Lines of code estimate**: ~3,000-5,000 for a functional MVP.

### Phase 2: Enhanced NLE

Add these based on user needs:

- WebGL rendering pipeline for effects (transitions, filters)
- FFmpeg.wasm export (MP4 output)
- OPFS storage for large files
- OffscreenCanvas worker for thumbnails
- Waveform visualization on timeline
- Keyframe animation for properties
- More text options (fonts, animations)

### Phase 3: Professional Features

- Multi-format import via FFmpeg.wasm demux
- Color grading (WebGL shaders)
- Chroma key / green screen
- Speed ramping
- Audio effects via Tone.js
- Collaboration via CRDT / WebSocket
- Template system

### The Architecture Mental Model

```
"The browser IS the video engine."

<video> elements = decoders (let the browser handle this)
Canvas 2D       = compositor (simple, fast enough)
Web Audio API   = audio mixer (professional quality)
Zustand         = project state (simple, undoable)
OPFS/IndexedDB  = file system (persistent, fast)
FFmpeg.wasm     = encoder (when you need MP4)
Web Workers     = background tasks (thumbnails, export)
```

The key insight: **don't re-implement what the browser already does well**. Use `<video>` for decoding (it's hardware-accelerated). Use Canvas for compositing (it's simple and sufficient). Use Web Audio for audio (it's professional-grade). Save WebGL/WebCodecs for when you actually need them.

---

## 15. Sources

### Case Studies & Technical Deep Dives
- [Kapwing: Powerful video editing for the web (web.dev)](https://web.dev/case-studies/kapwing)
- [CapCut boosts organic traffic by 83% with WebAssembly and WebCodecs (web.dev)](https://web.dev/case-studies/capcut)
- [Clipchamp's in-browser video editing pipeline with WebCodecs (W3C)](https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html)
- [A Non-linear Video Editor built with WebAssembly (W3C)](https://www.w3.org/2021/03/media-production-workshop/talks/junyue-cao-non-linear-video-editor.html)
- [Replit: We Built a Video Rendering Engine by Lying to the Browser About What Time It Is](https://blog.replit.com/browsers-dont-want-to-be-cameras)
- [OpenCut: Building a Privacy-First Video Editor (Medium)](https://tsjohnnychan.medium.com/opencut-building-a-privacy-first-video-editor-that-runs-entirely-in-your-browser-4065fa1bf8fa)
- [Building a video editor on the frontend: FFmpeg, WebCodecs, WebAssembly and React (DEV)](https://dev.to/danielfulop/building-a-video-editor-completely-on-the-frontend-ffmpeg-webcodecs-webassembly-and-react-1cfb)

### Open-Source Projects
- [Remotion - Make videos programmatically with React](https://github.com/remotion-dev/remotion)
- [DesignCombo React Video Editor](https://github.com/designcombo/react-video-editor)
- [OmniClip - Open source video editing web application](https://github.com/omni-media/omniclip)
- [OpenCut - Free Open Source Video Editor](https://opencut.dev/)
- [FreeCut - Browser-based video editor](https://github.com/walterlow/freecut)
- [Diffusion Studio Core](https://github.com/diffusionstudio/core)
- [BBC VideoContext - WebGL video composition API](https://github.com/bbc/VideoContext)
- [Etro.js - TypeScript video editing framework](https://github.com/etro-js/etro)
- [Rendley SDK Documentation](https://docs.rendley.com/)
- [Twick - React SDK for video editing](https://github.com/ncounterspecialist/twick)
- [Framecrafter](https://github.com/framecrafter/framecrafter)
- [OpenReel Video](https://github.com/Augani/openreel-video)

### Audio Tools
- [waveform-playlist - Multi-track Web Audio editor](https://github.com/naomiaro/waveform-playlist)
- [wavesurfer.js - Audio waveform visualization](https://wavesurfer.xyz/)
- [BBC waveform-data.js](https://github.com/bbc/waveform-data.js)

### Browser APIs & Documentation
- [Perform efficient per-video-frame operations (web.dev)](https://web.dev/articles/requestvideoframecallback-rvfc)
- [HTMLVideoElement.requestVideoFrameCallback (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
- [OffscreenCanvas: speed up canvas operations with a web worker (web.dev)](https://web.dev/articles/offscreen-canvas)
- [Manipulating video using canvas (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Manipulating_video_using_canvas)
- [File System Access API (Chrome Developers)](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)
- [Web Audio API Visualizations (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API/Visualizations_with_Web_Audio_API)
- [MediaStream Recording API (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/MediaStream_Recording_API)
- [Media Source Extensions (W3C)](https://www.w3.org/TR/media-source-2/)
- [Storage quotas and eviction criteria (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)

### Performance & Rendering
- [Canvas2D vs WebGL performance comparison](https://semisignal.com/a-look-at-2d-vs-webgl-canvas-performance/)
- [GPU Accelerated Compositing in Chrome](https://www.chromium.org/developers/design-documents/gpu-accelerated-compositing-in-chrome/)
- [CSS GPU Animation: Doing It Right (Smashing Magazine)](https://www.smashingmagazine.com/2016/12/gpu-animation-doing-it-right/)

### SDKs & Commercial Tools
- [img.ly CreativeEditor SDK](https://img.ly/docs/cesdk/)
- [Rendley SDK](https://rendley.com)
- [Creatomate: How to Build a Video Editor in JavaScript](https://creatomate.com/blog/how-to-build-a-video-editor-in-javascript)
- [IMG.LY: JavaScript Video Editing Guide](https://img.ly/blog/javascript-video-editing-guide/)

### FFmpeg.wasm & Export
- [FFmpeg.wasm on GitHub](https://github.com/ffmpegwasm/ffmpeg.wasm)
- [FFmpeg in the Browser: Technical Deep Dive (DojoClip)](https://dojoclip.com/en/blogs/render-lab/ffmpeg-webassembly-browser-video-editor)
- [Build a Video Editor with Next.js + FFmpeg.wasm](http://blog.brightcoding.dev/2026/01/09/build-a-viral-video-editor-in-your-browser-next-js-+-ffmpeg-wasm-complete-guide-2026)

### State Management
- [Zustand](https://github.com/pmndrs/zustand)
- [Zundo - undo/redo middleware for Zustand](https://github.com/charkour/zundo)
- [Zustand-travel - JSON patch-based undo/redo](https://github.com/mutativejs/zustand-travel)
