# WebCodecs-Based Video Player Projects & Implementations

> Research compiled March 2026. Covers GitHub repos, production implementations, architecture patterns, and technical deep-dives.

---

## Table of Contents

1. [Production-Grade Players & Editors](#1-production-grade-players--editors)
2. [Open-Source Video Editor SDKs](#2-open-source-video-editor-sdks)
3. [Focused WebCodecs Player/Scrubbing Projects](#3-focused-webcodecs-playerscrubbing-projects)
4. [Demuxing Libraries (WebCodecs-First)](#4-demuxing-libraries-webcodecs-first)
5. [Muxing Libraries](#5-muxing-libraries)
6. [W3C Official Samples & References](#6-w3c-official-samples--references)
7. [Architecture Patterns & Deep-Dives](#7-architecture-patterns--deep-dives)
8. [Rendering Approaches & Benchmarks](#8-rendering-approaches--benchmarks)
9. [Audio-Video Synchronization Patterns](#9-audio-video-synchronization-patterns)
10. [Frame-Accurate Seeking & Scrubbing](#10-frame-accurate-seeking--scrubbing)
11. [Memory Management & VideoFrame Lifecycle](#11-memory-management--videoframe-lifecycle)
12. [Key Blog Posts & Tutorials](#12-key-blog-posts--tutorials)
13. [Educational Resources](#13-educational-resources)
14. [Summary: Architecture Comparison Table](#14-summary-architecture-comparison-table)

---

## 1. Production-Grade Players & Editors

### 1.1 Clipchamp (Microsoft) - Production Video Editor

- **URL**: https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html
- **Slides PDF**: https://www.w3.org/2021/03/media-production-workshop/talks/slides/soeren-balko-clipchamp-webcodecs.pdf
- **Case Study**: https://web.dev/case-studies/clipchamp
- **Maturity**: Production (millions of users, acquired by Microsoft)

**Architecture Overview:**
- Three-stage pipeline: Decoder -> Compositor -> Encoder
- FFmpeg compiled to WebAssembly as core processing engine
- Created "codec stubs" inside FFmpeg WASM that call out to JavaScript to use WebCodecs VideoEncoder API
- Workflow: Initialize VideoEncoder -> push raw frames -> pull encoded chunks -> feed back to FFmpeg for container formatting

**Key Technical Insights:**
- Required an "artificial pre-flight dry run" of VideoEncoder to generate SPS/PPS binary units (codec descriptions) before actual encoding
- FFmpeg's synchronous call stack conflicts with WebCodecs' async nature -- had to break synchronous operations into multiple async calls
- Hardware-accelerated processing reduces CPU load significantly
- Client-side processing eliminates cloud costs and preserves privacy

**Feature Requests from Production Use:**
- Active backpressure detection from VideoEncoder objects
- Quality-based tuning (abstract 0-1 scale) rather than bitrate-only controls
- HDR support, broader codec support (HEVC)
- Synchronous WebCodecs API for Workers (would simplify FFmpeg integration)

---

### 1.2 Kapwing - Web Video Editor

- **URL**: https://web.dev/case-studies/kapwing
- **Maturity**: Production (commercial product)

**Architecture Overview:**
- Uses WebCodecs for thumbnail generation and frame extraction
- MP4Box.js for demuxing (encapsulated in a demuxer class)
- Web Workers for offloading heavy computations
- Creates `EncodedVideoChunk` objects from demuxer data, decodes until reaching desired timestamp

**Key Technical Details:**
- Video files contain muxed streams (video, audio, subtitles) -- must demux before WebCodecs can process
- WebCodecs used in web workers for drawing thumbnails across many layers without impacting main thread
- Future plans: play all media using WebCodecs for precise buffering control

---

### 1.3 Rendley SDK - Commercial Video Editor SDK

- **URL**: https://docs.rendley.com/
- **NPM**: https://www.npmjs.com/package/@rendley/sdk
- **Blog**: https://blog.rendley.com/rendering-videos-browser-using-webcodecs-api
- **Maturity**: Production (commercial SDK, v1.11.0)

**Architecture Overview:**
- WebGL for rendering, WebCodecs API for hardware-accelerated encoding/decoding
- WASM-based fallback for environments without WebCodecs
- VideoDecoder replaces traditional seeking (faster -- browser doesn't reconstruct from I-frames)
- VideoEncoder enables direct frame appending without temporary storage
- Supports both client-side and server-side rendering

**Key Design Decisions:**
- Decode and draw each frame at maximum speed, leaving small memory footprint
- WebGL canvas enables advanced effects, filters, and transitions
- UI-agnostic -- can build editors, automation tools, players, etc.

---

## 2. Open-Source Video Editor SDKs

### 2.1 libmedia (zhaohappy) - Full-Featured Media Library

- **GitHub**: https://github.com/zhaohappy/libmedia
- **Stars**: ~343
- **Last Updated**: March 2026 (actively maintained)
- **License**: LGPL v2.1+
- **Tech Stack**: TypeScript (87.2%), C++ (5.7%), WebAssembly

**Architecture Overview:**

```
Main Thread (AVPlayer)
+-- Controls playback state
+-- Manages worker threads
+-- Dispatches events

Worker Threads:
+-- IOPipeline (data fetching/reading)
+-- DemuxPipeline (container format parsing)
+-- AudioDecodePipeline
+-- VideoDecodePipeline
+-- AudioRenderPipeline
+-- VideoRenderPipeline
+-- MSEPipeline (optional)
```

**Data Flow:**
```
Media Source
    |
IOPipeline (URLs, files, custom sources)
    |
DemuxPipeline (parses container, extracts streams)
    +-> Audio packets -> AudioDecodePipeline -> AudioRenderPipeline -> Web Audio API
    +-> Video packets -> VideoDecodePipeline -> VideoRenderPipeline -> Canvas/WebGL/WebGPU
```

**Key Features:**
- **Hybrid codec approach**: WebCodecs (primary) with WASM fallback for unsupported codecs
- **WASM variants**: Baseline (MVP), Atomic (thread support), SIMD (vector accel), 64-bit
- **Threading**: Full multi-threaded with SharedArrayBuffer; graceful fallback to main thread
- **Worker communication**: MessageChannel for control, SharedArrayBuffer for bulk data
- **Rendering backends**: Canvas 2D, WebGL, WebGPU (auto-selected)
- **Audio**: AudioWorklet with buffering, resampling, volume/rate control, pitch-shifting
- **A/V Sync**: Shared time state, configurable jitter buffers (1-4s default), audio drives master clock
- **Format support**: MP4, WebM, MKV, FLV, MPEG-TS, OGG | H.264, HEVC, VVC, AV1, VP8/9 | AAC, MP3, Opus, FLAC
- **Protocols**: HLS, DASH, RTSP, RTMP (input only)

**Why This Matters for Us:**
- Most complete open-source WebCodecs player architecture
- Multi-pipeline worker model is closest to what we're building
- Demonstrates SharedArrayBuffer fallback patterns
- Shows WebCodecs + WASM hybrid codec strategy

---

### 2.2 WebAV (WebAV-Tech) - Video Editing SDK

- **GitHub**: https://github.com/WebAV-Tech/WebAV
- **Stars**: ~2,000
- **Last Updated**: January 2026
- **Tech Stack**: TypeScript (97.2%)

**Architecture Overview:**

Three-layer modular architecture:

1. **av-cliper** (Foundation): IClip abstraction for video/audio/images/subtitles. Sprite system with spatial (position, scale, rotation) and temporal (offset, duration) attributes. Combinator synthesizes multiple sprites into output video.

2. **av-canvas** (Interactive): Canvas UI with sprite manipulation (drag, scale, rotate). Real-time preview. Export via Combinator. MediaStream capture for streaming.

3. **av-recorder** (Capture): Records MediaStream to MP4 file streams.

**Key Features:**
- 20x faster than ffmpeg.wasm (hardware acceleration)
- ~50KB minified + gzipped
- Multi-clip timeline with z-index layering
- Animation keyframes with percentage-based interpolation
- Chrome 102+ required

---

### 2.3 Diffusion Studio Core - Video Compositing Engine

- **GitHub**: https://github.com/diffusionstudio/core
- **Stars**: ~1,100
- **Last Updated**: November 2025
- **Tech Stack**: TypeScript, built on Mediabunny
- **Bundle Size**: 49KB gzip (removed PixiJS in v2.0)

**Architecture Overview:**
- Canvas 2D Context + WebCodecs API for hardware-accelerated processing
- Decode with WebCodecs -> paint via Canvas 2D -> composite layers -> encode for export
- Declarative timeline compositions with Composition/Layer/Clip hierarchy
- `mode: 'SEQUENTIAL'` for chronological clips, parallel layering for overlaps

**Key Features:**
- Declarative timeline, layering, splitting, shapes, captions, rich text
- Silence removal, effects, transitions, keyframing
- Bounding boxes, masking, audio ramps, font management
- Realtime playback + high-fidelity rendering mode
- Requires COEP/COOP headers for SharedArrayBuffer

---

### 2.4 OpenVideo - React Video Editor

- **GitHub**: https://github.com/openvideodev/openvideo
- **Website**: https://openvideo.dev
- **Tech Stack**: WebCodecs + PixiJS, framework-agnostic SDK

**Architecture Overview:**
- Studio: manages project state (tracks, clips, timeline)
- Compositor: rendering engine for playback, seeking, and export
- Clips: specialized objects per media type (Video, Audio, Text, Image, Caption)
- JSON Serialization for portable project format

---

### 2.5 OpenReel Video - CapCut Alternative

- **GitHub**: https://github.com/Augani/openreel-video
- **Tech Stack**: React, TypeScript, WebCodecs, WebGPU, THREE.js, Zustand

**Architecture Overview:**
- React frontend (~66k lines): UI, state management (Zustand), services, engine bridges
- Core engines (~59k lines): WebGPU rendering, Web Audio with effects/beat detection, Canvas/THREE.js, text rendering, export (MP4/WebM), IndexedDB storage
- Professional-grade video editing entirely in-browser

---

### 2.6 flycut - CapCut Web Clone

- **GitHub**: https://github.com/x007xyz/flycut
- **Stars**: ~906
- **Last Updated**: October 2024
- **Description**: Web-based video editing tool implemented with WebCodecs, similar to CapCut Web

---

### 2.7 VNVE - Visual Novel Video Editor

- **GitHub**: https://github.com/vnve/vnve
- **Stars**: ~217
- **Description**: Create videos in browser with AI assistance, built on WebCodecs

---

## 3. Focused WebCodecs Player/Scrubbing Projects

### 3.1 Facebook Experimental: webcodecs-capture-play

- **GitHub**: https://github.com/facebookexperimental/webcodecs-capture-play
- **Status**: Archived (superseded by moq-encoder-player)
- **Tech Stack**: WebCodecs, WebTransport/QUIC, Web Workers, AudioContext/AudioWorklet, SharedArrayBuffer + Atomics

**Architecture Overview (Encoder):**
```
v_capture.js (Worker) -> v_encoder.js (Worker) -+
                                                 +-> muxer_sender.js (WebTransport)
a_capture.js (Worker) -> a_encoder.js (Worker) -+
```

**Architecture Overview (Player):**
```
demuxer_downloader.js (WebTransport) -> Jitter Buffers (sorted by seqID)
    +-> VideoDecoder -> Canvas rendering (closest frame to audio timestamp)
    +-> AudioDecoder -> AudioWorkletProcessor (circular buffer via SharedArrayBuffer)
```

**Audio-Video Sync Mechanism:**
- Audio as reference clock: AudioWorkletProcessor maintains current PTS via duration calculations
- Video alignment: paints oldest closest (or equal) frame to current audio timestamp
- Gap compensation: calculates `lostTime = currentChunkTimestamp - lastChunkSentTimestamp`, applies `timestampOffset`
- AudioDecoder does NOT track timestamps independently -- uses first PTS + 1/fs increments
- Dropped audio packets cause A/V desync without offset compensation

**SharedArrayBuffer Audio Pipeline:**
- `audio_circular_buffer.js`: Circular buffer for PCM data sharing between decoder and renderer
- State communication via Atomic operations (lock-free synchronization)
- `source_buffer_worklet.js`: AudioWorkletProcessor reading at sampling frequency rate
- Handles underrun by inserting silence and adjusting timing

**Performance:**
- Video: H.264 Baseline, 640x480, 2Mbps, 30fps, keyframe every 60 frames
- Audio: Opus, 48kHz mono, 32kbps
- V2 binary packaging: ~91% payload efficiency
- Latency: configurable via audioMaxMaxQueueSizeMs (200ms) / videoMaxMaxQueueSizeMs (100ms)

---

### 3.2 WebCodecs Video Player Demo

- **URL**: https://webvideo-demo.pages.dev/
- **Description**: Simple video player built with WebCodecs and AudioWorklet, rendering to canvas
- **Features**: Play button, peak meter visualization, custom CSS styling
- **Architecture**: WebCodecs for decoding, AudioWorklet for audio, canvas for rendering

---

### 3.3 benfoxall/scrub - Video Scrubbing with WebCodecs

- **GitHub**: https://github.com/benfoxall/scrub
- **Description**: Interactive video scrubbing using WebCodecs -- extracts frames from single file instead of downloading individual frame images

**Architecture:**
- Parses keyframe information from video file
- Seeks to nearest keyframe, decodes up to requested timestamp
- Renders target frame to canvas
- Drag-and-drop file upload, client-side processing
- Derives from W3C WebCodecs mp4-decode sample

---

### 3.4 diffusionstudio/webcodecs-scroll-sync

- **GitHub**: https://github.com/diffusionstudio/webcodecs-scroll-sync
- **Dependency**: mediabunny
- **Tech Stack**: TypeScript (100%)

**Architecture:**
- `FrameDecoder` class: `init(url)`, `seek(fraction)`, `drawFrame(ctx, w, h)`, `destroy()`
- Efficient buffering: maintains optimal frame buffer based on current playback position
- **Binary search seeking**: O(log n) frame lookup for fast seeking
- Automatic cleanup of unused video frames
- Bidirectional playback: optimized for both forward and backward seeking
- Hardware-accelerated decoding via WebCodecs API
- React integration via scroll event binding

**Critical Note**: "Buffer range is highly dependent on keyframe density. Videos with more frequent keyframes perform better."

---

### 3.5 webcodecs-examples (NPM Package)

- **NPM**: https://www.npmjs.com/package/webcodecs-examples
- **Usage**: `import { WebCodecsPlayer } from 'webcodecs-examples'`
- **Browser Support**: Chrome 94+, Edge 94+, partial Safari 17.4+

---

### 3.6 webcodecs-h265-stream-player

- **NPM**: https://www.npmjs.com/package/webcodecs-h265-stream-player
- **Description**: H.265/HEVC stream player using WebCodecs API

---

### 3.7 jordicenzano/frame-accurate-scrubbing

- **URL**: https://jordicenzano.github.io/frame-accurate-scrubbing/
- **Description**: Backend + frontend tool for broadcast-quality frame-accurate scrubbing
- **Features**: Scene change detection, timecode support, frame-accurate clipping
- **Note**: Pre-WebCodecs approach (uses pre-extracted frames), but UX patterns are relevant

---

## 4. Demuxing Libraries (WebCodecs-First)

### 4.1 Bilibili web-demuxer

- **GitHub**: https://github.com/bilibili/web-demuxer
- **Stars**: ~176
- **Last Updated**: December 2025
- **Tech Stack**: WebAssembly

**Key Features:**
- WebCodecs-first API design -- outputs ready for VideoDecoder/AudioDecoder
- Multi-format: MP4, MOV, MKV, WebM, FLV, M4V, WMV, AVI, and more
- Customizable WASM build (include only needed format parsers)
- Rich media info extraction (ffprobe-like output)
- WASM worker for async processing

**Comparison with mp4box.js:**
- mp4box.js: MP4 only, pure JavaScript, mature, used in W3C samples
- web-demuxer: Multi-format, WASM-based, larger bundle, more capable

---

### 4.2 mp4box.js (GPAC)

- **GitHub**: https://github.com/gpac/mp4box.js
- **Description**: JavaScript MP4 parser, used by virtually all WebCodecs demos
- **Usage in WebCodecs**: Streaming parse, extract samples as EncodedVideoChunk/EncodedAudioChunk
- **Key Pattern**: `MP4Box.createFile()` -> `appendBuffer()` -> `onReady` -> `setExtractionOptions()` -> `onSamples()`

---

### 4.3 Mediabunny (formerly Remotion media-parser)

- **GitHub**: https://github.com/Vanilagy/mediabunny
- **Stars**: ~5,400
- **Last Updated**: March 2026 (most active)
- **Description**: Pure TypeScript media toolkit for reading, writing, and converting video/audio files
- **Formats**: MP4, MOV, WebM, MKV, AVI, M3U8, TS, MP3, WAV, AAC, M4A, FLAC
- **Note**: Successor to @remotion/media-parser (deprecated Feb 2026)

---

## 5. Muxing Libraries

### 5.1 mp4-muxer (Vanilagy)

- **GitHub**: https://github.com/Vanilagy/mp4-muxer
- **Stars**: ~598
- **Description**: MP4 multiplexer in pure TypeScript with WebCodecs support

### 5.2 webm-muxer (Vanilagy)

- **GitHub**: https://github.com/Vanilagy/webm-muxer
- **Stars**: ~336
- **Description**: WebM multiplexer in TypeScript supporting WebCodecs

### 5.3 canvas-record (dmnsgn)

- **GitHub**: https://github.com/dmnsgn/canvas-record
- **Stars**: ~425
- **Description**: Record video from canvas as MP4, WebM, MKV, MOV, GIF using WebCodecs

---

## 6. W3C Official Samples & References

### Official WebCodecs Samples

- **URL**: https://w3c.github.io/webcodecs/samples/
- **GitHub**: https://github.com/w3c/webcodecs

| Sample | Description | Key Tech |
|--------|-------------|----------|
| **Video Decode & Display** | Demux MP4 (mp4box.js), decode all frames, paint to canvas ASAP | VideoDecoder, mp4box.js |
| **Audio & Video Player** | Demux, decode, render synchronized audio + video | VideoDecoder, AudioDecoder, WebAudio |
| **Animated GIF Renderer** | ImageDecoder for animated GIF | ImageDecoder |
| **Capture to File** | Camera capture -> encode -> WebM file | VideoEncoder, MediaStreamTrackProcessor |
| **WebCodecs in Worker** | Camera capture, encode + decode in Worker | Worker, VideoEncoder, VideoDecoder |

### W3C Audio-Video Player Architecture

This is the closest reference implementation to what we're building:

**Pipeline:**
1. MP4 demuxer (mp4box.js wrapper) extracts video and audio tracks
2. Video: `EncodedVideoChunk` -> `VideoDecoder` -> `VideoFrame` -> canvas rendering
3. Audio: `EncodedAudioChunk` -> `AudioDecoder` -> `AudioData` -> WebAudio playback
4. Sync: Audio timestamp drives video frame selection

**Key Pattern from Explainer:**
- Demuxer provides codec string + AVCC atom (decoder configuration bytes)
- `decoder.decode(chunk)` is fire-and-forget queued processing
- Decoder outputs arrive asynchronously in batches

---

## 7. Architecture Patterns & Deep-Dives

### 7.1 Real-Time Video Processing Pipeline (webrtcHacks)

- **URL**: https://webrtchacks.com/real-time-video-processing-with-webcodecs-and-streams-processing-pipelines-part-1/

**Domino Pipeline Model:**
```
Generator (VideoFrame stream) -> Transformer (TransformStream) -> Consumer (canvas/video/WebTransport)
```

**Worker + Stream Transfer Pattern:**
```javascript
worker.postMessage({
    type: 'start',
    inputStream: readableStream,
    outputStream: writableStream
}, [readableStream, writableStream]);
```

**Critical Finding on Multi-Worker Pipelines:**
> "For now, it is probably best to stick to touching streams of VideoFrame objects from one and only one worker."

VideoFrame transfer vs. serialization:
- **Transfer**: `close()` called automatically on sender side
- **Serialization**: Cloned object -- requires `close()` on both sides

**Rendering Targets:**

| Target | Method | Notes |
|--------|--------|-------|
| `<canvas>` | `ctx.drawImage(frame, 0, 0)` | Full control, manual player |
| `<video>` | `VideoTrackGenerator` -> MediaStreamTrack | Needs worker context |
| WebTransport | `VideoEncoder` -> EncodedVideoChunk | Requires encoding |

**Performance Example:** Background removal 22ms, overlay 1ms, encoding 8ms, decoding 1ms

---

### 7.2 MP4 H.264 Re-encoding Reference (vjeux)

- **GitHub**: https://github.com/vjeux/mp4-h264-re-encode
- **Stars**: ~481

**Complete Pipeline:**

```
MP4 File -> MP4Box.js (demux) -> VideoDecoder (decode) -> VideoEncoder (encode) -> MP4Box.js (mux) -> MP4 File
```

**Key Code Patterns:**

Extracting H.264 SPS/PPS for decoder configuration:
```javascript
const trak = mp4boxInputFile.getTrackById(track.id);
for (const entry of trak.mdia.minf.stbl.stsd.entries) {
  if (entry.avcC || entry.hvcC) {
    const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    if (entry.avcC) entry.avcC.write(stream);
    else entry.hvcC.write(stream);
    description = new Uint8Array(stream.buffer, 8);
    break;
  }
}
```

Keyframe interval strategy:
```javascript
let nextKeyFrameTimestamp = 0;
const keyFrameEveryHowManySeconds = 2; // YouTube uses ~2 seconds
if (inputFrame.timestamp >= nextKeyFrameTimestamp) {
  keyFrame = true;
  nextKeyFrameTimestamp = inputFrame.timestamp + keyFrameEveryHowManySeconds * 1e6;
}
encoder.encode(outputFrame, { keyFrame });
```

**Performance Benchmark:**
- 1,202 frames (20s video) in 10.15s = 118 fps (mp4box muxer)
- 1,202 frames in 10.36s = 116 fps (mp4wasm muxer)
- Comparison: Final Cut Pro re-encodes the same video in 8s
- Timescale: 90,000 converts frame durations to clean integers (e.g., 1/24 = 3,750)

**Critical Implementation Details:**
- Frame durations don't reliably flow through decode/encode pipeline -- use separate array with push/shift
- Encoded chunks require `chunk.copyTo(uint8Array)` (no direct property access)
- Encoder provides decoder config metadata on keyframes -- must extract and store in container
- All keyframes = 5x larger file size

---

### 7.3 Clipchamp's FFmpeg + WebCodecs Integration

**Architecture:**
```
Raw Frames -> FFmpeg WASM (with WebCodecs codec stubs) -> WebCodecs VideoEncoder -> Encoded Chunks -> FFmpeg WASM (container muxing) -> MP4
```

Codec stubs inside FFmpeg WASM call out to JavaScript to use the WebCodecs API lifecycle. This bridges FFmpeg's synchronous model with WebCodecs' async nature.

---

### 7.4 Frontend Video Editor Architecture (Daniel Fulop)

- **URL**: https://dev.to/danielfulop/building-a-video-editor-completely-on-the-frontend-ffmpeg-webcodecs-webassembly-and-react-1cfb

**Export Pipeline:**
1. FFmpeg.wasm converts all videos to MP4 with increased GOP size (faster seeking)
2. FFmpeg.wasm concatenates audio from all track items
3. WebCodecs VideoEncoder creates video frames from canvas
4. webm-muxer handles output formatting
5. Set timestamp to 0, seek each video, create VideoFrame from canvas, encode at 16ms intervals (60fps)
6. Convert WebM to MP4, merge audio via FFmpeg.wasm

**Tech Stack:** Next.js, Tailwind CSS, Zustand, react-moveable, requestAnimationFrame render loop

**Limitations:** FFmpeg.wasm has 2GB file size ceiling, export speed varies by hardware, tab must stay open

---

## 8. Rendering Approaches & Benchmarks

### Performance Benchmarks (1080p Big Buck Bunny, Apple M4)

Source: https://webcodecsfundamentals.org/basics/rendering/

| Renderer | Firefox | Chrome | Safari | Complexity |
|----------|---------|--------|--------|------------|
| **Canvas 2D** (`ctx.drawImage`) | 70 fps | 960 fps | 230 fps | Low |
| **BitmapRenderer** (`transferFromImageBitmap`) | 230 fps (+228%) | 1,120 fps (+17%) | 220 fps | Medium |
| **WebGPU** (`importExternalTexture`) | 430 fps | 1,230 fps | 610 fps | High |

### Canvas 2D Context
```javascript
const ctx = canvas.getContext('2d');
ctx.drawImage(frame, 0, 0);
```
- Many operations use CPU rendering; behavior varies across browsers
- Simplest but slowest

### BitmapRenderer (ImageBitmap)
```javascript
const bitmap = await createImageBitmap(frame);
ctx.transferFromImageBitmap(bitmap);
```
- `createImageBitmap`: One full frame copy (GPU-to-GPU, fast)
- `transferFromImageBitmap`: Zero-copy operation
- Good balance of simplicity and performance

### WebGPU with importExternalTexture
- True zero-copy: VideoFrame moves directly through GPU memory without duplication
- `device.importExternalTexture({ source: videoFrame })` creates `GPUExternalTexture`
- Best performance but requires learning complex graphics API
- Chrome 116+ supports VideoFrame as source

### WebGL WEBGL_webcodecs_video_frame Extension
- Zero-copy upload path for hardware decoder cases
- Better performance than direct `texImage2D` uploading in some cases

### GPUFrameRenderer Utility
- Wrapper providing WebGPU with BitmapRenderer fallback
- Simplifies implementation without full WebGPU knowledge

### Recommended Fallback Chain
```
WebGPU (importExternalTexture) -> WebGL (WEBGL_webcodecs_video_frame) -> BitmapRenderer -> Canvas 2D
```

---

## 9. Audio-Video Synchronization Patterns

### Pattern 1: Audio as Master Clock (Recommended)

Used by: Facebook webcodecs-capture-play, W3C audio-video-player sample

```
AudioContext.currentTime + outputLatency = actual audio reaching ears
    -> Select closest video frame to current audio timestamp
    -> Render video frame to canvas
```

**Key Implementation Details:**
- `audioContext.outputLatency` tells when audio timestamp reaches user's ears
- Video renderer selects oldest closest (or equal) frame to current audio timestamp
- Audio gaps require timestamp offset compensation

### Pattern 2: AudioWorklet + SharedArrayBuffer Circular Buffer

Used by: Facebook webcodecs-capture-play

```
AudioDecoder -> decoded PCM data -> SharedArrayBuffer (circular buffer) -> AudioWorkletProcessor
                                                                                |
                                                           Atomic operations for state sync
                                                                                |
                                                           Reports rendered PTS for A/V sync
```

**Critical AudioDecoder Bug/Behavior:**
> AudioDecoder does NOT track timestamps -- it uses the 1st PTS sent and adds 1/fs for every decoded sample. If you drop an audio packet, timestamps collapse creating A/V desync. Workaround: calculate gap duration (`lostTime = currentChunkTimestamp - lastChunkSentTimestamp`) and compensate with timestampOffset.

### Pattern 3: Timeline-Based Sync

Used by: WebAV, Diffusion Studio, OpenVideo

- Sprite/clip objects have temporal properties (offset, duration)
- Composition engine manages synchronized playback across all clips
- Frame-accurate composition driven by requestAnimationFrame loop

---

## 10. Frame-Accurate Seeking & Scrubbing

### The Core Challenge

From W3C issue #396 (https://github.com/w3c/webcodecs/issues/396):
> "For every frame I go to the next, I need to restart decoding from the closest previous keyframe (which could be hundreds of frames away), making this pretty much unusable."

### Why Seeking is Hard with WebCodecs

1. After `flush()`, next chunk MUST be a keyframe
2. Default GOP size (x264): 250 frames = 1 keyframe every 10 seconds at 25fps
3. Worst case: decode up to 599 frames before reaching target (some camcorder formats)
4. Chrome's `<video>` element uses the same approach internally

### W3C Official Position

Frame caching deemed out of scope for the standard "because it cannot be implemented reliably by all user agents." Recommendation: implement frame caching yourself.

### Practical Solutions

**Solution A: Frame Cache (Recommended)**
- Cache decoded VideoFrames as ImageBitmaps (cheaper to hold than VideoFrames)
- Sliding window: cache +/- 1 GOP around playhead
- LRU eviction with memory budget (~500MB for 1080p)

**Solution B: Binary Search Seeking (diffusionstudio/webcodecs-scroll-sync)**
- Maintain optimal frame buffer based on playback position
- Binary search for O(log n) frame lookup
- Automatic cleanup of unused frames
- Optimized for both forward and backward seeking

**Solution C: Increased Keyframe Density**
- Re-encode source with more frequent keyframes (every 0.5-2 seconds)
- Tradeoff: larger file size (all keyframes = 5x larger)

**Solution D: Multiple Decoder Instances**
- Use 2-3 VideoDecoder instances: active + lookahead + draining
- Each decoder has independent processing queue
- Warning: GPU memory and hardware handles may be quickly exhausted

### H.264 Recovery Point SEI

From W3C issue #650: H.264 has Recovery Point SEI messages that indicate I-frames usable as seek points without being full IDR frames. Currently WebCodecs only accepts IDR frames as keyframes after flush, which is overly restrictive for some content.

---

## 11. Memory Management & VideoFrame Lifecycle

### The Golden Rule

> VideoFrame objects hold actual GPU memory. If not manually closed, every decoded frame is GPU memory that never gets freed.

### Memory Budget Reference

| Resolution | Frame Size | 1 Second (30fps) |
|-----------|------------|-------------------|
| 720p | ~1.8 MB | ~54 MB |
| 1080p | ~4 MB | ~120 MB |
| 4K | ~16 MB | ~480 MB |

### Best Practices

1. **Always call `frame.close()`** after use -- do not rely on garbage collection
2. **Convert to ImageBitmap immediately** if caching: `createImageBitmap(frame)` then `frame.close()`
3. **ImageBitmap is cheaper to hold** than VideoFrame (no GPU handle, just raster data)
4. **Transfer, don't serialize** VideoFrames between contexts (auto-closes on sender side)
5. **Backpressure via `decodeQueueSize`** -- parsing is 10-100x faster than decoding
6. **Chrome reclaims idle decoders** after ~5 seconds -- implement recovery logic
7. **GPU-to-CPU copies are expensive** -- minimize readback operations
8. **WASM boundary crossings** add minor overhead for data copies

### Memory Architecture

VideoFrames are typically backed by GPU memory using native graphics buffer primitives (DMAbuf on Linux, IOSurface on macOS). These can be mapped for reading but usually must be locked during access.

### Zero-Copy Opportunities

- `createImageBitmap(frame)`: Can be zero-copy in some implementations (GPU-to-GPU)
- `transferFromImageBitmap()`: Zero-copy display operation
- `importExternalTexture()` (WebGPU): True zero-copy rendering
- `WEBGL_webcodecs_video_frame`: Zero-copy WebGL path for hardware decoder cases

---

## 12. Key Blog Posts & Tutorials

### Official Documentation

| Resource | URL | Focus |
|----------|-----|-------|
| Chrome WebCodecs Best Practices | https://developer.chrome.com/docs/web-platform/best-practices/webcodecs | Official guide (updated Jan 2025) |
| MDN WebCodecs API | https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API | API reference |
| W3C WebCodecs Explainer | https://github.com/w3c/webcodecs/blob/main/explainer.md | Design rationale |
| W3C WebCodecs Spec | https://www.w3.org/TR/webcodecs/ | Formal specification |

### Blog Posts & Articles

| Title | URL | Key Content |
|-------|-----|-------------|
| Real-Time Video Processing with WebCodecs (Part 1) | https://webrtchacks.com/real-time-video-processing-with-webcodecs-and-streams-processing-pipelines-part-1/ | Pipeline architecture, Worker patterns, backpressure |
| Video Frame Processing on the Web | https://webrtchacks.com/video-frame-processing-on-the-web-webassembly-webgpu-webgl-webcodecs-webnn-and-webtransport/ | Comprehensive comparison of all web video APIs |
| WebCodecs Video Scroll Synchronization Tutorial | https://lionkeng.medium.com/a-tutorial-webcodecs-video-scroll-synchronization-8b251e1a1708 | Scroll-synced video with WebCodecs |
| Building a Video Editor on the Frontend | https://dev.to/danielfulop/building-a-video-editor-completely-on-the-frontend-ffmpeg-webcodecs-webassembly-and-react-1cfb | Complete frontend editor architecture |
| Rendering Videos with WebCodecs API | https://dev.to/rendley/rendering-videos-in-the-browser-using-webcodecs-api-328n | Rendering pipeline overview |
| Introduction to WebCodec API | https://dev.to/ethand91/introduction-to-the-webcodec-api-real-time-video-encoding-and-display-1b54 | Getting started guide |
| Video Processing in Browser with WebCodecs | https://www.sitepoint.com/video-processing-in-browser-with-Web-Codecs/ | Practical tutorial |
| How to Record Canvas Without Throttling | https://medium.com/@chemsabd/how-to-recorded-canvas-in-react-without-browser-throttling-using-web-workers-and-webcodecs-792446d21f10 | Worker + OffscreenCanvas pattern |
| Browser Hosted Video Editing (James Pearce) | https://www.w3.org/2021/03/media-production-workshop/talks/james-pearce-browser-hosted-video-editing.html | Professional editing architecture |
| Clearing up WebCodecs Misconceptions | https://www.remotion.dev/docs/webcodecs/misconceptions | Common pitfalls |
| Memory Access Patterns in WebCodecs | https://www.w3.org/2021/03/media-production-workshop/talks/paul-adenot-webcodecs-performance.html | Performance and memory deep-dive |
| Audio Worklet Design Patterns | https://developer.chrome.com/blog/audio-worklet-design-pattern | SharedArrayBuffer + AudioWorklet |
| Audio Output Latency (A/V Sync) | https://web.dev/articles/audio-output-latency | Audio timing for sync |
| OffscreenCanvas Guide | https://web.dev/articles/offscreen-canvas | Worker rendering |

### W3C/SMPTE Workshop Talks

| Talk | URL | Speaker |
|------|-----|---------|
| Hello WebCodecs | https://www.w3.org/2021/03/media-production-workshop/talks/chris-cunningham-hello-webcodecs.html | Chris Cunningham (Google) |
| Clipchamp WebCodecs | https://www.w3.org/2021/03/media-production-workshop/talks/soeren-balko-clipchamp-webcodecs.html | Soeren Balko (Clipchamp) |
| Browser Hosted Video Editing | https://www.w3.org/2021/03/media-production-workshop/talks/james-pearce-browser-hosted-video-editing.html | James Pearce |
| Video Transcoding in Browser | https://www.w3.org/2021/03/media-production-workshop/talks/qiang-fu-video-transcoding.html | Qiang Fu |
| WebCodecs Performance | https://www.w3.org/2021/03/media-production-workshop/talks/paul-adenot-webcodecs-performance.html | Paul Adenot (Mozilla) |

---

## 13. Educational Resources

### WebCodecs Fundamentals (webcodecsfundamentals.org)

- **URL**: https://webcodecsfundamentals.org/
- **Description**: "The Missing Manual for WebCodecs" -- production-tested patterns
- **Contact**: sam@webcodecsfundamentals.org

**Topics Covered:**

| Section | Articles |
|---------|----------|
| Introduction | What are Codecs, What is WebCodecs, Why use WebCodecs, Harder than it looks |
| Core Concepts | CPU vs GPU, Offscreen vs Main thread, Streams, File Handling |
| Basics | VideoFrame, EncodedVideoChunk, Muxing, Codecs, Decoder, Encoder, Rendering |
| Audio | Intro, AudioData, EncodedAudioChunk, Decoding & Encoding, Playback, MP3 |
| Design Patterns | Common use cases, **Video Player**, Transcoding, **Video Editing**, Programmatic Generation, Live Streaming |
| Datasets | Codec Support Table, Codec Support Dataset |
| Ecosystem | MediaBunny, Media Over Quic, Remotion |

The **Video Player** and **Video Editing** design pattern articles are directly relevant to our project.

### WebAV Knowledge Graph

- **GitHub**: https://github.com/hughfenghen/WebAV-KnowledgeGraph
- **Stars**: ~176
- **Description**: Indexed collection of web audio/video APIs, SDKs, and articles

### Tango ADB WebCodecs Decoder Documentation

- **URL**: https://tangoadb.dev/scrcpy/video/web-codecs/
- **Description**: Detailed WebCodecs decoder implementation guide (scrcpy context)

---

## 14. Summary: Architecture Comparison Table

| Project | Workers | Rendering | A/V Sync | Seeking | Multi-Clip | Demuxer | Maturity |
|---------|---------|-----------|----------|---------|------------|---------|----------|
| **libmedia** | Multi-pipeline (IO, Demux, Audio, Video) | Canvas 2D / WebGL / WebGPU | Audio master clock, jitter buffers | Standard (keyframe + decode) | No (player only) | Built-in (TS) | High |
| **WebAV** | Implicit | Canvas | Timeline-based | Via Combinator | Yes (Sprite system) | Built-in | High |
| **Diffusion Studio** | SharedArrayBuffer | Canvas 2D | Timeline-based | Via timeline | Yes (Layer/Clip) | Mediabunny | High |
| **OpenVideo** | Unknown | PixiJS (WebGL) | Timeline-based | Via Compositor | Yes (Track/Clip) | Built-in | Medium |
| **OpenReel** | Unknown | WebGPU / THREE.js | Web Audio API | Unknown | Yes (timeline) | Unknown | Medium |
| **FB capture-play** | Multi-worker (capture, encode, mux) | Canvas | Audio PTS master clock | N/A (live) | No | Custom | Archived |
| **W3C AV Player** | None (main thread) | Canvas | Audio drives video | Basic | No | mp4box.js | Reference |
| **scroll-sync** | None | Canvas 2D | N/A (scroll-driven) | Binary search + buffer | No | Mediabunny | Demo |
| **benfoxall/scrub** | None | Canvas | N/A | Keyframe + decode-to-target | No | mp4box.js | Demo |
| **Clipchamp** | WASM Workers | Proprietary | Proprietary | Full scrubbing | Yes | FFmpeg WASM | Production |
| **Kapwing** | Web Workers | Proprietary | Proprietary | Full scrubbing | Yes | mp4box.js | Production |
| **Rendley SDK** | Unknown | WebGL | Unknown | VideoDecoder-based | Yes (timeline) | Unknown | Production |

---

## Appendix: Quick Reference for Our Project

### Most Relevant Projects to Study

1. **libmedia** -- Closest to our architecture (multi-pipeline workers, WebCodecs + WASM fallback, A/V sync)
2. **W3C audio-video-player sample** -- Canonical reference for basic audio-video sync
3. **Facebook webcodecs-capture-play** -- Best example of SharedArrayBuffer audio pipeline
4. **diffusionstudio/webcodecs-scroll-sync** -- Best example of frame buffer management for scrubbing
5. **vjeux/mp4-h264-re-encode** -- Cleanest complete pipeline (demux -> decode -> encode -> mux)
6. **WebCodecs Fundamentals** -- Best documentation resource for production patterns

### Key Architecture Decisions Validated by Research

1. **Single decode worker is acceptable** -- webrtcHacks recommends keeping VideoFrame streams in one worker
2. **ImageBitmap cache is correct** -- `createImageBitmap(frame)` + `frame.close()` is the standard pattern
3. **Audio as timing master** -- used by Facebook, W3C samples, and recommended by web.dev
4. **mp4box.js for demuxing** -- used by all W3C samples, Kapwing; proven and mature
5. **Renderer fallback chain** -- WebGPU > WebGL > BitmapRenderer > Canvas 2D (validated by benchmarks)
6. **Decoder pool (2-3 instances)** -- possible but requires careful resource management; each has independent queue

### Key Risks Identified

1. **AudioDecoder timestamp bug** -- does not track timestamps, uses incremental 1/fs; gaps cause desync
2. **Chrome reclaims idle decoders** after ~5 seconds -- need recovery logic
3. **B-frames require DTS/PTS reordering** -- decoder outputs in decode order, not presentation order
4. **SharedArrayBuffer requires COEP/COOP headers** -- may complicate deployment
5. **Frame-accurate seeking requires caching** -- standard recommends implementing yourself; W3C won't add to spec
6. **1080p at 30fps = 120MB/s decoded** -- memory budget is critical
