(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var logEl = null;

  function ts() {
    var d = new Date();
    return [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(function (n) { return String(n).padStart(2, '0'); }).join(':');
  }

  function log(msg, kind) {
    if (!logEl) logEl = $('diagLog');
    if (!logEl) return;
    if (logEl.firstChild && logEl.firstChild.className === 'dline d-muted') logEl.innerHTML = '';
    var line = document.createElement('div');
    line.className = 'dline' + (kind ? ' d-' + kind : '');
    line.textContent = ts() + '  ' + msg;
    logEl.appendChild(line);
    while (logEl.children.length > 200) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function browserName() {
    var ua = navigator.userAgent;
    if (/YaBrowser/i.test(ua)) return 'Яндекс.Браузер';
    if (/Edg\//i.test(ua)) return 'Edge';
    if (/OPR\//i.test(ua)) return 'Opera';
    if (/Firefox\//i.test(ua)) return 'Firefox';
    if (/CriOS/i.test(ua)) return 'Chrome на iOS';
    if (/FxiOS/i.test(ua)) return 'Firefox на iOS';
    if (/Chrome\//i.test(ua)) return 'Chrome';
    if (/Safari/i.test(ua)) return 'Safari';
    return 'неизвестный';
  }

  function row(label, value, state) {
    var cls = state === true ? ' ok' : (state === false ? ' bad' : '');
    return '<div class="drow"><span>' + label + '</span><b class="' + cls.trim() + '">' +
      String(value) + '</b></div>';
  }

  function buildEnv() {
    var box = $('diagEnv');
    if (!box) return;

    var hasSR = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    var engine = window.SpeechRecognition ? 'SpeechRecognition'
      : (window.webkitSpeechRecognition ? 'webkitSpeechRecognition' : 'нет');
    var hasGUM = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

    box.innerHTML =
      row('Протокол', location.protocol, location.protocol === 'https:') +
      row('Защищённый контекст', window.isSecureContext ? 'да' : 'нет', !!window.isSecureContext) +
      row('Браузер', browserName()) +
      row('API распознавания', engine, hasSR) +
      row('Доступ к микрофону', hasGUM ? 'есть' : 'нет', hasGUM) +
      row('Сеть', navigator.onLine ? 'онлайн' : 'офлайн', navigator.onLine);

    if (navigator.permissions && navigator.permissions.query) {
      try {
        navigator.permissions.query({ name: 'microphone' }).then(function (st) {
          var label = { granted: 'разрешён', denied: 'запрещён', prompt: 'не спрашивали' }[st.state] || st.state;
          box.insertAdjacentHTML('beforeend',
            row('Разрешение на микрофон', label, st.state === 'granted' ? true : (st.state === 'denied' ? false : null)));
          st.onchange = function () { buildEnv(); };
        }).catch(function () { /* не поддерживается */ });
      } catch (e) { /* не поддерживается */ }
    }

    log('окружение: ' + browserName() + ', API: ' + engine + ', https: ' + (location.protocol === 'https:'), hasSR ? null : 'err');
  }

  var micStream = null, micCtx = null, micRaf = null;

  function stopMic() {
    if (micRaf) cancelAnimationFrame(micRaf);
    micRaf = null;
    if (micStream) micStream.getTracks().forEach(function (t) { t.stop(); });
    micStream = null;
    if (micCtx) { try { micCtx.close(); } catch (e) {} }
    micCtx = null;
    var lvl = $('micLevel');
    if (lvl) lvl.style.width = '0%';
  }

  function micTest() {
    var lvl = $('micLevel');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      log('микрофон: API недоступен', 'err');
      return;
    }
    stopMic();
    log('микрофон: запрашиваю доступ…');

    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      micStream = stream;
      log('микрофон: доступ получен — говорите что-нибудь', 'ok');

      var Ctx = window.AudioContext || window.webkitAudioContext;
      micCtx = new Ctx();
      var src = micCtx.createMediaStreamSource(stream);
      var analyser = micCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);

      var data = new Uint8Array(analyser.frequencyBinCount);
      var peak = 0;

      (function loop() {
        analyser.getByteTimeDomainData(data);
        var max = 0;
        for (var i = 0; i < data.length; i++) {
          var v = Math.abs(data[i] - 128);
          if (v > max) max = v;
        }
        var pct = Math.min(100, (max / 128) * 220);
        if (pct > peak) peak = pct;
        if (lvl) lvl.style.width = pct.toFixed(1) + '%';
        micRaf = requestAnimationFrame(loop);
      })();

      setTimeout(function () {
        log('микрофон: пиковый уровень ' + Math.round(peak) + '%' +
          (peak < 3 ? ' — сигнала почти нет, проверьте микрофон' : ''), peak < 3 ? 'err' : 'ok');
        stopMic();
      }, 6000);
    }).catch(function (err) {
      var name = err && err.name ? err.name : String(err);
      var text = name === 'NotAllowedError' ? 'доступ запрещён — разрешите микрофон в настройках сайта'
        : name === 'NotFoundError' ? 'микрофон не найден'
        : name;
      log('микрофон: ' + text, 'err');
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    logEl = $('diagLog');
    buildEnv();
    var mt = $('btnMicTest');
    if (mt) mt.addEventListener('click', micTest);
    var cl = $('btnDiagClear');
    if (cl) cl.addEventListener('click', function () {
      if (logEl) logEl.innerHTML = '<div class="dline d-muted">журнал очищен</div>';
    });
  });

  window.Diag = { log: log, buildEnv: buildEnv, micTest: micTest };
})();
