# Multi-Clip Playback from Same Video Source (Without WebCodecs)

Research into simpler HTML/JS approaches for playing multiple clips from the same video file in a browser-based NLE timeline editor.

---

## Table of Contents

1. [Approach Overview & Comparison](#approach-overview--comparison)
2. [Approach 1: Multiple `<video>` Elements (Same Source)](#approach-1-multiple-video-elements-same-source)
3. [Approach 2: Single `<video>` Element with Time-Range Scheduling](#approach-2-single-video-element-with-time-range-scheduling)
4. [Approach 3: MediaSource Extensions (MSE)](#approach-3-mediasource-extensions-mse)
5. [Approach 4: Blob URLs for Source Sharing](#approach-4-blob-urls-for-source-sharing)
6. [Approach 5: Canvas Compositing](#approach-5-canvas-compositing)
7. [Seamless Transitions Between Clips](#seamless-transitions-between-clips)
8. [Memory Management](#memory-management)
9. [Preloading Strategies](#preloading-strategies)
10. [TimeRanges API & Buffered Ranges](#timeranges-api--buffered-ranges)
11. [Frame Accuracy Considerations](#frame-accuracy-considerations)
12. [How Commercial Browser NLEs Handle This](#how-commercial-browser-nles-handle-this)
13. [Relevant Libraries](#relevant-libraries)
14. [Recommended Architecture](#recommended-architecture)
15. [Sources](#sources)

---

## Approach Overview & Comparison

| Approach | Complexity | Seamless? | Memory | Frame-Accurate? | Best For |
|---|---|---|---|---|---|
| Multiple `<video>` elements | Low | Good (with double-buffer) | High | No (keyframe only) | Simple timelines, few clips |
| Single `<video>` + seeking | Low | Poor (seek gaps) | Low | No | Preview/scrubbing only |
| MediaSource Extensions | High | Excellent | Medium | No (codec-dependent) | Streaming, long sequences |
| Blob URL + multiple elements | Low | Good | Medium | No | Offline-first, same as multi-element |
| Canvas compositing | Medium | Good | Medium-High | No | Effects, overlays, transitions |

**Bottom line:** For a practical browser NLE, the **double-buffered `<video>` element** approach (two elements swapping) combined with **canvas compositing** for the display layer is the most pragmatic solution. MSE is the most powerful but also most complex.

---

## Approach 1: Multiple `<video>` Elements (Same Source)

### How It Works

Create separate `<video>` elements for each clip on the timeline. Each element points to the same source URL. Pre-seek each element to its clip's start time. During playback, show/play the active clip and hide/pause the others.

### Browser Caching Behavior

- When multiple `<video>` elements reference the same URL, the browser's HTTP cache serves the file from cache for the second request onward (assuming standard caching headers).
- The **network fetch** is deduplicated, but each `<video>` element maintains its **own decoder instance** and **own buffered ranges** in memory.
- Chrome: Each video element with `preload="auto"` consumes roughly **30-80 MB** depending on resolution and codec. With `preload="metadata"`, this drops to a few MB (just headers + index).
- Firefox: Known to consume 30-80 MB per element with `preload="auto"`, slightly less for WebM vs MP4.

### Code Example

```javascript
class MultiElementClipPlayer {
  constructor(container, sourceUrl) {
    this.container = container;
    this.sourceUrl = sourceUrl;
    this.clips = []; // { startTime, endTime, videoEl }
  }

  addClip(startTime, endTime) {
    const video = document.createElement('video');
    video.src = this.sourceUrl;
    video.preload = 'metadata'; // Don't buffer entire file per element
    video.muted = true; // Allow autoplay
    video.style.position = 'absolute';
    video.style.top = '0';
    video.style.left = '0';
    video.style.display = 'none';

    this.container.appendChild(video);

    const clip = { startTime, endTime, videoEl: video, ready: false };

    // Wait for metadata, then seek to start
    video.addEventListener('loadedmetadata', () => {
      video.currentTime = startTime;
    });

    video.addEventListener('seeked', () => {
      clip.ready = true;
    });

    this.clips.push(clip);
    return clip;
  }

  async playSequence() {
    for (let i = 0; i < this.clips.length; i++) {
      const clip = this.clips[i];
      const nextClip = this.clips[i + 1];

      // Show current clip
      clip.videoEl.style.display = 'block';
      clip.videoEl.currentTime = clip.startTime;
      await clip.videoEl.play();

      // Pre-seek next clip while current plays
      if (nextClip) {
        nextClip.videoEl.currentTime = nextClip.startTime;
      }

      // Wait until clip reaches its end time
      await new Promise(resolve => {
        const checkTime = () => {
          if (clip.videoEl.currentTime >= clip.endTime) {
            clip.videoEl.pause();
            clip.videoEl.style.display = 'none';
            resolve();
          } else {
            requestAnimationFrame(checkTime);
          }
        };
        checkTime();
      });
    }
  }

  dispose() {
    for (const clip of this.clips) {
      clip.videoEl.pause();
      clip.videoEl.removeAttribute('src');
      clip.videoEl.load(); // Release resources
      clip.videoEl.remove();
    }
    this.clips = [];
  }
}
```

### Practical Limits

- **4-6 simultaneous `<video>` elements** is generally safe on desktop Chrome/Firefox.
- **Mobile browsers** are much more restrictive; iOS Safari limits simultaneous media elements more aggressively.
- Beyond ~8 elements, you risk decoder resource exhaustion and OOM conditions.
- Chrome has a **4 GB per-tab renderer process limit** (can be higher on 64-bit with sufficient RAM, up to ~16 GB).

### Pros & Cons

**Pros:**
- Simple to implement
- Each clip independently seekable
- Browser handles decode/render pipeline
- HTTP cache deduplicates network requests

**Cons:**
- Each element = separate decoder instance = high memory
- No guarantee of frame-accurate seeking
- Swap gap between clips (typically 50-200ms)
- Hard to scale beyond ~6 clips

---

## Approach 2: Single `<video>` Element with Time-Range Scheduling

### How It Works

Use one `<video>` element and schedule seeks between clip boundaries. Define clips as `[{start, end}, ...]` and monitor `currentTime` during playback to detect when one clip ends and the next should begin.

### Code Example

```javascript
class SingleElementScheduler {
  constructor(videoEl) {
    this.video = videoEl;
    this.clips = [];
    this.currentClipIndex = 0;
    this.playing = false;
  }

  setClips(clips) {
    // clips: [{ start: 5.0, end: 8.5 }, { start: 12.0, end: 15.0 }, ...]
    this.clips = clips;
    this.currentClipIndex = 0;
  }

  async play() {
    this.playing = true;
    await this._playClip(0);
  }

  async _playClip(index) {
    if (index >= this.clips.length || !this.playing) return;

    const clip = this.clips[index];
    this.currentClipIndex = index;

    // Seek to clip start
    this.video.currentTime = clip.start;

    // Wait for seek to complete
    await new Promise(resolve => {
      this.video.addEventListener('seeked', resolve, { once: true });
    });

    await this.video.play();

    // Monitor playback position
    const monitor = () => {
      if (!this.playing) return;

      if (this.video.currentTime >= clip.end) {
        this.video.pause();
        // Move to next clip
        this._playClip(index + 1);
        return;
      }
      requestAnimationFrame(monitor);
    };
    requestAnimationFrame(monitor);
  }

  pause() {
    this.playing = false;
    this.video.pause();
  }

  // Get the "timeline time" (linearized across all clips)
  getTimelinePosition() {
    let elapsed = 0;
    for (let i = 0; i < this.currentClipIndex; i++) {
      elapsed += this.clips[i].end - this.clips[i].start;
    }
    elapsed += this.video.currentTime - this.clips[this.currentClipIndex].start;
    return elapsed;
  }

  // Seek to a specific timeline position
  seekTimeline(timelineTime) {
    let accumulated = 0;
    for (let i = 0; i < this.clips.length; i++) {
      const clipDuration = this.clips[i].end - this.clips[i].start;
      if (accumulated + clipDuration > timelineTime) {
        this.currentClipIndex = i;
        this.video.currentTime = this.clips[i].start + (timelineTime - accumulated);
        return;
      }
      accumulated += clipDuration;
    }
  }
}
```

### Seeking Performance: `currentTime` vs `fastSeek()`

| Method | Accuracy | Speed | Use Case |
|---|---|---|---|
| `video.currentTime = t` | Precise (nearest frame) | Slow (decodes from keyframe) | Final playback, precise scrubbing |
| `video.fastSeek(t)` | Nearest keyframe | Fast | Scrub preview, thumbnail generation |

Setting `currentTime` triggers a full decode from the nearest preceding keyframe to the target frame. If the GOP (Group of Pictures) is large (e.g., 2-5 seconds), this can take **50-500ms** depending on resolution and codec. `fastSeek()` snaps to the nearest keyframe and is nearly instant but not frame-accurate.

### Pros & Cons

**Pros:**
- Minimal memory (one decoder, one buffer)
- Simple to reason about
- Good for preview/scrubbing mode

**Cons:**
- **Visible gap** during seeks between clips (biggest problem)
- Seeking is not instantaneous, especially far seeks
- Cannot preload the next clip's position
- Poor for smooth sequential playback

---

## Approach 3: MediaSource Extensions (MSE)

### How It Works

MSE lets you feed raw media segments to a `<video>` element via JavaScript. You fetch the MP4/WebM file (or segments of it), extract the initialization segment and media segments, and append them to a `SourceBuffer`. This gives you fine-grained control over what data is buffered and when.

### Key Concepts

- **MediaSource**: The source object attached to a `<video>` element
- **SourceBuffer**: Receives appended media data; one per track (or combined audio+video)
- **Append Modes**:
  - `"segments"`: Timestamps in the data determine timeline position
  - `"sequence"`: Data is placed sequentially regardless of internal timestamps
- **timestampOffset**: Shifts the presentation timestamps of appended data
- **appendWindowStart / appendWindowEnd**: Filters out frames outside a time range during append

### Clip-Based Playback with MSE

For playing clips from the same source, you can:

1. Fetch the entire MP4 file (or relevant byte ranges)
2. Parse the initialization segment (moov atom for MP4)
3. For each clip, extract the relevant media segments
4. Append them with appropriate `timestampOffset` values

### Code Example

```javascript
class MSEClipPlayer {
  constructor(videoEl) {
    this.video = videoEl;
    this.mediaSource = new MediaSource();
    this.video.src = URL.createObjectURL(this.mediaSource);
    this.sourceBuffer = null;
    this.initSegment = null;
  }

  async init(sourceUrl, mimeType = 'video/mp4; codecs="avc1.64001e, mp4a.40.2"') {
    await new Promise(resolve => {
      this.mediaSource.addEventListener('sourceopen', resolve, { once: true });
    });

    this.sourceBuffer = this.mediaSource.addSourceBuffer(mimeType);
    this.sourceBuffer.mode = 'sequence'; // Sequential append order

    // Fetch the entire file
    const response = await fetch(sourceUrl);
    this.fullBuffer = await response.arrayBuffer();

    // In practice, you'd parse the MP4 to find the init segment
    // and individual media segment boundaries.
    // For simplicity, assuming we have a helper:
    // this.initSegment = parseInitSegment(this.fullBuffer);
    // this.segments = parseMediaSegments(this.fullBuffer);
  }

  async appendClip(startTime, endTime) {
    // Wait for any pending updates
    if (this.sourceBuffer.updating) {
      await new Promise(resolve => {
        this.sourceBuffer.addEventListener('updateend', resolve, { once: true });
      });
    }

    // Set append window to filter frames outside clip range
    // (Alternative: extract only the needed segments)
    this.sourceBuffer.appendWindowStart = 0; // Relative to current position
    this.sourceBuffer.appendWindowEnd = endTime - startTime;

    // Set timestamp offset so this clip starts after previous clips
    // this.sourceBuffer.timestampOffset = currentOffset;

    // Append the relevant data
    // this.sourceBuffer.appendBuffer(relevantSegments);
  }

  // Remove old buffered data to free memory
  async trimBuffer(keepStart, keepEnd) {
    if (this.sourceBuffer.updating) {
      await new Promise(resolve => {
        this.sourceBuffer.addEventListener('updateend', resolve, { once: true });
      });
    }

    const buffered = this.sourceBuffer.buffered;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);

      if (start < keepStart) {
        this.sourceBuffer.remove(start, Math.min(end, keepStart));
        await new Promise(resolve => {
          this.sourceBuffer.addEventListener('updateend', resolve, { once: true });
        });
      }
      if (end > keepEnd) {
        this.sourceBuffer.remove(Math.max(start, keepEnd), end);
        await new Promise(resolve => {
          this.sourceBuffer.addEventListener('updateend', resolve, { once: true });
        });
      }
    }
  }
}
```

### Practical Considerations

- **Parsing MP4 for segments**: You need a demuxer (like mp4box.js) to find the init segment and individual sample/segment boundaries within the file. MSE does not do this for you.
- **Codec string must match exactly**: The MIME type passed to `addSourceBuffer()` must exactly match the source file's codec parameters.
- **QuotaExceededError**: If you buffer too much data, Chrome will throw this error. Use `sourceBuffer.remove()` to trim old data. Keep a small safety margin behind the playhead.
- **`sequence` mode pitfall**: Using `sequence` mode with video that has separate audio and video tracks can cause sync drift. The spec recommends `segments` mode with manual `timestampOffset` management for multi-track content.
- **Cannot mix codecs in one SourceBuffer**: Each SourceBuffer handles one codec. If your clips have different codecs, you need `changeType()` (Chrome 70+).

### Pros & Cons

**Pros:**
- Seamless playback (no gaps between clips)
- Fine-grained buffer management
- Can handle very long sequences
- Built-in browser decode pipeline

**Cons:**
- Requires MP4/WebM segment parsing (need mp4box.js or similar)
- Complex state machine (updating flags, async operations)
- `sequence` mode sync issues with multi-track
- Not supported in all browsers (no Safari iOS < 17 for MSE with Workers)

---

## Approach 4: Blob URLs for Source Sharing

### How It Works

Fetch the video file once as a `Blob`, create an Object URL, and assign it to multiple `<video>` elements. This guarantees the file data is in-memory and shared at the Blob level (no duplicate network requests).

### Code Example

```javascript
class BlobSourcePool {
  constructor() {
    this.blobUrls = new Map(); // sourceUrl -> blobUrl
  }

  async getOrCreateBlobUrl(sourceUrl) {
    if (this.blobUrls.has(sourceUrl)) {
      return this.blobUrls.get(sourceUrl);
    }

    const response = await fetch(sourceUrl);
    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    this.blobUrls.set(sourceUrl, blobUrl);
    return blobUrl;
  }

  async createVideoElement(sourceUrl, startTime) {
    const blobUrl = await this.getOrCreateBlobUrl(sourceUrl);
    const video = document.createElement('video');
    video.src = blobUrl;
    video.preload = 'metadata';
    video.muted = true;

    await new Promise(resolve => {
      video.addEventListener('loadedmetadata', resolve, { once: true });
    });

    video.currentTime = startTime;
    await new Promise(resolve => {
      video.addEventListener('seeked', resolve, { once: true });
    });

    return video;
  }

  dispose() {
    for (const blobUrl of this.blobUrls.values()) {
      URL.revokeObjectURL(blobUrl);
    }
    this.blobUrls.clear();
  }
}
```

### Key Details

- **Memory**: The Blob itself is stored once in memory. However, each `<video>` element still creates its own decoder and buffered ranges, so the per-element overhead remains.
- **Advantage over raw URLs**: No re-fetching from network or disk cache. The data is guaranteed in-memory. Seeking is faster because there's no network latency.
- **`URL.revokeObjectURL()`**: Must be called when done to release the Blob reference. However, if a `<video>` element is still using the URL, the data remains accessible until the element releases it.
- **srcObject alternative**: For `MediaSource` objects, you can now assign directly to `video.srcObject = mediaSource` instead of creating an Object URL. This is the modern approach (Chrome 108+, Firefox 42+, Safari 13+).

### When to Use

Blob URLs are most useful when:
- Working with files from `<input type="file">` (user-uploaded video)
- You want to guarantee the file is fully local (no network dependency)
- Combined with the multi-element approach to avoid redundant fetches

---

## Approach 5: Canvas Compositing

### How It Works

Play video(s) off-screen and draw frames to a `<canvas>` element using `drawImage()`. This gives full control over what's displayed and enables effects, transitions, and multi-layer compositing.

### Code Example

```javascript
class CanvasVideoCompositor {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.layers = []; // { video, clip: { start, end }, opacity, transform }
    this.playing = false;
  }

  addLayer(video, clip, options = {}) {
    this.layers.push({
      video,
      clip,
      opacity: options.opacity ?? 1.0,
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? this.canvas.width,
      height: options.height ?? this.canvas.height,
    });
  }

  async play() {
    this.playing = true;

    // Start all relevant videos
    for (const layer of this.layers) {
      layer.video.currentTime = layer.clip.start;
      await layer.video.play();
    }

    this._renderLoop();
  }

  _renderLoop() {
    if (!this.playing) return;

    // Clear canvas
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    // Draw each active layer
    for (const layer of this.layers) {
      const t = layer.video.currentTime;
      if (t < layer.clip.start || t > layer.clip.end) continue;

      this.ctx.globalAlpha = layer.opacity;
      this.ctx.drawImage(
        layer.video,
        layer.x, layer.y,
        layer.width, layer.height
      );
    }

    this.ctx.globalAlpha = 1.0;
    requestAnimationFrame(() => this._renderLoop());
  }

  stop() {
    this.playing = false;
    for (const layer of this.layers) {
      layer.video.pause();
    }
  }
}

// Usage:
// const canvas = document.querySelector('canvas');
// const compositor = new CanvasVideoCompositor(canvas);
//
// const video1 = document.createElement('video');
// video1.src = 'source.mp4';
// video1.muted = true;
//
// compositor.addLayer(video1, { start: 0, end: 5 });
// compositor.addLayer(video1, { start: 10, end: 15 }, { opacity: 0.5 });
// compositor.play();
```

### Performance Notes

- `drawImage()` with a `<video>` source is hardware-accelerated in modern browsers.
- At 1080p, a single `drawImage()` call per frame is well within budget (~1-2ms).
- Multiple layers multiply the cost; 3-4 simultaneous 1080p layers is feasible.
- Using an `OffscreenCanvas` in a Web Worker avoids main-thread jank.
- For effects/filters, consider WebGL instead of Canvas 2D (GLSL shaders run on GPU).

### Using `requestVideoFrameCallback` for Better Sync

```javascript
function renderWithRVFC(video, canvas) {
  const ctx = canvas.getContext('2d');

  function onFrame(now, metadata) {
    // metadata.mediaTime is the precise presentation timestamp
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    video.requestVideoFrameCallback(onFrame);
  }

  video.requestVideoFrameCallback(onFrame);
}
```

`requestVideoFrameCallback` fires once per new video frame (not per display frame), giving better synchronization than `requestAnimationFrame`. The `metadata.mediaTime` property provides the actual presentation timestamp of the frame being displayed, which is more accurate than `video.currentTime`.

### Pros & Cons

**Pros:**
- Full control over rendering (transitions, effects, overlays)
- Can composite multiple sources
- Hardware accelerated via GPU
- Can capture output via `canvas.captureStream()` for recording

**Cons:**
- Must manage your own render loop
- Still limited by `<video>` element seeking accuracy
- Additional CPU/GPU overhead per frame
- Canvas can't do audio (need separate audio handling)

---

## Seamless Transitions Between Clips

### The Core Problem

When switching from one clip to the next in a timeline, there is inevitably a gap caused by:
1. Seeking to the new position (decode from keyframe)
2. Buffer loading time
3. Display update latency

### Double-Buffer Technique (Recommended)

The most reliable approach for near-seamless transitions:

```javascript
class DoubleBufferedPlayer {
  constructor(canvas, sourceUrl) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.sourceUrl = sourceUrl;

    // Two video elements that alternate
    this.videoA = this._createVideo();
    this.videoB = this._createVideo();
    this.active = this.videoA;
    this.standby = this.videoB;
  }

  _createVideo() {
    const v = document.createElement('video');
    v.src = this.sourceUrl;
    v.preload = 'auto';
    v.muted = true;
    return v;
  }

  async playClips(clips) {
    // Prepare first clip
    this.active.currentTime = clips[0].start;
    await this._waitSeek(this.active);
    await this.active.play();

    for (let i = 0; i < clips.length; i++) {
      const currentClip = clips[i];
      const nextClip = clips[i + 1];

      // While current clip plays, prepare standby for next clip
      if (nextClip) {
        this.standby.currentTime = nextClip.start;
        // Don't await here - let it seek in background
      }

      // Render current clip to canvas
      await this._renderUntil(this.active, currentClip.end);

      if (nextClip) {
        // Swap: standby becomes active
        await this._waitSeek(this.standby);
        await this.standby.play();

        this.active.pause();
        [this.active, this.standby] = [this.standby, this.active];
      }
    }

    this.active.pause();
  }

  _renderUntil(video, endTime) {
    return new Promise(resolve => {
      const render = () => {
        this.ctx.drawImage(video, 0, 0, this.canvas.width, this.canvas.height);

        if (video.currentTime >= endTime) {
          resolve();
          return;
        }
        video.requestVideoFrameCallback
          ? video.requestVideoFrameCallback(render)
          : requestAnimationFrame(render);
      };
      render();
    });
  }

  _waitSeek(video) {
    return new Promise(resolve => {
      if (!video.seeking) { resolve(); return; }
      video.addEventListener('seeked', resolve, { once: true });
    });
  }

  dispose() {
    this.videoA.pause();
    this.videoB.pause();
    this.videoA.removeAttribute('src');
    this.videoB.removeAttribute('src');
    this.videoA.load();
    this.videoB.load();
  }
}
```

### How the Double-Buffer Works

1. **Video A** plays Clip 1 and renders to canvas.
2. While Clip 1 plays, **Video B** seeks to Clip 2's start position.
3. When Clip 1 ends, **Video B** starts playing and renders to canvas.
4. While Clip 2 plays, **Video A** seeks to Clip 3's start.
5. Repeat, swapping A and B each time.

The key insight: by the time one clip finishes, the other element has already seeked and buffered the start of the next clip. The canvas provides the seamless visual layer (no DOM element swap flicker).

### Transition Gap Analysis

| Technique | Typical Gap | Notes |
|---|---|---|
| Single element + seek | 100-500ms | Must decode from keyframe |
| Swap two elements (DOM visibility) | 30-100ms | DOM repaint latency |
| Double-buffer with canvas | 0-16ms | One frame at worst |
| MSE sequence mode | 0ms | Data already buffered |

---

## Memory Management

### Per-Element Costs

| State | Approx. Memory (1080p H.264) |
|---|---|
| `preload="none"` | ~1 MB (element overhead) |
| `preload="metadata"` | ~2-5 MB (headers + index) |
| `preload="auto"` (short clip) | 30-80 MB (decoded frames + buffer) |
| `preload="auto"` (long file) | 100+ MB (browser may buffer aggressively) |

### Cleanup Protocol

Browsers do NOT reliably garbage collect video resources when elements are removed from the DOM. You must explicitly release resources:

```javascript
function releaseVideoElement(video) {
  video.pause();
  video.removeAttribute('src');

  // Remove all <source> children too
  while (video.firstChild) {
    video.removeChild(video.firstChild);
  }

  // Force the element to release its decoder and buffers
  video.load();

  // Remove from DOM
  video.remove();
}
```

This pattern comes from the HTML spec recommendation and is critical for preventing memory leaks when creating/destroying video elements dynamically (as an NLE timeline editor would do).

### Memory Budget Strategy

```javascript
class VideoElementPool {
  constructor(maxElements = 4) {
    this.maxElements = maxElements;
    this.pool = []; // Available, idle elements
    this.active = new Set(); // Currently in use
  }

  acquire(sourceUrl, seekTime) {
    let video;

    if (this.pool.length > 0) {
      video = this.pool.pop();
      video.src = sourceUrl;
    } else if (this.active.size < this.maxElements) {
      video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      video.src = sourceUrl;
    } else {
      // Pool exhausted - steal the least recently used
      // (In practice, reclaim the element furthest from playhead)
      return null;
    }

    this.active.add(video);
    video.currentTime = seekTime;
    return video;
  }

  release(video) {
    this.active.delete(video);
    video.pause();

    if (this.pool.length < 2) {
      // Keep a small pool for reuse
      this.pool.push(video);
    } else {
      // Actually release resources
      video.removeAttribute('src');
      video.load();
      video.remove();
    }
  }
}
```

### MSE Buffer Management

For MSE-based approaches, actively trim the buffer:

```javascript
async function trimSourceBuffer(sourceBuffer, currentTime, keepBehind = 5, keepAhead = 30) {
  if (sourceBuffer.updating) return;

  const buffered = sourceBuffer.buffered;
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);

    // Remove data more than `keepBehind` seconds behind playhead
    if (end < currentTime - keepBehind) {
      sourceBuffer.remove(start, end);
      await new Promise(r => sourceBuffer.addEventListener('updateend', r, { once: true }));
    }

    // Remove data more than `keepAhead` seconds ahead
    if (start > currentTime + keepAhead) {
      sourceBuffer.remove(start, end);
      await new Promise(r => sourceBuffer.addEventListener('updateend', r, { once: true }));
    }
  }
}
```

---

## Preloading Strategies

### The `preload` Attribute

```html
<!-- Don't load anything until play is requested -->
<video preload="none" src="video.mp4"></video>

<!-- Load metadata (duration, dimensions, first frame) -->
<video preload="metadata" src="video.mp4"></video>

<!-- Let browser decide how much to buffer -->
<video preload="auto" src="video.mp4"></video>
```

**Important**: Mobile browsers (especially iOS Safari) ignore `preload="auto"` and treat everything as `preload="none"` to save data. Preloading on mobile requires explicit `play()` calls (which requires user gesture).

### Link Preload for Critical Clips

```html
<!-- Preload the video file via HTTP (high priority) -->
<link rel="preload" as="video" href="video.mp4" type="video/mp4">

<!-- Or fetch as a generic resource -->
<link rel="preload" as="fetch" href="video.mp4" crossorigin>
```

### Programmatic Preloading

```javascript
async function preloadClip(url, startTime, endTime) {
  // Strategy 1: Use Range requests to fetch only needed bytes
  // (Requires knowing byte offsets, which needs MP4 index parsing)

  // Strategy 2: Create a hidden video element and seek
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.src = url;

  await new Promise(resolve => {
    video.addEventListener('loadedmetadata', resolve, { once: true });
  });

  video.currentTime = startTime;
  await new Promise(resolve => {
    video.addEventListener('seeked', resolve, { once: true });
  });

  // The browser has now buffered data around startTime
  return video;
}

// Strategy 3: Prefetch into Cache API for offline access
async function prefetchToCache(url) {
  const cache = await caches.open('video-clips');
  await cache.add(url);
}
```

### Preloading Timeline for NLE

For an NLE timeline, preload based on proximity to the playhead:

```javascript
class TimelinePreloader {
  constructor(sourceUrl, clips) {
    this.sourceUrl = sourceUrl;
    this.clips = clips; // [{start, end}, ...]
    this.preloaded = new Map(); // clipIndex -> video element
    this.preloadAhead = 2; // Preload N clips ahead
  }

  updatePlayhead(currentClipIndex) {
    // Preload upcoming clips
    for (let i = 1; i <= this.preloadAhead; i++) {
      const targetIndex = currentClipIndex + i;
      if (targetIndex < this.clips.length && !this.preloaded.has(targetIndex)) {
        this._preloadClip(targetIndex);
      }
    }

    // Release clips far behind
    for (const [index, video] of this.preloaded) {
      if (index < currentClipIndex - 1) {
        releaseVideoElement(video);
        this.preloaded.delete(index);
      }
    }
  }

  async _preloadClip(index) {
    const clip = this.clips[index];
    const video = await preloadClip(this.sourceUrl, clip.start, clip.end);
    this.preloaded.set(index, video);
  }
}
```

---

## TimeRanges API & Buffered Ranges

### What TimeRanges Tells You

The `TimeRanges` object returned by `video.buffered` and `video.seekable` describes which portions of the media are available:

```javascript
function inspectBufferedRanges(video) {
  const buffered = video.buffered;
  const ranges = [];

  for (let i = 0; i < buffered.length; i++) {
    ranges.push({
      start: buffered.start(i),
      end: buffered.end(i),
      duration: buffered.end(i) - buffered.start(i)
    });
  }

  return ranges;
  // Example: [{ start: 0, end: 5.2, duration: 5.2 }, { start: 12.0, end: 15.3, duration: 3.3 }]
}
```

### Using Buffered Ranges for Clip Readiness

```javascript
function isClipBuffered(video, clipStart, clipEnd) {
  const buffered = video.buffered;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= clipStart && buffered.end(i) >= clipEnd) {
      return true; // The entire clip is buffered
    }
  }
  return false;
}

function waitForBuffer(video, targetTime, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Buffer timeout')), timeout);

    const check = () => {
      const buffered = video.buffered;
      for (let i = 0; i < buffered.length; i++) {
        if (buffered.start(i) <= targetTime && buffered.end(i) > targetTime) {
          clearTimeout(timer);
          resolve();
          return;
        }
      }
      // Not buffered yet, check again on progress event
      video.addEventListener('progress', check, { once: true });
    };
    check();
  });
}
```

### Seekable vs Buffered

- **`video.buffered`**: What data has been downloaded and decoded. Seeking within these ranges is instant.
- **`video.seekable`**: What ranges the browser can seek to (may require a network request). For a fully downloaded file, `seekable` covers the entire duration. For streaming, it may be limited.

---

## Frame Accuracy Considerations

### The Problem

The HTML5 `<video>` element is NOT frame-accurate by design:

- `currentTime` is measured in seconds (float64), not frame numbers.
- Setting `currentTime` does not guarantee landing on a specific frame.
- The browser may round to the nearest keyframe or to a frame boundary that differs from what you requested.
- Frame rate is not exposed via any standard API (must be inferred or hard-coded).
- B-frames (bidirectional prediction) mean decode order differs from display order, adding complexity.

### Best-Effort Frame Identification

```javascript
function setupFrameTracking(video) {
  let frameCount = 0;

  if (video.requestVideoFrameCallback) {
    const onFrame = (now, metadata) => {
      frameCount++;
      console.log({
        frameCount,
        mediaTime: metadata.mediaTime,        // Precise PTS
        presentedFrames: metadata.presentedFrames, // Total frames presented
        expectedDisplayTime: metadata.expectedDisplayTime,
        width: metadata.width,
        height: metadata.height,
      });
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }
}
```

### Practical Accuracy

For NLE timeline purposes without WebCodecs:
- **Seeking accuracy**: Within 1-2 frames (33-66ms at 30fps) in most cases.
- **Playback timing**: `requestVideoFrameCallback` gives per-frame callbacks synchronized with actual frame presentation.
- **Scrubbing**: Use `fastSeek()` for speed during drag, then `currentTime` for final position on release.

### If You Need True Frame Accuracy

Without WebCodecs, the only reliable path to frame accuracy is:
1. Use **ffmpeg.wasm** to decode specific frames
2. Render decoded frames to canvas manually
3. This is essentially reimplementing what WebCodecs does, but slower

For most NLE use cases (social media editing, simple trimming), the `<video>` element's seeking accuracy (~1-2 frame tolerance) is acceptable.

---

## How Commercial Browser NLEs Handle This

### Kapwing

- **Frontend**: React, HTML5 `<video>` elements, WebCodecs, Web Workers, WebSockets, IndexedDB, WebAssembly
- **Backend**: Python, FFmpeg for export (100k videos/day)
- **Key insight**: Preview playback uses `<video>` elements (good enough accuracy). Final export is server-side FFmpeg (frame-perfect).
- **Privacy**: Files from user's hard drive are not uploaded to servers for preview - processing happens in-browser.
- **Architecture**: The UI is a communication layer. Heavy processing (export, effects) happens either in WebAssembly/Web Workers (client) or on servers (for final render).

### Clipchamp (Microsoft)

- **Fully client-side** processing - video files stay on the user's device.
- Uses the browser's native `<video>` element for preview playback.
- Export uses WebCodecs (when available) or falls back to WebAssembly.
- Timeline is a custom React component with drag-and-drop.

### Canva Video Editor

- Canvas-based rendering for the preview viewport.
- Multiple video layers composited via Canvas 2D or WebGL.
- Uses `requestVideoFrameCallback` for frame-accurate compositing.

### Common Patterns Across Commercial Editors

1. **Preview != Export**: Preview uses `<video>` elements (fast, good enough). Export uses precise decoding (WebCodecs, ffmpeg.wasm, or server-side).
2. **Canvas as display layer**: The preview viewport is typically a `<canvas>`, not raw `<video>` elements. This allows compositing, effects, and overlays.
3. **Lazy loading**: Only clips near the playhead are loaded. Clips far from the playhead have their video elements released.
4. **Web Workers**: Heavy processing (waveform generation, thumbnail extraction, encoding) runs off the main thread.
5. **IndexedDB**: Large files are stored in IndexedDB for persistence across sessions.

---

## Relevant Libraries

### Etro.js

TypeScript framework for programmatic video editing in the browser.

```javascript
import etro from 'etro';

const movie = new etro.Movie({ canvas: document.querySelector('canvas') });

// Add a video layer with start time and duration
const layer = new etro.layer.Video({
  startTime: 0,                // When on timeline
  source: videoElement,         // <video> element
  sourceStartTime: 5.0,        // Start from 5s in the source
  duration: 10,                // Play for 10s
});
movie.addLayer(layer);

// Add effects
layer.addEffect(new etro.effect.Brightness({ brightness: 30 }));

// Play or record
movie.play();
// const blob = await movie.record({ frameRate: 30 });
```

- **Architecture**: Canvas 2D + WebGL for effects, `<video>` elements as sources.
- **License**: GPLv3 (copyleft - must open-source derivative works).
- **GitHub**: [etro-js/etro](https://github.com/etro-js/etro)
- **Good for**: Adding effects, multi-layer compositing, recording output.

### Remotion

React framework for programmatic video creation.

```jsx
import { useCurrentFrame, useVideoConfig, Video } from 'remotion';

const MyClip = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  return (
    <Video
      src="source.mp4"
      startFrom={5 * fps}  // Start from 5s
      endAt={15 * fps}      // End at 15s
    />
  );
};
```

- **Architecture**: React renders each frame as a composition. Uses Puppeteer/headless Chrome for export.
- **Key concept**: "Give you a frame number and a blank canvas" - video is treated as a sequence of React renders.
- **License**: Remotion License (free for individuals/small companies, paid for larger orgs).
- **Good for**: Programmatic video generation, template-based video, data-driven content.

### Twick

React SDK for timeline-based video editing.

- Focused on providing timeline UI components + playback engine.
- Built on top of React.
- Newer project, less mature than Remotion.

### CE.SDK by IMG.LY

Commercial video editor SDK.

- All editing happens in-browser (no server dependencies for preview).
- Canvas-based rendering engine.
- Built-in timeline with multi-track support.
- Available for React, Vue, Angular, vanilla JS.
- **License**: Commercial (paid).

### ffmpeg.wasm

FFmpeg compiled to WebAssembly for browser use.

```javascript
import { FFmpeg } from '@ffmpeg/ffmpeg';

const ffmpeg = new FFmpeg();
await ffmpeg.load();
await ffmpeg.writeFile('input.mp4', inputData);

// Extract a clip
await ffmpeg.exec([
  '-i', 'input.mp4',
  '-ss', '5.0',        // Start at 5s
  '-t', '10.0',         // Duration 10s
  '-c', 'copy',         // No re-encode (fast)
  'clip.mp4'
]);

const clipData = await ffmpeg.readFile('clip.mp4');
```

- Runs entirely in-browser via WebAssembly.
- Virtual filesystem in memory.
- Can extract clips, transcode, mux/demux without a server.
- **Performance**: Slower than native FFmpeg but surprisingly capable for short clips.
- **SharedArrayBuffer**: Required for multi-threaded mode; needs `Cross-Origin-Isolation` headers.

---

## Recommended Architecture

For a practical browser NLE that handles multiple clips from the same source:

### Tier 1: Simple (Recommended Starting Point)

```
┌─────────────────────────────────────────────┐
│                  Timeline UI                 │
│  [===Clip1===]  [==Clip2==]  [====Clip3====] │
└─────────────┬───────────────────────────────┘
              │
              ▼
┌─────────────────────────────────────────────┐
│           Clip Scheduler                     │
│  - Maps timeline time → source time          │
│  - Decides which video element is active     │
│  - Pre-seeks standby element                 │
└──────┬──────────────┬───────────────────────┘
       │              │
       ▼              ▼
┌─────────────┐ ┌─────────────┐
│  Video A    │ │  Video B    │    (Double-buffer)
│  (active)   │ │  (standby)  │
│  src=blob   │ │  src=blob   │
└──────┬──────┘ └──────┬──────┘
       │              │
       ▼              ▼
┌─────────────────────────────────────────────┐
│            Canvas Compositor                 │
│  - drawImage(activeVideo)                    │
│  - requestVideoFrameCallback for sync        │
│  - Optional: transition effects              │
└─────────────────────────────────────────────┘
```

**Key elements:**
1. Fetch video as Blob once, create Blob URL
2. Two `<video>` elements sharing the same Blob URL (double-buffer)
3. Canvas as the display layer
4. `requestVideoFrameCallback` for frame-synced rendering
5. Clip scheduler maps timeline position to source time ranges
6. Pre-seek the standby element while active element plays

### Tier 2: Scalable (For Many Clips or Long Timelines)

Add MSE for buffer management:
- Use mp4box.js to parse the MP4 structure
- Feed segments to a SourceBuffer with `timestampOffset` management
- Trim old buffered data to control memory

### Tier 3: Production Quality

Add these on top:
- **Audio handling**: Separate `AudioContext` + `AudioBufferSourceNode` or Web Audio API for clip audio
- **ffmpeg.wasm**: For export/recording (frame-perfect output)
- **Web Workers**: Thumbnail generation, waveform analysis
- **IndexedDB**: Persist source files for session recovery

### Implementation Priority

1. **Start with double-buffered `<video>` + canvas** (covers 80% of use cases)
2. Add Blob URL source sharing (eliminates redundant fetches)
3. Add `requestVideoFrameCallback` (better frame sync)
4. Add audio via Web Audio API
5. Consider MSE only if gap-free playback across many clips is critical
6. Add ffmpeg.wasm for export

---

## Sources

- [web.dev - Fast playback with audio and video preload](https://web.dev/articles/fast-playback-with-preload)
- [MDN - Media Source Extensions API](https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API)
- [MDN - Media buffering, seeking, and time ranges](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Audio_and_video_delivery/buffering_seeking_time_ranges)
- [MDN - HTMLMediaElement.currentTime](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/currentTime)
- [MDN - HTMLMediaElement.fastSeek()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/fastSeek)
- [MDN - HTMLVideoElement.requestVideoFrameCallback()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
- [MDN - TimeRanges](https://developer.mozilla.org/en-US/docs/Web/API/TimeRanges)
- [MDN - HTMLMediaElement.buffered](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/buffered)
- [MDN - Manipulating video using canvas](https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Manipulating_video_using_canvas)
- [MDN - URL.createObjectURL()](https://developer.mozilla.org/en-US/docs/Web/API/URL/createObjectURL_static)
- [MDN - HTMLMediaElement.preload](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/preload)
- [MDN - blob: URLs](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Schemes/blob)
- [Chrome Developers - MSE SourceBuffer](https://developer.chrome.com/blog/mse-sourcebuffer)
- [Chrome Developers - QuotaExceededError](https://developer.chrome.com/blog/quotaexceedederror)
- [web.dev - requestVideoFrameCallback](https://web.dev/articles/requestvideoframecallback-rvfc)
- [web.dev - Media Source Extensions basics](https://web.dev/articles/media-mse-basics)
- [W3C - Frame accurate seeking of HTML5 MediaElement](https://github.com/w3c/media-and-entertainment/issues/4)
- [W3C - Frame accurate synchronization talk](https://www.w3.org/2019/Talks/TPAC/frame-accurate-sync/)
- [W3C - Media Source Extensions spec](https://www.w3.org/TR/media-source-2/)
- [Appending Videos in JavaScript with MediaSource Buffers](https://joshuatz.com/posts/2020/appending-videos-in-javascript-with-mediasource-buffers/)
- [Dynamic in-browser video stitching](https://thewhodidthis.com/video-stitching-client-side/)
- [MSE: Append windows, presentation timestamps and video buffers](https://websites.fraunhofer.de/video-dev/mse-a-story-of-append-windows-presentation-timestamps-and-video-buffers/)
- [Remotion - Make videos programmatically](https://www.remotion.dev/)
- [Remotion - The fundamentals](https://www.remotion.dev/docs/the-fundamentals)
- [Etro.js - TypeScript video-editing framework](https://etrojs.dev/)
- [Etro.js - GitHub](https://github.com/etro-js/etro)
- [ffmpeg.wasm - GitHub](https://github.com/ffmpegwasm/ffmpeg.wasm)
- [IMG.LY CE.SDK - Video Editor](https://img.ly/docs/cesdk/js/prebuilt-solutions/video-editor-9e533a/)
- [IMG.LY - Best Open Source Video Editor SDKs 2025](https://img.ly/blog/best-open-source-video-editor-sdks-2025-roundup/)
- [Building a video editor on the frontend (DEV Community)](https://dev.to/danielfulop/building-a-video-editor-completely-on-the-frontend-ffmpeg-webcodecs-webassembly-and-react-1cfb)
- [Indie Hackers - How are Kapwing/Spark made?](https://www.indiehackers.com/post/how-are-online-video-editing-tools-like-kapwing-spark-made-40de5dfcb6)
- [Twick - React SDK for Timeline-Based Video Editing](https://ncounterspecialist.github.io/twick/)
- [Mozilla Bug 608552 - HTML5 video memory leak](https://bugzilla.mozilla.org/show_bug.cgi?id=608552)
- [Mozilla Bug 1054170 - Video element memory consumption](https://bugzilla.mozilla.org/show_bug.cgi?id=1054170)
- [React Issue 15583 - Memory leak after removing video elements](https://github.com/facebook/react/issues/15583)
- [Codepen - Seamless transition between videos](https://codepen.io/tbuzelli/pen/abOqvQv)
- [MediaSource append-examples - GitHub](https://github.com/joshuatz/mediasource-append-examples)
- [Chromium Issues - 4GB per tab limit](https://issues.chromium.org/issues/41133247)
- [Browser Memory Limits (text/plain blog)](https://textslashplain.com/2020/09/15/browser-memory-limits/)
