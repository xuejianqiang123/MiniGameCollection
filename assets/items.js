/* 共享道具引擎：每款游戏 3 个专属道具（主题动作 / 信息提示 / 结构性救场）。
 *
 * Canvas 游戏：
 *   const Items = MiniGameItems.create(cv, {W, H, game: 'breakout'});
 *   score += Items.onScore(points, x, y);              // 结算并按里程碑/概率掉落
 *   const u = Items.update({x, y, w, h});               // 每帧：掉落 + 碰撞拾取
 *   if (Items.effect('laser') > 0 && key === 'ArrowUp') Items.take('laser');
 *   Items.draw(ctx);
 *
 * DOM 游戏（打地鼠/记忆序列）：里程碑用 grant 授予，不生成实体道具
 *   Items.grant('sedative'); Items.update(null);
 *
 * 道具统一为「限时就绪」：拾取后倒计时内，在对应判定点调用 take(id) 才生效并消耗；
 * 这样 HUD 与右侧面板显示的数字就是真实可用数量，不会名实不符。
 * 右侧面板自动挂载；宽屏常驻右侧，窄屏收成右下角"道具"按钮。opts.guide=false 可关闭。
 * 总开关存 localStorage 'mgitems.v1'。
 */
(function (global) {
  'use strict';

  // 每款游戏 3 个专属道具：不复用通用五件套，名称、颜色、说明都与真实效果一致
  var THEMES = {
    snake: [
      {id:'molt',  name:'蜕皮冲刺', color:'#34d399', ms:6000,  desc:'下一次撞墙或自撞时自动蜕皮：缩短 2 节、穿过一次并短暂加速'},
      {id:'bait',  name:'诱饵果',   color:'#fbbf24', ms:8000,  desc:'食物变成金色诱饵，吃到 +30 分并短暂提速'},
      {id:'night', name:'夜视鳞片', color:'#38bdf8', ms:8000,  desc:'高亮危险格并画出未来两步路径，纯提示不减速'}
    ],
    tetris: [
      {id:'magazine', name:'延伸弹匣', color:'#a78bfa', ms:8000,  desc:'显示接下来 3 个方块，提前规划落点'},
      {id:'ghost',    name:'定位幽灵', color:'#38bdf8', ms:5000,  desc:'幽灵落点按堆叠着色：绿可消行 / 蓝安全 / 红危险'},
      {id:'tcharge',  name:'T 型充能', color:'#fb7185', ms:15000, desc:'下一次消 2 行及以上时额外清除一行'}
    ],
    breakout: [
      {id:'sticky', name:'黏球发射', color:'#38bdf8', ms:6000, desc:'下一次接球后球黏在挡板上，按 ↑ 选择角度发射'},
      {id:'multi',  name:'分裂球',   color:'#a78bfa', ms:6000, desc:'下一次接球后分裂为 3 颗球；期间不再掉落道具'},
      {id:'laser',  name:'激光挡板', color:'#fb7185', ms:5000, desc:'按 ↑ 发射激光直接打砖，消耗一格能量'}
    ],
    dino: [
      {id:'spring',  name:'弹簧鞋', color:'#34d399', ms:8000,  desc:'跳得更高、滞空更久，落地不打断节奏'},
      {id:'whistle', name:'骨哨',   color:'#fbbf24', ms:12000, desc:'接近障碍时自动吹散最近一个并 +5 里程'},
      {id:'glide',   name:'翼装',   color:'#a78bfa', ms:8000,  desc:'按住 ↑ 滑翔 1.5 秒，松开恢复重力'}
    ],
    racing: [
      {id:'nitro',  name:'氮气推进', color:'#fb7185', ms:3000,  desc:'车速 +40%，撞到的来车直接碎裂（仍会扣命）'},
      {id:'spikes', name:'钉刺布雷', color:'#38bdf8', ms:10000, desc:'自动在身后布置 3 枚钉刺，命中来车使其减速'},
      {id:'radar',  name:'车道雷达', color:'#fbbf24', ms:6000,  desc:'在顶部预警未来两波来车的车道'}
    ],
    flappy: [
      {id:'feather',  name:'羽毛缓冲', color:'#f8fafc', ms:15000, desc:'下一次擦碰不死：上推 20px 并清除该管道判定'},
      {id:'tailwind', name:'顺风',     color:'#38bdf8', ms:5000,  desc:'重力减弱 20%，点击上升更平滑'},
      {id:'beatline', name:'节拍线',   color:'#fbbf24', ms:8000,  desc:'在管道缺口中心显示辅助虚线'}
    ],
    down100: [
      {id:'boots',  name:'回弹靴', color:'#a78bfa', ms:12000, desc:'下一次落地自动向上弹一次，躲开连续尖刺'},
      {id:'light',  name:'探照灯', color:'#fbbf24', ms:6000,  desc:'高亮下方尖刺与传送带，安全平台描绿光'},
      {id:'hammer', name:'碎石锤', color:'#fb7185', ms:12000, desc:'自动砸碎上方最近一块尖刺平台'}
    ],
    plane: [
      {id:'focus',   name:'集火激光', color:'#fb7185', ms:4000,  desc:'按住 ↑ 发射穿透激光，共 4 格能量'},
      {id:'wingman', name:'僚机',     color:'#38bdf8', ms:6000,  desc:'出现自动射击的僚机，被击落不扣玩家命'},
      {id:'emp',     name:'电磁脉冲', color:'#a78bfa', ms:12000, desc:'受击时自动清除全屏子弹并对敌机造成 1 点伤害'}
    ],
    pianotiles: [
      {id:'metro', name:'节拍器',   color:'#fbbf24', ms:8000,  desc:'判定线出现脉冲圈，辅助掌握节拍'},
      {id:'soft',  name:'柔化判定', color:'#34d399', ms:5000,  desc:'判定窗口放宽 20%'},
      {id:'charm', name:'连击护符', color:'#a78bfa', ms:15000, desc:'下一次漏点保住连击，但本次不得分'}
    ],
    jumpjump: [
      {id:'ruler',      name:'测量尺',   color:'#38bdf8', ms:8000,  desc:'显示预测落点，随蓄力实时移动'},
      {id:'balance',    name:'重心训练', color:'#34d399', ms:5000,  desc:'中心判定容差翻倍，更容易 Perfect'},
      {id:'springbase', name:'弹簧底座', color:'#fb7185', ms:12000, desc:'跳空时原地重跳，不推进下一块'}
    ],
    mole: [
      {id:'doublehammer', name:'双倍锤',   color:'#fbbf24', ms:5000, desc:'敲击同时命中相邻最多 2 个洞'},
      {id:'sniff',        name:'金鼠嗅探', color:'#38bdf8', ms:6000, desc:'金鼠发光且停留时间延长'},
      {id:'sedative',     name:'镇静剂',   color:'#a78bfa', ms:3000, desc:'不出炸弹，已出炸弹敲打不扣分'}
    ],
    simon: [
      {id:'replay', name:'重播',     color:'#38bdf8', ms:15000, desc:'按 R 重播当前完整序列，不增加长度'},
      {id:'group',  name:'分组标记', color:'#fbbf24', ms:6000,  desc:'播放时按 2-3 个一组加分隔提示'},
      {id:'slow',   name:'慢放',     color:'#a78bfa', ms:10000, desc:'下一次播放以 0.6 倍速进行'}
    ]
  };
  var STORAGE_KEY = 'mgitems.v1';
  var TELEMETRY_KEY = 'mgitems.telemetry.v1'; // 仅本机统计，不上传
  function loadTelemetry() {
    try { var o = JSON.parse(localStorage.getItem(TELEMETRY_KEY)); if (o && typeof o === 'object') return o; } catch (e) {}
    return { picked: 0, taken: 0, byKind: {} };
  }
  function record(which, id) {
    try {
      var t = loadTelemetry();
      t[which] = (t[which] || 0) + 1;
      if (id) { t.byKind = t.byKind || {}; t.byKind[id] = (t.byKind[id] || 0) + 1; }
      localStorage.setItem(TELEMETRY_KEY, JSON.stringify(t));
    } catch (e) {}
  }
  var DROP_RATE = 0.09, DROP_COOLDOWN = 2600, DROP_LIFE = 7000, MAGNET_RANGE = 110;
  var FALLBACK = [{id:'bait', name:'奖励', color:'#fbbf24', ms:6000, desc:'得分奖励'}];

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function detectGame() {
    var path = (global.location && global.location.pathname) || '';
    var m = path.match(/\/games\/([^/]+)\//);
    return m ? m[1] : '';
  }

  // 右侧讲解面板样式：宽屏常驻右侧；窄屏收成右下角"道具"按钮，点开才覆盖画面
  function installGuideCss() {
    if (!global.document || global.document.getElementById('mg-itemguide-css')) return;
    var st = global.document.createElement('style');
    st.id = 'mg-itemguide-css';
    st.textContent =
      '#mg-itemguide{position:fixed;right:18px;top:84px;width:232px;z-index:60;' +
      'background:rgba(15,23,42,.95);border:1px solid #334155;border-radius:14px;' +
      'padding:12px;color:#e2e8f0;font-size:12px;line-height:1.45;' +
      'box-shadow:0 14px 36px rgba(0,0,0,.35);backdrop-filter:blur(6px)}' +
      '#mg-itemguide .ig-head{display:flex;justify-content:space-between;align-items:center;gap:8px;' +
      'font-weight:700;font-size:.86rem;margin-bottom:8px;color:#f1f5f9}' +
      '#mg-itemguide .ig-summary{font-size:.7rem;font-weight:400;color:#fbbf24;white-space:nowrap}' +
      '#mg-itemguide .ig-row{display:grid;grid-template-columns:9px 1fr auto;gap:4px 6px;' +
      'align-items:center;padding:6px 0;border-bottom:1px solid #1e293b}' +
      '#mg-itemguide .ig-row:last-of-type{border-bottom:none}' +
      '#mg-itemguide .ig-dot{width:9px;height:9px;border-radius:50%}' +
      '#mg-itemguide .ig-name{font-weight:600;color:#e2e8f0}' +
      '#mg-itemguide .ig-count{font-size:.72rem;color:#fbbf24}' +
      '#mg-itemguide .ig-desc{grid-column:2 / 4;color:#94a3b8;font-size:.7rem}' +
      '#mg-itemguide .ig-foot{margin-top:8px;color:#64748b;font-size:.68rem;text-align:center}' +
      '#mg-itemguide-toggle{display:none;position:fixed;right:12px;bottom:14px;z-index:61;' +
      'background:#38bdf8;color:#04263a;border:none;border-radius:999px;padding:9px 15px;' +
      'font-weight:700;font-size:.82rem;cursor:pointer;box-shadow:0 8px 20px rgba(56,189,248,.35)}' +
      '@media (max-width:1239px){#mg-itemguide{top:auto;bottom:64px;right:12px;width:262px;' +
      'max-height:72vh;overflow:auto;display:none}#mg-itemguide.open{display:block}' +
      '#mg-itemguide-toggle{display:block}}';
    var host = global.document.head || global.document.documentElement || global.document.body;
    if (host) host.appendChild(st);
  }

  function create(canvas, opts) {
    opts = opts || {};
    var W = opts.W || (canvas && canvas.width) || 480;
    var H = opts.H || (canvas && canvas.height) || 640;
    var game = opts.game || detectGame();
    var KINDS = THEMES[game] || FALLBACK;
    var enabled = true;
    try { enabled = localStorage.getItem(STORAGE_KEY) !== 'off'; } catch (e) {}

    var dropRate = DROP_RATE, dropLife = DROP_LIFE;
    var drops = [], buffs = {};
    var lastDrop = 0, combo = 0, lastScore = 0;
    var hud = null, hudTimer = null;
    var guidePanel = null, guideRows = [], guideSummary = null;

    function info(id) {
      for (var i = 0; i < KINDS.length; i++) if (KINDS[i].id === id) return KINDS[i];
      return KINDS[0];
    }
    function nameOf(id) { return info(id).name; }
    function effect(id) {
      var left = (buffs[id] || 0) - Date.now();
      return left > 0 ? left : 0;
    }
    function count(id) { return effect(id) > 0 ? 1 : 0; }
    // 在关键判定点消费：返回 true 表示本次就绪的道具被用掉
    function take(id) {
      if (!enabled || !effect(id)) return false;
      buffs[id] = 0; record('taken', id); renderHud(); return true;
    }
    // 里程/距离类游戏不再有通用双倍分；保留接口返回 1 以防旧调用
    function multiplier() { return 1; }

    function installHud() {
      if (hud || !global.document) return;
      hud = global.document.createElement('div');
      hud.id = 'mgitems-hud';
      hud.style.cssText = 'display:flex;gap:6px;justify-content:center;flex-wrap:wrap;min-height:26px;margin:6px 0;font-size:.9rem;color:#e2e8f0';
      var host = (canvas && canvas.parentNode) || global.document.querySelector('.game-page') || global.document.body;
      if (host) host.appendChild(hud);
    }
    installHud();
    installGuide();

    function renderHud() {
      if (!hud) return;
      var now = Date.now(), html = '';
      for (var i = 0; i < KINDS.length; i++) {
        var k = KINDS[i], left = (buffs[k.id] || 0) - now;
        if (left > 0) html += '<span style="padding:2px 8px;border-radius:999px;background:' + k.color + '33;color:' + k.color + '">' + k.name + ' ' + (left / 1000).toFixed(1) + 's</span>';
      }
      hud.innerHTML = html;
      scheduleHudRefresh();
    }
    function scheduleHudRefresh() {
      if (hudTimer) return;
      var now = Date.now(), next = 0;
      for (var i = 0; i < KINDS.length; i++) {
        var t = buffs[KINDS[i].id];
        if (t > now && (!next || t < next)) next = t;
      }
      if (!next) return;
      hudTimer = global.setTimeout(function () {
        hudTimer = null; renderHud();
      }, Math.max(50, next - Date.now() + 50));
    }

    function spawn(k, x, y) {
      var d = {
        id: k.id, name: k.name, color: k.color,
        x: clamp(x == null ? W / 2 : x, 16, W - 16),
        y: clamp(y == null ? H / 3 : y, 16, H - 40),
        vy: 1.1 + Math.random() * 0.7, phase: Math.random() * 6.28,
        born: Date.now(), life: dropLife
      };
      drops.push(d);
      lastDrop = Date.now();
      return d;
    }
    function pickKind() { return KINDS[Math.floor(Math.random() * KINDS.length)] || KINDS[0]; }

    function onScore(points, x, y) {
      if (!enabled) return points;
      combo++; lastScore = Date.now();
      if (Math.random() < dropRate && Date.now() - lastDrop > DROP_COOLDOWN) spawn(pickKind(), x, y);
      return points;
    }
    function dropAt(x, y, id) {
      if (!enabled) return null;
      return spawn(id ? info(id) : pickKind(), x, y).id;
    }
    function configure(o) {
      o = o || {};
      if (o.dropRate != null) dropRate = clamp(o.dropRate, 0, 1);
      if (o.dropLife != null) dropLife = Math.max(1000, o.dropLife | 0);
    }
    function grant(id) {
      if (!enabled) return;
      var k = info(id);
      buffs[k.id] = Date.now() + (k.ms || 5000);
      record('picked', k.id);
      renderHud();
    }

    function update(catcher, motion) {
      var now = Date.now();
      if (!enabled) { drops.length = 0; return {picked: []}; }
      motion = motion || {};
      var fall = motion.fall == null ? 1 : motion.fall;
      var driftX = motion.driftX || 0;
      var gravity = motion.gravity || 0;
      var picked = [];
      for (var i = drops.length - 1; i >= 0; i--) {
        var d = drops[i];
        d.vy += gravity; d.y += d.vy * fall; d.x += driftX; d.phase += 0.12;
        var hit = catcher && d.x >= catcher.x - 12 && d.x <= catcher.x + (catcher.w || 0) + 12 &&
                  d.y >= catcher.y - 12 && d.y <= catcher.y + (catcher.h || 0) + 12;
        if (hit) { grant(d.id); picked.push(d.id); drops.splice(i, 1); }
        else if (d.y > H + 20 || d.x < -30 || d.x > W + 30 || now - d.born > d.life) drops.splice(i, 1);
      }
      combo = now - lastScore > 2500 ? 0 : combo;
      renderHud();
      return {picked: picked};
    }

    function draw(ctx) {
      if (!enabled) return;
      for (var i = 0; i < drops.length; i++) {
        var d = drops[i], bob = Math.sin(d.phase) * 2;
        ctx.save();
        ctx.translate(d.x, d.y + bob);
        ctx.fillStyle = d.color;
        ctx.globalAlpha = 0.22;
        ctx.beginPath(); ctx.arc(0, 0, 15, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
        ctx.beginPath(); ctx.arc(0, 0, 10, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#0b1120';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(nameOf(d.id).charAt(0), 0, 0);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
    }

    function installGuide() {
      if (opts.guide === false || !global.document || !global.document.body) return;
      installGuideCss();
      var old = global.document.getElementById('mg-itemguide');
      if (old) {
        if (old._mgTimer) global.clearInterval(old._mgTimer);
        if (old.parentNode) old.parentNode.removeChild(old);
      }
      var oldBtn = global.document.getElementById('mg-itemguide-toggle');
      if (oldBtn && oldBtn.parentNode) oldBtn.parentNode.removeChild(oldBtn);

      guideRows = [];
      var panel = global.document.createElement('div');
      panel.id = 'mg-itemguide';
      var head = global.document.createElement('div');
      head.className = 'ig-head';
      var title = global.document.createElement('span');
      title.textContent = '道具说明';
      guideSummary = global.document.createElement('span');
      guideSummary.className = 'ig-summary';
      head.appendChild(title); head.appendChild(guideSummary);
      panel.appendChild(head);

      var list = global.document.createElement('div');
      for (var i = 0; i < KINDS.length; i++) {
        var k = KINDS[i];
        var row = global.document.createElement('div');
        row.className = 'ig-row';
        var dot = global.document.createElement('span');
        dot.className = 'ig-dot'; dot.style.background = k.color;
        var name = global.document.createElement('span');
        name.className = 'ig-name'; name.textContent = k.name;
        var cnt = global.document.createElement('span');
        cnt.className = 'ig-count'; cnt.textContent = '0';
        var desc = global.document.createElement('span');
        desc.className = 'ig-desc'; desc.textContent = k.desc;
        row.appendChild(dot); row.appendChild(name); row.appendChild(cnt); row.appendChild(desc);
        list.appendChild(row);
        guideRows.push({kind: k, el: cnt});
      }
      panel.appendChild(list);
      var foot = global.document.createElement('div');
      foot.className = 'ig-foot';
      foot.style.cssText = 'margin-top:8px;border-top:1px solid #1e293b;padding-top:8px';
      var sw = global.document.createElement('label');
      sw.style.cssText = 'display:flex;align-items:center;gap:6px;justify-content:center;cursor:pointer';
      var chk = global.document.createElement('input');
      chk.type = 'checkbox'; chk.id = 'mgitems-switch'; chk.checked = enabled;
      chk.addEventListener('change', function () { setEnabled(chk.checked); });
      sw.appendChild(chk);
      sw.appendChild(global.document.createTextNode('启用道具（关闭即原汁原味）'));
      foot.appendChild(sw);
      var stat = global.document.createElement('div');
      stat.className = 'ig-stat';
      stat.style.cssText = 'margin-top:5px;color:#475569;font-size:.66rem;text-align:center';
      stat.textContent = '本机记录：拾取 0 · 使用 0';
      foot.appendChild(stat);
      panel.appendChild(foot);

      var btn = global.document.createElement('button');
      btn.id = 'mg-itemguide-toggle';
      btn.type = 'button';
      btn.textContent = '道具';
      btn.title = '查看道具功能与当前数量';
      btn.onclick = function () {
        if (panel.classList.contains('open')) panel.classList.remove('open');
        else panel.classList.add('open');
      };
      global.document.body.appendChild(panel);
      global.document.body.appendChild(btn);
      guidePanel = panel;
      panel._mgTimer = global.setInterval(updateGuide, 250);
      updateGuide();
    }

    function updateGuide() {
      if (!guidePanel || !guideSummary) return;
      var active = 0, field = 0;
      for (var i = 0; i < guideRows.length; i++) {
        var row = guideRows[i], k = row.kind, left = effect(k.id), n = 0;
        for (var j = 0; j < drops.length; j++) if (drops[j].id === k.id) n++;
        var txt = left ? ((left / 1000).toFixed(1) + 's') : '0';
        if (n) txt += ' · 场' + n;
        if (row.el.textContent !== txt) row.el.textContent = txt;
        active += left ? 1 : 0; field += n;
      }
      var sum = '生效 ' + active + ' · 场上 ' + field;
      if (guideSummary.textContent !== sum) guideSummary.textContent = sum;
      var chk = global.document.getElementById('mgitems-switch');
      if (chk && chk.checked !== enabled) chk.checked = enabled;
      var stat = guidePanel.querySelector ? guidePanel.querySelector('.ig-stat') : null;
      if (stat) {
        var t = loadTelemetry();
        var txt = '本机记录：拾取 ' + (t.picked || 0) + ' · 使用 ' + (t.taken || 0);
        if (stat.textContent !== txt) stat.textContent = txt;
      }
    }

    function reset() {
      drops.length = 0; buffs = {};
      combo = 0; lastDrop = 0;
      global.clearTimeout(hudTimer); hudTimer = null;
      renderHud();
    }
    function setEnabled(v) {
      enabled = !!v;
      try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch (e) {}
      if (!enabled) reset();
      var chk = global.document.getElementById('mgitems-switch');
      if (chk) chk.checked = enabled;
    }
    // 兼容旧接口：不再有通用护盾/清屏，恒返回 false
    function consumeShield() { return false; }
    function consumeClear() { return false; }

    return {
      onScore: onScore, grant: grant, update: update, draw: draw,
      dropAt: dropAt, configure: configure, effect: effect, count: count,
      take: take, multiplier: multiplier, nameOf: nameOf,
      consumeShield: consumeShield, consumeClear: consumeClear,
      reset: reset, setEnabled: setEnabled, drops: drops,
      kinds: KINDS, game: game, telemetry: loadTelemetry,
      get enabled() { return enabled; },
      get guide() { return guidePanel; }
    };
  }

  global.MiniGameItems = {create: create, THEMES: THEMES};
})(window);
