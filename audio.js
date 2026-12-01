/*  audio.js — замер звука: паузы и заполнители «эээ» / «ммм»
 *
 *  Почему раньше не работало.
 *  В v5 заполнителем считался «всплеск громкости между двумя паузами».
 *  В живой речи «эээ» почти никогда не окружено тишиной: оно приклеивается
 *  к концу предыдущего слова, и по громкости получается один непрерывный
 *  кусок «речь». Поэтому счётчик всегда был 0.
 *
 *  Что считается теперь.
 *  Заполнитель — это ПРОТЯЖНЫЙ РОВНЫЙ ГЛАСНЫЙ. У него два отличия от речи:
 *    1) длительность: 0,3–2 с против 0,1–0,2 с у обычного слога;
 *    2) неподвижность: спектр и громкость не меняются, а речь пульсирует
 *       примерно 4 раза в секунду (каждый слог — новая форма спектра).
 *  Значит, на кадрах ищем отрезки, где одновременно:
 *    - звук есть (громкость выше порога тишины),
 *    - спектр почти не меняется от кадра к кадру (chg),
 *    - громкость ровная (нет слоговой пульсации),
 *    - длина не меньше 0,3 с,
 *    - рядом (в пределах 1,5 с) есть настоящая речь — чтобы не ловить гул
 *      вентилятора или музыку в комнате.
 *  «ммм» — низкий носовой: центроид ниже ~500 Гц, мало переходов через ноль.
 *  «эээ» — открытый гласный: центроид выше, переходов через ноль больше.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AudioKit = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FRAME_MS = 50;          // как часто снимаем кадр

  // ---- настройки детектора (правятся в одном месте) ----
  var MIN_FILLER_SEC = 0.30;  // короче — это обычный слог, не «эээ»
  var MAX_FILLER_SEC = 3.00;  // дольше — скорее всего задумался/молчит
  var MAX_SPECTRUM_DRIFT = 0.11; // насколько спектр может «плыть» внутри заполнителя
  var MAX_LEVEL_SWING = 2.30; // max/min громкости внутри заполнителя
  var MIN_ZCR = 0.0;
  var MAX_ZCR = 0.30;         // шипящие и свист отсекаем: у гласных ниже
  var NASAL_CENTROID = 480;   // ниже этой частоты энергия — значит «ммм»
  var SPEECH_NEIGHBOUR_SEC = 1.5;

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }

  function r1(x) { return Math.round(x * 10) / 10; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function r3(x) { return Math.round(x * 1000) / 1000; }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var i = Math.min(a.length - 1, Math.max(0, Math.floor(a.length * p)));
    return a[i];
  }

  function median(arr) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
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

    var cleaned = [];
    runs.forEach(function (r) {
      var prev = cleaned[cleaned.length - 1];
      if (prev && (r.end - r.start) < 0.2) { prev.end = r.end; return; }
      if (prev && prev.voiced === r.voiced) { prev.end = r.end; return; }
      cleaned.push({ voiced: r.voiced, start: r.start, end: r.end });
    });
    return cleaned;
  }

  /*  Ищем протяжные ровные гласные = заполнители.
      Требует кадров нового формата (level, zcr, cen, chg).
      Кадры старого формата (только level) просто дадут 0 — без падения. */
  function findFillers(frames, thr, floor) {
    var out = [];
    if (!frames.length) return out;
    if (frames[0].chg === undefined) return out; // старый формат замеров

    var voicedLevels = frames.filter(function (f) { return f.level >= thr; })
      .map(function (f) { return f.level; });
    // Опора — не «шум комнаты» (он есть не в каждой записи), а сам голос:
    // заполнитель звучит не тише ~40% от обычной громкости речи.
    var speechLevel = median(voicedLevels);
    var minLevel = Math.max(thr * 1.3, speechLevel * 0.45);

    function isSpeechNeighbour(i) {
      var t0 = frames[i].t;
      var seen = 0;
      for (var k = Math.max(0, i - 30); k < frames.length && k < i + 30; k++) {
        var f = frames[k];
        if (Math.abs(f.t - t0) > SPEECH_NEIGHBOUR_SEC) continue;
        if (f.level >= thr && f.chg > 0.18) { seen++; if (seen >= 3) return true; }
      }
      return false;
    }

    var i = 0;
    while (i < frames.length) {
      var f = frames[i];
      var starts =
        f.chg !== undefined &&
        f.level >= minLevel &&
        f.chg <= MAX_SPECTRUM_DRIFT &&
        f.zcr >= MIN_ZCR && f.zcr <= MAX_ZCR;

      if (!starts) { i++; continue; }

      var j = i, levels = [], cens = [], zcrs = [];
      while (j < frames.length) {
        var g = frames[j];
        if (!(g.level >= minLevel && g.chg <= MAX_SPECTRUM_DRIFT * 1.35 &&
              g.zcr >= MIN_ZCR && g.zcr <= MAX_ZCR)) break;
        levels.push(g.level); cens.push(g.cen || 0); zcrs.push(g.zcr);
        j++;
      }

      var dur = (frames[j - 1].t + FRAME_MS / 1000) - frames[i].t;
      var spread = Math.max.apply(null, levels) / Math.max(0.0001, Math.min.apply(null, levels));
      var cen = median(cens);
      var zcr = median(zcrs);
      var near = isSpeechNeighbour(i) || isSpeechNeighbour(j - 1);

      if (dur >= MIN_FILLER_SEC && dur <= MAX_FILLER_SEC &&
          spread <= MAX_LEVEL_SWING && near) {
        out.push({
          start: r1(frames[i].t),
          dur: r1(dur),
          kind: (cen < NASAL_CENTROID) ? 'ммм' : 'эээ',
          cen: Math.round(cen),
          zcr: r3(zcr)
        });
      }

      i = j;
    }

    return out;
  }

  /*  Главная функция: превращает замеры в метрики пауз и заполнителей.
      Чистая, без DOM и микрофона — легко тестируется.                     */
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
    var thr = Math.max(0.008, Math.min(floor * 2.2, loud * 0.35));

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

    var fillers = findFillers(frames, thr, floor);

    var wordCount = opts.wordCount || 0;
    var durationSec = frames[frames.length - 1].t + FRAME_MS / 1000;

    // Сколько секунд звучал голос, но слов из них не получилось
    var expectedSec = wordCount / 2.8;
    var unrecognizedSec = Math.max(0, voicedSec - expectedSec);

    var longestPause = pauses.reduce(function (m, p) { return Math.max(m, p.dur); }, 0);
    var pauseTotal = pauses.reduce(function (s, p) { return s + p.dur; }, 0);
    var fillerTotal = fillers.reduce(function (s, f) { return s + f.dur; }, 0);

    return {
      available: true,
      durationSec: r1(durationSec),
      voicedSec: r1(voicedSec),
      silenceSec: r1(silenceSec),
      talkRatio: durationSec ? Math.min(1, r2(voicedSec / durationSec)) : 0,
      floor: r2(floor),
      threshold: r3(thr),
      pauseCount: pauses.length,
      pauseTotalSec: r1(pauseTotal),
      longestPauseSec: r1(longestPause),
      pauses: pauses,
      fillerCount: fillers.length,
      fillerTotalSec: r1(fillerTotal),
      fillers: fillers,
      // для обратной совместимости с v5
      burstCount: fillers.length,
      burstTotalSec: r1(fillerTotal),
      bursts: fillers,
      unrecognizedSec: r1(unrecognizedSec),
      articulationRate: voicedSec > 2 ? r1(wordCount / voicedSec) : null
    };
  }

  /*  Снятие замеров с микрофона. Нужен только для summarize(),
      на распознавание речи не влияет.                               */
  function Meter() {
    this.frames = [];
    this.ok = false;
    this.error = '';
    this._ctx = null;
    this._stream = null;
    this._timer = null;
    this._analyser = null;
    this._buf = null;
    this._fbuf = null;
    this._prevBands = null;
    this._t0 = 0;
  }

  Meter.prototype.start = function () {
    var self = this;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.error = 'getUserMedia недоступен';
      return Promise.resolve(false);
    }

    // Шумоподавление и АГР специально выключены: они «съедают» ровный
    // протяжный звук, приняв его за фон, и выравнивают громкость.
    var wanted = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
    };

    function grab(c) { return navigator.mediaDevices.getUserMedia(c); }

    return grab({ audio: wanted })
      .catch(function () { return grab({ audio: true }); })
      .then(function (stream) {
        self._stream = stream;
        var Ctx = window.AudioContext || window.webkitAudioContext;
        self._ctx = new Ctx();
        if (self._ctx.state === 'suspended' && self._ctx.resume) self._ctx.resume();
        var src = self._ctx.createMediaStreamSource(stream);
        var an = self._ctx.createAnalyser();
        an.fftSize = 1024;
        // без сглаживания: иначе соседние кадры похожи искусственно
        // и обычная речь выглядит «ровной», как заполнитель
        an.smoothingTimeConstant = 0;
        src.connect(an);
        self._analyser = an;
        self._buf = new Uint8Array(an.fftSize);
        self._fbuf = new Uint8Array(an.frequencyBinCount);
        self._prevBands = null;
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

    // --- время: громкость и переходы через ноль ---
    an.getByteTimeDomainData(this._buf);
    var b = this._buf, n = b.length;
    var sum = 0, zc = 0, prev = b[0] - 128;

    for (var i = 0; i < n; i++) {
      var v = (b[i] - 128) / 128;
      sum += v * v;
      if (i > 0 && ((v >= 0) !== (prev >= 0))) zc++;
      prev = v;
    }
    var rms = Math.sqrt(sum / n);
    var zcr = n > 1 ? zc / (n - 1) : 0;

    // --- спектр: где сосредоточена энергия ---
    an.getByteFrequencyData(this._fbuf);
    var fb = this._fbuf, nb = fb.length;
    var nyq = (this._ctx && this._ctx.sampleRate ? this._ctx.sampleRate : 48000) / 2;
    var binHz = nyq / nb;

    var low = 0, mid = 0, high = 0, tot = 0, cenAcc = 0;
    for (var k = 1; k < nb; k++) {
      var mag = fb[k] / 255;
      var e = mag * mag;
      if (e <= 0) continue;
      var hz = k * binHz;
      tot += e;
      cenAcc += e * hz;
      if (hz < 500) low += e;
      else if (hz < 1500) mid += e;
      else high += e;
    }

    var centroid = tot > 1e-6 ? cenAcc / tot : 0;

    // насколько спектр сдвинулся с прошлого кадра (0 — стоит на месте, 1 — совсем другой)
    var chg = null;
    if (tot > 1e-6) {
      var s = low + mid + high;
      var cur = [low / s, mid / s, high / s];
      if (this._prevBands) {
        var d = 0;
        for (var q = 0; q < 3; q++) d += Math.abs(cur[q] - this._prevBands[q]);
        chg = d / 2;
      }
      this._prevBands = cur;
    } else {
      this._prevBands = null;
    }

    this.frames.push({
      t: r2((now() - this._t0) / 1000),
      level: r3(rms),
      zcr: r3(zcr),
      cen: Math.round(centroid),
      chg: chg === null ? 1 : r3(chg)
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

  return {
    summarize: summarize,
    Meter: Meter,
    FRAME_MS: FRAME_MS,
    TUNING: {
      MIN_FILLER_SEC: MIN_FILLER_SEC,
      MAX_FILLER_SEC: MAX_FILLER_SEC,
      MAX_SPECTRUM_DRIFT: MAX_SPECTRUM_DRIFT,
      MAX_LEVEL_SWING: MAX_LEVEL_SWING,
      MAX_ZCR: MAX_ZCR,
      NASAL_CENTROID: NASAL_CENTROID
    }
  };
}));
