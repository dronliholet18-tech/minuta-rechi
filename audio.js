(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AudioKit = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FRAME_MS = 100;

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }

  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var i = Math.min(a.length - 1, Math.max(0, Math.floor(a.length * p)));
    return a[i];
  }

  // Склеиваем кадры в отрезки речи и тишины
  function buildRuns(frames, thr) {
    var runs = [];
    var cur = null;

    frames.forEach(function (f) {
      var voiced = f.level >= thr;
      var end = f.t + FRAME_MS / 1000;
      if (!cur || cur.voiced !== voiced) {
        if (cur) runs.push(cur);
        cur = { voiced: voiced, start: f.t, end: end };
      } else {
        cur.end = end;
      }
    });
    if (cur) runs.push(cur);

    // короткие (меньше 0.2 с) обрывки приклеиваем к предыдущему отрезку,
    // чтобы дрожание уровня не рождало ложные паузы
    var cleaned = [];
    runs.forEach(function (r) {
      var prev = cleaned[cleaned.length - 1];
      if (prev && (r.end - r.start) < 0.2) { prev.end = r.end; return; }
      if (prev && prev.voiced === r.voiced) { prev.end = r.end; return; }
      cleaned.push({ voiced: r.voiced, start: r.start, end: r.end });
    });
    return cleaned;
  }

  /*  Главная функция: превращает замеры громкости в метрики пауз
      и заполнителей. Чистая, без обращения к DOM и микрофону.       */
  function summarize(frames, opts) {
    opts = opts || {};

    if (!frames || frames.length < 10) {
      return {
        available: false,
        reason: 'Слишком короткая запись или микрофон был недоступен.'
      };
    }

    var levels = frames.map(function (f) { return f.level; });
    var floor = percentile(levels, 0.2);   // типичный шум комнаты
    var loud = percentile(levels, 0.95);   // пики речи
    var thr = Math.max(0.015, Math.min(floor * 2.5, loud * 0.4));

    var runs = buildRuns(frames, thr);

    var firstVoiced = null, lastVoiced = null;
    runs.forEach(function (r) {
      if (!r.voiced) return;
      if (firstVoiced === null) firstVoiced = r.start;
      lastVoiced = r.end;
    });

    if (firstVoiced === null) {
      return {
        available: false,
        reason: 'Речь не обнаружена по уровню звука: микрофон слишком тихий.',
        floor: r2(floor), threshold: r2(thr)
      };
    }

    var inner = runs.filter(function (r) {
      return r.end > firstVoiced + 0.05 && r.start < lastVoiced - 0.05;
    });

    var voicedSec = 0, silenceSec = 0;
    inner.forEach(function (r) {
      var d = r.end - r.start;
      if (r.voiced) voicedSec += d; else silenceSec += d;
    });

    // Паузы: тишина дольше 1.5 с внутри выступления
    var pauses = [];
    inner.forEach(function (r) {
      if (r.voiced) return;
      var d = r.end - r.start;
      if (d >= 1.5) pauses.push({ start: r1(r.start), end: r1(r.end), dur: r1(d) });
    });

    // Заполнители: короткие изолированные вокализации между паузами.
    // Именно так выглядит «эээ» или «ммм» на графике громкости.
    var bursts = [];
    inner.forEach(function (r, i) {
      if (!r.voiced) return;
      var d = r.end - r.start;
      if (d < 0.2 || d > 0.9) return;
      var before = inner[i - 1];
      var after = inner[i + 1];
      if (!before || before.voiced) return;
      if (!after || after.voiced) return;
      var gapBefore = before.end - before.start;
      var gapAfter = after.end - after.start;
      if (gapBefore < 0.3 || gapAfter < 0.3) return;
      bursts.push({ start: r1(r.start), dur: r1(d), gapBefore: r1(gapBefore), gapAfter: r1(gapAfter) });
    });

    var wordCount = opts.wordCount || 0;
    // Длительность берём по самим замерам: микрофон стартует с задержкой,
    // и время по таймеру может не совпадать с длиной записи
    var durationSec = frames[frames.length - 1].t + FRAME_MS / 1000;

    // Сколько секунд звучал голос, но слов из них не получилось
    var expectedSec = wordCount / 2.8;
    var unrecognizedSec = Math.max(0, voicedSec - expectedSec);

    var longestPause = pauses.reduce(function (m, p) { return Math.max(m, p.dur); }, 0);
    var pauseTotal = pauses.reduce(function (s, p) { return s + p.dur; }, 0);

    return {
      available: true,
      durationSec: r1(durationSec),
      voicedSec: r1(voicedSec),
      silenceSec: r1(silenceSec),
      talkRatio: durationSec ? Math.min(1, r2(voicedSec / durationSec)) : 0,
      floor: r2(floor),
      threshold: r2(thr),
      pauseCount: pauses.length,
      pauseTotalSec: r1(pauseTotal),
      longestPauseSec: r1(longestPause),
      pauses: pauses,
      burstCount: bursts.length,
      burstTotalSec: r1(bursts.reduce(function (s, b) { return s + b.dur; }, 0)),
      bursts: bursts,
      unrecognizedSec: r1(unrecognizedSec),
      articulationRate: voicedSec > 2 ? r1(wordCount / voicedSec) : null
    };
  }

  /* Замер громкости с микрофона. Нужен только для summarize(),
     на распознавание речи не влияет.                              */
  function Meter() {
    this.frames = [];
    this.ok = false;
    this.error = '';
    this._ctx = null;
    this._stream = null;
    this._timer = null;
    this._analyser = null;
    this._buf = null;
    this._t0 = 0;
  }

  Meter.prototype.start = function () {
    var self = this;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.error = 'getUserMedia недоступен';
      return Promise.resolve(false);
    }

    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    }).then(function (stream) {
      self._stream = stream;
      var Ctx = window.AudioContext || window.webkitAudioContext;
      self._ctx = new Ctx();
      if (self._ctx.state === 'suspended' && self._ctx.resume) self._ctx.resume();
      var src = self._ctx.createMediaStreamSource(stream);
      var an = self._ctx.createAnalyser();
      an.fftSize = 1024;
      an.smoothingTimeConstant = 0.3;
      src.connect(an);
      self._analyser = an;
      self._buf = new Uint8Array(an.fftSize);
      self._t0 = now();
      self.ok = true;
      self._timer = setInterval(function () { self._sample(); }, FRAME_MS);
      return true;
    }).catch(function (e) {
      self.ok = false;
      self.error = (e && e.message) ? e.message : String(e);
      return false;
    });
  };

  Meter.prototype._sample = function () {
    var an = this._analyser;
    if (!an || !this._buf) return;
    an.getByteTimeDomainData(this._buf);
    var sum = 0, b = this._buf;
    for (var i = 0; i < b.length; i++) {
      var d = (b[i] - 128) / 128;
      sum += d * d;
    }
    var rms = Math.sqrt(sum / b.length);
    this.frames.push({
      t: r2((now() - this._t0) / 1000),
      level: r2(rms)
    });
  };

  Meter.prototype.stop = function () {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this._stream) {
      this._stream.getTracks().forEach(function (tr) { tr.stop(); });
      this._stream = null;
    }
    if (this._ctx) { try { this._ctx.close(); } catch (e) {} this._ctx = null; }
    this._analyser = null;
    return this.frames;
  };

  return { summarize: summarize, Meter: Meter, FRAME_MS: FRAME_MS };
}));
