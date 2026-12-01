/* 统一难度选择器：自动注入三档按钮到 #overlay，支持点击 / ←→ 拨片切换 / localStorage 记忆。
 * 用法：在游戏的 inline <script> 之前引入本文件，然后：
 *   const Diff = MiniGameDiff.create('gameKey', {
 *     easy: {name:'轻松', ...参数}, normal: {name:'标准', ...}, hard: {name:'极限', ...}
 *   }, { onChange: cfg => {...} });
 *   之后用 Diff.cfg().xxx 读取当前档参数。
 * ←→ 仅在 #overlay 可见（未开始游戏）时切换，不干扰游戏中的方向键操作。
 * 默认轻松；存档带版本号，旧格式（可能残留 normal）自动作废。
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

  // 存档版本：旧版把裸字符串（可能是 normal）直接写进 localStorage，
  // 导致用户明明没选过、却每次打开都显示标准。旧格式一律作废，回到轻松。
  var STORE_VERSION = 2;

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

  // 读取带版本号的难度；旧格式（裸字符串）或外版本号都视为过期，清理后回默认轻松
  function readSaved(key) {
    var raw = null;
    try { raw = localStorage.getItem(key); } catch (e) { return null; }
    if (!raw) return null;
    try {
      var o = JSON.parse(raw);
      if (o && o.v === STORE_VERSION) return o.d;
    } catch (e) { /* 旧格式不是 JSON */ }
    try { localStorage.removeItem(key); } catch (e) {}
    return null;
  }

  function writeSaved(key, d) {
    try { localStorage.setItem(key, JSON.stringify({v: STORE_VERSION, d: d})); } catch (e) {}
  }

  // 机制档位：声明性功能开关，只描述「提示/信息强度」，不触碰速度/判定数值。
  // 游戏可选择读取 Diff.cfg().features，未读取时行为与改动前完全一致。
  var FEATURES_BY_DIFF = {
    easy:   { hint: 'full',   preview: 3, gentleWindow: true,  rhythm: true },
    normal: { hint: 'normal', preview: 2, gentleWindow: false, rhythm: true },
    hard:   { hint: 'off',    preview: 1, gentleWindow: false, rhythm: false }
  };
  function withFeatures(p, key) {
    if (!p) return p;
    var base = FEATURES_BY_DIFF[key] || FEATURES_BY_DIFF.normal;
    var f = {};
    for (var k in base) f[k] = base[k];
    if (p.features) for (var k2 in p.features) f[k2] = p.features[k2]; // 预设可覆盖
    var out = {};
    for (var k3 in p) out[k3] = p[k3];
    out.features = f; // 不修改原预设对象
    return out;
  }

  function create(gameKey, presets, opts) {
    opts = opts || {};
    // 为每档注入 features（纯增量，不改动既有数值字段）
    for (var pk in presets) presets[pk] = withFeatures(presets[pk], pk);
    var order = ['easy', 'normal', 'hard'].filter(function (k) { return !!presets[k]; });
    if (!order.length) order = Object.keys(presets);
    var storageKey = 'mgdiff2.' + gameKey;
    var saved = readSaved(storageKey);
    // 默认轻松：无有效存档时永远先选 easy，不依赖对象键顺序或历史存档
    var defaultKey = presets[opts.default] ? opts.default : (presets.easy ? 'easy' : order[0]);
    var diff = presets[saved] ? saved : defaultKey;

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
      writeSaved(storageKey, diff);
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
    // 去抖：切难度后立刻开局时，同一方向键的按下可能跨越 overlay 隐藏边界；
    // 记录切档时按住的方向键，必须先收到它的 keyup 才允许游戏消费，避免"开局瞬间误移动"。
    var switchingKeys = {};
    document.addEventListener('keydown', function (e) {
      var overlay = document.getElementById('overlay');
      if (!overlay || overlay.classList.contains('hidden')) {
        // 刚开局：吞掉仍按住的切档方向键（keyup 到达后才解除）
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && switchingKeys[e.key]) {
          e.preventDefault(); e.stopImmediatePropagation();
        }
        return;
      }
      // 暂停界面（标题为"已暂停"）不切换难度，避免误触
      var ovTitle = document.getElementById('ov-title');
      if (ovTitle && ovTitle.textContent.indexOf('暂停') >= 0) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); e.stopImmediatePropagation();
        switchingKeys[e.key] = true;
        cycle(e.key === 'ArrowLeft' ? -1 : 1);
      }
    }, true);
    document.addEventListener('keyup', function (e) {
      if (switchingKeys[e.key]) delete switchingKeys[e.key];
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
