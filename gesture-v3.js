const base = new URL('.', import.meta.url);
const scriptLoads = new Map();

function loadScript(name) {
  const url = new URL(name, base).href;
  if (scriptLoads.has(url)) return scriptLoads.get(url);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      scriptLoads.delete(url);
      reject(new Error('手势程序下载失败，请重试'));
    };
    document.head.appendChild(script);
  });
  scriptLoads.set(url, promise);
  return promise;
}

// MediaPipe uses this same feature probe to choose its WebAssembly runtime.
function supportsSimd() {
  return WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,10,9,1,7,0,65,0,253,15,26,11]));
}

async function downloadResources(signal, onProgress, blobs) {
  const wasm = supportsSimd() ? 'hands_solution_simd_wasm_bin.wasm' : 'hands_solution_wasm_bin.wasm';
  const files = [
    [wasm, wasm.includes('simd') ? 6026259 : 5917209],
    ['hands_solution_packed_assets.data', 4326731],
    ['hand_landmark_lite.tflite', 2071408],
    ['hands.binarypb', 550],
  ];
  const total = files.reduce((sum, [, size]) => sum + size, 0);
  let loaded = 0;
  await Promise.all(files.map(async ([name]) => {
    const response = await fetch(new URL(name, base), { signal, cache: 'force-cache' });
    if (!response.ok) throw new Error(`模型下载失败（${response.status}），请重试`);
    const chunks = [];
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        onProgress(Math.min(99, Math.round(loaded / total * 100)));
      }
    } else {
      const bytes = await response.arrayBuffer();
      chunks.push(bytes);
      loaded += bytes.byteLength;
      onProgress(Math.min(99, Math.round(loaded / total * 100)));
    }
    signal.throwIfAborted();
    blobs.set(name, URL.createObjectURL(new Blob(chunks, { type: name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' })));
  }));
}

export function createGestureTracker(Gesture) {
  let pinched = false;
  let closeFrames = 0;
  let openFrames = 0;
  return points => {
    if (!points || points.length !== 21) {
      pinched = false;
      closeFrames = openFrames = 0;
      return { x: .5, y: .5, gesture: Gesture.IDLE, isPresent: false };
    }
    const distance = (a, b) => Math.hypot(points[a].x - points[b].x, points[a].y - points[b].y);
    const palm = distance(5, 17);
    if (palm < .025) {
      pinched = false; closeFrames = openFrames = 0;
      return { x: .5, y: .5, gesture: Gesture.IDLE, isPresent: false };
    }
    const ratio = distance(4, 8) / palm;
    closeFrames = ratio < .28 ? closeFrames + 1 : 0;
    openFrames = ratio > .45 ? openFrames + 1 : 0;
    if (!pinched && closeFrames >= 3) pinched = true;
    if (pinched && openFrames >= 2) pinched = false;
    const extended = [[8,6],[12,10],[16,14],[20,18]].filter(([tip, joint]) => distance(tip,0) > distance(joint,0) * 1.15).length;
    return { x: 1 - points[8].x, y: points[8].y, gesture: pinched ? Gesture.PINCH : extended >= 3 ? Gesture.OPEN : Gesture.HOVER, isPresent: true };
  };
}

export function createHandControl(React, Gesture) {
  const h = React.createElement;
  return function HandControl({ onHandUpdate, showCamera }) {
    const videoRef = React.useRef(null);
    const canvasRef = React.useRef(null);
    const [expanded, setExpanded] = React.useState(true);
    const [attempt, setAttempt] = React.useState(0);
    const [status, setStatus] = React.useState({ phase: 'loading', text: '正在开启摄像头…', progress: 0 });
    React.useEffect(() => {
      let stopped = false, stream, hands, timer, startup, busy = false, lastTime = -1, phase = 'loading', lastProgress = -1;
      const controller = new AbortController();
      const blobs = new Map();
      const track = createGestureTracker(Gesture);
      const diag = { frames: 0, results: 0, hands: 0, sendErrors: 0, lastError: '' };
      window.__gestureDiag = diag;
      const update = next => { if (!stopped) setStatus(next); };
      const fail = error => {
        if (stopped) return;
        phase = 'error';
        controller.abort();
        diag.lastError = String(error?.message || error);
        diag.sendErrors++;
        const denied = error?.name === 'NotAllowedError';
        const text = denied ? '摄像头权限未开启，请在 Safari 允许使用摄像头后重试' : diag.lastError || '手势识别启动失败，请重试';
        update({ phase, text, progress: 0 });
        stream?.getTracks().forEach(track => track.stop());
        onHandUpdate(track(null));
      };
      async function sendFrame() {
        const video = videoRef.current;
        if (stopped || phase === 'error' || busy || document.hidden || !video || video.readyState < 2 || video.currentTime === lastTime) return;
        busy = true;
        lastTime = video.currentTime;
        diag.frames++;
        try { await hands.send({ image: video }); }
        catch (error) { fail(error); }
        finally { busy = false; }
      }
      startup = (async () => {
        try {
          if (!navigator.mediaDevices?.getUserMedia) throw new Error('请用 Safari 打开 HTTPS 网页以使用摄像头');
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 24 } } });
          if (stopped) { stream.getTracks().forEach(track => track.stop()); return; }
          const video = videoRef.current;
          video.srcObject = stream;
          await video.play();
          update({ phase: 'loading', text: '正在下载手势模型 0%（首次需要等待）', progress: 0 });
          await Promise.all([
            loadScript('hands.js'),
            downloadResources(controller.signal, progress => {
              if (progress !== lastProgress) {
                lastProgress = progress;
                update({ phase: 'loading', text: `正在下载手势模型 ${progress}%`, progress });
              }
            }, blobs),
          ]);
          if (stopped) return;
          update({ phase: 'loading', text: '下载完成，正在初始化识别…', progress: 100 });
          hands = new window.Hands({ locateFile: name => blobs.get(name) || new URL(name, base).href });
          hands.setOptions({ maxNumHands: 1, modelComplexity: 0, minDetectionConfidence: .6, minTrackingConfidence: .6 });
          hands.onResults(result => {
            if (stopped) return;
            diag.results++;
            const points = result.multiHandLandmarks?.[0];
            if (points) diag.hands++;
            onHandUpdate(track(points));
            if (phase !== 'ready') {
              phase = 'ready';
              update({ phase, text: '识别已就绪，请举起手掌', progress: 100 });
            }
            const canvas = canvasRef.current;
            if (!canvas) return;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            if (!points) return;
            ctx.fillStyle = '#ffd98a';
            for (const point of points) {
              ctx.beginPath(); ctx.arc(point.x * canvas.width, point.y * canvas.height, 2, 0, Math.PI * 2); ctx.fill();
            }
          });
          await hands.initialize();
          if (stopped) return;
          await sendFrame();
          if (!stopped && phase !== 'error') timer = setInterval(sendFrame, 120);
        } catch (error) { fail(error); }
      })();
      return () => {
        stopped = true;
        controller.abort();
        clearInterval(timer);
        stream?.getTracks().forEach(track => track.stop());
        // A send already in flight owns the graph until its promise settles.
        const close = () => {
          if (busy) { setTimeout(close, 50); return; }
          Promise.resolve(hands?.close()).catch(() => {});
          for (const url of blobs.values()) URL.revokeObjectURL(url);
          blobs.clear();
        };
        Promise.resolve(startup).then(close, close);
        onHandUpdate(track(null));
      };
    }, [onHandUpdate, attempt]);
    if (!showCamera) return null;
    const buttonStyle = { border: '1px solid #ffd98a66', borderRadius: 18, padding: '7px 12px', background: '#0a0e1eee', color: '#ffe6bd', fontSize: 12 };
    return h('div', { style: { position: 'fixed', bottom: 16, right: 16, zIndex: 50, width: 200, color: '#ffe6bd', fontFamily: 'system-ui,sans-serif' } },
      h('div', { style: { display: expanded ? 'block' : 'none', width: 160, height: 120, marginLeft: 'auto', borderRadius: 10, overflow: 'hidden', position: 'relative', background: '#000', border: '1px solid #ffd98a55' } },
        h('video', { ref: videoRef, autoPlay: true, muted: true, playsInline: true, style: { width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)' } }),
        h('canvas', { ref: canvasRef, width: 320, height: 240, style: { position: 'absolute', inset: 0, width: '100%', height: '100%', transform: 'scaleX(-1)' } })),
      h('div', { role: 'status', style: { marginTop: 6, padding: 8, background: '#0a0e1eee', borderRadius: 10, fontSize: 12, lineHeight: 1.5 } },
        status.text,
        status.phase === 'loading' && h('progress', { value: status.progress, max: 100, style: { width: '100%', accentColor: '#ffd98a' } }),
        status.phase === 'error' && h('button', { onClick: () => setAttempt(n => n + 1), style: { ...buttonStyle, marginTop: 6 } }, '重新加载手势')),
      h('button', { onClick: () => setExpanded(value => !value), style: { ...buttonStyle, marginTop: 6, float: 'right' } }, expanded ? '收起摄像头画面' : '查看摄像头画面'));
  };
}
