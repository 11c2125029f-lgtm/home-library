// 自分のGoogleドライブ(中継スクリプト)との同期。接続先と合言葉はこの端末にだけ保存する
'use strict';

const syncConfig = () => JSON.parse(localStorage.getItem('sync') || 'null');
let syncing = false, syncTimer, syncStatus = '';

// 「OLS1:」+ base64(JSON) の接続コードを保存する
function pairWith(code) {
  const c = JSON.parse(atob(code.trim().slice(5)));
  if (!code.trim().startsWith('OLS1:') || !c.key || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(c.url)) {
    throw new Error('接続コードが違います');
  }
  localStorage.setItem('sync', JSON.stringify({ url: c.url, key: c.key }));
}

async function api(action, body) {
  const c = syncConfig();
  if (!c) throw new Error('まだつないでいません');
  const r = await fetch(c.url, { method: 'POST', body: JSON.stringify({ ...body, key: c.key, action }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}

function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, 2000);
}

function mergeBook(a, b) {
  if (!a) return b;
  const newer = (b.updated || 0) >= (a.updated || 0) ? b : a;
  const older = newer === b ? a : b;
  const out = { ...older };
  for (const k in newer) if (newer[k]) out[k] = newer[k];
  const loans = {};
  for (const l of older.loans.concat(newer.loans)) {
    loans[l.borrowed] = { borrowed: l.borrowed, due: l.due, returned: l.returned || (loans[l.borrowed] || {}).returned || '' };
  }
  out.loans = Object.keys(loans).sort().map(d => loans[d]);
  return out;
}

// uidが無い記録・写真に番号を振る
async function withUid(store) {
  const rows = await all(store);
  for (const r of rows) if (!r.uid) { r.uid = crypto.randomUUID(); await put(store, r); }
  return rows;
}

async function syncNow() {
  if (!syncConfig()) return;
  if (syncing) return scheduleSync(); // 同期中の変更は、少し後でもう一度送る
  syncing = true;
  let changed = false;
  try {
    const events = await withUid('events');
    const res = await api('sync', { books: await all('books'), events: events.map(({ key, ...e }) => e) });
    for (const remote of res.books) {
      const local = await getBook(remote.id);
      const merged = mergeBook(local, remote);
      if (JSON.stringify(local) !== JSON.stringify(merged)) { await put('books', merged); changed = true; }
    }
    const haveE = new Set((await withUid('events')).map(e => e.uid));
    for (const e of res.events) if (!haveE.has(e.uid)) { await put('events', e); changed = true; }

    const photos = await withUid('photos');
    const onServer = new Set(res.photos.map(p => p.uid));
    for (const p of photos) {
      if (onServer.has(p.uid)) continue;
      const data = (await toDataUrl(p.blob)).split(',')[1];
      await api('putPhoto', { uid: p.uid, book: p.book, type: p.type, at: p.at, data });
    }
    const haveP = new Set(photos.map(p => p.uid));
    for (const p of res.photos) {
      if (haveP.has(p.uid)) continue;
      const { data } = await api('getPhoto', { uid: p.uid });
      // 声は先頭の中身で形式を見分ける（webm か mp4）
      const mime = p.type !== 'voice' ? 'image/jpeg' : data.startsWith('GkXf') ? 'audio/webm' : 'audio/mp4';
      const blob = await (await fetch(`data:${mime};base64,${data}`)).blob();
      await put('photos', { ...p, blob });
      changed = true;
    }
    syncStatus = `同期しました（${new Date().toLocaleTimeString('ja-JP')}）`;
  } catch (e) {
    syncStatus = '同期できません: ' + e.message;
  } finally {
    syncing = false;
    const s = document.getElementById('syncStatus');
    if (s) s.textContent = syncStatus;
  }
  if (changed && screen) screen(); // 一覧を表示中なら描き直す
}

/* ---------- つなぐ画面 ---------- */
function pairPage() {
  const msg = el('p', { id: 'syncStatus', textContent: syncStatus });
  if (syncConfig()) {
    pShow('settings', '同期', el('p', { textContent: 'つながっています。' }), msg, btn('今すぐ同期', syncNow, 'wide'),
      btn('つなぎを解除', () => { if (confirm('解除しますか？')) { localStorage.removeItem('sync'); pairPage(); } }, 'wide sub'));
    return;
  }
  const input = el('input', { placeholder: '接続コード(OLS1:…)を貼る' });
  const video = cameraBox();
  video.hidden = true; // カメラは「QRを読む」を押してから出す
  const connect = code => {
    try { pairWith(code); } catch (e) { msg.textContent = e.message; return false; }
    beep(); scheduleSync(); pairPage(); return true;
  };
  pShow('settings', '同期', el('p', { textContent: 'もう一方の端末と同じ接続QRを読んでください。' }),
    btn('QRを読む', () => { video.hidden = false; withCamera(scan(video, async t => t.startsWith('OLS1:') && connect(t)), msg); }, 'wide'),
    video, btn('内側／外側カメラ', () => { localStorage.setItem('facing', facing() === 'user' ? 'environment' : 'user'); pairPage(); }, 'chip'),
    input, btn('コードでつなぐ', () => connect(input.value), 'wide sub'), msg);
}

/* ---------- 貸出票を撮って登録 ---------- */
async function shrink(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9).split(',')[1];
}

// 文字認識の結果から、借りた日・返却期限・番号と書名を取り出す
function parseReceipt(text) {
  const t = text.normalize('NFKC');
  const day = m => m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
  // 書名の後ろに付く分類記号や注記を落とす
  const clean = s => s.replace(/(^|\s)(E|G|GE|\d{3})\s*\/.*$/, '').replace(/\s+(E|G|図書?)\s*$/g, '').trim();
  const noise = /^(\[|E\b|G\b|\d{3}\/|TEL|小山|ご利用|カード|貸出|計|までに|\d{4}[\/年])|図書館/;
  const lines = t.split('\n').map(l => l.trim());
  const items = new Map(), hints = new Map();
  lines.forEach((line, i) => {
    // 1行に複数冊が並ぶことがあるので、番号の位置で区切る
    const parts = line.split(/(?<!\d)(\d{9})(?!\d)/);
    for (let k = 1; k < parts.length; k += 2) {
      let title = clean(parts[k + 1] || '');
      const next = lines[i + 1] || '';
      if (!title && k + 2 >= parts.length && next && !noise.test(next) && !/\d{8,}/.test(next)) title = clean(next);
      items.set(parts[k], title);
      // 「E/アソウ」の作者カナは、本を探す手がかりになる
      const hint = (parts[k + 1] || '').match(/(?:^|\s)E\s*\/\s*([ァ-ヶー]{2,})/);
      if (hint) hints.set(parts[k], hint[1]);
    }
  });
  const total = [...t.matchAll(/計\s*(\d+)\s*件/g)].reduce((a, m) => a + Number(m[1]), 0);
  return { borrowed: day(t.match(/(20\d\d)\/(\d{1,2})\/(\d{1,2})/)),
    due: day(t.match(/(20\d\d)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)), items, hints, total };
}

function receiptPage() {
  const msg = el('p');
  const borrowed = el('input', { type: 'date', value: today() }), due = el('input', { type: 'date' });
  const list = el('textarea', { rows: 12, placeholder: '番号 書名（1冊1行）' });
  const items = new Map(), hints = new Map();
  const file = el('input', { type: 'file', accept: 'image/*', multiple: true });
  file.onchange = async () => {
    try {
      let n = 0, total = 0;
      for (const f of file.files) {
        msg.textContent = `読み取り中… ${++n}／${file.files.length}枚`;
        const r = parseReceipt((await api('ocr', { image: await shrink(f) })).text);
        if (r.borrowed) borrowed.value = r.borrowed;
        if (r.due) due.value = r.due;
        total += r.total;
        for (const [id, hint] of r.hints) hints.set(id, hint);
        // 前に借りた本は、登録済みの正しい書名を使う
        for (const [id, title] of r.items) items.set(id, ((await getBook(id)) || {}).title || title);
      }
      list.value = [...items].map(([id, title]) => `${id} ${title}`).join('\n');
      const blank = [...items.values()].filter(t => !t).length;
      msg.textContent = `${items.size}冊を読み取りました。` + (total && total !== items.size ? `貸出票の合計は${total}件なので、足りない本を追加してください。` : '') +
        (blank ? `書名が空の行が${blank}つあります。` : '') + '貸出票と見比べて、違う所は直してください。';
    } catch (e) { msg.textContent = '読み取れません: ' + e.message; }
    file.value = '';
  };
  const save = btn('この内容で登録', async () => {
    const rows = list.value.split('\n').map(l => l.normalize('NFC').trim()).filter(Boolean)
      .map(l => l.match(/^(\d{9})\s+(.+)$/));
    if (!rows.length || rows.some(r => !r) || !borrowed.value || !due.value) {
      msg.textContent = '借りた日・返却期限と、各行が「9桁の番号 書名」になっているかを確認してください';
      return;
    }
    const n = await importLoan({ b: borrowed.value, d: due.value, books: rows.map(r => [r[1], r[2]]) });
    for (const [id, hint] of hints) { const b = await getBook(id); if (b) { b.hint = hint; await put('books', b); } }
    beep(); scheduleSync(); msg.textContent = `${n}冊を登録しました`;
    lookupAll(); // 値段や作者を続けて調べる
  });
  save.className = 'wide';
  pShow('borrow', '借りた本の登録',
    syncConfig() ? el('p', { textContent: '貸出票を1枚ずつ、まっすぐ大きく撮ってください。' }) : btn('先に同期でつなぐ', pairPage, 'wide sub'),
    el('label', { className: 'filebtn' }, '📷 貸出票を撮る・選ぶ', file), msg,
    el('div', { className: 'dates' }, el('label', null, '借りた日', borrowed), el('label', null, '返却期限', due)),
    list, save, el('p', { id: 'lookupStatus', textContent: lookupStatus }));
}

/* ---------- 起動と定期同期 ---------- */
function startSync() {
  if (location.hash.startsWith('#pair=')) {
    const code = decodeURIComponent(location.hash.slice(6));
    history.replaceState(null, '', location.pathname);
    if (confirm('この端末をおうち図書館の同期につなぎますか？')) {
      try { pairWith(code); } catch (e) { alert(e.message); }
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
  setInterval(syncNow, 60000);
  syncNow();
}
