/* 共享放松音乐底座（MiniGameZenAudio）
 *
 * 设计原则（来自 docs/放松音乐游戏与拨片指弹板适配调研.md）：
 *   - 零判定、零失败：任何输入都发声，五声音阶锁保证"怎么弹都好听"
 *   - 即弹即响：单 AudioContext，首次手势 resume，note-on <100ms
 *   - 长音床：attack 8ms / release 400ms + compressor 防叠加爆音
 *   - 复音上限 8，超出偷最老的 voice；BLE 事件同窗只发一次音
 *
 * 用法：
 *   const Zen = MiniGameZenAudio.create();
 *   await Zen.unlock();                    // 在点击"开始"的手势里调用
 *   Zen.note(60);                          // MIDI 音高，自动吸附到当前五声音阶
 *   Zen.strum([60,64,67], 'down');         // 扫弦：各弦错开 40ms
 *   Zen.pad([48,55,60], 4000);             // 背景声床
 *   Zen.setTimbre('bell'); Zen.setOffset(-40); Zen.setVolume(0.7);
 *   Zen.tick(elapsedMs);                   // 每帧推进（声景叠加层）
 *   Zen.stopAll();
 * 存储：mgzen.timbre / mgzen.offset / mgzen.volume / mgzen.scale
 */
(function (global) {
  'use strict';

  var STORE = { timbre: 'mgzen.timbre', offset: 'mgzen.offset', volume: 'mgzen.volume', scale: 'mgzen.scale' };
  // 五声音阶（半音偏移）：majorPent 最明亮；minorPent 最柔和；hirajoshi 日式，适合放松
  var SCALES = {
    majorPent: { name: '大调五声', notes: [0, 2, 4, 7, 9] },
    minorPent: { name: '小调五声', notes: [0, 3, 5, 7, 10] },
    hirajoshi: { name: '平调子', notes: [0, 2, 3, 7, 8] }
  };
  var TIMBRES = {
    marimba: { name: '马林巴', wave: 'sine', partial: 4, attack: 0.008, release: 0.42, cutoff: 2600 },
    bell:    { name: '铃', wave: 'sine', partial: 2.01, attack: 0.005, release: 0.75, cutoff: 4200 },
    pluck:   { name: '拨弦', wave: 'triangle', partial: 3, attack: 0.006, release: 0.34, cutoff: 2100 },
    epiano:  { name: '柔和电钢', wave: 'sine', partial: 2, attack: 0.012, release: 0.55, cutoff: 1800 }
  };
  var MAX_VOICES = 8;

  function getLS(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function setLS(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) {} }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function midiName(m) {
    var N = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    return N[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  }
  // 把任意 MIDI 吸附到当前调式的五声音阶（就近取音级，保证按错也和谐）
  function snap(m, scaleId, root) {
    var sc = SCALES[scaleId] || SCALES.majorPent;
    root = ((root == null ? 0 : root) % 12 + 12) % 12;
    var base = Math.floor(m / 12) * 12 + root;
    var best = base, bestD = 1e9;
    for (var oct = -1; oct <= 1; oct++) {
      for (var i = 0; i < sc.notes.length; i++) {
        var cand = base + oct * 12 + sc.notes[i];
        var d = Math.abs(cand - m);
        if (d < bestD) { bestD = d; best = cand; }
      }
    }
    return best;
  }

  function create(opts) {
    opts = opts || {};
    var ac = null, master = null, comp = null, wet = null;
    var voices = [], pads = [], lastEventAt = 0, lastEventKey = '';
    var scaleId = getLS(STORE.scale, 'majorPent');
    if (!SCALES[scaleId]) scaleId = 'majorPent';
    var timbreId = getLS(STORE.timbre, 'marimba');
    if (!TIMBRES[timbreId]) timbreId = 'marimba';
    var offsetMs = clamp(parseInt(getLS(STORE.offset, '0'), 10) || 0, -200, 200);
    var volume = clamp(parseFloat(getLS(STORE.volume, '0.7')) || 0.7, 0, 1);
    var keyRoot = 0; // 0=C；可由 noti_basic.key 覆盖

    function ensureGraph() {
      if (ac || typeof global.AudioContext === 'undefined' && typeof global.webkitAudioContext === 'undefined') return ac;
      var AC = global.AudioContext || global.webkitAudioContext;
      ac = new AC();
      master = ac.createGain();
      master.gain.value = volume * 0.5;
      comp = ac.createDynamicsCompressor();
      comp.threshold.value = -18; comp.knee.value = 20; comp.ratio.value = 4;
      comp.attack.value = 0.004; comp.release.value = 0.25;
      // 极简短反馈延迟当"空气感"，不做大混响以免糊掉琶音
      wet = ac.createDelay(0.25);
      wet.delayTime.value = 0.12;
      var fb = ac.createGain(); fb.gain.value = 0.22;
      var wetGain = ac.createGain(); wetGain.gain.value = 0.18;
      wet.connect(fb); fb.connect(wet); wet.connect(wetGain); wetGain.connect(comp);
      master.connect(comp); comp.connect(ac.destination);
      return ac;
    }
    function unlock() {
      ensureGraph();
      if (ac && ac.state === 'suspended') return ac.resume();
      return Promise.resolve();
    }
    function prune() {
      var now = ac ? ac.currentTime : 0;
      voices = voices.filter(function (v) { return v.until > now; });
      while (voices.length > MAX_VOICES) {
        var old = voices.shift();
        try { old.gain.gain.cancelScheduledValues(now); old.gain.gain.setTargetAtTime(0.0001, now, 0.02); } catch (e) {}
      }
    }
    function voice(freq, opt) {
      if (!ensureGraph() || ac.state === 'suspended') return false;
      opt = opt || {};
      var t = TIMBRES[opt.timbre || timbreId];
      var start = ac.currentTime + Math.max(0, (offsetMs || 0) / 1000) + (opt.delay || 0);
      var o = ac.createOscillator(), g = ac.createGain(), f = ac.createBiquadFilter();
      o.type = t.wave;
      o.frequency.value = freq;
      f.type = 'lowpass'; f.frequency.value = t.cutoff; f.Q.value = 0.3;
      var peak = clamp((opt.gain == null ? 0.5 : opt.gain) * 0.32, 0.001, 0.6);
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(peak, start + t.attack);
      var rel = opt.release || t.release;
      g.gain.exponentialRampToValueAtTime(0.0001, start + t.attack + rel);
      o.connect(f); f.connect(g); g.connect(master); g.connect(wet);
      o.start(start); o.stop(start + t.attack + rel + 0.05);
      voices.push({ gain: g, until: start + t.attack + rel });
      prune();
      return true;
    }
    // 音乐量化：sameWindow=true 时，同一 1/8 拍窗口内重复事件只发一次
    function quantized(key, beatMs) {
      var now = Date.now();
      if (!beatMs) return true;
      var win = Math.floor((now + offsetMs) / (beatMs / 2));
      var k = win + ':' + key;
      if (k === lastEventKey && now - lastEventAt < beatMs / 2) return false;
      lastEventKey = k; lastEventAt = now;
      return true;
    }
    function note(midi, opt) {
      opt = opt || {};
      if (!quantized('n' + midi, opt.beatMs)) return null;
      var m = snap(midi, scaleId, keyRoot);
      voice(midiToFreq(m), opt);
      return m;
    }
    function chord(midis, opt) {
      opt = opt || {};
      var out = [];
      for (var i = 0; i < midis.length; i++) out.push(note(midis[i], Object.assign({}, opt, { gain: (opt.gain || 0.45) * 0.7 })));
      return out;
    }
    function strum(midis, dir, opt) {
      opt = opt || {};
      var arr = dir === 'up' ? midis.slice().reverse() : midis.slice();
      var step = opt.step || 0.045;
      var out = [];
      for (var i = 0; i < arr.length; i++) {
        out.push(note(arr[i], Object.assign({}, opt, { delay: i * step, gain: (opt.gain || 0.55) * (0.85 + i * 0.04) })));
      }
      return out;
    }
    function pad(midis, ms, opt) {
      opt = opt || {};
      var self = this;
      var item = { midis: midis, until: Date.now() + (ms || 4000), every: opt.every || 2000, next: 0, gain: opt.gain || 0.16 };
      pads.push(item);
      return item;
    }
    function tick() {
      if (!ac || ac.state !== 'running') return;
      var now = Date.now();
      pads = pads.filter(function (p) { return p.until > now; });
      for (var i = 0; i < pads.length; i++) {
        var p = pads[i];
        if (now >= p.next) {
          p.next = now + p.every;
          for (var j = 0; j < p.midis.length; j++) {
            voice(midiToFreq(snap(p.midis[j], scaleId, keyRoot)), { gain: p.gain, release: 1.6, timbre: 'epiano' });
          }
        }
      }
    }
    function stopAll() {
      pads.length = 0;
      if (!ac) return;
      var now = ac.currentTime;
      voices.forEach(function (v) { try { v.gain.gain.cancelScheduledValues(now); v.gain.gain.setTargetAtTime(0.0001, now, 0.03); } catch (e) {} });
      voices = [];
    }
    function setTimbre(id) { if (TIMBRES[id]) { timbreId = id; setLS(STORE.timbre, id); } }
    function setScale(id) { if (SCALES[id]) { scaleId = id; setLS(STORE.scale, id); } }
    function setOffset(ms) { offsetMs = clamp(parseInt(ms, 10) || 0, -200, 200); setLS(STORE.offset, offsetMs); }
    function setVolume(v) { volume = clamp(parseFloat(v) || 0, 0, 1); setLS(STORE.volume, volume); if (master) master.gain.value = volume * 0.5; }
    function setKeyRoot(k) { keyRoot = ((k | 0) % 12 + 12) % 12; }

    return {
      unlock: unlock, note: note, chord: chord, strum: strum, pad: pad, tick: tick, stopAll: stopAll,
      setTimbre: setTimbre, setScale: setScale, setOffset: setOffset, setVolume: setVolume, setKeyRoot: setKeyRoot,
      snap: function (m) { return snap(m, scaleId, keyRoot); },
      midiName: midiName,
      get state() {
        return { timbre: timbreId, scale: scaleId, offsetMs: offsetMs, volume: volume,
                 running: !!(ac && ac.state === 'running'), voices: voices.length, pads: pads.length };
      },
      get timbres() { return TIMBRES; },
      get scales() { return SCALES; }
    };
  }

  global.MiniGameZenAudio = { create: create, SCALES: SCALES, TIMBRES: TIMBRES, midiName: midiName, snap: snap };
})(window);
