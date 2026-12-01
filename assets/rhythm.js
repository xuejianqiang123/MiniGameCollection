/* 局内节奏曲线（MiniGameRhythm）——「3 易 1 难 + 缓冲」
 *
 * 设计：把现有的里程碑计数改造成节奏相位，避免线性加速导致「越来越难直到放弃」。
 *   每 3 个普通里程碑（低强度）→ 1 个高强度段 → 1 个缓冲段（道具必掉/提示增强）。
 * 本模块只提供「相位判定」与「回调」，不修改任何游戏的数值、判定或难度参数；
 * 游戏自愿在里程碑处调用 mark()，按返回的 phase 决定表现，不调用则完全无影响。
 *
 * phase 序列：easy, easy, easy, hard, buffer, easy, easy, easy, hard, buffer, ...
 */
(function (global) {
  'use strict';
  var PHASES = ['easy', 'easy', 'easy', 'hard', 'buffer'];

  function create(opts) {
    opts = opts || {};
    var step = 0, hardCount = 0, bufferCount = 0;
    function mark() {
      var phase = PHASES[step % PHASES.length];
      step++;
      if (phase === 'hard') hardCount++;
      if (phase === 'buffer') bufferCount++;
      if (typeof opts.onPhase === 'function') opts.onPhase(phase, step);
      return phase;
    }
    return {
      mark: mark,
      get phase() { return PHASES[(step - 1 + PHASES.length) % PHASES.length] || 'easy'; },
      get step() { return step; },
      get hardCount() { return hardCount; },
      get bufferCount() { return bufferCount; },
      reset: function () { step = 0; hardCount = 0; bufferCount = 0; }
    };
  }

  global.MiniGameRhythm = { create: create, PHASES: PHASES };
})(window);
