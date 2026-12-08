// FaceStamp - face detection + tracking core (runs in the panel's browser engine)
// Detection: MediaPipe BlazeFace (short range) on the full frame, on overlapping tiles
// (so small / far faces are found) and on a zoomed crop around every face being tracked.
(function (root) {
  "use strict";

  var FT = {};

  // ---------- geometry helpers ----------
  function iou(a, b) {
    var ax0 = a.cx - a.s / 2, ay0 = a.cy - a.s / 2, bx0 = b.cx - b.s / 2, by0 = b.cy - b.s / 2;
    var ix = Math.max(0, Math.min(ax0 + a.s, bx0 + b.s) - Math.max(ax0, bx0));
    var iy = Math.max(0, Math.min(ay0 + a.s, by0 + b.s) - Math.max(ay0, by0));
    var inter = ix * iy;
    return inter / (a.s * a.s + b.s * b.s - inter);
  }
  function nms(dets) {
    dets.sort(function (a, b) { return b.score - a.score; });
    var out = [];
    for (var i = 0; i < dets.length; i++) {
      var d = dets[i], keep = true;
      for (var j = 0; j < out.length; j++) {
        var o = out[j];
        var dist = Math.hypot(d.cx - o.cx, d.cy - o.cy);
        if (iou(d, o) > 0.25 || dist < 0.5 * Math.max(d.s, o.s)) { keep = false; break; }
      }
      if (keep) out.push(d);
    }
    return out;
  }

  // ---------- face anchor points ----------
  // BlazeFace keypoints: 0 right eye, 1 left eye, 2 nose tip, 3 mouth, 4 right ear, 5 left ear.
  // d.nose = nose tip, d.ear = visible ear, d.w = 0 (frontal) .. 1 (profile).
  // "auto" anchor = nose when frontal, sliding toward the ear by `blend` as the head turns.
  function withAnchors(d, kps, toPx) {
    d.nose = [d.cx, d.cy]; d.ear = d.nose; d.w = 0; d.yaw = 0;
    if (!kps || kps.length < 6) return d;
    var P = kps.map(toPx), n = P[2], e0 = P[4], e1 = P[5];
    var earMidX = (e0[0] + e1[0]) / 2;
    var yaw = (n[0] - earMidX) / (0.5 * d.s);             // ~0 frontal, ~+-0.8 profile
    var w = Math.max(0, Math.min(1, (Math.abs(yaw) - 0.2) / 0.4));
    var d0 = Math.hypot(e0[0] - n[0], e0[1] - n[1]), d1 = Math.hypot(e1[0] - n[0], e1[1] - n[1]);
    var ear = d0 > d1 ? e0 : e1;                          // the ear on the far side of the nose = visible ear
    d.nose = n; d.ear = ear; d.w = w; d.yaw = yaw;
    d.eyes = [(P[0][0] + P[1][0]) / 2, (P[0][1] + P[1][1]) / 2]; d.mouth = P[3];
    d.head = [(n[0] + earMidX) / 2, d.eyes[1]];          // middle of the head, at eye height
    return d;
  }
  FT.withAnchors = withAnchors;

  // ---------- detector wrapper ----------
  // detector: MediaPipe FaceDetector (IMAGE mode). frame: canvas holding the analysis frame.
  function Detector(detector) {
    this.d = detector;
    this.tile = document.createElement("canvas");
    this.tctx = this.tile.getContext("2d");
  }
  // Detect inside a square region (x, y, size) of the frame, resized to `px` pixels.
  Detector.prototype.region = function (frame, x, y, size, px) {
    px = px || Math.min(512, Math.round(size));
    if (this.tile.width !== px) { this.tile.width = px; this.tile.height = px; }
    var c = this.tctx;
    c.fillStyle = "#000"; c.fillRect(0, 0, px, px);
    c.drawImage(frame, x, y, size, size, 0, 0, px, px);
    var r = this.d.detect(this.tile), out = [], k = size / px;
    for (var i = 0; i < r.detections.length; i++) {
      var b = r.detections[i].boundingBox, sc = r.detections[i].categories[0].score;
      var s = Math.max(b.width, b.height) * k;
      out.push(withAnchors({ cx: x + (b.originX + b.width / 2) * k, cy: y + (b.originY + b.height / 2) * k, s: s, score: sc },
        r.detections[i].keypoints, function (kp) { return [x + kp.x * px * k, y + kp.y * px * k]; }));
    }
    return out;
  };
  Detector.prototype.full = function (frame) {
    var r = this.d.detect(frame), out = [];
    for (var i = 0; i < r.detections.length; i++) {
      var b = r.detections[i].boundingBox;
      out.push(withAnchors({ cx: b.originX + b.width / 2, cy: b.originY + b.height / 2, s: Math.max(b.width, b.height), score: r.detections[i].categories[0].score },
        r.detections[i].keypoints, function (kp) { return [kp.x * frame.width, kp.y * frame.height]; }));
    }
    return out;
  };
  // Whole-frame scan: full frame + overlapping tiles. tileFrac = tile size / short side.
  Detector.prototype.scan = function (frame, tileFrac) {
    var W = frame.width, H = frame.height, out = this.full(frame);
    var fracs = tileFrac <= 0.34 ? [0.5, 0.34] : [0.5];
    for (var f = 0; f < fracs.length; f++) {
      var T = Math.round(Math.min(W, H) * fracs[f]), st = Math.round(T / 2);
      for (var y = 0; y < H; y += st) {
        var yy = Math.min(y, H - T);
        for (var x = 0; x < W; x += st) {
          var xx = Math.min(x, W - T);
          out = out.concat(this.region(frame, xx, yy, T, 256));
          if (xx === W - T) break;
        }
        if (yy === H - T) break;
      }
    }
    return out;
  };
  // Zoomed look around a predicted face position.
  Detector.prototype.around = function (frame, cx, cy, s) {
    var W = frame.width, H = frame.height;
    var size = Math.max(96, Math.min(Math.min(W, H), s * 3.2));
    var x = Math.max(0, Math.min(W - size, cx - size / 2)), y = Math.max(0, Math.min(H - size, cy - size / 2));
    return this.region(frame, x, y, size, 256);
  };
  FT.Detector = Detector;

  // ---------- tracker ----------
  // Tracks are kept as raw per-frame detections; smoothing happens in finalize().
  function Tracker(opts) {
    this.opts = opts;               // {fps, maxGap (frames), minScoreNew}
    this.tracks = [];
    this.nextId = 1;
  }
  Tracker.prototype.active = function (f) {
    var g = this.opts.maxGap;
    return this.tracks.filter(function (t) { return !t.closed && f - t.last <= g; });
  };
  Tracker.prototype.predict = function (t, f) {
    var d = t.det[t.last], dt = f - t.last;
    return { cx: d.cx + t.vx * dt, cy: d.cy + t.vy * dt, s: d.s };
  };
  // dets: NMS-merged detections of frame f. Returns the new tracks created.
  Tracker.prototype.update = function (f, dets) {
    var act = this.active(f), self = this, pairs = [];
    for (var i = 0; i < act.length; i++) {
      var p = this.predict(act[i], f);
      for (var j = 0; j < dets.length; j++) {
        var d = dets[j], sz = Math.max(p.s, d.s);
        var dist = Math.hypot(d.cx - p.cx, d.cy - p.cy) / sz;
        var ratio = d.s / p.s;
        if (dist < 1.0 && ratio > 0.55 && ratio < 1.8) pairs.push({ t: act[i], d: d, cost: dist + Math.abs(Math.log(ratio)) * 0.5 });
      }
    }
    pairs.sort(function (a, b) { return a.cost - b.cost; });
    var usedT = {}, usedD = [];
    pairs.forEach(function (pr) {
      if (usedT[pr.t.id] || usedD.indexOf(pr.d) >= 0) return;
      usedT[pr.t.id] = 1; usedD.push(pr.d);
      var t = pr.t, prev = t.det[t.last], dt = f - t.last;
      var vx = (pr.d.cx - prev.cx) / dt, vy = (pr.d.cy - prev.cy) / dt;
      t.vx = t.vx * 0.5 + vx * 0.5; t.vy = t.vy * 0.5 + vy * 0.5;
      t.det[f] = pr.d; t.last = f; t.count++;
      if (pr.d.score > t.best) { t.best = pr.d.score; t.bestFrame = f; t.needThumb = true; }
    });
    // close tracks that have been lost for too long
    this.tracks.forEach(function (t) { if (!t.closed && f - t.last > self.opts.maxGap) t.closed = true; });
    var born = [];
    dets.forEach(function (d) {
      if (usedD.indexOf(d) >= 0 || d.score < self.opts.minScoreNew) return;
      var t = { id: self.nextId++, det: {}, first: f, last: f, count: 1, vx: 0, vy: 0, best: d.score, bestFrame: f, needThumb: true, closed: false };
      t.det[f] = d;
      self.tracks.push(t); born.push(t);
    });
    return born;
  };
  FT.Tracker = Tracker;

  // ---------- post processing ----------
  function gauss(arr, sigma) {
    if (sigma <= 0) return arr.slice();
    var r = Math.ceil(sigma * 3), w = [], out = new Array(arr.length);
    for (var k = -r; k <= r; k++) w.push(Math.exp(-k * k / (2 * sigma * sigma)));
    for (var i = 0; i < arr.length; i++) {
      var s = 0, ws = 0;
      for (k = -r; k <= r; k++) {
        var j = i + k; if (j < 0 || j >= arr.length) continue;
        s += arr[j] * w[k + r]; ws += w[k + r];
      }
      out[i] = s / ws;
    }
    return out;
  }
  // Turns a raw track into continuous per-frame arrays (gaps interpolated, smoothed).
  // Returns {id, first, last, x[], y[], s[], detected[]}; coordinates in analysis pixels.
  // mode: nose | eyes | mouth | ear | box | auto (nose sliding to the ear by `blend` as the head turns)
  FT.anchor = function (a, mode, blend) {
    if (mode === "box" || !a.nose) return [a.cx, a.cy];
    if (mode === "auto") {
      var w = a.w * blend;
      return [a.nose[0] + (a.ear[0] - a.nose[0]) * w, a.nose[1] + (a.ear[1] - a.nose[1]) * w];
    }
    return a[mode] || a.nose;
  };
  FT.finalize = function (t, smooth, mode, blend, scaleMode, fps) {
    var px = function (a) { return FT.anchor(a, mode, blend)[0]; };
    var py = function (a) { return FT.anchor(a, mode, blend)[1]; };
    var frames = Object.keys(t.det).map(Number).sort(function (a, b) { return a - b; });
    var first = frames[0], last = frames[frames.length - 1], n = last - first + 1;
    var x = new Array(n), y = new Array(n), s = new Array(n), det = new Array(n);
    var k = 0;
    for (var i = 0; i < n; i++) {
      var f = first + i;
      while (k < frames.length - 1 && frames[k + 1] <= f) k++;
      var a = t.det[frames[k]];
      if (frames[k] === f) { x[i] = px(a); y[i] = py(a); s[i] = a.s; det[i] = true; continue; }
      var b = t.det[frames[k + 1]], u = (f - frames[k]) / (frames[k + 1] - frames[k]);
      x[i] = px(a) + (px(b) - px(a)) * u; y[i] = py(a) + (py(b) - py(a)) * u; s[i] = a.s + (b.s - a.s) * u; det[i] = false;
    }
    // Hidden frames: no detection (gap), or a detection whose size jumps away from the
    // surrounding faces (hand / book covering part of the face). While hidden the stamp keeps
    // its size, and its position follows the trusted frames.
    var win = Math.round((fps || 30) * 1.0), hidden = new Array(n);
    for (i = 0; i < n; i++) {
      if (!det[i]) { hidden[i] = true; continue; }
      var near = [];
      for (var j = Math.max(0, i - win); j <= Math.min(n - 1, i + win); j++) if (det[j]) near.push(s[j]);
      var med = median(near), sc = t.det[first + i].score;
      hidden[i] = s[i] > med * 1.2 || s[i] < med * 0.8 || sc < 0.6;
    }
    var okIdx = [];
    for (i = 0; i < n; i++) if (!hidden[i]) okIdx.push(i);
    if (okIdx.length >= 2) {
      // positions: re-interpolate over hidden stretches from trusted frames
      var oi = 0;
      for (i = 0; i < n; i++) {
        if (!hidden[i]) continue;
        while (oi < okIdx.length - 1 && okIdx[oi + 1] < i) oi++;
        var A0 = okIdx[oi], B0 = okIdx[Math.min(okIdx.length - 1, oi + 1)];
        if (i < A0) { x[i] = x[A0]; y[i] = y[A0]; continue; }
        if (B0 < i || B0 === A0) { x[i] = x[A0]; y[i] = y[A0]; continue; }
        var uu = (i - A0) / (B0 - A0);
        x[i] = x[A0] + (x[B0] - x[A0]) * uu; y[i] = y[A0] + (y[B0] - y[A0]) * uu;
      }
      // size: keep the last trusted size through hidden stretches
      var lastS = s[okIdx[0]];
      for (i = 0; i < n; i++) { if (hidden[i]) s[i] = lastS; else lastS = s[i]; }
    }
    // size is the noisiest signal: median-filter then smooth harder
    var sm = s.map(function (_, i) {
      var w = s.slice(Math.max(0, i - 3), i + 4).sort(function (p, q) { return p - q; });
      return w[w.length >> 1];
    });
    var size = scaleMode === "follow" ? gauss(sm, smooth * 2 + 1) : FT.stableScale(sm, fps || 30, scaleMode === "fixed");
    return { id: t.id, first: first, last: last, x: gauss(x, smooth), y: gauss(y, smooth), s: size, detected: det };
  };

  // Keeps the stamp size still while the person stays at the same distance, and only changes it
  // while the face is really moving toward / away from the camera (a sustained size change).
  // Hold segments get one constant size; transitions ease (smoothstep) from one size to the next.
  function median(a) { var b = a.slice().sort(function (p, q) { return p - q; }); return b[b.length >> 1]; }
  FT.stableScale = function (s, fps, fixed) {
    var n = s.length, L = s.map(Math.log);
    if (fixed || n < fps) { var m = Math.exp(median(L)); return s.map(function () { return m; }); }
    var Ls = gauss(L, fps * 0.4);                       // heavy smoothing: removes detector jitter
    var RATE = 0.12, MIN_CHANGE = Math.log(1.15), GAP = Math.round(fps * 0.3);
    var moving = [];
    for (var i = 0; i < n; i++) {
      var a = Ls[Math.max(0, i - 1)], b = Ls[Math.min(n - 1, i + 1)];
      moving.push(Math.abs(b - a) / 2 * fps > RATE);     // size changing faster than 12% per second
    }
    // group moving frames into transitions (bridging short pauses)
    var trans = [], st = -1, lastMove = -1e9;
    for (i = 0; i < n; i++) {
      if (moving[i]) { if (st < 0 || i - lastMove > GAP) { if (st >= 0) trans.push([st, lastMove]); st = i; } lastMove = i; }
    }
    if (st >= 0) trans.push([st, lastMove]);
    // only keep transitions that add up to a real distance change (15%+)
    // only keep transitions to a size that then STAYS for a while (a quick in-and-out is ignored)
    var KEEP = Math.round(fps * 1.0);
    trans = trans.filter(function (t) {
      var before = median(Ls.slice(Math.max(0, t[0] - KEEP), t[0] + 1));
      var after = Ls.slice(t[1], Math.min(n, t[1] + KEEP + 1));
      if (Math.abs(Ls[t[1]] - Ls[t[0]]) < MIN_CHANGE) return false;
      return after.length >= Math.min(KEEP, n - t[1]) && Math.abs(median(after) - before) >= MIN_CHANGE;
    });
    // hold segments between transitions: one size each (median of that stretch)
    var out = new Array(n), holds = [], prev = 0;
    trans.forEach(function (t) { holds.push([prev, t[0]]); prev = t[1] + 1; });
    holds.push([prev, n]);
    var hv = holds.map(function (h) {
      var seg = h[1] > h[0] ? L.slice(h[0], h[1]) : [Ls[Math.min(n - 1, h[0])]];
      return median(seg);
    });
    holds.forEach(function (h, j) { for (var i = h[0]; i < h[1]; i++) out[i] = hv[j]; });
    trans.forEach(function (t, j) {
      var a = hv[j], b = hv[j + 1], len = t[1] - t[0] + 1;
      for (var i = 0; i < len; i++) { var u = (i + 0.5) / len; u = u * u * (3 - 2 * u); out[t[0] + i] = a + (b - a) * u; }
    });
    return out.map(Math.exp);
  };

  // Merge several raw tracks into one (keeps the best-scoring detection on overlapping frames).
  FT.merge = function (tracks) {
    var m = { id: tracks[0].id, det: {}, best: 0, bestFrame: 0, count: 0, closed: true, thumb: tracks[0].thumb };
    tracks.forEach(function (t) {
      Object.keys(t.det).forEach(function (f) {
        var d = t.det[f];
        if (!m.det[f] || m.det[f].score < d.score) m.det[f] = d;
      });
      if (t.best > m.best) { m.best = t.best; m.bestFrame = t.bestFrame; m.thumb = t.thumb || m.thumb; }
    });
    var fr = Object.keys(m.det).map(Number);
    m.first = Math.min.apply(null, fr); m.last = Math.max.apply(null, fr); m.count = fr.length;
    return m;
  };

  // Ramer-Douglas-Peucker keyframe reduction over several channels.
  // chans: arrays of equal length; tol: per-channel tolerance. Returns kept indices.
  FT.reduceKeys = function (chans, tol) {
    var n = chans[0].length;
    if (n <= 2) return n === 1 ? [0] : [0, 1];
    var keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
    var stack = [[0, n - 1]];
    while (stack.length) {
      var seg = stack.pop(), a = seg[0], b = seg[1], worst = -1, wi = -1;
      for (var i = a + 1; i < b; i++) {
        var u = (i - a) / (b - a), e = 0;
        for (var c = 0; c < chans.length; c++) {
          var v = chans[c][a] + (chans[c][b] - chans[c][a]) * u;
          e = Math.max(e, Math.abs(chans[c][i] - v) / tol[c]);
        }
        if (e > worst) { worst = e; wi = i; }
      }
      if (worst > 1) { keep[wi] = 1; stack.push([a, wi], [wi, b]); }
    }
    var out = [];
    for (i = 0; i < n; i++) if (keep[i]) out.push(i);
    return out;
  };

  FT.nms = nms;
  root.FT = FT;
})(window);
