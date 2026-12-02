(() => {
  'use strict';

  /*
   * 流程：
   * 1. 打开页面 → 定位 → 搜附近所有餐厅 → 按店名/高德分类归到各道菜
   * 2. 词云只显示附近真的有店的菜，店越多字越大
   * 3. 点「帮我决定」→ 从词云里抽一道菜 → 给这道菜附近的店打分，推荐第一名
   * 4. 点「换个菜」→ 这道菜从词云里消失，再抽一次
   * 没有高德 Key 时没法扫描，词云显示内置菜单，选完跳到高德搜索。
   * 另一个标签页「在家吃」：词云是家常菜，选中后附上用料和做法（recipes.js）
   */

  const SRC = 'what-to-eat-oss';   // 高德 URI API 要求的来源标识
  const RECENT_DAYS = 3;
  const HISTORY_MAX = 30;
  const MIN_RATING = 3.5;          // 低于这个评分的店不推荐（没有评分的店保留，但排后面）
  const SCAN_PAGES = 4;            // 扫描附近餐厅最多翻几页（用户自己填的 Key）
  const SHARED_SCAN_PAGES = 2;     // 用网站公用的 Key 时少翻几页，省额度
  const SCAN_CACHE_MS = 10 * 60e3; // 扫描结果在本页面里保留 10 分钟，来回切换不重复搜
  const DEFAULT_DAILY_SCANS = 5;   // 用网站公用的 Key 时，每人每天最多扫描几次
  const SCAN_PAGE_SIZE = 50;
  const MIN_KINDS = 6;             // 附近能吃的菜少于这么多类，就自动扩大范围再扫一次

  // 推荐打分权重：评分（口碑/卫生的最佳近似） > 距离 > 价格
  const WEIGHTS = { rating: 0.5, distance: 0.35, cost: 0.15 };

  /* ---------- 本地存储（失败时静默降级） ---------- */
  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem('wte:' + key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('wte:' + key, JSON.stringify(value)); } catch { /* 忽略 */ }
    },
  };

  const $ = (id) => document.getElementById(id);

  // 兼容老浏览器（iOS 15.4 以前）：没有 <dialog> 弹窗时，用 open 属性模拟
  if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) {
    document.querySelectorAll('dialog').forEach((d) => {
      d.showModal = () => { d.setAttribute('open', ''); d.classList.add('dialog-fallback'); };
      d.close = () => {
        if (!d.hasAttribute('open')) return;
        d.removeAttribute('open');
        d.dispatchEvent(new Event('close'));
      };
      Object.defineProperty(d, 'open', { get: () => d.hasAttribute('open') });
    });
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomOf = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const clamp01 = (x) => Math.max(0, Math.min(1, x));

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null) node.append(c);
    return node;
  }

  /* ---------- 状态 ---------- */
  const state = {
    custom: store.get('custom', []),       // 自己加的菜名
    blocked: store.get('blocked', []),     // 设置里划掉的菜名
    history: store.get('history', []),     // [{ name, shop, t }]
    avoidRecent: store.get('avoidRecent', true),
    radius: store.get('radius', 1000),
    budget: store.get('budget', 0),        // 人均上限，0 表示不限
    mode: store.get('mode', 'out'),        // home 在家吃 | out 出去吃
    favs: store.get('favs', []),           // 收藏的菜名
    homeFilter: store.get('homeFilter', 'all'), // 在家吃的筛选：all | fav | quick | 某个分类名
    diet: store.get('diet', {}),           // 忌口：{ noSpicy, veg, noSeafood, light }
    pantry: store.get('pantry', []),       // 家里有的食材（Smart.PANTRY 的 key）
  };

  const MODES = {
    home: { emoji: '🍳', info: () => filterLabel(state.homeFilter) + ' ' + homeFiltered().filter((d) => Smart.fitsDiet(d, state.diet)).length + ' 道' },
    out: { emoji: '🎲', info: null },        // 出去吃显示扫描结果
  };

  let scanCache = null; // { key, t, loc, radius, pois }：最近一次扫描的结果，只存在内存里

  // 附近扫描的结果
  const scan = {
    status: 'idle',      // idle | loading | done | nokey | error | empty
    byDish: new Map(),   // 菜名 → 附近能吃到这道菜的店
    loc: null,           // { center, approx, city }
    radius: 0,
    total: 0,            // 附近一共多少家餐厅
    error: '',
  };

  // 本次推荐
  const run = {
    dish: null,
    shops: [],
    idx: 0,
    triedBy: { home: new Set(), out: new Set() }, // 每个标签页里换掉的菜
    busy: false,
  };

  const tried = () => run.triedBy[state.mode];

  // 多人一起选：{ mode, remaining: Set(菜名), vetoes: Set(这一位划掉的), round: 第几位 }
  let group = null;
  const inGroup = () => !!group && group.mode === state.mode;
  const noop = () => {};
  // 按时间推荐、忌口（smart.js）；没加载时退回普通随机
  const Smart = window.WTESmart || {
    SLOTS: {}, DIETS: [], slotOf: () => '', fitsDiet: () => true, pick: (list) => list[Math.floor(Math.random() * list.length)],
  };
  const Sound = window.WTESound || { startIdle: noop, stopIdle: noop, tick: noop, land: noop, whoosh: noop, confirm: noop, sad: noop, alarm: noop, setEnabled: noop, enabled: false };

  /* ---------- 菜单 ---------- */
  function allDishes() {
    const base = Array.isArray(window.DISHES) ? window.DISHES : [];
    const names = new Set(base.map((d) => d.name));
    const custom = state.custom
      .filter((n) => !names.has(n))
      .map((name) => ({ name, emoji: '⭐', cat: '我加的', kw: name, match: [] }));
    // 扫描时遇到这张表里没有的高德分类，也按高德的名字加进来
    const extra = (scan.extraCats || []).filter((d) => !names.has(d.name));
    return [...base, ...extra, ...custom];
  }

  // 词云里显示的菜：扫描成功时只要附近有店的；划掉的、换掉的不显示
  function modeDishes() {
    return state.mode === 'home' ? homeFiltered() : allDishes();
  }

  /* ---------- 在家吃的筛选 ---------- */
  const QUICK_MINS = 30;

  // 一道菜总共要多少分钟；有「过夜」这类步骤的算作很久
  function totalMins(d) {
    if (!d.mins) return Infinity;
    if (d.mins.some((m) => typeof m === 'string')) return Infinity;
    return d.mins.reduce((a, b) => a + b, 0);
  }

  function homeAll() { return window.HOME_DISHES || []; }

  // 分类按「先菜、后汤、再主食早餐、最后甜品」排；没列出的分类排在最后
  const CAT_ORDER = ['快手家常', '下饭硬菜', '鱼虾海鲜', '清淡鲜味', '素菜', '汤羹', '凉菜', '主食', '早餐', '西式日韩', '甜品'];
  function homeCats() {
    const rank = (c) => { const i = CAT_ORDER.indexOf(c); return i < 0 ? 99 : i; };
    return [...new Set(homeAll().map((d) => d.cat))].sort((a, b) => rank(a) - rank(b));
  }

  function homeFiltered(f = state.homeFilter) {
    const all = homeAll();
    if (f === 'fav') return all.filter((d) => state.favs.includes(d.name));
    if (f === 'pantry') return all.filter((d) => Smart.pantryHits(d, state.pantry).length);
    if (f === 'quick') return all.filter((d) => totalMins(d) <= QUICK_MINS);
    if (f !== 'all' && homeCats().includes(f)) return all.filter((d) => d.cat === f);
    return all;
  }

  function filterLabel(f) {
    if (f === 'fav') return '⭐ 收藏';
    if (f === 'pantry') return '🥚 用得上你家食材的菜';
    if (f === 'quick') return QUICK_MINS + ' 分钟内';
    if (f !== 'all' && homeCats().includes(f)) return f;
    return '全部家常菜';
  }

  function renderFilters() {
    const bar = $('home-filters');
    bar.hidden = state.mode !== 'home';
    if (bar.hidden) return;
    // 收藏没有了、分类不存在了，就回到「全部」，词云也要跟着换
    if (!homeFiltered().length) {
      state.homeFilter = 'all';
      store.set('homeFilter', 'all');
      if (!run.busy) layoutCloud();
      renderInfo();
    }
    const hasFav = homeAll().some((d) => state.favs.includes(d.name));
    const pantryLabel = state.pantry.length ? '🥚 我有 ' + state.pantry.length + ' 样' : '🥚 我有…';
    const opts = [['all', '全部'], ['pantry', pantryLabel], ...(hasFav ? [['fav', '⭐ 收藏']] : []), ['quick', '⏱ ' + QUICK_MINS + ' 分钟内'],
      ...homeCats().map((c) => [c, c])];
    // 一行滑动的标签 + 右边的「更多」按钮（放不下时才显示，点开换行全部展开）
    const scroller = el('div', { class: 'filters-scroll', id: 'filters-scroll' }, opts.map(([key, text]) => el('button', {
      class: 'filter', type: 'button', 'aria-pressed': String(state.homeFilter === key), text,
      onclick: () => {
        setFilter(key);
        if (filtersExpanded) toggleFiltersExpanded(false); // 展开状态下选好了就收起
      },
    })));
    const more = el('button', {
      class: 'filters-more', type: 'button', id: 'btn-filters-more',
      'aria-expanded': String(filtersExpanded), 'aria-controls': 'filters-scroll',
      text: filtersExpanded ? '收起 ▴' : '更多 ▾',
      onclick: () => toggleFiltersExpanded(!filtersExpanded),
    });
    bar.replaceChildren(scroller, more);
    bar.classList.toggle('expanded', filtersExpanded);
    updateFiltersOverflow();
    const on = scroller.querySelector('[aria-pressed="true"]');
    if (on && !filtersExpanded) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  let filtersExpanded = false;

  function toggleFiltersExpanded(open) {
    filtersExpanded = open;
    renderFilters();
    // 筛选条变高或变矮，词云区域跟着变，重新排一次
    if (!run.busy && $('hero').hidden) layoutCloud();
  }

  // 一行放得下就不显示「更多」；没滑到最右边时右侧加渐隐，暗示还能滑
  function updateFiltersOverflow() {
    const bar = $('home-filters');
    const sc = $('filters-scroll');
    if (!sc) return;
    const overflow = sc.scrollWidth > sc.clientWidth + 2;
    bar.classList.toggle('has-more', overflow || filtersExpanded);
    bar.classList.toggle('at-end', sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 4);
    sc.onscroll = () => bar.classList.toggle('at-end', sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 4);
  }

  function setFilter(key) {
    if (key === 'pantry' && (!state.pantry.length || state.homeFilter === 'pantry')) { openPantry(); return; }
    if (run.busy || state.homeFilter === key) return;
    state.homeFilter = key;
    store.set('homeFilter', key);
    resetResult();
    run.dish = null;
    closeResult();
    layoutCloud();
    renderFilters();
    renderInfo();
  }

  /* ---------- 忌口 ---------- */
  function renderDiet(box) {
    box.replaceChildren(...Smart.DIETS.map((x) => el('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(!!state.diet[x.key]), text: x.label,
      onclick: () => {
        state.diet = { ...state.diet, [x.key]: !state.diet[x.key] };
        store.set('diet', state.diet);
        renderDiet(box);
        dietChanged = true;
      },
    })));
  }
  let dietChanged = false;

  function applyDiet() {
    if (!dietChanged) return;
    dietChanged = false;
    resetResult();
    run.dish = null;
    closeResult();
    layoutCloud();
    renderFilters();
    renderInfo();
  }

  function showWelcome() {
    renderDiet($('welcome-diet'));
    $('welcome').showModal();
  }

  /* ---------- 我有这些食材 ---------- */
  let pantryDraft = [];

  function renderPantry() {
    $('pantry-chips').replaceChildren(...Smart.PANTRY.map((p) => el('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(pantryDraft.includes(p.key)), text: p.emoji + ' ' + p.key,
      onclick: () => {
        pantryDraft = pantryDraft.includes(p.key) ? pantryDraft.filter((x) => x !== p.key) : [...pantryDraft, p.key];
        renderPantry();
      },
    })));
    const n = homeAll().filter((d) => Smart.pantryHits(d, pantryDraft).length && Smart.fitsDiet(d, state.diet)).length;
    $('pantry-count').textContent = pantryDraft.length ? '能做 ' + n + ' 道菜' : '还没选';
    $('btn-pantry-ok').disabled = pantryDraft.length > 0 && n === 0;
  }

  function openPantry() {
    pantryDraft = [...state.pantry];
    renderPantry();
    $('pantry-dialog').showModal();
  }

  function applyPantry() {
    state.pantry = [...pantryDraft];
    store.set('pantry', state.pantry);
    $('pantry-dialog').close();
    if (state.pantry.length) {
      state.homeFilter = '';               // 先清掉，让 setFilter 一定会按新食材刷新词云
      setFilter('pantry');
    } else {
      setFilter('all');
    }
    renderFilters();
  }

  /* ---------- 收藏 ---------- */
  const isFav = (name) => state.favs.includes(name);

  function renderFavButtons() {
    const on = !!run.dish && isFav(run.dish.name);
    [['btn-fav', on ? '★ 已收藏' : '☆ 收藏'], ['btn-cook-fav', on ? '★ 已收藏' : '☆ 收藏']].forEach(([id, text]) => {
      const b = $(id);
      b.textContent = text;
      b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-label', on ? '取消收藏' : '收藏');
    });
  }

  function toggleFav(name) {
    if (!name) return;
    state.favs = isFav(name) ? state.favs.filter((x) => x !== name) : [...state.favs, name];
    store.set('favs', state.favs);
    if (isFav(name)) Sound.confirm();
    renderFavButtons();
    renderFilters();
    renderInfo();
  }

  function renderFavList() {
    const ul = $('fav-list');
    if (!state.favs.length) {
      ul.replaceChildren(el('li', { class: 'empty', text: '还没有收藏。在结果卡片右上角点 ☆ 就能收藏。' }));
      return;
    }
    ul.replaceChildren(...state.favs.map((n) => el('li', {},
      n,
      el('button', { type: 'button', 'aria-label': '取消收藏 ' + n, text: '×', onclick: () => { toggleFav(n); renderFavList(); } }),
    )));
  }

  const outScanned = () => state.mode === 'out' && scan.status === 'done';
  // 常见程度：3 = 几乎每条街都有，2 = 大多数商圈有，1 = 只在大城市或特定地区常见
  const POP_WEIGHT = { 1: 0.3, 2: 1, 3: 2 };
  const popWeight = (d) => POP_WEIGHT[d.pop] || 1;

  function cloudDishes() {
    if (inGroup()) return groupUniverse(group.mode).filter((d) => group.remaining.has(d.name) && !tried().has(d.name));
    if (state.mode === 'out' && scan.status === 'loading') return []; // 扫描完成前不显示菜
    const scanned = outScanned();
    return modeDishes().filter((d) =>
      !state.blocked.includes(d.name)
      && Smart.fitsDiet(d, state.diet)
      && (!scanned || scan.byDish.has(d.name)));
  }

  // 可以抽的菜：词云里的菜，再尽量避开最近吃过的
  function candidates() {
    if (inGroup()) return cloudDishes().filter((d) => !group.vetoes.has(d.name));
    let list = cloudDishes();
    // 换掉过的菜先不抽；都换过一轮了，就重新开始，不再弹「都不想吃」
    let fresh = list.filter((d) => !tried().has(d.name));
    if (!fresh.length && list.length) {
      tried().clear();
      cloudWords.forEach((n) => n.classList.remove('seen'));
      fresh = list;
    }
    list = fresh;
    if (state.avoidRecent) {
      const since = Date.now() - RECENT_DAYS * 864e5;
      const recent = new Set(state.history.filter((h) => h.t >= since).map((h) => h.name));
      const fresh = list.filter((d) => !recent.has(d.name));
      if (fresh.length) list = fresh; // 全吃过了就不避开了
    }
    return list;
  }

  /* ---------- 结果卡片 ---------- */
  function showDish(d) {
    const real = homeAll().concat(allDishes()).some((x) => x.name === d.name); // 「都不想吃？」这类提示卡不显示收藏和分享
    $('btn-fav').hidden = !real;
    $('btn-share').hidden = !real;
    $('dish-emoji').textContent = d.emoji;
    $('dish-name').textContent = d.name;
    $('dish-cat').textContent = d.cat || '';
    $('dish-desc').textContent = d.desc || '';
  }

  function pop() {
    const h = $('hero');
    h.classList.remove('landed');
    void h.offsetWidth; // 重新触发动画
    h.classList.add('landed');
  }

  function setStatus(text, isError = false) {
    const s = $('status');
    s.textContent = text || '';
    s.classList.toggle('error', isError);
  }

  function setBusy(b) {
    run.busy = b;
    ['btn-start', 'btn-next-shop', 'btn-next-dish'].forEach((id) => { $(id).disabled = b; });
  }

  function setScanInfo(text, { error = false, link = false } = {}) {
    scan.info = { text, error, link };
    renderInfo();
  }

  function dietText() {
    const on = Smart.DIETS.filter((x) => state.diet[x.key]).map((x) => x.label.replace(/^\S+\s/, ''));
    return on.length ? '忌口：' + on.join('、') : '';
  }

  function renderInfo() {
    const mode = MODES[state.mode];
    const info = inGroup() ? { text: '一起选进行中：大家各自划掉不想吃的，最后在剩下的里抽', error: false, link: false }
      : mode.info ? { text: mode.info(), error: false, link: false } : (scan.info || { text: '' });
    const slot = Smart.SLOTS[Smart.slotOf()];
    // 手机屏幕窄：时段只说「晚饭时间」，不展开解释
    const narrow = window.innerWidth < 600;
    const slotText = slot ? slot.icon + ' ' + slot.label + (narrow ? '' : '，' + slot.tip) : '';
    const parts = [slotText, info.text, dietText()].filter(Boolean);
    $('scan-text').textContent = parts.join(' · ');
    $('scan-info').classList.toggle('error', !!info.error);
    $('btn-hint-settings').hidden = !info.link;
  }

  function renderStage() {
    const scanning = state.mode === 'out' && scan.status === 'loading';
    $('stage').classList.toggle('scanning', scanning);
    $('btn-start').disabled = scanning || run.busy;
    if (scanning) setStartLabel('🔍', '正在找附近');
    else setStartLabel(MODES[state.mode].emoji, inGroup() ? '在剩下的里抽' : '帮我决定');
    renderInfo();
  }

  function setStartLabel(emoji, text) {
    $('btn-start').querySelector('.start-emoji').textContent = emoji;
    $('btn-start').querySelector('.start-text').textContent = text;
  }

  /* ---------- 词云 ---------- */
  const FILLERS = ['🍙', '🍤', '🥟', '🍜', '🌶️', '🍢', '🥢', '🍚', '🧋', '🍡', '🍱', '🫕', '🍗', '🍳', '🥬', '🍄', '🦀', '🥩', '🍉', '🥐', '🧄', '🍋'];
  const cloudWords = new Map();   // 菜名 → 词云里的元素
  let lastLayout = null;          // 上次排版时词云区域的大小

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // 词云上的店数：先是扫描时认出的数量，点开某道菜专门搜过之后换成那次搜到的数量
  function countText(name) {
    const real = scan.dishCache && scan.dishCache.get(name);
    if (real) return String(real.total);
    if (scan.liveCounts) return ''; // 还没数完的先不显示，免得先显示 4、点进去又变成 80
    return String((scan.byDish.get(name) || []).length);
  }
  function updateWordCount(name) {
    const sup = cloudWords.get(name) && cloudWords.get(name).querySelector('.cnt');
    if (sup) sup.textContent = countText(name);
  }

  // 沿螺旋线从中心往外摆放，不重叠；中间留出按钮的位置
  function layoutCloud() {
    const box = $('cloud');
    const W = box.clientWidth;
    const H = box.clientHeight;
    box.replaceChildren();
    cloudWords.clear();
    lastLayout = { w: W, h: H };
    if (!W || !H) return;

    const small = W < 600;
    const btnR = small ? 92 : 112;
    const placed = [{ x: W / 2 - btnR, y: H / 2 - btnR, w: btnR * 2, h: btnR * 2 }];
    const aspect = W / H;
    const hits = (r) => placed.some((p) => r.x < p.x + p.w && r.x + r.w > p.x && r.y < p.y + p.h && r.y + r.h > p.y);

    function place(node, gap) {
      node.style.visibility = 'hidden';
      box.append(node);
      const w = node.offsetWidth + gap;
      const h = node.offsetHeight + gap;
      const start = Math.random() * Math.PI * 2;
      for (let t = 0; t < 1400; t++) {
        const a = start + t * 0.3;
        const r = 2.4 * t * 0.3 + btnR * 0.6;
        const x = W / 2 + r * Math.cos(a) * Math.max(1, aspect * 0.85) - w / 2;
        const y = H / 2 + r * Math.sin(a) - h / 2;
        if (x < 4 || y < 4 || x + w > W - 4 || y + h > H - 4) {
          if (r > Math.max(W, H)) break;
          continue;
        }
        const rect = { x, y, w, h };
        if (!hits(rect)) {
          placed.push(rect);
          node.style.left = x + gap / 2 + 'px';
          node.style.top = y + gap / 2 + 'px';
          node.style.visibility = '';
          return true;
        }
      }
      node.remove();
      return false;
    }

    const scanned = outScanned();
    const dishes = cloudDishes();
    // 菜少的时候（一起选、筛选后）字放大一点，不显得空
    const boost = dishes.length < 12 ? 1.6 : dishes.length < 25 ? 1.25 : 1;
    const [minS, maxS] = (small ? [14, 26] : [16, 44]).map((v) => Math.round(v * boost));
    const maxCount = scanned ? Math.max(...dishes.map((d) => scan.byDish.get(d.name).length), 1) : 1;

    shuffle(dishes)
      .map((d) => {
        const count = scanned ? scan.byDish.get(d.name).length : 0;
        // 扫描过：店越多字越大；出去吃没扫描：越常见字越大；在家吃：随机大小
        const size = scanned
          ? minS + (maxS - minS) * Math.sqrt(count / maxCount)
          : state.mode === 'out' && !inGroup()
            ? minS + (maxS - minS) * ((d.pop || 2) - 1 + Math.random()) / 3
            : minS + (maxS - minS) * Math.random() * 0.8;
        return { d, count, size: Math.round(size) };
      })
      .sort((a, b) => b.size - a.size) // 大字先放，靠近中间
      .forEach(({ d, size }, i) => {
        const node = el('span', { class: 'word c' + (i % 6), 'data-name': d.name }, d.emoji + ' ' + d.name,
          scanned ? el('sup', { class: 'cnt', text: countText(d.name) }) : null);
        node.style.fontSize = size + 'px';
        if (inGroup() && group.vetoes.has(d.name)) node.classList.add('veto');
        if (!inGroup() && tried().has(d.name)) node.classList.add('seen');
        // 放不下就缩小字号再试，菜少、字大的时候也不会有菜被漏掉
        let fs = size;
        let ok = place(node, small ? 6 : 10);
        while (!ok && fs > minS * 0.7) {
          fs = Math.round(fs * 0.8);
          node.style.fontSize = fs + 'px';
          ok = place(node, small ? 6 : 10);
        }
        if (ok) cloudWords.set(d.name, node);
      });

    // 用小 emoji 把空白填满，看起来更"满"
    const fillerCount = Math.round((W * H) / (small ? 9000 : 12000));
    for (let i = 0; i < fillerCount; i++) {
      const node = el('span', { class: 'filler' }, randomOf(FILLERS));
      node.style.fontSize = (14 + Math.random() * 14) + 'px';
      node.style.transform = 'rotate(' + Math.round(Math.random() * 40 - 20) + 'deg)';
      place(node, 4);
    }

    if (run.dish && !$('hero').hidden) markChosen(run.dish.name);
  }

  function markChosen(name) {
    cloudWords.forEach((n) => n.classList.remove('chosen', 'hit', 'chosen-hidden'));
    const n = cloudWords.get(name);
    if (!n) return;
    n.classList.add('chosen');
    // 高亮的菜名浮在结果上面；如果刚好压到中间的文字或按钮，就先藏起来，免得挡字
    requestAnimationFrame(() => {
      if ($('hero').hidden) return;
      const r = n.getBoundingClientRect();
      const blocks = [...$('hero').children].filter((c) => !c.hidden && c.offsetHeight);
      const hit = blocks.some((c) => {
        const b = c.getBoundingClientRect();
        return r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top;
      });
      n.classList.toggle('chosen-hidden', hit);
    });
  }

  // 换掉的菜：缩小淡出，然后从词云里拿掉
  function vanish(name) {
    const n = cloudWords.get(name);
    if (!n) return;
    cloudWords.delete(name);
    n.classList.remove('chosen', 'hit');
    n.classList.add('vanish');
    Sound.whoosh();
    setTimeout(() => n.remove(), 450);
  }

  // 抽奖动画：词云里的菜轮流亮起，直到调用返回的 stop()
  function startRoll() {
    const words = [...cloudWords.values()].filter((n) => !n.classList.contains('veto'));
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const stage = $('stage');
    stage.classList.add('rolling');
    if (!words.length || reduce) return () => stage.classList.remove('rolling');
    let prev = null;
    const t = setInterval(() => {
      if (prev) prev.classList.remove('hit');
      prev = randomOf(words);
      prev.classList.add('hit');
      Sound.tick();
    }, 90);
    return () => {
      clearInterval(t);
      if (prev) prev.classList.remove('hit');
      stage.classList.remove('rolling');
    };
  }

  function showResult() {
    // 结果卡片算二级页面：记一条历史，手机侧滑返回、浏览器返回键都能回到词云
    if (!run.resultPushed) {
      history.pushState({ result: true }, '');
      run.resultPushed = true;
    }
    $('hero').hidden = false;
    $('stage').classList.add('has-result');
  }

  function closeResult() {
    if (run.busy) return;
    resetResult();
    closeResultView();
  }

  function closeResultView() {
    if (run.busy) return;
    // 不是从返回键关的（比如切标签、点空白），也把那条历史退掉，免得之后要多按一次返回
    if (run.resultPushed) { run.resultPushed = false; history.back(); }
    $('hero').hidden = true;
    $('stage').classList.remove('has-result');
    cloudWords.forEach((n) => n.classList.remove('chosen'));
    Sound.startIdle();
  }

  /* ---------- 访问统计 ---------- */
  // 只有部署时配置了百度统计的站点 ID 才会加载，否则什么都不发。只记录「点了哪个功能」，不记录菜名、位置和 Key。
  const tongjiId = String((window.APP_CONFIG || {}).baiduTongji || '').replace(/[^0-9a-f]/gi, '');
  function loadAnalytics() {
    if (!tongjiId) return;
    window._hmt = window._hmt || [];
    const s = document.createElement('script');
    s.src = 'https://hm.baidu.com/hm.js?' + tongjiId;
    s.async = true;
    document.head.append(s);
    const note = document.querySelector('footer .stats-note');
    if (note) note.hidden = false;
  }
  function track(action, label) {
    if (!tongjiId || !window._hmt) return;
    try { window._hmt.push(['_trackEvent', state.mode === 'home' ? '在家吃' : '出去吃', action, label || '']); } catch { /* 忽略 */ }
  }

  /* ---------- 配置 ---------- */
  function getConfig() {
    const file = window.APP_CONFIG || {};
    const local = store.get('amap', {});
    if (local.amapKey) return { amapKey: local.amapKey, amapSecurityCode: local.amapSecurityCode || '', source: 'local' };
    if (file.amapKey) return { amapKey: file.amapKey, amapSecurityCode: file.amapSecurityCode || '', source: 'file', dailyScans: file.dailyScans };
    return { amapKey: '', amapSecurityCode: '', source: 'none' };
  }

  /* ---------- 公用 Key 的额度保护 ---------- */
  // 网站公用的 Key（config.js 里的）额度有限：每人每天限次；高德说额度用完了，当天就不再请求
  const today = () => new Date().toDateString();
  const isShared = (cfg) => cfg.source === 'file';
  function dailyLimit(cfg) {
    const n = parseInt(cfg.dailyScans, 10);
    return n > 0 ? n : DEFAULT_DAILY_SCANS;
  }
  function scansUsed() {
    const q = store.get('scanQuota', {});
    return q.d === today() ? q.n || 0 : 0;
  }
  function countScan() { store.set('scanQuota', { d: today(), n: scansUsed() + 1 }); }
  const amapOutToday = () => store.get('amapOut', '') === today();

  // 把高德的错误代码翻译成人话；kind: quota（额度用完）| busy（太多人同时用）| key（Key 配置不对）
  function amapError(info) {
    const code = String(info || '');
    if (/OVER_LIMIT|QUOTA|RUN_OUT|DAILY_QUERY/.test(code)) {
      return Object.assign(new Error('高德的附近搜索名额暂时用完了'), { kind: 'quota' });
    }
    if (/QPS|TOO_FREQUENT/.test(code)) {
      return Object.assign(new Error('现在用的人有点多，过一会儿再试'), { kind: 'busy' });
    }
    if (/INVALID_USER|DOMAIN|SCODE|PLAT_NOMATCH|PRIVILEGES|INVALID_PARAMS/.test(code)) {
      return Object.assign(new Error('高德 Key 设置不对（检查 Key 类型、安全密钥和域名白名单）'), { kind: 'key' });
    }
    return new Error('搜索附近餐厅失败（' + (code || '未知错误') + '）');
  }

  /* ---------- 高德地图 ---------- */
  let amapPromise = null;
  let map = null;
  let meMarker = null;
  let shopMarker = null;

  function loadAmap(cfg) {
    if (window.AMap && window.AMap.PlaceSearch) return Promise.resolve(window.AMap);
    if (amapPromise) return amapPromise;
    if (cfg.amapSecurityCode) window._AMapSecurityConfig = { securityJsCode: cfg.amapSecurityCode };

    amapPromise = new Promise((resolve, reject) => {
      const cb = '__wteAmapReady';
      // Key 无效时高德不会回调，只能靠超时判断
      const timer = setTimeout(() => fail('高德地图加载失败：请检查 Key 是否正确、是否为「Web端(JS API)」类型、当前网址是否在域名白名单里'), 10000);
      function fail(msg) {
        clearTimeout(timer);
        amapPromise = null;
        reject(new Error(msg));
      }
      window[cb] = () => { clearTimeout(timer); resolve(window.AMap); };
      const s = document.createElement('script');
      s.src = 'https://webapi.amap.com/maps?v=2.0'
        + '&key=' + encodeURIComponent(cfg.amapKey)
        + '&plugin=AMap.PlaceSearch,AMap.Geolocation,AMap.CitySearch'
        + '&callback=' + cb;
      s.onerror = () => { s.remove(); fail('高德地图脚本加载失败，请检查网络'); };
      document.head.append(s);
    });
    return amapPromise;
  }

  function locate() {
    return new Promise((resolve, reject) => {
      const geo = new AMap.Geolocation({ enableHighAccuracy: true, timeout: 10000 });
      geo.getCurrentPosition((status, result) => {
        if (status === 'complete' && result.position) return resolve({ center: result.position, approx: false });
        // 精确定位失败时，退回到 IP 所在城市
        new AMap.CitySearch().getLocalCity((s2, r2) => {
          if (s2 === 'complete' && r2 && r2.bounds) resolve({ center: r2.bounds.getCenter(), approx: true, city: r2.city });
          else reject(new Error('定位失败：请允许浏览器获取位置（页面需要通过 https 或 localhost 打开）'));
        });
      });
    });
  }

  function searchPage(center, radius, page) {
    return new Promise((resolve, reject) => {
      const ps = new AMap.PlaceSearch({ type: '餐饮服务', pageSize: SCAN_PAGE_SIZE, pageIndex: page, extensions: 'all' });
      ps.searchNearBy('', center, radius, (status, result) => {
        if (status === 'complete') return resolve((result.poiList && result.poiList.pois) || []);
        if (status === 'no_data') return resolve([]);
        const info = typeof result === 'string' ? result : (result && result.info) || '';
        reject(amapError(info));
      });
    });
  }

  // 按菜名搜附近的店（一页 50 家，离你近的在前），同时拿到范围内一共有多少家
  function keywordNearby(keyword, center, radius, type) {
    return new Promise((resolve, reject) => {
      const ps = new AMap.PlaceSearch({ type: type || '餐饮服务', pageSize: 50, pageIndex: 1, extensions: 'all' });
      ps.searchNearBy(keyword, center, radius, (status, result) => {
        if (status === 'complete') {
          const list = (result.poiList && result.poiList.pois) || [];
          return resolve({ pois: list, count: Number(result.poiList && result.poiList.count) || list.length });
        }
        if (status === 'no_data') return resolve({ pois: [], count: 0 });
        reject(amapError(typeof result === 'string' ? result : (result && result.info) || ''));
      });
    });
  }

  // 翻几页，把附近的餐厅尽量拿全
  async function searchAllNearby(center, radius, pages, onPage) {
    const all = [];
    const seen = new Set();
    for (let page = 1; page <= pages; page++) {
      const pois = await searchPage(center, radius, page);
      for (const p of pois) {
        if (!p || !p.location || seen.has(p.id)) continue;
        seen.add(p.id);
        all.push(p);
      }
      if (onPage) onPage(all.length);
      if (pois.length < SCAN_PAGE_SIZE) break;
    }
    return all;
  }

  // 高德返回的空字段有时是 [] 或 ''
  function field(v) {
    if (v == null || Array.isArray(v)) return '';
    return String(v).trim();
  }
  function num(v) {
    const n = parseFloat(field(v));
    return isFinite(n) && n > 0 ? n : null;
  }

  // 一家店属于哪一类：只看高德给这家店标的分类，不按店名猜。
  // 高德的分类形如「餐饮服务;中餐厅;湖南菜(湘菜)」；中餐厅、外国餐厅下面按第三级（具体菜系）分，
  // 其他（快餐厅、甜品店……）按第二级分；快餐厅下面的第三级多是连锁品牌名，统一算「快餐厅」，只有茶餐厅单独一类
  function amapCategory(p) {
    const parts = field(p.type).split('|')[0].split(';').map((x) => x.trim());
    if (parts[0] !== '餐饮服务' || !parts[1]) return '';
    const [, l2, l3] = parts;
    if ((l2 === '中餐厅' || l2 === '外国餐厅') && l3 && l3 !== l2) return l3;
    if (l3 === '茶餐厅') return '茶餐厅';
    return l2;
  }

  // 高德分类 → 词云里的一类；表里没有的，用高德的名字现做一类
  function categoryFor(amap) {
    if (!amap) return null;
    const known = allDishes().find((d) => d.amap === amap);
    if (known) return known;
    const name = amap.replace(/\(.*?\)/g, '').replace(/菜品餐厅$|风味$/, '菜').replace('/', '') || amap;
    let extra = (scan.extraCats || []).find((d) => d.amap === amap);
    if (!extra) {
      extra = { name, emoji: '🍽️', cat: '其他', amap, kw: name, pop: 1, desc: '' };
      scan.extraCats = [...(scan.extraCats || []), extra];
    }
    return extra;
  }

  // 把附近的店按高德分类归好
  function classify(pois) {
    const byDish = new Map();
    let matched = 0;
    for (const p of pois) {
      const d = categoryFor(amapCategory(p));
      if (!d) continue;
      matched++;
      if (!byDish.has(d.name)) byDish.set(d.name, []);
      byDish.get(d.name).push(p);
    }
    return { byDish, matched };
  }

  async function startScan() {
    const cfg = getConfig();
    if (!cfg.amapKey) {
      scan.status = 'nokey';
      if (state.mode === 'out') layoutCloud();
      setScanInfo('选好菜，去高德找附近的店');
      return;
    }

    const shared = isShared(cfg);
    const cacheKey = cfg.amapKey + '|' + state.radius;
    const cached = scanCache && scanCache.key === cacheKey && Date.now() - scanCache.t < SCAN_CACHE_MS ? scanCache : null;
    // 公用 Key：高德今天已经说额度用完了，或者这个人今天的次数用完了，就不再请求，直接用内置菜单
    if (!cached && shared && (amapOutToday() || scansUsed() >= dailyLimit(cfg))) {
      scan.status = 'nokey';
      if (state.mode === 'out') layoutCloud();
      setScanInfo(amapOutToday()
        ? '今天附近搜索的名额用完了，先从内置菜单里选，再去高德找店'
        : '今天的附近扫描次数用完了（每人每天 ' + dailyLimit(cfg) + ' 次），先从内置菜单里选，再去高德找店');
      return;
    }

    scan.status = 'loading';
    if (state.mode === 'out') { closeResult(); layoutCloud(); }
    renderStage();
    setScanInfo(cached ? '正在整理附近的店…' : '正在定位…');

    try {
      let loc, radius, pois, result;
      scan.extraCats = []; // 这次扫描遇到的、表里没有的高德分类
      if (cached) {
        ({ loc, radius, pois } = cached);
        result = classify(pois);
      } else {
        await loadAmap(cfg);
        loc = await locate();
        radius = state.radius;
        const pages = shared ? SHARED_SCAN_PAGES : SCAN_PAGES;
        if (shared) countScan();
        setScanInfo('正在搜 ' + fmtDist(radius) + '内的餐厅…');
        const progress = (n) => setScanInfo('正在搜附近的餐厅… 已找到 ' + n + ' 家');
        pois = await searchAllNearby(loc.center, radius, pages, progress);
        result = classify(pois);
        if (result.byDish.size < MIN_KINDS && radius < 5000) {
          radius = Math.min(radius * 2, 5000);
          setScanInfo('附近吃的不多，扩大到 ' + fmtDist(radius) + ' 再找找…');
          pois = await searchAllNearby(loc.center, radius, pages, progress);
          result = classify(pois);
        }
        scanCache = { key: cacheKey, t: Date.now(), loc, radius, pois };
      }

      // 每类的真实店数也跟着扫描结果缓存 10 分钟，来回切换不用重新数
      const dishCache = (cached && cached.dishCache) || new Map();
      if (scanCache && scanCache.key === cacheKey) scanCache.dishCache = dishCache;
      Object.assign(scan, { loc, radius, total: pois.length, byDish: result.byDish, dishCache, pending: new Map(),
        liveCounts: !shared, token: (scan.token || 0) + 1 });
      // 高德按距离返回，扫到的只是离你最近的一批店；如实说明覆盖到多远
      const farthest = Math.max(0, ...pois.map((p) => Number(p.distance) || 0));
      if (!result.byDish.size) {
        scan.status = 'empty';
        setScanInfo('附近 ' + fmtDist(radius) + '内没认出能吃的店，先用内置菜单');
      } else {
        scan.status = 'done';
        setScanInfo((loc.approx ? '没拿到精确位置，按「' + (loc.city || '所在城市') + '」中心估算 · ' : '')
          + '按离你最近的 ' + pois.length + ' 家餐厅（约 ' + fmtDist(farthest || radius) + '内）分出 ' + result.byDish.size + ' 类'
          + (shared ? ' · 数字是认出的店数，点菜名会再搜一遍、更新成准确的数' : ' · 正在逐个统计每类附近有几家')
          + (shared && !cached ? ' · 今天还能扫 ' + Math.max(0, dailyLimit(cfg) - scansUsed()) + ' 次' : ''));
      }
    } catch (err) {
      scan.status = 'error';
      scan.error = err.message;
      if (err.kind === 'quota' && shared) store.set('amapOut', today());
      // 用网站公用 Key 时，额度和繁忙不是用户的问题，不提示去配置 Key
      const userFixable = !shared || err.kind === 'key';
      setScanInfo(err.message + '。先从内置菜单里选，再去高德找店', { error: userFixable, link: userFixable && !shared });
    } finally {
      renderStage();
      if (state.mode === 'out') layoutCloud();
      if (scan.status === 'done' && scan.liveCounts) countAll(scan.token);
    }
  }

  // 扫描完后，把词云里每一类在范围内有几家逐个数出来（每类搜一次），数字一个个出现。
  // 字大的先数；同时最多 3 个请求；重新扫描了就停下；遇到额度、网络问题也停下，没数到的就先不显示数字
  async function countAll(token) {
    const names = [...cloudWords.entries()]
      .sort((a, b) => parseFloat(b[1].style.fontSize) - parseFloat(a[1].style.fontSize))
      .map(([name]) => name);
    const dishes = allDishes();
    let i = 0;
    let stop = false;
    const worker = async () => {
      while (!stop && i < names.length) {
        const name = names[i++];
        const dish = dishes.find((d) => d.name === name);
        if (!dish || scan.dishCache.has(dish.name)) continue;
        if (token !== scan.token || scan.status !== 'done') { stop = true; return; }
        const found = await searchDishNearby(dish);
        if (found.failed) stop = true;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (token === scan.token && scan.status === 'done' && !stop) {
      setScanInfo(scan.info.text.replace(' · 正在逐个统计每类附近有几家', ' · 数字是 ' + fmtDist(scan.radius) + '内这一类的店数'));
    }
  }

  /* ---------- 推荐打分 ---------- */
  function rankShops(pois, radius, approx) {
    const shops = pois.map((p) => ({
      id: p.id,
      name: p.name,
      address: field(p.address),
      location: p.location,
      distance: Number(p.distance) || 0,
      tel: field(p.tel).split(';')[0].trim(),
      rating: num(p.biz_ext && p.biz_ext.rating),
      cost: num(p.biz_ext && p.biz_ext.cost),
    }));

    let pool = shops.filter((s) => s.rating == null || s.rating >= MIN_RATING);
    if (!pool.length) pool = shops;
    const excluded = shops.length - pool.length;
    // 设了人均上限：超预算的店不推荐（没标人均的店留着）；全都超了就照常推荐，并提示一下
    let overBudget = 0;
    if (state.budget) {
      const ok = pool.filter((s) => s.cost == null || s.cost <= state.budget);
      overBudget = pool.length - ok.length;
      if (ok.length) pool = ok; else overBudget = -1;
    }
    pool.excluded = excluded;
    pool.overBudget = overBudget;

    const costs = pool.map((s) => s.cost).filter((c) => c != null);
    const minC = Math.min(...costs);
    const maxC = Math.max(...costs);
    const maxD = Math.max(radius, ...pool.map((s) => s.distance));
    const ratings = pool.map((s) => s.rating).filter((r) => r != null);
    const avgR = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;
    const avgC = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null;

    for (const s of pool) {
      const r = s.rating == null ? 0.35 : clamp01((s.rating - 3) / 2);     // 3 分→0，5 分→1
      const d = clamp01(1 - s.distance / maxD);
      const c = s.cost == null || maxC === minC ? 0.5 : 1 - (s.cost - minC) / (maxC - minC);
      s.score = WEIGHTS.rating * r + WEIGHTS.distance * d + WEIGHTS.cost * c;
    }
    pool.sort((a, b) => b.score - a.score);

    // 推荐理由：每一条都带数字，并和附近同类店对比
    const byDist = [...pool].sort((a, b) => a.distance - b.distance);
    const byRating = [...pool].filter((s) => s.rating != null).sort((a, b) => b.rating - a.rating);
    const total = pool.length;
    pool.forEach((s, i) => {
      const reasons = [];
      // 先说最关心的距离，再说评分、人均；没有的数据就不提，免得满屏「暂无」
      if (!approx) {
        const rank = byDist.indexOf(s) + 1;
        let t = fmtDist(s.distance);
        if (s.distance <= 1500) t += '，走路约 ' + Math.max(1, Math.round(s.distance / 80)) + ' 分钟';
        if (total >= 2 && rank === 1) t += '，最近的一家';
        reasons.push({ icon: '📍', text: t });
      }
      if (s.rating != null) {
        let t = '高德评分 ' + s.rating.toFixed(1);
        if (ratings.length >= 2) {
          const diff = s.rating - avgR;
          t += byRating[0] === s ? '，附近这类店里最高'
            : diff >= 0.05 ? '，比附近平均高 ' + diff.toFixed(1)
            : '';
        }
        reasons.push({ icon: '⭐', text: t });
      }
      if (s.cost != null) {
        let t = '人均 ¥' + Math.round(s.cost);
        if (costs.length >= 2) {
          const diff = Math.round(avgC - s.cost);
          t += diff >= 3 ? '，比附近便宜 ¥' + diff : diff <= -3 ? '，比附近贵 ¥' + (-diff) : '';
        }
        reasons.push({ icon: '💰', text: t });
      }
      if (total >= 2) reasons.push({ icon: '🏆', text: '综合距离、评分、人均，' + total + ' 家里排第 ' + (i + 1) });
      s.reasons = reasons;
    });
    return pool;
  }

  /* ---------- 主流程 ---------- */
  function fmtDist(m) {
    m = Number(m);
    return m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(m % 1000 ? 1 : 0) + ' 公里';
  }

  function lngLat(loc) {
    return {
      lng: typeof loc.getLng === 'function' ? loc.getLng() : loc.lng,
      lat: typeof loc.getLat === 'function' ? loc.getLat() : loc.lat,
    };
  }

  function amapSearchUrl(kw, loc) {
    const c = loc && loc.center ? lngLat(loc.center) : null;
    return 'https://uri.amap.com/search?keyword=' + encodeURIComponent(kw)
      + (c ? '&center=' + c.lng + ',' + c.lat : '')
      + '&view=map&src=' + SRC + '&callnative=1';
  }

  function amapNavUrl(shop) {
    const { lng, lat } = lngLat(shop.location);
    const mode = shop.distance > 1500 ? 'car' : 'walk';
    return 'https://uri.amap.com/navigation?to=' + lng + ',' + lat + ',' + encodeURIComponent(shop.name)
      + '&mode=' + mode + '&src=' + SRC + '&callnative=1';
  }

  function resetResult() {
    $('shop').hidden = true;
    $('recipe').hidden = true;
    $('btn-cook').hidden = true;
    $('btn-cook').disabled = false;
    $('btn-nav').hidden = true;
    $('btn-reset').hidden = true;
    $('swap').hidden = true;
    $('btn-next-shop').hidden = false;
    $('map').hidden = true;
    run.shops = [];
    setStatus('');
  }

  async function decide() {
    if (run.busy || (state.mode === 'out' && scan.status === 'loading')) return;
    let list = candidates();
    if (!list.length) { showAllGone(); return; }
    track('帮我决定', state.mode === 'out' ? (getConfig().amapKey ? '有Key' : '无Key') : '');
    // 菜太多时屏幕放不下，只从词云里显示出来的菜里抽，保证抽中的菜能亮起来
    let visible = list.filter((d) => cloudWords.has(d.name));
    if (!visible.length) {
      // 词云里的都换完了，但还有没显示出来的菜：重新排一次，把它们换上来
      layoutCloud();
      visible = list.filter((d) => cloudWords.has(d.name));
    }
    if (visible.length) list = visible;

    setBusy(true);
    Sound.stopIdle();
    resetResult();
    $('hero').hidden = true;
    $('stage').classList.remove('has-result');
    cloudWords.forEach((n) => n.classList.remove('chosen'));

    const stopRoll = startRoll();
    await sleep(900);
    stopRoll();

    // 按当前时间段，合适的菜更容易被抽到；选了「我有…」时，用上的食材越多越容易被抽到
    // 出去吃但没扫描附近（没 Key）：不知道附近有什么，街上常见的菜多抽，少见的少抽，免得去高德一搜附近没有
    const pantryBoost = state.mode === 'home' && state.homeFilter === 'pantry'
      ? (d) => Math.pow(Smart.pantryHits(d, state.pantry).length, 2) / Math.pow(1 + Smart.missingMains(d, state.pantry).length, 2)
      : state.mode === 'out' && !outScanned() ? popWeight : null;
    const dish = Smart.pick(list, Smart.slotOf(), pantryBoost);
    await presentDish(dish);
    setBusy(false);
  }

  // 亮出一道菜：在家吃给做法，出去吃专门搜一次这道菜在附近的店
  async function presentDish(dish) {
    landDish(dish);
    if (state.mode === 'home') { showRecipe(dish); return; }
    if (scan.status !== 'done') { showNoKeyResult(dish); return; }
    setStatus('正在找附近的' + dish.name + '…');
    const found = await searchDishNearby(dish);
    if (run.dish !== dish) return; // 等搜索的时候用户已经换了别的菜
    if (!found.pois.length) { showNoKeyResult(dish); setStatus('附近 ' + fmtDist(scan.radius) + '内没找到' + dish.name + '，可以去高德再搜搜'); return; }
    run.shops = rankShops(found.pois, scan.radius, scan.loc.approx);
    run.shops.total = found.total;
    run.shops.more = found.more;
    run.idx = 0;
    showShop();
  }

  // 点词云里的菜名：直接选这道，不用摇
  async function pickByName(name) {
    if (run.busy || (state.mode === 'out' && scan.status === 'loading')) return;
    const dish = modeDishes().find((d) => d.name === name);
    if (!dish) return;
    track('点类别');
    setBusy(true);
    Sound.stopIdle();
    resetResult();
    await presentDish(dish);
    setBusy(false);
  }

  // 扫描只拿到离你最近的一批店，选中一道菜后，再按菜名在整个范围里专门搜一次，店数才准
  function searchDishNearby(dish) {
    if (scan.dishCache && scan.dishCache.has(dish.name)) return Promise.resolve(scan.dishCache.get(dish.name));
    // 后台正在数这一类时用户刚好点了它，就等同一个请求，不重复搜
    if (scan.pending && scan.pending.has(dish.name)) return scan.pending.get(dish.name);
    const job = searchDishNearbyNow(dish).finally(() => scan.pending && scan.pending.delete(dish.name));
    if (scan.pending) scan.pending.set(dish.name, job);
    return job;
  }

  async function searchDishNearbyNow(dish) {
    const sample = scan.byDish.get(dish.name) || [];
    let pois = [...sample];
    let total = sample.length;
    let more = false;
    // 菜系类直接按高德的分类搜：高德会告诉我们范围内这一类一共多少家，数是准的
    if (dish.amap) {
      try {
        const r = await keywordNearby('', scan.loc.center, scan.radius, dish.amap);
        if (r.pois.length) {
          // 按「中餐厅」这种大类搜，高德会把下面的川菜、湘菜也带出来；只留下确实归在这一类的，
          // 混了别的类时，按这一页的比例估算总数
          const seen = new Set(pois.map((p) => p.id));
          let own = 0;
          r.pois.forEach((p) => {
            if (!p || !p.location) return;
            const c = categoryFor(amapCategory(p));
            if (c && c.name !== dish.name) return;
            own++;
            if (!seen.has(p.id)) { seen.add(p.id); pois.push(p); }
          });
          pois.sort((a, b) => (Number(a.distance) || 0) - (Number(b.distance) || 0));
          const mixed = own < r.pois.length;
          const total = mixed ? Math.max(pois.length, Math.round(r.count * own / r.pois.length)) : Math.max(r.count, pois.length);
          const exact = { pois, total, more: mixed && r.count > r.pois.length };
          if (scan.dishCache) scan.dishCache.set(dish.name, exact);
          updateWordCount(dish.name);
          return exact;
        }
      } catch { /* 按分类搜失败，下面再按菜名搜一次 */ }
    }
    try {
      const r = await keywordNearby(dish.kw || dish.name, scan.loc.center, scan.radius);
      // 高德按关键词搜会带出一些不相干的店（比如搜火锅出来烧烤），只留下店名或高德分类确实沾边的。
      // 这里不要求「最像」：店名叫「XX小炒黄牛肉」、高德分类是「湖南菜(湘菜)」的，也算湘菜
      const seen = new Set(pois.map((p) => p.id));
      let related = 0;
      r.pois.forEach((p) => {
        if (!p || !p.location) return;
        const c = categoryFor(amapCategory(p));
        if (dish.amap && (!c || c.name !== dish.name)) return;
        related++;
        if (seen.has(p.id)) return;
        seen.add(p.id);
        pois.push(p);
      });
      // 高德一次最多给 50 家；还有更多页时，按这一页里相关店的比例估算范围内一共多少家
      more = r.count > r.pois.length;
      total = more && r.pois.length
        ? Math.max(pois.length, Math.round(r.count * related / r.pois.length))
        : pois.length;
    } catch {
      // 专门搜失败（额度、网络），这次就用扫描时认出来的那几家，不记进缓存，下次点还会再试
      pois.sort((a, b) => (Number(a.distance) || 0) - (Number(b.distance) || 0));
      return { pois, total, more, failed: true };
    }
    pois.sort((a, b) => (Number(a.distance) || 0) - (Number(b.distance) || 0));
    const found = { pois, total, more };
    if (scan.dishCache) scan.dishCache.set(dish.name, found);
    updateWordCount(dish.name);
    return found;
  }

  function landDish(dish) {
    run.dish = dish;
    renderFavButtons();
    Sound.stopIdle();
    Sound.land();
    showDish(dish);
    markChosen(dish.name);
    showResult();
    pop();
  }

  function showAllGone() {
    resetResult();
    run.dish = null;
    showDish({ emoji: '🤷', name: state.mode === 'home' ? '都不想做？' : '都不想吃？', cat: '', desc: '菜都被你换掉了。要不放回来，再挑一次？' });
    $('btn-reset').hidden = false;
    Sound.stopIdle();
    Sound.sad();
    showResult();
    pop();
  }

  function resetTried() {
    tried().clear();
    resetResult();
    closeResult();
    layoutCloud();
  }

  function showRecipe(dish) {
    const usePantry = state.homeFilter === 'pantry';
    const hits = usePantry ? Smart.pantryHits(dish, state.pantry) : [];
    const missing = usePantry ? Smart.missingMains(dish, state.pantry) : [];
    $('recipe-meta').replaceChildren(...[
      hits.length ? el('span', { class: 'hit-chip', text: '✅ 用到：' + hits.map((h) => h.key).join('、') + (missing.length ? '　🛒 还要买：' + missing.join('、') : '　不用另外买主料') }) : null,
      el('span', { text: '⏱ 用时 ' + dish.time }),
      el('span', { text: '难度：' + dish.level }),
      el('span', { text: '共 ' + dish.steps.length + ' 步' }),
      el('span', { text: '用料 ' + dish.ingredients.length + ' 样' }),
    ].filter(Boolean)); // 没选食材时，第一项是空的，要去掉
    $('recipe').hidden = false;
    $('btn-cook').textContent = run.cooked === dish.name ? '查看做法' : '就做这个';
    $('btn-cook').hidden = false;
    $('swap').hidden = false;
    $('btn-next-shop').hidden = true;
  }

  function showNoKeyResult(dish) {
    const nav = $('btn-nav');
    nav.href = amapSearchUrl(dish.kw);
    nav.textContent = '去高德找' + dish.name;
    nav.hidden = false;
    $('swap').hidden = false;
    $('btn-next-shop').hidden = true;  // 不知道具体是哪家店，就没有"换一家"
  }

  function showShop() {
    const s = run.shops[run.idx];
    $('shop-name').textContent = s.name;
    $('shop-meta').textContent = '为什么推荐这家';
    $('shop-reasons').replaceChildren(...s.reasons.map((r) => el('li', {},
      el('span', { class: 'r-icon', 'aria-hidden': 'true', text: r.icon }),
      el('span', { text: r.text }),
    )));
    $('shop-addr').replaceChildren(s.address,
      s.tel ? el('a', { class: 'shop-tel', href: 'tel:' + s.tel.replace(/[^\d+-]/g, ''), text: '📞 打电话问问' }) : '');
    $('shop').hidden = false;

    const nav = $('btn-nav');
    nav.href = amapNavUrl(s);
    nav.textContent = '就去这家';
    nav.hidden = false;
    $('swap').hidden = false;
    $('btn-next-shop').hidden = false;

    const left = run.shops.length - run.idx - 1;
    const parts = [];
    const total = run.shops.total || run.shops.length;
    parts.push(fmtDist(scan.radius) + '内' + (run.shops.more ? '约 ' : '共 ') + total + ' 家' + run.dish.name);
    if (run.shops.excluded) parts.push('排除了 ' + run.shops.excluded + ' 家评分低的');
    if (run.shops.overBudget > 0) parts.push(run.shops.overBudget + ' 家超过人均 ¥' + state.budget + '，没推荐');
    if (run.shops.overBudget === -1) parts.push('附近这类店都超过人均 ¥' + state.budget + '，先给你看最合适的');
    parts.push(left > 0 ? '还有 ' + left + ' 家可换' : '这是最后一家，再点「换一家」会换个菜');
    setStatus(parts.join(' · '));
    const all = el('a', { class: 'see-all', href: amapSearchUrl(run.dish.kw || run.dish.name, scan.loc), target: '_blank', rel: 'noopener', text: '在高德看全部 ›' });
    $('status').append(' ', all);

    drawMap(scan.loc, s);
  }

  function drawMap(loc, shop) {
    const box = $('map');
    box.hidden = false;
    if (!map) {
      map = new AMap.Map(box, { zoom: 16, dragEnable: true, zoomEnable: true });
    }
    if (!meMarker) {
      meMarker = new AMap.Marker({ content: '<div class="me-dot"></div>', offset: new AMap.Pixel(-11, -11), zIndex: 200, map });
    }
    meMarker.setPosition(loc.center);
    if (!shopMarker) {
      shopMarker = new AMap.Marker({ content: '<div class="pin"></div>', offset: new AMap.Pixel(-14, -32), zIndex: 300, map });
    }
    shopMarker.setPosition(shop.location);
    map.setFitView([meMarker, shopMarker], false, [50, 50, 50, 50], 17);
  }

  // 换掉当前的菜：标签留在词云里（变淡），再抽一道；一起选的时候才真的拿掉
  function dropCurrentDish() {
    if (!run.dish) return;
    tried().add(run.dish.name);
    if (inGroup()) { vanish(run.dish.name); return; }
    const n = cloudWords.get(run.dish.name);
    if (n) n.classList.add('seen');
  }

  function nextShop() {
    if (run.busy || !run.shops.length) return;
    if (run.idx + 1 >= run.shops.length) {
      // 这道菜附近的店都看过了，直接换个菜
      dropCurrentDish();
      decide();
      return;
    }
    run.idx++;
    showShop();
    pop();
  }

  function nextDish() {
    if (run.busy) return;
    dropCurrentDish();
    decide();
  }

  function recordGo() {
    if (!run.dish) return;
    Sound.confirm();
    const shop = run.shops[run.idx];
    state.history.unshift({ name: run.dish.name, shop: $('shop').hidden ? '' : (shop && shop.name) || '', t: Date.now() });
    state.history = state.history.slice(0, HISTORY_MAX);
    store.set('history', state.history);
  }

  /* ---------- 做法页 ---------- */
  function fmtMins(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (v < 1) return '约 ' + Math.round(v * 60) + ' 秒';
    if (v >= 60) {
      const h = Math.floor(v / 60);
      const m = Math.round(v % 60);
      return '约 ' + h + ' 小时' + (m ? ' ' + m + ' 分钟' : '');
    }
    return '约 ' + v + ' 分钟';
  }

  function fmtClock(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  const cook = { dish: null, timers: new Map(), open: false, pushed: false, wake: null };

  function clearTimers() {
    cook.timers.forEach((t) => clearInterval(t.iv));
    cook.timers.clear();
  }

  function toggleTimer(i, mins, btn) {
    // 时间到了再点一下：只是关掉提醒，恢复原样
    if (btn.classList.contains('ring')) {
      btn.classList.remove('ring');
      btn.textContent = '⏱ 计时';
      return;
    }
    const running = cook.timers.get(i);
    if (running) {
      clearInterval(running.iv);
      cook.timers.delete(i);
      btn.classList.remove('running', 'ring');
      btn.textContent = '⏱ 计时';
      return;
    }
    const end = Date.now() + mins * 60000;
    btn.classList.add('running');
    const update = () => {
      const left = end - Date.now();
      if (left > 0) { btn.textContent = '⏱ ' + fmtClock(left); return; }
      clearInterval(t.iv);
      cook.timers.delete(i);
      btn.classList.remove('running');
      btn.classList.add('ring');
      btn.textContent = '⏰ 时间到';
      Sound.alarm();
      if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 300]);
    };
    const t = { iv: setInterval(update, 250) };
    cook.timers.set(i, t);
    update();
  }

  function buildCook(dish) {
    clearTimers();
    cook.dish = dish;
    $('cook-emoji').textContent = dish.emoji;
    $('cook-cat').textContent = dish.cat || '';
    $('cook-name').textContent = dish.name;
    $('cook-desc').textContent = dish.desc || '';
    $('cook-meta').replaceChildren(
      el('span', { text: '⏱ 用时 ' + dish.time }),
      el('span', { text: '难度：' + dish.level }),
      el('span', { text: '共 ' + dish.steps.length + ' 步' }),
      el('span', { text: '用料 ' + dish.ingredients.length + ' 样' }),
    );
    renderServings();
    renderIngredients();
    const tips = Smart.safetyTips(dish);
    $('cook-safe').hidden = !tips.length;
    $('cook-safe-list').replaceChildren(...tips.map((t) => el('li', { text: t })));
    const steps = dish.steps.map((t, i) => {
      const mins = dish.mins ? dish.mins[i] : null;
      const li = el('li', { class: 'step' });
      const main = el('button', {
        class: 'step-main', type: 'button', 'aria-pressed': 'false',
        onclick: () => {
          const done = !li.classList.contains('done');
          li.classList.toggle('done', done);
          main.setAttribute('aria-pressed', String(done));
          const all = [...$('cook-steps').children].every((x) => x.classList.contains('done'));
          $('cook-done').hidden = !all;
          if (all) Sound.land();
        },
      },
        el('span', { class: 'step-num', text: String(i + 1) }),
        el('span', { class: 'step-body' },
          el('span', { class: 'step-text', text: t }),
          mins != null ? el('span', { class: 'step-time', text: fmtMins(mins) }) : null));
      li.append(main);
      // 一分钟以上的步骤可以计时
      if (typeof mins === 'number' && mins >= 1) {
        const btn = el('button', { class: 'timer', type: 'button', text: '⏱ 计时', 'aria-label': '第 ' + (i + 1) + ' 步计时 ' + fmtMins(mins) });
        btn.addEventListener('click', () => toggleTimer(i, mins, btn));
        li.append(btn);
      }
      return li;
    });
    $('cook-steps').replaceChildren(...steps);
    $('cook-done').hidden = true;
  }

  /* ---------- 人数换算 + 购物清单 ---------- */
  const BASE_SERVINGS = 2;                 // 食谱的用量按 2 人份写
  const COUNT_UNITS = '个只根颗片瓣块张条棵朵把罐盒包';
  let servings = Number(store.get('servings', BASE_SERVINGS)) || BASE_SERVINGS;

  const WHOLE_UNITS = '个条只头';           // 按个、条、只买的东西凑成整数（宁可多买一点）

  function fmtNum(n, unit) {
    if (WHOLE_UNITS.includes(unit)) return String(Math.max(1, Math.ceil(n - 0.01)));
    if (COUNT_UNITS.includes(unit)) {
      const r = Math.max(0.5, Math.round(n * 2) / 2); // 个数按半个凑整，至少半个
      return String(r);
    }
    if (unit === '克' || unit === '毫升') {
      const step = n >= 100 ? 10 : 5;
      return String(Math.max(step, Math.round(n / step) * step));
    }
    return String(Math.round(n * 10) / 10);
  }

  // 把用料里的数字按人数换算；「适量」「少许」不变
  function scaleIngredient(text, factor) {
    if (factor === 1) return text;
    let out = text.replace(/(\d+(?:\.\d+)?)(?:～(\d+(?:\.\d+)?))?\s*([^\d\s～、，（）()]?)/g, (m, a, b, unit) => {
      const x = fmtNum(Number(a) * factor, unit);
      const y = b ? '～' + fmtNum(Number(b) * factor, unit) : '';
      return x + y + (m.match(/\s/) ? ' ' : '') + unit;
    });
    // 「半颗」「半个」这类
    out = out.replace(/(^|[^小大])半([个颗根只杯碗张块])/g, (m, pre, unit) => pre + fmtNum(0.5 * factor, unit) + ' ' + unit);
    // 「0.5 颗」写成「半颗」更自然
    return out.replace(/(^|[^\d.])0\.5 ?([^\d\s])/g, '$1半$2');
  }

  function renderServings() {
    const box = $('cook-servings');
    box.replaceChildren(el('span', { class: 'muted', text: '几个人吃' }), ...[1, 2, 3, 4].map((n) => el('button', {
      class: 'srv', type: 'button', 'aria-pressed': String(servings === n), text: n + ' 人',
      onclick: () => {
        servings = n;
        store.set('servings', n);
        renderServings();
        renderIngredients();
      },
    })));
  }

  function renderIngredients() {
    const dish = cook.dish;
    const factor = servings / BASE_SERVINGS;
    const checked = new Set([...$('cook-ing').querySelectorAll('.ing[aria-pressed="true"]')].map((b) => b.dataset.i));
    $('cook-ing').replaceChildren(...dish.ingredients.map((t, i) => el('li', {},
      el('button', {
        class: 'ing', type: 'button', 'data-i': String(i), 'aria-pressed': String(checked.has(String(i))),
        text: scaleIngredient(t, factor),
        onclick: (e) => {
          const b = e.currentTarget;
          b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'));
        },
      }))));
    const note = $('serving-note');
    note.hidden = factor === 1;
    note.textContent = '已按 ' + servings + ' 人份换算（原食谱是 ' + BASE_SERVINGS + ' 人份），调料请按口味增减；加热时间基本不变，量大时可适当延长。';
  }

  function shoppingText() {
    const dish = cook.dish;
    const left = [...$('cook-ing').querySelectorAll('.ing')].filter((b) => b.getAttribute('aria-pressed') !== 'true').map((b) => b.textContent);
    const lines = left.length ? left : ['（用料都备齐了 🎉）'];
    return '【' + dish.name + '】' + servings + ' 人份 · 要买的：\n' + lines.map((x) => '· ' + x).join('\n') + '\n—— 来自「今天吃什么」';
  }

  async function shareShopping() {
    const text = shoppingText();
    // 手机上优先用系统分享（可以直接发微信、备忘录）
    if (navigator.share) {
      try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); copied = true; }
    } catch { /* 下面显示出来让用户自己复制 */ }
    const ta = $('shop-text');
    ta.value = text;
    $('shop-hint').textContent = copied ? '✅ 已复制，可以直接粘贴到微信或备忘录。' : '长按下面的文字，全选后复制，发到微信或备忘录。';
    $('shop-dialog').showModal();
    if (!copied) { ta.focus(); ta.select(); }
  }

  /* ---------- 结果分享图 ---------- */
  const SERIF = '"Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", serif';
  const SANS = '-apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

  // 按宽度自动换行，最多 maxLines 行
  function wrapText(ctx, text, maxW, maxLines) {
    const lines = [];
    let line = '';
    for (const ch of text) {
      if (ctx.measureText(line + ch).width > maxW && line) {
        lines.push(line);
        line = ch;
        if (lines.length === maxLines) break;
      } else line += ch;
    }
    if (lines.length < maxLines && line) lines.push(line);
    return lines;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function pill(ctx, x, y, text, bg, fg) {
    ctx.font = '600 30px ' + SANS;
    const w = ctx.measureText(text).width + 44;
    ctx.fillStyle = bg;
    ctx.beginPath();
    roundRectPath(ctx, x - w / 2, y - 28, w, 56, 28);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.fillText(text, x, y + 1);
    return w;
  }

  function drawShareCard(dish) {
    const W = 1080;
    const H = 1350;            // 4:5，朋友圈和小红书都合适
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // 背景：米白底 + 一圈圈淡橙色的涟漪
    ctx.fillStyle = '#faf7f2';
    ctx.fillRect(0, 0, W, H);
    for (let r = 120; r < 900; r += 110) {
      ctx.strokeStyle = 'rgba(232, 89, 12, ' + (0.10 - r / 12000) + ')';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(W / 2, 470, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 顶部：品牌 + 日期时段
    const now = new Date();
    const slot = Smart.SLOTS[Smart.slotOf(now)];
    ctx.fillStyle = '#e8590c';
    ctx.font = '700 40px ' + SANS;
    ctx.fillText('🍜 今天吃什么', W / 2, 110);
    ctx.fillStyle = '#7a7068';
    ctx.font = '400 30px ' + SANS;
    ctx.fillText((now.getMonth() + 1) + ' 月 ' + now.getDate() + ' 日' + (slot ? ' · ' + slot.label.replace('时间', '') : '') + ' · 命运替我选了', W / 2, 165);

    // 中间：食物图标、分类、菜名、介绍
    ctx.font = '230px ' + SANS;
    ctx.fillText(dish.emoji, W / 2, 440);
    if (dish.cat) {
      ctx.fillStyle = '#7a7068';
      ctx.font = '400 30px ' + SANS;
      ctx.fillText(dish.cat.split('').join(' '), W / 2, 625);
    }
    ctx.fillStyle = '#2b2520';
    ctx.font = '700 120px ' + SERIF;
    ctx.fillText(dish.name, W / 2, 735);
    if (dish.desc) {
      ctx.fillStyle = '#5c524a';
      ctx.font = '400 40px ' + SERIF;
      wrapText(ctx, dish.desc, 820, 2).forEach((l, i) => ctx.fillText(l, W / 2, 850 + i * 62));
    }

    // 下面：做法摘要 / 推荐的店
    let y = 1020;
    if (state.mode === 'home' && dish.time) {
      const tags = ['⏱ ' + dish.time, '难度 ' + dish.level, dish.steps.length + ' 步搞定'];
      ctx.font = '600 30px ' + SANS;
      const widths = tags.map((t) => ctx.measureText(t).width + 44);
      const total = widths.reduce((a, b) => a + b, 0) + 20 * (tags.length - 1);
      let x = W / 2 - total / 2;
      tags.forEach((t, i) => { pill(ctx, x + widths[i] / 2, y, t, '#fff0e6', '#e8590c'); x += widths[i] + 20; });
    } else if (run.shops.length && !$('shop').hidden) {
      const shop = run.shops[run.idx];
      ctx.fillStyle = '#2b2520';
      ctx.font = '700 44px ' + SANS;
      ctx.fillText('📍 ' + shop.name, W / 2, y);
      ctx.fillStyle = '#7a7068';
      ctx.font = '400 32px ' + SANS;
      const bits = [shop.rating ? '高德 ⭐ ' + shop.rating.toFixed(1) : '', shop.cost ? '人均 ¥' + Math.round(shop.cost) : '', fmtDist(shop.distance)].filter(Boolean);
      ctx.fillText(bits.join('  ·  '), W / 2, y + 62);
    } else {
      pill(ctx, W / 2, y, '去附近找一家吧 👣', '#fff0e6', '#e8590c');
    }

    // 底部：来源 + 网址
    ctx.fillStyle = '#e8590c';
    ctx.fillRect(0, H - 150, W, 150);
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 38px ' + SANS;
    ctx.fillText('选择困难？让「今天吃什么」帮你决定', W / 2, H - 98);
    ctx.font = '400 28px ' + SANS;
    ctx.fillStyle = '#ffe3d1';
    const url = location.protocol === 'https:' ? location.host + location.pathname.replace(/index\.html$/, '') : '在家吃 · 出去吃 · 一键决定';
    ctx.fillText(url, W / 2, H - 50);
    return c;
  }

  async function shareCard() {
    if (!run.dish) return;
    track('分享');
    const canvas = drawShareCard(run.dish);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const file = new File([blob], '今天吃什么-' + run.dish.name + '.png', { type: 'image/png' });
    // 先显示图片和各平台按钮；支持系统分享的手机上，多一个「更多」调起系统分享面板
    shareFile = file;
    $('share-system').hidden = !(navigator.canShare && navigator.canShare({ files: [file] }));
    const url = URL.createObjectURL(blob);
    const img = $('share-img');
    if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
    img.src = url;
    img.dataset.url = url;
    $('share-download').href = url;
    $('share-hint').textContent = matchMedia('(hover: none) and (pointer: coarse)').matches
      ? '长按图片可以保存或发送，也可以选一个平台。'
      : '选一个平台分享，或者下载图片。';
    $('share-download').download = file.name;
    $('share-dialog').showModal();
  }

  /* ---------- 分享到其他平台 ---------- */
  const siteUrl = () => location.origin + location.pathname.replace(/index\.html$/, '');

  async function copyLink(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* 下面换个办法 */ }
    try {
      const ta = el('textarea', { readonly: true, style: 'position:absolute;left:-9999px' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }

  let shareFile = null;

  async function shareTo(target) {
    if (target === 'system' && shareFile) {
      try { await navigator.share({ files: [shareFile], title: '今天吃什么', text: '今天就吃「' + (run.dish ? run.dish.name : '') + '」！' }); } catch { /* 用户取消了 */ }
      return;
    }
    const name = run.dish ? run.dish.name : '';
    const text = '选择困难？今天就吃「' + name + '」！让「今天吃什么」帮你决定 👉';
    const hint = $('share-hint');
    if (target === 'link') {
      const ok = await copyLink(text + ' ' + siteUrl());
      hint.textContent = ok ? '✅ 已复制，粘贴到任何地方都行。' : '复制没成功，网址是：' + siteUrl();
    } else if (target === 'weibo') {
      // 微博公开的分享页：只能带文字和网址
      window.open('https://service.weibo.com/share/share.php?url=' + encodeURIComponent(siteUrl())
        + '&title=' + encodeURIComponent(text), '_blank', 'noopener');
      const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;
      hint.textContent = '已打开微博分享页。想带图的话，先' + (touch ? '长按上面的图片保存' : '点「下载图片」') + '，再在微博里发。';
    } else {
      // 微信、小红书、抖音没有开放给网页的分享接口：保存图片后在 App 里发
      const app = { wechat: '微信', xhs: '小红书', douyin: '抖音' }[target];
      const isMobile = 'ontouchstart' in window;
      if (!isMobile) $('share-download').click();
      hint.textContent = (isMobile ? '👆 长按上面的图片「存储到相册」' : '✅ 图片已下载') + '，再打开' + app + '发布就行。'
        + (!$('share-system').hidden ? '（也可以点「更多」直接选' + app + '）' : '');
    }
    hint.classList.add('flash');
    setTimeout(() => hint.classList.remove('flash'), 1200);
  }

  /* ---------- 摇一摇 ---------- */
  const SHAKE_LIMIT = 22;   // 加速度超过这个值算一次摇（单位 m/s²，含重力）
  let lastShake = 0;
  let shakeOn = false;

  function onMotion(e) {
    const a = e.accelerationIncludingGravity;
    if (!a) return;
    const g = Math.sqrt((a.x || 0) ** 2 + (a.y || 0) ** 2 + (a.z || 0) ** 2);
    const now = Date.now();
    if (g < SHAKE_LIMIT || now - lastShake < 1500) return;
    lastShake = now;
    if (cook.open || run.busy || document.querySelector('dialog[open]')) return;
    if ($('hero').hidden) decide();
    else if (!$('swap').hidden) nextDish();
  }

  function startShake() {
    if (shakeOn) return;
    window.addEventListener('devicemotion', onMotion);
    shakeOn = true;
  }

  function stopShake() {
    window.removeEventListener('devicemotion', onMotion);
    shakeOn = false;
  }

  // iPhone 需要用户点一下授权；安卓直接能用
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const needsMotionPermission = () => isIOS && typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';

  async function setShake(on) {
    if (on && needsMotionPermission()) {
      try {
        const r = await DeviceMotionEvent.requestPermission();
        if (r !== 'granted') on = false;
      } catch { on = false; }
    }
    state.shake = on;
    store.set('shake', on);
    $('shake').checked = on;
    if (on) startShake(); else stopShake();
  }

  async function keepAwake() {
    if (!('wakeLock' in navigator) || cook.wake) return;
    try {
      cook.wake = await navigator.wakeLock.request('screen');
      $('cook-wake').hidden = false;
      cook.wake.addEventListener('release', () => { cook.wake = null; $('cook-wake').hidden = true; });
    } catch { /* 浏览器不支持或不允许，就不常亮 */ }
  }

  function openCook(dish) {
    if (cook.dish !== dish) buildCook(dish);
    cook.open = true;
    Sound.stopIdle();
    document.body.classList.add('cooking');
    $('cook').hidden = false;
    window.scrollTo(0, 0);
    // 让手机的返回手势也能回到原页面
    history.pushState({ cook: true }, '');
    cook.pushed = true;
    keepAwake();
    $('btn-cook-back').focus({ preventScroll: true });
  }

  function exitCook() {
    if (!cook.open) return;
    cook.open = false;
    cook.pushed = false;
    document.body.classList.remove('cooking');
    $('cook').hidden = true;
    if (cook.wake) cook.wake.release().catch(() => {});
    // 计时器继续在后台走，时间到照样会响
    window.scrollTo(0, 0);
    $('btn-cook').focus({ preventScroll: true });
  }

  function cookIt() {
    if (!run.dish) return;
    track('就做这个');
    if (run.cooked !== run.dish.name) {
      recordGo();
      run.cooked = run.dish.name;
    }
    $('btn-cook').textContent = '查看做法';
    openCook(run.dish);
  }

  /* ---------- 多人一起选（接力链接，不需要服务器） ---------- */
  // 只用内置菜单（自己加的菜别人那里没有）
  function groupUniverse(mode) {
    return mode === 'home' ? homeAll() : (Array.isArray(window.DISHES) ? window.DISHES : []);
  }

  // 剩下哪些菜，按内置菜单的顺序存成一串位，再转成 base64url，链接短
  function encodeGroup(g) {
    const all = groupUniverse(g.mode);
    const bytes = new Uint8Array(Math.ceil(all.length / 8));
    all.forEach((d, i) => { if (g.remaining.has(d.name)) bytes[i >> 3] |= 1 << (i & 7); });
    const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return 'g.' + g.mode + '.' + g.round + '.' + b64;
  }

  function decodeGroup(hash) {
    const m = /^g\.(home|out)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(hash);
    if (!m) return null;
    try {
      const bin = atob(m[3].replace(/-/g, '+').replace(/_/g, '/'));
      const all = groupUniverse(m[1]);
      const remaining = new Set(all.filter((d, i) => (bin.charCodeAt(i >> 3) >> (i & 7)) & 1).map((d) => d.name));
      if (!remaining.size) return null;
      return { mode: m[1], round: Number(m[2]) || 1, remaining, vetoes: new Set() };
    } catch { return null; }
  }

  const groupLink = (g) => location.origin + location.pathname + '#' + encodeGroup(g);

  function renderGroup() {
    const on = inGroup();
    document.body.classList.toggle('grouping', on);
    $('group-bar').hidden = !on;
    if (!on) return;
    const left = [...group.remaining].filter((n) => !group.vetoes.has(n)).length;
    $('group-text').replaceChildren(
      el('b', { text: '👥 一起选 · 第 ' + group.round + ' 位' }),
      el('span', { text: '剩 ' + left + ' 道' + (group.vetoes.size ? '（你划掉了 ' + group.vetoes.size + ' 道）' : '') + ' · 点菜名划掉不想吃的' }),
    );
    $('btn-group-pass').disabled = left === 0;
  }

  function enterGroup(g) {
    group = g;
    if (location.hash.slice(1) !== encodeGroup(g)) history.replaceState(null, '', '#' + encodeGroup(g));
    tried().clear();
    setMode(g.mode);
  }

  function exitGroup() {
    group = null;
    history.replaceState(null, '', '#' + state.mode);
    tried().clear();
    setMode(state.mode);
  }

  function openGroupDialog() {
    const n = cloudDishes().length;
    const where = state.mode === 'home' ? '在家吃' : '出去吃';
    const filterNote = state.mode === 'home' && state.homeFilter !== 'all' ? '（当前筛选：' + filterLabel(state.homeFilter) + '）' : '';
    $('group-scope').textContent = '从「' + where + '」现在的 ' + n + ' 道菜开始' + filterNote + '。';
    $('group-dialog').showModal();
  }

  function startGroup() {
    $('group-dialog').close();
    const names = cloudDishes().map((d) => d.name).filter((n) => groupUniverse(state.mode).some((d) => d.name === n));
    if (!names.length) return;
    enterGroup({ mode: state.mode, round: 1, remaining: new Set(names), vetoes: new Set() });
  }

  function toggleVeto(name) {
    if (!inGroup() || run.busy) return;
    if (group.vetoes.has(name)) group.vetoes.delete(name); else group.vetoes.add(name);
    const n = cloudWords.get(name);
    if (n) n.classList.toggle('veto', group.vetoes.has(name));
    Sound.tick();
    renderGroup();
  }

  async function passGroup() {
    const next = {
      mode: group.mode,
      round: group.round + 1,
      remaining: new Set([...group.remaining].filter((n) => !group.vetoes.has(n))),
      vetoes: new Set(),
    };
    if (!next.remaining.size) return;
    const url = groupLink(next);
    const text = '今天吃什么？还剩 ' + next.remaining.size + ' 道菜，划掉你不想吃的，再传给下一位 👉';
    if (navigator.share) {
      try { await navigator.share({ title: '一起选：今天吃什么', text, url }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text + '\n' + url); copied = true; }
    } catch { /* 显示出来让用户自己复制 */ }
    $('link-text').value = text + '\n' + url;
    $('link-hint').textContent = copied ? '✅ 已复制，发到群里或给下一个人就行。' : '长按下面的文字，全选后复制，发到群里或给下一个人。';
    $('link-dialog').showModal();
    if (!copied) { $('link-text').focus(); $('link-text').select(); }
  }

  /* ---------- 标签页 ---------- */
  function setMode(mode) {
    if (!MODES[mode]) mode = 'out';
    if (run.busy) return;
    if (state.mode !== mode) track('切换', mode === 'home' ? '到在家吃' : '到出去吃');
    state.mode = mode;
    store.set('mode', mode);
    document.body.dataset.mode = mode; // 样式里用来调整词云高度
    if (!inGroup() && location.hash !== '#' + mode) history.replaceState(null, '', '#' + mode);
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.dataset.mode === mode;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
    resetResult();
    run.dish = null;
    $('hero').hidden = true;
    $('stage').classList.remove('has-result');
    renderFilters();
    renderGroup();
    layoutCloud();
    renderStage();
    Sound.startIdle();
    // 第一次进「出去吃」才定位扫描，不打扰其他两个页面
    if (mode === 'out' && scan.status === 'idle') startScan();
  }

  /* ---------- 设置 ---------- */
  function renderMenu() {
    const box = $('menu-chips');
    const groups = new Map();
    for (const d of allDishes()) {
      if (!groups.has(d.cat)) groups.set(d.cat, []);
      groups.get(d.cat).push(d);
    }
    box.replaceChildren(...[...groups].map(([cat, dishes]) => el('div', { class: 'menu-group' },
      el('div', { class: 'menu-cat', text: cat }),
      el('div', { class: 'chips' }, dishes.map((d) => {
        const on = !state.blocked.includes(d.name);
        const chip = el('button', {
          class: 'chip',
          type: 'button',
          'aria-pressed': String(on),
          text: d.name,
          onclick: () => {
            state.blocked = on ? [...state.blocked, d.name] : state.blocked.filter((x) => x !== d.name);
            store.set('blocked', state.blocked);
            renderMenu();
          },
        });
        if (d.cat !== '我加的') return chip;
        return el('span', { class: 'chip-wrap' }, chip, el('button', {
          class: 'chip-del',
          type: 'button',
          'aria-label': '删除 ' + d.name,
          text: '×',
          onclick: () => {
            state.custom = state.custom.filter((x) => x !== d.name);
            state.blocked = state.blocked.filter((x) => x !== d.name);
            store.set('custom', state.custom);
            store.set('blocked', state.blocked);
            renderMenu();
          },
        }));
      })),
    )));
  }

  function fmtTime(t) {
    const d = new Date(t);
    const now = new Date();
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const dayDiff = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / 864e5);
    if (dayDiff === 0) return '今天 ' + hm;
    if (dayDiff === 1) return '昨天 ' + hm;
    if (dayDiff < 7) return dayDiff + ' 天前';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function renderHistory() {
    const ul = $('history-list');
    if (!state.history.length) {
      ul.replaceChildren(el('li', { class: 'empty', text: '还没有记录。点「就去这家」后会记在这里。' }));
      return;
    }
    ul.replaceChildren(...state.history.slice(0, 10).map((h) => el('li', {},
      el('span', { text: h.shop ? h.name + ' · ' + h.shop : h.name }),
      el('time', { datetime: new Date(h.t).toISOString(), text: fmtTime(h.t) }),
    )));
  }

  let keyAtOpen = '';
  let radiusAtOpen = 0;
  let customAtOpen = '';

  function openSettings() {
    const local = store.get('amap', {});
    $('set-key').value = local.amapKey || '';
    $('set-code').value = local.amapSecurityCode || '';
    const src = getConfig().source;
    $('set-source').textContent = src === 'file'
      ? '当前使用 config.js 里的 Key，在这里填写会覆盖它。'
      : src === 'local' ? '✅ 已配置' : '未配置：词云用内置菜单，选完跳到高德去找店。';
    keyAtOpen = getConfig().amapKey;
    radiusAtOpen = state.radius;
    customAtOpen = state.custom.join('|');
    renderMenu();
    renderDiet($('diet-chips'));
    renderFavList();
    renderHistory();
    $('settings').returnValue = '';
    settingsOpen = true;
    $('settings').showModal();
  }

  function saveKey() {
    store.set('amap', { amapKey: $('set-key').value.trim(), amapSecurityCode: $('set-code').value.trim() });
  }

  function rescan() {
    scan.status = 'idle';
    if (state.mode === 'out') {
      resetResult();
      closeResult();
      startScan();
    }
  }

  // 关闭设置后的收尾：点关闭按钮时直接调用，按 Esc 关闭时由 close 事件调用；只执行一次
  let settingsOpen = false;
  function settingsClosed() {
    if (!settingsOpen) return;
    settingsOpen = false;
    onSettingsClose();
  }

  function onSettingsClose() {
    applyDiet();
    const keyNow = getConfig().amapKey;
    if (keyNow !== keyAtOpen) {
      // 高德脚本加载后换不了 Key，刷新一下页面
      if (window.AMap) { location.reload(); return; }
      rescan();
      return;
    }
    // 范围变了、或者加了新菜，要重新扫描归类
    if (keyNow && (state.radius !== radiusAtOpen || state.custom.join('|') !== customAtOpen)) {
      rescan();
      return;
    }
    layoutCloud(); // 划掉的菜可能变了，重新排词云
  }

  /* ---------- 初始化 ---------- */
  function init() {
    loadAnalytics();
    $('btn-nav').addEventListener('click', () => track('就去这家'));
    $('btn-next-shop').addEventListener('click', () => track('换一家'));
    $('btn-next-dish').addEventListener('click', () => track('换个菜'));
    $('btn-start').addEventListener('click', decide);
    $('btn-close-result').addEventListener('click', closeResult);
    $('btn-next-shop').addEventListener('click', nextShop);
    $('btn-next-dish').addEventListener('click', nextDish);
    $('btn-reset').addEventListener('click', resetTried);
    $('btn-cook').addEventListener('click', cookIt);
    $('btn-shop-list').addEventListener('click', shareShopping);
    $('btn-share').addEventListener('click', shareCard);
    $('btn-close-pantry').addEventListener('click', () => $('pantry-dialog').close());
    $('btn-pantry-clear').addEventListener('click', () => { pantryDraft = []; renderPantry(); });
    $('btn-pantry-ok').addEventListener('click', applyPantry);
    $('btn-close-share').addEventListener('click', () => $('share-dialog').close());
    document.querySelectorAll('.share-target').forEach((b) => b.addEventListener('click', () => shareTo(b.dataset.target)));

    // 摇一摇：只在有动作传感器的设备上显示开关
    if (typeof DeviceMotionEvent !== 'undefined' && 'ontouchstart' in window) {
      $('shake-row').hidden = false;
      state.shake = store.get('shake', !needsMotionPermission()); // 安卓默认开；iPhone 要点一下授权
      $('shake').checked = !!state.shake && !needsMotionPermission();
      if ($('shake').checked) startShake();
      $('shake').addEventListener('change', (e) => setShake(e.target.checked));
    }

    // 离线缓存：只在正式的 https 网址上启用（本地预览不启用，免得看到旧版本）
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    $('btn-close-shop').addEventListener('click', () => $('shop-dialog').close());
    $('btn-fav').addEventListener('click', () => run.dish && toggleFav(run.dish.name));
    $('btn-cook-fav').addEventListener('click', () => cook.dish && toggleFav(cook.dish.name));
    $('btn-cook-back').addEventListener('click', () => {
      if (cook.pushed) history.back(); // 触发 popstate，在那里退出
      else exitCook();
    });
    window.addEventListener('popstate', () => {
      if (cook.open) { exitCook(); return; }
      if (run.resultPushed) { run.resultPushed = false; closeResult(); }
    });
    document.addEventListener('visibilitychange', () => {
      if (cook.open && !document.hidden) keepAwake(); // 切回来时重新申请常亮
    });
    const soundBtn = $('btn-sound');
    const renderSound = () => {
      soundBtn.textContent = Sound.enabled ? '🔊' : '🔇';
      soundBtn.setAttribute('aria-pressed', String(Sound.enabled));
      soundBtn.setAttribute('aria-label', Sound.enabled ? '关闭声音' : '打开声音');
    };
    soundBtn.addEventListener('click', () => { Sound.setEnabled(!Sound.enabled); renderSound(); });
    renderSound();
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setMode(t.dataset.mode)));
    document.querySelector('.tabs').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const keys = Object.keys(MODES);
      const next = keys[(keys.indexOf(state.mode) + (e.key === 'ArrowRight' ? 1 : keys.length - 1)) % keys.length];
      setMode(next);
      document.querySelector('.tab[data-mode="' + next + '"]').focus();
    });
    window.addEventListener('hashchange', () => {
      const h = location.hash.slice(1);
      const g = decodeGroup(h);
      if (g) enterGroup(g);
      else if (MODES[h]) { group = null; setMode(h); }
    });
    $('btn-nav').addEventListener('click', recordGo);

    $('btn-settings').addEventListener('click', openSettings);
    $('btn-hint-settings').addEventListener('click', openSettings);
    $('btn-close-settings').addEventListener('click', () => { $('settings').close(); settingsClosed(); });
    $('settings').addEventListener('close', settingsClosed);
    $('set-key').addEventListener('change', saveKey);
    $('set-code').addEventListener('change', saveKey);

    const radius = $('radius');
    radius.value = String(state.radius);
    if (!radius.value) radius.value = '1000';
    radius.addEventListener('change', () => {
      state.radius = Number(radius.value);
      store.set('radius', state.radius);
    });

    const budget = $('budget');
    budget.value = String(state.budget);
    if (!budget.value) budget.value = '0';
    budget.addEventListener('change', () => {
      state.budget = Number(budget.value);
      store.set('budget', state.budget);
    });

    const avoid = $('avoid-recent');
    avoid.checked = state.avoidRecent;
    avoid.addEventListener('change', () => {
      state.avoidRecent = avoid.checked;
      store.set('avoidRecent', state.avoidRecent);
    });

    $('add-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('add-input');
      const name = input.value.trim();
      if (!name) return;
      if (!allDishes().some((d) => d.name === name)) {
        state.custom.push(name);
        store.set('custom', state.custom);
      }
      state.blocked = state.blocked.filter((x) => x !== name);
      store.set('blocked', state.blocked);
      input.value = '';
      renderMenu();
    });

    $('btn-clear-history').addEventListener('click', () => {
      if (!state.history.length || !confirm('清空最近吃过的记录？')) return;
      state.history = [];
      store.set('history', state.history);
      renderHistory();
    });

    // 点结果卡片外面的词云，回到初始画面
    $('stage').addEventListener('click', (e) => {
      const word = e.target.closest('.word');
      if (inGroup() && $('hero').hidden && word) { toggleVeto(word.dataset.name); return; }
      if (word && !inGroup() && !$('hero').contains(e.target)) { pickByName(word.dataset.name); return; }
      if ($('hero').hidden || $('hero').contains(e.target) || e.target.closest('.start-btn')) return;
      closeResult();
    });

    // 一起选
    $('btn-group').addEventListener('click', () => (inGroup() ? passGroup() : openGroupDialog()));
    $('btn-group-start').addEventListener('click', startGroup);
    $('btn-group-cancel').addEventListener('click', () => $('group-dialog').close());
    $('btn-group-pass').addEventListener('click', passGroup);
    $('btn-group-exit').addEventListener('click', exitGroup);
    $('btn-close-link').addEventListener('click', () => $('link-dialog').close());

    // 词云区域的大小和上次排版时差太多，就重新排。
    // 手机滚动时地址栏伸缩只差几十像素，不重排；切到别的页面再回来、转屏这类大变化才重排。
    let resizeTimer = 0;
    const relayoutIfNeeded = () => {
      if (run.busy || scan.status === 'loading' || !lastLayout) return;
      const box = $('cloud');
      const dw = Math.abs(box.clientWidth - lastLayout.w);
      const dh = Math.abs(box.clientHeight - lastLayout.h);
      if (dw > 1 || dh > 120) layoutCloud();
    };
    window.addEventListener('resize', () => {
      updateFiltersOverflow();
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(relayoutIfNeeded, 200);
    });
    // 从高德等页面返回时（包括浏览器直接从缓存恢复页面），检查一遍
    window.addEventListener('pageshow', () => setTimeout(relayoutIfNeeded, 100));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(relayoutIfNeeded, 300); });

    const fromHash = location.hash.slice(1);
    const joined = decodeGroup(fromHash);
    if (joined) enterGroup(joined);
    else setMode(MODES[fromHash] ? fromHash : state.mode);

    const welcomeDone = () => { store.set('onboarded', true); applyDiet(); };
    $('btn-welcome').addEventListener('click', () => { $('welcome').close(); welcomeDone(); });
    $('welcome').addEventListener('close', welcomeDone);
    if (!store.get('onboarded', false) && !joined) showWelcome();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => { if (!run.busy && $('hero').hidden) layoutCloud(); });
    }
  }

  init();
})();
