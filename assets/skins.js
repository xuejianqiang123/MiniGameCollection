/* 外观解锁引擎（MiniGameSkins）—— 只改视觉，不碰任何难度/判定数值
 *
 * 1) 全局主题：通过覆盖共享 CSS 变量（--accent/--accent2/--bg/--bg2）作用于 DOM，
 *    Canvas 游戏内部绘制颜色保持原样，因此不存在数值或判定回归风险。
 *    游戏若想跟着主题变色，可选调用 MiniGameSkins.color(game, key, fallback)。
 * 2) Zen 音色/音阶解锁：按等级开放 zen-audio.js 已有的 4 音色 + 3 音阶。
 *    解锁只影响「可选范围」，不改变发声逻辑、判定或时长；不打断演奏、不计分。
 *
 * 存档复用 mgprogress.v1 的 unlocked 字段（等级仍由 MiniGameProgress 持有），
 * 选中项存 localStorage 'mgskins.v1'。全部本机数据，不联网。
 */
(function (global) {
  'use strict';
  var SKIN_KEY = 'mgskins.v1';

  // 主题：变量覆盖，绝不写入难度/速度/判定参数
  var THEMES = {
    default: { name: '默认星蓝', level: 1, vars: {} },
    neon:    { name: '霓虹粉青', level: 3, vars: { '--accent': '#f472b6', '--accent2': '#22d3ee', '--bg': '#160f2e', '--bg2': '#2a1b4d' } },
    ember:   { name: '暖阳橙金', level: 5, vars: { '--accent': '#fb923c', '--accent2': '#facc15', '--bg': '#1a1208', '--bg2': '#33240f' } }
  };
  // Zen 解锁门槛（key 与 zen-audio.js 的 TIMBRES/SCALES 一致）
  var ZEN_UNLOCK = {
    timbre: { marimba: 1, bell: 2, pluck: 4, epiano: 6 },
    scale:  { majorPent: 1, minorPent: 3, hirajoshi: 5 }
  };
  // Canvas 可选取色（游戏自愿调用，不调用则维持原绘制）
  var PALETTE = {
    snake:   { body: '#34d399', food: '#fb7185' },
    tetris:  { accent: '#a78bfa' },
    breakout:{ ball: '#f8fafc' },
    dino:    { accent: '#34d399' },
    racing:  { accent: '#fb7185' }
  };

  function level() {
    var P = global.MiniGameProgress;
    return P && P.level ? P.level : 1;
  }
  function loadSelected() {
    try {
      var v = localStorage.getItem(SKIN_KEY);
      if (v && THEMES[v]) return v;
    } catch (e) {}
    return 'default';
  }
  function saveSelected(id) {
    try { localStorage.setItem(SKIN_KEY, id); } catch (e) {}
  }
  var selected = loadSelected();

  function unlockedThemes() {
    var lv = level(), out = [];
    for (var id in THEMES) if (lv >= THEMES[id].level) out.push(id);
    return out;
  }
  function isThemeUnlocked(id) {
    return !!THEMES[id] && level() >= THEMES[id].level;
  }
  function apply() {
    if (!isThemeUnlocked(selected)) { selected = 'default'; saveSelected(selected); }
    try {
      var root = document.documentElement;
      // 先清掉旧主题变量，避免切换时残留
      for (var id in THEMES) {
        var vars = THEMES[id].vars || {};
        for (var k in vars) if (root.style) root.style.removeProperty(k);
      }
      var cur = THEMES[selected] || THEMES.default;
      for (var k2 in cur.vars) if (root.style) root.style.setProperty(k2, cur.vars[k2]);
      root.setAttribute('data-mgskin', selected);
    } catch (e) {}
  }
  function select(id) {
    if (!isThemeUnlocked(id)) return false;
    selected = id; saveSelected(id); apply(); return true;
  }
  function isZenUnlocked(type, id) {
    var gate = ZEN_UNLOCK[type];
    return !!gate && (gate[id] != null) && level() >= gate[id];
  }
  function color(game, key, fallback) {
    var p = PALETTE[game];
    // 主题只做色相微调，返回的字符串仍是合法颜色；不参与任何判定
    if (selected === 'default' || !p || !(key in p)) return fallback;
    return p[key]; // 预留：未来可在 palette 上按主题做色值替换
  }

  // 大厅：外观入口（主题选择 + Zen 解锁进度）
  function renderHallEntry() {
    if (/\/games\//.test((global.location && global.location.pathname) || '')) return;
    if (document.getElementById('mgskin-btn')) return;
    var header = document.querySelector('.hall-header');
    if (!header) return;
    var bar = document.getElementById('mgprogress-bar') || header;
    var btn = document.createElement('button');
    btn.id = 'mgskin-btn';
    btn.textContent = '🎨 外观';
    btn.style.cssText = 'background:#334155;color:#e2e8f0;border:0;border-radius:8px;padding:5px 10px;cursor:pointer;font-size:.8rem';
    btn.addEventListener('click', openPanel);
    bar.appendChild(btn);
  }
  function openPanel() {
    var box = document.getElementById('mgskin-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'mgskin-box';
      box.style.cssText = 'position:fixed;inset:0;z-index:401;background:rgba(2,6,23,.94);display:none;overflow:auto;padding:32px 16px;color:#e2e8f0';
      var inner = document.createElement('div');
      inner.style.cssText = 'max-width:760px;margin:0 auto';
      var close = document.createElement('button');
      close.textContent = '关闭';
      close.style.cssText = 'background:#334155;color:#e2e8f0;border:0;border-radius:8px;padding:6px 14px;cursor:pointer';
      close.addEventListener('click', function () { box.style.display = 'none'; });
      var list = document.createElement('div');
      list.id = 'mgskin-list';
      list.style.cssText = 'margin-top:16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px';
      inner.appendChild(close); inner.appendChild(list); box.appendChild(inner);
      document.body.appendChild(box);
    }
    var lv = level(), html = '';
    html += '<div style="grid-column:1/-1;color:#94a3b8;font-size:.85rem">当前等级 Lv' + lv + ' · 换肤只改界面配色，不影响难度与判定</div>';
    for (var id in THEMES) {
      var t = THEMES[id], ok = lv >= t.level, on = id === selected;
      html += '<div style="border:1px solid ' + (on ? '#38bdf8' : '#334155') + ';border-radius:10px;padding:10px;background:#0f172a;opacity:' + (ok ? '1' : '.55') + ';cursor:' + (ok ? 'pointer' : 'not-allowed') + '"' +
        (ok ? ' data-skin="' + id + '"' : '') + '>' +
        '<b>' + t.name + '</b><br><span style="font-size:.76rem;color:#94a3b8">' +
        (ok ? (on ? '使用中' : '点击启用') : 'Lv' + t.level + ' 解锁') + '</span></div>';
    }
    var timbreTxt = [], scaleTxt = [];
    for (var tid in ZEN_UNLOCK.timbre) timbreTxt.push((lv >= ZEN_UNLOCK.timbre[tid] ? tid : '🔒' + tid + '(Lv' + ZEN_UNLOCK.timbre[tid] + ')'));
    for (var sid in ZEN_UNLOCK.scale) scaleTxt.push((lv >= ZEN_UNLOCK.scale[sid] ? sid : '🔒' + sid + '(Lv' + ZEN_UNLOCK.scale[sid] + ')'));
    html += '<div style="grid-column:1/-1;border-top:1px solid #334155;padding-top:12px;font-size:.82rem;color:#cbd5e1">' +
      '🎵 Zen 音色：' + timbreTxt.join(' / ') + '<br>🎼 Zen 音阶：' + scaleTxt.join(' / ') + '</div>';
    var list2 = document.getElementById('mgskin-list');
    list2.innerHTML = html;
    // 绑定点击（用事件委托，避免 innerHTML 丢失监听）
    list2.onclick = function (e) {
      var t = e.target.closest && e.target.closest('[data-skin]');
      if (t && select(t.getAttribute('data-skin'))) { openPanel(); renderHallEntry(); apply(); }
    };
    box.style.display = 'block';
  }

  apply();
  if (typeof document !== 'undefined') {
    if (document.body) renderHallEntry();
    else document.addEventListener('DOMContentLoaded', renderHallEntry);
  }

  global.MiniGameSkins = {
    get themes() { return THEMES; },
    get zenUnlock() { return ZEN_UNLOCK; },
    get selected() { return selected; },
    level: level, apply: apply, select: select,
    isThemeUnlocked: isThemeUnlocked, unlockedThemes: unlockedThemes,
    isZenUnlocked: isZenUnlocked, color: color,
    refresh: function () { apply(); renderHallEntry(); }
  };
})(window);
