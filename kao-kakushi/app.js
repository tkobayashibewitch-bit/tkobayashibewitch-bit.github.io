// 顔かくしメーカー — everything runs in the browser.
// Faces: MediaPipe BlazeFace + the FaceStamp tracker (facetrack.js). Video in/out: Mediabunny (WebCodecs).
import * as MB from "./lib/mediabunny.min.mjs";

const $ = (id) => document.getElementById(id);
const FT = window.FT;

// ---------- settings ----------
const FREE_MAX = 60, PRO_MAX = 180;        // seconds processed
const ANALYSIS_LONG = 960;                 // analysis frame long side (px)
const OUT_LONG = 1920;                     // output long side cap (px)
const SCAN_EVERY = 5;                      // full-frame scan every N frames
const PRO_HASHES = [                       // SHA-256 of valid PRO codes (the codes themselves are not in the source)
  "df3b88a9e5b3f002b4f4cf738ac50c7a235ed7aec909ed5542118f74b5ea8c18"
];
const STAMPS = [
  { id: "smile", emoji: "😊" }, { id: "laugh", emoji: "😆" }, { id: "cool", emoji: "😎" },
  { id: "love", emoji: "🥰" }, { id: "wink", emoji: "😜" }, { id: "cat", emoji: "😺" },
  { id: "dog", emoji: "🐶" }, { id: "bear", emoji: "🐻" }, { id: "rabbit", emoji: "🐰" },
  { id: "star", emoji: "⭐" }, { id: "heart", emoji: "❤️" }, { id: "flower", emoji: "🌸" },
  { id: "black", shape: "#111111", label: "黒丸" }, { id: "white", shape: "#ffffff", label: "白丸" }
];

// ---------- state ----------
let pro = false;
let file = null, input = null, vTrack = null;
let dur = 0, limitEnd = 0, dispW = 0, dispH = 0, fps = 30;
let A = null;            // analysis: {k, ts:[], fin:{id:track}, faces:[{id, thumb, on}]}
let cover = { type: "stamp", stamp: "smile", size: 1.2 };
let stamps = STAMPS.slice(), stampCache = {};
let busy = false, cancelFlag = false, conversion = null;
let resultUrl = null, resultBlob = null;

const vid = $("vid"), view = $("view"), vctx = view.getContext("2d");
const frameC = document.createElement("canvas"), fctx = frameC.getContext("2d", { willReadFrequently: true });
const tmpC = document.createElement("canvas"), tctx = tmpC.getContext("2d");

// ---------- small helpers ----------
const fmt = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60), r = Math.floor(s % 60); return m + ":" + String(r).padStart(2, "0"); };
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
function msg(id, text, err) { const el = $(id); el.textContent = text; el.classList.toggle("err", !!err); }
function setBusy(on, text) {
  busy = on; $("busy").hidden = !on;
  if (text) $("busyText").textContent = text;
  if (!on) $("barFill").style.width = "0";
  $("btnAnalyze").disabled = on || !input;
  $("btnExport").disabled = on || !A;
  $("fileIn").disabled = on;
}
function progress(p, text) { $("barFill").style.width = (p * 100).toFixed(1) + "%"; if (text) $("busyText").textContent = text; }
const yieldUI = () => new Promise((r) => setTimeout(r, 0));

// ---------- PRO ----------
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const normCode = (s) => s.trim().toUpperCase().replace(/[\s_]/g, "").replace(/^KAO(?!-)/, "KAO-");
async function tryCode(code, silent) {
  const ok = code && PRO_HASHES.includes(await sha256(normCode(code)));
  if (ok) { pro = true; localStorage.setItem("kk-pro", normCode(code)); }
  updatePro(silent ? null : ok);
  return ok;
}
function updatePro(justTried) {
  const max = pro ? PRO_MAX : FREE_MAX;
  $("limitNote").textContent = pro ? "PRO版：最初の3分まで、ロゴなしで書き出せます。" : "無料版は最初の60秒まで処理します（右上に小さなロゴが入ります）。";
  if (pro) msg("proState", "✓ PRO版が有効です。");
  else if (justTried === false) msg("proState", "コードが違うようです。もう一度ご確認ください。", true);
  if (input) { limitEnd = Math.min(dur, max); showTrimNote(); }
}
$("codeForm").onsubmit = (e) => { e.preventDefault(); tryCode($("codeIn").value); };

// ---------- stamps ----------
const stampById = (id) => stamps.find((s) => s.id === id) || stamps[0];
function drawStampShape(ctx, st, cx, cy, size) {
  ctx.save();
  if (st.shape) {
    ctx.fillStyle = st.shape; ctx.beginPath(); ctx.arc(cx, cy, size / 2, 0, Math.PI * 2); ctx.fill();
  } else if (st.img) {
    const r = Math.min(size / st.img.width, size / st.img.height);
    ctx.drawImage(st.img, cx - st.img.width * r / 2, cy - st.img.height * r / 2, st.img.width * r, st.img.height * r);
  } else {
    ctx.font = Math.round(size * 0.86) + 'px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(st.emoji, cx, cy + size * 0.05);
  }
  ctx.restore();
}
function stampCanvas(id) {           // cached 512px rendering
  if (stampCache[id]) return stampCache[id];
  const c = document.createElement("canvas"); c.width = c.height = 512;
  drawStampShape(c.getContext("2d"), stampById(id), 256, 256, 512);
  return (stampCache[id] = c);
}
function renderStamps() {
  const box = $("stamps"); box.innerHTML = "";
  stamps.forEach((st) => {
    const b = document.createElement("button");
    b.type = "button"; b.setAttribute("aria-pressed", String(st.id === cover.stamp));
    b.setAttribute("aria-label", st.label || st.emoji || "画像スタンプ");
    if (st.emoji) b.textContent = st.emoji;
    else if (st.img) { const im = document.createElement("img"); im.src = st.src; im.alt = ""; b.appendChild(im); }
    else { const d = document.createElement("span"); d.className = "dot"; d.style.background = st.shape; d.style.border = "1px solid #888"; b.appendChild(d); }
    b.onclick = () => { cover.stamp = st.id; renderStamps(); redraw(); };
    box.appendChild(b);
  });
}
$("btnImg").onclick = () => {
  if (!pro) { msg("proState", "自分の画像をスタンプにするのはPRO版の機能です。", true); $("proBox").scrollIntoView({ behavior: "smooth" }); return; }
  $("imgIn").click();
};
$("imgIn").onchange = () => {
  const f = $("imgIn").files[0]; if (!f) return;
  const src = URL.createObjectURL(f), img = new Image();
  img.onload = () => {
    const st = { id: "img" + Date.now(), img, src };
    stamps.push(st); cover.stamp = st.id; renderStamps(); redraw();
  };
  img.src = src;
};

// ---------- cover settings ----------
document.querySelectorAll(".kk-tabs button").forEach((b) => {
  b.onclick = () => {
    cover.type = b.dataset.type;
    document.querySelectorAll(".kk-tabs button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    $("stampBox").hidden = cover.type !== "stamp";
    redraw();
  };
});
$("size").oninput = () => { cover.size = $("size").value / 100; $("sizeOut").textContent = $("size").value + "%"; redraw(); };

// ---------- face detector ----------
let detectorP = null;
function getDetector() {
  if (detectorP) return detectorP;
  detectorP = (async () => {
    const mod = await import("./lib/vision_bundle.mjs");
    const fileset = await mod.FilesetResolver.forVisionTasks(new URL("./lib/wasm", location.href).href);
    return mod.FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: new URL("./models/blaze_face_short_range.tflite", location.href).href, delegate: "CPU" },
      runningMode: "IMAGE", minDetectionConfidence: 0.5
    });
  })();
  detectorP.catch(() => { detectorP = null; });
  return detectorP;
}

// ---------- load video ----------
function showTrimNote() {
  const over = dur > limitEnd + 0.05;
  msg("msg", A ? $("msg").textContent : (over
    ? `動画は ${fmt(dur)} あります。最初の ${fmt(limitEnd)} を処理します。`
    : `長さ ${fmt(dur)}・${dispW}×${dispH}。「顔を自動で探す」を押してください。`));
}
async function loadFile(f) {
  if (!f || busy) return;
  file = f; A = null; $("faces").innerHTML = ""; $("result").hidden = true;
  $("work").hidden = false; setBusy(true, "動画を読み込んでいます…");
  try {
    input = new MB.Input({ source: new MB.BlobSource(f), formats: MB.ALL_FORMATS });
    vTrack = await input.getPrimaryVideoTrack();
    if (!vTrack) throw new Error("映像が見つかりませんでした。");
    if (!(await vTrack.canDecode())) throw new Error("この動画の形式は、このブラウザでは読み込めません。パソコンの Chrome でお試しください。");
    dispW = await vTrack.getDisplayWidth(); dispH = await vTrack.getDisplayHeight();
    dur = await input.computeDuration();
    try { const st = await vTrack.computePacketStats(120); fps = st.averagePacketRate || 30; } catch (e) { fps = 30; }
    fps = Math.min(120, Math.max(10, fps));
    limitEnd = Math.min(dur, pro ? PRO_MAX : FREE_MAX);
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    vid.src = URL.createObjectURL(f);
    await new Promise((res) => { vid.onloadeddata = res; vid.onerror = res; setTimeout(res, 8000); });
    const k = Math.min(1, 720 / Math.max(dispW, dispH));
    view.width = even(dispW * k); view.height = even(dispH * k);
    $("scrub").disabled = false; $("btnPlay").disabled = false;
    setBusy(false);
    showTrimNote();
    seekTo(0);
  } catch (e) {
    input = null; setBusy(false);
    msg("msg", "読み込めませんでした：" + (e && e.message || e), true);
  }
}
$("fileIn").onchange = () => loadFile($("fileIn").files[0]);
const drop = $("drop");
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => loadFile(e.dataTransfer.files[0]));

// ---------- analysis ----------
async function analyze() {
  if (!input || busy) return;
  cancelFlag = false; pause();
  setBusy(true, "顔認識の準備中…（初回は少し時間がかかります）");
  try {
    const D = new FT.Detector(await getDetector());
    const k = Math.min(1, ANALYSIS_LONG / Math.max(dispW, dispH));
    const aw = even(dispW * k), ah = even(dispH * k);
    frameC.width = aw; frameC.height = ah;
    const sink = new MB.CanvasSink(vTrack, { width: aw, height: ah, fit: "fill", poolSize: 2 });
    const tr = new FT.Tracker({ fps, maxGap: Math.round(fps * 1.0), minScoreNew: 0.6 });
    const ts = [], thumbs = {}, t0 = performance.now();
    let f = 0;
    for await (const w of sink.canvases(0, limitEnd)) {
      if (cancelFlag) break;
      ts.push(w.timestamp);
      fctx.drawImage(w.canvas, 0, 0, aw, ah);
      const act = tr.active(f);
      let dets = [];
      if (f % SCAN_EVERY === 0) dets = dets.concat(D.scan(frameC, 0.5));
      for (const t of act) { const p = tr.predict(t, f); dets = dets.concat(D.around(frameC, p.cx, p.cy, p.s)); }
      dets = FT.nms(dets.filter((d) => d.score >= 0.5));
      tr.update(f, dets);
      tr.tracks.forEach((t) => { if (t.needThumb && t.det[f]) { thumbs[t.id] = thumb(t.det[f]); t.needThumb = false; } });
      if (f % 4 === 0) {
        const done = Math.min(1, (w.timestamp + w.duration) / limitEnd), el = (performance.now() - t0) / 1000;
        const eta = done > 0.02 ? Math.ceil(el / done * (1 - done)) : null;
        progress(done, "顔を探しています… " + Math.round(done * 100) + "%" + (eta != null ? `（残り約${eta}秒）` : ""));
        drawLive(tr, f);
        await yieldUI();
      }
      f++;
    }
    if (cancelFlag) { setBusy(false); msg("msg", "中止しました。"); return; }
    const minLen = Math.max(4, Math.round(fps * 0.2));
    const raw = tr.tracks.filter((t) => t.count >= minLen);
    A = { k, ts, n: ts.length, fin: {}, faces: [] };
    raw.forEach((t, i) => {
      const v = Object.values(t.det).map((d) => d.score);
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      const id = i + 1;
      A.fin[id] = finalize(t, A.n);
      A.faces.push({ id, thumb: thumbs[t.id], on: mean >= 0.7, secs: t.count / fps });
    });
    renderFaces();
    setBusy(false);
    const on = A.faces.filter((x) => x.on).length;
    msg("msg", A.faces.length
      ? `${A.faces.length}人の顔が見つかりました（${((performance.now() - t0) / 1000).toFixed(0)}秒）。チェックした顔を隠します。プレビューで確認してから保存してください。`
      : "顔が見つかりませんでした。顔が小さすぎる・横向きの場合は見つからないことがあります。", !A.faces.length);
    if (!on && A.faces.length) msg("msg", "顔らしきものが見つかりましたが、自信が低いのでチェックを外してあります。隠したい顔にチェックを入れてください。");
    seekTo(vid.currentTime);
  } catch (e) {
    setBusy(false);
    msg("msg", "エラー：" + (e && e.message || e), true);
  }
}
$("btnAnalyze").onclick = analyze;
$("btnCancel").onclick = () => { cancelFlag = true; if (conversion) conversion.cancel(); };

function thumb(d) {
  const c = document.createElement("canvas"); c.width = c.height = 96;
  const s = d.s * 1.7;
  c.getContext("2d").drawImage(frameC, d.cx - s / 2, d.cy - s / 2, s, s, 0, 0, 96, 96);
  return c.toDataURL("image/jpeg", 0.8);
}
function finalize(t, n) {
  const r = FT.finalize(t, 2, "box", 0, "stable", fps), pad = SCAN_EVERY;
  // a new face is only found on scan frames: pad a few frames before / after
  const pre = Math.min(pad, r.first), post = Math.min(pad, n - 1 - r.last);
  ["x", "y", "s"].forEach((c) => {
    const a = r[c];
    for (let i = 0; i < pre; i++) a.unshift(a[0]);
    for (let i = 0; i < post; i++) a.push(a[a.length - 1]);
  });
  r.first -= pre; r.last += post;
  return r;
}
function renderFaces() {
  const box = $("faces"); box.innerHTML = "";
  A.faces.forEach((fc) => {
    const l = document.createElement("label");
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = fc.on;
    cb.onchange = () => { fc.on = cb.checked; redraw(); };
    const im = document.createElement("img"); im.src = fc.thumb || ""; im.alt = "顔 " + fc.id;
    const sp = document.createElement("span"); sp.textContent = (fc.on ? "隠す" : "隠さない");
    cb.addEventListener("change", () => { sp.textContent = cb.checked ? "隠す" : "隠さない"; });
    l.append(cb, im, sp); box.appendChild(l);
  });
}

// ---------- rendering covers (shared by preview and export) ----------
function frameIndex(t) {      // last analysis frame at or before t
  const ts = A.ts; let lo = 0, hi = ts.length - 1;
  if (t <= ts[0]) return 0;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (ts[m] <= t + 1e-4) lo = m; else hi = m - 1; }
  return lo;
}
function facesAt(t) {          // [{cx, cy, s}] in display pixels
  if (!A) return [];
  if (t > A.ts[A.ts.length - 1] + 0.5) return [];
  const i = frameIndex(t), out = [];
  for (const fc of A.faces) {
    if (!fc.on) continue;
    const r = A.fin[fc.id];
    if (i < r.first || i > r.last) continue;
    const j = i - r.first;
    out.push({ cx: r.x[j] / A.k, cy: r.y[j] / A.k, s: r.s[j] / A.k });
  }
  return out;
}
// ctx already holds the frame, drawn at W x H
function applyCovers(ctx, W, H, t) {
  const sc = W / dispW;
  for (const f of facesAt(t)) {
    const cx = f.cx * sc, cy = f.cy * sc, s = f.s * sc * cover.size;
    if (cover.type === "stamp") {
      const D = s * 1.55;
      ctx.drawImage(stampCanvas(cover.stamp), cx - D / 2, cy - s * 0.08 - D / 2, D, D);
    } else {
      const rx = s * 0.72, ry = s * 0.92, x0 = Math.max(0, Math.floor(cx - rx)), y0 = Math.max(0, Math.floor(cy - ry - s * 0.05));
      const x1 = Math.min(W, Math.ceil(cx + rx)), y1 = Math.min(H, Math.ceil(cy + ry - s * 0.05));
      const w = x1 - x0, h = y1 - y0; if (w < 2 || h < 2) continue;
      const mosaic = cover.type === "mosaic";
      const block = mosaic ? Math.max(4, s / 9) : Math.max(4, s / 6);
      const tw = Math.max(2, Math.round(w / block)), th = Math.max(2, Math.round(h / block));
      tmpC.width = tw * 5; tmpC.height = th * 5;
      tctx.imageSmoothingEnabled = true; tctx.imageSmoothingQuality = "high";
      tctx.drawImage(ctx.canvas, x0, y0, w, h, 0, 0, tw, th);
      let sw = tw, sh = th;
      if (!mosaic) {        // blur: grow the tiny copy in steps so it comes out soft, not blocky
        tctx.drawImage(tmpC, 0, 0, tw, th, 0, 0, tw * 2, th * 2);
        tctx.drawImage(tmpC, 0, 0, tw * 2, th * 2, 0, 0, tw * 5, th * 5);
        sw = tw * 5; sh = th * 5;
      }
      ctx.save();
      ctx.beginPath(); ctx.ellipse(cx, cy - s * 0.05, rx, ry, 0, 0, Math.PI * 2); ctx.clip();
      ctx.imageSmoothingEnabled = !mosaic; ctx.imageSmoothingQuality = "high";
      ctx.drawImage(tmpC, 0, 0, sw, sh, x0, y0, w, h);
      ctx.restore();
    }
  }
}
function watermark(ctx, W, H) {
  const fs = Math.round(Math.min(W, H) * 0.032), pad = Math.round(fs * 0.8);
  ctx.save();
  ctx.font = `700 ${fs}px "Zen Kaku Gothic New","Hiragino Sans","Yu Gothic",sans-serif`;
  ctx.textAlign = "right"; ctx.textBaseline = "top";
  ctx.shadowColor = "rgba(0,0,0,.6)"; ctx.shadowBlur = fs * 0.3;
  ctx.fillStyle = "rgba(255,255,255,.8)";
  ctx.fillText("顔かくしメーカー", W - pad, pad + H * 0.06);
  ctx.restore();
}

// ---------- preview ----------
let raf = 0;
function redraw() {
  if (!input) return;
  const W = view.width, H = view.height;
  if (vid.readyState >= 2) vctx.drawImage(vid, 0, 0, W, H);
  if (vid.currentTime <= limitEnd + 0.01) applyCovers(vctx, W, H, vid.currentTime);
  if (!pro) watermark(vctx, W, H);
  $("tc").textContent = fmt(vid.currentTime);
  if (!vid.paused) $("scrub").value = Math.round(vid.currentTime / (dur || 1) * 1000);
}
function drawLive(tr, f) {   // during analysis: the analysis frame with raw boxes
  const W = view.width, H = view.height, sc = W / frameC.width;
  vctx.drawImage(frameC, 0, 0, W, H);
  vctx.lineWidth = 3; vctx.strokeStyle = "#ffd43b";
  tr.tracks.forEach((t) => { const d = t.det[f]; if (d) vctx.strokeRect((d.cx - d.s / 2) * sc, (d.cy - d.s / 2) * sc, d.s * sc, d.s * sc); });
}
function loop() { redraw(); if (!vid.paused) raf = requestAnimationFrame(loop); }
function pause() { vid.pause(); cancelAnimationFrame(raf); $("btnPlay").textContent = "▶ 再生"; }
function seekTo(t) { vid.currentTime = Math.min(t, Math.max(0, dur - 0.01)); }
vid.addEventListener("seeked", redraw);
vid.addEventListener("ended", pause);
$("btnPlay").onclick = () => {
  if (busy) return;
  if (!vid.paused) return pause();
  if (vid.currentTime >= Math.min(dur, limitEnd) - 0.05) vid.currentTime = 0;
  vid.muted = false;
  vid.play().then(() => { $("btnPlay").textContent = "❚❚ 停止"; loop(); }).catch(() => { vid.muted = true; vid.play().then(loop); });
};
vid.addEventListener("timeupdate", () => { if (!vid.paused && vid.currentTime > limitEnd) { pause(); } });
$("scrub").oninput = () => { pause(); seekTo($("scrub").value / 1000 * dur); };

// ---------- export ----------
async function exportVideo() {
  if (!A || busy) return;
  pause(); cancelFlag = false; $("result").hidden = true;
  setBusy(true, "書き出しの準備中…");
  try {
    const k = Math.min(1, OUT_LONG / Math.max(dispW, dispH));
    const W = even(dispW * k), H = even(dispH * k);
    const oc = document.createElement("canvas"); oc.width = W; oc.height = H;
    const octx = oc.getContext("2d", { willReadFrequently: true });
    const avc = await MB.canEncodeVideo("avc", { width: W, height: H });
    const useMp4 = avc || await MB.canEncodeVideo("hevc", { width: W, height: H });
    const output = new MB.Output({
      format: useMp4 ? new MB.Mp4OutputFormat({ fastStart: "in-memory" }) : new MB.WebMOutputFormat(),
      target: new MB.BufferTarget()
    });
    const src = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
    const opts = {
      input: src, output, showWarnings: false,
      video: {
        forceTranscode: true, quality: MB.QUALITY_HIGH, processedWidth: W, processedHeight: H,
        process: (sample) => {
          sample.draw(octx, 0, 0, W, H);
          applyCovers(octx, W, H, sample.timestamp);
          if (!pro) watermark(octx, W, H);
          return oc;
        }
      }
    };
    if (avc) opts.video.codec = "avc";
    if (useMp4 && await MB.canEncodeAudio("aac")) opts.audio = { codec: "aac" };   // AAC plays everywhere (TikTok, iPhone)
    if (dur > limitEnd + 0.05) opts.trim = { start: 0, end: limitEnd };
    conversion = await MB.Conversion.init(opts);
    if (!conversion.isValid) throw new Error("このブラウザでは動画を書き出せません。パソコンの Chrome / Edge でお試しください。");
    const lostAudio = conversion.discardedTracks.some((d) => d.track.type === "audio");
    conversion.onProgress = (p) => progress(p, "書き出しています… " + Math.round(p * 100) + "%");
    await conversion.execute();
    conversion = null;
    resultBlob = new Blob([output.target.buffer], { type: useMp4 ? "video/mp4" : "video/webm" });
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    resultUrl = URL.createObjectURL(resultBlob);
    const base = (file.name || "video").replace(/\.[^.]+$/, "");
    const name = base + "_kao." + (useMp4 ? "mp4" : "webm");
    $("dl").href = resultUrl; $("dl").download = name;
    const shareFile = new File([resultBlob], name, { type: resultBlob.type });
    $("btnShare").hidden = !(navigator.canShare && navigator.canShare({ files: [shareFile] }));
    $("btnShare").onclick = () => navigator.share({ files: [shareFile] }).catch(() => {});
    $("result").hidden = false;
    setBusy(false);
    msg("exportMsg", `できました（${(resultBlob.size / 1048576).toFixed(1)}MB・${W}×${H}）。` + (lostAudio ? "※このブラウザでは音声を書き出せなかったため、音なしになっています。" : ""), lostAudio);
  } catch (e) {
    const canceled = e && (e.name === "ConversionCanceledError" || cancelFlag);
    conversion = null; setBusy(false);
    msg("exportMsg", canceled ? "中止しました。" : "書き出しに失敗しました：" + (e && e.message || e), !canceled);
  }
}
$("btnExport").onclick = exportVideo;

// ---------- start ----------
renderStamps();
if (!("VideoDecoder" in window) || !("VideoEncoder" in window)) {
  msg("limitNote", "このブラウザは動画の処理に対応していません。最新の Chrome / Edge / Safari でお試しください。", true);
}
tryCode(localStorage.getItem("kk-pro") || "", true);
// ---------- app (home screen) ----------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
(function installHint() {
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  if (standalone || localStorage.getItem("kk-install-closed")) return;
  const ua = navigator.userAgent, ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const box = $("installBox");
  $("btnInstallClose").onclick = () => { box.hidden = true; localStorage.setItem("kk-install-closed", "1"); };
  if (ios) {
    $("installHow").textContent = "Safari の下にある共有ボタン（□に↑）→「ホーム画面に追加」を押してください。";
    box.hidden = false;
  }
  window.addEventListener("beforeinstallprompt", (e) => {      // Android Chrome / PC Chrome / Edge
    e.preventDefault();
    $("installHow").textContent = "次から、ホーム画面のアイコンですぐ開けます。";
    $("btnInstall").hidden = false; box.hidden = false;
    $("btnInstall").onclick = () => { e.prompt(); e.userChoice.finally(() => { box.hidden = true; }); };
  });
})();

window.KK = { loadFile, analyze, exportVideo, state: () => ({ A, dur, limitEnd, dispW, dispH, fps, pro, resultBlob }) }; // for tests
