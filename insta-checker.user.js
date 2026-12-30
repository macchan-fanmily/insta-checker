// ==UserScript==
// @name        insta-checker
// @description インスタ手がかりチェッカー（iPhoneのSafari用）。画面に出ている情報だけを読み、操作されたアカウントかもしれない手がかりを点数と理由で示します。
// @version     0.2.0
// @match       https://www.instagram.com/*
// @updateURL   https://raw.githubusercontent.com/macchan-fanmily/insta-checker/main/insta-checker.meta.js
// @downloadURL https://raw.githubusercontent.com/macchan-fanmily/insta-checker/main/insta-checker.user.js
// @grant       GM.getValue
// @grant       GM.setValue
// @grant       GM.deleteValue
// @grant       GM.listValues
// @inject-into content
// @run-at      document-end
// @noframes
// ==/UserScript==
(() => {
const TGC_PHONE = true;
// 記録の置き場所を Userscripts の保存機能につなぐ
const chrome = { runtime: { id: 'userscripts' }, storage: { local: {
  async get() { const o = {}; for (const k of await GM.listValues()) { try { o[k] = JSON.parse(await GM.getValue(k)); } catch { /* 読めない記録は飛ばす */ } } return o; },
  async set(o) { for (const [k, v] of Object.entries(o)) await GM.setValue(k, JSON.stringify(v)); },
  async remove(ks) { for (const k of [].concat(ks)) await GM.deleteValue(k); },
  async clear() { for (const k of await GM.listValues()) await GM.deleteValue(k); },
} } };
/*
 * インスタ手がかりチェッカー（試作）
 *
 * 守っていること
 *  - インスタに通信を送らない。ボタンを代わりに押さない。自動でスクロールしない。
 *  - 本人が開いた画面に出ている文字だけを読む。
 *  - 記録はこのChromeの中だけに置く。自己紹介や投稿の文章そのものは残さない。
 *  - 国だけでは点を付けない。読めない項目は「不明」と出す。
 */
(() => {
  'use strict';
  // スマホ版（iphone-safari/insta-checker.user.js）を作るときだけ true。パソコン版の動きは変わらない
  const PHONE = typeof TGC_PHONE !== 'undefined' && TGC_PHONE === true;

  // ===== 点数の決まり（ここを書き換えると調整できます。根拠のある統計値ではなく仮の値です） =====
  const RULES = {
    ageDays: [[30, 3], [90, 2], [365, 1]],      // 開設からの日数が左より短い → 点
    renames: [[5, 2], [3, 1]],                  // 改名回数が左以上 → 点
    mismatch: 3,                                // 自己紹介の国と、表示された所在国が違う
    postsPerDay: [[20, 3], [10, 2], [5, 1]],    // 開設からの1日平均の投稿数が左以上 → 点
    followBack: { minFollowing: 1000, ratio: 10, points: 1 }, // フォロー中が多く、フォロワーがその1/10未満
    sameText: [[3, 3], [2, 1]],                 // 同じ文面を投稿した別アカウントの数（本人を含む）
    levels: [[6, 'high'], [3, 'mid'], [1, 'low']],
  };
  const KEEP_DAYS = 90;        // アカウントの記録を残す日数
  const KEEP_TEXT_DAYS = 30;   // 文面の照合用データを残す日数
  const MAX_TEXTS = 3000;
  const DAY = 86400000;

  const LEVEL_NAME = {
    high: '手がかりが多い', mid: '要確認', low: '弱い手がかり',
    none: '目立つ手がかりなし', unknown: '情報不足',
  };

  // ===== 文字の読み取り =====
  const LABELS = {
    title: ['このアカウントについて', 'About this account'],
    joined: ['利用開始日', '登録日', 'Date joined'],
    country: ['アカウント所在地', 'アカウントの所在地', 'Account based in'],
    renames: ['過去のユーザーネーム数', '過去のユーザーネーム', '以前のユーザーネーム', 'Former username count', 'Former usernames'],
    verified: ['認証済み', 'Verified'],
    other: ['共通のフォロワーがいるアカウント', 'アクティブな広告', 'Accounts with shared followers', 'Active ads'],
  };
  const ALL_LABELS = Object.values(LABELS).flat();
  const RESERVED = new Set(['explore', 'reels', 'reel', 'p', 'tv', 'stories', 'direct', 'accounts', 'about',
    'legal', 'developer', 'web', 'popular', 'your_activity', 'notifications', 'search', 'create', 'archive', 'challenge']);
  const NAME_RE = /^[a-z0-9._]{1,30}$/;

  const clean = (s) => (s || '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();

  function texts(root, skip) {
    const out = [];
    const w = root.ownerDocument.createTreeWalker(root, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const tag = n.parentElement && n.parentElement.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
      if (skip && n.parentElement && n.parentElement.closest(skip)) continue;
      const t = clean(n.nodeValue);
      if (t) out.push(t);
    }
    return out;
  }

  function labelValue(list, labels) {
    const sorted = [...labels].sort((a, b) => b.length - a.length);
    for (let i = 0; i < list.length; i++) {
      const hit = sorted.find((l) => list[i] === l || list[i].startsWith(l + ':') || list[i].startsWith(l + '：') || list[i].startsWith(l + ' '));
      if (!hit) continue;
      const rest = clean(list[i].slice(hit.length).replace(/^[\s:：]+/, ''));
      if (rest) return rest;
      const next = list[i + 1];
      return next && !ALL_LABELS.includes(next) ? next : '';
    }
    return null;
  }

  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  // 月までしか出ないときは月初とみなす（実際より古めに数え、点を付けすぎない）
  function parseDate(s) {
    if (!s) return null;
    let m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/) || s.match(/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/);
    let y, mo, d;
    if (m) { y = +m[1]; mo = +m[2]; d = +(m[3] || 1); } else {
      m = s.match(/([A-Za-z]{3,9})\.?\s+(?:(\d{1,2}),?\s+)?(\d{4})/);
      if (!m) return null;
      mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1; y = +m[3]; d = +(m[2] || 1);
    }
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2010) return null;
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function parseNum(s) {
    const m = clean(s).replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(億|万|千|[KMB](?![A-Za-z]))?/i);
    if (!m) return null;
    const unit = { '億': 1e8, '万': 1e4, '千': 1e3, k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
    return Math.round(parseFloat(m[1]) * unit);
  }

  // 国名（日本語・英語）→ 国コード
  const COUNTRY = new Map();
  (() => {
    const ja = new Intl.DisplayNames(['ja'], { type: 'region', fallback: 'none' });
    const en = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const c = String.fromCharCode(a, b);
      if (['EU', 'EZ', 'UN', 'ZZ', 'XA', 'XB', 'QO'].includes(c)) continue;
      if (Intl.getCanonicalLocales('und-' + c)[0] !== 'und-' + c) continue; // 廃止された古い国コードを除く
      for (const f of [ja, en]) {
        let n; try { n = f.of(c); } catch { n = null; }
        // 「ミャンマー (ビルマ)」のような名前は、かっこの前だけでも引けるようにする
        for (const v of n ? [n, n.replace(/\s*[(（].*$/, '')] : []) if (v && !COUNTRY.has(v.toLowerCase())) COUNTRY.set(v.toLowerCase(), c);
      }
    }
    const extra = { 'アメリカ': 'US', '米国': 'US', 'usa': 'US', 'united states of america': 'US', '中華人民共和国': 'CN', '英国': 'GB', 'uk': 'GB',
      '大韓民国': 'KR', 'korea': 'KR', '香港': 'HK', 'hong kong': 'HK', 'マカオ': 'MO', 'macau': 'MO', 'myanmar': 'MM', 'turkey': 'TR', 'türkiye': 'TR', 'トルコ': 'TR' };
    for (const [k, v] of Object.entries(extra)) COUNTRY.set(k, v);
  })();
  const countryCode = (s) => (s ? COUNTRY.get(clean(s).toLowerCase()) || null : null);
  const countryName = (c) => { try { return new Intl.DisplayNames(['ja'], { type: 'region' }).of(c); } catch { return c; } };

  // 自己紹介で「ここにいる・この国の人」と読める言い方だけを拾う
  const CLAIMS = [
    ['JP', /日本人|日本(?:在住|から|国内)|(?:東京|大阪|京都|北海道|札幌|仙台|埼玉|横浜|神奈川|新潟|名古屋|静岡|神戸|兵庫|奈良|広島|愛媛|高知|福岡|北九州|佐賀|長崎|熊本|大分|鹿児島|沖縄|那覇)(?!旅行|観光|に行|大好き|好き)|\b(?:tokyo|osaka|kyoto|okinawa|fukuoka)\b|\b(?:based in|living in|from) japan\b|\bjapanese (?:girl|boy|man|woman|guy)\b/i],
    ['US', /アメリカ人|(?:アメリカ|米国|ニューヨーク|NY|ロサンゼルス|LA|ハワイ)在住|\b(?:based in|living in|from) (?:the )?(?:usa?|united states|new york|nyc|la|los angeles)\b/i],
    ['KR', /韓国人|(?:韓国|ソウル)在住|\b(?:based in|living in|from) (?:south )?(?:korea|seoul)\b/i],
    ['CN', /中国人|(?:中国|上海|北京)在住|\b(?:based in|living in|from) (?:china|shanghai|beijing)\b/i],
    ['TW', /台湾人|(?:台湾|台北)在住|\b(?:based in|living in|from) (?:taiwan|taipei)\b/i],
    ['GB', /(?:イギリス|英国|ロンドン)在住|\b(?:based in|living in|from) (?:the )?(?:uk|london|england)\b/i],
  ];
  const ABROAD = /海外在住|海外移住|駐在|留学|ノマド|世界一周|\bexpat\b|\bnomad\b|\babroad\b/i;
  function claimedCountries(bio) {
    if (!bio) return [];
    if (ABROAD.test(bio)) return [];
    const set = new Set();
    for (const m of bio.matchAll(/[\u{1F1E6}-\u{1F1FF}]{2}/gu)) {
      set.add([...m[0]].map((c) => String.fromCharCode(c.codePointAt(0) - 0x1F1E6 + 65)).join(''));
    }
    for (const [c, re] of CLAIMS) if (re.test(bio)) set.add(c);
    return [...set];
  }

  function profileName(loc) {
    const seg = loc.pathname.split('/').filter(Boolean);
    if (!seg.length) return null;
    const n = seg[0].toLowerCase();
    return NAME_RE.test(n) && !RESERVED.has(n) ? n : null;
  }

  // 「このアカウントについて」の画面を探す（クラス名ではなく、表示される見出しで見分ける）
  function findAbout(doc) {
    const w = doc.createTreeWalker(doc.body, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const t = clean(n.nodeValue);
      if (!LABELS.joined.some((l) => t === l || t.startsWith(l + ':') || t.startsWith(l + '：'))) continue;
      for (let el = n.parentElement, i = 0; el && el !== doc.body && i < 25; el = el.parentElement, i++) {
        const list = texts(el);
        if (list.some((x) => LABELS.title.includes(x))) return { el, list };
      }
    }
    return null;
  }

  function readAbout(doc, loc) {
    const a = findAbout(doc);
    if (!a) return null;
    const joined = parseDate(labelValue(a.list, LABELS.joined));
    if (!joined) return null; // まだ読み込み中
    const urlName = profileName(loc);
    const names = a.list.map((x) => x.replace(/^@/, '')).filter((x) => NAME_RE.test(x) && /[a-z_]/.test(x));
    let user = null;
    if (urlName && names.includes(urlName)) user = urlName;
    else if (names.length) {
      user = names.find((x) => [...doc.querySelectorAll('a[href]')].some((l) => l.getAttribute('href') === `/${x}/`)) || null;
      if (!user && names.length === 1) user = names[0];
    } else user = urlName;
    const countryText = labelValue(a.list, LABELS.country);
    const ren = labelValue(a.list, LABELS.renames);
    const ver = labelValue(a.list, LABELS.verified);
    const data = { joined };
    if (countryText) { data.countryText = countryText; data.country = countryCode(countryText); }
    if (ren && /^\d/.test(ren)) data.renames = parseNum(ren);
    if (ver !== null) data.verified = true;
    return { user, data };
  }

  function readHeader(doc, name, wide = PHONE) {
    const header = [...doc.querySelectorAll('main header, header')].find((h) => texts(h).some((t) => t.replace(/^@/, '') === name));
    if (!header) return null;
    let list = texts(header);
    let bioList = list;
    const main = doc.querySelector('main');
    // スマホの画面では、件数や自己紹介がヘッダーの外に置かれることがある
    if (wide && main && !/フォロワー|followers?/i.test(list.join(' '))) {
      list = texts(main, 'article, footer').slice(0, 120);
      bioList = texts(main, 'article, footer, li, [role=tablist], [role=dialog], a[href^="/stories/"]').slice(0, 40);
    }
    const s = list.join(' ');
    const num = (...res) => { for (const re of res) { const m = s.match(re); if (m) return parseNum(m[1]); } return null; };
    const N = '([\\d][\\d.,]*\\s*(?:億|万|千|[KMB](?![A-Za-z]))?)';
    const out = {
      posts: num(new RegExp(`投稿\\s*${N}\\s*件`), new RegExp(`${N}\\s*件の投稿`), new RegExp(`${N}\\s*posts?\\b`, 'i')),
      followers: num(new RegExp(`フォロワー\\s*${N}\\s*人`), new RegExp(`${N}\\s*followers?\\b`, 'i')),
      following: num(new RegExp(`フォロー中\\s*${N}\\s*人`), new RegExp(`${N}\\s*following\\b`, 'i')),
    };
    if (out.posts === null && out.followers === null) return null; // まだ読み込み中
    for (const k of Object.keys(out)) if (out[k] === null) delete out[k];
    // 「〇〇さんがフォロー中」以降は他人の名前なので読まない
    const bio = bioList.filter((t) => !/フォロー中$|^Followed by/i.test(t)).join(' ');
    out.claims = claimedCountries(bio);
    return out;
  }

  // ===== 同じ文面の照合 =====
  function textKey(s) {
    const t = (s || '').normalize('NFKC').toLowerCase()
      .replace(/(?:…|\.\.\.)?\s*(?:続きを読む|もっと見る|more)\s*$/i, '')
      .replace(/https?:\/\/\S+/g, '').replace(/[\s\u200b-\u200f\ufe0f…]/g, '');
    if ([...t].length < 25) return null;
    const p = [...t].slice(0, 40).join('');
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < p.length; i++) { const c = p.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    return (a >>> 0).toString(36) + (b >>> 0).toString(36);
  }
  function articleAuthor(art) {
    for (const l of art.querySelectorAll('a[href]')) {
      const m = (l.getAttribute('href') || '').match(/^\/([A-Za-z0-9._]{1,30})\/(?:\?.*)?$/);
      if (m && !RESERVED.has(m[1].toLowerCase())) return m[1].toLowerCase();
    }
    return null;
  }
  function articleText(art, author) {
    for (const el of art.querySelectorAll('h1, span[dir="auto"], div[dir="auto"]')) {
      if (el.querySelector('time, svg, img, form, textarea')) continue;
      if (el.closest('a')) continue;
      if ([...el.querySelectorAll('a[href]')].some((l) => (l.getAttribute('href') || '').toLowerCase().startsWith(`/${author}/`))) continue;
      const k = textKey(el.textContent);
      if (k) return k;
    }
    return null;
  }

  // ===== 点数 =====
  function score(rec, same, now = Date.now()) {
    const items = [];
    const add = (label, value, points, note) => items.push({ label, value, points, note });
    const r = rec || {};
    const over = (table, v) => (table.find(([n]) => v >= n) || [0, 0])[1];

    let days = null;
    if (r.joined) {
      days = Math.max(0, Math.floor((now - Date.parse(r.joined + 'T00:00:00Z')) / DAY));
      const p = (RULES.ageDays.find(([n]) => days < n) || [0, 0])[1];
      const [y, m] = r.joined.split('-');
      add('開設', `${y}年${+m}月${days < 365 ? `（${days}日以内）` : ''}`, p, p ? '開設から日が浅い' : '');
    } else add('開設', null, 0);

    if (r.renames != null) { const p = over(RULES.renames, r.renames); add('改名', `${r.renames}回`, p, p ? '名前を何度も変えている' : ''); }
    else add('改名', null, 0);

    const claims = r.claims || [];
    if (r.country || r.countryText) {
      const shown = r.country ? countryName(r.country) : r.countryText;
      if (r.country && claims.length) {
        const bad = !claims.includes(r.country);
        add('所在国', `${shown}／自己紹介は${claims.map(countryName).join('・')}`, bad ? RULES.mismatch : 0, bad ? '自己紹介と所在国が違う' : '');
      } else add('所在国', `${shown}（自己紹介からは比べられず）`, 0);
    } else add('所在国', null, 0);

    if (days !== null && r.posts != null) {
      const avg = r.posts / Math.max(1, days); const p = over(RULES.postsPerDay, avg);
      add('投稿ペース', `1日平均${avg >= 10 ? Math.round(avg) : avg.toFixed(1)}件`, p, p ? '投稿の数が多い' : '');
    } else add('投稿ペース', null, 0);

    if (r.following != null && r.followers != null) {
      const f = RULES.followBack;
      const bad = r.following >= f.minFollowing && r.followers * f.ratio < r.following;
      add('フォロー', `${r.following.toLocaleString('ja-JP')}人／フォロワー${r.followers.toLocaleString('ja-JP')}人`, bad ? f.points : 0, bad ? 'フォローばかり多い' : '');
    } else add('フォロー', null, 0);

    if (same) { const p = over(RULES.sameText, same); add('同じ文面', `${same}アカウントで確認`, p, p ? '同じ文面を別アカウントも投稿' : ''); }
    else add('同じ文面', null, 0);

    const total = items.reduce((s, i) => s + i.points, 0);
    const known = items.filter((i) => i.value !== null).length;
    let level = (RULES.levels.find(([n]) => total >= n) || [0, 'none'])[1];
    if ((level === 'none' || level === 'low') && !r.joined) level = 'unknown';
    return { total, level, items, known, of: items.length, verified: !!r.verified };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { clean, texts, parseDate, parseNum, countryCode, claimedCountries, profileName, readAbout, readHeader, textKey, articleAuthor, articleText, score, RULES };
    if (typeof window === 'undefined' || !globalThis.__runContent) return;
  }

  // ===== ここから画面 =====
  const store = chrome.storage.local;
  const accounts = new Map();  // 名前 → 記録
  let sameTexts = {};          // 文面の印 → { u: [名前], t: 時刻 }
  let settings = { compare: true, open: !PHONE };
  let notice = '';
  let stale = '';
  let editing = false;
  let lastPanel = '';

  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  const put = (o) => { if (alive()) store.set(o).catch(() => {}); };

  function saveAccount(name, data) {
    const old = accounts.get(name) || {};
    const next = { ...old, ...data };
    const strip = ({ t, ...x }) => JSON.stringify(x, Object.keys(x).sort());
    if (strip(old) === strip(next) && Date.now() - (old.t || 0) < DAY) return;
    next.t = Date.now();
    accounts.set(name, next);
    put({ ['a:' + name]: next });
  }

  function sameCount(name) {
    let max = 0;
    for (const v of Object.values(sameTexts)) if (v.u.includes(name)) max = Math.max(max, v.u.length);
    return max;
  }

  let textTimer = null;
  function rememberText(key, name) {
    const v = sameTexts[key] || (sameTexts[key] = { u: [], t: 0 });
    if (v.u.includes(name)) return;
    if (v.u.length < 50) v.u.push(name);
    v.t = Date.now();
    clearTimeout(textTimer);
    textTimer = setTimeout(() => {
      const ks = Object.keys(sameTexts);
      if (ks.length > MAX_TEXTS) ks.sort((a, b) => sameTexts[a].t - sameTexts[b].t).slice(0, ks.length - MAX_TEXTS).forEach((k) => delete sameTexts[k]);
      put({ texts: sameTexts });
    }, 1500);
  }

  // 投稿には属性だけを付け、色と文字はCSSで出す（インスタ側の部品を壊さないため）
  // ページ側の制限で <style> が効かないことがあるため、使えるときは CSSStyleSheet で入れる
  function addCss(target, text) {
    if (PHONE) try {
      const sheet = new CSSStyleSheet(); sheet.replaceSync(text);
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
      return true;
    } catch { /* 古いSafari */ }
    return false;
  }
  const PAGE_CSS = `
    article[data-tgc]::before{content:attr(data-tgc);display:block;box-sizing:border-box;font:600 12px/1.5 system-ui,sans-serif;padding:4px 10px;border-radius:6px;margin:0 0 6px;pointer-events:none}
    article[data-tgc-level=high]{outline:3px solid #d9480f;outline-offset:2px}
    article[data-tgc-level=high]::before{background:#d9480f;color:#fff}
    article[data-tgc-level=mid]{outline:3px solid #f2b705;outline-offset:2px}
    article[data-tgc-level=mid]::before{background:#f2b705;color:#221a00}
    article[data-tgc-level=low]::before,article[data-tgc-level=none]::before,article[data-tgc-level=unknown]::before{background:rgba(128,128,128,.18);color:inherit;font-weight:400}
    [role=dialog] article[data-tgc]::before{position:absolute;top:8px;left:8px;z-index:5;max-width:60%}
  ` + (PHONE ? `
    article[data-tgc-level=unknown]::before,article[data-tgc-level=none]::before{font-size:11px;padding:1px 10px;margin:0}
    article[data-tgc-level=high],article[data-tgc-level=mid]{outline-offset:-3px}
  ` : '');
  if (!addCss(document, PAGE_CSS)) { const css = document.createElement('style'); css.textContent = PAGE_CSS; document.documentElement.appendChild(css); }

  function setAttr(el, k, v) { if (el.getAttribute(k) !== v) el.setAttribute(k, v); }

  function markArticles() {
    const arts = [...document.querySelectorAll('article')].map((art) => [art, articleAuthor(art)]).filter(([, n]) => n);
    if (settings.compare) for (const [art, name] of arts) { const k = articleText(art, name); if (k) rememberText(k, name); }
    for (const [art, name] of arts) {
      const rec = accounts.get(name);
      const s = score(rec, settings.compare ? sameCount(name) : 0);
      const why = s.items.filter((i) => i.points).map((i) => i.note).join('・');
      let label;
      if (s.level === 'unknown') label = (rec && rec.joined) || why ? `${LEVEL_NAME.unknown}${why ? '｜' + why : ''}` : '未確認のアカウント';
      else label = `${LEVEL_NAME[s.level]} ${s.total}点${why ? '｜' + why : ''}`;
      setAttr(art, 'data-tgc-level', s.level);
      setAttr(art, 'data-tgc', label);
    }
  }

  // 右下の小窓
  const host = document.createElement('div');
  host.id = 'tgc-panel';
  host.dataset.v = '2';
  const root = host.attachShadow({ mode: 'open' });
  document.documentElement.appendChild(host);

  const h = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) k === 'on' ? Object.entries(v).forEach(([n, f]) => e.addEventListener(n, f)) : k in e ? (e[k] = v) : e.setAttribute(k, v);
    e.append(...kids.filter((x) => x !== null && x !== undefined));
    return e;
  };
  const PANEL_CSS = `
    :host{all:initial}
    .box{position:fixed;right:16px;bottom:16px;z-index:2147483000;width:300px;max-height:70vh;overflow:auto;box-sizing:border-box;background:#fff;color:#1c1c1c;border:1px solid #cfcfcf;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.2);font:13px/1.55 system-ui,"Hiragino Sans","Yu Gothic UI",sans-serif;padding:12px}
    .top{display:flex;justify-content:space-between;align-items:center;gap:8px}
    .name{font-weight:700;overflow-wrap:anywhere}
    .lv{margin:8px 0;padding:6px 10px;border-radius:8px;font-weight:700;background:#ececec}
    .high{background:#d9480f;color:#fff}.mid{background:#f2b705;color:#221a00}
    table{width:100%;border-collapse:collapse}td{padding:3px 0;vertical-align:top;border-top:1px solid #eee}
    td:first-child{white-space:nowrap;padding-right:8px;color:#555}td:last-child{text-align:right;white-space:nowrap;padding-left:6px}
    .q{color:#767676}.b{font-weight:700}
    p{margin:8px 0 0}.s{font-size:12px;color:#555}
    button{font:inherit;border:1px solid #bbb;background:#f6f6f6;color:#1c1c1c;border-radius:8px;padding:3px 9px;cursor:pointer}
    label{display:block;margin-top:6px}input{font:inherit;box-sizing:border-box}input:not([type=checkbox]){width:100%;padding:3px 6px;border:1px solid #bbb;border-radius:6px;background:#fff;color:#1c1c1c}
    .row{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
    @media (prefers-color-scheme:dark){.box{background:#1e1e1e;color:#eee;border-color:#444}.lv{background:#333}.high{background:#d9480f;color:#fff}.mid{background:#f2b705;color:#221a00}td{border-color:#333}td:first-child,.s{color:#bbb}.q{color:#999}button,input:not([type=checkbox]){background:#2b2b2b;color:#eee;border-color:#555}}
  ` + (PHONE ? `
    .box{right:8px;left:8px;width:auto;bottom:calc(58px + env(safe-area-inset-bottom,0px));max-height:52vh;font-size:14px;-webkit-overflow-scrolling:touch}
    .pill{left:auto;padding:0;border:0;background:none;box-shadow:none;overflow:visible}
    .pill button{min-height:44px;border-radius:22px;padding:6px 14px;font-weight:700;box-shadow:0 2px 10px rgba(0,0,0,.3)}
    .pill button.high{background:#d9480f;color:#fff;border-color:#d9480f}.pill button.mid{background:#f2b705;color:#221a00;border-color:#f2b705}
    button{min-height:44px;padding:6px 14px}input:not([type=checkbox]){font-size:16px;min-height:44px}input[type=checkbox]{width:20px;height:20px;vertical-align:middle}
  ` : '');
  const styled = addCss(root, PANEL_CSS);
  const styleEl = () => (styled ? null : h('style', { textContent: PANEL_CSS }));
  const show = (...kids) => root.replaceChildren(...kids.filter(Boolean));

  function editForm(name, rec) {
    const joined = h('input', { placeholder: '例: 2024年3月', value: rec.joined ? rec.joined.slice(0, 7).replace(/-0?/, '年') + '月' : '' });
    const country = h('input', { placeholder: '例: 日本', value: rec.countryText || '' });
    const ren = h('input', { placeholder: '例: 2', inputMode: 'numeric', value: rec.renames != null ? String(rec.renames) : '' });
    const err = h('p', { className: 's' });
    const save = () => {
      const d = {};
      if (joined.value.trim()) { d.joined = parseDate(clean(joined.value)); if (!d.joined) { err.textContent = '開設は「2024年3月」の形で入れてください。'; return; } } else d.joined = undefined;
      const c = clean(country.value);
      d.countryText = c || undefined; d.country = c ? countryCode(c) || undefined : undefined;
      if (c && !d.country) { err.textContent = '国名を読み取れませんでした。「日本」「Japan」のように入れてください。'; return; }
      d.renames = /^\d+$/.test(clean(ren.value).normalize('NFKC')) ? parseInt(clean(ren.value).normalize('NFKC'), 10) : undefined;
      saveAccount(name, d); editing = false; notice = ''; refresh(true);
    };
    return h('div', {},
      h('p', { className: 's' }, 'スマホのアプリで見た内容を、手で入れることもできます。'),
      h('label', {}, '開設', joined), h('label', {}, '所在国', country), h('label', {}, '改名の回数', ren), err,
      h('div', { className: 'row' }, h('button', { on: { click: save } }, '保存'), h('button', { on: { click: () => { editing = false; refresh(true); } } }, 'やめる')));
  }

  function drawPanel(force) {
    const name = profileName(location);
    const rec = name ? accounts.get(name) || {} : null;
    const s = name ? score(rec, settings.compare ? sameCount(name) : 0) : null;
    const sig = JSON.stringify([name, s, settings, notice, stale, editing, accounts.size, PHONE && !!document.querySelector('article[data-tgc]')]);
    if (!force && (sig === lastPanel || editing)) return;
    lastPanel = sig;
    const setOpen = (v) => { settings.open = v; put({ settings }); refresh(true); };
    if (!settings.open) {
      // スマホのフィードでは、投稿に帯が出ていればボタンを隠す（帯が無いときは動作確認のために残す）
      if (PHONE && !s && document.querySelector('article[data-tgc]')) { show(); return; }
      const text = s ? `手がかり: ${LEVEL_NAME[s.level]}${PHONE && s.total && s.level !== 'unknown' ? ` ${s.total}点` : ''}` : '手がかりチェッカー';
      show(styleEl(), h('div', PHONE ? { className: 'box pill' } : { className: 'box', style: 'width:auto;padding:4px' },
        h('button', { className: PHONE && s ? s.level : '', on: { click: () => setOpen(true) } }, text)));
      return;
    }
    const body = [h('div', { className: 'top' }, h('span', { className: 'name' }, name ? '@' + name : '手がかりチェッカー'), h('button', { on: { click: () => setOpen(false) } }, PHONE ? '閉じる' : '小さくする'))];
    if (stale) body.push(h('p', { className: 'b' }, stale));
    if (notice) body.push(h('p', { className: 's' }, notice));
    if (name && editing) body.push(editForm(name, rec));
    else if (name) {
      body.push(h('div', { className: 'lv ' + s.level }, s.level === 'unknown' ? LEVEL_NAME.unknown : `${LEVEL_NAME[s.level]}（${s.total}点）`));
      body.push(h('table', {}, ...s.items.map((i) => h('tr', {},
        h('td', {}, i.label),
        h('td', { className: i.value === null ? 'q' : '' }, i.value === null ? '不明' : i.value, i.note ? h('div', { className: 'b' }, i.note) : null),
        h('td', { className: i.points ? 'b' : 'q' }, i.points ? `+${i.points}` : i.value === null ? '' : '0')))));
      if (!rec.joined) body.push(h('p', {}, PHONE ? '「…」から「このアカウントについて」を開くと読み取ります。出ないときは、アプリで見た値を下から手で入れてください。' : '名前の横の「…」から「このアカウントについて」を開くと、ここに読み取ります。'));
      if (s.verified) body.push(h('p', { className: 's' }, '認証済みの表示あり（点数には入れていません）。'));
      body.push(h('p', { className: 's' }, `${s.of}項目のうち${s.of - s.known}項目が不明。点数は確認のきっかけで、プロパガンダかどうかの判定ではありません。`));
      body.push(h('div', { className: 'row' }, h('button', { on: { click: () => { editing = true; refresh(true); } } }, '手で入れる・直す')));
    } else body.push(h('p', {}, 'アカウントのページを開くと、手がかりをここに出します。'));

    const cmp = h('input', { type: 'checkbox', checked: settings.compare, on: { change: (e) => { settings.compare = e.target.checked; put({ settings }); refresh(true); } } });
    body.push(h('label', { className: 's' }, cmp, ' 見た投稿の文面を照らし合わせる'));
    const wipe = h('button', { on: { click: async () => {
      if (wipe.dataset.sure !== '1') { wipe.dataset.sure = '1'; wipe.textContent = 'もう一度押すと全部消えます'; return; }
      clearTimeout(textTimer); accounts.clear(); sameTexts = {};
      await store.clear().catch(() => {}); put({ settings }); notice = '記録を消しました。'; refresh(true);
    } } }, `記録を消す（${accounts.size}件）`);
    body.push(h('div', { className: 'row' }, wipe));
    show(styleEl(), h('div', { className: 'box' }, ...body));
  }

  function refresh(force) { markArticles(); drawPanel(force); }

  let lastPath = location.pathname;
  function scan() {
    if (!alive()) { stop(); return; }
    // 入れ直す前の古い版が残って一緒に動いているときは、古い小窓を消して知らせる
    if (PHONE) for (const old of document.querySelectorAll('#tgc-panel:not([data-v])')) {
      old.remove();
      stale = '古い版も動いています。Userscriptsの一覧で「インスタ手がかりチェッカー（iPhone版）」を押してオフにしてください。';
    }
    if (location.pathname !== lastPath) { lastPath = location.pathname; notice = ''; editing = false; lastPanel = ''; }
    const about = readAbout(document, location);
    if (about) {
      if (about.user) { saveAccount(about.user, about.data); notice = `@${about.user} の「このアカウントについて」を読み取りました。`; }
      else notice = '誰の情報か見分けられなかったので、記録しませんでした。';
    }
    const name = profileName(location);
    if (name) { const hd = readHeader(document, name); if (hd) saveAccount(name, hd); }
    refresh(false);
  }

  let timer = null;
  const queue = () => { if (!timer) timer = setTimeout(() => { timer = null; scan(); }, 400); };
  const mo = new MutationObserver(queue);
  const tick = setInterval(() => { if (location.pathname !== lastPath) queue(); }, 700);
  function stop() { mo.disconnect(); clearInterval(tick); }

  store.get(null).then((all) => {
    const now = Date.now(); const dead = [];
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith('a:')) continue;
      if (now - (v.t || 0) > KEEP_DAYS * DAY) dead.push(k); else accounts.set(k.slice(2), v);
    }
    if (dead.length) store.remove(dead).catch(() => {});
    if (all.settings) settings = { ...settings, ...all.settings };
    for (const [k, v] of Object.entries(all.texts || {})) if (now - v.t < KEEP_TEXT_DAYS * DAY) sameTexts[k] = v;
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    scan();
  });
})();

})();
