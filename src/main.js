import { createFile, DataStream } from 'mp4box';

// --- DOM ---
const dropzone = document.getElementById('dropzone');
const player = document.getElementById('player');
const canvas = document.getElementById('canvas');
const controls = document.getElementById('controls');
const playBtn = document.getElementById('playBtn');
const scrubber = document.getElementById('scrubber');
const timeDisplay = document.getElementById('time');
const fileInput = document.getElementById('fileInput');
const statsOverlay = document.getElementById('statsOverlay');
const statsToggle = document.getElementById('statsToggle');

// --- State ---
let samples = [];       // { timestamp, duration, isKey, data }
let keyframes = [];     // indices into samples[] that are sync points
let decoderConfig = null;
let duration = 0;
let currentTime = 0;
let playing = false;
let playAbort = null;   // AbortController for stopping playback
let isScrubbing = false;
let presentationIndex = []; // sorted by presentation timestamp -> decode-order index

// --- Frame Cache (spatial sliding window, byte-based budget) ---
const frameCache = new Map(); // sampleIndex → ImageBitmap
const CACHE_BUDGET_BYTES = 500 * 1024 * 1024; // 500MB
let cacheSizeBytes = 0;
let seekBusy = false;
let pendingSeekTime = null;

// --- Persistent Seek Decoder (reused across seeks) ---
let seekDecoder = null;
let seekDecoderOutput = [];
const MAX_DECODE_QUEUE = 5;

// --- Stats ---
let statsVisible = false;
let statsRAF = null;
const stats = {
  codec: '', resolution: '', totalFrames: 0, totalKeyframes: 0, fps: 0,
  seekCount: 0, cacheHits: 0, cacheMisses: 0, lastSeekMs: 0,
  framesDecoded: 0, lastGopDecodeMs: 0, lastGopSize: 0,
  cachedFrames: 0, cacheBudgetMB: 500,
  renderMode: '-', renderCount: 0, lastRenderUs: 0,
  playbackFps: 0, droppedFrames: 0,
};

// =============================================
// FILE LOADING
// =============================================
document.addEventListener('dragenter', e => { e.preventDefault(); e.stopPropagation(); document.body.classList.add('dragover'); });
document.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); });
document.addEventListener('dragleave', e => { e.preventDefault(); if (!e.relatedTarget) document.body.classList.remove('dragover'); });
document.addEventListener('drop', e => {
  e.preventDefault(); e.stopPropagation();
  document.body.classList.remove('dragover');
  if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
});
dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { if (fileInput.files[0]) loadFile(fileInput.files[0]); });

async function loadFile(file) {
  dropzone.textContent = 'Loading...';
  const arrayBuffer = await file.arrayBuffer();
  demux(arrayBuffer);
}

// =============================================
// DEMUXING (mp4box.js - W3C pattern)
// =============================================
function demux(arrayBuffer) {
  samples = [];
  keyframes = [];
  presentationIndex = [];

  // Clear cache and decoder for new file
  for (const bitmap of frameCache.values()) bitmap.close();
  frameCache.clear();
  cacheSizeBytes = 0;
  if (seekDecoder && seekDecoder.state !== 'closed') {
    seekDecoder.close();
    seekDecoder = null;
  }
  for (const f of seekDecoderOutput) f.close();
  seekDecoderOutput = [];

  const mp4 = createFile();

  mp4.onReady = (info) => {
    const track = info.videoTracks[0];
    if (!track) { dropzone.textContent = 'No video track found'; return; }

    duration = info.duration / info.timescale;
    stats.codec = track.codec;
    stats.resolution = `${track.video.width}x${track.video.height}`;

    decoderConfig = {
      codec: track.codec,
      codedWidth: track.video.width,
      codedHeight: track.video.height,
      description: extractDescription(mp4, track),
    };

    canvas.width = track.video.width;
    canvas.height = track.video.height;

    mp4.setExtractionOptions(track.id);
    mp4.start();
  };

  mp4.onSamples = (_id, _ref, batch) => {
    for (const sample of batch) {
      if (sample.is_sync) keyframes.push(samples.length);
      samples.push({
        timestamp: Math.round(1e6 * sample.cts / sample.timescale),
        duration: Math.round(1e6 * sample.duration / sample.timescale),
        isKey: sample.is_sync,
        data: sample.data,
      });
    }
  };

  mp4.onError = (e) => { dropzone.textContent = 'Error: ' + e; };

  arrayBuffer.fileStart = 0;
  mp4.appendBuffer(arrayBuffer);
  mp4.flush();

  // mp4box fires onSamples synchronously during flush, so samples are ready now
  if (samples.length > 0) {
    presentationIndex = samples
      .map((sample, decodeIndex) => ({ timestamp: sample.timestamp, decodeIndex }))
      .sort((a, b) => (a.timestamp - b.timestamp) || (a.decodeIndex - b.decodeIndex));

    stats.totalFrames = samples.length;
    stats.totalKeyframes = keyframes.length;
    stats.fps = duration > 0 ? (samples.length / duration).toFixed(2) : 0;
    initPlayer();
  } else {
    dropzone.textContent = 'No samples found';
  }
}

function extractDescription(mp4, track) {
  // W3C reference pattern: extract avcC/hvcC/vpcC/av1C box
  const trak = mp4.getTrackById(track.id);
  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (box) {
      const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
      box.write(stream);
      return new Uint8Array(stream.buffer, 8); // skip box header
    }
  }
  return undefined;
}

// =============================================
// WEBGPU
// =============================================
let gpuDevice, gpuContext, gpuPipelineExternal, gpuPipelineBitmap, gpuSampler;
let gpuBitmapTexture = null;
let gpuBitmapTextureView = null;
let gpuBitmapTextureWidth = 0;
let gpuBitmapTextureHeight = 0;

async function initWebGPU() {
  if (!navigator.gpu) throw new Error('WebGPU not supported');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No GPU adapter');
  gpuDevice = await adapter.requestDevice();

  gpuContext = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();
  gpuContext.configure({ device: gpuDevice, format, alphaMode: 'opaque' });

  const vtx = `
    struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
    @vertex fn vs(@builtin(vertex_index) i: u32) -> V {
      let uv = vec2f(f32((i << 1) & 2), f32(i & 2));
      return V(vec4f(uv * 2.0 - 1.0, 0.0, 1.0), vec2f(uv.x, 1.0 - uv.y));
    }`;

  const mkPipeline = (frag) => {
    const mod = gpuDevice.createShaderModule({ code: vtx + frag });
    return gpuDevice.createRenderPipeline({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs' },
      fragment: { module: mod, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
  };

  gpuPipelineExternal = mkPipeline(`
    @group(0) @binding(0) var s: sampler;
    @group(0) @binding(1) var t: texture_external;
    @fragment fn fs(in: V) -> @location(0) vec4f {
      return textureSampleBaseClampToEdge(t, s, in.uv);
    }`);

  gpuPipelineBitmap = mkPipeline(`
    @group(0) @binding(0) var s: sampler;
    @group(0) @binding(1) var t: texture_2d<f32>;
    @fragment fn fs(in: V) -> @location(0) vec4f {
      return textureSample(t, s, in.uv);
    }`);

  gpuSampler = gpuDevice.createSampler({ magFilter: 'linear', minFilter: 'linear' });
}

function gpuRenderFrame(frame) {
  const t0 = performance.now();
  const tex = gpuDevice.importExternalTexture({ source: frame });
  const bg = gpuDevice.createBindGroup({
    layout: gpuPipelineExternal.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: gpuSampler }, { binding: 1, resource: tex }],
  });
  const enc = gpuDevice.createCommandEncoder();
  const pass = enc.beginRenderPass({ colorAttachments: [{ view: gpuContext.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
  pass.setPipeline(gpuPipelineExternal);
  pass.setBindGroup(0, bg);
  pass.draw(3);
  pass.end();
  gpuDevice.queue.submit([enc.finish()]);
  stats.renderCount++;
  stats.lastRenderUs = (performance.now() - t0) * 1000;
  stats.renderMode = 'WebGPU zero-copy';
}

function ensureGpuBitmapTexture(width, height) {
  if (gpuBitmapTexture && gpuBitmapTextureWidth === width && gpuBitmapTextureHeight === height) {
    return;
  }

  if (gpuBitmapTexture) {
    gpuBitmapTexture.destroy();
  }

  gpuBitmapTexture = gpuDevice.createTexture({
    size: [width, height],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  gpuBitmapTextureView = gpuBitmapTexture.createView();
  gpuBitmapTextureWidth = width;
  gpuBitmapTextureHeight = height;
}

function gpuRenderBitmap(bitmap) {
  // Prefer the same external-texture path as playback. This avoids driver/browser
  // differences in the ImageBitmap copy path during seeks.
  if (typeof VideoFrame === 'function') {
    let frame;
    try {
      frame = new VideoFrame(bitmap);
      gpuRenderFrame(frame);
      stats.renderMode = 'WebGPU bitmap->VideoFrame';
      return;
    } catch {
      // Fall back to the texture copy path below.
    } finally {
      if (frame) frame.close();
    }
  }

  const t0 = performance.now();
  ensureGpuBitmapTexture(bitmap.width, bitmap.height);
  gpuDevice.queue.copyExternalImageToTexture(
    { source: bitmap },
    { texture: gpuBitmapTexture },
    [bitmap.width, bitmap.height],
  );
  const bg = gpuDevice.createBindGroup({
    layout: gpuPipelineBitmap.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: gpuSampler }, { binding: 1, resource: gpuBitmapTextureView }],
  });
  const enc = gpuDevice.createCommandEncoder();
  const pass = enc.beginRenderPass({ colorAttachments: [{ view: gpuContext.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
  pass.setPipeline(gpuPipelineBitmap);
  pass.setBindGroup(0, bg);
  pass.draw(3);
  pass.end();
  gpuDevice.queue.submit([enc.finish()]);
  stats.renderCount++;
  stats.lastRenderUs = (performance.now() - t0) * 1000;
  stats.renderMode = 'WebGPU bitmap';
}

// =============================================
// PLAYER INIT
// =============================================
async function initPlayer() {
  const support = await VideoDecoder.isConfigSupported(decoderConfig);
  if (!support.supported) {
    dropzone.textContent = 'Codec not supported: ' + decoderConfig.codec;
    return;
  }

  try {
    await initWebGPU();
  } catch (e) {
    dropzone.textContent = 'WebGPU error: ' + e.message;
    return;
  }

  dropzone.classList.add('hidden');
  player.classList.remove('hidden');
  controls.classList.remove('hidden');

  await seekToTime(0);
  updateTimeDisplay();
}

// =============================================
// DECODING (W3C fire-and-forget pattern)
// =============================================

// Decode samples from gopStart up to (and including) targetIdx.
// Returns cached bitmaps plus the best decoded frame to render for this seek.
async function decodeToFrame(gopStart, targetIdx, targetUs) {
  // Clean up leftover output frames from previous decode
  for (const f of seekDecoderOutput) f.close();
  seekDecoderOutput = [];

  // Reset or recreate persistent decoder (avoids create/close per seek)
  if (!seekDecoder || seekDecoder.state === 'closed') {
    seekDecoder = new VideoDecoder({
      output(frame) { seekDecoderOutput.push(frame); },
      error(e) { console.error('[Decoder]', e); },
    });
  } else {
    seekDecoder.reset();
  }
  seekDecoder.configure(decoderConfig);

  let aborted = false;

  // Feed from GOP start to target with backpressure + early abort
  for (let i = gopStart; i <= targetIdx; i++) {
    // Abort early if user scrubbed to a new position
    if (pendingSeekTime !== null) {
      aborted = true;
      break;
    }

    const s = samples[i];
    seekDecoder.decode(new EncodedVideoChunk({
      type: s.isKey ? 'key' : 'delta',
      timestamp: s.timestamp,
      duration: s.duration,
      data: s.data,
    }));

    // Backpressure: wait if decoder queue is saturated
    if (seekDecoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      await new Promise(r => {
        seekDecoder.addEventListener('dequeue', r, { once: true });
      });
    }
  }

  if (aborted) {
    seekDecoder.reset(); // Drop all pending work immediately
  } else {
    await seekDecoder.flush(); // Wait for remaining output
  }

  // Match output frames to sample indices by timestamp (handles B-frame reordering)
  const tsToIndex = new Map();
  for (let i = gopStart; i <= targetIdx; i++) {
    tsToIndex.set(samples[i].timestamp, i);
  }

  const result = new Map();
  let renderFrame = null;
  let renderFrameDistance = Number.POSITIVE_INFINITY;

  for (const frame of seekDecoderOutput) {
    const frameDistance = Math.abs(frame.timestamp - targetUs);
    if (!renderFrame || frameDistance < renderFrameDistance) {
      if (renderFrame) renderFrame.close();
      renderFrame = frame.clone();
      renderFrameDistance = frameDistance;
    }

    const idx = tsToIndex.get(frame.timestamp);
    if (idx !== undefined && !frameCache.has(idx)) {
      result.set(idx, await createImageBitmap(frame));
    }
    frame.close();
  }
  seekDecoderOutput = [];

  stats.framesDecoded += result.size;
  return { bitmaps: result, renderFrame };
}

// =============================================
// SEEKING
// =============================================
function findPresentationPositionAtTime(targetUs) {
  if (presentationIndex.length === 0) return 0;

  let lo = 0, hi = presentationIndex.length - 1, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (presentationIndex[mid].timestamp <= targetUs) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

function findSampleAtTime(targetUs) {
  return presentationIndex[findPresentationPositionAtTime(targetUs)]?.decodeIndex ?? 0;
}

function findRenderableSampleAtTime(targetUs, fallbackIdx) {
  if (presentationIndex.length === 0) return fallbackIdx;

  const startPos = findPresentationPositionAtTime(targetUs);

  for (let pos = startPos; pos >= 0; pos--) {
    const idx = presentationIndex[pos].decodeIndex;
    if (frameCache.has(idx)) return idx;
  }

  for (let pos = startPos + 1; pos < presentationIndex.length; pos++) {
    const idx = presentationIndex[pos].decodeIndex;
    if (frameCache.has(idx)) return idx;
  }

  return fallbackIdx;
}

function gopRange(sampleIdx) {
  // Find GOP [start, end) containing sampleIdx
  let start = 0;
  for (let k = keyframes.length - 1; k >= 0; k--) {
    if (keyframes[k] <= sampleIdx) { start = keyframes[k]; break; }
  }
  let end = samples.length;
  for (let k = 0; k < keyframes.length; k++) {
    if (keyframes[k] > start) { end = keyframes[k]; break; }
  }
  return [start, end];
}

async function seekToTime(timeSec) {
  // Always update currentTime immediately so play resumes from correct position
  currentTime = timeSec;
  updateTimeDisplay();

  // If a seek is already running, just queue the latest and return
  if (seekBusy) {
    pendingSeekTime = timeSec;
    return;
  }

  seekBusy = true;
  await doSeek(timeSec);

  // Drain: process the latest pending seek (skip intermediate positions)
  while (pendingSeekTime !== null) {
    const next = pendingSeekTime;
    pendingSeekTime = null;
    await doSeek(next);
  }

  seekBusy = false;
}

async function doSeek(timeSec) {
  const t0 = performance.now();
  const targetUs = timeSec * 1e6;
  const targetIdx = findSampleAtTime(targetUs);
  const renderedTime = samples[targetIdx]?.timestamp / 1e6 ?? timeSec;

  stats.seekCount++;

  // Cache hit? Render instantly
  if (frameCache.has(targetIdx)) {
    stats.cacheHits++;
    gpuRenderBitmap(frameCache.get(targetIdx));
    stats.lastSeekMs = performance.now() - t0;
    currentTime = renderedTime;
    updateTimeDisplay();
    updateScrubber();
    return;
  }

  // Cache miss: decode from GOP keyframe up to target
  stats.cacheMisses++;
  const [gopStart] = gopRange(targetIdx);
  stats.lastGopSize = targetIdx - gopStart + 1;

  const decodeStart = performance.now();
  let decoded;
  try {
    decoded = await decodeToFrame(gopStart, targetIdx, targetUs);
  } catch (e) {
    console.error('[Seek] decode failed:', e);
    return;
  }
  stats.lastGopDecodeMs = performance.now() - decodeStart;

  // If user scrubbed further while we decoded, still cache but skip render
  const skipRender = pendingSeekTime !== null;

  // Cache decoded frames (always useful even if we skip render)
  const frameBytes = decoderConfig.codedWidth * decoderConfig.codedHeight * 4;
  for (const [idx, bitmap] of decoded.bitmaps) {
    frameCache.set(idx, bitmap);
    cacheSizeBytes += frameBytes;
  }
  stats.cachedFrames = frameCache.size;

  // Render the directly decoded frame first. This avoids relying on exact
  // timestamp-to-cache mapping before the user sees the new position.
  let renderIdx = targetIdx;
  let renderedNow = false;
  let renderedTimeSec = renderedTime;
  if (!skipRender) {
    if (decoded.renderFrame) {
      renderedTimeSec = decoded.renderFrame.timestamp / 1e6;
      renderIdx = findRenderableSampleAtTime(decoded.renderFrame.timestamp, targetIdx);
      gpuRenderFrame(decoded.renderFrame);
      renderedNow = true;
      decoded.renderFrame.close();
    } else {
      renderIdx = findRenderableSampleAtTime(targetUs, targetIdx);
      if (frameCache.has(renderIdx)) {
        gpuRenderBitmap(frameCache.get(renderIdx));
        renderedNow = true;
      }
    }
  }
  if (decoded.renderFrame && !renderedNow) decoded.renderFrame.close();

  stats.lastSeekMs = performance.now() - t0;
  currentTime = renderedNow
    ? renderedTimeSec
    : renderedTime;
  updateTimeDisplay();
  updateScrubber();
  evictCache(targetIdx);
}

function evictCache(currentIdx) {
  if (cacheSizeBytes <= CACHE_BUDGET_BYTES) return;

  const frameBytes = decoderConfig.codedWidth * decoderConfig.codedHeight * 4;

  // Sort by distance from playhead (closest first), evict farthest
  const keys = [...frameCache.keys()];
  keys.sort((a, b) => Math.abs(a - currentIdx) - Math.abs(b - currentIdx));

  for (let i = keys.length - 1; i >= 0 && cacheSizeBytes > CACHE_BUDGET_BYTES; i--) {
    frameCache.get(keys[i]).close();
    frameCache.delete(keys[i]);
    cacheSizeBytes -= frameBytes;
  }

  stats.cachedFrames = frameCache.size;
}

// =============================================
// PLAYBACK
// =============================================
async function startPlayback() {
  if (playing) return;
  playing = true;
  playBtn.textContent = 'Pause';
  playAbort = new AbortController();

  const startIdx = findSampleAtTime(currentTime * 1e6);
  const [gopStart] = gopRange(startIdx);

  // Decode from GOP start, collect all frames for preroll + playback
  const outputFrames = [];
  const decoder = new VideoDecoder({
    output(frame) { outputFrames.push(frame); },
    error(e) { console.error('[Playback]', e); },
  });
  decoder.configure(decoderConfig);

  // Feed preroll (GOP start to current) + forward frames
  const playStartWall = performance.now();
  const playStartTime = currentTime;
  let frameIdx = gopStart;
  let fpsCount = 0;
  let fpsStart = performance.now();

  // Feed chunks in batches and render as we go
  for (let i = gopStart; i < samples.length; i++) {
    if (!playing) break;

    const s = samples[i];
    decoder.decode(new EncodedVideoChunk({
      type: s.isKey ? 'key' : 'delta',
      timestamp: s.timestamp,
      duration: s.duration,
      data: s.data,
    }));

    // Let decoder produce output
    if (decoder.decodeQueueSize > 10) {
      await new Promise(r => { decoder.addEventListener('dequeue', r, { once: true }); });
    }

    // Render any available frames
    while (outputFrames.length > 0) {
      const frame = outputFrames.shift();
      const frameSec = frame.timestamp / 1e6;

      // Skip preroll frames
      if (frameSec < playStartTime - 0.01) {
        frame.close();
        continue;
      }

      // Wait for presentation time
      const elapsed = (performance.now() - playStartWall) / 1000;
      const target = frameSec - playStartTime;
      const waitMs = (target - elapsed) * 1000;

      if (waitMs > 1) {
        await new Promise(r => setTimeout(r, waitMs));
      }

      if (!playing) { frame.close(); break; }

      // Drop late frames
      const nowElapsed = (performance.now() - playStartWall) / 1000;
      if (target < nowElapsed - 0.05) {
        frame.close();
        stats.droppedFrames++;
        continue;
      }

      stats.renderMode = 'WebGPU zero-copy';
      gpuRenderFrame(frame);
      frame.close();

      currentTime = frameSec;
      updateTimeDisplay();
      updateScrubber();

      // FPS
      fpsCount++;
      const fpsDelta = (performance.now() - fpsStart) / 1000;
      if (fpsDelta >= 0.5) {
        stats.playbackFps = fpsCount / fpsDelta;
        fpsCount = 0;
        fpsStart = performance.now();
      }
    }
  }

  // Drain remaining frames
  if (playing) {
    await decoder.flush();
    while (outputFrames.length > 0) {
      const frame = outputFrames.shift();
      frame.close();
    }
  }

  decoder.close();
  stopPlayback();
}

function stopPlayback() {
  playing = false;
  playBtn.textContent = 'Play';
  if (playAbort) playAbort.abort();
  stats.playbackFps = 0;
}

// =============================================
// CONTROLS
// =============================================
playBtn.addEventListener('click', () => {
  if (playing) stopPlayback();
  else startPlayback();
});

scrubber.addEventListener('input', () => {
  stopPlayback();
  const targetTime = (scrubber.value / 1000) * duration;
  seekToTime(targetTime).catch(e => console.error('[Scrub] error:', e));
});

scrubber.addEventListener('pointerdown', () => {
  isScrubbing = true;
});

scrubber.addEventListener('pointerup', () => {
  isScrubbing = false;
  updateScrubber();
});

scrubber.addEventListener('pointercancel', () => {
  isScrubbing = false;
  updateScrubber();
});

scrubber.addEventListener('change', () => {
  isScrubbing = false;
  updateScrubber();
});

scrubber.addEventListener('blur', () => {
  isScrubbing = false;
});

function updateScrubber() {
  if (isScrubbing) return;
  scrubber.value = duration > 0 ? (currentTime / duration) * 1000 : 0;
}

function updateTimeDisplay() {
  const fmt = s => `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, '0')}`;
  timeDisplay.textContent = `${fmt(currentTime)} / ${fmt(duration)}`;
}

// =============================================
// STATS OVERLAY
// =============================================
statsToggle.addEventListener('click', () => {
  statsVisible = !statsVisible;
  statsOverlay.classList.toggle('visible', statsVisible);
  statsToggle.classList.toggle('active', statsVisible);
  if (statsVisible && !statsRAF) (function tick() { updateStats(); statsRAF = requestAnimationFrame(tick); })();
  else if (!statsVisible && statsRAF) { cancelAnimationFrame(statsRAF); statsRAF = null; }
});

function updateStats() {
  const hitPct = stats.seekCount > 0 ? ((stats.cacheHits / stats.seekCount) * 100).toFixed(0) : '0';
  const memMB = stats.cachedFrames > 0 && decoderConfig
    ? ((decoderConfig.codedWidth * decoderConfig.codedHeight * 4 * stats.cachedFrames) / 1048576).toFixed(0) : '0';

  statsOverlay.textContent =
`VIDEO  ${stats.codec}  ${stats.resolution}  ${stats.fps} fps
       ${stats.totalFrames} frames  ${stats.totalKeyframes} keyframes

SEEK   ${stats.seekCount} seeks  ${hitPct}% cache hit
       last: ${stats.lastSeekMs.toFixed(1)} ms

DECODE ${stats.framesDecoded} frames total
       last GOP: ${stats.lastGopSize} frames / ${stats.lastGopDecodeMs.toFixed(1)} ms

CACHE  ${stats.cachedFrames} frames  ~${memMB} MB / ${stats.cacheBudgetMB} MB

RENDER ${stats.renderMode}
       ${stats.renderCount} draws  ${stats.lastRenderUs.toFixed(0)} µs

PLAY   ${stats.playbackFps.toFixed(1)} fps  ${stats.droppedFrames} dropped`;
}
