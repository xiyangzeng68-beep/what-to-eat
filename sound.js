// 音效：全部用 Web Audio 现场合成，不用任何音频文件。
// 浏览器不允许在用户点击之前出声，所以第一次点击页面后才会开始播放。
window.WTESound = (() => {
  'use strict';

  const KEY = 'wte:sound';
  let enabled = true;
  try { enabled = localStorage.getItem(KEY) !== 'off'; } catch { /* 用默认值 */ }

  let ctx = null;
  let master = null;
  let unlocked = false;
  let idleWanted = false;   // 现在是不是待机画面
  let idleTimer = 0;
  let idleBar = 0;

  // 五声音阶，听起来总是和谐
  const PENTA = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66, 1318.51];
  // 待机旋律：两小节交替，每小节 8 个音，和按钮呼吸同步（2.4 秒）
  const IDLE_BARS = [
    [659.25, 783.99, 880.0, 1046.5, 880.0, 783.99, 659.25, 587.33],
    [523.25, 659.25, 783.99, 880.0, 783.99, 659.25, 587.33, 523.25],
  ];
  const BAR_SEC = 2.4;

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.6;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function ready() {
    return enabled && unlocked && ensure();
  }

  // 一个音：振荡器 + 快起慢落的音量包络
  function tone(freq, at, dur, { type = 'sine', vol = 0.2, attack = 0.005, bend = 0 } = {}) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, at);
    if (bend) o.frequency.exponentialRampToValueAtTime(freq * bend, at + dur);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g).connect(master);
    o.start(at);
    o.stop(at + dur + 0.05);
  }

  // 一段噪声扫频，用来做"咻"
  function sweep(at, dur, from, to, vol) {
    const len = Math.ceil(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(from, at);
    bp.frequency.exponentialRampToValueAtTime(to, at + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + dur * 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    src.connect(bp).connect(g).connect(master);
    src.start(at);
    src.stop(at + dur + 0.05);
  }

  /* ---------- 待机：八音盒旋律 ---------- */
  function playBar() {
    if (!ready() || !idleWanted || document.hidden) return;
    const notes = IDLE_BARS[idleBar % IDLE_BARS.length];
    idleBar++;
    const t0 = ctx.currentTime + 0.05;
    const step = BAR_SEC / notes.length;
    notes.forEach((f, i) => {
      tone(f, t0 + i * step, 0.9, { type: 'sine', vol: 0.035, attack: 0.004 });
      tone(f * 2, t0 + i * step, 0.35, { type: 'sine', vol: 0.008, attack: 0.004 }); // 一点泛音，更像八音盒
    });
    tone(notes[0] / 2, t0, BAR_SEC * 0.9, { type: 'triangle', vol: 0.02, attack: 0.05 }); // 低音垫底
  }

  function startIdle() {
    idleWanted = true;
    if (idleTimer || !ready()) return;
    playBar();
    idleTimer = setInterval(playBar, BAR_SEC * 1000);
  }

  function stopIdle() {
    idleWanted = false;
    clearInterval(idleTimer);
    idleTimer = 0;
  }

  /* ---------- 各种音效 ---------- */
  // 抽选中：每亮一道菜"嗒"一声
  function tick() {
    if (!ready()) return;
    const f = PENTA[Math.floor(Math.random() * PENTA.length)] * 2;
    tone(f, ctx.currentTime, 0.06, { type: 'triangle', vol: 0.07, attack: 0.002 });
  }

  // 选中：上扬的和弦 + 闪光
  function land() {
    if (!ready()) return;
    const t = ctx.currentTime + 0.02;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      tone(f, t + i * 0.07, 0.6, { type: 'triangle', vol: 0.12 });
    });
    [1567.98, 2093.0, 2637.02].forEach((f, i) => {
      tone(f, t + 0.3 + i * 0.05, 0.4, { type: 'sine', vol: 0.04 });
    });
  }

  // 换个菜：菜消失时"咻"
  function whoosh() {
    if (!ready()) return;
    const t = ctx.currentTime;
    sweep(t, 0.35, 2500, 300, 0.12);
    tone(880, t, 0.25, { type: 'sine', vol: 0.04, bend: 0.5 });
  }

  // 就去这家 / 就做这个：清脆的确认音
  function confirm() {
    if (!ready()) return;
    const t = ctx.currentTime + 0.01;
    tone(783.99, t, 0.18, { type: 'triangle', vol: 0.14 });
    tone(1174.66, t + 0.1, 0.5, { type: 'triangle', vol: 0.14 });
  }

  // 都换完了：两个往下走的音
  function sad() {
    if (!ready()) return;
    const t = ctx.currentTime + 0.01;
    tone(659.25, t, 0.3, { type: 'triangle', vol: 0.1 });
    tone(523.25, t + 0.22, 0.5, { type: 'triangle', vol: 0.1, bend: 0.94 });
  }

  // 计时结束：响三遍铃。这是功能性提醒，所以静音时也会响
  function alarm() {
    if (!unlocked || !ensure()) return;
    const t = ctx.currentTime + 0.02;
    for (let r = 0; r < 3; r++) {
      const at = t + r * 0.9;
      tone(1318.51, at, 0.5, { type: 'triangle', vol: 0.25 });
      tone(1046.5, at + 0.18, 0.5, { type: 'triangle', vol: 0.25 });
      tone(1318.51, at + 0.36, 0.7, { type: 'triangle', vol: 0.25 });
    }
  }

  /* ---------- 开关 ---------- */
  function setEnabled(on) {
    enabled = on;
    try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* 忽略 */ }
    if (!on) {
      clearInterval(idleTimer);
      idleTimer = 0;
    } else if (idleWanted) {
      const want = idleWanted;
      stopIdle();
      if (want) startIdle();
    }
  }

  // 第一次点击/按键后才允许出声
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    ensure();
    if (idleWanted) {
      idleWanted = false; // 让 startIdle 重新走一遍
      startIdle();
    }
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) =>
    window.addEventListener(ev, unlock, { capture: true, passive: true }));

  // 切到别的标签页时不出声，回来再继续
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearInterval(idleTimer); idleTimer = 0; }
    else if (idleWanted) { idleWanted = false; startIdle(); }
  });

  return {
    get enabled() { return enabled; },
    setEnabled,
    startIdle,
    stopIdle,
    tick,
    land,
    whoosh,
    confirm,
    sad,
    alarm,
  };
})();
