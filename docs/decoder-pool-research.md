# WebCodecs Decoder Pool Research

> Research compiled 2026-03-08. Focused on multiple/pooled VideoDecoder implementations, backpressure, lifecycle management, and real-world patterns.

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Key Finding: No Public Multi-Decoder Pool Implementations Exist](#key-finding)
3. [W3C Spec: Multiple Decoder Instance Support](#spec-support)
4. [VideoDecoder State Machine & Lifecycle](#state-machine)
5. [Backpressure & decodeQueueSize Patterns](#backpressure)
6. [Flush / Reset / Recovery Patterns](#flush-reset-recovery)
7. [Decoder Reclamation & Keep-Alive](#reclamation)
8. [Error Recovery & Decoder Recreation](#error-recovery)
9. [Hardware Acceleration & Instance Limits](#hardware-limits)
10. [Frame Caching: VideoFrame to ImageBitmap](#frame-caching)
11. [Real-World Implementations](#real-implementations)
12. [Remotion's Decoder Wrapper](#remotion)
13. [Synthesized Decoder Pool Architecture](#synthesized-architecture)
14. [Sources](#sources)

---

## Executive Summary <a id="executive-summary"></a>

After extensive searching across GitHub, W3C specs, Chrome developer docs, MDN, StackOverflow, and various WebCodecs projects, the key finding is:

**No public, open-source implementation of a WebCodecs decoder pool (multiple simultaneous VideoDecoder instances for performance) exists.** The concept of a "decoder pool" for WebCodecs is essentially novel territory.

However, the research yielded substantial information about:
- How the spec supports multiple independent decoder instances
- Backpressure management via `decodeQueueSize` and `dequeue` events
- Flush/reset lifecycle and keyframe requirements
- Decoder reclamation behavior in Chrome
- Error recovery constraints (errors are fatal - decoder must be recreated)
- Hardware vs software decoder tradeoffs
- Practical patterns from W3C samples, Remotion, Facebook, and Tango ADB/scrcpy

---

## Key Finding: No Public Multi-Decoder Pool Implementations Exist <a id="key-finding"></a>

Despite searching for:
- `"decoder pool"` + WebCodecs
- `"multiple decoders"` + VideoDecoder
- `"dual decoder"` / `"decoder switch"` patterns
- GitHub code searches for `decoderPool`, `decoders[`, `activeDecoder`, `pendingDecoder`
- Video editor implementations using multiple decoders
- Decoder pooling strategies in Chromium source

**No results returned actual working code that uses multiple VideoDecoder instances in a pool for performance.** The W3C samples, Facebook's webcodecs-capture-play, Tango ADB's scrcpy decoder, Remotion, Rendley, and other implementations all use a single VideoDecoder instance per video stream.

This means our decoder pool architecture will be a first-of-its-kind implementation.

---

## W3C Spec: Multiple Decoder Instance Support <a id="spec-support"></a>

Source: [W3C WebCodecs Spec](https://www.w3.org/TR/webcodecs/)

The spec explicitly supports multiple independent decoder instances:

> "Each codec instance has a control message queue stored in an internal slot named `[[control message queue]]`"
>
> "Each codec instance has a unique codec task source."

Each decoder maintains:
- Its own **control message queue** (configure, decode, flush messages)
- Its own **codec work queue** (parallel queue for actual decode operations)
- Independent **decodeQueueSize** tracking
- Independent **state** (`unconfigured` / `configured` / `closed`)

Multiple instances can process work **simultaneously** without interference, though each maintains sequential control message processing within its own queue.

### Execution Model

> "The execution environment of the codec implementation is defined by the user agent, with possibilities including sequentially or in parallel on an internal thread pool, or on a hardware acceleration unit (e.g., a GPU)."

### Resource Warning

> "Resources including CPU memory, GPU memory, and exclusive handles to specific decoding/encoding hardware MAY be allocated by the User Agent... Such resources MAY be quickly exhausted and SHOULD be released immediately when no longer in use."

### Codec Saturation

> "The state of an underlying codec implementation where the number of active decoding or encoding requests has reached an implementation specific maximum such that it is temporarily unable to accept more work. The maximum may be any value greater than 1, including infinity (no maximum)."

When saturated, decode messages return `"not processed"` and remain queued.

---

## VideoDecoder State Machine & Lifecycle <a id="state-machine"></a>

Source: [MDN VideoDecoder](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder), [W3C Spec](https://www.w3.org/TR/webcodecs/)

### States

| State | Description |
|-------|-------------|
| `"unconfigured"` | Initial state, not ready for decoding |
| `"configured"` | Has valid configuration, ready to decode |
| `"closed"` | Permanently unusable, resources released |

### Valid Transitions

```
unconfigured --[configure()]--> configured
configured   --[configure()]--> configured  (reconfigure)
configured   --[reset()]-----> unconfigured
configured   --[close()]-----> closed
unconfigured --[close()]-----> closed
configured   --[error]-------> closed  (FATAL - cannot recover!)
```

### Critical: Error = Death

From [Issue #656](https://github.com/w3c/webcodecs/issues/656):

> "Currently, as soon as one frame fails to decode, the entire decoder becomes unusable - it is not even possible to reconfigure and start at the next key-frame; the decoder must be entirely recreated to continue."

This is by design for security reasons. Dale Curtis (Chromium):

> "For security reasons all errors in Chromium's software decoder are fatal."

**Implication for decoder pool:** When a decoder enters error state, it MUST be discarded and a new one created. The pool must handle this gracefully.

---

## Backpressure & decodeQueueSize Patterns <a id="backpressure"></a>

Sources: [W3C Spec](https://www.w3.org/TR/webcodecs/), [Issue #27](https://github.com/w3c/webcodecs/issues/27), [Issue #864](https://github.com/w3c/webcodecs/issues/864)

### decodeQueueSize

The `decodeQueueSize` read-only property returns the number of pending decode requests in the queue (excluding those being processed or completed).

### dequeue Event

Fires when `decodeQueueSize` has decreased, eliminating the need to poll with `setTimeout()`.

From Chrome's "Intent to Ship" post:

> "The new event eliminates the need for authors to setTimeout() poll to determine when the queue has decreased (i.e. when they should queue up more work)."

### Browser Queue Size Limits (from Issue #864)

| Browser | Video Queue Max | Audio Queue Max |
|---------|----------------|-----------------|
| Chrome  | 1-8 (varies)   | 1               |
| Firefox | 1              | 1               |
| WebKit  | 4              | 1               |

**Critical warning:** If a browser uses an unlimited queue, `decodeQueueSize` will always be 0, and rate-limiting based on it will fail (all frames queue instantly, causing memory exhaustion).

### Backpressure Pattern from W3C Sample (video_renderer.js)

```javascript
// Dual-condition backpressure: check both frame buffer AND decoder queue
if (this.frameBuffer.length < FRAME_BUFFER_TARGET_SIZE &&
    this.decoder.decodeQueueSize < FRAME_BUFFER_TARGET_SIZE) {
  decoder.decode(chunk);
}
```

### Backpressure Pattern from Chrome DevRel

```javascript
// Encoder example - same pattern applies to decoder
if (encoder.encodeQueueSize > 2) {
  // Too many frames in flight, encoder is overwhelmed
  // drop this frame
  frame.close();
} else {
  frameCounter++;
  const insertKeyframe = frameCounter % 150 === 0;
  encoder.encode(frame, { keyFrame: insertKeyframe });
  frame.close();
}
```

### Dan Sanders' Approach (from Issue #27)

> "My current implementation estimates the number of frames buffered internally by the codec (assuming one input chunk = one output chunk), and tries to keep internal buffered frames + output buffered frames below a constant."

Resolution: `decodeQueueSize` was designed to fit well with the streams backpressure model.

---

## Flush / Reset / Recovery Patterns <a id="flush-reset-recovery"></a>

Sources: [Issue #220](https://github.com/w3c/webcodecs/issues/220), [Issue #698](https://github.com/w3c/webcodecs/issues/698), [Issue #867](https://github.com/w3c/webcodecs/issues/867)

### flush() Behavior

- **Async**: Appends a flush control message to the queue
- **Completes all pending work**: Waits for all queued decode requests to finish
- **Sets `[[key chunk required]]` to `true`**: Next decode() call MUST provide a keyframe
- **Returns a Promise**: Resolves when all pending work completes

```javascript
// Standard flush pattern
await decoder.flush();
// MUST feed a keyframe next!
decoder.decode(keyframeChunk);
```

### reset() Behavior

- **Synchronous**: Immediately aborts all pending work
- **Purges everything**: Control message queue, pending callbacks, all state
- **Sets state to `"unconfigured"`**: Must call configure() again before decode()
- **Does NOT close the decoder**: Can be reused after reconfiguration
- **Rejects pending flush promises** with `AbortError`

```javascript
// Reset + reconfigure pattern for seeking
decoder.reset();
decoder.configure(config);
// MUST feed a keyframe next
decoder.decode(keyframeChunk);
```

### flush() vs reset() Decision Matrix

| Scenario | Use | Reason |
|----------|-----|--------|
| End of stream | `flush()` | Need all remaining frames output |
| Seek to new position | `reset()` + `configure()` | Abandon in-flight work immediately |
| Timeline scrub (rapid) | `reset()` + `configure()` | Don't wait for old frames |
| Pause then resume (same position) | Neither | Keep decoder warm |

### Keyframe Requirements After flush()

From [Issue #220](https://github.com/w3c/webcodecs/issues/220) resolution (PR #247):

> Requires keyframes after `flush()` and `configure()`. Allows optional implementation-level frame validation without mandating it globally.

Platform behavior varies:
- **VideoToolbox (macOS)**: Could continue mid-stream after flush without keyframe
- **FFmpeg H.264**: Potentially could continue using error recovery
- **Most others**: Strictly require keyframes post-flush

The spec mandates keyframe requirement for cross-browser consistency.

### Flush Pipeline Issue (Issue #698)

Problem: For variable-rate streams, flush() destroys the decode pipeline. User wanted to flush pending output frames without requiring a keyframe next.

> Roger Sanders: "after a flush, I can only provide a key frame. Not so good."

Resolution: Identified as a Chromium implementation bug in `h265_decoder.cc` rather than a spec issue. The `optimizeForLatency` config option exists but has weak normative language.

---

## Decoder Reclamation & Keep-Alive <a id="reclamation"></a>

Sources: [Issue #424](https://github.com/w3c/webcodecs/issues/424), [Issue #363](https://github.com/w3c/webcodecs/issues/363)

### Chrome Reclaims Idle Decoders

Chrome will reclaim (destroy) VideoDecoder instances that have been idle for approximately **5 seconds**. This is a significant concern for video editor applications.

From [Issue #424](https://github.com/w3c/webcodecs/issues/424):

> Dan Sanders: "There is no way to guarantee that a codec is available forever; it could be reclaimed due to resource pressure, the loss of a graphics context, or other reasons."

### Reclamation Triggers

- **Idle timeout**: ~5s of inactivity
- **Background tab**: Chrome may reclaim decoders in background tabs
- **Resource pressure**: System-wide GPU/memory pressure
- **Graphics context loss**: GPU reset or driver crash

### Workarounds

1. **Build recovery into your app**: Implement seek-to-keyframe recovery when decoder is lost
2. **Chrome development flag**: `--disable-features=ReclaimInactiveWebCodecs`
3. **Foreground priority**: Chrome explored disabling reclamation for foreground windows (bug #1279707)

### Background Tab Reclamation (Issue #363)

Dan Sanders explained why consistent reclamation exists:

> "Available platform codecs on mobile are limited; background codec holding prevents active apps from functioning."

Mid-GOP reclamation complicates recovery because developers must restart at the previous keyframe. Chrome's `<video>` has exceptions for long keyframe intervals, but WebCodecs lacks these.

### Implications for Decoder Pool

- Pool must handle decoder reclamation gracefully
- Idle decoders in the pool will be reclaimed after ~5s
- Consider keeping decoders "warm" by periodically feeding them, OR
- Accept reclamation and implement fast decoder recreation
- On mobile, resource limits are tighter - may need fewer pooled decoders

---

## Error Recovery & Decoder Recreation <a id="error-recovery"></a>

Sources: [Issue #656](https://github.com/w3c/webcodecs/issues/656), [Discussion #680](https://github.com/w3c/webcodecs/discussions/680)

### Errors Are Fatal

When a VideoDecoder encounters a decode error, it transitions to the `"closed"` state. This is **permanent and irrecoverable**.

> Dale Curtis (Chromium): "For security reasons all errors in Chromium's software decoder are fatal."

You cannot call `configure()` or `reset()` on a closed decoder - both throw `InvalidStateError`.

### Recovery Pattern: Recreate the Decoder

```javascript
function createDecoder(config) {
  const decoder = new VideoDecoder({
    output(frame) {
      handleDecodedFrame(frame);
    },
    error(e) {
      console.error('Decoder error:', e);
      // Decoder is now in "closed" state - must recreate
      recoverDecoder(config);
    }
  });
  decoder.configure(config);
  return decoder;
}

function recoverDecoder(config) {
  // Create fresh decoder
  const newDecoder = createDecoder(config);
  // Seek to nearest keyframe and resume
  seekToNearestKeyframe();
}
```

### Platform Concerns

Paul Adenot (Mozilla) raised practical issues:

> "On platforms with decoder concurrency limits, recreating decoders risks resource exhaustion."

### VideoDecoder Stalling (Discussion #680)

Common causes of stalls:
1. **Unreleased VideoFrames**: Not calling `frame.close()` causes GPU memory to build up and decoder to stall waiting for output buffers
2. **Codec reordering**: H.264 with B-frames buffers 4-16 frames before output
3. **Hardware decoder output buffer limits**: Hardware decoders have limited output buffers

Solutions:
- **Always call `frame.close()`** after converting to ImageBitmap
- Try `hardwareAcceleration: "prefer-software"` to bypass hardware buffer limits
- Queue at least 16 chunks to accommodate reorder windows
- Use VP9/AV1 for simpler 1-in-1-out behavior

---

## Hardware Acceleration & Instance Limits <a id="hardware-limits"></a>

Sources: [Issue #239](https://github.com/w3c/webcodecs/issues/239), [Issue #492](https://github.com/w3c/webcodecs/issues/492), [W3C Spec](https://www.w3.org/TR/webcodecs/)

### HardwareAcceleration Options

```javascript
const config = {
  codec: 'avc1.42001E',
  hardwareAcceleration: 'no-preference', // default
  // Options: 'no-preference' | 'prefer-hardware' | 'prefer-software'
};
```

### Behavior by Option

| Option | Behavior |
|--------|----------|
| `no-preference` | UA decides; automatic fallback from HW to SW on error |
| `prefer-hardware` | In Chrome, treated as requirement - fails if HW unavailable |
| `prefer-software` | Guaranteed consistent behavior, removes HW buffer limits |

### Platform Hardware Decoder Limits

No specific documentation exists for WebCodecs hardware decoder instance limits, but general platform knowledge:

- **Windows (DXVA/D3D11)**: Typically 8-16 concurrent hardware decode sessions (GPU dependent)
- **macOS (VideoToolbox)**: Generally more flexible, but limited by GPU memory
- **Android (MediaCodec)**: Very limited, often 4-8 concurrent decoders depending on SoC
- **Linux (VA-API)**: Similar to Windows, GPU dependent

### Implications for Decoder Pool

For a 2-3 decoder pool:
- **Software decoders** (`prefer-software`): No instance limits, but higher CPU usage
- **Hardware decoders** (`prefer-hardware`): Faster but limited instances
- **Mixed strategy**: Primary decoder uses hardware, lookahead/prefetch uses software
- **`no-preference`** is safest: lets the UA optimize, with automatic fallback

### Practical Observation

> From Chrome developer docs: "Hardware acceleration does not simply imply faster encoding/decoding - it often has higher startup latency but more consistent throughput performance."

This is relevant for decoder pools where decoders may be frequently created/destroyed. Software decoders have lower startup latency.

---

## Frame Caching: VideoFrame to ImageBitmap <a id="frame-caching"></a>

Sources: [Issue #159](https://github.com/w3c/webcodecs/issues/159), [Issue #88](https://github.com/w3c/webcodecs/issues/88), [Chrome DevRel](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs)

### Why Convert to ImageBitmap

VideoFrame objects hold **actual GPU memory**. If not closed promptly:
- GPU memory leaks
- Decoder stalls (waiting for output buffers)
- System becomes unresponsive

Converting to ImageBitmap and immediately closing the VideoFrame is the recommended pattern for caching:

```javascript
async function bufferFrame(frame) {
  // Convert to ImageBitmap immediately
  const bitmap = await createImageBitmap(frame);
  // Release GPU memory NOW
  frame.close();
  // Cache the bitmap (regular CPU memory, manageable)
  frameCache.set(frame.timestamp, bitmap);
}
```

### Memory Characteristics

| Object | Memory Type | Size (1080p) | Size (4K) |
|--------|-------------|-------------|-----------|
| VideoFrame | GPU memory | ~4MB | ~16MB |
| ImageBitmap | CPU/GPU shared | ~8MB (RGBA) | ~33MB (RGBA) |

### Rendering Options (from Tango ADB/scrcpy)

Fallback chain for rendering VideoFrames or ImageBitmaps:

1. **WebGPU** (best performance, newest)
2. **WebGL** via `texImage2D(frame)` or `WEBGL_webcodecs_video_frame` extension
3. **Canvas2D** via `drawImage(frame, 0, 0)` or `ImageBitmapRenderingContext`

### Frame Lifecycle Pattern from W3C Sample

```javascript
// From video_renderer.js
class VideoRenderer {
  constructor() {
    this.decoder = new VideoDecoder({
      output: this.bufferFrame.bind(this),
      error: e => console.error(e),
    });
    this.frameBuffer = [];
  }

  bufferFrame(frame) {
    this.frameBuffer.push(frame);
  }

  chooseFrame(timestamp) {
    // Select temporally closest frame, close stale ones
    let bestFrame = null;
    let bestDelta = Infinity;
    const keepFrames = [];

    for (const frame of this.frameBuffer) {
      const delta = Math.abs(frame.timestamp - timestamp);
      if (delta < bestDelta) {
        if (bestFrame) bestFrame.close(); // Release stale
        bestFrame = frame;
        bestDelta = delta;
      } else {
        frame.close(); // Release stale
      }
    }
    this.frameBuffer = keepFrames;
    return bestFrame;
  }
}
```

---

## Real-World Implementations <a id="real-implementations"></a>

### W3C Audio-Video Player Sample

Source: [W3C WebCodecs Samples](https://w3c.github.io/webcodecs/samples/)

Architecture:
```
Main Thread                          Worker Thread
-----------                          -------------
OffscreenCanvas transfer ------>     MediaWorker
Audio via SharedArrayBuffer          ├── MP4PullDemuxer (mp4box.js)
Play/Pause/TimeUpdate messages       ├── VideoRenderer (VideoDecoder)
                                     └── AudioRenderer (AudioDecoder)
```

**Demuxer backpressure**: Maintains `readySamples` buffer of 50 samples. Calls `source.stop()` when buffer exceeds threshold, `source.start()` when depleted.

**Decoder backpressure**: Dual condition - `frameBuffer.length < TARGET && decoder.decodeQueueSize < TARGET`

### Facebook webcodecs-capture-play

Source: [GitHub](https://github.com/facebookexperimental/webcodecs-capture-play)

Architecture:
```
Demuxer --> Jitter Buffer --> Video Decoder Worker --> Render Buffer --> Canvas
```

Key patterns:
- **Worker-based decoder**: Video decoder runs in dedicated WebWorker (`video_decoder.js`)
- **Discontinuity handling**: "If it detects a discontinuity, drops all video frames until next IDR frame"
- **Render buffer**: Stores decoded frames, retrieves by timestamp, auto-drops frames with timestamps older than requested
- **Jitter buffer**: Sorts by ascending sequence ID upstream of decoder

### Tango ADB / scrcpy WebCodecs Decoder

Source: [Tango ADB Docs](https://tangoadb.dev/scrcpy/video/web-codecs/)

Worker-based implementation with WebGL rendering:

```javascript
// Main thread
const canvas = document.getElementById("canvas");
const offscreenCanvas = canvas.transferControlToOffscreen();
const worker = new Worker("worker.js");
worker.postMessage(
  { codec: ScrcpyVideoCodecId.H264, canvas: offscreenCanvas, stream: videoPacketStream },
  [offscreenCanvas, videoPacketStream]
);

// Worker thread
import { WebGLVideoFrameRenderer, WebCodecsVideoDecoder }
  from "@yume-chan/scrcpy-decoder-webcodecs";

self.addEventListener("message", (e) => {
  const { codec, canvas, stream } = e.data;
  const renderer = new WebGLVideoFrameRenderer(canvas);
  const decoder = new WebCodecsVideoDecoder({ codec, renderer });
  decoder.sizeChanged(({ width, height }) => { postMessage({ width, height }); });
  void stream.pipeTo(decoder.writable).catch(console.error);
});
```

Key: Uses WritableStream integration - `stream.pipeTo(decoder.writable)` - clean stream-based API.

### benfoxall/scrub - Video Scrubbing

Source: [GitHub](https://github.com/benfoxall/scrub)

Derived from W3C MP4 decode sample. Implements frame-accurate scrubbing by:
- Decoding from nearest keyframe on each scrub position
- Using flush() to ensure target frame is output
- No frame caching (re-decodes on each scrub)

### Replit Video Rendering Engine

Source: [Replit Blog](https://blog.replit.com/browsers-dont-want-to-be-cameras)

Key patterns:
- **10-frame lookahead window** for decoding
- **LibAVJS polyfill fallback**: `LibAVWebCodecs.getVideoDecoder()` prefers native, falls back to WASM
- **Fragmented MP4** for incremental parsing with mp4box.js
- Replaces `<video>` with `<canvas>` rendering decoded frames

---

## Remotion's Decoder Wrapper <a id="remotion"></a>

Source: [Remotion Docs - createVideoDecoder()](https://www.remotion.dev/docs/webcodecs/create-video-decoder)

Remotion wraps the native VideoDecoder with enhanced lifecycle management:

```typescript
import { createVideoDecoder } from '@remotion/webcodecs';

const decoder = await createVideoDecoder({
  track,
  onFrame: (frame) => { /* process frame */ },
  onError: (error) => { /* handle error */ },
  controller: webcodecsController(), // optional pause/resume/abort
});
```

### Key Enhancements Over Native API

| Method | Purpose |
|--------|---------|
| `waitForQueueToBeLessThan(n)` | Promise-based backpressure - resolves when queue < n |
| `flush()` | Enhanced: clears queue AND waits for all frame callbacks |
| `reset()` | Enhanced: clears queue and reconfigures decoder |
| `close()` | Closes the decoder |
| `checkReset()` | Returns `wasReset()` function to detect if decoder was reset between async operations |

### Backpressure Pattern

```typescript
await parseMedia({
  src: 'https://example.com/video.mp4',
  onVideoTrack: async ({ track }) => {
    const decoder = await createVideoDecoder({
      track,
      onFrame: console.log,
      onError: console.error,
    });

    return async (sample) => {
      // Wait until queue is manageable before feeding more
      await decoder.waitForQueueToBeLessThan(10);
      await decoder.decode(sample);

      return async () => {
        await decoder.flush();
        decoder.close();
      };
    };
  },
});
```

### Reset Detection Pattern (for seeking/scrubbing)

```typescript
return async (sample) => {
  const { wasReset } = decoder.checkReset();

  await decoder.waitForQueueToBeLessThan(10);
  if (wasReset()) return; // Decoder was reset while waiting - abort this sample

  await decoder.decode(sample);
  if (wasReset()) return; // Decoder was reset during decode - abort

  return async () => {
    if (wasReset()) return;
    await decoder.flush();
    decoder.close();
  };
};
```

### Notable Design Decisions

- **`dequeue` event is NOT used** due to browser inconsistencies
- **`onFrame` callback is awaited**: Queue decrements only after callback resolves
- **Accepts both `EncodedVideoChunk` and `EncodedVideoChunkInit`**: Flexibility
- **`decode()` returns a Promise**: Unlike native API which returns void

> Note: Remotion WebCodecs is being phased out in favor of "Mediabunny"

---

## Synthesized Decoder Pool Architecture <a id="synthesized-architecture"></a>

Based on all research findings, here is a synthesized architecture for a multi-decoder pool:

### Pool Design

```javascript
class DecoderPool {
  constructor(config, options = {}) {
    this.config = config;
    this.maxDecoders = options.maxDecoders || 3;
    this.queueThreshold = options.queueThreshold || 5;
    this.decoders = new Map(); // id -> { decoder, state, purpose }
  }

  createDecoder(purpose = 'active') {
    const id = crypto.randomUUID();
    const decoder = new VideoDecoder({
      output: (frame) => this.handleFrame(id, frame),
      error: (e) => this.handleError(id, e),
    });
    decoder.configure(this.config);
    this.decoders.set(id, { decoder, state: 'idle', purpose });
    return id;
  }

  handleError(id, error) {
    console.error(`Decoder ${id} error:`, error);
    // Decoder is now CLOSED - must discard and recreate
    this.decoders.delete(id);
    // Recreate if this was the active decoder
    const entry = this.decoders.get(id);
    if (entry?.purpose === 'active') {
      this.createDecoder('active');
      // Must seek to keyframe and re-feed
    }
  }

  async seekWithLookahead(targetTimestamp, samples) {
    // 1. Reset active decoder for current position
    const activeId = this.getActiveDecoder();
    const active = this.decoders.get(activeId);
    active.decoder.reset();
    active.decoder.configure(this.config);

    // 2. Prepare lookahead decoder for next GOP
    const lookaheadId = this.getLookaheadDecoder();
    const lookahead = this.decoders.get(lookaheadId);
    lookahead.decoder.reset();
    lookahead.decoder.configure(this.config);

    // 3. Feed active decoder from nearest keyframe to target
    for (const sample of samples.currentGOP) {
      if (active.decoder.decodeQueueSize < this.queueThreshold) {
        active.decoder.decode(sample);
      }
    }

    // 4. Pre-feed lookahead decoder with next GOP
    for (const sample of samples.nextGOP) {
      if (lookahead.decoder.decodeQueueSize < this.queueThreshold) {
        lookahead.decoder.decode(sample);
      }
    }
  }
}
```

### Decoder Role Strategy

| Decoder | Role | Purpose |
|---------|------|---------|
| Active | Primary playback | Feeds current playback position frames |
| Lookahead | Pre-decode next GOP | Ready for seamless transition when playhead advances |
| Draining | Flushing old decoder | Completing remaining frames from previous position |

### Lifecycle Rules

1. **Active decoder**: Always configured and fed. If error occurs, immediately recreate.
2. **Lookahead decoder**: Pre-configured with next GOP's keyframe. Becomes "active" when playhead reaches its region.
3. **Draining decoder**: Old active decoder completing flush(). Discard after flush completes.
4. **Reclamation recovery**: If Chrome reclaims a decoder (~5s idle), detect via error callback and recreate at next keyframe.
5. **Maximum instances**: Keep to 2-3 to avoid resource exhaustion, especially on mobile.

### Backpressure Strategy

```javascript
async function feedDecoder(decoder, sample) {
  // Wait for queue to drain if saturated
  if (decoder.decodeQueueSize >= MAX_QUEUE_DEPTH) {
    await new Promise(resolve => {
      decoder.addEventListener('dequeue', resolve, { once: true });
    });
  }
  decoder.decode(sample);
}
```

### Frame Output Pipeline

```javascript
async function handleDecodedFrame(frame) {
  // Convert to ImageBitmap immediately to free GPU memory
  const bitmap = await createImageBitmap(frame);
  frame.close(); // CRITICAL: always close VideoFrame

  // Store in sliding window cache
  frameCache.set(frame.timestamp, bitmap);

  // Evict old frames outside the cache window
  evictOutsideWindow(currentPlayhead, CACHE_WINDOW_SIZE);
}
```

### Hardware Acceleration Strategy for Pool

```javascript
const primaryConfig = {
  codec: 'avc1.42001E',
  codedWidth: 1920,
  codedHeight: 1080,
  hardwareAcceleration: 'prefer-hardware', // Fast primary playback
};

const lookaheadConfig = {
  ...primaryConfig,
  hardwareAcceleration: 'prefer-software', // Reliable, no HW limits
};
```

### Key Considerations

1. **B-frame reordering**: DTS != PTS. Output order may differ from input order. Sort by PTS in the frame cache.
2. **Keyframe requirements**: After reset()+configure() or flush(), MUST feed a keyframe first.
3. **VideoFrame.close()**: ALWAYS call immediately after converting to ImageBitmap. GPU memory leak is the #1 cause of decoder stalls.
4. **Chrome reclamation**: Accept it will happen. Design for fast recovery.
5. **Queue size monitoring**: Use both `decodeQueueSize` and frame buffer size for dual-condition backpressure.
6. **Error = death**: Any decode error closes the decoder permanently. Must recreate.

---

## Sources <a id="sources"></a>

### W3C Specifications & Official Documentation
- [W3C WebCodecs Specification](https://www.w3.org/TR/webcodecs/)
- [WebCodecs Explainer](https://github.com/w3c/webcodecs/blob/main/explainer.md)
- [WebCodecs API - MDN](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API)
- [VideoDecoder - MDN](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder)
- [VideoDecoder: decodeQueueSize - MDN](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder/decodeQueueSize)
- [VideoDecoder: state - MDN](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder/state)
- [Video processing with WebCodecs - Chrome DevRel](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs)
- [W3C WebCodecs API Samples](https://w3c.github.io/webcodecs/samples/)

### W3C GitHub Issues (Detailed Discussions)
- [Issue #27: Backpressure/buffering for hardware decoders](https://github.com/w3c/webcodecs/issues/27)
- [Issue #55: VideoFrames output order (DTS vs PTS)](https://github.com/w3c/webcodecs/issues/55)
- [Issue #87: Seek to target video frame number](https://github.com/w3c/webcodecs/issues/87)
- [Issue #159: createImageBitmap(videoFrame) semantics](https://github.com/w3c/webcodecs/issues/159)
- [Issue #220: Clarify flush() behavior](https://github.com/w3c/webcodecs/issues/220)
- [Issue #239: HardwareAcceleration enum design](https://github.com/w3c/webcodecs/issues/239)
- [Issue #363: Active background codecs shouldn't be reclaimed](https://github.com/w3c/webcodecs/issues/363)
- [Issue #396: Frame-stepping / random access seeking](https://github.com/w3c/webcodecs/issues/396)
- [Issue #399: Configuring VideoDecoder scalability (SVC)](https://github.com/w3c/webcodecs/issues/399)
- [Issue #424: How to keep decoder alive in a video editor](https://github.com/w3c/webcodecs/issues/424)
- [Issue #650: Recovery Point SEI as H.264 keyframe](https://github.com/w3c/webcodecs/issues/650)
- [Issue #656: Allow decoder to ignore corrupted frames](https://github.com/w3c/webcodecs/issues/656)
- [Issue #698: Flushing output queue WITHOUT invalidating pipeline](https://github.com/w3c/webcodecs/issues/698)
- [Issue #724: decodeQueueSize not updated on dequeue event task](https://github.com/w3c/webcodecs/issues/724)
- [Issue #732: 1-in-1-out decoding for H.264](https://github.com/w3c/webcodecs/issues/732)
- [Issue #864: decodeQueueSize/encodeQueueSize compatibility](https://github.com/w3c/webcodecs/issues/864)
- [Issue #867: Keyframe required after configure/flush](https://github.com/w3c/webcodecs/issues/867)
- [Discussion #680: VideoDecoder stalls](https://github.com/w3c/webcodecs/discussions/680)

### Chromium Internals
- [Chromium blink-dev: WebCodecs dequeue event](https://groups.google.com/a/chromium.org/g/blink-dev/c/fjC02PGAswo)
- [Chromium media-dev: WebCodecs discussion](https://groups.google.com/a/chromium.org/g/media-dev/c/KU8OJE_s8Yk)
- [Chromium MojoVideoDecoder source](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/media/mojo/clients/mojo_video_decoder.cc)
- [Chrome flag: `--disable-features=ReclaimInactiveWebCodecs`](https://github.com/w3c/webcodecs/issues/424)

### Real-World Implementations
- [W3C WebCodecs Samples (video_renderer.js, mp4_pull_demuxer.js)](https://github.com/w3c/webcodecs/tree/main/samples)
- [Facebook webcodecs-capture-play](https://github.com/facebookexperimental/webcodecs-capture-play)
- [Tango ADB / scrcpy WebCodecs decoder](https://tangoadb.dev/scrcpy/video/web-codecs/)
- [@yume-chan/scrcpy-decoder-webcodecs (npm)](https://www.npmjs.com/package/@yume-chan/scrcpy-decoder-webcodecs)
- [benfoxall/scrub - Video scrubbing with WebCodecs](https://github.com/benfoxall/scrub)
- [Remotion createVideoDecoder()](https://www.remotion.dev/docs/webcodecs/create-video-decoder)
- [Remotion WebCodecs misconceptions](https://www.remotion.dev/docs/webcodecs/misconceptions)
- [Rendley SDK - Browser video editor](https://blog.rendley.com/rendering-videos-browser-using-webcodecs-api)
- [libavjs-webcodecs-polyfill](https://github.com/ennuicastr/libavjs-webcodecs-polyfill)
- [Replit video rendering engine](https://blog.replit.com/browsers-dont-want-to-be-cameras)

### Articles & Tutorials
- [webrtcHacks: Real-Time Video Processing with WebCodecs and Streams](https://webrtchacks.com/real-time-video-processing-with-webcodecs-and-streams-processing-pipelines-part-1/)
- [webrtcHacks: Video Frame Processing on the Web](https://webrtchacks.com/video-frame-processing-on-the-web-webassembly-webgpu-webgl-webcodecs-webnn-and-webtransport/)
- [Sitepoint: Video processing in browser with WebCodecs](https://www.sitepoint.com/video-processing-in-browser-with-Web-Codecs/)
- [W3C/SMPTE Workshop: Hello WebCodecs](https://www.w3.org/2021/03/media-production-workshop/talks/chris-cunningham-hello-webcodecs.html)
