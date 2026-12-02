// 让推荐「更懂你」：按时间段调整出现概率，按忌口过滤。
// 家常菜按用料和分类自动判断；出去吃的菜手动标注。
window.WTESmart = (() => {
  'use strict';

  /* ---------- 时间段 ---------- */
  const SLOTS = {
    breakfast: { label: '早餐时间', icon: '🌅', tip: '早餐类会更常出现' },
    lunch: { label: '午饭时间', icon: '☀️', tip: '快手的饭菜会更常出现' },
    tea: { label: '下午茶时间', icon: '🍰', tip: '甜品、轻食会更常出现' },
    dinner: { label: '晚饭时间', icon: '🌆', tip: '正经的饭菜会更常出现' },
    late: { label: '夜宵时间', icon: '🌙', tip: '烧烤、粥、面这类会更常出现' },
  };

  function slotOf(date = new Date()) {
    const h = date.getHours() + date.getMinutes() / 60;
    if (h >= 5 && h < 10) return 'breakfast';
    if (h >= 10 && h < 14) return 'lunch';
    if (h >= 14 && h < 17) return 'tea';
    if (h >= 17 && h < 21) return 'dinner';
    return 'late';
  }

  /* ---------- 出去吃的菜：手动标注 ---------- */
  const OUT = {
    spicy: ['川菜', '湖南菜', '烤鱼', '酸菜鱼', '重庆小面', '螺蛳粉', '火锅', '串串香', '麻辣烫', '冒菜', '干锅', '泰国菜', '部队锅', '酸辣粉', '油泼面', '麻辣香锅', '鸡公煲', '湖南米粉', '云贵菜', '小龙虾'],
    // 能点到素食的
    vegOk: ['轻食沙拉', '甜品', '粥', '煎饼果子', '米线', '披萨', '意面', '三明治', '麻辣烫', '冒菜', '火锅', '干锅', '家常菜', '石锅拌饭', '豆花', '面包烘焙', '港式糖水', '凉皮', '健康餐', '炒饭', '肠粉', '豆浆油条', '印度菜', '酸辣粉', '热干面', '油泼面', '刀削面', '快餐盒饭', '农家菜', '素食', '西餐', '茶餐厅'],
    seafood: ['日本料理', '酸菜鱼', '烤鱼', '泰国菜', '粤菜', '海鲜', '小龙虾', '鳗鱼饭', '日式烤串', '新马菜', '西班牙菜', '闽菜'],
    light: ['粤菜', '家常菜', '米线', '饺子', '馄饨', '包子', '粥', '轻食沙拉', '三明治', '日本料理', '越南粉', '日式拉面', '煲仔饭', '椰子鸡', '潮汕牛肉锅', '豆花', '健康餐', '小笼包', '肠粉', '素食', '闽菜', '茶餐厅'],
    heavy: ['火锅', '烧烤', '韩国料理', '干锅', '烤鱼', '汉堡炸鸡', '炸鸡', '东北菜', '牛排', '部队锅', '自助烤肉', '炸串', '鸡排', '韩式炸鸡', '麻辣香锅', '小龙虾', '鸡公煲', '涮羊肉', '新疆菜', '猪脚饭', '清真菜', '鲁菜', '徽菜'],
    breakfast: ['包子', '煎饼果子', '粥', '馄饨', '三明治', '肉夹馍', '重庆小面', '兰州拉面', '米线', '饺子', '豆浆油条', '豆花', '肠粉', '生煎锅贴', '小笼包', '热干面', '面包烘焙', '牛肉面', '湖南米粉', '桂林米粉', '茶餐厅'],
    late: ['烧烤', '串串香', '麻辣烫', '炸鸡', '汉堡炸鸡', '粥', '冒菜', '螺蛳粉', '火锅', '烤鱼', '重庆小面', '饺子', '馄饨', '小龙虾', '炸串', '日式烤串', '卤味', '鸡排', '韩式炸鸡', '海鲜', '炒饭', '港式糖水'],
    tea: ['甜品', '轻食沙拉', '三明治', '披萨', '港式糖水', '面包烘焙', '豆花', '健康餐', '茶餐厅'],
  };

  /* ---------- 家常菜：按用料和分类自动判断 ---------- */
  const SPICY_WORDS = ['辣', '花椒', '麻婆', '豆瓣酱', '剁椒', '泡椒', '红油', '火锅底料', '冒菜'];
  const MEAT_WORDS = ['肉', '鸡', '鸭', '鱼', '虾', '排骨', '小排', '牛', '羊', '培根', '午餐肉', '火腿', '腊肠', '蛤', '鱿', '蟹', '猪', '肥牛', '五花', '里脊', '扣肉', '鱼饼', '虾皮', '骨', '扇贝', '贝', '牡蛎', '生蚝', '海参', '墨鱼', '章鱼'];
  const SEAFOOD_WORDS = ['鱼', '虾', '蛤', '蟹', '鱿', '鲈', '带鱼', '鲫', '鲢', '扇贝', '贝', '牡蛎', '生蚝', '海参', '墨鱼', '章鱼'];
  const HOME_BREAKFAST = ['粥', '馄饨', '包子', '煎饼', '豆浆', '三明治', '鸡蛋饼', '阳春面', '吐司', '燕麦', '茶叶蛋', '灌饼', '煎饺'];
  const BREAKFAST_ONLY = ['茶叶蛋', '燕麦牛奶杯', '豆浆油条', '法式吐司', '鸡蛋饼', '鸡蛋灌饼'];
  const HOME_LATE = ['蛋炒饭', '泡菜炒饭', '葱油拌面', '阳春面', '西红柿鸡蛋面', '炒年糕', '粥', '煎饺', '担担面', '韩式辣炒年糕'];
  // 自动判断出错的，手动纠正（逐条检查过）
  const FIX = {
    notSpicy: ['白灼虾', '凉拌黄瓜', '酱牛肉', '椒盐虾', '白灼秋葵', '手撕蒸茄子', '凉拌三丝', '雪菜毛豆', '简易豆腐脑', '素炒杏鲍菇'],  // 辣椒只在可选蘸料里、花椒只是香料，或用的是不辣的彩椒
    spicy: ['泡菜炒饭', '尖椒炒牛肉'],
    notVeg: ['煎饺'],                                     // 一般是肉馅
    notLight: ['椒盐虾', '黑椒牛排', '腊肉炒饭', '荷兰豆炒腊肠', '奶油培根意面', '吐司披萨', '手抓饼加蛋', '玉米烙', '糖醋鱼块', '韩式海鲜葱饼', '蒜香黄油面包', '土豆排骨焖饭', '星洲炒米粉', '肉丝炒面', '芝士焗饭', '葱油饼', '干炒牛河', '电饭煲腊肠饭', '老醋花生', '韭菜盒子', '鸡蛋灌饼', '番茄肉酱意面', '照烧鸡腿饭', '葱油拌面'],
  };
  // 这些词里带着「鸡」「牛」「蟹」，但不是肉或海鲜
  const NOT_MEAT = /鸡蛋|蛋液|牛奶|蟹味菇|鱼香|蒸鱼豉油|蚝油/g;

  const cache = new WeakMap();

  function textOf(d) {
    return [d.name, ...(d.ingredients || [])].join(' ');
  }

  function tagsOf(d) {
    if (cache.has(d)) return cache.get(d);
    let t;
    if (d.ingredients) {
      // 家常菜
      const ing = (d.ingredients || []).join(' ');
      const all = textOf(d) + ' ' + (d.steps || []).join(' ');
      const spicy = SPICY_WORDS.some((w) => all.includes(w));
      const ingNoFake = ing.replace(NOT_MEAT, '');
      const meat = MEAT_WORDS.some((w) => ingNoFake.includes(w)) || FIX.notVeg.includes(d.name);
      const seafood = SEAFOOD_WORDS.some((w) => ingNoFake.includes(w));
      const heavy = d.cat === '下饭硬菜' || /炸|油焖|扣肉|红烧/.test(d.name);
      const isSpicy = (spicy && !FIX.notSpicy.includes(d.name)) || FIX.spicy.includes(d.name);
      t = {
        spicy: isSpicy,
        veg: !meat,
        seafood,
        light: !isSpicy && !heavy && d.cat !== '甜品' && !FIX.notLight.includes(d.name),
        heavy,
        breakfast: d.cat === '早餐' || HOME_BREAKFAST.some((w) => d.name.includes(w)),
        breakfastOnly: BREAKFAST_ONLY.includes(d.name),
        late: HOME_LATE.some((w) => d.name.includes(w)),
        tea: d.cat === '甜品' || d.name.includes('沙拉') || d.name.includes('三明治'),
      };
    } else {
      // 出去吃的菜（含自己加的菜：没标注就当普通的菜）
      const has = (k) => OUT[k].includes(d.name);
      t = {
        spicy: has('spicy'),
        veg: has('vegOk'),
        seafood: has('seafood'),
        light: has('light') && !has('spicy'),
        heavy: has('heavy'),
        breakfast: has('breakfast'),
        breakfastOnly: false,
        late: has('late'),
        tea: has('tea'),
      };
    }
    cache.set(d, t);
    return t;
  }

  /* ---------- 忌口：硬过滤 ---------- */
  const DIETS = [
    { key: 'noSpicy', label: '🚫🌶️ 不吃辣', ok: (t) => !t.spicy },
    { key: 'veg', label: '🥬 吃素', ok: (t) => t.veg },
    { key: 'noSeafood', label: '🚫🦐 不吃海鲜', ok: (t) => !t.seafood },
    { key: 'light', label: '🍵 想吃清淡', ok: (t) => t.light },
  ];

  function fitsDiet(d, diet) {
    const t = tagsOf(d);
    return DIETS.every((x) => !diet[x.key] || x.ok(t));
  }

  /* ---------- 时间段：调整出现概率 ---------- */
  function weight(d, slot) {
    const t = tagsOf(d);
    switch (slot) {
      case 'breakfast':
        if (t.breakfast) return 4;
        if (t.heavy || t.spicy) return 0.15;
        return 0.6;
      case 'lunch':
        if (t.breakfastOnly) return 0.3;
        if (t.tea && !t.breakfast) return 0.6;
        return 1;
      case 'tea':
        if (t.tea) return 3;
        if (t.breakfastOnly) return 0.4;
        return 1;
      case 'dinner':
        if (t.breakfastOnly) return 0.2;
        if (t.heavy) return 1.5;
        return 1;
      default: // late
        if (t.late) return 4;
        if (t.breakfastOnly) return 0.3;
        if (t.heavy && !t.late) return 0.6;
        return 1;
    }
  }

  /* ---------- 冰箱里有什么 ---------- */
  // key：显示的名字；words：用料里出现这些词就算用到了；not：排除的词
  const PANTRY = [
    { key: '鸡蛋', emoji: '🥚', words: ['鸡蛋', '蛋液', '蛋清'] },
    { key: '番茄', emoji: '🍅', words: ['番茄', '西红柿'], not: ['番茄酱'] },
    { key: '土豆', emoji: '🥔', words: ['土豆'], not: ['土豆淀粉'] },
    { key: '青椒', emoji: '🫑', words: ['青椒', '螺丝椒', '尖椒', '青红椒'] },
    { key: '洋葱', emoji: '🧅', words: ['洋葱'] },
    { key: '胡萝卜', emoji: '🥕', words: ['胡萝卜'] },
    { key: '黄瓜', emoji: '🥒', words: ['黄瓜'] },
    { key: '白菜包菜', emoji: '🥬', words: ['白菜', '娃娃菜', '包菜', '卷心菜'], not: ['小白菜'] },
    { key: '青菜', emoji: '🥗', words: ['青菜', '生菜', '菠菜', '油菜', '小白菜', '菜心', '空心菜'], not: ['白菜心'] },
    { key: '茄子', emoji: '🍆', words: ['茄子'] },
    { key: '西兰花', emoji: '🥦', words: ['西兰花'] },
    { key: '花菜', emoji: '🥬', words: ['花菜', '菜花'], not: ['黄花菜'] },
    { key: '豆腐', emoji: '🧈', words: ['豆腐'], not: ['豆腐皮', '鱼豆腐'] },
    { key: '蘑菇', emoji: '🍄', words: ['香菇', '口蘑', '蘑菇', '金针菇', '菌菇', '蟹味菇', '平菇'] },
    { key: '木耳', emoji: '⚫', words: ['木耳'] },
    { key: '猪肉', emoji: '🐷', words: ['猪', '五花肉', '二刀肉'], not: ['猪油', '猪排酱'] },
    { key: '牛肉', emoji: '🐮', words: ['牛肉', '牛腩', '牛里脊', '牛腱', '肥牛', '牛排'] },
    { key: '鸡肉', emoji: '🐔', words: ['鸡腿', '鸡胸', '鸡翅', '三黄鸡', '鸡肉', '整鸡'] },
    { key: '鱼', emoji: '🐟', words: ['鱼'], not: ['鱼香', '蒸鱼豉油', '鱼丸', '鱼豆腐', '鱼饼', '鱿鱼', '墨鱼', '章鱼', '鱼露'] },
    { key: '虾', emoji: '🦐', words: ['虾'], not: ['虾皮', '虾米'] },
    { key: '火腿培根', emoji: '🥓', words: ['午餐肉', '火腿', '培根', '腊肠', '腊肉'] },
    { key: '米饭', emoji: '🍚', words: ['米饭'] },
    { key: '面条', emoji: '🍜', words: ['面条', '细面', '手擀面', '宽面', '意面', '乌冬', '挂面'] },
    { key: '面粉', emoji: '🌾', words: ['面粉'] },
    { key: '南瓜玉米', emoji: '🌽', words: ['南瓜', '玉米'], not: ['玉米淀粉'] },
  ];

  // 这道菜用到了你有的哪些食材
  function pantryHits(d, have) {
    if (!d.ingredients || !have || !have.length) return [];
    const ing = d.ingredients.join(' ');
    return PANTRY.filter((p) => {
      if (!have.includes(p.key)) return false;
      // 先去掉排除词（比如「虾皮」不算虾、「牛里脊」不算猪肉），再看有没有用到
      const clean = (p.not || []).reduce((t, w) => t.split(w).join(''), ing);
      return p.words.some((w) => clean.includes(w));
    });
  }

  // 调料和配角：不算「主料」，不用特意去买
  const SEASONING = /适量|少许|^(生抽|老抽|盐|白糖|冰糖|糖|香醋|陈醋|白醋|醋|料酒|淀粉|油|香油|麻油|蚝油|番茄酱|豆瓣酱|郫县豆瓣酱|甜面酱|黄豆酱|咖喱块|蜂蜜|味淋|米酒|花椒|八角|桂皮|香叶|姜|葱|蒜|小葱|香菜|干辣椒|小米辣|白胡椒|黑胡椒|孜然|白芝麻|芝麻|黄油|水|温水|清水|辣椒油|花椒油|芝麻酱|蒸鱼豉油|豆豉|剁椒|泡椒|芽菜|陈皮|桂花|枸杞|红枣|面包糠|九层塔|迷迭香|椒盐|啤酒|可乐|蛋清|鸡蛋清)/;

  // 主料里还缺哪些（你家没有的）
  function missingMains(d, have) {
    if (!d.ingredients) return [];
    const mine = PANTRY.filter((p) => (have || []).includes(p.key));
    return d.ingredients
      .filter((line) => !SEASONING.test(line))
      .filter((line) => !mine.some((p) => {
        const clean = (p.not || []).reduce((t, w) => t.split(w).join(''), line);
        return p.words.some((w) => clean.includes(w));
      }))
      .map((line) => line.split(/[\s、（(]/)[0]);
  }

  /* ---------- 食品安全提示：用料或做法里出现这些就提醒 ---------- */
  const SAFETY = [
    { re: /木耳|银耳/, tip: '木耳、银耳泡发别超过 4 小时，更别泡过夜；泡好后发黏、有异味就扔掉（可能产生米酵菌酸，煮也去不掉）。' },
    { re: /黄花菜/, tip: '只用干黄花菜。新鲜黄花菜含秋水仙碱，处理不当容易中毒。' },
    { re: /土豆(?!淀粉)/, tip: '发芽或表皮发绿的土豆含龙葵素：芽眼和绿皮要挖干净，发绿面积大就整个扔掉。' },
    { re: /豆角|四季豆|扁豆/, tip: '豆角一定要焖到完全熟透、没有生豆味，半生不熟会中毒。' },
    { re: /黄豆 /, tip: '自己打的豆浆一定要真正煮沸并保持几分钟，喝半生的豆浆会中毒。' },
    { re: /隔夜米饭/, tip: '剩米饭放凉后 2 小时内放进冰箱冷藏，第二天要炒到滚烫再吃。' },
    { re: /花蛤|蛤蜊|扇贝|花蟹|生蚝/, tip: '贝类、螃蟹要买活的，死的别吃；对海鲜过敏的人别做。' },
    { re: /牛排/, tip: '三分熟、五分熟只适合整块牛排；老人、孩子、孕妇建议煎到全熟。' },
    { re: /温泉蛋|溏心|生蛋|蘸着吃/, tip: '生蛋、溏心蛋：老人、孩子、孕妇建议换成全熟的蛋。' },
    { re: /花生|坚果/, tip: '含花生或坚果，过敏的人请去掉或换一道菜。' },
    { re: /酒酿|啤酒|米酒/, tip: '用了酒，酒精不一定能完全煮掉：孕妇、孩子和要开车的人请注意。' },
    { re: /蜂蜜/, tip: '1 岁以下的宝宝不能吃蜂蜜。' },
  ];
  function safetyTips(d) {
    const text = [...(d.ingredients || []), ...(d.steps || [])].join('\n');
    return SAFETY.filter((x) => x.re.test(text)).map((x) => x.tip);
  }

  // 按权重随机抽一个；extra 可以再乘一个权重
  function pick(list, slot, extra) {
    const ws = list.map((d) => weight(d, slot) * (extra ? extra(d) : 1));
    const sum = ws.reduce((a, b) => a + b, 0);
    let r = Math.random() * sum;
    for (let i = 0; i < list.length; i++) {
      r -= ws[i];
      if (r <= 0) return list[i];
    }
    return list[list.length - 1];
  }

  return { SLOTS, DIETS, PANTRY, slotOf, tagsOf, fitsDiet, weight, pick, pantryHits, missingMains, safetyTips };
})();
