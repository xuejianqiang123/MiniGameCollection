/* 共享打击感引擎：顿帧 / 震屏 / 闪白 / 碎片 / 挤压拉伸 / 拖尾 / 连击升调 / 终结慢镜。
 *
 * 用法（Canvas 游戏）：引入本文件后
 *   const FX = MiniGameFX.create(cv, {W, H, trailColor:'56,189,248'});
 *   // 主循环开头
 *   const t = FX.tick();          // 推进计时，返回 {stopped, timeScale}
 *   if (t.stopped) { draw(); raf = requestAnimationFrame(step); return; }
 *   // 命中时
 *   FX.hit({x, y, w, h, hue, dead:true, combo:++n});
 *   // 需要形变的角色绘制前后
 *   FX.squashScale();             // => {sx, sy}，飞行纵向拉长、撞击横向压扁
 *   FX.trail(x, y, r);            // 记录拖尾（最近 8 点）
 *   // 绘制：镜头变换包住整个画面
 *   FX.beginDraw(ctx); ...game draw...; FX.draw(ctx); FX.endDraw(ctx);
 *   // 通关节点
 *   FX.finish(() => end('🎉 过关！', ...));
 *
 * DOM 游戏（打地鼠/记忆序列）：无 canvas，只调用 FX.domHit(el, combo) 触发 CSS 震屏+闪白，
 *   FX.tick() 仍需在计时器里调用以推进音效/慢镜状态。
 *
 * 计时统一用绝对时间戳（毫秒，与帧率解耦）；顿帧通过 tick().stopped 跳过物理更新。
 * 闪白在 draw() 后消费，保证恰好亮 1 帧。音频需用户手势后调用 FX.ensureAudio()。
 */
(function (global) {
  'use strict';

  var NOTES = [261.63, 293.66, 329.63, 392.00, 440.00]; // Do Re Mi Sol La
  var HIT_STOP_MS = 66, SHAKE_MS = 100, SQUASH_MS = 150,
      FRAGMENT_MS = 1000, SLOW_MS = 1000, TRAIL_MAX = 8, FRAG_MAX = 240;

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function create(canvas, opts) {
    opts = opts || {};
    var W = opts.W || (canvas && canvas.width) || 480;
    var H = opts.H || (canvas && canvas.height) || 640;
    var trailRGB = opts.trailColor || '56,189,248';
    var scaleNotes = opts.notes || NOTES;

    var s = {
      stopUntil: 0, shakeUntil: 0, shakeAmp: 0, shakeX: 0, shakeY: 0,
      squashUntil: 0, slowUntil: 0, zoom: 1,
      combo: 0, trail: [], fragments: [], flashes: [],
      finishCb: null, finishFired: false, audio: null, last: 0
    };
    s.last = Date.now();

    function now() { return Date.now(); }

    function ensureAudio() {
      if (s.audio) {
        if (s.audio.state === 'suspended') s.audio.resume();
        return;
      }
      try {
        var AC = global.AudioContext || global.webkitAudioContext;
        if (AC) s.audio = new AC();
      } catch (e) { /* 不支持音频时静默降级 */ }
    }

    function tone(combo) {
      if (!s.audio || s.audio.state !== 'running') return;
      var i = Math.max(0, (combo || 1) - 1);
      var freq = scaleNotes[i % scaleNotes.length] * Math.pow(2, Math.floor(i / scaleNotes.length));
      var t = s.audio.currentTime;
      var osc = s.audio.createOscillator(), gain = s.audio.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.18, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain); gain.connect(s.audio.destination);
      osc.start(t); osc.stop(t + 0.18);
    }

    function spawnFragments(p) {
      var cols = opts.fragCols || 4, rows = opts.fragRows || 4;
      var fw = (p.w || 20) / cols, fh = (p.h || 20) / rows;
      for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
        s.fragments.push({
          x: (p.x || 0) + c * fw + fw / 2, y: (p.y || 0) + r * fh + fh / 2,
          vx: (Math.random() - 0.5) * 3.4, vy: -2.4 + Math.random() * 1.6,
          gravity: 0.16 + Math.random() * 0.08, w: fw * 0.82, h: fh * 0.82,
          color: p.color || ('hsl(' + (p.hue == null ? 200 : p.hue) + ',85%,62%)'),
          life: FRAGMENT_MS, rot: 0, vr: (Math.random() - 0.5) * 0.32
        });
      }
      if (s.fragments.length > FRAG_MAX) s.fragments.splice(0, s.fragments.length - FRAG_MAX);
    }

    // 命中统一入口：顿帧 + 震屏 + 连击升调 + 闪白 + 碎片
    function hit(p) {
      p = p || {};
      var combo = p.combo != null ? p.combo : (s.combo + 1);
      var t = now();
      s.combo = combo;
      s.stopUntil = Math.max(s.stopUntil, t + HIT_STOP_MS);
      // 里程碑类高频反馈可传 shake:false：保留碎片/闪白/升调，但不震屏
      // （跑酷、飞车每几秒就触发一次，持续震屏会打断节奏）
      if (p.shake === false) {
        s.shakeUntil = 0; s.shakeX = s.shakeY = 0;
      } else {
        s.shakeUntil = Math.max(s.shakeUntil, t + SHAKE_MS);
        s.shakeAmp = Math.min(2 + (combo - 1) * 0.4, 7);
      }
      tone(combo);
      s.flashes.push({x: p.x || 0, y: p.y || 0, w: p.w || 20, h: p.h || 20});
      if (p.dead) spawnFragments(p);
      return combo;
    }

    // DOM 游戏用：元素震屏 + 闪白（CSS class，不依赖 canvas）
    function domHit(el, combo) {
      if (!el) return;
      var c = hit(combo != null ? {combo: combo} : {});
      el.style.setProperty('--mgfx-amp', Math.min(2 + (c - 1) * 0.4, 7) + 'px');
      el.classList.add('mgfx-shake', 'mgfx-flash');
      global.setTimeout(function () { el.classList.remove('mgfx-shake'); }, SHAKE_MS);
      global.setTimeout(function () { el.classList.remove('mgfx-flash'); }, 60);
      return c;
    }

    function bounce() { s.squashUntil = now() + SQUASH_MS; }
    function squashScale() {
      var k = clamp((s.squashUntil - now()) / SQUASH_MS, 0, 1);
      return {sx: 0.86 + (1.3 - 0.86) * k, sy: 1.18 + (0.7 - 1.18) * k};
    }
    function trail(x, y, r) {
      s.trail.push({x: x, y: y, r: r || 8});
      if (s.trail.length > TRAIL_MAX) s.trail.shift();
    }
    function finish(cb) {
      s.slowUntil = now() + SLOW_MS;
      s.finishCb = typeof cb === 'function' ? cb : null;
      s.finishFired = false;
    }

    // 每帧推进：返回 {stopped, timeScale, slow}；stopped=true 时游戏应跳过物理更新
    function tick() {
      var t = now(), dt = clamp(t - s.last, 0, 50);
      s.last = t;

      var slow = s.slowUntil > t;
      s.zoom += ((slow ? 1.12 : 1) - s.zoom) * Math.min(1, dt / 125);
      if (!slow && s.slowUntil > 0 && !s.finishFired && s.finishCb) {
        s.finishFired = true;
        var cb = s.finishCb; s.finishCb = null; cb();
      }

      var stopped = s.stopUntil > t;
      if (s.shakeUntil > t) {
        s.shakeX = (Math.random() * 2 - 1) * s.shakeAmp;
        s.shakeY = (Math.random() * 2 - 1) * s.shakeAmp;
      } else { s.shakeX = s.shakeY = 0; }

      var stepFactor = slow ? 0.3 : 1;
      for (var j = s.fragments.length - 1; j >= 0; j--) {
        var f = s.fragments[j];
        f.x += f.vx * stepFactor; f.y += f.vy * stepFactor;
        f.vy += f.gravity * stepFactor; f.rot += f.vr * stepFactor;
        f.life -= dt * stepFactor;
        if (f.life <= 0) s.fragments.splice(j, 1);
      }
      return {stopped: stopped, timeScale: slow ? 0.3 : 1, slow: slow};
    }

    function beginDraw(ctx) {
      ctx.save();
      ctx.translate(W / 2, H / 2);
      ctx.scale(s.zoom, s.zoom);
      ctx.translate(-W / 2 + s.shakeX, -H / 2 + s.shakeY);
      ctx.fillStyle = '#0b1120';
      ctx.fillRect(-40, -40, W + 80, H + 80);
    }
    function endDraw(ctx) { ctx.restore(); }

    // 绘制拖尾（主体之前调用）与碎片/闪白（主体之后调用）
    function drawTrail(ctx, radius) {
      for (var i = 0; i < s.trail.length; i++) {
        var t = s.trail[i], k = (i + 1) / s.trail.length;
        ctx.fillStyle = 'rgba(' + trailRGB + ',' + (0.05 + 0.26 * k).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(t.x, t.y, (t.r || radius || 8) * (0.4 + 0.45 * k), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    function draw(ctx) {
      for (var i = 0; i < s.flashes.length; i++) {
        var f = s.flashes[i];
        ctx.fillStyle = '#ffffff';
        if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(f.x, f.y, f.w, f.h, 4); ctx.fill(); }
        else ctx.fillRect(f.x, f.y, f.w, f.h);
      }
      for (var j = 0; j < s.fragments.length; j++) {
        var p = s.fragments[j];
        ctx.save();
        ctx.translate(p.x, p.y); ctx.rotate(p.rot);
        ctx.globalAlpha = clamp(p.life / 180, 0, 1);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
      s.flashes.length = 0; // 闪白只亮绘制的这一帧
    }

    function reset() {
      s.stopUntil = s.shakeUntil = s.squashUntil = s.slowUntil = 0;
      s.shakeX = s.shakeY = 0; s.zoom = 1; s.combo = 0;
      s.trail.length = 0; s.fragments.length = 0; s.flashes.length = 0;
      s.finishCb = null; s.finishFired = false; s.last = now();
    }

    function installDomCss() {
      if (global.document && !global.document.getElementById('mgfx-css')) {
        var st = global.document.createElement('style');
        st.id = 'mgfx-css';
        st.textContent = '@keyframes mgfxShake{' +
          '0%,100%{transform:translate(0,0)}' +
          '20%{transform:translate(calc(var(--mgfx-amp,2px) * -1),var(--mgfx-amp,2px))}' +
          '40%{transform:translate(var(--mgfx-amp,2px),calc(var(--mgfx-amp,2px) * -1))}' +
          '60%{transform:translate(calc(var(--mgfx-amp,2px) * -1),calc(var(--mgfx-amp,2px) * -1))}' +
          '80%{transform:translate(var(--mgfx-amp,2px),var(--mgfx-amp,2px))}}' +
          '.mgfx-shake{animation:mgfxShake .1s linear}' +
          '.mgfx-flash{filter:brightness(2.4) saturate(.4)}';
        global.document.head.appendChild(st);
      }
    }
    installDomCss();

    return {
      tick: tick, hit: hit, domHit: domHit, bounce: bounce, squashScale: squashScale,
      trail: trail, finish: finish, beginDraw: beginDraw, endDraw: endDraw,
      drawTrail: drawTrail, draw: draw, reset: reset, ensureAudio: ensureAudio,
      tone: tone, state: s
    };
  }

  global.MiniGameFX = {create: create};
})(window);
