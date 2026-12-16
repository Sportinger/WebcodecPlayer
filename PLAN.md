# WebCodec Player - Implementierungsplan

> Standalone, hochperformanter WebCodecs-basierter Video-Player im Browser
> Fokus: Frame-genaues Scrubbing + Multi-Clip-Wiedergabe gleicher Source

---

## Architektur-Übersicht

```
┌─────────────────────────────────────────────────────────────┐
│  Main Thread                                                │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │  UI/Controls │  │  Timeline    │  │  Clip Manager    │  │
│  │  (Scrubbar,  │  │  (Clip-Model,│  │  (Clip CRUD,     │  │
│  │   Play/Pause)│  │   Playhead)  │  │   Source Cache)  │  │
│  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘  │
│         │                 │                    │             │
│         └────────┬────────┴────────────────────┘             │
│                  │ postMessage (seek/play/pause commands)    │
│                  ▼                                           │
├─────────────────────────────────────────────────────────────┤
│  Decode Worker (single worker, full pipeline)               │
│  ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐   │
│  │  Demuxer    │  │  Decoder     │  │  Frame Cache     │   │
│  │  (mp4box.js)│──│  Pool (2-3   │──│  (ImageBitmap    │   │
│  │  + Keyframe │  │  VideoDecoder│  │   sliding window) │   │
│  │    Index    │  │  instances)  │  │                   │   │
│  └─────────────┘  └──────────────┘  └────────┬──────────┘   │
│                                               │              │
│  ┌────────────────────────────────────────────▼──────────┐   │
│  │  Renderer (OffscreenCanvas)                           │   │
│  │  WebGPU importExternalTexture → WebGL fallback        │   │
│  │  → Canvas2D BitmapRenderer fallback                   │   │
│  └───────────────────────────────────────────────────────┘   │
├─────────────────────────────────────────────────────────────┤
│  Audio Worker (AudioWorklet)                                │
│  ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐   │
│  │  Audio      │  │  AudioDecoder│  │  Ring Buffer     │   │
│  │  Demux      │──│              │──│  (SharedArray     │   │
│  │             │  │              │  │   Buffer)         │   │
│  └─────────────┘  └──────────────┘  └──────────────────┘   │
│  Audio = Timing Master (audioContext.currentTime)           │
└─────────────────────────────────────────────────────────────┘
```

---

## Kern-Erkenntnisse aus der Research

### Scrubbing-Performance

1. **Das Keyframe-Problem**: Nach `flush()` / `reset()` muss der nächste Chunk ein Keyframe sein. Bei GOP=60 (2s @ 30fps) müssen bis zu 59 Frames "weggeworfen" werden um einen einzelnen Frame zu erreichen.
2. **Lösung: Full-GOP-Cache**: Beim Dekodieren zum Zielframe werden ALLE Zwischen-Frames als `ImageBitmap` gecacht. Forward-Stepping wird dann instant.
3. **Stale-Seek-Cancellation**: Bei schnellem Scrubbing `decoder.reset()` aufrufen um laufende Decodes abzubrechen, nur den letzten Seek-Request bearbeiten.
4. **Sliding Window Cache**: Bidirektionaler Buffer um den Playhead, gewichtet in Bewegungsrichtung.
5. **ImageBitmap statt VideoFrame cachen**: `createImageBitmap(videoFrame)` → VideoFrame sofort `.close()`. ImageBitmaps halten keinen GPU-Decoder-Slot blockiert.

### Multi-Clip gleiche Source

1. **Single Demuxer, Shared ArrayBuffer**: Datei einmal laden, ArrayBuffer teilen, Keyframe-Index einmal bauen.
2. **Decoder-Pool (2-3 Instanzen)**: Ein aktiver Decoder, ein Lookahead-Decoder für nächsten Clip, ein draining.
3. **Clip-Modell**: `{ sourceId, inPoint, outPoint, timelineOffset, trackIndex }`
4. **Preroll**: Für jeden Clip-Start den nächsten Keyframe VOR inPoint finden, von dort dekodieren, Frames vor inPoint verwerfen.

### Rendering (Performance-Ranking)

| Methode | Chrome | Firefox | Safari |
|---------|--------|---------|--------|
| **WebGPU** `importExternalTexture` | 1230fps | 430fps | 610fps |
| **BitmapRenderer** `transferFromImageBitmap` | 1120fps | 230fps | 220fps |
| **Canvas2D** `drawImage` | 960fps | 70fps | 230fps |

### Memory-Budget

- 1080p YUV420 Frame ≈ 4MB, 4K ≈ 16MB
- 1 GOP (60 Frames) @ 1080p ≈ 240MB → Max ~2 GOPs im Cache halten
- `VideoFrame.close()` IMMER sofort aufrufen nach Konvertierung zu ImageBitmap
- Backpressure via `decodeQueueSize` monitoring

---

## Dateistruktur

```
src/
├── main.js                    # Entry Point, UI Setup
├── player/
│   ├── Player.js              # Haupt-Player-Klasse (Fassade)
│   ├── Timeline.js            # Timeline-/Clip-Modell
│   └── Clip.js                # Clip-Datenstruktur
├── decode/
│   ├── decode-worker.js       # Web Worker: Demux + Decode + Render Pipeline
│   ├── Demuxer.js             # mp4box.js Wrapper, Keyframe-Index-Builder
│   ├── DecoderPool.js         # VideoDecoder-Pool-Management (2-3 Instanzen)
│   └── FrameCache.js          # Sliding-Window ImageBitmap Cache mit LRU
├── render/
│   ├── Renderer.js            # Renderer-Abstraktion (Auto-Detection)
│   ├── WebGPURenderer.js      # WebGPU importExternalTexture Path
│   ├── WebGLRenderer.js       # WebGL Fallback
│   └── CanvasRenderer.js      # Canvas2D BitmapRenderer Fallback
├── audio/
│   ├── AudioPipeline.js       # AudioDecoder + AudioContext Setup
│   ├── audio-worklet.js       # AudioWorkletProcessor mit Ring Buffer
│   └── AudioSync.js           # A/V Sync via audioContext.currentTime
├── source/
│   ├── SourceManager.js       # Source-File Laden, Caching (IndexedDB)
│   └── SourceFile.js          # Source-Abstraktion (ArrayBuffer + Metadata)
└── utils/
    ├── codec-detect.js        # VideoDecoder.isConfigSupported() Wrapper
    └── constants.js           # Shared Constants
```

---

## Implementierungsphasen

### Phase 1: Core Demuxing & Single-Frame Decode
**Ziel:** MP4 laden, einen beliebigen Frame dekodieren und auf Canvas anzeigen.

1. **Source Loading**
   - `SourceManager`: MP4 per `fetch()` laden → ArrayBuffer
   - Optional: IndexedDB-Cache für wiederholtes Laden

2. **Demuxer Setup**
   - `Demuxer`: mp4box.js integrieren
   - `onReady`: Track-Info extrahieren (codec string, dimensions, avcC description)
   - Keyframe-Index bauen: Array von `{ sampleIndex, timestamp, byteOffset }`
   - `seek(timestamp)` → nächsten Keyframe finden (Binary Search)
   - `extractSamples(fromKeyframe, toTarget)` → Array von EncodedVideoChunks

3. **VideoDecoder Setup**
   - Codec-Support prüfen via `VideoDecoder.isConfigSupported()`
   - Decoder konfigurieren mit Config aus Demuxer
   - Einzelnen Frame dekodieren: Keyframe → Target → Render

4. **Canvas Rendering**
   - Erstmal simpel: `canvas.getContext('2d').drawImage(videoFrame, 0, 0)`
   - VideoFrame sofort `.close()` nach Render

**Deliverable:** Datei laden → beliebigen Frame per Timestamp anzeigen.

---

### Phase 2: Scrubbing-Engine
**Ziel:** Flüssiges Frame-genaues Scrubbing über eine Scrollbar.

1. **Frame Cache**
   - `FrameCache`: Map<timestamp, ImageBitmap>
   - Sliding Window: ±1 GOP um Playhead
   - Beim Dekodieren zum Target: ALLE Zwischen-Frames als ImageBitmap cachen
   - LRU-Eviction wenn Memory-Budget überschritten (~500MB max)
   - `close()` / GC für evicted ImageBitmaps

2. **Decode Worker**
   - Pipeline in Web Worker verlagern
   - OffscreenCanvas für Rendering im Worker
   - Message Protocol:
     - `{ type: 'seek', timestamp }` → Seek + Render
     - `{ type: 'play' }` → Kontinuierliche Wiedergabe
     - `{ type: 'pause' }` → Stop
   - **Stale-Seek-Handling**: Bei neuem Seek → `decoder.reset()`, pending Decodes verwerfen

3. **Scrub-UI**
   - Timeline-Slider mit `input`-Event (fires continuously during drag)
   - Debounce: Nur letzten Seek-Request an Worker senden
   - Visuelles Feedback: Sofort aus Cache rendern wenn verfügbar, sonst Decode triggern

4. **Backpressure**
   - `decodeQueueSize` monitoren
   - Nicht mehr als 10 Chunks gleichzeitig in Queue
   - Demuxer pausieren wenn Queue voll

**Deliverable:** Flüssiges Scrubbing, instant innerhalb gecachter GOPs.

---

### Phase 3: Playback & Audio-Sync
**Ziel:** Saubere Wiedergabe mit synchronem Audio.

1. **Playback Loop**
   - `requestAnimationFrame`-basierte Render-Loop
   - Frame-Selektion: Nächsten Frame basierend auf Elapsed Time rendern
   - Frame-Skipping: Wenn Rendering zu langsam, Frames überspringen

2. **Audio Pipeline**
   - `AudioDecoder` für Audio-Track aus gleicher Source
   - `AudioData.copyTo()` → Float32Array
   - `AudioWorkletProcessor` mit Ring Buffer (SharedArrayBuffer)
   - Playback: Audio in AudioWorklet schreiben, Video folgt Audio-Clock

3. **A/V Sync**
   - Audio ist Timing-Master: `audioContext.currentTime + audioContext.outputLatency`
   - Video-Renderer wählt Frame mit nächstem Timestamp zu Audio-Position
   - Frames die >1 Frame-Duration behind sind werden übersprungen

**Deliverable:** Saubere Wiedergabe mit Ton, frame-akkurat synchronisiert.

---

### Phase 4: Multi-Clip-System
**Ziel:** Mehrere Clips aus gleicher Source gleichzeitig/sequenziell abspielen.

1. **Clip-Modell**
   ```js
   class Clip {
     sourceId      // Referenz auf SourceFile
     inPoint       // Start-Zeit in Source (seconds)
     outPoint      // End-Zeit in Source (seconds)
     timelineOffset // Position auf der Timeline (seconds)
     trackIndex    // Layer/Track-Nummer
   }
   ```

2. **Timeline**
   - Tracks (Array von Clips, vertikal gestapelt)
   - Playhead-Position → aktive Clips berechnen (welche Clips sind sichtbar?)
   - Clip-Übergänge: Nächsten Clip pre-decoden

3. **Decoder Pool**
   - 2-3 VideoDecoder-Instanzen
   - Scheduler: Aktiver Clip bekommt primären Decoder
   - Lookahead: Nächster Clip wird vom sekundären Decoder vorbereitet
   - Clip-Wechsel: Preroll-Frames (Keyframe→inPoint) im Voraus dekodieren

4. **Source Sharing**
   - Ein ArrayBuffer pro Source, geteilt zwischen Demuxer-Instanzen
   - Ein Keyframe-Index pro Source (einmal bauen, mehrfach nutzen)
   - Clips referenzieren Source per ID, nicht per Kopie

5. **Compositor**
   - Bei mehreren gleichzeitig sichtbaren Clips (z.B. Split-Screen):
     - Alle aktiven Clips dekodieren
     - Frames auf einen Canvas compositen (WebGPU preferred)
   - Bei sequenziellen Clips: Preload + Crossfade-Option

**Deliverable:** Timeline mit mehreren Clips, smooth Übergänge, geteilte Sources.

---

### Phase 5: Performance-Optimierung
**Ziel:** Rendering-Tier upgraden, Edge Cases hardened.

1. **WebGPU Renderer**
   - `importExternalTexture(videoFrame)` für Zero-Copy
   - WGSL Shader für Compositing (Multi-Clip Blending)
   - Fallback-Chain: WebGPU → WebGL → Canvas2D

2. **Decoder Reclamation Recovery**
   - Chrome killt idle Decoder nach ~5s
   - Detection: `dequeue`-Event ausbleibt nach Decode
   - Recovery: Decoder neu erstellen, Seek zum letzten Keyframe

3. **Memory Profiling**
   - Frame-Cache-Budget dynamisch an Device Memory anpassen
   - `navigator.deviceMemory` für initiales Budget
   - FPS-Counter + Dropped-Frame-Detection

4. **Codec Auto-Selection**
   - Hardware-Preference: `hardwareAcceleration: "prefer-hardware"`
   - Fallback-Matrix: H.264 → VP9 → AV1
   - `isConfigSupported()` Probing beim Start

---

## Dependency-Entscheidungen

| Dependency | Version | Zweck |
|------------|---------|-------|
| **mp4box.js** | latest | MP4 Demuxing, Sample-Extraction, Keyframe-Index |
| **vite** | ^7.3 | Dev Server + Build (bereits vorhanden) |
| Keine UI-Framework-Dependency | - | Vanilla JS/TS, maximale Performance |

**Bewusst KEINE zusätzlichen Dependencies:**
- Kein React/Vue/Svelte → DOM-Updates sind minimal (Canvas + Controls)
- Kein FFmpeg WASM → WebCodecs ist schneller und leichter
- Kein Remotion/Diffusion Studio → Wir bauen standalone, aber lernen von deren Patterns

---

## Kritische Constraints & Gotchas

1. **`VideoFrame.close()` ist Pflicht** – Jeder nicht geschlossene Frame leaked GPU Memory
2. **Nach `flush()`/`reset()` MUSS ein Keyframe kommen** – Sonst DOMException
3. **Parsing ist 10-100x schneller als Decoding** – Backpressure ist essentiell
4. **Chrome reclaimed idle Decoder nach ~5s** – Recovery-Logik nötig
5. **1080p Frame = ~4MB, 4K = ~16MB** – Cache-Budget strikt einhalten
6. **Safari: Nur VideoDecoder** – AudioDecoder noch in Tech Preview
7. **Firefox: WebCodecs seit v130** – Testen!
8. **B-Frames: DTS ≠ PTS** – Frame-Reordering nach Decode nötig

---

## Referenzen & Quellen

- [W3C WebCodecs Spec](https://www.w3.org/TR/webcodecs/)
- [W3C WebCodecs Samples](https://w3c.github.io/webcodecs/samples/)
- [Chrome WebCodecs Best Practices](https://developer.chrome.com/docs/web-platform/best-practices/webcodecs)
- [WebCodecs Fundamentals](https://webcodecsfundamentals.org/)
- [mp4box.js](https://github.com/gpac/mp4box.js)
- [Diffusion Studio Core](https://github.com/diffusionstudio/core)
- [OpenVideo](https://github.com/openvideodev/openvideo)
- [Remotion WebCodecs](https://www.remotion.dev/docs/webcodecs/)
- [Grass Valley W3C Talk](https://www.w3.org/2021/03/media-production-workshop/talks/james-pearce-browser-hosted-video-editing.html)
- [CapCut WebCodecs Case Study](https://web.dev/case-studies/capcut)
- [Facebook webcodecs-capture-play](https://github.com/facebookexperimental/webcodecs-capture-play)
- [WebCodecs Issue #396 (Frame-stepping)](https://github.com/w3c/webcodecs/issues/396)
- [WebCodecs Issue #698 (Flush keyframe requirement)](https://github.com/w3c/webcodecs/issues/698)
- [Mediabunny](https://mediabunny.dev) (mp4box.js Alternative, TypeScript, multi-format)
- [web-demuxer (Bilibili)](https://github.com/ForeverSc/web-demuxer)
