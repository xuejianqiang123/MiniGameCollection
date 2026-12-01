/* 跨局成长引擎（MiniGameProgress）
 *
 * 零侵入接入 16 款游戏：不修改各游戏 gameOver()，监听 #overlay 从 hidden 变为可见
 * （结算瞬间）读取 HUD 已有分数，自动结算 XP / 等级 / 48 个成就，并注入反馈条。
 *
 * 存档：localStorage 'mgprogress.v1'（版本化，旧格式自动作废）
 *   { v, best:{game:num}, bestCombo:{game:num}, perGame:{game:{runs,best,zenMs}},
 *     level, xp, runs, zenMs, achievements:{id:true}, unlocked:{...} }
 * 等级：Lv1→2 需 100 XP，之后每级 +50，10 级封顶。XP = 分值/10 向上取整（至少 1）。
 *
 * 48 成就 = 12 经典 × 3（技巧单局分 / 坚持累计局数 / 探索道具种类）+ 4 音乐 × 3
 *   （初遇 / 常伴 / 沉浸时长）。道具种类直接复用 items.js 的 THEMES 与
 *   localStorage 'mgitems.telemetry.v1' 的 byKind，不重复埋点。
 *
 * 只记录本机，不联网、不上传。音乐游戏不计分、不判失败。
 */
(function (global) {
  'use strict';
  var KEY = 'mgprogress.v1', VERSION = 2, MAX_LEVEL = 10;
  var TELEMETRY_KEY = 'mgitems.telemetry.v1';

  // 各游戏主分数元素 id（从现有 HUD 读取，不改动游戏代码）
  var SCORE_EL = {
    snake: 'score', tetris: 'score', breakout: 'score', mole: 'score', plane: 'score',
    flappy: 'score', dino: 'score', pianotiles: 'score', jumpjump: 'score',
    down100: 'score', racing: 'score', simon: 'score'
  };
  var GAME_NAME = {
    snake: '贪吃蛇', tetris: '俄罗斯方块', breakout: '打砖块', mole: '打地鼠', plane: '飞机大战',
    flappy: '像素鸟', dino: '恐龙跑酷', pianotiles: '别踩白块', jumpjump: '跳一跳',
    down100: '下100层', racing: '公路飞车', simon: '记忆序列',
    zenkeys: '指弹板 Zen 琴', pickarpeggio: '拨片琶音垫', chordjam: '扫弦 Jam', echogarden: '回声花园'
  };
  var ZEN_GAMES = ['zenkeys', 'pickarpeggio', 'chordjam', 'echogarden'];
  // 技巧成就的单局分阈值：按各游戏实际分数尺度定制，轻松档不打折
  var SCORE_TARGET = {
    snake: 100, tetris: 200, breakout: 150, mole: 80, plane: 100,
    flappy: 20, dino: 150, pianotiles: 60, jumpjump: 80,
    down100: 30, racing: 200, simon: 8
  };

  // 道具 id 复用 items.js（本脚本在 items.js 之后加载），避免重复维护 36 个 id
  var GAME_ITEMS = {};
  try {
    var TH = (global.MiniGameItems && global.MiniGameItems.THEMES) || {};
    for (var g0 in TH) {
      GAME_ITEMS[g0] = TH[g0].map(function (x) { return x.id; });
    }
  } catch (e) {}
  // 兜底：大厅页未加载 items.js，图鉴展示仍需 id 列表用于文案，不影响判定
  function itemKindsUsed(game) {
    var ids = GAME_ITEMS[game] || [];
    if (!ids.length) return 0;
    var t;
    try { t = JSON.parse(localStorage.getItem(TELEMETRY_KEY) || '{}'); } catch (e) { return 0; }
    var by = t && t.byKind || {}, n = 0;
    for (var i = 0; i < ids.length; i++) if (by[ids[i]]) n++;
    return n;
  }

  // ---- 48 成就定义（顺序即图鉴展示顺序）----
  var ACHIEVEMENTS = {}, ACH_ORDER = [];
  function defAch(id, name, desc, test) {
    ACHIEVEMENTS[id] = { name: name, desc: desc, test: test, game: id.split('_')[0] };
    ACH_ORDER.push(id);
  }
  (function buildAchievements() {
    for (var game in SCORE_TARGET) {
      (function (g, target) {
        // 关键：每个成就必须限定所属游戏，否则玩一局高分游戏会误点亮全部游戏的技巧成就
        defAch(g + '_skill', GAME_NAME[g] + '·技巧', '单局达到 ' + target + ' 分',
          function (s, gm, v) { return gm === g && v >= target; });
        defAch(g + '_steady', GAME_NAME[g] + '·坚持', '累计游玩 10 局',
          function (s, gm) { return gm === g && ((s.perGame || {})[g] || {}).runs >= 10; });
        defAch(g + '_explorer', GAME_NAME[g] + '·探索', '用过该游戏 2 种专属道具',
          function (s, gm) { return gm === g && itemKindsUsed(g) >= 2; });
      })(game, SCORE_TARGET[game]);
    }
    ZEN_GAMES.forEach(function (g) {
      defAch(g + '_first', GAME_NAME[g] + '·初遇', '首次演奏',
        function (s, gm) { return gm === g && ((s.perGame || {})[g] || {}).runs >= 1; });
      defAch(g + '_steady', GAME_NAME[g] + '·常伴', '演奏 5 次',
        function (s, gm) { return gm === g && ((s.perGame || {})[g] || {}).runs >= 5; });
      defAch(g + '_zen10', GAME_NAME[g] + '·沉浸', '累计演奏 10 分钟',
        function (s, gm) { return gm === g && (((s.perGame || {})[g] || {}).zenMs || 0) >= 600000; });
    });
  })();

  function blank() {
    return { v: VERSION, best: {}, bestCombo: {}, perGame: {}, achievements: {}, unlocked: {},
      level: 1, xp: 0, runs: 0, zenMs: 0 };
  }
  // 迁移 v1：旧版技巧成就漏判游戏归属（玩一局高分点亮全部游戏的技巧成就），
  // 且旧版可把等级写到 76 级导致 xpForLevel 永远够不着、进度条卡死。
  // 策略：保留 best/runs/perGame 等真实战绩，重算等级与 XP，并清除误点亮的技巧成就。
  function migrate(o) {
    o.best = o.best || {}; o.bestCombo = o.bestCombo || {};
    o.achievements = o.achievements || {}; o.unlocked = o.unlocked || {};
    o.perGame = o.perGame || {};
    for (var g in GAME_NAME) {
      if (!o.perGame[g]) o.perGame[g] = { runs: 0, best: 0, zenMs: 0 };
      else {
        o.perGame[g].runs = o.perGame[g].runs || 0;
        o.perGame[g].best = o.perGame[g].best || 0;
        o.perGame[g].zenMs = o.perGame[g].zenMs || 0;
      }
    }
    // 等级/XP 重建：从总 XP（原 level 折算 + 原 xp）重新走正规升级曲线，封顶 10 级
    var totalXp = (Math.max(1, o.level || 1) - 1) * 100 + (o.xp || 0);
    o.level = 1; o.xp = 0;
    var guard = 0;
    while (o.level < MAX_LEVEL && totalXp >= xpForLevel(o.level) && guard++ < 100) {
      totalXp -= xpForLevel(o.level); o.level++;
    }
    o.xp = Math.min(totalXp, xpForLevel(o.level) - 1);
    // 清除误点亮的技巧成就：只保留该游戏 perGame.best 确实达标、且当前存档版本合法者
    for (var id in o.achievements) {
      if (!ACHIEVEMENTS[id]) { delete o.achievements[id]; continue; }
      if (/_skill$/.test(id)) {
        var key = id.slice(0, -6);
        var need = SCORE_TARGET[key];
        var got = (o.perGame[key] || {}).best || o.best[key] || 0;
        if (!(need != null && got >= need)) delete o.achievements[id];
      }
    }
    o.runs = o.runs || 0; o.zenMs = o.zenMs || 0;
    o.v = VERSION;
    return o;
  }
  function load() {
    try {
      var o = JSON.parse(localStorage.getItem(KEY));
      // 接受 v1 并迁移；v2 直接做防御性规整
      if (o && (o.v === VERSION || o.v === 1)) {
        o = migrate(o);
        save(o);
        return o;
      }
    } catch (e) {}
    try { localStorage.removeItem(KEY); } catch (e) {}
    var s = blank();
    for (var g2 in GAME_NAME) s.perGame[g2] = { runs: 0, best: 0, zenMs: 0 };
    save(s);
    return s;
  }
  function save(s) {
    try { s.v = VERSION; localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
  }
  function xpForLevel(lv) { return 100 + (lv - 1) * 50; }
  function applyXp(s, xp) {
    s.xp += xp;
    var gained = [];
    while (s.level < MAX_LEVEL && s.xp >= xpForLevel(s.level)) {
      s.xp -= xpForLevel(s.level); s.level++; gained.push(s.level);
    }
    if (s.level >= MAX_LEVEL) s.xp = Math.min(s.xp, xpForLevel(MAX_LEVEL));
    return gained;
  }
  function detectGame() {
    var m = /\/games\/([^/]+)\//.exec((global.location && global.location.pathname) || '');
    return m ? m[1] : '';
  }
  function num(v) {
    var n = parseInt(String(v == null ? 0 : v).replace(/[^\d-]/g, ''), 10);
    return isFinite(n) && n > 0 ? n : 0;
  }
  function perGame(game) {
    return state.perGame[game] || (state.perGame[game] = { runs: 0, best: 0, zenMs: 0 });
  }

  var state = load();
  var settledGame = '', settledAt = 0, panel = null;

  function grantAchievements(game, value) {
    var out = [];
    for (var id in ACHIEVEMENTS) {
      if (state.achievements[id]) continue;
      if (ACHIEVEMENTS[id].test(state, game, value)) {
        state.achievements[id] = true; out.push(ACHIEVEMENTS[id].name);
      }
    }
    return out;
  }

  function settle() {
    var game = detectGame();
    if (!game || !SCORE_EL[game]) return; // 大厅或音乐游戏不走分数结算
    var overlay = document.getElementById('overlay');
    if (!overlay || overlay.classList.contains('hidden')) return;
    var el = document.getElementById(SCORE_EL[game]);
    var value = el ? num(el.textContent) : 0;
    var now = Date.now();
    // 同一局只结算一次：重新显示且分数变化，或距上次结算 > 1.5s
    if (settledGame === game && now - settledAt < 1500) return;
    settledGame = game; settledAt = now;

    var prevBest = state.best[game] || 0;
    var isRecord = value > prevBest;
    if (isRecord) state.best[game] = value;
    state.runs++;
    var pg = perGame(game);
    pg.runs++;
    if (value > (pg.best || 0)) pg.best = value;
    var xp = Math.max(1, Math.ceil(value / 10));
    var levels = applyXp(state, xp);
    var ach = grantAchievements(game, value);
    save(state);
    renderPanel(game, value, prevBest, isRecord, xp, levels, ach);
  }

  function renderPanel(game, value, prevBest, isRecord, xp, levels, ach) {
    var overlay = document.getElementById('overlay');
    if (!overlay) return;
    if (panel && panel.parentNode === overlay) overlay.removeChild(panel);
    panel = document.createElement('div');
    panel.id = 'mgprogress-panel';
    panel.style.cssText = 'margin:8px auto;padding:8px 12px;max-width:420px;border:1px solid #334155;' +
      'border-radius:10px;background:#0f172a;color:#cbd5e1;font-size:.82rem;line-height:1.6;text-align:center';
    var head = '<strong style="color:#fbbf24">本局结算</strong> · ' + (GAME_NAME[game] || game);
    var line1 = '成绩 <b style="color:#f1f5f9">' + value + '</b> · 历史最佳 <b>' +
      Math.max(prevBest, value) + '</b>' + (isRecord ? ' <span style="color:#34d399">🎉 新纪录</span>' : '');
    var need = xpForLevel(state.level);
    var line2 = '本局 +' + xp + ' XP · Lv' + state.level + '（' + state.xp + '/' + need + '）';
    if (levels.length) line2 += ' <span style="color:#38bdf8">⬆ 升级到 Lv' + levels[levels.length - 1] + '</span>';
    var achCount = ACH_ORDER.filter(function (id) { return state.achievements[id]; }).length;
    var line3 = ach.length ? '🏅 点亮：' + ach.join('、') : '';
    var line4 = '<span style="opacity:.75">成就图鉴 ' + achCount + '/' + ACH_ORDER.length + '</span>';
    panel.innerHTML = head + '<br>' + line1 + '<br>' + line2 + (line3 ? '<br>' + line3 : '') + '<br>' + line4;
    var btn = document.getElementById('ov-btn');
    if (btn && btn.parentNode === overlay) overlay.insertBefore(panel, btn);
    else overlay.appendChild(panel);
  }

  // 监听 overlay 从 hidden → 可见的瞬间（MutationObserver，零侵入游戏逻辑）
  function watchOverlay() {
    var overlay = document.getElementById('overlay');
    if (!overlay || overlay.__mgProgressWatched) return;
    overlay.__mgProgressWatched = true;
    var wasHidden = overlay.classList.contains('hidden');
    var obs = new MutationObserver(function () {
      var isHidden = overlay.classList.contains('hidden');
      if (wasHidden && !isHidden) settle();
      wasHidden = isHidden;
    });
    obs.observe(overlay, { attributes: true, attributeFilter: ['class'] });
  }

  // ---- 大厅：等级进度条 + 48 成就图鉴 ----
  function renderHall() {
    var header = document.querySelector('.hall-header');
    if (!header) return;
    var old = document.getElementById('mgprogress-bar');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var need = xpForLevel(state.level);
    var pct = Math.min(100, Math.round(state.xp / need * 100));
    var achCount = ACH_ORDER.filter(function (id) { return state.achievements[id]; }).length;
    var bar = document.createElement('div');
    bar.id = 'mgprogress-bar';
    bar.style.cssText = 'margin:12px auto;padding:10px 14px;max-width:720px;border:1px solid #334155;' +
      'border-radius:12px;background:#0f172a;color:#cbd5e1;display:flex;align-items:center;gap:12px;' +
      'font-size:.84rem;flex-wrap:wrap;justify-content:center';
    bar.innerHTML = '<b style="color:#fbbf24">Lv' + state.level + '</b>' +
      '<span style="flex:1;min-width:160px;background:#1e293b;border-radius:999px;height:8px;overflow:hidden">' +
      '<span style="display:block;height:100%;width:' + pct + '%;background:linear-gradient(90deg,#38bdf8,#a78bfa)"></span></span>' +
      '<span>' + state.xp + '/' + need + ' XP</span>' +
      '<span>🏅 ' + achCount + '/' + ACH_ORDER.length + '</span>' +
      '<button id="mgachieve-btn" style="background:#334155;color:#e2e8f0;border:0;border-radius:8px;' +
      'padding:5px 10px;cursor:pointer;font-size:.8rem">成就图鉴</button>';
    header.parentNode.insertBefore(bar, header.nextSibling);
    var btn = document.getElementById('mgachieve-btn');
    if (btn) btn.addEventListener('click', openGallery);
  }

  function openGallery() {
    var box = document.getElementById('mgachieve-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'mgachieve-box';
      box.style.cssText = 'position:fixed;inset:0;z-index:400;background:rgba(2,6,23,.92);display:none;' +
        'overflow:auto;padding:32px 16px;color:#e2e8f0';
      var inner = document.createElement('div');
      inner.id = 'mgachieve-inner';
      inner.style.cssText = 'max-width:860px;margin:0 auto';
      var close = document.createElement('button');
      close.textContent = '关闭';
      close.style.cssText = 'background:#334155;color:#e2e8f0;border:0;border-radius:8px;padding:6px 14px;cursor:pointer';
      close.addEventListener('click', function () { box.style.display = 'none'; });
      inner.appendChild(close);
      var list = document.createElement('div');
      list.id = 'mgachieve-list';
      list.style.cssText = 'margin-top:16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px';
      inner.appendChild(list);
      box.appendChild(inner);
      document.body.appendChild(box);
    }
    var list2 = document.getElementById('mgachieve-list');
    var html = '';
    for (var i = 0; i < ACH_ORDER.length; i++) {
      var id = ACH_ORDER[i], a = ACHIEVEMENTS[id], got = !!state.achievements[id];
      html += '<div style="border:1px solid ' + (got ? '#34d399' : '#334155') + ';border-radius:10px;' +
        'padding:8px 10px;background:' + (got ? '#052e2b' : '#0f172a') + ';opacity:' + (got ? '1' : '.62') + '">' +
        (got ? '🏅 ' : '🔒 ') + '<b>' + a.name + '</b><br><span style="font-size:.76rem;color:#94a3b8">' + a.desc + '</span></div>';
    }
    list2.innerHTML = html;
    box.style.display = 'block';
  }

  function boot() {
    var game = detectGame();
    if (!game) { renderHall(); return; } // 大厅只渲染进度条，不监听结算
    watchOverlay();
    if (ZEN_GAMES.indexOf(game) >= 0) {
      var pg = perGame(game);
      pg.runs++; state.zenMs += 1000; // 进入一次记一次演奏；时长每分钟累加
      grantAchievements(game, 0);
      save(state);
      setInterval(function () {
        var p = perGame(game);
        p.zenMs += 1000; state.zenMs += 1000;
        grantAchievements(game, 0);
        save(state);
      }, 1000);
    }
  }
  if (typeof document !== 'undefined') {
    if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot);
  }

  global.MiniGameProgress = {
    get state() { return JSON.parse(JSON.stringify(state)); },
    get best() { return JSON.parse(JSON.stringify(state.best)); },
    get level() { return state.level; },
    get xp() { return state.xp; },
    grantXp: function (n) { var lv = applyXp(state, Math.max(0, n | 0)); save(state); return lv; },
    addZenMs: function (ms) {
      var g = detectGame();
      if (g) perGame(g).zenMs += ms;
      state.zenMs += ms; grantAchievements(detectGame(), 0); save(state);
    },
    achievements: function () { return Object.keys(state.achievements).filter(function (id) { return state.achievements[id]; }); },
    achievementList: function () {
      return ACH_ORDER.map(function (id) {
        return { id: id, name: ACHIEVEMENTS[id].name, desc: ACHIEVEMENTS[id].desc,
          game: ACHIEVEMENTS[id].game, got: !!state.achievements[id] };
      });
    },
    unlock: function (id) { state.unlocked[id] = true; save(state); },
    isUnlocked: function (id) { return !!state.unlocked[id]; },
    // 从 iframe 返回大厅时重新读盘刷新进度条（顶层文档未重载）
    refresh: function () {
      state = load();
      if (!detectGame()) renderHall();
    },
    reset: function () {
      state = blank();
      for (var g in GAME_NAME) state.perGame[g] = { runs: 0, best: 0, zenMs: 0 };
      save(state);
    }
  };
})(window);
