(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var ANY = '__any__';
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  var directionEl = $('direction');
  var durationEl = $('duration');
  var topicEl = $('topic');
  var topicDirEl = $('topicDir');
  var timerEl = $('timer');
  var progressEl = $('progress');
  var statusEl = $('status');
  var liveEl = $('live');
  var reportEl = $('report');
  var btnTalk = $('btnTalk');
  var dlog = (window.Diag && window.Diag.log) ? window.Diag.log : function () {};

  var durationSec = 60;
  var timeLeft = 60;
  var timerId = null;
  var recording = false;
  var rec = null;
  var chunks = [];
  var lastFinalTs = 0;
  var startTs = 0;
  var queues = {};
  var sessionEnds = [];
  var restartTimer = null;
  var restartAttempts = 0;
  var busyRetries = 0;
  var lastError = '';
  var speechDetected = false;
  var meter = null;

  // ---------- Вспомогательное ----------

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function shuffle(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  function fmtTime(sec) {
    var m = Math.floor(sec / 60);
    var s = String(Math.max(0, Math.round(sec % 60))).padStart(2, '0');
    return m + ':' + s;
  }

  function setStatus(msg, warn) {
    statusEl.textContent = msg || '';
    statusEl.className = 'note' + (warn ? ' warn' : '');
  }

  // ---------- Темы ----------

  function initDirections() {
    directionEl.add(new Option('Любое направление', ANY));
    Object.keys(topics).forEach(function (name) {
      directionEl.add(new Option(name + ' (' + topics[name].length + ')', name));
    });
  }

  function nextTopic(direction) {
    if (!queues[direction] || !queues[direction].length) {
      queues[direction] = shuffle(topics[direction]);
    }
    return queues[direction].pop();
  }

  function newTopic() {
    resetAll();
    var names = Object.keys(topics);
    var direction = directionEl.value === ANY
      ? names[Math.floor(Math.random() * names.length)]
      : directionEl.value;
    topicEl.textContent = nextTopic(direction);
    topicDirEl.textContent = direction;
    setStatus('Осталось новых тем в «' + direction + '»: ' +
      queues[direction].length + ' из ' + topics[direction].length);
  }

  // ---------- Таймер ----------

  function renderTimer() {
    timerEl.textContent = timeLeft > 0 ? fmtTime(timeLeft) : 'Время!';
    timerEl.classList.toggle('warn', timeLeft > 0 && timeLeft <= 10);
    timerEl.classList.toggle('done', timeLeft === 0);
    progressEl.style.width = (timeLeft / durationSec * 100) + '%';
  }

  function startTimer() {
    stopTimer();
    renderTimer();
    timerId = setInterval(function () {
      timeLeft--;
      if (timeLeft <= 0) {
        timeLeft = 0;
        renderTimer();
        beep();
        stopTalk();
        return;
      }
      renderTimer();
    }, 1000);
  }

  function stopTimer() {
    if (timerId) clearInterval(timerId);
    timerId = null;
  }

  function beep() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      var ctx = new Ctx();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.45);
    } catch (e) { /* звук не критичен */ }
  }

  // ---------- Запись ----------

  function buildText() {
    var out = '';
    chunks.forEach(function (c, i) {
      if (i === 0) { out = c.text; return; }
      var prev = chunks[i - 1].text;
      var brk = c.gapBefore > 1.2 || /[.!?…]$/.test(prev);
      out += (brk ? '\n' : ' ') + c.text;
    });
    return out.trim();
  }

  function highlight(text, marks) {
    var re = /[а-яa-z0-9]+(?:-[а-яa-z0-9]+)*/gi;
    var out = '', last = 0, i = 0, m;
    while ((m = re.exec(text)) !== null) {
      out += esc(text.slice(last, m.index));
      var cls = '';
      if (marks.hard.has(i)) cls = 'mk-filler';
      else if (marks.taut.has(i)) cls = 'mk-taut';
      else if (marks.soft.has(i)) cls = 'mk-soft';
      out += cls ? '<mark class="' + cls + '">' + esc(m[0]) + '</mark>' : esc(m[0]);
      last = m.index + m[0].length;
      i++;
    }
    out += esc(text.slice(last));
    return out;
  }

  function renderLive(interim) {
    var text = buildText();
    if (!text && !interim) {
      liveEl.innerHTML = '<span class="placeholder">Здесь появится распознанный текст.</span>';
      return;
    }
    var html = '';
    if (text) {
      var partial = SpeechAnalyzer.analyze(text, {});
      html += highlight(text, partial.marks);
    }
    if (interim) html += '<span class="interim"> ' + esc(interim) + '</span>';
    liveEl.innerHTML = html;
  }

  function onResult(event) {
    var interim = '';
    for (var i = event.resultIndex; i < event.results.length; i++) {
      var result = event.results[i];
      var transcript = result[0].transcript.trim();
      if (result.isFinal) {
        if (!transcript) continue;
        var now = performance.now();
        var gap = lastFinalTs ? (now - lastFinalTs) / 1000 : 0;
        lastFinalTs = now;
        chunks.push({ text: transcript, gapBefore: gap });
        dlog('фраза: ' + transcript.slice(0, 60));
      } else {
        interim += transcript;
      }
    }
    renderLive(interim);
  }

  function onError(event) {
    var err = event.error;
    lastError = err;
    dlog('ошибка распознавания: ' + err + (event.message ? ' — ' + event.message : ''), 'err');
    if (err === 'no-speech' || err === 'aborted') return;
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      setStatus('Нет доступа к микрофону. Разрешите его в настройках браузера — или вставьте текст вручную.', true);
      recording = false;
      stopTimer();
      btnTalk.textContent = '🎤 Говорить';
      btnTalk.classList.remove('rec');
      return;
    }
    if (err === 'network') {
      setStatus('Распознавание требует интернета. Проверьте подключение.', true);
      return;
    }
    setStatus('Ошибка распознавания: ' + err, true);
  }

  function createRecognition() {
    var r = new SR();
    r.lang = 'ru-RU';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = onResult;
    r.onerror = onError;
    r.onstart = function () { dlog('движок запущен (onstart)', 'ok'); };
    r.onaudiostart = function () { dlog('захват звука пошёл (onaudiostart)', 'ok'); };
    r.onspeechstart = function () { speechDetected = true; dlog('обнаружена речь (onspeechstart)'); };
    r.onspeechend = function () { dlog('речь закончилась (onspeechend)'); };
    r.onnomatch = function () { dlog('звук есть, но слов не распознано (nomatch)', 'err'); };
    r.onend = onRecognitionEnd;
    return r;
  }

  function releaseRec() {
    if (!rec) return;
    try { rec.onend = null; } catch (e) { /* игнорируем */ }
    try { rec.abort(); } catch (e) { /* уже остановлен */ }
    rec = null;
  }

  function onRecognitionEnd() {
    dlog('сеанс завершён (onend)');
    if (!recording) return;

    var now = Date.now();
    sessionEnds.push(now);
    sessionEnds = sessionEnds.filter(function (t) { return now - t < 8000; });

    if (sessionEnds.length > 4) {
      failWithServerMessage();
      return;
    }
    scheduleRestart(250);
  }

  function scheduleRestart(delay) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(function () {
      restartTimer = null;
      if (!recording) return;

      try {
        releaseRec();
        rec = createRecognition();
        rec.start();
        restartAttempts = 0;
        dlog('перезапуск распознавания');
      } catch (e) {
        var msg = (e && e.message) ? e.message : String(e);

        // «already started» значит, что сеанс ещё жив: это не сбой сервиса
        if (/already started/i.test(msg)) {
          busyRetries++;
          dlog('перезапуск: сеанс ещё жив (попытка ' + busyRetries + ')', 'ok');
          if (busyRetries > 2) {
            recording = false;
            stopTimer();
            if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
            releaseRec();
            btnTalk.textContent = '🎤 Говорить';
            btnTalk.classList.remove('rec');
            setStatus('Распознавание занято браузером. Закройте другие вкладки с этим приложением ' +
              'или обновите страницу.', true);
            dlog('остановлено: распознавание занято', 'err');
          }
          return;
        }

        restartAttempts++;
        dlog('перезапуск не удался, попытка ' + restartAttempts + ': ' + msg, 'err');

        if (restartAttempts < 3) {
          scheduleRestart(Math.max(delay * 2, 400));
        } else {
          failWithServerMessage(msg);
        }
      }
    }, delay);
  }

  function failWithServerMessage(detail) {
    recording = false;
    stopTimer();
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    releaseRec();

    btnTalk.textContent = '🎤 Говорить';
    btnTalk.classList.remove('rec');

    var reason = detail || lastError;
    setStatus('Распознавание остановлено' + (reason ? ' (' + reason + ')' : '') +
      '. Браузер не может достучаться до сервера распознавания — обычно это серверы Google на Android без VPN. ' +
      'Включите VPN, откройте на iPhone или вставьте текст вручную.', true);
    dlog('остановлено: сервис распознавания недоступен', 'err');
  }

  function startTalk() {
    if (!SR) {
      setStatus('Браузер не поддерживает распознавание речи. Откройте в Chrome, Edge или Safari — либо вставьте текст вручную.', true);
      dlog('старт невозможен: API распознавания отсутствует', 'err');
      return;
    }
    if (recording) {
      dlog('запись уже идёт, повторный запуск проигнорирован');
      return;
    }

    chunks = [];
    lastFinalTs = 0;
    startTs = performance.now();
    timeLeft = durationSec;
    recording = true;
    sessionEnds = [];
    restartAttempts = 0;
    busyRetries = 0;
    lastError = '';
    speechDetected = false;
    btnTalk.textContent = 'Стоп';
    btnTalk.classList.add('rec');
    setStatus('Говорите. Текст распознаётся по ходу речи.');
    liveEl.innerHTML = '<span class="placeholder">Слушаю…</span>';
    dlog('старт записи, ' + durationSec + ' с');

    stopMeter();
    var useMeter = $('audioMetrics') ? $('audioMetrics').checked : false;
    if (useMeter && window.AudioKit) {
      meter = new AudioKit.Meter();
      meter.start().then(function (okStarted) {
        dlog(okStarted ? 'замер громкости запущен (паузы и заполнители)'
                       : 'замер громкости недоступен: ' + (meter ? meter.error : ''),
             okStarted ? 'ok' : 'err');
      });
    } else if (useMeter) {
      dlog('модуль замера звука не загружен', 'err');
    }

    try {
      releaseRec();
      rec = createRecognition();
      rec.start();
      startTimer();
    } catch (e) {
      var msg = (e && e.message) ? e.message : String(e);

      // прошлый сеанс ещё не освобождён: снимаем его и пробуем снова
      if (/already started/i.test(msg)) {
        dlog('старт: прошлый сеанс ещё активен, освобождаю и пробую снова');
        releaseRec();
        busyRetries = 1;
        startTimer();
        scheduleRestart(200);
        return;
      }

      recording = false;
      stopTimer();
      btnTalk.textContent = '🎤 Говорить';
      btnTalk.classList.remove('rec');
      setStatus('Не удалось запустить распознавание: ' + msg, true);
      dlog('старт не удался: ' + msg, 'err');
    }
  }

  function stopMeter() {
    if (!meter) return [];
    var frames = meter.stop();
    meter = null;
    return frames || [];
  }

  function stopTalk() {
    if (!recording) return;
    recording = false;
    dlog('остановка записи');
    stopTimer();
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }

    var elapsed = startTs ? (performance.now() - startTs) / 1000 : 0;
    btnTalk.textContent = '🎤 Говорить';
    btnTalk.classList.remove('rec');
    try { if (rec) rec.stop(); } catch (e) { /* уже остановлено */ }
    var frames = stopMeter();
    setStatus('Разбираю речь…');
    setTimeout(function () { releaseRec(); finish(elapsed, frames); }, 700);
  }

  function finish(elapsed, frames) {
    var text = buildText();
    if (!text) {
      reportEl.hidden = false;
      if (speechDetected) {
        dlog('звук был, но ни одной фразы не распознано', 'err');
        reportEl.innerHTML = '<h2>Отчёт</h2>' +
          '<p class="note warn"><b>Звук записан, но текст не пришёл.</b> Это значит, что микрофон работает, ' +
          'а сервер распознавания браузера недоступен из вашей сети. На Android за распознавание ' +
          'отвечают серверы Google, и без VPN они часто недоступны.</p>' +
          '<p class="note">Что делать: включить VPN, открыть на iPhone или вставить текст вручную ' +
          'в блоке «Вставить текст вручную».</p>';
        setStatus('Звук есть, текст не распознан: сервер распознавания недоступен.', true);
      } else {
        reportEl.innerHTML = '<h2>Отчёт</h2>' +
          '<p class="note warn">Речь не распознана, и звука тоже не было. Проверьте микрофон в блоке «Диагностика».</p>';
        setStatus('Пустой результат.', true);
      }
      return;
    }
    var result = SpeechAnalyzer.analyze(text, { durationSec: elapsed });

    if (frames && frames.length && window.AudioKit) {
      var audio = AudioKit.summarize(frames, {
        wordCount: result.totalWords,
        durationSec: elapsed
      });
      if (audio.available) {
        result = SpeechAnalyzer.attachAudio(result, audio);
        dlog('звук: заполнителей ' + audio.fillerCount + ' (' +
             (audio.fillers || []).map(function (f) { return f.kind + ' ' + f.dur + 'с'; }).join(', ') +
             '), пауз ' + audio.pauseCount + ', голос ' +
             Math.round(audio.talkRatio * 100) + '% времени, порог ' + audio.threshold);
      } else {
        dlog('замер звука не удался: ' + audio.reason, 'err');
      }
    }

    setStatus('Готово. Длительность: ' + fmtTime(elapsed) + '.');
    showReport(result, text);
  }

  // ---------- Отчёт ----------

  function grade(score) {
    if (score >= 85) return 'Отлично';
    if (score >= 70) return 'Хорошо';
    if (score >= 50) return 'Средне';
    return 'Есть над чем работать';
  }

  function chipsHTML(list, cls) {
    return list.map(function (f) {
      return '<span class="chip ' + (cls || '') + '">' + esc(f.phrase) +
        ' <b>×' + f.count + '</b></span>';
    }).join('');
  }

  function structRow(ok, label, items) {
    var shown = items.length
      ? items.slice(0, 4).map(esc).join(', ')
      : 'не найдено';
    return '<div class="struct-row ' + (ok ? 'ok' : 'miss') + '">' +
      '<span class="ico">' + (ok ? '✓' : '✕') + '</span>' +
      '<span>' + label + '</span>' +
      '<span class="sm">' + shown + '</span></div>';
  }

  function tile(value, label) {
    return '<div class="tile"><b>' + value + '</b><span>' + label + '</span></div>';
  }

  function audioSection(res) {
    var a = res.audio;
    if (!a) return '';
    var fillers = (a.fillerCount != null ? a.fillerCount : a.burstCount) || 0;
    var list = a.fillers || a.bursts || [];
    var mmN = list.filter(function (f) { return f.kind === 'ммм'; }).length;
    var eeN = fillers - mmN;

    var where = list.length
      ? '<p class="note">Когда звучало: ' + list.map(function (f) {
          return 'на ' + fmtTime(f.start) + ' — «' + f.kind + '», ' + f.dur + ' с';
        }).join('; ') + '.</p>'
      : '';

    return '<h3>Плавность по звуку <small>то, чего нет в тексте</small></h3>' +
      '<div class="audiogrid">' +
        tile(fillers, 'заполнителей: «эээ» ×' + eeN + ', «ммм» ×' + mmN) +
        tile(a.pauseCount, 'пауз дольше 1,5 с') +
        tile(a.longestPauseSec + ' с', 'самая долгая пауза') +
        tile(Math.round(a.talkRatio * 100) + '%', 'времени звучал голос') +
      '</div>' + where +
      '<p class="note">Заполнитель — это протяжный ровный гласный длиннее 0,3 с: спектр и громкость ' +
      'в нём не двигаются, а обычная речь пульсирует примерно четыре раза в секунду. ' +
      'Распознавание речи такие звуки обычно выбрасывает, поэтому в расшифровке их не видно. ' +
      'Учтено ' + a.unrecognizedSec + ' с речи, не превратившейся в слова.</p>';
  }

  function showReport(res, text) {
    reportEl.hidden = false;

    if (res.empty) {
      reportEl.innerHTML = '<h2>Отчёт</h2><p class="note">Текст пуст — анализировать нечего.</p>';
      return;
    }

    var partsHTML = res.parts.map(function (p) {
      var got = p.got === null ? 0 : p.got;
      var value = p.got === null ? '—' : p.got + '/' + p.max;
      return '<div class="part">' +
        '<div class="part-row">' +
          '<span>' + p.label + '</span>' +
          '<span class="pb"><i style="width:' + (got / p.max * 100) + '%"></i></span>' +
          '<span class="pv">' + value + '</span>' +
        '</div>' +
        '<div class="part-hint">' + esc(p.hint) + '</div>' +
      '</div>';
    }).join('');

    var fillersHTML = res.fillers.length
      ? chipsHTML(res.fillers)
      : '<p class="note">Не найдено — отлично.</p>';

    var softHTML = res.softFillers.length
      ? chipsHTML(res.softFillers, 'muted')
      : '<p class="note">Спорных слов не встретилось.</p>';

    var tautHTML = res.tautologies.length
      ? '<ul class="taut-list">' + res.tautologies.slice(0, 8).map(function (t) {
          return '<li><b>' + esc(t.a) + '</b> → <b>' + esc(t.b) + '</b> ' +
            '<span class="muted">' + (t.sameForm ? 'повтор слова' : 'однокоренные') +
            ', через ' + t.distance + ' сл.</span></li>';
        }).join('') + '</ul>'
      : '<p class="note">Повторов не найдено.</p>';

    var overHTML = res.overused.length
      ? chipsHTML(res.overused.map(function (o) { return { phrase: o.word, count: o.count }; }), 'muted')
      : '<p class="note">Частых слов не выделено.</p>';

    var tipsHTML = res.tips.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('');

    reportEl.innerHTML =
      '<h2>Отчёт</h2>' +
      '<div class="report-head">' +
        '<div class="score-ring" style="--pct:' + res.score + '">' +
          '<div class="score-inner"><span class="score-num">' + res.score + '</span>' +
          '<span class="score-lbl">' + grade(res.score) + '</span></div>' +
        '</div>' +
        '<div class="report-stats">' +
          '<div><b>' + res.totalWords + '</b>слов</div>' +
          '<div><b>' + res.sentences + '</b>фраз</div>' +
          '<div><b>' + res.avgSentence + '</b>слов в фразе</div>' +
          '<div><b>' + (res.wpm === null ? '—' : res.wpm) + '</b>слов в минуту</div>' +
        '</div>' +
      '</div>' +
      '<div class="parts">' + partsHTML + '</div>' +
      '<h3>Слова-паразиты <small>' + res.fillerCount + ' шт. • ' +
        (res.fillerRate * 100).toFixed(1) + '% от речи</small></h3>' +
      '<div class="chips">' + fillersHTML + '</div>' +
      '<h3>Спорные слова <small>не штрафуются, проверьте по контексту</small></h3>' +
      '<div class="chips">' + softHTML + '</div>' +
      '<h3>Повторы и тавтология <small>' + res.tautologies.length + '</small></h3>' +
      tautHTML +
      '<h3>Часто повторяющиеся слова</h3>' +
      '<div class="chips">' + overHTML + '</div>' +
      '<h3>Структура</h3>' +
      '<div class="struct-rows">' +
        structRow(res.structure.intro.length > 0, 'Вступление', res.structure.intro) +
        structRow(res.structure.transitions.length > 0, 'Связки и переходы', res.structure.transitions) +
        structRow(res.structure.conclusion.length > 0, 'Вывод', res.structure.conclusion) +
      '</div>' +
      audioSection(res) +
      '<h3>Что улучшить</h3>' +
      '<ul class="tip-list">' + tipsHTML + '</ul>' +
      '<h3>Расшифровка</h3>' +
      '<div class="transcript">' + highlight(text, res.marks) + '</div>';

    if (typeof reportEl.scrollIntoView === 'function') {
      reportEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  // ---------- Сброс ----------

  function resetAll() {
    if (recording) {
      recording = false;
      try { if (rec) rec.stop(); } catch (e) { /* уже остановлено */ }
      btnTalk.textContent = '🎤 Говорить';
      btnTalk.classList.remove('rec');
    }
    stopMeter();
    chunks = [];
    lastFinalTs = 0;
    startTs = 0;
    stopTimer();
    durationSec = parseInt(durationEl.value, 10) || 60;
    timeLeft = durationSec;
    renderTimer();
    reportEl.hidden = true;
    reportEl.innerHTML = '';
    liveEl.innerHTML = '<span class="placeholder">Здесь появится распознанный текст.</span>';
  }

  // ---------- Инициализация ----------

  initDirections();
  durationSec = parseInt(durationEl.value, 10) || 60;
  timeLeft = durationSec;
  renderTimer();

  if (!SR) {
    btnTalk.disabled = true;
    setStatus('Браузер не поддерживает распознавание речи. Используйте Chrome, Edge или Safari, либо вставьте текст вручную.', true);
  } else if (location.protocol === 'file:') {
    setStatus('Микрофон работает только на сайте с https или на localhost. Опубликуйте проект — или вставьте текст вручную.', true);
  } else {
    setStatus('Нажмите «Новая тема», затем «Говорить».');
  }

  $('btnTopic').addEventListener('click', newTopic);
  $('btnReset').addEventListener('click', function () {
    resetAll();
    setStatus('Сброшено.');
  });
  btnTalk.addEventListener('click', function () {
    if (recording) stopTalk();
    else startTalk();
  });
  durationEl.addEventListener('change', function () {
    if (recording) return;
    durationSec = parseInt(durationEl.value, 10) || 60;
    timeLeft = durationSec;
    renderTimer();
  });
  $('btnManual').addEventListener('click', function () {
    var text = $('manualText').value.trim();
    if (!text) {
      setStatus('Вставьте текст для анализа.', true);
      return;
    }
    var result = SpeechAnalyzer.analyze(text, { durationSec: null });
    setStatus('Разобран вставленный текст: ' + result.totalWords + ' слов.');
    showReport(result, text);
  });
})();
