# WebCodecs Frame-Accurate Scrubbing Research

Comprehensive research on working WebCodecs implementations for frame-accurate video scrubbing.
Research conducted March 2026.

---

## Table of Contents

1. [Core Seeking Pattern (The Canonical Approach)](#1-core-seeking-pattern)
2. [W3C Official Samples](#2-w3c-official-samples)
3. [GitHub: benfoxall/scrub](#3-benfoxallscrub)
4. [DiffusionStudio webcodecs-scroll-sync](#4-diffusionstudio-webcodecs-scroll-sync)
5. [Bilibili web-demuxer](#5-bilibili-web-demuxer)
6. [Remotion media-parser](#6-remotion-media-parser)
7. [keyframes.studio (Browser Video Editor)](#7-keyframesstudio)
8. [W3C Issues & Discussions (Critical Insights)](#8-w3c-issues--discussions)
9. [Backpressure & Queue Management](#9-backpressure--queue-management)
10. [Chrome Official Guide Patterns](#10-chrome-official-guide-patterns)
11. [Key Gotchas & Lessons Learned](#11-key-gotchas--lessons-learned)
12. [Synthesized Implementation Strategy](#12-synthesized-implementation-strategy)

---

## 1. Core Seeking Pattern

**Source:** [w3c/webcodecs Issue #257 - Add seeking example](https://github.com/w3c/webcodecs/issues/257)

This is the **canonical recommended approach** from the WebCodecs spec authors themselves:

### The Three-Step Seek Pattern

```javascript
// Step 1: Reset the decoder to drop all pending/queued work
decoder.reset();

// Step 2: Reconfigure (reset() clears the configuration)
decoder.configure(config);  // Same config as before if codec hasn't changed

// Step 3: Decode from the keyframe at-or-before the target timestamp
// Then discard output frames until you reach the desired timestamp
for (const chunk of chunksFromKeyframeToTarget) {
  decoder.decode(chunk);
}
```

### Key Details

- **After `reset()`, you MUST call `configure()` again** - reset clears everything
- **After `configure()` or `flush()`, the first chunk MUST be a keyframe** - this is enforced by the spec
- **For video seeking**: Start from the keyframe at-or-before your seek time, then **discard outputs in the output callback** until you see the first output with the desired timestamp
- **For audio seeking**: Keyframe requirement is mostly not a concern (every audio frame is typically a keyframe)
- This mirrors how Chrome's `<video>` element implements seeking internally

### Alternative: flush() vs reset()

- `flush()` - Completes all pending work, then requires next chunk to be keyframe. Use when you want to drain the pipeline.
- `reset()` - Immediately drops all work. Use for seeking (faster, doesn't wait for pending decodes).

**Source:** [w3c/webcodecs Issue #87 - Seek to target video frame number](https://github.com/w3c/webcodecs/issues/87)

```javascript
// Pattern from Laurent Denoue
let frameOffset = null;
let seeked = false;
const GOP = 1024 * 1000 * 1000 / 60; // assume keyframe every 1024 frames at 60 FPS

let demuxer = new MP4Demuxer(url, {
  onConfig(config) {
    decoder.configure(config);
  },
  onChunk(chunk) {
    if (!frameOffset) {
      frameOffset = chunk.timestamp;
    }
    // Skip chunks until we're within one GOP of our target
    if (!seeked && chunk.type === 'key' &&
        chunk.timestamp - frameOffset >= videoStart - GOP) {
      seeked = true;
    }
    if (seeked)
      decoder.decode(chunk);
  }
});
```

---

## 2. W3C Official Samples

**Source:** [w3c/webcodecs samples - video-decode-display](https://github.com/w3c/webcodecs/tree/main/samples/video-decode-display)

### MP4 Demuxer (demuxer_mp4.js) - Complete Source

This is the reference implementation used by many projects:

```javascript
importScripts("../third_party/mp4boxjs/mp4box.all.min.js");

// Wraps an MP4Box File as a WritableStream underlying sink.
class MP4FileSink {
  #onEndOfStream = null;
  #setStatus = null;
  #file = null;
  #offset = 0;

  constructor(file, onEndOfStream, setStatus) {
    this.#file = file;
    this.#setStatus = setStatus;
    this.#onEndOfStream = onEndOfStream;
  }

  write(chunk) {
    // MP4Box.js requires buffers to be ArrayBuffers, but we have a Uint8Array.
    const buffer = new ArrayBuffer(chunk.byteLength);
    new Uint8Array(buffer).set(chunk);

    // Inform MP4Box where in the file this chunk is from.
    buffer.fileStart = this.#offset;
    this.#offset += buffer.byteLength;

    // Append chunk.
    this.#setStatus("fetch", (this.#offset / (1024 ** 2)).toFixed(1) + " MiB");
    this.#file.appendBuffer(buffer);
  }

  close() {
    this.#setStatus("fetch", "Done");
    this.#file.flush();
    this.#onEndOfStream();
  }
}

class MP4Demuxer {
  #onConfig = null;
  #onChunk = null;
  #setStatus = null;
  #file = null;

  constructor(uri, {onConfig, onChunk, onEndOfStream, setStatus}) {
    this.#onConfig = onConfig;
    this.#onChunk = onChunk;
    this.#setStatus = setStatus;

    this.#file = MP4Box.createFile();
    this.#file.onError = error => setStatus("demux", error);
    this.#file.onReady = this.#onReady.bind(this);
    this.#file.onSamples = this.#onSamples.bind(this);

    const fileSink = new MP4FileSink(this.#file, onEndOfStream, setStatus);
    fetch(uri).then(response => {
      response.body.pipeTo(new WritableStream(fileSink, {highWaterMark: 2}));
    });
  }

  // Get codec-specific description box (avcC, hvcC, vpcC, or av1C)
  #description(track) {
    const trak = this.#file.getTrackById(track.id);
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(stream);
        return new Uint8Array(stream.buffer, 8);  // Remove the box header.
      }
    }
    throw new Error("avcC, hvcC, vpcC, or av1C box not found");
  }

  #onReady(info) {
    this.#setStatus("demux", "Ready");
    const track = info.videoTracks[0];

    this.#onConfig({
      codec: track.codec.startsWith('vp08') ? 'vp8' : track.codec,
      codedHeight: track.video.height,
      codedWidth: track.video.width,
      description: this.#description(track),
    });

    this.#file.setExtractionOptions(track.id);
    this.#file.start();
  }

  #onSamples(track_id, ref, samples) {
    for (const sample of samples) {
      this.#onChunk(new EncodedVideoChunk({
        type: sample.is_sync ? "key" : "delta",
        timestamp: 1e6 * sample.cts / sample.timescale,
        duration: 1e6 * sample.duration / sample.timescale,
        data: sample.data
      }));
    }
  }
}
```

### Decode Worker (worker.js) - Complete Source

```javascript
importScripts("demuxer_mp4.js", "renderer_2d.js", "renderer_webgl.js", "renderer_webgpu.js");

let pendingStatus = null;

function setStatus(type, message) {
  if (pendingStatus) {
    pendingStatus[type] = message;
  } else {
    pendingStatus = {[type]: message};
    self.requestAnimationFrame(statusAnimationFrame);
  }
}

function statusAnimationFrame() {
  self.postMessage(pendingStatus);
  pendingStatus = null;
}

let renderer = null;
let pendingFrame = null;
let startTime = null;
let frameCount = 0;

function renderFrame(frame) {
  if (!pendingFrame) {
    requestAnimationFrame(renderAnimationFrame);
  } else {
    pendingFrame.close();  // CRITICAL: close replaced frames
  }
  pendingFrame = frame;
}

function renderAnimationFrame() {
  renderer.draw(pendingFrame);
  pendingFrame = null;
}

function start({dataUri, rendererName, canvas}) {
  switch (rendererName) {
    case "2d":
      renderer = new Canvas2DRenderer(canvas);
      break;
    case "webgl":
    case "webgl2":
      renderer = new WebGLRenderer(rendererName, canvas);
      break;
    case "webgpu":
      renderer = new WebGPURenderer(canvas);
      break;
  }

  const decoder = new VideoDecoder({
    output(frame) {
      if (startTime == null) {
        startTime = performance.now();
      } else {
        const elapsed = (performance.now() - startTime) / 1000;
        const fps = ++frameCount / elapsed;
        setStatus("render", `${fps.toFixed(0)} fps`);
      }
      renderFrame(frame);
    },
    error(e) {
      setStatus("decode", e);
    }
  });

  const demuxer = new MP4Demuxer(dataUri, {
    onConfig(config) {
      setStatus("decode", `${config.codec} @ ${config.codedWidth}x${config.codedHeight}`);
      decoder.configure(config);
    },
    onChunk(chunk) {
      decoder.decode(chunk);
    },
    onEndOfStream() {
      decoder.flush();
    },
    setStatus
  });
}

self.addEventListener("message", message => start(message.data), {once: true});
```

**Key Patterns:**
- Uses `pendingFrame.close()` when replacing a frame (critical for GPU memory)
- Only one frame renders per animation frame cycle
- Status messages batched per animation frame to avoid flooding main thread
- `highWaterMark: 2` on the WritableStream to control memory usage

---

## 3. benfoxall/scrub

**Source:** [github.com/benfoxall/scrub](https://github.com/benfoxall/scrub)
**Live Demo:** Uses WebGL 3D texture to store 512 pre-decoded frames

### Architecture

This project pre-decodes ALL frames upfront into a WebGL 3D texture:

```javascript
// worker.js - Decode all frames and send as ImageBitmaps
import { MP4Demuxer } from "./mp4/MP4Demuxer.js";

self.onmessage = (e) => {
  const path = e.data.path;
  let maxFrames = e.data.maxFrames || Infinity;

  let demuxer = new MP4Demuxer(path);
  let bitmapOpts = {};
  let i = 0;

  let decoder = new VideoDecoder({
    output: async (frame) => {
      const bitmap = await createImageBitmap(frame, bitmapOpts);
      frame.close();  // Close VideoFrame immediately after creating bitmap

      if (i++ === maxFrames) {
        console.log("Reached maxFrames");
        decoder.close();
        return;
      }

      self.postMessage(bitmap, [bitmap]);  // Transfer bitmap to main thread
    },
    error: (e) => console.error(e),
  });

  demuxer.getConfig().then((config) => {
    bitmapOpts.resizeHeight = config.codedHeight;
    bitmapOpts.resizeWidth = config.codedWidth;

    decoder.configure(config);
    demuxer.start((chunk) => {
      decoder.decode(chunk);
    });
  });
};
```

```javascript
// Texture.js - Store frames in WebGL 3D texture for instant scrubbing
// Each bitmap deposited into a specific Z-layer of the 3D texture
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, 512, 512, 1,
                 gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
// Pre-loads 512 video frames into GPU memory
// Scrubbing via u_slide uniform - no decode delays
```

### Key Patterns

- **VideoFrame -> ImageBitmap conversion**: `createImageBitmap(frame)` then `frame.close()` immediately
- **Transfer ownership**: `postMessage(bitmap, [bitmap])` transfers the bitmap (zero-copy)
- **GPU texture atlas**: All frames stored in a 3D WebGL texture for instant random access
- **Limitation**: Only works for short videos (512 frames max), not a general solution

---

## 4. DiffusionStudio webcodecs-scroll-sync

**Source:** [github.com/diffusionstudio/webcodecs-scroll-sync](https://github.com/diffusionstudio/webcodecs-scroll-sync)
**Dependency:** [mediabunny](https://mediabunny.dev/) (pure TypeScript demuxer)

### Usage Pattern

```typescript
import { FrameDecoder } from 'webcodecs-scroll-sync';

// Initialize
const decoder = new FrameDecoder();
await decoder.init('https://example.com/your-video.mp4');

// Seek using fractional position (0.0 to 1.0)
decoder.seek(0.5);  // Jump to 50% through video

// Render current frame
decoder.drawFrame(ctx, canvas.width, canvas.height);

// Cleanup
decoder.destroy();
```

### Scroll Binding (Vanilla JS)

```javascript
const drawFrame = () => {
  decoder.drawFrame(ctx, canvas.width, canvas.height);
  requestAnimationFrame(drawFrame);
};
drawFrame();

window.addEventListener('scroll', () => {
  const fraction = window.scrollY /
    (document.documentElement.scrollHeight - window.innerHeight);
  decoder.seek(fraction);
});
```

### Key Architecture Details

- **Binary search** for fast frame lookup in the sample index
- **Maintains optimal frame buffer** based on current playback position
- **Automatic cleanup** of unused video frames
- **Hardware-accelerated** via WebCodecs
- **Keyframe density matters**: "The required buffer range is highly dependent on the density of keyframes in your video footage"
- Uses **mediabunny** for demuxing (pure TypeScript, zero dependencies, tree-shakeable)

---

## 5. Bilibili web-demuxer

**Source:** [github.com/bilibili/web-demuxer](https://github.com/bilibili/web-demuxer)
**npm:** `web-demuxer`

A WebAssembly-based demuxer specifically designed for WebCodecs, supporting many formats (mov/mp4/mkv/webm/flv/m4v/wmv/avi/ts).

### Frame-Accurate Seeking

```typescript
import { WebDemuxer } from "web-demuxer";

const demuxer = new WebDemuxer({
  wasmFilePath: "/web-demuxer.wasm"
});
await demuxer.load(file);

// Get decoder configuration
const videoDecoderConfig = await demuxer.getDecoderConfig('video');

// Seek to specific time (returns EncodedVideoChunk at nearest keyframe)
const videoEncodedChunk = await demuxer.seek('video', time);

// Decode the frame
const decoder = new VideoDecoder({
  output: (frame) => {
    // Render frame
    ctx.drawImage(frame, 0, 0);
    frame.close();
  },
  error: (e) => console.error('decoder error:', e)
});

decoder.configure(videoDecoderConfig);
decoder.decode(videoEncodedChunk);
decoder.flush();
```

### Seek API

```typescript
// seek(type, time, seekFlag) -> Promise<EncodedVideoChunk | EncodedAudioChunk>
// type: 'video' or 'audio'
// time: seconds (number)
// seekFlag: direction control (backward by default)
const chunk = await demuxer.seek('video', 5.0);
```

### Stream-Based Reading for Range Decoding

```typescript
// Read a range of encoded chunks as a ReadableStream
const stream = demuxer.read('video', startTime, endTime, seekFlag);
// Returns ReadableStream<EncodedVideoChunk>
```

### Media Information

```typescript
const mediaInfo = await demuxer.getMediaInfo();
// Returns: duration, bitrate, streams array with codec details,
// resolution, frame rates, sample rates, extradata
```

### Build Variants

| Version | Size | Formats |
|---------|------|---------|
| Full | 1131 kB | mov, mp4, avi, flv, mkv, webm, mpeg, asf, mpegts |
| Mini | 493 kB | mov, mp4, mkv, webm, m4v |

**Known issue:** Seeking can be slow for some files. See [Issue #9](https://github.com/bilibili/web-demuxer/issues/9).

---

## 6. Remotion media-parser

**Source:** [remotion.dev/docs/media-parser/seeking](https://www.remotion.dev/docs/media-parser/seeking)

### Seeking Pattern

```typescript
import { parseMedia, mediaParserController } from '@remotion/media-parser';

const controller = mediaParserController();

// Seek before parsing starts
controller.seek(5); // Seeks to 5 seconds

await parseMedia({
  src: 'https://remotion.media/video.mp4',
  controller,
  onVideoTrack: () => {
    return () => {
      // Seek during parsing - seek to next position
      controller.seek(10);
    };
  },
});
```

### Simulate Seek (Pre-validation)

```typescript
const controller = mediaParserController();

await parseMedia({
  src: 'https://remotion.media/video.mp4',
  controller,
  onVideoTrack: () => {
    return async () => {
      const result = await controller.simulateSeek(3);
      console.log(result);
      // { "type": "do-seek", byte: 5763, timeInSeconds: 0 }
    };
  },
});
```

### Key Behaviors

- `.seek()` seeks to the **best keyframe that comes before** the specified time
- If there's a keyframe at exactly the target time, it **may** seek to it (no guarantee it's the last keyframe before target)
- All frames from the keyframe onward must be decoded (discard unwanted ones)
- Forward seeking is **prohibited** when calculating fields requiring full sample iteration (duration, bitrate)

### Container-Specific Intelligence

- **ISO Base Media (MP4)**: Uses observed keyframes, `stsd` atoms, `mfra` atoms (fragmented files)
- **WebM**: Uses `Cues` and observed keyframes
- **WAV**: Predicts sample numbers via sample rate and block alignment
- **Transport Stream**: Limited - relies on previously observed PES headers

**Note:** Remotion is transitioning to recommending **mediabunny** for frame extraction.

---

## 7. keyframes.studio

**Source:** [dev.to article](https://dev.to/danielfulop/building-a-video-editor-completely-on-the-frontend-ffmpeg-webcodecs-webassembly-and-react-1cfb)

### Architecture (React + FFmpeg.wasm + WebCodecs)

A frontend-only video editor using:
- **Next.js + Tailwind CSS** for UI
- **zustand** for state management
- **WebCodecs VideoEncoder** for frame encoding
- **webm-muxer** for output muxing
- **FFmpeg.wasm** for format conversion

### Export Pipeline

1. FFmpeg.wasm converts videos to MP4 (increased GOP size for faster seeking)
2. FFmpeg.wasm concatenates audio tracks
3. WebCodecs VideoEncoder encodes frames
4. webm-muxer handles output format
5. Loop: seek -> wait for completion -> capture canvas frame -> encode
6. Convert WebM to MP4 and mux audio via FFmpeg.wasm

### Frame Capture Pattern

Create a new VideoFrame from the canvas element, encode it with VideoEncoder, move 16ms forward (60 FPS), repeat until end of video.

### Gotchas

| Issue | Impact |
|-------|--------|
| `captureStream()` | Max 30 FPS - abandoned |
| Computer speed variance | Export quality degrades on slower machines |
| FFmpeg.wasm 2GB limit | Hard ceiling on project size |
| Tab closure during export | Loss of work |
| Canvas text rendering | Requires manual calculation |

---

## 8. W3C Issues & Discussions (Critical Insights)

### Issue #396: Frame-stepping / Random Access Seeking

**Source:** [github.com/w3c/webcodecs/issues/396](https://github.com/w3c/webcodecs/issues/396)

**The core problem:** When single-stepping through frames with an arrow key, every frame advance requires restarting decoding from the closest previous keyframe (potentially hundreds of frames back). This makes frame-stepping "pretty much unusable" without frame caching.

**Resolution:** "You'll need to determine the best memory vs performance tradeoff for your particular application." The spec authors consider this out of scope for WebCodecs itself.

**Key insight:** Chrome's `<video>` element also decodes from the nearest keyframe for single-frame seeks. The difference is it hides this latency.

### Issue #698: Flushing Without Invalidating Pipeline

**Source:** [github.com/w3c/webcodecs/issues/698](https://github.com/w3c/webcodecs/issues/698)

**Problem:** After `flush()`, the spec mandates `[[key chunk required]] = true`, forcing next input to be a keyframe. This breaks continuous frame-stepping.

**Workaround (Hack):** Send the same frame for decoding multiple times - the second copy "pushes" the first one out of the pipeline. Trades decoding efficiency for immediate frame availability.

**Root cause in Chrome:** `h265_decoder.cc` called `FinishPrevFrameIfPresent()` but not `OutputAllRemainingPics()`.

**Spec note:** "Codec implementations do allow us to 'flush without resetting' [...] but not all implementations support it (e.g., Android MediaCodec)."

### Issue #867: Keyframe Required After configure() or flush()

**Source:** [github.com/w3c/webcodecs/issues/867](https://github.com/w3c/webcodecs/issues/867)

For HEVC/H.265: The `VideoDecoderConfig.description` field **must** be populated when encoded data is not in Annex B format. Missing this causes the "key frame required" error even when sending a keyframe.

### Issue #87: Seek to Target Video Frame Number

**Source:** [github.com/w3c/webcodecs/issues/87](https://github.com/w3c/webcodecs/issues/87)

Confirmed: WebCodecs has **no built-in seeking concept**. The pattern is:
1. Demux all encoded chunks
2. Locate nearest keyframe before target timestamp
3. Decode sequentially from keyframe to target
4. Display the resulting frame

Recommended: Use mp4box.js `seek()` method which handles keyframe location automatically.

---

## 9. Backpressure & Queue Management

**Source:** [github.com/w3c/webcodecs/issues/27](https://github.com/w3c/webcodecs/issues/27)

### decodeQueueSize Pattern

```javascript
// Monitor queue to prevent overwhelming the decoder
decoder.addEventListener('dequeue', () => {
  // Queue size has decreased, safe to enqueue more work
  if (decoder.decodeQueueSize < threshold) {
    feedMoreChunks();
  }
});

// Before decoding, check queue
if (decoder.decodeQueueSize > maxQueueSize) {
  // Wait for dequeue event before adding more
  return;
}
decoder.decode(chunk);
```

### Browser Queue Size Differences

| Browser | Max Queue Size (Video) | Max Queue Size (Audio) |
|---------|----------------------|----------------------|
| Chrome | 1-8 | 1 |
| Firefox | 1 | 1 |

### Throttling Pattern

```javascript
// From Chrome docs - drop frames when encoder is overwhelmed
if (encoder.encodeQueueSize > 2) {
  // Drop frame - encoder can't keep up
  frame.close();
  return;
}
encoder.encode(frame);
```

---

## 10. Chrome Official Guide Patterns

**Source:** [Chrome Developers - Video processing with WebCodecs](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs)

### VideoDecoder Setup

```javascript
const init = {
  output: handleFrame,
  error: (e) => { console.log(e.message); },
};

const config = {
  codec: "vp8",
  codedWidth: 640,
  codedHeight: 480,
};

const { supported } = await VideoDecoder.isConfigSupported(config);
if (supported) {
  const decoder = new VideoDecoder(init);
  decoder.configure(config);
}
```

### Decode Pipeline

```javascript
const responses = await downloadVideoChunksFromServer(timestamp);
for (let i = 0; i < responses.length; i++) {
  const chunk = new EncodedVideoChunk({
    timestamp: responses[i].timestamp,
    type: responses[i].key ? "key" : "delta",
    data: new Uint8Array(responses[i].body),
  });
  decoder.decode(chunk);
}
await decoder.flush();
```

### Frame Rendering with Timing

```javascript
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
let pendingFrames = [];
let underflow = true;
let baseTime = 0;

function handleFrame(frame) {
  pendingFrames.push(frame);
  if (underflow) setTimeout(renderFrame, 0);
}

function calculateTimeUntilNextFrame(timestamp) {
  if (baseTime == 0) baseTime = performance.now();
  let mediaTime = performance.now() - baseTime;
  return Math.max(0, timestamp / 1000 - mediaTime);
}

async function renderFrame() {
  underflow = pendingFrames.length == 0;
  if (underflow) return;

  const frame = pendingFrames.shift();
  const timeUntilNextFrame = calculateTimeUntilNextFrame(frame.timestamp);
  await new Promise((r) => {
    setTimeout(r, timeUntilNextFrame);
  });
  ctx.drawImage(frame, 0, 0);
  frame.close();
  setTimeout(renderFrame, 0);
}
```

### H.264 Configuration (AVCC vs Annex B)

```javascript
// AVCC format - requires description blob
const config = {
  codec: "avc1.42001e",
  description: avccBinaryBlob,  // Required for AVCC
  codedWidth: 1280,
  codedHeight: 720,
};

// Alternative: Annex B format avoids needing description blob
encoderConfig.avc = { format: "annexb" };
```

### Feature Detection

```javascript
if ('VideoEncoder' in window) {
  // WebCodecs API is supported.
}
// Note: WebCodecs only available in secure contexts
// Check self.isSecureContext
```

---

## 11. Key Gotchas & Lessons Learned

### Memory Management

1. **`VideoFrame.close()` is MANDATORY** - Every VideoFrame holds GPU memory. Failure to close = GPU memory leak. Close immediately after use or after converting to ImageBitmap.

2. **VideoFrame -> ImageBitmap pattern**: Convert immediately, close the VideoFrame, cache the ImageBitmap instead:
   ```javascript
   const bitmap = await createImageBitmap(frame);
   frame.close();  // Release GPU memory immediately
   // Cache `bitmap` instead - it's in CPU memory
   ```

3. **1080p frame = ~4MB, 4K frame = ~16MB** - Budget your cache carefully.

4. **Transfer ImageBitmaps** between threads: `postMessage(bitmap, [bitmap])` for zero-copy transfer.

### Decoder Behavior

5. **After `flush()` or `configure()`, next chunk MUST be keyframe** - This is enforced. Violation throws DOMException.

6. **`reset()` is synchronous, `flush()` is async** - Use `reset()` for seeks (instant), `flush()` to drain the pipeline.

7. **Chrome reclaims idle decoders after ~5s** - Need recovery logic to re-configure if decoder goes idle.

8. **B-frames: DTS != PTS** - Samples need reordering. `sample.cts` (composition time) is what you want for display order, not `sample.dts` (decode time).

9. **Parsing is 10-100x faster than decoding** - Use `decodeQueueSize` for backpressure to avoid overwhelming the decoder.

### Seeking

10. **No built-in seek in WebCodecs** - You must implement it yourself using the demuxer's sample index.

11. **Worst-case seek latency** = decoding an entire GOP (e.g., 250 frames for a 10-second GOP at 25fps). Cache decoded frames to avoid this.

12. **mp4box.js `seek(time, useRap=true)`** - Returns the file offset of the nearest Random Access Point. Use `getTrackSamplesInfo()` to get sample metadata including `is_rap` (keyframe indicator).

13. **Don't call `seek()` inside `onSamples()`** - This causes recursive callbacks and system freezes. Filter samples by timestamp instead.

### Codec Specifics

14. **H.265/HEVC requires `description`** in VideoDecoderConfig when not using Annex B format.

15. **VP8 codec string quirk**: Browser doesn't support full `vp08.00.41.08`, only `vp8`.

16. **WebCodecs do not handle video rotation** - You must rotate manually.

17. **Canvas uses RGB/RGBA, video frames often arrive in YUV** - Conversion may be needed for raw pixel manipulation.

### Browser Compatibility

18. **Chrome 94+, Edge 94+, Opera 80+, Firefox 130+, Safari 16.4+** support VideoDecoder.
19. **Safari does NOT support AudioDecoder** (only in Safari Technology Preview as of May 2025).
20. **WebCodecs is 3x+ faster** than WebAssembly-based solutions for decoding.

---

## 12. Synthesized Implementation Strategy

Based on all research, here is the recommended approach for frame-accurate scrubbing:

### Phase 1: Demuxing & Sample Index

```javascript
// Use mp4box.js to build a complete sample index
const file = MP4Box.createFile();
let samples = [];  // Store all sample metadata

file.onSamples = (trackId, ref, sampleBatch) => {
  for (const sample of sampleBatch) {
    samples.push({
      number: sample.number,
      timestamp: 1e6 * sample.cts / sample.timescale,  // microseconds
      duration: 1e6 * sample.duration / sample.timescale,
      isKeyframe: sample.is_sync,
      size: sample.size,
      data: sample.data,  // or store reference for lazy loading
    });
  }
};
```

### Phase 2: Keyframe Index

```javascript
// Build keyframe index for O(log n) seeking
const keyframeIndex = samples
  .filter(s => s.isKeyframe)
  .map(s => ({ timestamp: s.timestamp, sampleNumber: s.number }));

function findNearestKeyframe(targetTimestamp) {
  // Binary search for the last keyframe at-or-before target
  let lo = 0, hi = keyframeIndex.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (keyframeIndex[mid].timestamp <= targetTimestamp) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return keyframeIndex[Math.max(0, hi)];
}
```

### Phase 3: Seek-to-Frame

```javascript
async function seekToTimestamp(targetTimestamp) {
  const keyframe = findNearestKeyframe(targetTimestamp);

  // Reset decoder and reconfigure
  decoder.reset();
  decoder.configure(decoderConfig);

  // Decode from keyframe to target, discarding intermediate frames
  let targetFrame = null;
  const tempDecoder = new VideoDecoder({
    output(frame) {
      if (frame.timestamp >= targetTimestamp) {
        if (!targetFrame) {
          targetFrame = frame;  // Keep the target frame
        } else {
          frame.close();  // Close frames past target
        }
      } else {
        frame.close();  // Discard frames before target
      }
    },
    error(e) { console.error(e); }
  });

  tempDecoder.configure(decoderConfig);

  // Feed chunks from keyframe to target
  const startIdx = keyframe.sampleNumber;
  for (let i = startIdx; i < samples.length; i++) {
    const sample = samples[i];
    tempDecoder.decode(new EncodedVideoChunk({
      type: sample.isKeyframe ? 'key' : 'delta',
      timestamp: sample.timestamp,
      duration: sample.duration,
      data: sample.data
    }));

    if (sample.timestamp >= targetTimestamp) break;
  }

  await tempDecoder.flush();
  return targetFrame;  // Caller must close() when done
}
```

### Phase 4: Frame Cache (Sliding Window)

```javascript
class FrameCache {
  constructor(maxSizeBytes = 500 * 1024 * 1024) {  // 500MB budget
    this.cache = new Map();  // timestamp -> ImageBitmap
    this.maxSize = maxSizeBytes;
    this.currentSize = 0;
    this.accessOrder = [];  // LRU tracking
  }

  async put(timestamp, videoFrame) {
    const bitmap = await createImageBitmap(videoFrame);
    videoFrame.close();  // Release GPU memory immediately

    const frameSize = bitmap.width * bitmap.height * 4;  // ~RGBA

    // Evict if needed
    while (this.currentSize + frameSize > this.maxSize && this.accessOrder.length > 0) {
      const oldest = this.accessOrder.shift();
      const oldBitmap = this.cache.get(oldest);
      if (oldBitmap) {
        oldBitmap.close();
        this.cache.delete(oldest);
        this.currentSize -= oldBitmap.width * oldBitmap.height * 4;
      }
    }

    this.cache.set(timestamp, bitmap);
    this.currentSize += frameSize;
    this.accessOrder.push(timestamp);
  }

  get(timestamp) {
    const bitmap = this.cache.get(timestamp);
    if (bitmap) {
      // Move to end of LRU
      this.accessOrder = this.accessOrder.filter(t => t !== timestamp);
      this.accessOrder.push(timestamp);
    }
    return bitmap;
  }

  has(timestamp) {
    return this.cache.has(timestamp);
  }
}
```

### Phase 5: Putting It Together

```javascript
async function scrubToTime(targetTimestamp) {
  // Check cache first
  const cachedFrame = frameCache.get(targetTimestamp);
  if (cachedFrame) {
    ctx.drawImage(cachedFrame, 0, 0);
    return;
  }

  // Seek and decode to target
  const frame = await seekToTimestamp(targetTimestamp);
  if (frame) {
    // Cache as ImageBitmap and render
    const bitmap = await createImageBitmap(frame);
    frame.close();
    frameCache.put(targetTimestamp, bitmap);
    ctx.drawImage(bitmap, 0, 0);
  }
}
```

---

## Source URLs

### GitHub Repositories
- [w3c/webcodecs](https://github.com/w3c/webcodecs) - Official WebCodecs spec and samples
- [benfoxall/scrub](https://github.com/benfoxall/scrub) - Video scrubbing with WebCodecs
- [diffusionstudio/webcodecs-scroll-sync](https://github.com/diffusionstudio/webcodecs-scroll-sync) - Scroll-synchronized video
- [bilibili/web-demuxer](https://github.com/bilibili/web-demuxer) - WebAssembly demuxer for WebCodecs
- [gpac/mp4box.js](https://github.com/gpac/mp4box.js) - JavaScript MP4 demuxer
- [abhishekcghosh/experiment-video-scrub](https://github.com/abhishekcghosh/experiment-video-scrub) - Video scrubbing experiments

### Documentation & Guides
- [Chrome Developers - WebCodecs Best Practices](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs)
- [MDN WebCodecs API](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API)
- [W3C WebCodecs Samples](https://w3c.github.io/webcodecs/samples/)
- [Remotion - Seeking](https://www.remotion.dev/docs/media-parser/seeking)
- [Remotion - WebCodecs Misconceptions](https://www.remotion.dev/docs/webcodecs/misconceptions)
- [Mediabunny](https://mediabunny.dev/)

### Key W3C Issues
- [#87 - Seek to target video frame number](https://github.com/w3c/webcodecs/issues/87)
- [#257 - Add seeking example to explainer](https://github.com/w3c/webcodecs/issues/257)
- [#396 - Frame-stepping / random access seeking](https://github.com/w3c/webcodecs/issues/396)
- [#698 - Flushing without invalidating pipeline](https://github.com/w3c/webcodecs/issues/698)
- [#867 - Keyframe required after configure/flush](https://github.com/w3c/webcodecs/issues/867)
- [#27 - Backpressure/buffering for hardware decoders](https://github.com/w3c/webcodecs/issues/27)
- [mp4box.js #374 - Extract frames given start/end time](https://github.com/gpac/mp4box.js/issues/374)

### Demos & Live Examples
- [W3C MP4 Decode Sample](https://w3c.github.io/webcodecs/samples/video-decode-display/)
- [W3C Audio-Video Player Sample](https://w3c.github.io/webcodecs/samples/audio-video-player/audio_video_player.html)
- [Video Scrub Playground](https://video-scrub.playground.ghosh.dev/)
- [Frame-Accurate Scrubbing Demo](https://jordicenzano.github.io/frame-accurate-scrubbing/)

### Articles
- [WebCodecs Video Scroll Synchronization Tutorial (Medium)](https://lionkeng.medium.com/a-tutorial-webcodecs-video-scroll-synchronization-8b251e1a1708)
- [Playing with Video Scrubbing Animations](https://www.ghosh.dev/posts/playing-with-video-scrubbing-animations-on-the-web/)
- [Building a Video Editor on the Frontend](https://dev.to/danielfulop/building-a-video-editor-completely-on-the-frontend-ffmpeg-webcodecs-webassembly-and-react-1cfb)
- [Sling Academy - Decode and Encode Video with WebCodecs](https://www.slingacademy.com/article/decode-and-encode-video-with-the-webcodecs-api-in-javascript/)
- [HN: Video editor built with WebCodecs](https://news.ycombinator.com/item?id=29393997)
