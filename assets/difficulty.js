/* 统一难度选择器：自动注入三档按钮到 #overlay，支持点击 / ←→ 拨片切换 / localStorage 记忆。
 * 用法：在游戏的 inline <script> 之前引入本文件，然后：
 *   const Diff = MiniGameDiff.create('gameKey', {
 *     easy: {name:'轻松', ...参数}, normal: {name:'标准', ...}, hard: {name:'极限', ...}
 *   }, { onChange: cfg => {...} });
 *   之后用 Diff.cfg().xxx 读取当前档参数。
 * ←→ 仅在 #overlay 可见（未开始游戏）时切换，不干扰游戏中的方向键操作。
 */
(function (global) {
  'use strict';

  var CSS = [
    '.diff-picker{display:flex;align-items:center;gap:8px;margin:10px 0 4px;flex-wrap:wrap;justify-content:center}',
    '.diff-picker .diff-label{color:var(--muted);font-size:.9rem}',
    '.diff-btn{background:var(--bg2);color:var(--muted);border:1px solid #334155;border-radius:999px;padding:6px 16px;font-size:.9rem;cursor:pointer;transition:all .15s}',
    '.diff-btn:hover{border-color:var(--accent);color:var(--text)}',
    '.diff-btn.active{background:var(--accent);color:#04263a;border-color:var(--accent);font-weight:600}',
    '.diff-picker .diff-tip{color:var(--muted);font-size:.78rem;width:100%;text-align:center}'
  ].join('\n');

  var PICK_HTML = '<span class="diff-label">难度</span>' +
    '<button type="button" class="diff-btn" data-diff="easy">轻松</button>' +
    '<button type="button" class="diff-btn" data-diff="normal">标准</button>' +
    '<button type="button" class="diff-btn" data-diff="hard">极限</button>' +
    '<span class="diff-tip" id="mgdiff-tip"></span>';

  function injectUI() {
    if (!document.getElementById('mgdiff-css')) {
      var s = document.createElement('style');
      s.id = 'mgdiff-css';
      s.textContent = CSS;
      document.head.appendChild(s);
    }
    var overlay = document.getElementById('overlay');
    if (overlay && !document.getElementById('mgdiff-picker')) {
      var wrap = document.createElement('div');
      wrap.id = 'mgdiff-picker';
      wrap.className = 'diff-picker';
      wrap.innerHTML = PICK_HTML;
      var btn = document.getElementById('ov-btn');
      if (btn) overlay.insertBefore(wrap, btn);
      else overlay.appendChild(wrap);
    }
  }

  function create(gameKey, presets, opts) {
    opts = opts || {};
    var order = ['easy', 'normal', 'hard'].filter(function (k) { return !!presets[k]; });
    if (!order.length) order = Object.keys(presets);
    var storageKey = 'mgdiff2.' + gameKey;
    var saved = null;
    try { saved = localStorage.getItem(storageKey); } catch (e) {}
    // 默认轻松：首次进入（以及难度整体下调后的版本升级）都从最容易档开始
    var diff = presets[saved] ? saved : (presets[opts.default] ? opts.default : order[0]);

    injectUI();

    var tipEl = document.getElementById('mgdiff-tip');
    function paint() {
      var btns = document.querySelectorAll('#mgdiff-picker .diff-btn');
      for (var i = 0; i < btns.length; i++) {
        btns[i].classList.toggle('active', btns[i].getAttribute('data-diff') === diff);
      }
      if (tipEl && presets[diff]) {
        tipEl.textContent = '当前：' + presets[diff].name + ' · ' + (opts.tip || '← → 切换难度（适配拨片）');
      }
    }

    function apply(notify) {
      try { localStorage.setItem(storageKey, diff); } catch (e) {}
      paint();
      if (notify && typeof opts.onChange === 'function') opts.onChange(presets[diff], diff);
    }

    function set(d) {
      if (!presets[d] || d === diff) return;
      diff = d;
      apply(true);
    }

    function cycle(dir) {
      var i = order.indexOf(diff);
      var n = Math.max(0, Math.min(order.length - 1, i + dir));
      set(order[n]);
    }

    var btns = document.querySelectorAll('#mgdiff-picker .diff-btn');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          set(b.getAttribute('data-diff'));
        });
      })(btns[i]);
    }

    // ←→ 切换：仅当 overlay 可见（未开始游戏）时用 capture 抢先处理，避免干扰游戏操作
    document.addEventListener('keydown', function (e) {
      var overlay = document.getElementById('overlay');
      if (!overlay || overlay.classList.contains('hidden')) return;
      var ovMsg = document.getElementById('ov-msg');
      // 暂停界面（标题为"已暂停"）不切换难度，避免误触
      var ovTitle = document.getElementById('ov-title');
      if (ovTitle && ovTitle.textContent.indexOf('暂停') >= 0) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); cycle(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); cycle(1); }
    }, true);

    paint();
    if (typeof opts.onChange === 'function') opts.onChange(presets[diff], diff);

    return {
      cfg: function () { return presets[diff]; },
      current: function () { return diff; },
      set: set
    };
  }

  global.MiniGameDiff = { create: create };
})(window);
