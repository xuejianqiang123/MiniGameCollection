/* 放松音乐玩法共享 UI（MiniGameZenUI）
 * 提供：BLE 状态条（已连接/未校准/授权将到期）、校准引导、无失败提示、
 *       音色/音阶/偏移设置、发声与时长统计。零判定零失败，只记录正向指标。
 *
 * 用法：
 *   const UI = MiniGameZenUI.create({ title:'🎹 指弹板 Zen 琴', Zen, mode:'free' });
 *   UI.bindNote(fn);       // 每次发声调用一次，fn(midi)
 *   UI.stats();            // {notes, seconds, chords}
 *   UI.setHint('按任意键开始');
 */
(function (global) {
  'use strict';
  function create(opts) {
    opts = opts || {};
    var Zen = opts.Zen;
    var doc = global.document;
    var notes = 0, chords = 0, startAt = 0, hintTimer = null;
    var st = { timbre: 'marimba', scale: 'majorPent', offset: 0 };

    function el(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    function injectCss() {
      if (doc.getElementById('mgzen-css')) return;
      var st = doc.createElement('style');
      st.id = 'mgzen-css';
      st.textContent =
        '.zen-wrap{max-width:960px;margin:0 auto;padding:16px 12px 40px}' +
        '.zen-bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:#0f172a;border:1px solid #334155;' +
        'border-radius:12px;padding:10px 14px;margin-bottom:12px;font-size:.86rem;color:#cbd5e1}' +
        '.zen-bar .z-dot{width:10px;height:10px;border-radius:50%;background:#f59e0b;flex:0 0 auto}' +
        '.zen-bar .z-dot.on{background:#34d399;box-shadow:0 0 8px #34d399}' +
        '.zen-bar .z-title{font-weight:700;color:#f1f5f9;font-size:1rem}' +
        '.zen-bar .z-stat{margin-left:auto;color:#94a3b8}' +
        '.zen-bar select,.zen-bar input{background:#1e293b;color:#e2e8f0;border:1px solid #334155;' +
        'border-radius:8px;padding:4px 8px;font-size:.82rem}' +
        '.zen-bar label{color:#94a3b8;display:inline-flex;align-items:center;gap:4px}' +
        '.zen-msg{text-align:center;min-height:1.6em;color:#fbbf24;font-size:.95rem;margin:6px 0}' +
        '.zen-stage{background:linear-gradient(160deg,#0b1120,#131e33);border:1px solid #334155;' +
        'border-radius:18px;padding:18px;min-height:360px;position:relative;overflow:hidden}' +
        '.zen-tip{color:#64748b;font-size:.8rem;text-align:center;margin-top:10px;line-height:1.6}' +
        '.zen-key{display:flex;align-items:center;justify-content:center;border-radius:10px;' +
        'background:#1e293b;border:1px solid #334155;color:#cbd5e1;user-select:none;cursor:pointer;' +
        'font-size:1.05rem;transition:background .12s,transform .12s}' +
        '.zen-key.lit{background:#0ea5e9;color:#04263a;transform:scale(1.06);box-shadow:0 0 18px rgba(56,189,248,.6)}' +
        '@media(max-width:1239px){.zen-wrap{padding-left:8px;padding-right:8px}}';
      (doc.head || doc.documentElement).appendChild(st);
    }
    function mount() {
      injectCss();
      var old = doc.getElementById('mgzen-root');
      if (old) old.parentNode.removeChild(old);
      var root = el('div', 'zen-wrap'); root.id = 'mgzen-root';
      var page = doc.querySelector('.game-page') || doc.body;
      // 排在标题/HUD/操作说明之后，避免面板跑到页头上方
      page.appendChild(root);

      var bar = el('div', 'zen-bar');
      var dot = el('span', 'z-dot'); dot.id = 'zenDot';
      var title = el('span', 'z-title', opts.title || '🎵 放松音乐');
      var stat = el('span', 'z-stat', '发声 0 · 0s'); stat.id = 'zenStat';
      bar.appendChild(dot); bar.appendChild(title);

      var tl = el('label', null, '音色');
      var ts = el('select'); ts.id = 'zenTimbre';
      Object.keys(Zen.timbres).forEach(function (k) {
        var o = el('option', null, Zen.timbres[k].name); o.value = k; ts.appendChild(o);
      });
      ts.value = Zen.state.timbre; st.timbre = ts.value;
      ts.addEventListener('change', function () { Zen.setTimbre(ts.value); st.timbre = ts.value; });
      tl.appendChild(ts); bar.appendChild(tl);

      var sl = el('label', null, '音阶');
      var ss = el('select'); ss.id = 'zenScale';
      Object.keys(Zen.scales).forEach(function (k) {
        var o = el('option', null, Zen.scales[k].name); o.value = k; ss.appendChild(o);
      });
      ss.value = Zen.state.scale; st.scale = ss.value;
      ss.addEventListener('change', function () { Zen.setScale(ss.value); st.scale = ss.value; });
      sl.appendChild(ss); bar.appendChild(sl);

      var ol = el('label', null, '延迟(ms)');
      var oi = el('input'); oi.type = 'number'; oi.id = 'zenOffset';
      oi.value = Zen.state.offsetMs; oi.min = -200; oi.max = 200; oi.step = 10; oi.style.width = '66px';
      oi.addEventListener('change', function () { Zen.setOffset(oi.value); st.offset = Zen.state.offsetMs; });
      ol.appendChild(oi); bar.appendChild(ol);
      bar.appendChild(stat);
      root.appendChild(bar);

      var msg = el('div', 'zen-msg', '点下方「开始演奏」唤醒声音，再用指弹板 / 拨片 / 键盘自由弹');
      msg.id = 'zenMsg'; root.appendChild(msg);

      var stage = el('div', 'zen-stage'); stage.id = 'zenStage'; root.appendChild(stage);
      var tip = el('div', 'zen-tip', opts.tip || '没有对错、没有失败、没有倒计时。想停就停，音乐永远继续。');
      root.appendChild(tip);
      opts.stage = stage;
      return { root: root, bar: bar, msg: msg, stage: stage, dot: dot, stat: stat };
    }
    var dom = mount();
    startAt = Date.now();

    function setHint(text, ms) {
      dom.msg.textContent = text;
      clearTimeout(hintTimer);
      if (ms) hintTimer = setTimeout(function () { dom.msg.textContent = '自由弹奏中…'; }, ms);
    }
    function noteDone(midi, isChord) {
      notes++;
      if (isChord) chords++;
      var s = Math.round((Date.now() - startAt) / 1000);
      dom.stat.textContent = '发声 ' + notes + ' · ' + s + 's' + (chords ? ' · 和弦 ' + chords : '');
      setHint('♪ ' + Zen.midiName(midi) + (isChord ? ' · 和弦' : ''), 900);
    }
    function updateBle() {
      var B = global.MiniGameBLE;
      var on = !!(B && B.connected);
      dom.dot.classList.toggle('on', on);
      var text = on ? '已连接 · ' + (B.deviceName || '设备') : '未连接 BLE（键盘也能玩）';
      var m = B && B.musicInfo;
      if (m && m.bpm != null && m.bpm > 0) text += ' · BPM ' + m.bpm;
      dom.dot.title = text;
      dom.bar.setAttribute('data-ble', text);
      // 授权到期提示由 ble.js 侧栏负责，这里只补一行弱提醒
      var old = doc.getElementById('zenAuthTip');
      if (old) old.parentNode.removeChild(old);
      if (!on) {
        var t = el('span', 'z-stat', text); t.id = 'zenAuthTip'; t.style.marginLeft = '8px';
        dom.bar.insertBefore(t, dom.stat);
      }
    }
    var bleTimer = setInterval(updateBle, 1000);
    updateBle();

    return {
      dom: dom,
      stage: dom.stage,
      noteDone: noteDone,
      setHint: setHint,
      stats: function () { return { notes: notes, chords: chords, seconds: Math.round((Date.now() - startAt) / 1000) }; },
      destroy: function () { clearInterval(bleTimer); clearTimeout(hintTimer); }
    };
  }
  global.MiniGameZenUI = { create: create };
})(window);
