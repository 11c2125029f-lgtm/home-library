// おうち図書館：データはこの端末の中(IndexedDB)だけに保存する
'use strict';

const view = document.getElementById('view');
const FACES = { good: '😄', soso: '🙂', hmm: '😕' };
const today = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD

/* ---------- 保存 ---------- */
let db;
function openDb() {
  return new Promise((ok, ng) => {
    const r = indexedDB.open('ouchi-library', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('books', { keyPath: 'id' });
      r.result.createObjectStore('events', { keyPath: 'key', autoIncrement: true });
      r.result.createObjectStore('photos', { keyPath: 'key', autoIncrement: true });
    };
    r.onsuccess = () => { db = r.result; ok(); };
    r.onerror = () => ng(r.error);
  });
}
function tx(store, mode, fn) {
  return new Promise((ok, ng) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => ok(req && req.result);
    t.onerror = () => ng(t.error);
  });
}
const all = s => tx(s, 'readonly', o => o.getAll());
const put = (s, v) => tx(s, 'readwrite', o => o.put(v));
const del = (s, k) => tx(s, 'readwrite', o => o.delete(k));
const getBook = id => tx('books', 'readonly', o => o.get(id));

/* ---------- 本と貸出 ---------- */
const lastLoan = b => b.loans[b.loans.length - 1];
const onLoan = b => b.loans.length > 0 && !lastLoan(b).returned;

// 取り込みデータ {b:借りた日, d:返却期限, books:[[番号,書名,ISBN,税抜価格,著者]]}
async function importLoan(data) {
  if (!data || !Array.isArray(data.books) || !data.b || !data.d) throw new Error('形式が違います');
  for (const [id, title, isbn, price, author] of data.books) {
    const b = (await getBook(String(id))) || { id: String(id), loans: [] };
    b.title = b.title || title;
    b.isbn = b.isbn || isbn || '';
    b.price = b.price || price || 0;
    b.author = b.author || author || '';
    if (!b.loans.some(l => l.borrowed === data.b)) b.loans.push({ borrowed: data.b, due: data.d, returned: '' });
    b.loans.sort((x, y) => x.borrowed.localeCompare(y.borrowed));
    b.updated = Date.now();
    await put('books', b);
  }
  scheduleSync();
  return data.books.length;
}

// QRの文字列 "OL1:" + gzip(JSON) のbase64
async function decodeQr(text) {
  const bytes = Uint8Array.from(atob(text.slice(4)), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

const stateOf = events => {
  const m = {};
  for (const e of [...events].sort((a, b) => a.at.localeCompare(b.at))) {
    const s = m[e.book] || (m[e.book] = { reads: 0, face: '' });
    if (e.type === 'read') s.reads++;
    if (e.type === 'face') s.face = e.value;
  }
  return m;
};
const addEvent = async (book, type, value) => {
  await put('events', { uid: crypto.randomUUID(), book, type, value: value || '', at: new Date().toISOString() });
  scheduleSync();
};

/* ---------- 音 ---------- */
let audio;
function beep() {
  audio = audio || new AudioContext();
  audio.resume();
  [880, 1320].forEach((f, i) => {
    const o = audio.createOscillator();
    o.frequency.value = f;
    o.connect(audio.destination);
    o.start(audio.currentTime + i * 0.1);
    o.stop(audio.currentTime + i * 0.1 + 0.1);
  });
}
function say(text) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  speechSynthesis.speak(u);
}

/* ---------- カメラと読み取り ---------- */
let cam = { run: 0, stream: null, zxing: null };
function stopCamera() {
  cam.run++;
  if (cam.zxing) cam.zxing.reset();
  if (cam.stream) cam.stream.getTracks().forEach(t => t.stop());
  cam.stream = cam.zxing = null;
}
const facing = () => localStorage.getItem('facing') || 'environment';

async function startCamera(video) {
  stopCamera();
  const run = cam.run;
  const s = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing(), width: { ideal: 1920 }, height: { ideal: 1080 } } });
  if (run !== cam.run) { s.getTracks().forEach(t => t.stop()); return null; }
  cam.stream = s;
  video.srcObject = s;
  await video.play();
  const track = s.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  if (caps.focusMode && caps.focusMode.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }
  return run;
}

// onText が true を返したら読み取り終了
async function scan(video, onText) {
  const run = await startCamera(video);
  if (run === null) return;
  const wanted = ['codabar', 'ean_13', 'qr_code'];
  let formats = [];
  if ('BarcodeDetector' in window) {
    const ok = await BarcodeDetector.getSupportedFormats();
    formats = wanted.filter(f => ok.includes(f));
  }
  let busy = false;
  const hit = async text => {
    if (busy || run !== cam.run) return;
    busy = true;
    const done = await onText(text);
    if (!done) setTimeout(() => { busy = false; }, 800);
  };
  if (formats.length === wanted.length) {
    const detector = new BarcodeDetector({ formats });
    const loop = async () => {
      if (run !== cam.run) return;
      try { for (const c of await detector.detect(video)) await hit(c.rawValue); } catch (e) { /* 次の回で読む */ }
      setTimeout(loop, 150);
    };
    loop();
  } else {
    if (!window.ZXing) await loadScript('https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js');
    if (run !== cam.run) return;
    const F = ZXing.BarcodeFormat;
    cam.zxing = new ZXing.BrowserMultiFormatReader(
      new Map([[ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.CODABAR, F.EAN_13, F.QR_CODE]]]));
    cam.zxing.decodeFromStream(cam.stream, video, r => { if (r) hit(r.getText()); });
  }
}
function loadScript(src) {
  return new Promise((ok, ng) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => ng(new Error('読み取り部品を読み込めません'));
    document.head.appendChild(s);
  });
}

// 図書館シールの番号(9桁)。違うものは null
const libraryId = text => {
  const id = text.replace(/^[A-D]|[A-D]$/gi, '');
  return /^\d{9}$/.test(id) ? id : null;
};
function eanOk(s) {
  if (!/^\d{13}$/.test(s)) return false;
  const sum = [...s.slice(0, 12)].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(s[12]);
}

// ぶれの少ない1枚を選んで撮る（8枚撮って輪郭が一番はっきりしたもの）
async function capture(video, square) {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w) return null;
  const side = Math.min(w, h);
  const sw = square ? side : w, sh = square ? side : h;
  const scale = Math.min(1, (square ? 900 : 1600) / Math.max(sw, sh));
  let best = null, bestScore = -1;
  for (let n = 0; n < 8; n++) {
    const c = document.createElement('canvas');
    c.width = Math.round(sw * scale); c.height = Math.round(sh * scale);
    const g = c.getContext('2d');
    g.drawImage(video, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let score = 0;
    for (let i = 0; i < d.length - 8; i += 16) score += Math.abs(d[i + 1] - d[i + 5]);
    if (score > bestScore) { bestScore = score; best = c; }
    await new Promise(r => setTimeout(r, 60));
  }
  return new Promise(ok => best.toBlob(ok, 'image/jpeg', 0.85));
}

/* ---------- 画面部品 ---------- */
function el(tag, props, ...kids) {
  const e = Object.assign(document.createElement(tag), props || {});
  e.append(...kids.filter(k => k !== null && k !== undefined && k !== false));
  return e;
}
const btn = (label, fn, cls) => el('button', { textContent: label, onclick: fn, className: cls || '' });
// 画像用の一時URLは読み込み終わったら破棄する
const img = blob => { const u = URL.createObjectURL(blob); return el('img', { src: u, alt: '', onload: () => URL.revokeObjectURL(u) }); };
// タッチで画面いっぱいに表示し、もう一度タッチで閉じる
function zoomable(blob) {
  const thumb = img(blob);
  thumb.onclick = () => {
    const box = el('div', { className: 'zoom', onclick: () => box.remove() }, img(blob), el('span', { textContent: '✖' }));
    view.append(box);
  };
  return thumb;
}
let screen = null; // 同期で内容が変わったら描き直す一覧画面
function show(...nodes) {
  stopCamera();
  screen = null;
  view.replaceChildren(...nodes.filter(Boolean));
  window.scrollTo(0, 0);
}
function tile(b, photos, mark, onclick) {
  const hue = Number(b.id.slice(-3)) * 47 % 360;
  const cover = photos.filter(p => p.book === b.id && p.type === 'cover').pop();
  const t = el('div', { className: 'book', onclick }, cover ? img(cover.blob) : el('span', { textContent: b.title }),
    el('span', { className: 'mark', textContent: mark || '' }));
  t.style.background = `hsl(${hue},75%,82%)`;
  return t;
}

/* ---------- 子どもの画面 ---------- */
// 開いている日付の区切り（本の画面から戻っても保つ）
const openGroups = new Set();
const localDay = iso => new Date(iso).toLocaleDateString('sv-SE');
const jpDate = d => `${Number(d.slice(0, 4))}年${Number(d.slice(5, 7))}月${Number(d.slice(8))}日`;

async function home() {
  const [books, events, photos] = await Promise.all([all('books'), all('events'), all('photos')]);
  const st = stateOf(events);
  const shelf = books.filter(onLoan);
  const gear = btn('⚙️', null, 'sub');
  let hold; // 親の画面は2秒の長押しで開く
  gear.onpointerdown = () => { hold = setTimeout(parent, 2000); };
  gear.onpointerup = gear.onpointerleave = gear.onpointercancel = () => clearTimeout(hold);
  gear.oncontextmenu = e => e.preventDefault();

  // 借りた日ごとにまとめる
  const groups = new Map();
  for (const b of books) {
    for (const loan of b.loans) {
      if (!groups.has(loan.borrowed)) groups.set(loan.borrowed, []);
      groups.get(loan.borrowed).push({ b, loan });
    }
  }
  let readNow = 0, yenNow = 0;
  const sections = [...groups.keys()].sort().reverse().map((date, i) => {
    let read = 0, yen = 0;
    const tiles = groups.get(date).map(({ b, loan }) => {
      // この貸出の期間に読んだかどうか
      const n = events.filter(e => e.book === b.id && e.type === 'read' &&
        localDay(e.at) >= loan.borrowed && (!loan.returned || localDay(e.at) <= loan.returned)).length;
      if (n) { read++; yen += b.price || 0; }
      const face = st[b.id] && st[b.id].face;
      return tile(b, photos, n ? (face ? FACES[face] : '⭐') : '', () => bookPage(b.id));
    });
    const borrowing = groups.get(date).some(x => !x.loan.returned);
    if (borrowing) { readNow += read; yenNow += yen; }
    const box = el('details', { open: openGroups.has(date) || (!openGroups.size && i === 0) },
      el('summary', null, `📅 ${jpDate(date)}${borrowing ? '　📖' : ''}`,
        el('small', { textContent: `よんだ ${read}／${tiles.length}冊　🪙 ${yen.toLocaleString()}円${borrowing ? '' : '　かえしたよ'}` })),
      el('div', { className: 'shelf' }, ...tiles));
    box.ontoggle = () => { if (box.open) openGroups.add(date); else openGroups.delete(date); };
    return box;
  });

  show(
    el('header', null, el('div', { className: 'count', textContent: `📚 ${readNow}／${shelf.length}　🪙 ${yenNow.toLocaleString()}円` }), gear),
    books.length ? null : el('p', { textContent: '⚙️を2秒長押しして、借りた本を取り込んでください。' }),
    ...sections,
    el('div', { className: 'bottom' }, btn('📷 ピッ', pi, 'big'))
  );
  screen = home;
}

function cameraBox() {
  const video = el('video', { playsInline: true, muted: true, autoplay: true });
  return video;
}
function flipButton(again) {
  return btn('🔄', () => { localStorage.setItem('facing', facing() === 'user' ? 'environment' : 'user'); again(); }, 'big sub');
}
function withCamera(promise, msg) {
  promise.catch(e => { msg.textContent = 'カメラを使えません: ' + e.message; });
}

function pi() {
  const video = cameraBox(), msg = el('p', { textContent: 'としょかんの シールを みせてね' });
  show(video, msg, el('div', { className: 'row' }, btn('🏠', home, 'big'), flipButton(pi)));
  say('シールをみせてね');
  withCamera(scan(video, async text => {
    const id = libraryId(text);
    if (!id) return false;
    if (!(await getBook(id))) { msg.textContent = `この本はまだ登録されていません（${id}）`; return false; }
    beep();
    await recordRead(id, 120);
    bookPage(id);
    return true;
  }), msg);
}

// 短い時間の「ピッ」の繰り返しは1回と数える
async function recordRead(id, gapSec) {
  const last = (await all('events')).filter(e => e.book === id && e.type === 'read').sort((a, b) => a.at.localeCompare(b.at)).pop();
  if (!last || Date.now() - Date.parse(last.at) > gapSec * 1000) await addEvent(id, 'read');
}

async function bookPage(id) {
  const [b, events, photos] = await Promise.all([getBook(id), all('events'), all('photos')]);
  const s = stateOf(events)[id] || { reads: 0, face: '' };
  const hero = tile(b, photos, '', () => say(b.title));
  hero.classList.add('hero');
  show(
    hero,
    el('div', { className: 'row count', textContent: s.reads ? '⭐'.repeat(Math.min(s.reads, 10)) : '' }),
    el('div', { className: 'row' }, ...Object.entries(FACES).map(([k, f]) =>
      btn(f, async () => { await addEvent(id, 'face', k); beep(); bookPage(id); }, 'big sub' + (s.face === k ? ' on' : '')))),
    el('div', { className: 'row' },
      onLoan(b) && btn(s.reads ? '🔁 もういっかい' : '📖 よんだ', async () => { await recordRead(id, 5); beep(); bookPage(id); }, 'big'),
      btn('📸 すきなページ', () => shoot(id, 'page'), 'big')),
    el('div', { className: 'photos' }, ...photos.filter(p => p.book === id && p.type === 'page').map(p => zoomable(p.blob))),
    // 親向けの本の情報。確かでないものは、その旨を添える
    (b.genre || b.ccode || b.ndc) && el('div', { className: 'info' },
      el('p', null, el('b', { textContent: b.genre || '' }), ...(b.themes || []).map(t => el('span', { className: 'tag', textContent: t }))),
      el('p', { textContent: b.summary || '' }),
      el('p', { className: 'note', textContent: [b.ccode && `バーコードの分類：${cLabel(b.ccode)}`,
        b.ndc && `図書館の分類：${b.ndc}${b.ndc.startsWith('726') ? '（絵本）' : ''}`,
        (b.subjects || []).length && `件名：${b.subjects.join('、')}`].filter(Boolean).join('　') }),
      el('p', { className: 'note', textContent: [b.author, b.infoSrc === 'guess' ? '※書名からの推定' : b.infoSrc === 'memory' ? '※AIの知識から（未確認）' : ''].filter(Boolean).join('　') })),
    el('div', { className: 'bottom' }, btn('🏠', home, 'big'))
  );
  say(b.title);
}

function shoot(id, type, back) {
  const done = back || (() => bookPage(id));
  const video = cameraBox(), msg = el('p');
  const shutter = btn('🔴', async () => {
    shutter.disabled = true;
    const blob = await capture(video, type === 'cover');
    if (!blob) { shutter.disabled = false; return; }
    await put('photos', { uid: crypto.randomUUID(), book: id, type, blob, at: new Date().toISOString() });
    scheduleSync();
    beep(); done();
  }, 'big');
  show(video, msg, el('div', { className: 'row' }, btn('↩️', done, 'big sub'), shutter, flipButton(() => shoot(id, type, back))));
  withCamera(startCamera(video), msg);
}

/* ---------- 親の画面 ---------- */
const parentNav = () => el('div', { className: 'row' },
  btn('🏠 子どもの画面', home, 'sub'), btn('本の一覧', parent), btn('貸出票を撮る', receiptPage), btn('同期', pairPage), btn('QRで取り込む', importPage),
  btn('返却チェック', returnCheck), btn('バックアップ', backupPage));

async function parent() {
  const [books, events, photos] = await Promise.all([all('books'), all('events'), all('photos')]);
  const st = stateOf(events);
  const shelf = books.filter(onLoan);
  const due = shelf.map(b => lastLoan(b).due).sort()[0];
  const sum = shelf.reduce((a, b) => a + (b.price || 0), 0);
  const unknown = shelf.filter(b => !b.price).length;
  show(parentNav(),
    el('h2', { textContent: due ? `返却期限 ${due}（あと${Math.round((Date.parse(due) - Date.parse(today())) / 86400000)}日）` : '借りている本はありません' }),
    el('p', { textContent: `借りている本 ${shelf.length}冊／定価の合計（税抜・分かる本だけ） ${sum.toLocaleString()}円／値段が未登録 ${unknown}冊` }),
    el('table', null,
      el('tr', null, ...['書名', '読んだ', '借りた回数', '値段', ''].map(t => el('th', { textContent: t }))),
      ...books.sort((a, b) => Number(onLoan(b)) - Number(onLoan(a))).map(b => {
        const s = st[b.id] || { reads: 0, face: '' };
        return el('tr', null,
          el('td', { textContent: b.title + (onLoan(b) ? '' : '（返却済み）') }),
          el('td', { textContent: `${s.reads}回 ${FACES[s.face] || ''}` }),
          el('td', { textContent: `${b.loans.length}回` }),
          el('td', { textContent: b.price ? `${b.price}円` : '—' }),
          el('td', null, btn(photos.some(p => p.book === b.id && p.type === 'cover') ? '表紙撮り直し' : '表紙', () => shoot(b.id, 'cover', parent), 'sub'),
            ' ', btn('裏バーコード', () => backCode(b.id), 'sub')));
      })));
  screen = parent;
}

// 裏の2段バーコードから ISBN と値段を登録
// 裏の2段目の分類記号（Cコード）。日本図書コード管理センターの表に基づく
const C_TARGET = ['一般', '教養', '実用', '専門', '教科書', '女性', '小中の学参', '高校の学参', '児童', '雑誌扱い'];
const C_FORM = ['単行本', '文庫', '新書', '全集・双書', 'ムックなど', '事典', '図鑑', '絵本', '電子媒体', 'コミック'];
const C_CONTENT = {'00': '総記','01': '百科事典','02': '年鑑・雑誌','04': '情報科学','10': '哲学','11': '心理','12': '倫理','14': '宗教','15': '仏教','16': 'キリスト教','20': '歴史','21': '日本の歴史','22': '外国の歴史','23': '伝記','25': '地理','26': '旅','30': '社会科学','31': '政治','32': '法律','33': '経済','34': '経営','36': '社会','37': '教育','39': '民族・風習','40': '自然科学','41': '数学','42': '物理','43': '化学','44': '天文・地学','45': '生き物','47': '医学','50': '工学','51': '土木','52': '建築','53': '機械','54': '電気','55': '電子通信','56': '海事・兵器','57': '採鉱・冶金','58': '各種工業','60': '産業','61': '農林業','62': '水産業','63': '商業','65': '交通・通信','70': '芸術','71': '絵画・彫刻','72': '写真・工芸','73': '音楽・舞踊','74': '演劇・映画','75': '体育・スポーツ','76': '娯楽','77': 'くらし・しつけ','78': '手帳・カレンダー','79': 'コミックス','80': 'ことば','81': '日本語','82': '英語','84': 'ドイツ語','85': 'フランス語','87': '各国語','90': '文学','91': '日本文学','92': '日本の詩歌','93': '日本の物語','95': '日本の随筆など','97': '外国の物語','98': '外国文学その他'};
const cLabel = c => /^\d{4}$/.test(c || '') ? [C_TARGET[c[0]], C_FORM[c[1]], C_CONTENT[c.slice(2)]].filter(Boolean).join('／') : '';

function backCode(id) {
  const video = cameraBox(), msg = el('p', { textContent: '裏の2段バーコードを写してください' });
  const got = {};
  const save = async () => {
    const b = await getBook(id);
    if (got.isbn) b.isbn = got.isbn;
    if (got.price) { b.price = got.price; b.ccode = got.ccode; }
    b.updated = Date.now();
    await put('books', b);
    scheduleSync();
  };
  show(video, msg, el('div', { className: 'row' }, btn('↩️ 一覧へ', parent, 'big sub'), flipButton(() => backCode(id))));
  withCamera(scan(video, async text => {
    if (!eanOk(text)) return false;
    if (/^97[89]/.test(text)) got.isbn = text;
    else if (/^192/.test(text)) { got.ccode = text.slice(3, 7); got.price = Number(text.slice(7, 12)); }
    else return false;
    beep();
    await save();
    msg.textContent = `ISBN ${got.isbn || '未'}／値段 ${got.price ? got.price + '円' : '未'}${got.ccode ? '／' + cLabel(got.ccode) : ''}`;
    return Boolean(got.isbn && got.price);
  }), msg);
}

function importPage() {
  const video = cameraBox(), msg = el('p', { textContent: 'スマホに表示したQRコードを写してください' });
  const done = async data => { const n = await importLoan(data); beep(); msg.textContent = `${n}冊を取り込みました`; };
  const file = el('input', { type: 'file', accept: '.json,application/json' });
  file.onchange = async () => {
    try { await done(JSON.parse(await file.files[0].text())); } catch (e) { msg.textContent = '取り込めません: ' + e.message; }
  };
  show(parentNav(), video, msg, el('div', { className: 'row' }, flipButton(importPage)),
    el('p', { className: 'note' }, 'ファイルから取り込む: ', file));
  withCamera(scan(video, async text => {
    if (!text.startsWith('OL1:')) return false;
    try { await done(await decodeQr(text)); stopCamera(); return true; }
    catch (e) { msg.textContent = '取り込めません: ' + e.message; return false; }
  }), msg);
}

async function returnCheck() {
  const checked = new Set();
  const shelf = (await all('books')).filter(onLoan);
  const video = cameraBox(), msg = el('h2'), list = el('ul');
  const draw = () => {
    const rest = shelf.filter(b => !checked.has(b.id));
    msg.textContent = `確認 ${checked.size}／${shelf.length}冊（あと${rest.length}冊）`;
    list.replaceChildren(...rest.map(b => el('li', { textContent: `${b.title}（${b.id}） ` },
      btn('手で確認', () => { checked.add(b.id); draw(); }, 'sub'))));
  };
  const finish = btn('確認した本を「返却済み」にする', async () => {
    if (!checked.size || !confirm(`${checked.size}冊を返却済みにしますか？`)) return;
    for (const b of shelf.filter(x => checked.has(x.id))) { lastLoan(b).returned = today(); b.updated = Date.now(); await put('books', b); }
    scheduleSync();
    parent();
  });
  show(parentNav(), video, msg, el('div', { className: 'row' }, finish, flipButton(returnCheck)), list);
  draw();
  if (!shelf.length) return;
  withCamera(scan(video, async text => {
    const id = libraryId(text);
    if (id && shelf.some(b => b.id === id) && !checked.has(id)) { checked.add(id); beep(); draw(); }
    return false;
  }), msg);
}

/* ---------- バックアップ ---------- */
const toDataUrl = blob => new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
async function exportData() {
  const [books, events, photos] = await Promise.all([all('books'), all('events'), all('photos')]);
  for (const p of photos) p.blob = await toDataUrl(p.blob);
  return JSON.stringify({ app: 'ouchi-library', books, events, photos });
}
async function restoreData(text) {
  const d = JSON.parse(text);
  if (d.app !== 'ouchi-library') throw new Error('このアプリのバックアップではありません');
  const photos = [];
  for (const p of d.photos) photos.push({ ...p, blob: await (await fetch(p.blob)).blob() });
  for (const [store, rows] of [['books', d.books], ['events', d.events], ['photos', photos]]) {
    await tx(store, 'readwrite', o => { o.clear(); rows.forEach(r => o.put(r)); });
  }
}
function backupPage() {
  const msg = el('p');
  const file = el('input', { type: 'file', accept: '.json,application/json' });
  file.onchange = async () => {
    if (!confirm('今の記録を消して、ファイルの内容に置き換えますか？')) return;
    try { await restoreData(await file.files[0].text()); msg.textContent = '復元しました'; }
    catch (e) { msg.textContent = '復元できません: ' + e.message; }
  };
  show(parentNav(), el('h2', { textContent: 'バックアップ' }),
    el('p', { textContent: '記録と写真はこのタブレットの中だけにあります。月に1回は書き出してください。' }),
    btn('ファイルに書き出す', async () => {
      const a = el('a', { href: URL.createObjectURL(new Blob([await exportData()], { type: 'application/json' })),
        download: `ouchi-library-${today()}.json` });
      a.click(); msg.textContent = '書き出しました（ダウンロード内）';
    }),
    el('p', { className: 'note' }, 'ファイルから復元: ', file), msg);
}

openDb().then(() => {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  home();
  startSync();
}).catch(e => { view.textContent = '起動できません: ' + e.message; });
