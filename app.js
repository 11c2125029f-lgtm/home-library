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
// 買って持っている本。own は 'have'（家にある）か 'gone'（手放した）。貸出は持たない
const owned = b => b.own === 'have';
const readable = b => onLoan(b) || owned(b);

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
    const s = m[e.book] || (m[e.book] = { reads: 0, nights: 0, face: '' });
    if (e.type === 'read') { s.reads++; if (e.value === 'night') { s.nights++; if (localDay(e.at) === today()) s.tonight = true; } }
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
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'ja-JP';
  // 何も読んでいないのに止める命令を送ると、直後の読み上げが消える端末がある
  if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
  speechSynthesis.resume(); // 一時停止のまま固まった場合に備える
  speechSynthesis.speak(u);
}
// iPhoneは、最初の読み上げを画面に触れた瞬間に始めないと、以後も鳴らないことがある
addEventListener('pointerdown', () => { if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance('')); }, { once: true, capture: true });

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
// 娘さんの声の録音
let recorder = null;
function stopRecording() { if (recorder && recorder.state === 'recording') recorder.stop(); }
async function toggleRecording(id, button) {
  if (recorder) return stopRecording();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // iPhoneでも確実に聞ける形式（AAC）を先に選ぶ
    const mime = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t));
    const rec = recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const parts = [];
    let limit;
    rec.ondataavailable = e => parts.push(e.data);
    rec.onstop = async () => {
      clearTimeout(limit);
      stream.getTracks().forEach(t => t.stop());
      recorder = null;
      const blob = new Blob(parts, { type: rec.mimeType });
      if (blob.size) {
        await put('photos', { book: id, type: 'voice', at: new Date().toISOString(), blob });
        scheduleSync(); beep();
      }
      // その本を開いたままなら、聞くボタンを出し直す
      if (button.isConnected) bookPage(id, true);
    };
    rec.start();
    limit = setTimeout(stopRecording, 5 * 60 * 1000); // 止め忘れは5分で終える
    button.textContent = '⏹ おしまい';
    button.classList.add('rec');
  } catch (e) { recorder = null; button.textContent = 'マイクを使えません'; }
}
const playable = p => el('div', { className: 'voice' },
  el('small', { textContent: `🎤 ${jpDate(localDay(p.at))}` }), el('audio', { controls: true, src: URL.createObjectURL(p.blob) }));

/* ---------- 新しい版への切り替え ---------- */
// 開きっぱなしや端末に残った古い画面のままにならないよう、版が変わっていたら読み直す
const VERSION = '20270102-1447';
async function checkUpdate() {
  try {
    const { v } = await (await fetch('version.json', { cache: 'no-store' })).json();
    const busy = (recorder && recorder.state === 'recording') || cam.stream || /INPUT|TEXTAREA/.test(document.activeElement.tagName);
    if (v === VERSION || busy || sessionStorage.getItem('updated') === v) return;
    sessionStorage.setItem('updated', v);
    await Promise.all(['./', 'index.html', 'app.js', 'sync.js', 'lookup.js', 'parent.js'].map(f => fetch(f, { cache: 'reload' })));
    location.reload();
  } catch (e) { /* 電波が無いときは今の版のまま */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(); });
addEventListener('load', checkUpdate);

function show(...nodes) {
  stopRecording();
  stopCamera();
  screen = null;
  view.replaceChildren(...nodes.filter(Boolean));
  window.scrollTo(0, 0);
}
// 表紙の写真が無い本は、版元ドットコムの画像をリンクで表示する（保存はしない）
function remoteCover(b) {
  const isbn = String(b.isbn || '').replace(/-/g, '');
  if (!/^97[89]\d{10}$/.test(isbn)) return null;
  const i = el('img', { className: 'remote', alt: b.title, referrerPolicy: 'no-referrer' });
  // 画像が無い本や、電波が無いときは、書名の表紙に戻す
  i.onerror = () => i.replaceWith(el('span', { textContent: b.title }));
  // 無い本には幅50の空の画像が返り、エラーにならないので、大きさでも見分ける
  i.onload = () => { if (i.naturalWidth <= 50) i.onerror(); };
  i.src = `https://img.hanmoto.com/bd/img/${isbn}.jpg`;
  return i;
}
const editionNote = b => b.edition === 'latest' ? '※版は最新版を仮に採用' : '';

function tile(b, photos, mark, onclick) {
  const hue = Number(b.id.replace(/\D/g, '').slice(-3)) * 47 % 360;
  const cover = photos.filter(p => p.book === b.id && p.type === 'cover').pop();
  const t = el('div', { className: 'book', onclick }, cover ? img(cover.blob) : remoteCover(b) || el('span', { textContent: b.title }),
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
  recDate = '';
  const [books, events, photos] = await Promise.all([all('books'), liveEvents(), all('photos')]);
  const st = stateOf(events);
  const shelf = books.filter(onLoan);
  const gear = btn('⚙️', null, 'sub');
  let hold; // 親の画面は2秒の長押しで開く
  // 親が使う端末では、1回押すだけで開く
  if (isParentDevice()) gear.onclick = parent;
  else gear.onpointerdown = () => { hold = setTimeout(parent, 2000); };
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
      const mine = events.filter(e => e.book === b.id && e.type === 'read' &&
        localDay(e.at) >= loan.borrowed && (!loan.returned || localDay(e.at) <= loan.returned));
      const n = mine.length;
      if (n) { read++; yen += b.price || 0; }
      const face = st[b.id] && st[b.id].face;
      return tile(b, photos, n ? (mine.some(e => e.value === 'night') ? '🌙' : '') + (face ? FACES[face] : mine.some(e => e.value !== 'night') ? '⭐' : '') : '', () => bookPage(b.id));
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

  // 持っている本は、借りている本のすぐ下にまとめる
  const mineBooks = books.filter(owned).sort((x, y) => x.title.localeCompare(y.title, 'ja'));
  if (mineBooks.length) {
    let read = 0;
    const tiles = mineBooks.map(b => {
      const s = st[b.id];
      const reads = s ? s.reads : 0, nights = s ? s.nights : 0;
      if (reads) read++;
      return tile(b, photos, reads ? (nights ? '🌙' : '') + (s.face ? FACES[s.face] : reads > nights ? '⭐' : '') : '', () => bookPage(b.id));
    });
    const box = el('details', { open: openGroups.has('home') || !groups.size },
      el('summary', null, '🏠 おうちの本', el('small', { textContent: `よんだ ${read}／${tiles.length}冊` })),
      el('div', { className: 'shelf' }, ...tiles));
    box.ontoggle = () => { if (box.open) openGroups.add('home'); else openGroups.delete('home'); };
    const returnedAt = [...groups.keys()].sort().reverse().findIndex(d => groups.get(d).every(x => x.loan.returned));
    sections.splice(returnedAt < 0 ? sections.length : returnedAt, 0, box);
  }

  show(
    el('header', null, el('div', { className: 'count', textContent: `📚 ${readNow}／${shelf.length}　🪙 ${yenNow.toLocaleString()}円` }), gear),
    books.length ? null : el('p', { textContent: '⚙️を2秒長押しして、借りた本を取り込んでください。' }),
    ...sections,
    el('div', { className: 'bottom' }, btn('📷 ピッ', pi, 'big'), btn('📅', () => calendarPage(), 'big pink'))
  );
  screen = home;
}

/* ---------- 読書カレンダー ---------- */
// 日ごとに読んだ本の冊数を出す（同じ日に同じ本を何回読んでも1冊）。日を押すと、その日の本が並ぶ
async function calendarPage(month, day, asParent) {
  const [books, events, photos] = await Promise.all([all('books'), liveEvents(), all('photos')]);
  const byDay = new Map(), nightDays = new Set(), nightBooks = new Set();
  for (const e of events) {
    if (e.type !== 'read') continue;
    const d = localDay(e.at);
    if (e.value === 'night') { nightDays.add(d); nightBooks.add(d + ' ' + e.book); }
    if (!byDay.has(d)) byDay.set(d, new Map());
    byDay.get(d).set(e.book, (byDay.get(d).get(e.book) || 0) + 1);
  }
  month = month || today().slice(0, 7);
  day = day || (month === today().slice(0, 7) ? today() : '');
  const [y, m] = month.split('-').map(Number);
  const move = n => calendarPage(new Date(y, m - 1 + n, 1).toLocaleDateString('sv-SE').slice(0, 7), '', asParent);
  const cells = [...'日月火水木金土'].map(w => el('b', { textContent: w }));
  for (let i = new Date(y, m - 1, 1).getDay(); i > 0; i--) cells.push(el('span'));
  for (let d = 1; d <= new Date(y, m, 0).getDate(); d++) {
    const key = `${month}-${String(d).padStart(2, '0')}`, n = byDay.has(key) ? byDay.get(key).size : 0;
    cells.push(el('button', { className: ['day', n && 'has', key === day && 'sel', key === today() && 'now'].filter(Boolean).join(' '),
      onclick: () => calendarPage(month, key, asParent) },
      el('small', { textContent: d }), el('strong', { textContent: n ? `${n}冊` : '' }), el('em', { textContent: nightDays.has(key) ? '🌙' : '' })));
  }
  const days = [...byDay.keys()].filter(k => k.startsWith(month));
  const books1 = new Set(days.flatMap(k => [...byDay.get(k).keys()]));
  const picked = [...(byDay.get(day) || new Map())].map(([id, times]) => ({ b: books.find(x => x.id === id), times })).filter(x => x.b);
  const body = [
    el('div', { className: 'calhead' }, btn('◀', () => move(-1), 'pink'), el('b', { textContent: `${y}年${m}月` }), btn('▶', () => move(1), 'pink')),
    el('p', { className: 'calsum', textContent: `この月は ${books1.size}冊・読んだ日 ${days.length}日` }),
    el('div', { className: 'cal' }, ...cells),
    day ? el('h2', { className: 'calsum', textContent: `${m === Number(day.slice(5, 7)) ? Number(day.slice(8)) + '日' : ''}　${picked.length ? picked.length + '冊' : 'まだ ないよ'}` }) : null,
    el('div', { className: 'shelf' }, ...picked.map(({ b, times }) =>
      tile(b, photos, (nightBooks.has(`${day} ${b.id}`) ? '🌙' : '') + (times > 1 ? `×${times}` : ''), () => asParent ? detailPage(b.id) : bookPage(b.id))))
  ];
  if (asParent) pShow('shelf', '読書カレンダー', ...body);
  else show(...body, el('div', { className: 'bottom' }, btn('🏠', home, 'big')));
  screen = () => calendarPage(month, day, asParent);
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
  const video = cameraBox(), msg = el('p', { textContent: 'シールか バーコードを みせてね' });
  show(video, msg, el('div', { className: 'row' }, btn('🏠', home, 'big'), flipButton(pi)));
  say('シールをみせてね');
  withCamera(scan(video, async text => {
    let id = libraryId(text);
    if (!id && eanOk(text) && /^97[89]/.test(text)) {
      // 借りている本と、おうちの本の中から探す
      const same = (await all('books')).filter(b => b.isbn === text && readable(b));
      const b = same.find(onLoan) || same[0];
      if (!b) { msg.textContent = 'この本はまだ登録されていません'; return false; }
      id = b.id;
    }
    if (!id) return false;
    if (!(await getBook(id))) { msg.textContent = `この本はまだ登録されていません（${id}）`; return false; }
    beep();
    await recordRead(id, 120);
    bookPage(id);
    return true;
  }), msg);
}

// 取り消しは「この記録は無し」という記録を足す。消してしまうと、同期でもう一方の端末から戻るため
async function liveEvents() {
  const events = await all('events');
  const undone = new Set(events.filter(e => e.type === 'undo').map(e => e.ref));
  return events.filter(e => e.type !== 'undo' && !undone.has(e.uid));
}
async function undoRead(event) {
  // 古い記録には番号(uid)が無いので、先に振る
  if (!event.uid) { event.uid = crypto.randomUUID(); await put('events', event); }
  await put('events', { book: event.book, type: 'undo', ref: event.uid, at: new Date().toISOString(), uid: crypto.randomUUID() });
  // 🌙に置き換えた⭐があれば戻す
  if (event.was) await put('events', { uid: crypto.randomUUID(), book: event.book, type: 'read', value: '', at: event.was });
  scheduleSync();
}

// 日付を指定した記録の時刻。過去の日は、昼の読書は12時、寝かしつけは21時とする
const readAt = (date, hour) => date === today() ? new Date().toISOString() : new Date(`${date}T${hour}:00:00`).toISOString();
async function putRead(id, value, at, was) {
  const e = { uid: crypto.randomUUID(), book: id, type: 'read', value, at, was: was || '' };
  await put('events', e);
  scheduleSync();
  return e;
}
// 寝かしつけで読んだ記録。1冊につき1日1回を積み重ねる。今日の分は、直前(30分以内)の⭐を🌙に置き換えて2回に数えない
// 付けた記録を返す（その日の分がもうあれば null）
async function recordNight(id, date = today()) {
  const reads = (await liveEvents()).filter(e => e.book === id && e.type === 'read').sort((a, b) => a.at.localeCompare(b.at));
  if (reads.some(e => e.value === 'night' && localDay(e.at) === date)) return null;
  const last = reads.pop();
  const recent = date === today() && last && Date.now() - Date.parse(last.at) < 30 * 60 * 1000;
  if (recent) await undoRead(last);
  return putRead(id, 'night', readAt(date, 21), recent ? last.at : '');
}
// 子どもが間違って押さないように、1秒の長押しで記録する
function nightButton(id) {
  const b = el('button', { className: 'night', textContent: '🌙 ねかしつけで よんだ（長押し）' });
  let hold;
  b.onpointerdown = () => { hold = setTimeout(async () => { await recordNight(id); beep(); bookPage(id, true); }, 1000); };
  b.onpointerup = b.onpointerleave = b.onpointercancel = () => clearTimeout(hold);
  b.oncontextmenu = e => e.preventDefault();
  return el('div', { className: 'row' }, b);
}

// 短い時間の「ピッ」の繰り返しは1回と数える
async function recordRead(id, gapSec) {
  const last = (await liveEvents()).filter(e => e.book === id && e.type === 'read').sort((a, b) => a.at.localeCompare(b.at)).pop();
  if (!last || Date.now() - Date.parse(last.at) > gapSec * 1000) await addEvent(id, 'read');
}

async function bookPage(id, quiet) {
  const [b, events, photos] = await Promise.all([getBook(id), liveEvents(), all('photos')]);
  const s = stateOf(events)[id] || { reads: 0, face: '' };
  const hero = tile(b, photos, '', () => say(b.title));
  hero.classList.add('hero');
  show(
    hero,
    el('div', { className: 'row count', textContent: events.filter(e => e.book === id && e.type === 'read').sort((x, y) => x.at.localeCompare(y.at)).slice(-10).map(e => e.value === 'night' ? '🌙' : '⭐').join('') }),
    el('div', { className: 'row' }, ...Object.entries(FACES).map(([k, f]) =>
      btn(f, async () => { await addEvent(id, 'face', k); beep(); bookPage(id); }, 'big sub' + (s.face === k ? ' on' : '')))),
    el('div', { className: 'row' },
      readable(b) && btn(s.reads ? '🔁 もういっかい' : '📖 よんだ', async () => { await recordRead(id, 5); beep(); bookPage(id); }, 'big'),
      btn('📸 すきなページ', () => shoot(id, 'page'), 'big'),
      el('button', { className: 'big', textContent: '🎤 よんでね', onclick: e => toggleRecording(id, e.currentTarget) })),
    // 親向けの本の情報。確かでないものは、その旨を添える
    (b.genre || b.ccode || b.ndc) && el('div', { className: 'info' },
      el('p', null, el('b', { textContent: b.genre || '' }), ...(b.themes || []).map(t => el('span', { className: 'tag', textContent: t }))),
      el('p', { textContent: b.summary || '' }),
      el('p', { className: 'note', textContent: [b.ccode && `バーコードの分類：${cLabel(b.ccode)}`,
        b.ndc && `図書館の分類：${b.ndc}${b.ndc.startsWith('726') ? '（絵本）' : ''}`,
        (b.subjects || []).length && `件名：${b.subjects.join('、')}`].filter(Boolean).join('　') }),
      el('p', { className: 'note', textContent: [b.author, b.infoSrc === 'guess' ? '※書名からの推定' : b.infoSrc === 'memory' ? '※AIの知識から（未確認）' : '', editionNote(b)].filter(Boolean).join('　') })),
    readable(b) && nightButton(id),
    el('div', { className: 'voices' }, ...photos.filter(p => p.book === id && p.type === 'voice').map(playable)),
    el('div', { className: 'photos' }, ...photos.filter(p => p.book === id && p.type === 'page').map(p => zoomable(p.blob))),
    el('div', { className: 'bottom' }, btn('🏠', home, 'big'))
  );
  // 録音した直後は、書名を読み上げない
  if (!quiet) say(b.title);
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
  show(video, msg, el('div', { className: 'row' }, btn('↩️ もどる', () => detailPage(id), 'big sub'), flipButton(() => backCode(id))),
    // シールで隠れているときや、海外の本は、数字を手で入れる
    el('div', { className: 'row' }, btn('⌨️ 読めないときは数字を入れる', () => editPage(id))));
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
  const video = cameraBox(), msg = el('p', { textContent: 'QRコードを写してください' });
  const done = async data => { const n = await importLoan(data); beep(); msg.textContent = `${n}冊を取り込みました`; };
  const file = el('input', { type: 'file', accept: '.json,application/json' });
  file.onchange = async () => {
    try { await done(JSON.parse(await file.files[0].text())); } catch (e) { msg.textContent = '取り込めません: ' + e.message; }
  };
  pShow('settings', 'QRで取り込む', video, msg,
    btn('内側／外側カメラ', () => { localStorage.setItem('facing', facing() === 'user' ? 'environment' : 'user'); importPage(); }, 'chip'),
    el('p', { className: 'note' }, 'ファイルから取り込む: ', file));
  withCamera(scan(video, async text => {
    if (!text.startsWith('OL1:')) return false;
    try { await done(await decodeQr(text)); stopCamera(); return true; }
    catch (e) { msg.textContent = '取り込めません: ' + e.message; return false; }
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
  pShow('settings', 'バックアップ',
    el('p', { textContent: syncConfig() ? '記録と写真は、この端末とご自身のGoogleドライブにあります。念のため、ときどき書き出してください。' : '記録と写真は、この端末の中だけにあります。月に1回は書き出してください。' }),
    btn('ファイルに書き出す', async () => {
      const a = el('a', { href: URL.createObjectURL(new Blob([await exportData()], { type: 'application/json' })),
        download: `ouchi-library-${today()}.json` });
      a.click(); msg.textContent = '書き出しました（ダウンロード内）';
    }, 'wide'),
    el('p', { className: 'note' }, 'ファイルから復元: ', file), msg);
}

openDb().then(() => {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if (isParentDevice()) parent(); else home();
  startSync();
}).catch(e => { view.textContent = '起動できません: ' + e.message; });
