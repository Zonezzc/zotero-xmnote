/**
 * Pure text normalization and similarity helpers for book matching and note dedup.
 * Zero Zotero or Node dependencies.
 */

const TRAD_TO_SIMP_MAP: Record<string, string> = {
  書: "书",
  學: "学",
  習: "习",
  國: "国",
  際: "际",
  歷史: "历史",
  歷: "历",
  經: "经",
  濟: "济",
  說: "说",
  語: "语",
  記: "记",
  讀: "读",
  閱: "阅",
  寫: "写",
  設: "设",
  計: "计",
  體: "体",
  現: "现",
  代: "代",
  發: "发",
  展: "展",
  點: "点",
  線: "线",
  圖: "图",
  觀: "观",
  覺: "觉",
  議: "议",
  論: "论",
  實: "实",
  踐: "践",
  驗: "验",
  識: "识",
  認: "认",
  導: "导",
  與: "与",
  為: "为",
  這: "这",
  個: "个",
  們: "们",
  會: "会",
  來: "来",
  時: "时",
  開: "开",
  關: "关",
  東: "东",
  西: "西",
  傳: "传",
  統: "统",
  術: "术",
  藝: "艺",
  萬: "万",
  無: "无",
  從: "从",
  業: "业",
  網: "网",
  絡: "络",
  電: "电",
  腦: "脑",
  軟: "软",
  資: "资",
  訊: "讯",
  數: "数",
  據: "据",
  邊: "边",
  界: "界",
  雜: "杂",
  誌: "志",
  著: "著",
  譯: "译",
  編: "编",
  輯: "辑",
  版: "版",
  社: "社",
  紙: "纸",
  間: "间",
  摘: "摘",
  筆: "笔",
  總: "总",
  結: "结",
  構: "构",
  組: "组",
  織: "织",
  製: "制",
  動: "动",
  機: "机",
  應: "应",
  進: "进",
  轉: "转",
  變: "变",
  選: "选",
  擇: "择",
  產: "产",
  品: "品",
  問: "问",
  題: "题",
  類: "类",
  型: "型",
  級: "级",
  節: "节",
  章: "章",
  頁: "页",
  碼: "码",
  標: "标",
  註: "注",
  簡: "简",
  繁: "繁",
  漢: "汉",
  廣: "广",
  義: "义",
  質: "质",
  量: "量",
  長: "长",
  見: "见",
  證: "证",
  錄: "录",
  價: "价",
  值: "值",
  錢: "钱",
  買: "买",
  賣: "卖",
  館: "馆",
  舊: "旧",
  新: "新",
  愛: "爱",
  戰: "战",
  爭: "争",
  醫: "医",
  藥: "药",
  運: "运",
  營: "营",
  銷: "销",
  財: "财",
  務: "务",
  創: "创",
  領: "领",
  風: "风",
  險: "险",
  環: "环",
  境: "境",
  權: "权",
  力: "力",
  政: "政",
  治: "治",
  哲: "哲",
  詩: "诗",
  詞: "词",
  歌: "歌",
  賦: "赋",
  評: "评",
  審: "审",
  專: "专",
  輯錄: "辑录",
  集: "集",
  叢: "丛",
  歷代: "历代",
  島: "岛",
  飛: "飞",
  鳥: "鸟",
  雲: "云",
  龍: "龙",
  馬: "马",
  魚: "鱼",
  華: "华",
  麗: "丽",
  樂: "乐",
  靜: "静",
  夢: "梦",
  鏡: "镜",
  燈: "灯",
  樓: "楼",
  門: "门",
  聽: "听",
  聲: "声",
  響: "响",
  顏: "颜",
  類比: "类比",
  歲: "岁",
  鐵: "铁",
  銀: "银",
  銅: "铜",
  鋼: "钢",
  陽: "阳",
  陰: "阴",
  陸: "陆",
  陳: "陈",
  張: "张",
  劉: "刘",
  楊: "杨",
  趙: "赵",
  黃: "黄",
  周: "周",
  吳: "吴",
  鄭: "郑",
  謝: "谢",
  韓: "韩",
  馮: "冯",
  鄧: "邓",
  蘇: "苏",
  盧: "卢",
  蔣: "蒋",
  葉: "叶",
  鍾: "钟",
  餘: "余",
  於: "于",
  裏: "里",
  裡: "里",
  後: "后",
  台: "台",
  臺: "台",
  灣: "湾",
  歐: "欧",
  亞: "亚",
  羅: "罗",
  蘭: "兰",
  達: "达",
  爾: "尔",
  薩: "萨",
  諾: "诺",
  倫: "伦",
  維: "维",
  納: "纳",
  凱: "凯",
  溫: "温",
  奧: "奥",
  斯: "斯",
  傑: "杰",
  麥: "麦",
  萊: "莱",
  邁: "迈",
  韋: "韦",
  費: "费",
  赫: "赫",
  貝: "贝",
  賓: "宾",
  範: "范",
  複: "复",
  復: "复",
  聯: "联",
  繫: "系",
  係: "系",
  數理: "数理",
  紀: "纪",
  終: "终",
  續: "续",
  線索: "线索",
  繪: "绘",
  絕: "绝",
  綠: "绿",
  藍: "蓝",
  紅: "红",
  黑: "黑",
  白: "白",
  處: "处",
  號: "号",
  稱: "称",
  種: "种",
  穩: "稳",
  窮: "穷",
  競: "竞",
  層: "层",
  屬: "属",
  歲月: "岁月",
  帶: "带",
  幫: "帮",
  幹: "干",
  幾: "几",
  張力: "张力",
  強: "强",
  歸: "归",
  彈: "弹",
  當: "当",
  徑: "径",
  從來: "从来",
  徹: "彻",
  德: "德",
  憶: "忆",
  態: "态",
  慶: "庆",
  憲: "宪",
  懷: "怀",
  戀: "恋",
  戲: "戏",
  戶: "户",
  擬: "拟",
  擇優: "择优",
  據說: "据说",
  擁: "拥",
  擇時: "择时",
  擊: "击",
  斷: "断",
  條: "条",
  橋: "桥",
  檢: "检",
  樣: "样",
  樹: "树",
  歐陸: "欧陆",
  歷程: "历程",
  歸納: "归纳",
  氣: "气",
  決: "决",
  沒: "没",
  準: "准",
  澤: "泽",
  湧: "涌",
  滿: "满",
  演: "演",
  靈: "灵",
  熱: "热",
  營銷: "营销",
  爭論: "争论",
  獲: "获",
  獨: "独",
  環節: "环节",
  畫: "画",
  當代: "当代",
  瘋: "疯",
  病: "病",
  眾: "众",
  碼頭: "码头",
  確: "确",
  離: "离",
  積: "积",
  稅: "税",
  程: "程",
  究: "究",
  筆觸: "笔触",
  築: "筑",
  節奏: "节奏",
  籠: "笼",
  籌: "筹",
  紀律: "纪律",
  純: "纯",
  細: "细",
  給: "给",
  維度: "维度",
  編碼: "编码",
  縮: "缩",
  縱: "纵",
  職: "职",
  聽覺: "听觉",
  聯想: "联想",
  勝: "胜",
  腦科: "脑科",
  舉: "举",
  興: "兴",
  舊書: "旧书",
  節點: "节点",
  萬物: "万物",
  藥理: "药理",
  虛: "虚",
  號角: "号角",
  蝕: "蚀",
  補: "补",
  裝: "装",
  製圖: "制图",
  規則: "规则",
  視: "视",
  觸: "触",
  詳: "详",
  語義: "语义",
  誤: "误",
  課: "课",
  調: "调",
  談: "谈",
  誰: "谁",
  諒: "谅",
  謂: "谓",
  證據: "证据",
  譯本: "译本",
  護: "护",
  譽: "誉",
  負: "负",
  貢: "贡",
  貨: "货",
  費解: "费解",
  賦予: "赋予",
  賴: "赖",
  賺: "赚",
  贏: "赢",
  趨: "趋",
  躍: "跃",
  車: "车",
  軌: "轨",
  輕: "轻",
  較: "较",
  輪: "轮",
  輸: "输",
  辭: "辞",
  辯: "辩",
  過: "过",
  道: "道",
  達標: "达标",
  遙: "遥",
  適: "适",
  還: "还",
  邊緣: "边缘",
  錯: "错",
  鏈: "链",
  鎮: "镇",
  長久: "长久",
  閉: "闭",
  閒: "闲",
  閱讀: "阅读",
  隨: "随",
  隱: "隐",
  難: "难",
  霧: "雾",
  靈感: "灵感",
  靜態: "静态",
  頂: "顶",
  順: "顺",
  須: "须",
  預: "预",
  頭: "头",
  頻: "频",
  類目: "类目",
  顯: "显",
  飛躍: "飞跃",
  食: "食",
  養: "养",
  驅: "驱",
  體系: "体系",
  鬱: "郁",
  鳥瞰: "鸟瞰",
  默: "默",
  齊: "齐",
  齒: "齿",
};

export function toHalfWidth(input: string): string {
  return input
    .replace(/\u3000/g, " ")
    .replace(/[\uFF01-\uFF5E]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    );
}

export function toSimplifiedCjk(input: string): string {
  let out = "";
  for (const ch of input) {
    out += TRAD_TO_SIMP_MAP[ch] ?? ch;
  }
  return out;
}

export function normalizeTitle(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return toSimplifiedCjk(toHalfWidth(raw.normalize("NFKC")))
    .toLowerCase()
    .replace(/[《》〈〉「」『』<>]/g, "")
    .replace(/[\u2014\u2013\u2012-]+/g, "-")
    .replace(/\s*[:：\-—–]\s*/g, ": ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractMainTitle(raw: string | undefined): string {
  const normalized = normalizeTitle(raw);
  if (!normalized) {
    return "";
  }
  const sepIndex = normalized.indexOf(":");
  if (sepIndex > 0) {
    return normalized.slice(0, sepIndex).trim();
  }
  return normalized;
}

export function normalizeAuthor(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return toSimplifiedCjk(toHalfWidth(raw.normalize("NFKC")))
    .toLowerCase()
    .replace(/[[(（【][^[()（）【】\]]{1,12}[\])）】]/g, " ")
    .replace(/\b(author|editor|translator|by)\b/gi, " ")
    .replace(/(著|编著|主编|编译|译|校注|整理|等|绘)\s*$/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function splitAuthors(raw: string | string[] | undefined): string[] {
  if (!raw) {
    return [];
  }
  const list = Array.isArray(raw) ? raw : raw.split(/[/,，、;&和与]+/);
  return list.map((a) => normalizeAuthor(a)).filter((a) => a.length > 0);
}

/**
 * Strips all whitespace, punctuation, and symbols for exact/similarity note dedup.
 */
export function normalizeCompactText(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return toSimplifiedCjk(toHalfWidth(raw.normalize("NFKC")))
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

/**
 * Computes Dice coefficient over character bigrams (multiset intersection).
 */
export function diceBigramSimilarity(aRaw: string, bRaw: string): number {
  const a = normalizeCompactText(aRaw);
  const b = normalizeCompactText(bRaw);
  if (!a || !b) {
    return 0;
  }
  if (a === b) {
    return 1;
  }
  if (a.length < 2 || b.length < 2) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = counts.get(bg) ?? 0;
    if (count > 0) {
      intersection += 1;
      counts.set(bg, count - 1);
    }
  }
  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}
