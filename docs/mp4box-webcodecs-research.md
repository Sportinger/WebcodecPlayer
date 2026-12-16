# mp4box.js + WebCodecs Research

> Research compiled March 2026. Covers working implementations, code patterns, known issues, and alternative approaches.

---

## Table of Contents

1. [Official W3C WebCodecs Samples](#1-official-w3c-webcodecs-samples)
2. [vjeux/mp4-h264-re-encode](#2-vjeuxmp4-h264-re-encode)
3. [Key Code Patterns: Demux-to-Decode Pipeline](#3-key-code-patterns-demux-to-decode-pipeline)
4. [W3C Audio-Video Player Sample (Pull-Based Demuxer)](#4-w3c-audio-video-player-sample-pull-based-demuxer)
5. [Chrome Developer Best Practices](#5-chrome-developer-best-practices)
6. [Alternative Libraries & npm Packages](#6-alternative-libraries--npm-packages)
7. [Known Issues & Workarounds](#7-known-issues--workarounds)
8. [Seeking & Frame-Accurate Access](#8-seeking--frame-accurate-access)
9. [Backpressure & Queue Management](#9-backpressure--queue-management)
10. [VideoFrame Lifecycle & GPU Memory](#10-videoframe-lifecycle--gpu-memory)
11. [Audio Decoding & A/V Sync](#11-audio-decoding--av-sync)
12. [mp4box.js Modern Usage (v1.0+)](#12-mp4boxjs-modern-usage-v10)
13. [Summary of All Sources](#13-summary-of-all-sources)

---

## 1. Official W3C WebCodecs Samples

### Source
- **Live Demo**: https://w3c.github.io/webcodecs/samples/video-decode-display/
- **Source Code**: https://github.com/w3c/webcodecs/tree/main/samples/video-decode-display
- **All Samples**: https://w3c.github.io/webcodecs/samples/

### Description
The W3C maintains official WebCodecs samples that use mp4box.js for demuxing. The "video-decode-display" sample decodes all frames from an MP4 file and renders them to a canvas as fast as possible. Supports multiple renderers: Canvas2D, WebGL, WebGL2, and WebGPU.

### Architecture
- **Main thread** (`index.html`): UI, transfers canvas to offscreen via `transferControlToOffscreen()`
- **Worker** (`worker.js`): Houses demuxer + decoder + renderer
- **Demuxer** (`demuxer_mp4.js`): Push-based wrapper around mp4box.js
- **Renderers**: Separate modules for 2D/WebGL/WebGPU

### Key Files
- `demuxer_mp4.js` - MP4Demuxer class (push-based, uses `MP4FileSink` for streaming)
- `worker.js` - Orchestrates the pipeline
- `renderer_2d.js`, `renderer_webgl.js`, `renderer_webgpu.js` - Render backends

### demuxer_mp4.js - Push-Based Demuxer Pattern

Two classes: `MP4FileSink` and `MP4Demuxer`.

**MP4FileSink** - Wraps MP4Box as a WritableStream sink for streaming fetch:
```javascript
class MP4FileSink {
  #setStatus = null;
  #file = null;
  #offset = 0;

  constructor(file, setStatus) {
    this.#file = file;
    this.#setStatus = setStatus;
  }

  write(chunk) {
    // MP4Box requires buffers with fileStart property
    const buffer = new ArrayBuffer(chunk.byteLength);
    new Uint8Array(buffer).set(chunk);
    buffer.fileStart = this.#offset;
    this.#offset += buffer.byteLength;
    this.#setStatus("fetch", (this.#offset / (1024 ** 2)).toFixed(1) + " MiB");
    this.#file.appendBuffer(buffer);
  }

  close() {
    this.#setStatus("fetch", "Done");
    this.#file.flush();
  }
}
```

**MP4Demuxer** - Main demuxer class:
```javascript
class MP4Demuxer {
  #onConfig = null;
  #onChunk = null;
  #onEndOfStream = null;
  #setStatus = null;
  #file = null;

  constructor(uri, { onConfig, onChunk, onEndOfStream, setStatus }) {
    this.#onConfig = onConfig;
    this.#onChunk = onChunk;
    this.#onEndOfStream = onEndOfStream;
    this.#setStatus = setStatus;

    this.#file = MP4Box.createFile();
    this.#file.onError = error => this.#setStatus("demux", error);
    this.#file.onReady = this.#onReady.bind(this);
    this.#file.onSamples = this.#onSamples.bind(this);

    // Stream the file using fetch + WritableStream
    fetch(uri).then(response => {
      response.body.pipeTo(
        new WritableStream(new MP4FileSink(this.#file, this.#setStatus),
        { highWaterMark: 2 })
      );
    });
  }

  // Codec description extraction - supports H.264, H.265, VP8/VP9, AV1
  #description(track) {
    const trak = this.#file.getTrackById(track.id);
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(stream);
        return new Uint8Array(stream.buffer, 8); // Skip 8-byte box header
      }
    }
    throw new Error("avcC, hvcC, vpcC, or av1C box not found");
  }

  #onReady(info) {
    this.#setStatus("demux", "Ready");
    const track = info.videoTracks[0];

    // Emit decoder config
    this.#onConfig({
      codec: track.codec.startsWith('vp08') ? 'vp8' : track.codec,
      codedHeight: track.video.height,    // NOT track.track_height (DAR applied)
      codedWidth: track.video.width,      // NOT track.track_width (DAR applied)
      description: this.#description(track),
    });

    // Start extraction
    this.#file.setExtractionOptions(track.id);
    this.#file.start();
  }

  #onSamples(track_id, ref, samples) {
    for (const sample of samples) {
      this.#onChunk(new EncodedVideoChunk({
        type: sample.is_sync ? "key" : "delta",
        timestamp: 1e6 * sample.cts / sample.timescale,
        duration: 1e6 * sample.duration / sample.timescale,
        data: sample.data,
      }));
    }
  }
}
```

### worker.js - Pipeline Orchestration

```javascript
importScripts('../third_party/mp4boxjs/mp4box.all.min.js');

// Status batching
function setStatus(type, message) { /* posts to main thread */ }

// Frame rendering with requestAnimationFrame
let pendingFrame = null;
function renderFrame(frame) {
  pendingFrame = frame;
  // Schedule rendering
}

function renderAnimationFrame() {
  renderer.draw(pendingFrame);
}

// Main pipeline
function start({dataUri, rendererName, canvas}) {
  const renderer = /* select 2d/webgl/webgpu based on rendererName */;

  const decoder = new VideoDecoder({
    output(frame) {
      renderFrame(frame);
    },
    error(e) {
      setStatus("decode", e.message);
    }
  });

  new MP4Demuxer(dataUri, {
    onConfig(config) {
      setStatus("decode", "Configuring");
      decoder.configure(config);
    },
    onChunk(chunk) {
      decoder.decode(chunk);
    },
    onEndOfStream() {
      decoder.flush();
    },
    setStatus,
  });
}
```

---

## 2. vjeux/mp4-h264-re-encode

### Source
- **Repo**: https://github.com/vjeux/mp4-h264-re-encode
- **Key File**: https://github.com/vjeux/mp4-h264-re-encode/blob/main/mp4box.html

### Description
A complete, single-file example that demonstrates pure re-encoding of an MP4-H264 video using Web APIs. Three steps: demux (mp4box.js) -> decode (VideoDecoder) -> encode (VideoEncoder) -> mux (mp4box.js). Excellent reference for understanding the full pipeline.

### Complete Pipeline Code

**File loading:**
```javascript
var reader = new FileReader();
reader.onload = function() {
  this.result.fileStart = 0;
  mp4boxInputFile.appendBuffer(this.result);
  mp4boxInputFile.flush();
};
reader.readAsArrayBuffer(file);
```

**MP4Box initialization:**
```javascript
const mp4boxOutputFile = MP4Box.createFile();
const mp4boxInputFile = MP4Box.createFile();
mp4boxInputFile.onError = error => console.error(error);
```

**Codec description extraction (avcC/hvcC):**
```javascript
let description;
const trak = mp4boxInputFile.getTrackById(track.id);
for (const entry of trak.mdia.minf.stbl.stsd.entries) {
  if (entry.avcC || entry.hvcC) {
    const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    if (entry.avcC) {
      entry.avcC.write(stream);
    } else {
      entry.hvcC.write(stream);
    }
    description = new Uint8Array(stream.buffer, 8); // Skip box header
    break;
  }
}
```

**VideoDecoder configuration:**
```javascript
decoder.configure({
  codec: track.codec,
  codedWidth: track.track_width,
  codedHeight: track.track_height,
  hardwareAcceleration: 'prefer-hardware',
  description,
});
```

**onReady handler with extraction setup:**
```javascript
mp4boxInputFile.onReady = async (info) => {
  track = info.videoTracks[0];
  // Configure decoder and encoder...
  mp4boxInputFile.setExtractionOptions(track.id, null, { nbSamples: Infinity });
  mp4boxInputFile.start();
};
```

**onSamples - Sample to EncodedVideoChunk conversion:**
```javascript
mp4boxInputFile.onSamples = async (track_id, ref, samples) => {
  for (const sample of samples) {
    sampleDurations.push(sample.duration * 1_000_000 / sample.timescale);
    decoder.decode(new EncodedVideoChunk({
      type: sample.is_sync ? "key" : "delta",
      timestamp: sample.cts * 1_000_000 / sample.timescale,
      duration: sample.duration * 1_000_000 / sample.timescale,
      data: sample.data,
    }));
  }
  await decoder.flush();
  await encoder.flush();
};
```

**VideoEncoder configuration (for re-encoding):**
```javascript
encoder.configure({
  codec: 'avc1.4d0034',
  width: track.track_width,
  height: track.track_height,
  hardwareAcceleration: 'prefer-hardware',
  bitrate: 14_000_000,
  alpha: 'discard',
  bitrateMode: 'variable',
  latencyMode: 'realtime',
});
```

### Key Notes
- Uses `{ nbSamples: Infinity }` in `setExtractionOptions` to get all samples in one callback
- Timestamps converted: `sample.cts * 1_000_000 / sample.timescale` (to microseconds)
- Uses `hardwareAcceleration: 'prefer-hardware'` for GPU acceleration
- Complete decode -> encode pipeline in a single file

---

## 3. Key Code Patterns: Demux-to-Decode Pipeline

### Pattern 1: Push-Based (W3C video-decode-display)

The demuxer pushes chunks to the decoder as soon as they are available.

```
fetch(url) --> WritableStream(MP4FileSink) --> mp4box.appendBuffer()
                                                    |
                                              mp4box.onReady --> decoder.configure(config)
                                              mp4box.onSamples --> new EncodedVideoChunk() --> decoder.decode()
                                                                                                    |
                                                                                              decoder.output --> renderFrame()
```

**Pros**: Simple, good for "decode everything ASAP"
**Cons**: No backpressure, can overwhelm decoder

### Pattern 2: Pull-Based (W3C audio-video-player)

The decoder pulls chunks from the demuxer only when needed.

```
MP4Source wraps mp4box.js
    |
MP4PullDemuxer wraps MP4Source
    |
    +--> getNextChunk() returns Promise<EncodedVideoChunk>
    |       (resolves when sample is available)
    |
VideoRenderer.fillFrameBuffer()
    +--> while (buffer not full && decodeQueueSize < target)
    |       chunk = await demuxer.getNextChunk()
    |       decoder.decode(chunk)
    |
    +--> render(timestamp) picks best frame from buffer
```

**Pros**: Built-in backpressure, memory-controlled
**Cons**: More complex, requires buffer management

### Sample-to-EncodedVideoChunk Conversion (Universal)

```javascript
// mp4box.js sample properties:
//   sample.is_sync   - boolean, true for keyframes (RAP)
//   sample.cts       - composition timestamp (display order)
//   sample.dts       - decode timestamp (decode order, may differ with B-frames)
//   sample.duration  - sample duration in timescale units
//   sample.timescale - ticks per second for this track
//   sample.data      - ArrayBuffer of compressed frame data
//   sample.is_rap    - same as is_sync (Random Access Point)
//   sample.size      - byte size of sample.data

const chunk = new EncodedVideoChunk({
  type: sample.is_sync ? "key" : "delta",
  timestamp: (sample.cts * 1_000_000) / sample.timescale,  // microseconds
  duration: (sample.duration * 1_000_000) / sample.timescale,
  data: sample.data,
});
```

### Codec Description Extraction (Universal)

The `description` field in `VideoDecoderConfig` contains codec-specific initialization data. For H.264 it comes from the `avcC` box, for H.265 from `hvcC`, for VP8/VP9 from `vpcC`, and for AV1 from `av1C`.

```javascript
function getDescription(mp4boxFile, track) {
  const trak = mp4boxFile.getTrackById(track.id);
  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (box) {
      const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
      box.write(stream);
      // Skip 8-byte MP4 box header (4 bytes size + 4 bytes type)
      return new Uint8Array(stream.buffer, 8);
    }
  }
  throw new Error("No codec-specific box found");
}
```

**Why skip 8 bytes?** MP4 boxes start with a header: 4 bytes for box size + 4 bytes for box type (e.g., "avcC"). WebCodecs expects just the raw configuration data without the box header.

### Codec String Handling

```javascript
// mp4box.js track.codec provides the full codec string, e.g.:
//   "avc1.4d4028"   - H.264 High Profile Level 4.0
//   "hev1.1.6.L93"  - H.265
//   "vp08.00.10.08" - VP8
//   "vp09.00.10.08" - VP9
//   "av01.0.04M.08" - AV1

// VP8 needs normalization:
const codec = track.codec.startsWith('vp08') ? 'vp8' : track.codec;
```

---

## 4. W3C Audio-Video Player Sample (Pull-Based Demuxer)

### Source
- **Live Demo**: https://w3c.github.io/webcodecs/samples/audio-video-player/audio_video_player.html
- **Source Code**: https://github.com/w3c/webcodecs/tree/main/samples/audio-video-player
- **Shared Libraries**: https://github.com/w3c/webcodecs/tree/main/samples/lib

### Description
A full media player combining WebCodecs + WebAudio with synchronized audio and video playback. Uses a pull-based demuxer model and SharedArrayBuffer ring buffer for audio.

### Key Files
- `audio_video_player.html` - Main thread UI
- `media_worker.js` - Worker orchestration
- `mp4_pull_demuxer.js` - Pull-based mp4box.js wrapper
- `../lib/video_renderer.js` - VideoRenderer with frame buffer
- `../lib/audio_renderer.js` - AudioRenderer with ring buffer

### MP4PullDemuxer - Pull Model

```javascript
class MP4PullDemuxer extends PullDemuxerBase {
  constructor(fileUri) {
    super();
    this.fileUri = fileUri;
  }

  async initialize(streamType) {
    this.source = new MP4Source(this.fileUri);
    this.readySamples = [];
    this._pending_read_resolver = null;
    this.streamType = streamType;
    await this._tracksReady();

    if (this.streamType == AUDIO_STREAM_TYPE) {
      this._selectTrack(this.audioTrack);
    } else {
      this._selectTrack(this.videoTrack);
    }
  }

  getDecoderConfig() {
    if (this.streamType == AUDIO_STREAM_TYPE) {
      return {
        codec: this.audioTrack.codec,
        sampleRate: this.audioTrack.audio.sample_rate,
        numberOfChannels: this.audioTrack.audio.channel_count,
        description: this.source.getAudioSpecificConfig(),
      };
    } else {
      return {
        codec: this.videoTrack.codec.startsWith('vp08') ? 'vp8' : this.videoTrack.codec,
        displayWidth: this.videoTrack.track_width,
        displayHeight: this.videoTrack.track_height,
        description: this._getDescription(this.source.getDescriptionBox()),
      };
    }
  }

  async getNextChunk() {
    let sample = await this._readSample();
    const type = sample.is_sync ? "key" : "delta";
    const pts_us = (sample.cts * 1000000) / sample.timescale;
    const duration_us = (sample.duration * 1000000) / sample.timescale;
    const ChunkType = this.streamType == AUDIO_STREAM_TYPE
      ? EncodedAudioChunk
      : EncodedVideoChunk;
    return new ChunkType({
      type: type,
      timestamp: pts_us,
      duration: duration_us,
      data: sample.data,
    });
  }

  _getDescription(descriptionBox) {
    const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    descriptionBox.write(stream);
    return new Uint8Array(stream.buffer, 8);
  }

  async _readSample() {
    if (this.readySamples.length) {
      return Promise.resolve(this.readySamples.shift());
    }
    let promise = new Promise((resolver) => {
      this._pending_read_resolver = resolver;
    });
    this.source.start(this._onSamples.bind(this));
    return promise;
  }

  _onSamples(samples) {
    const SAMPLE_BUFFER_TARGET_SIZE = 50;
    this.readySamples.push(...samples);
    if (this.readySamples.length >= SAMPLE_BUFFER_TARGET_SIZE)
      this.source.stop();

    if (this._pending_read_resolver) {
      this._pending_read_resolver(this.readySamples.shift());
      this._pending_read_resolver = null;
    }
  }
}
```

### VideoRenderer - Frame Buffer with Time-Based Selection

```javascript
class VideoRenderer {
  async initialize(demuxer, canvas) {
    this.frameBuffer = [];
    this.fillInProgress = false;
    this.demuxer = demuxer;
    await this.demuxer.initialize(VIDEO_STREAM_TYPE);
    const config = this.demuxer.getDecoderConfig();

    this.canvas = canvas;
    this.canvas.width = config.displayWidth;
    this.canvas.height = config.displayHeight;
    this.canvasCtx = canvas.getContext('2d');

    this.decoder = new VideoDecoder({
      output: this.bufferFrame.bind(this),
      error: e => console.error(e),
    });

    let support = await VideoDecoder.isConfigSupported(config);
    console.assert(support.supported);
    this.decoder.configure(config);

    this.init_resolver = null;
    let promise = new Promise((resolver) => this.init_resolver = resolver);
    this.fillFrameBuffer();
    return promise;
  }

  render(timestamp) {
    let frame = this.chooseFrame(timestamp);
    this.fillFrameBuffer();
    if (frame == null) {
      console.warn('VideoRenderer.render(): no frame');
      return;
    }
    this.paint(frame);
  }

  // Select frame closest to requested timestamp
  chooseFrame(timestamp) {
    if (this.frameBuffer.length == 0) return null;

    let minTimeDelta = Number.MAX_VALUE;
    let frameIndex = -1;

    for (let i = 0; i < this.frameBuffer.length; i++) {
      let time_delta = Math.abs(timestamp - this.frameBuffer[i].timestamp);
      if (time_delta < minTimeDelta) {
        minTimeDelta = time_delta;
        frameIndex = i;
      } else {
        break; // Frames are sorted, once delta increases we found the best
      }
    }

    // Close all frames before the chosen one (they're stale)
    for (let i = 0; i < frameIndex; i++) {
      let staleFrame = this.frameBuffer.shift();
      staleFrame.close();
    }

    return this.frameBuffer[0];
  }

  async fillFrameBuffer() {
    if (this.frameBufferFull()) {
      if (this.init_resolver) {
        this.init_resolver();
        this.init_resolver = null;
      }
      return;
    }
    if (this.fillInProgress) return false;
    this.fillInProgress = true;

    // Pull chunks until buffer is full, respecting decoder queue
    while (this.frameBuffer.length < FRAME_BUFFER_TARGET_SIZE &&
           this.decoder.decodeQueueSize < FRAME_BUFFER_TARGET_SIZE) {
      let chunk = await this.demuxer.getNextChunk();
      this.decoder.decode(chunk);
    }

    this.fillInProgress = false;
    setTimeout(this.fillFrameBuffer.bind(this), 0);
  }

  frameBufferFull() {
    return this.frameBuffer.length >= FRAME_BUFFER_TARGET_SIZE;
  }

  bufferFrame(frame) {
    this.frameBuffer.push(frame);
  }

  paint(frame) {
    this.canvasCtx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
  }
}
```

### AudioRenderer - Ring Buffer with Interleaving

```javascript
class AudioRenderer {
  async initialize(demuxer) {
    this.fillInProgress = false;
    this.playing = false;
    this.demuxer = demuxer;
    await this.demuxer.initialize(AUDIO_STREAM_TYPE);

    this.decoder = new AudioDecoder({
      output: this.bufferAudioData.bind(this),
      error: e => console.error(e),
    });
    const config = this.demuxer.getDecoderConfig();
    this.sampleRate = config.sampleRate;
    this.channelCount = config.numberOfChannels;

    let support = await AudioDecoder.isConfigSupported(config);
    console.assert(support.supported);
    this.decoder.configure(config);

    // Ring buffer for audio samples (SharedArrayBuffer)
    let sampleCountIn500ms = DATA_BUFFER_DURATION * this.sampleRate * this.channelCount;
    let sab = RingBuffer.getStorageForCapacity(sampleCountIn500ms, Float32Array);
    this.ringbuffer = new RingBuffer(sab, Float32Array);
    this.interleavingBuffers = [];

    this.init_resolver = null;
    let promise = new Promise(resolver => (this.init_resolver = resolver));
    this.fillDataBuffer();
    return promise;
  }

  async fillDataBufferInternal() {
    if (this.decoder.decodeQueueSize >= DECODER_QUEUE_SIZE_MAX) return;

    let usedBufferElements = this.ringbuffer.capacity() - this.ringbuffer.available_write();
    let usedBufferSecs = usedBufferElements / (this.channelCount * this.sampleRate);

    if (usedBufferSecs >= DATA_BUFFER_DECODE_TARGET_DURATION) {
      if (this.playing)
        setTimeout(this.fillDataBuffer.bind(this), 1000 * usedBufferSecs / 2);
      if (this.init_resolver) {
        this.init_resolver();
        this.init_resolver = null;
      }
      return;
    }

    while (usedBufferSecs < DATA_BUFFER_DECODE_TARGET_DURATION &&
           this.decoder.decodeQueueSize < DECODER_QUEUE_SIZE_MAX) {
      let chunk = await this.demuxer.getNextChunk();
      this.decoder.decode(chunk);
      usedBufferElements = this.ringbuffer.capacity() - this.ringbuffer.available_write();
      usedBufferSecs = usedBufferElements / (this.channelCount * this.sampleRate);
    }
  }

  bufferAudioData(data) {
    // Convert planar AudioData to interleaved Float32 for ring buffer
    if (this.interleavingBuffers.length != data.numberOfChannels) {
      this.interleavingBuffers = new Array(this.channelCount);
      for (var i = 0; i < this.interleavingBuffers.length; i++) {
        this.interleavingBuffers[i] = new Float32Array(data.numberOfFrames);
      }
    }
    for (var i = 0; i < this.channelCount; i++) {
      data.copyTo(this.interleavingBuffers[i], { planeIndex: i, format: "f32-planar" });
    }

    this.ringbuffer.writeCallback(
      data.numberOfFrames * data.numberOfChannels,
      (first_part, second_part) => {
        this.interleave(this.interleavingBuffers, 0, first_part.length, first_part, 0);
        this.interleave(this.interleavingBuffers, first_part.length, second_part.length, second_part, 0);
      }
    );
    this.fillDataBuffer();
  }
}
```

### Media Worker - A/V Sync via Timestamp Tracking

```javascript
importScripts('../third_party/mp4boxjs/mp4box.all.min.js');

let lastMediaTimeSecs = 0;
let lastMediaTimeCapturePoint = 0;

function updateMediaTime(mediaTimeSecs, capturedAtHighResTimestamp) {
  lastMediaTimeSecs = mediaTimeSecs;
  lastMediaTimeCapturePoint = capturedAtHighResTimestamp - performance.timeOrigin;
}

function getMediaTimeMicroSeconds() {
  let msecsSinceCapture = performance.now() - lastMediaTimeCapturePoint;
  return ((lastMediaTimeSecs * 1000) + msecsSinceCapture) * 1000;
}

// On 'play' message:
self.requestAnimationFrame(function renderVideo() {
  if (!playing) return;
  videoRenderer.render(getMediaTimeMicroSeconds());
  self.requestAnimationFrame(renderVideo);
});
```

Audio timing is provided by the main thread via `AudioContext.currentTime + outputLatency`, posted to the worker periodically.

---

## 5. Chrome Developer Best Practices

### Source
- https://developer.chrome.com/docs/web-platform/best-practices/webcodecs

### VideoDecoder Setup & Decoding

```javascript
const decoder = new VideoDecoder({
  output: handleFrame,
  error: (e) => console.log(e.message),
});

const config = {
  codec: "vp8",
  codedWidth: 640,
  codedHeight: 480,
};

const { supported } = await VideoDecoder.isConfigSupported(config);
if (supported) {
  decoder.configure(config);
}

// Decoding loop
for (const response of responses) {
  const chunk = new EncodedVideoChunk({
    timestamp: response.timestamp,
    type: response.key ? "key" : "delta",
    data: new Uint8Array(response.body),
  });
  decoder.decode(chunk);
}
await decoder.flush();
```

### Canvas Rendering with Frame Timing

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
  await new Promise((r) => setTimeout(r, timeUntilNextFrame));

  ctx.drawImage(frame, 0, 0);
  frame.close(); // CRITICAL: always close frames

  setTimeout(renderFrame, 0);
}
```

### Encoder Backpressure

```javascript
if (encoder.encodeQueueSize > 2) {
  // Too many frames in flight, drop this frame
  frame.close();
} else {
  frameCounter++;
  const keyFrame = frameCounter % 150 == 0;
  encoder.encode(frame, { keyFrame });
  frame.close();
}
```

### Feature Detection

```javascript
if ('VideoEncoder' in window) {
  // WebCodecs API is supported
}
```

---

## 6. Alternative Libraries & npm Packages

### 6.1 web-demuxer (Bilibili)

- **npm**: https://www.npmjs.com/package/web-demuxer
- **GitHub**: https://github.com/bilibili/web-demuxer
- **Description**: WebAssembly-based demuxer designed specifically for WebCodecs. Supports many formats: mov/mp4/mkv/webm/flv/m4v/wmv/avi/ts.

**Key Advantage over mp4box.js**: Multi-format support (not just MP4).

```javascript
import { WebDemuxer } from "web-demuxer";

const demuxer = new WebDemuxer({
  wasmFilePath: "https://cdn.jsdelivr.net/npm/web-demuxer@latest/dist/wasm-files/web-demuxer.wasm"
});

await demuxer.load(file);

// Get VideoDecoderConfig directly
const videoDecoderConfig = await demuxer.getDecoderConfig('video');

// Seek to specific time - returns EncodedVideoChunk
const videoEncodedChunk = await demuxer.seek('video', timeInSeconds);

// Stream reading
const stream = demuxer.read('video', startTime, endTime, seekFlag);
// stream yields EncodedVideoChunk objects

// Decode
const decoder = new VideoDecoder({
  output: (frame) => { /* render */ frame.close(); },
  error: (e) => console.error(e),
});
decoder.configure(videoDecoderConfig);
decoder.decode(videoEncodedChunk);
decoder.flush();
```

### 6.2 CrafyVideoJS

- **GitHub**: https://github.com/chijete/CrafyVideoJS
- **Description**: Lightweight, GPU-accelerated browser library for MP4 H.264 decode/encode using WebCodecs + mp4box.js.
- **Features**: Queue management (`queue_max_size`), preprocessing hooks, multiple bitrate strategies.

### 6.3 @remotion/media-parser + @remotion/webcodecs

- **Docs**: https://www.remotion.dev/docs/media-parser/webcodecs
- **Description**: Remotion's media parser handles demuxing, outputs directly compatible with WebCodecs. Supports .mp4, .mov, .webm, .mkv, .avi, .ts, and more.

```javascript
import { parseMedia } from '@remotion/media-parser';

const result = await parseMedia({
  src: 'https://example.com/video.mp4',
  onVideoTrack: ({ track }) => {
    const decoder = new VideoDecoder({
      output: console.log,
      error: console.error,
    });
    decoder.configure(track); // track IS the VideoDecoderConfig
    return (sample) => {
      decoder.decode(new EncodedVideoChunk(sample));
    };
  },
});
```

**Key Feature**: Built-in backpressure - callbacks are async, parsing pauses until they resolve. Helper function `waitForQueueToBeLessThan()` available.

### 6.4 WebAV

- **GitHub**: https://github.com/WebAV-Tech/WebAV
- **Description**: Full web-based video editing SDK using WebCodecs. Claims 20x faster than ffmpeg.wasm. ~50KB minified.
- **Packages**: `av-cliper` (core), `av-canvas` (UI), `av-recorder` (capture).

```javascript
const spr1 = new OffscreenSprite(
  new MP4Clip((await fetch('./video/bunny.mp4')).body)
);
const com = new Combinator({ width: 1280, height: 720 });
await com.addSprite(spr1);
com.output(); // Returns ReadableStream
```

### 6.5 mp4-muxer (npm)

- **npm**: https://www.npmjs.com/package/mp4-muxer
- **Description**: Lightweight MP4 muxer for use with WebCodecs VideoEncoder output.

### 6.6 mp4box (npm)

- **npm**: https://www.npmjs.com/package/mp4box
- **Latest**: v1.0.0 with TypeScript support and ES module format
- **Install**: `npm install mp4box`

---

## 7. Known Issues & Workarounds

### 7.1 codedWidth/codedHeight vs track_width/track_height

**Issue** (w3c/webcodecs#495): `track.track_width` and `track.track_height` from mp4box.js have the Display Aspect Ratio (DAR) already applied. They are NOT the actual coded dimensions.

**Fix**: Use `track.video.width` and `track.video.height` instead:

```javascript
// WRONG - DAR applied
{ codedWidth: track.track_width, codedHeight: track.track_height }

// CORRECT - actual coded dimensions
{ codedWidth: track.video.width, codedHeight: track.video.height }
```

This was fixed in the W3C samples via PR #496.

### 7.2 VP8 Codec String Normalization

mp4box.js returns `"vp08.00.10.08"` but WebCodecs expects `"vp8"`:

```javascript
const codec = track.codec.startsWith('vp08') ? 'vp8' : track.codec;
```

### 7.3 avcC Box SPS/PPS Bug (older mp4box.js)

**Issue** (gpac/mp4box.js#154): In older versions, `BoxParser.avcCBox.prototype.write` referenced `this.SPS[i]` and `this.PPS[i]` instead of `this.SPS[i].nalu` and `this.PPS[i].nalu`, causing zero-filled SPS/PPS arrays.

**Fix**: Update to latest mp4box.js (v0.6.0+ / v1.0.0).

### 7.4 fileStart Property Required

mp4box.js requires each ArrayBuffer to have a `fileStart` property indicating the byte offset in the file:

```javascript
// WRONG
mp4box.appendBuffer(arrayBuffer);

// CORRECT
arrayBuffer.fileStart = byteOffset;
mp4box.appendBuffer(arrayBuffer);
```

### 7.5 Decoder Requires Keyframe After configure/flush/reset

After calling `decoder.configure()`, `decoder.flush()`, or `decoder.reset()`, the next chunk MUST be a keyframe. Otherwise you get: "A key frame is required after configure() or flush()."

### 7.6 Output File Size Issues with Muxing

When using mp4box.js for muxing (encoding pipeline), some users report generating near-empty files (9 bytes). This is typically caused by not properly handling the `addSample` timing or forgetting to call finalization methods.

### 7.7 Chrome Background Tab Throttling

When a tab is in the background, Chrome throttles `requestAnimationFrame` and `setTimeout`. Using a Web Worker with OffscreenCanvas avoids this throttling for rendering.

---

## 8. Seeking & Frame-Accurate Access

### The Challenge

WebCodecs has no built-in concept of seeking. To display a specific frame:
1. Find the nearest keyframe BEFORE the target timestamp
2. Decode sequentially from that keyframe to the target
3. Discard intermediate frames

### mp4box.js seek() Method

```javascript
// Seek to time (seconds). useRap=true snaps to nearest RAP (keyframe).
const seekResult = mp4box.seek(targetSeconds, true);
// seekResult.offset = byte offset in file to resume appendBuffer from
```

This does NOT decode frames - it just tells mp4box which samples to extract next.

### Frame Extraction for a Time Range

Filter samples in `onSamples` callback:

```javascript
mp4boxInputFile.onSamples = (track_id, ref, samples) => {
  const startTime = 2 * 1e6;  // 2 seconds in microseconds
  const endTime = 7 * 1e6;    // 7 seconds in microseconds

  for (const sample of samples) {
    const timestamp = (1e6 * sample.cts) / sample.timescale;
    if (timestamp >= startTime && timestamp <= endTime) {
      decoder.decode(new EncodedVideoChunk({
        type: sample.is_sync ? 'key' : 'delta',
        timestamp,
        duration: (1e6 * sample.duration) / sample.timescale,
        data: sample.data,
      }));
    }
  }
};
```

**Important**: You must still start decoding from a keyframe, even if it's before your `startTime`. Delta frames depend on previous frames.

### Seeking Pattern for Frame-Accurate Scrubbing

```javascript
async function seekToTime(targetTimeMicroseconds) {
  // 1. Reset decoder state
  await decoder.flush();
  // or: decoder.reset(); decoder.configure(config);

  // 2. Find nearest keyframe before target
  // (requires knowing GOP structure or scanning samples)

  // 3. Decode from keyframe to target, discarding intermediate frames
  let reachedTarget = false;
  for (const sample of samplesFromKeyframe) {
    const chunk = new EncodedVideoChunk({
      type: sample.is_sync ? "key" : "delta",
      timestamp: (sample.cts * 1e6) / sample.timescale,
      duration: (sample.duration * 1e6) / sample.timescale,
      data: sample.data,
    });
    decoder.decode(chunk);

    if (chunk.timestamp >= targetTimeMicroseconds) {
      reachedTarget = true;
      break;
    }
  }
}
```

### web-demuxer Alternative for Seeking

```javascript
// Much simpler API for seeking:
const chunk = await demuxer.seek('video', targetTimeInSeconds);
decoder.decode(chunk); // Already an EncodedVideoChunk
```

---

## 9. Backpressure & Queue Management

### The Problem

Parsing/demuxing is 10-100x faster than decoding. Without backpressure, all samples queue up in memory, causing:
- Memory exhaustion
- Performance degradation
- Possible tab crashes

### decodeQueueSize Property

```javascript
// VideoDecoder.decodeQueueSize = number of pending decode requests
// 'dequeue' event fires when the queue decreases

decoder.addEventListener('dequeue', () => {
  // Safe to feed more chunks
  if (decoder.decodeQueueSize < threshold) {
    feedMoreChunks();
  }
});
```

### Pattern: Throttled Feeding (from W3C video_renderer.js)

```javascript
async function fillFrameBuffer() {
  if (fillInProgress) return;
  fillInProgress = true;

  while (frameBuffer.length < FRAME_BUFFER_TARGET_SIZE &&
         decoder.decodeQueueSize < FRAME_BUFFER_TARGET_SIZE) {
    let chunk = await demuxer.getNextChunk();
    decoder.decode(chunk);
  }

  fillInProgress = false;
  setTimeout(fillFrameBuffer, 0); // Check again next tick
}
```

### Pattern: Drop Frames Under Pressure

```javascript
if (decoder.decodeQueueSize > MAX_QUEUE) {
  // Skip this chunk
  return;
}
decoder.decode(chunk);
```

### Remotion's Approach

```javascript
// Built-in backpressure: async callbacks pause parsing
const result = await parseMedia({
  src: url,
  onVideoTrack: ({ track }) => {
    const decoder = createVideoDecoder({ /* ... */ });
    return async (sample) => {
      await decoder.waitForQueueToBeLessThan(5);
      decoder.decode(new EncodedVideoChunk(sample));
    };
  },
});
```

---

## 10. VideoFrame Lifecycle & GPU Memory

### Critical Rule

**ALWAYS call `frame.close()` when done with a VideoFrame.** VideoFrame objects hold GPU memory. JavaScript's garbage collector does NOT reliably release them.

### Memory Budget

- 1080p frame: ~8MB (RGBA)
- 4K frame: ~32MB (RGBA)
- Typical GPU memory: 256MB-2GB
- Budget: ~30-60 frames at 1080p before running out

### Best Practices

```javascript
// 1. Close frames after rendering
decoder.output = (frame) => {
  ctx.drawImage(frame, 0, 0);
  frame.close(); // CRITICAL
};

// 2. Close stale frames when seeking
for (const staleFrame of framesToDiscard) {
  staleFrame.close();
}

// 3. Convert to ImageBitmap if you need to keep the image
const bitmap = await createImageBitmap(frame);
frame.close(); // Release GPU memory immediately
// bitmap uses less memory and doesn't hold GPU resources

// 4. Sliding window cleanup
function evictOldFrames(currentTime, windowSize) {
  for (const [time, frame] of frameCache) {
    if (Math.abs(time - currentTime) > windowSize) {
      frame.close();
      frameCache.delete(time);
    }
  }
}
```

### Common Leak Patterns

```javascript
// LEAK: Frame stored but never closed
outputFrames.push(frame);

// LEAK: Error path doesn't close
try {
  processFrame(frame);
} catch (e) {
  // frame.close() missing!
}

// LEAK: Overwriting reference without closing
currentFrame = newFrame; // Old currentFrame leaked!

// FIX:
if (currentFrame) currentFrame.close();
currentFrame = newFrame;
```

---

## 11. Audio Decoding & A/V Sync

### Audio Track Config from mp4box.js

```javascript
const audioConfig = {
  codec: audioTrack.codec,             // e.g., "mp4a.40.2" (AAC-LC)
  sampleRate: audioTrack.audio.sample_rate,
  numberOfChannels: audioTrack.audio.channel_count,
  description: getAudioSpecificConfig(), // ESDescriptor for AAC
};
```

### AAC Description Extraction

For AAC audio, the description comes from the `esds` box (Elementary Stream Descriptor):

```javascript
function getAudioSpecificConfig() {
  // Access the esds box from the track's sample description
  const trak = mp4boxFile.getTrackById(audioTrack.id);
  const entry = trak.mdia.minf.stbl.stsd.entries[0];
  // The esds box contains the AudioSpecificConfig
  if (entry.esds) {
    return entry.esds.esd.descs[0].descs[0].data;
  }
  return undefined; // For Opus, description may not be needed
}
```

### A/V Sync Architecture

The W3C audio-video-player sample uses this approach:

1. **Audio is the timing master**: `AudioContext.currentTime + outputLatency` provides the authoritative media time
2. **Main thread** reads `audioContext.currentTime` and posts it to the worker
3. **Worker** stores `lastMediaTimeSecs` and interpolates forward using `performance.now()`
4. **Video renderer** selects the frame closest to the current audio time

```javascript
// Main thread: periodically send audio time to worker
setInterval(() => {
  worker.postMessage({
    command: 'update-media-time',
    mediaTimeSecs: audioContext.currentTime,
    mediaTimeCapturedAtHighResTimestamp: performance.now(),
  });
}, 1000);

// Worker: interpolate media time
function getMediaTimeMicroSeconds() {
  let msecsSinceCapture = performance.now() - lastMediaTimeCapturePoint;
  return ((lastMediaTimeSecs * 1000) + msecsSinceCapture) * 1000;
}
```

### Browser Support (as of 2025-2026)

- **VideoDecoder**: Chrome 94+, Edge 94+, Safari 16.4+
- **AudioDecoder**: Chrome 94+, Edge 94+, Safari Technology Preview only (not in stable Safari)
- **Firefox**: No WebCodecs support yet

---

## 12. mp4box.js Modern Usage (v1.0+)

### Version History
- **v0.5.x**: Original JavaScript, CommonJS
- **v0.6.0**: Refactored to ES modules, rewritten in TypeScript
- **v1.0.0** (June 2025): Stable release with full TypeScript support, ES module + CJS compatibility

### Installation

```bash
npm install mp4box
```

### ES Module Import

```javascript
import MP4Box from 'mp4box';

const mp4boxFile = MP4Box.createFile();
```

### CDN Usage

```html
<script src="https://cdn.jsdelivr.net/npm/mp4box/dist/mp4box.all.js"></script>
```

### Core API

```javascript
const mp4boxFile = MP4Box.createFile();

// Event handlers
mp4boxFile.onError = (error) => console.error(error);

mp4boxFile.onReady = (info) => {
  // info.videoTracks[0] - first video track
  // info.audioTracks[0] - first audio track
  // info.duration / info.timescale = duration in seconds

  const track = info.videoTracks[0];
  // track.id, track.codec, track.video.width, track.video.height
  // track.timescale, track.nb_samples, track.track_width, track.track_height

  mp4boxFile.setExtractionOptions(track.id, null, {
    nbSamples: 100,        // samples per onSamples callback
    rapAlignement: true,   // start batches at keyframes
  });
  mp4boxFile.start();
};

mp4boxFile.onSamples = (trackId, ref, samples) => {
  // samples[].is_sync, .cts, .dts, .duration, .timescale, .data, .size
};

// Feed data
const buffer = await fetch(url).then(r => r.arrayBuffer());
buffer.fileStart = 0;
mp4boxFile.appendBuffer(buffer);
mp4boxFile.flush();

// Seeking
const seekResult = mp4boxFile.seek(timeInSeconds, true); // true = snap to RAP
// seekResult.offset = next byte offset needed

// Control
mp4boxFile.start();  // Begin/resume sample extraction
mp4boxFile.stop();   // Pause sample extraction
```

---

## 13. Summary of All Sources

### Official W3C / Standards
- [W3C WebCodecs Samples](https://w3c.github.io/webcodecs/samples/) - Official demo collection
- [W3C Video Decode Display](https://w3c.github.io/webcodecs/samples/video-decode-display/) - MP4 decode + render demo
- [W3C Audio Video Player](https://w3c.github.io/webcodecs/samples/audio-video-player/audio_video_player.html) - Full A/V sync player
- [W3C WebCodecs GitHub](https://github.com/w3c/webcodecs) - Source code for all samples
- [WebCodecs Spec](https://www.w3.org/TR/webcodecs/) - W3C specification
- [Chrome WebCodecs Best Practices](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs) - Chrome developer docs

### GitHub Repositories
- [gpac/mp4box.js](https://github.com/gpac/mp4box.js) - MP4Box.js library
- [vjeux/mp4-h264-re-encode](https://github.com/vjeux/mp4-h264-re-encode) - Complete re-encode example
- [chijete/CrafyVideoJS](https://github.com/chijete/CrafyVideoJS) - MP4 decode/encode library
- [bilibili/web-demuxer](https://github.com/bilibili/web-demuxer) - Multi-format WebAssembly demuxer
- [WebAV-Tech/WebAV](https://github.com/WebAV-Tech/WebAV) - Web video editing SDK
- [facebookexperimental/webcodecs-capture-play](https://github.com/facebookexperimental/webcodecs-capture-play) - Low-latency streaming

### npm Packages
- [mp4box](https://www.npmjs.com/package/mp4box) - mp4box.js on npm (v1.0.0+)
- [web-demuxer](https://www.npmjs.com/package/web-demuxer) - Bilibili's multi-format demuxer
- [mp4-muxer](https://www.npmjs.com/package/mp4-muxer) - Lightweight MP4 muxer for WebCodecs

### Documentation & Articles
- [MDN WebCodecs API](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) - MDN reference
- [MDN VideoDecoder](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder) - VideoDecoder API reference
- [Remotion WebCodecs Docs](https://www.remotion.dev/docs/media-parser/webcodecs) - Remotion + WebCodecs guide
- [Fast Video Rendering (Pietrasiak)](https://pietrasiak.com/fast-video-rendering-and-encoding-using-web-apis) - Performance article
- [Revideo 70x Faster Rendering](https://re.video/blog/faster-rendering) - Performance case study
- [Hello WebCodecs (W3C Workshop)](https://www.w3.org/2021/03/media-production-workshop/talks/chris-cunningham-hello-webcodecs.html) - W3C workshop talk

### Issue Trackers (Key Issues)
- [w3c/webcodecs#495](https://github.com/w3c/webcodecs/issues/495) - codedWidth/codedHeight fix
- [w3c/webcodecs#87](https://github.com/w3c/webcodecs/issues/87) - Frame-accurate seeking discussion
- [gpac/mp4box.js#243](https://github.com/gpac/mp4box.js/issues/243) - Creating video with WebCodecs
- [gpac/mp4box.js#374](https://github.com/gpac/mp4box.js/issues/374) - Extracting frames for time range
- [gpac/mp4box.js#375](https://github.com/gpac/mp4box.js/issues/375) - Saving MP4 with WebCodecs
- [gpac/mp4box.js#154](https://github.com/gpac/mp4box.js/issues/154) - avcC SPS/PPS write bug
- [w3c/webcodecs#885](https://github.com/w3c/webcodecs/issues/885) - Memory leak in background tabs
- [mp4box.js v1.0.0 Announcement](https://gpac.io/2025/06/19/announcing-mp4box-js-1-0-0-with-typescript-support/) - TypeScript + ESM support
