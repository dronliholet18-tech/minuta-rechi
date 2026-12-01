(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SpeechAnalyzer = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- Словари ----------

  // Явные слова-паразиты: считаются в штраф.
  var HARD_FILLERS = [
    'ну', 'вот', 'как бы', 'типа', 'короче', 'это самое', 'значит', 'эээ', 'ммм',
    'ээ', 'мм', 'блин', 'вот так вот', 'как-то так', 'скажем так', 'так сказать',
    'собственно говоря', 'дескать', 'мол', 'ага', 'так вот', 'понимаешь', 'как его', 'э-э', 'м-м'
  ];

  // Спорные: показываются в отчёте, но не штрафуются. В половине случаев это нормальные слова.
  var SOFT_FILLERS = [
    'вообще', 'просто', 'в общем', 'на самом деле', 'в принципе', 'по сути',
    'вроде', 'буквально', 'чисто', 'допустим', 'скажем', 'как говорится', 'в целом', 'кстати'
  ];

  var INTRO_MARKERS = [
    'во-первых', 'для начала', 'начну', 'начнем', 'начнём', 'хочу сказать', 'хотелось бы',
    'на мой взгляд', 'по моему мнению', 'я считаю', 'я думаю', 'давайте', 'поговорим',
    'речь пойдет', 'речь пойдёт', 'с одной стороны'
  ];

  var TRANSITION_MARKERS = [
    'во-вторых', 'в-третьих', 'далее', 'затем', 'кроме того', 'к тому же', 'более того',
    'также', 'помимо', 'с другой стороны', 'например', 'однако', 'поэтому', 'следовательно',
    'в частности', 'при этом'
  ];

  var CONCLUSION_MARKERS = [
    'в итоге', 'в заключение', 'в завершение', 'подводя итог', 'таким образом', 'в результате',
    'напоследок', 'в конце концов', 'резюмируя', 'вывод', 'итак'
  ];

  var STOPWORDS = new Set((
    'и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ' +
    'ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если уже или ни ' +
    'быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они тут где ' +
    'есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж ' +
    'тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее ' +
    'сейчас были куда зачем всех никогда можно при наконец два об другой хоть после над больше ' +
    'тот через эти нас про всего них какая много разве три эту моя впрочем хорошо свою этой ' +
    'перед иногда лучше чуть том нельзя такой им более всегда конечно всю между'
  ).split(/\s+/));

  var ENDINGS = [
    'ениями', 'ениям', 'ениях', 'ающими', 'яющими', 'иями', 'ями', 'ами', 'ов', 'ев', 'ий', 'ый',
    'ой', 'ая', 'ое', 'ые', 'ом', 'ем', 'ах', 'ях', 'ию', 'ия', 'ью', 'ать', 'ять', 'ить', 'еть',
    'уть', 'ыть', 'тся', 'ться', 'ешь', 'ишь', 'ует', 'ает', 'ила', 'ило', 'или', 'ал', 'ил', 'ел',
    'ла', 'ло', 'ли', 'ит', 'ет', 'ут', 'ют', 'ат', 'ят', 'ся', 'сь', 'а', 'я', 'о', 'е', 'у',
    'ю', 'ы', 'и', 'й', 'ь'
  ].sort(function (a, b) { return b.length - a.length; });

  // Растянутые междометия: «ааа», «эээ», «ммм», «а-а-а».
  // Движок распознавания их чаще всего выбрасывает, но если они дошли
  // до текста — считаем наравне с прочими паразитами.
  var STRETCH_CHARS = 'аэмоуыеин';
  var STRETCH_SAME = new RegExp('^([' + STRETCH_CHARS + '])\\1{2,}$');
  var STRETCH_DASH = new RegExp('^([' + STRETCH_CHARS + '])(-\\1)+$');

  function isStretched(token) {
    if (!token) return false;
    return STRETCH_SAME.test(token) || STRETCH_DASH.test(token);
  }

  // ---------- Утилиты ----------

  function sortPhrases(list) {
    return list.slice().sort(function (a, b) { return b.split(' ').length - a.split(' ').length; });
  }

  var HARD_SORTED = sortPhrases(HARD_FILLERS);
  var SOFT_SORTED = sortPhrases(SOFT_FILLERS);
  var INTRO_SORTED = sortPhrases(INTRO_MARKERS);
  var TRANS_SORTED = sortPhrases(TRANSITION_MARKERS);
  var CONCL_SORTED = sortPhrases(CONCLUSION_MARKERS);

  function normalize(text) {
    return String(text).toLowerCase().replace(/ё/g, 'е');
  }

  function tokenize(text) {
    return normalize(text).match(/[а-яa-z0-9]+(?:-[а-яa-z0-9]+)*/g) || [];
  }

  function stem(word) {
    var w = normalize(word);
    if (w.length <= 4) return w;
    for (var i = 0; i < ENDINGS.length; i++) {
      var e = ENDINGS[i];
      if (w.length - e.length >= 4 && w.slice(-e.length) === e) {
        return w.slice(0, w.length - e.length);
      }
    }
    return w;
  }

  // Ищем фразы в потоке токенов, приоритет у длинных. Возвращает [{index, length, phrase}]
  function findPhrases(tokens, sortedPhrases) {
    var hits = [];
    var i = 0;
    while (i < tokens.length) {
      var matched = null;
      for (var p = 0; p < sortedPhrases.length; p++) {
        var parts = sortedPhrases[p].split(' ');
        if (i + parts.length > tokens.length) continue;
        var ok = true;
        for (var k = 0; k < parts.length; k++) {
          if (tokens[i + k] !== parts[k]) { ok = false; break; }
        }
        if (ok) { matched = parts; break; }
      }
      if (matched) {
        hits.push({ index: i, length: matched.length, phrase: matched.join(' ') });
        i += matched.length;
      } else {
        i++;
      }
    }
    return hits;
  }

  function splitSentences(text) {
    return String(text).split(/[.!?…]+|\n+/)
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return tokenize(s).length > 0; });
  }

  function groupCounts(hits) {
    var map = {};
    hits.forEach(function (h) {
      if (!map[h.phrase]) map[h.phrase] = { phrase: h.phrase, count: 0, firstIndex: h.index };
      map[h.phrase].count++;
    });
    return Object.keys(map).map(function (k) { return map[k]; })
      .sort(function (a, b) { return b.count - a.count; });
  }

  function markIndices(hits, set) {
    hits.forEach(function (h) {
      for (var k = 0; k < h.length; k++) set.add(h.index + k);
    });
  }

  function relativeHits(hits, totalTokens) {
    return hits.map(function (h) {
      return { phrase: h.phrase, rel: totalTokens ? h.index / totalTokens : 0 };
    });
  }

  // ---------- Основной анализ ----------

  function analyze(text, options) {
    options = options || {};
    var durationSec = (typeof options.durationSec === 'number' && options.durationSec > 0)
      ? options.durationSec : null;

    var tokens = tokenize(text);
    var totalWords = tokens.length;
    var sentences = splitSentences(text);

    var marks = { hard: new Set(), soft: new Set(), taut: new Set(), structure: new Set() };

    if (totalWords === 0) {
      return {
        empty: true, totalWords: 0, sentences: 0, durationSec: durationSec,
        marks: marks, score: null
      };
    }

    // Слова-паразиты
    var hardHits = findPhrases(tokens, HARD_SORTED);
    var softHits = findPhrases(tokens, SOFT_SORTED);
    markIndices(hardHits, marks.hard);
    markIndices(softHits, marks.soft);

    var stretchHits = [];
    tokens.forEach(function (tk, idx) {
      if (marks.hard.has(idx)) return;
      if (!isStretched(tk)) return;
      stretchHits.push({ index: idx, length: 1, phrase: tk });
    });
    stretchHits.forEach(function (h) { marks.hard.add(h.index); });
    hardHits = hardHits.concat(stretchHits);

    var hardCount = hardHits.reduce(function (s, h) { return s + h.length; }, 0);
    var softCount = softHits.reduce(function (s, h) { return s + h.length; }, 0);

    // Повторы и тавтология: одинаковые корни в пределах окна
    var WINDOW = 8;
    var stems = tokens.map(stem);
    var tautologies = [];
    for (var i = 0; i < totalWords; i++) {
      var w1 = tokens[i];
      if (STOPWORDS.has(w1) || w1.length < 4) continue;
      if (marks.hard.has(i)) continue;
      for (var j = i + 1; j < Math.min(totalWords, i + WINDOW + 1); j++) {
        var w2 = tokens[j];
        if (STOPWORDS.has(w2) || w2.length < 4) continue;
        if (marks.hard.has(j)) continue;
        if (stems[i] === stems[j] && stems[i].length >= 4) {
          tautologies.push({
            a: w1, b: w2, distance: j - i,
            sameForm: w1 === w2,
            posA: i, posB: j
          });
          marks.taut.add(i);
          marks.taut.add(j);
          break;
        }
      }
    }

    // Частотность значимых слов
    var freq = {};
    tokens.forEach(function (t, idx) {
      if (STOPWORDS.has(t) || t.length < 4) return;
      var s = stem(t);
      if (marks.hard.has(idx)) return;
      if (!freq[s]) freq[s] = { stem: s, count: 0, forms: {} };
      freq[s].count++;
      freq[s].forms[t] = (freq[s].forms[t] || 0) + 1;
    });
    var overused = Object.keys(freq).map(function (k) {
      var f = freq[k];
      var best = Object.keys(f.forms).sort(function (a, b) {
        return f.forms[b] - f.forms[a];
      })[0];
      return { word: best, count: f.count };
    }).filter(function (o) { return o.count >= 4; })
      .sort(function (a, b) { return b.count - a.count; })
      .slice(0, 8);

    // Структура
    var introHits = relativeHits(findPhrases(tokens, INTRO_SORTED), totalWords);
    var transHits = relativeHits(findPhrases(tokens, TRANS_SORTED), totalWords);
    var conclHits = relativeHits(findPhrases(tokens, CONCL_SORTED), totalWords);

    var introFound = introHits.filter(function (h) { return h.rel < 0.4; });
    var conclFound = conclHits.filter(function (h) { return h.rel > 0.55; });

    var structureScore = 0;
    if (introFound.length) structureScore += 10;
    if (transHits.length >= 2) structureScore += 10;
    else if (transHits.length === 1) structureScore += 5;
    if (conclFound.length) structureScore += 10;

    // Темп
    var wpm = durationSec ? Math.round(totalWords / (durationSec / 60)) : null;
    var pacePoints = null;
    if (wpm !== null && durationSec >= 10) {
      if (wpm >= 100 && wpm <= 160) pacePoints = 20;
      else if (wpm >= 80 && wpm < 100) pacePoints = 14;
      else if (wpm > 160 && wpm <= 190) pacePoints = 14;
      else if (wpm >= 60 && wpm < 80) pacePoints = 8;
      else if (wpm > 190 && wpm <= 220) pacePoints = 8;
      else pacePoints = 4;
    }

    // Чистота речи
    var fillerRate = hardCount / totalWords;
    var clarity = 30;
    if (fillerRate > 0.02) {
      clarity = 30 - Math.min(30, (fillerRate - 0.02) * 300);
    }
    clarity = Math.max(0, clarity);

    // Разнообразие
    var uniqueStems = Object.keys(freq).length;
    var diversity = uniqueStems / totalWords;
    var variety = 20;
    variety -= Math.min(12, tautologies.length * 3);
    variety -= Math.min(8, overused.length * 4);
    if (diversity < 0.45) variety -= 4;
    variety = Math.max(0, variety);

    var parts = [
      { key: 'clarity', label: 'Чистота речи', got: Math.round(clarity), max: 30,
        hint: 'Доля слов-паразитов: ' + (fillerRate * 100).toFixed(1) + '%' },
      { key: 'structure', label: 'Структура', got: structureScore, max: 30,
        hint: introFound.length ? 'Вступление есть' : 'Нет явного вступления' },
      { key: 'pace', label: 'Темп', got: pacePoints, max: 20,
        hint: wpm === null ? 'Не измерено' : wpm + ' слов/мин' },
      { key: 'variety', label: 'Разнообразие', got: variety, max: 20,
        hint: 'Уникальных корней: ' + uniqueStems }
    ];

    var availableParts = parts.filter(function (p) { return p.got !== null; });
    var totalGot = availableParts.reduce(function (s, p) { return s + p.got; }, 0);
    var totalMax = availableParts.reduce(function (s, p) { return s + p.max; }, 0);
    var score = totalMax ? Math.round((totalGot / totalMax) * 100) : null;

    // Советы
    var tips = [];
    if (fillerRate > 0.06) {
      tips.push('Слов-паразитов больше 6% — это много. Замените паузу на молчание: секунда тишины звучит лучше, чем «ну вот как бы».');
    } else if (fillerRate > 0.02) {
      tips.push('Паразиты заметны, но не критичны. Следите за «ну» и «вот» — они чаще всего проскакивают в начале фразы.');
    } else {
      tips.push('Речь чистая: паразитов почти нет. Так держать.');
    }
    if (!introFound.length) {
      tips.push('Добавьте вступление: одна фраза по теме — «Я хочу сказать о…». Это сразу задаёт структуру.');
    }
    if (transHits.length < 2) {
      tips.push('Используйте связки «во-первых… во-вторых…», «с другой стороны», «например». Слушателю легче следить за мыслью.');
    }
    if (!conclFound.length) {
      tips.push('Сделайте вывод в конце: «В итоге…». Без него речь обрывается, а не завершается.');
    }
    if (tautologies.length) {
      tips.push('Найдены повторы однокоренных слов — переформулируйте или замените синонимом.');
    }
    if (wpm !== null && wpm > 190) {
      tips.push('Темп выше 190 слов в минуту — слушатель не успевает. Делайте паузы между мыслями.');
    }
    if (wpm !== null && wpm < 80) {
      tips.push('Темп ниже 80 слов в минуту — речь звучит вяло. Попробуйте говорить чуть энергичнее.');
    }
    if (sentences.length && totalWords / sentences.length > 25) {
      tips.push('Средняя длина предложения больше 25 слов. Дробите длинные фразы — короткие понятнее.');
    }

    return {
      empty: false,
      totalWords: totalWords,
      uniqueWords: uniqueStems,
      sentences: sentences.length,
      avgSentence: sentences.length ? Math.round(totalWords / sentences.length) : 0,
      durationSec: durationSec,
      wpm: wpm,
      fillerCount: hardCount,
      fillerRate: fillerRate,
      softCount: softCount,
      fillers: groupCounts(hardHits),
      softFillers: groupCounts(softHits),
      tautologies: tautologies,
      overused: overused,
      structure: {
        intro: introFound.map(function (h) { return h.phrase; }),
        transitions: transHits.map(function (h) { return h.phrase; }),
        conclusion: conclFound.map(function (h) { return h.phrase; })
      },
      parts: parts,
      score: score,
      tips: tips,
      marks: marks
    };
  }

  function plural(n, one, few, many) {
    var n10 = n % 10, n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return one;
    if (n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20)) return few;
    return many;
  }

  // Добавляет к результату разбора метрики, полученные по звуку.
  // Вызывается только когда запись шла через микрофон.
  function attachAudio(result, audio) {
    if (!result || result.empty || !audio || !audio.available) return result;

    var fillers = (audio.fillerCount != null) ? audio.fillerCount : (audio.burstCount || 0);
    var list = audio.fillers || audio.bursts || [];
    var mm = list.filter(function (f) { return f.kind === 'ммм'; }).length;
    var ee = fillers - mm;
    var breakdown = [];
    if (ee > 0) breakdown.push('«эээ» ×' + ee);
    if (mm > 0) breakdown.push('«ммм» ×' + mm);

    var pausesPenalty = Math.min(8, Math.max(0, audio.pauseCount - 1) * 2);
    var burstsPenalty = Math.min(8, fillers * 1.5);
    var smooth = Math.max(0, Math.round(20 - pausesPenalty - burstsPenalty));

    var parts = result.parts.filter(function (p) { return p.key !== 'smooth'; });
    parts.push({
      key: 'smooth', label: 'Плавность', got: smooth, max: 20,
      hint: fillers + ' ' + plural(fillers, 'заполнитель', 'заполнителя', 'заполнителей') +
            (breakdown.length ? ' (' + breakdown.join(', ') + ')' : '') +
            ', ' + audio.pauseCount + ' ' + plural(audio.pauseCount, 'пауза', 'паузы', 'пауз')
    });

    var avail = parts.filter(function (p) { return p.got !== null; });
    var got = avail.reduce(function (sum, p) { return sum + p.got; }, 0);
    var max = avail.reduce(function (sum, p) { return sum + p.max; }, 0);

    result.parts = parts;
    result.score = max ? Math.round(got / max * 100) : null;
    result.audio = audio;

    var tips = [];
    if (fillers > 0) {
      var ex = fillers === 1
        ? ' По звуку слышно одно протяжное «' + ((audio.fillers || [])[0] || { kind: 'эээ' }).kind + '» — это и есть заполнитель.'
        : ' По звуку слышно ' + fillers + ' ' + plural(fillers, 'протяжный звук', 'протяжных звука', 'протяжных звуков') + ' на месте паузы: ' + breakdown.join(', ') + '.';
      tips.push('Заполнители слышны, даже когда распознавание речи их не записывает.' + ex +
        ' Держите пустую секунду вместо звука — слушателю это читается как уверенность.');
    }
    if (audio.pauseCount >= 2) {
      tips.push('Пауз дольше 1,5 с: ' + audio.pauseCount + ', самая долгая — ' +
        audio.longestPauseSec + ' с. Похоже на потерю мысли. Держите в голове заготовленный переход к следующей части.');
    }
    if (audio.talkRatio < 0.5) {
      tips.push('Голос звучал меньше половины времени: ' +
        Math.round(audio.talkRatio * 100) + '%. Остальное ушло в тишину — говорите плотнее.');
    }
    if (fillers === 0 && audio.pauseCount <= 1) {
      tips.push('Плавность в порядке: почти без заполнителей и зависаний.');
    }

    result.tips = tips.concat(result.tips);
    return result;
  }

  return {
    analyze: analyze, attachAudio: attachAudio, isStretched: isStretched,
    tokenize: tokenize, stem: stem, splitSentences: splitSentences
  };
}));
