// 親の画面（主にスマホで使う）。app.js・sync.js の関数は、画面を開くときに呼ぶ
const TABS = [['shelf', '📚', '本棚', () => parent()], ['borrow', '📷', '借りる', () => receiptPage()],
  ['return', '✅', '返す', () => returnCheck()], ['settings', '⚙️', '設定', () => settingsPage()]];
const isParentDevice = () => localStorage.getItem('role') === 'parent';

let recDate = ''; // 本棚で記録する日（空は今日）
const recDay = () => recDate || today();
const yesterday = () => { const d = new Date(); d.setDate(d.getDate() - 1); return d.toLocaleDateString('sv-SE'); };

// 記録する日を選ぶ帯。今日以外のときは色を変えて、間違いを防ぐ
// iPhoneの日付入力は、月を送っただけで日付が確定して「今日」に戻ることがあるので、日付のボタンを並べる
let dayListOpen = false;
function dateBar(min) {
  const day = recDay(), choose = d => () => { recDate = d === today() ? '' : d; dayListOpen = false; parent(); };
  const days = [];
  for (const d = new Date(`${today()}T12:00:00`); d.toLocaleDateString('sv-SE') >= min; d.setDate(d.getDate() - 1)) days.push(d.toLocaleDateString('sv-SE'));
  const list = el('div', { className: 'days', hidden: !dayListOpen }, ...days.map(d => btn(`${md(d)}（${weekday(d)}）`, choose(d), 'chip' + (d === day ? ' on' : ''))));
  const other = day !== today() && day !== yesterday();
  return el('section', { className: 'datebar' + (recDate ? ' past' : '') },
    el('b', { textContent: recDate ? `${md(day)}（${weekday(day)}）の記録をつけています` : '記録する日：今日' }),
    el('div', null, btn('今日', choose(today()), 'chip' + (day === today() ? ' on' : '')),
      btn('昨日', choose(yesterday()), 'chip' + (day === yesterday() ? ' on' : '')),
      btn(other ? `${md(day)} ▾` : 'ほかの日 ▾', () => { dayListOpen = !dayListOpen; list.hidden = !dayListOpen; }, 'chip' + (other ? ' on' : ''))),
    list,
    el('small', { textContent: '本の右の⭐か🌙を押すと、この日の記録になります（寝かしつけは1晩1回）' }));
}

// 押した直後に「元に戻す」を出す
function toast(text, event) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const t = el('div', { className: 'toast' }, el('span', { textContent: text }), btn('元に戻す', async () => {
    const y = scrollY;
    await undoRead(event); scheduleSync(); await parent(); scrollTo(0, y);
  }, 'chip'));
  document.querySelector('.p').append(t);
  setTimeout(() => t.remove(), 7000);
}

// 見出し、中身、下のタブをそろえて表示する
function pShow(tab, title, ...nodes) {
  if (title !== '本棚') { recDate = ''; dayListOpen = false; } // 本棚を離れたら、記録する日は今日に戻す
  show(el('div', { className: 'p' },
    el('header', { className: 'phead' }, el('h1', { textContent: title }), btn('🏠 子どもの画面', home, 'chip')),
    ...nodes,
    el('nav', { className: 'tabs' }, ...TABS.map(([k, icon, label, go]) =>
      el('button', { className: k === tab ? 'on' : '', onclick: go }, el('span', { textContent: icon }), label)))));
}

const md = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
const weekday = d => '日月火水木金土'[new Date(d + 'T00:00:00').getDay()];
// その貸出の期間に読んだ回数
const readsIn = (events, b, loan) => events.filter(e => e.book === b.id && e.type === 'read' &&
  localDay(e.at) >= loan.borrowed && (!loan.returned || localDay(e.at) <= loan.returned)).length;
const lacking = b => !b.price || !b.isbn || !b.author;

function thumb(b, photos) {
  const t = tile(b, photos, '', null);
  t.className = 'thumb';
  const i = t.querySelector('img');
  if (!i) t.textContent = b.title.slice(0, 1);
  else if (i.classList.contains('remote')) i.onerror = () => { t.textContent = b.title.slice(0, 1); };
  return t;
}

/* ---------- 今回のお気に入り（親がつける。好みの分析に使う） ---------- */
const FAV_SIGNS = ['自分から持ってきた', '「もう1回」と言った', 'ことばやせりふを覚えて言った', 'まねした・遊びに出た', '指さし・質問・おしゃべりが多かった', '寝る前などに決まって選んだ'];
const FAV_POINTS = ['絵・色', 'ことばの繰り返し・音', 'お話の展開', '笑えるところ', '動物・生き物', '乗り物', '食べ物', '身近な生活', '探す・当てる・しかけ', '歌・体を動かす'];
const FAV_BAD = ['途中で離れた', 'こわがった・嫌がった', 'まだ難しそうだった', 'すすめても選ばなかった'];
const favLoan = b => lastLoan(b) || (b.own ? { borrowed: '0000-home', returned: '' } : null);
const favMark = f => f.v === 'love' ? '♡' : f.v === 'no' ? '💧' : '';

// 本と貸出ごとに、いちばん新しい記録を使う
function favOf(events, b, loan) {
  const e = events.filter(x => x.type === 'fav' && x.book === b.id && x.loan === loan.borrowed).sort((a, c) => a.at.localeCompare(c.at)).pop();
  return e ? JSON.parse(e.value) : { v: '', signs: [], points: [], memo: '' };
}

function favCard(b, loan, photos, events) {
  const f = favOf(events, b, loan), box = el('section', { className: 'card' });
  const reads = readsIn(events, b, loan);
  const store = async () => {
    await put('events', { uid: crypto.randomUUID(), book: b.id, type: 'fav', loan: loan.borrowed, value: JSON.stringify(f), at: new Date().toISOString() });
    scheduleSync();
  };
  const group = (label, key, words) => [el('small', { textContent: label }), el('div', { className: 'chips wrap' }, ...words.map(w =>
    btn(w, async () => { f[key] = f[key].includes(w) ? f[key].filter(x => x !== w) : [...f[key], w]; draw(); await store(); }, 'chip' + (f[key].includes(w) ? ' on' : ''))))];
  const pick = v => async () => {
    // 大好きと合わなかったでは様子の選択肢が違うので、切り替えたら選び直す
    f.v = f.v === v ? '' : v; f.signs = []; if (f.v !== 'love') f.points = [];
    draw(); await store();
  };
  const draw = () => {
    const memo = el('input', { value: f.memo, placeholder: 'ひとこと（例：ねずみを何度も探していた）' });
    memo.onchange = async () => { f.memo = memo.value.trim(); await store(); };
    box.replaceChildren(
      el('div', { className: 'favhead' }, thumb(b, photos), el('span', { className: 'main' }, el('b', { textContent: b.title }), el('small', { textContent: reads ? `${b.own ? 'これまで' : '今回'} ⭐${reads}` : b.own ? '記録なし' : '今回の記録なし' }))),
      el('div', { className: 'chips' }, btn('♡ 大好き', pick('love'), 'chip love' + (f.v === 'love' ? ' on' : '')), btn('💧 合わなかった', pick('no'), 'chip' + (f.v === 'no' ? ' on' : ''))),
      ...(f.v === 'love' ? [...group('どんな様子だった？', 'signs', FAV_SIGNS), ...group('どこが良さそう？', 'points', FAV_POINTS), memo] : []),
      ...(f.v === 'no' ? [...group('どんな様子だった？', 'signs', FAV_BAD), memo] : []));
  };
  draw();
  return box;
}

async function favPage() {
  const [books, events, photos] = await Promise.all([all('books'), liveEvents(), all('photos')]);
  const shelf = books.filter(onLoan).sort((a, b) => readsIn(events, b, lastLoan(b)) - readsIn(events, a, lastLoan(a)) || a.title.localeCompare(b.title, 'ja'));
  pShow('return', '今回のお気に入り',
    btn('← 返却チェックへ', returnCheck, 'chip'),
    el('p', { className: 'note', textContent: '特に気に入っていた本だけに♡をつけます（5冊くらいに絞ると差が出ます）。押すとすぐ保存します。理由は、分かるものだけで大丈夫です。' }),
    ...shelf.map(b => favCard(b, lastLoan(b), photos, events)),
    shelf.length ? null : el('p', { className: 'empty', textContent: '借りている本はありません' }),
    btn('返却チェックへ進む', returnCheck, 'wide'));
}

function bookRow(b, photos, s, events) {
  const stars = s.reads - (s.nights || 0);
  const counts = [stars ? `⭐${stars}` : '', s.nights ? `🌙${s.nights}` : '', s.fav || '', FACES[s.face] || ''].filter(Boolean).join(' ');
  const row = el('button', { className: 'row-item', onclick: () => detailPage(b.id) },
    thumb(b, photos),
    el('span', { className: 'main' }, el('b', { textContent: b.title }),
      el('small', { textContent: [b.author, b.genre].filter(Boolean).join('・') || '情報なし' }),
      el('small', { className: 'yen', textContent: b.price ? `${b.price.toLocaleString()}円（税抜）` : '値段未登録' }),
      counts ? el('small', { className: 'counts', textContent: counts }) : null));
  if (!readable(b)) return row;
  // 一覧で続けて押せるように、⭐と🌙を行の右に置く。取り消しは「元に戻す」か本の詳細で行う
  const day = recDay(), mine = events.filter(e => e.book === b.id && e.type === 'read' && localDay(e.at) === day);
  const night = mine.some(e => e.value === 'night'), star = mine.some(e => e.value !== 'night');
  const early = !b.own && day < lastLoan(b).borrowed; // 借りる前の日には付けられない
  const wrap = el('div', { className: 'rowwrap' });
  const act = (icon, cls, on, label, disabled, run) => {
    const button = el('button', { className: cls + (on ? ' on' : ''), textContent: icon, ariaLabel: `${b.title} ${label}`, disabled });
    button.onclick = async () => {
      button.disabled = true;
      const added = await run();
      const now = await liveEvents();
      wrap.replaceWith(bookRow(b, photos, { reads: 0, face: '', ...stateOf(now)[b.id], fav: favMark(favOf(now, b, favLoan(b))) }, now));
      if (added) toast(`${icon}「${b.title}」に${md(day)}の記録をつけました`, added);
    };
    return button;
  };
  wrap.append(row,
    act('⭐', 'star', star, 'を読んだ', early, () => putRead(b.id, '', readAt(day, 12))),
    act('🌙', 'moon', night, 'を寝かしつけで読んだ', early || night, () => recordNight(b.id, day)));
  return wrap;
}

let shelfFilter = 'all', shelfQuery = '', shelfPlace = 'lib';
async function parent() {
  const [books, events, photos] = await Promise.all([all('books'), liveEvents(), all('photos')]);
  const st = stateOf(events), of = b => ({ reads: 0, face: '', ...st[b.id], fav: favLoan(b) ? favMark(favOf(events, b, favLoan(b))) : '' });
  const home1 = shelfPlace === 'home';
  const mine = books.filter(b => Boolean(b.own) === home1); // 今の切り替えに入る本
  const shelf = mine.filter(readable), returned = mine.filter(b => !readable(b));
  const due = home1 ? '' : shelf.map(b => lastLoan(b).due).sort()[0];
  const left = due ? Math.round((Date.parse(due) - Date.parse(today())) / 86400000) : 0;
  const unread = b => readable(b) && !readsIn(events, b, favLoan(b));
  const noPrice = shelf.filter(b => !b.price).length;
  const stat = (value, label) => el('div', null, el('b', { textContent: value }), el('small', { textContent: label }));

  const place = el('div', { className: 'place' }, ...[['lib', '📚 借りた本'], ['home', '🏠 おうちの本']].map(([k, label]) =>
    btn(label, () => { shelfPlace = k; shelfFilter = 'all'; dayListOpen = false; parent(); }, 'chip' + (k === shelfPlace ? ' on' : ''))));
  const card = el('section', { className: 'card' + (due && left <= 3 ? ' alert' : '') },
    el('div', { className: 'due' }, home1 ? 'おうちの本' : due ? `返却 ${md(due)}（${weekday(due)}）` : '借りている本はありません',
      due ? el('em', { textContent: left < 0 ? `${-left}日超過` : left === 0 ? '今日まで' : `あと${left}日` }) : null),
    el('div', { className: 'stats' }, stat(`${shelf.length}冊`, home1 ? '持っている' : '借りている'), stat(`${shelf.length - shelf.filter(unread).length}冊`, '読んだ'),
      stat(`${shelf.reduce((a, b) => a + (b.price || 0), 0).toLocaleString()}円`, noPrice ? `定価計（${noPrice}冊除く）` : '定価計（税抜）')));

  const add = home1 ? btn('➕ おうちの本を登録', addOwnPage, 'wide') : null;
  const calendar = btn('📅 読書カレンダー', () => calendarPage('', '', true), 'wide pink');
  const list = el('div');
  const chips = el('div', { className: 'chips' });
  const FILTERS = [['all', 'すべて', () => true], ['often', 'よく読む順', b => of(b).reads > 0],
    ['unread', 'まだ読んでない', unread], ['fav', '♡大好き', b => of(b).fav === '♡'], ['voice', '声あり', b => photos.some(p => p.book === b.id && p.type === 'voice')], ['lack', '情報が足りない', lacking]];
  const draw = () => {
    const [, , test] = FILTERS.find(f => f[0] === shelfFilter);
    const q = shelfQuery.trim().toLowerCase();
    const hit = b => test(b) && (!q || [b.title, b.author, b.genre, ...(b.themes || [])].join(' ').toLowerCase().includes(q));
    const sorted = arr => arr.filter(hit).sort((a, b) => shelfFilter === 'often' ? of(b).reads - of(a).reads : a.title.localeCompare(b.title, 'ja'));
    chips.replaceChildren(...FILTERS.map(([k, label, f]) =>
      btn(`${label} ${mine.filter(f).length}`, () => { shelfFilter = k; draw(); }, 'chip' + (k === shelfFilter ? ' on' : ''))));
    const now = sorted(shelf), past = sorted(returned);
    list.replaceChildren(...now.map(b => bookRow(b, photos, of(b), events)),
      past.length ? el('details', { open: Boolean(q) }, el('summary', { textContent: `${home1 ? '手放した本' : '返した本'} ${past.length}冊` }), ...past.map(b => bookRow(b, photos, of(b), events))) : '',
      now.length + past.length ? '' : el('p', { className: 'empty', textContent: '当てはまる本はありません' }));
  };
  const search = el('input', { type: 'search', placeholder: '書名・作者・テーマで探す', value: shelfQuery });
  search.oninput = () => { shelfQuery = search.value; draw(); };
  draw();
  // 持っている本は、60日前までさかのぼれる
  const from = new Date(); from.setDate(from.getDate() - 60);
  const min = home1 ? from.toLocaleDateString('sv-SE') : shelf.map(b => lastLoan(b).borrowed).sort()[0];
  pShow('shelf', '本棚', place, card, add, calendar, search, chips, shelf.length ? dateBar(min) : null, list);
  screen = () => { if (document.activeElement !== search && !dayListOpen) parent(); };
}

async function detailPage(id) {
  const opened = Boolean(document.querySelector('.p details[open]'));
  const [b, events, photos] = await Promise.all([getBook(id), liveEvents(), all('photos')]);
  const s = stateOf(events)[id] || { reads: 0, face: '' };
  const fact = (k, v) => v ? el('tr', null, el('th', { textContent: k }), el('td', { textContent: v })) : null;
  const reads = events.filter(e => e.book === id && e.type === 'read').sort((a, b) => b.at.localeCompare(a.at));
  const when = at => { const d = new Date(at); return `${jpDate(localDay(at))} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const history = reads.length ? el('details', { open: opened }, el('summary', { textContent: `読んだ記録 ${reads.length}回（まちがいはここで直せます）` }),
    ...reads.map(e => el('div', { className: 'row-item' }, el('span', { className: 'main', textContent: `${e.value === 'night' ? '🌙' : '⭐'} ${when(e.at)}` }),
      btn('取り消す', async () => { if (!confirm(`${when(e.at)} の記録を取り消しますか？`)) return; await undoRead(e); detailPage(id); }, 'chip')))) : null;
  const pages = photos.filter(p => p.book === id && p.type === 'page');
  const voices = photos.filter(p => p.book === id && p.type === 'voice');
  pShow('shelf', '本の情報',
    btn('← 本棚にもどる', parent, 'chip'),
    el('div', { className: 'title' }, thumb(b, photos), el('div', null, el('h2', { textContent: b.title }), el('p', { textContent: b.author || '作者は未登録' }))),
    el('section', { className: 'card' },
      el('p', null, b.genre ? el('b', { textContent: b.genre }) : null, ...(b.themes || []).map(t => el('span', { className: 'tag', textContent: t }))),
      el('p', { textContent: b.summary || '概要はまだありません' }),
      el('small', { textContent: b.infoSrc === 'guess' ? '※書名からの推定です' : b.infoSrc === 'memory' ? '※AIの知識からで、未確認です' : '' }),
      el('small', { textContent: editionNote(b) })),
    readable(b) ? btn('🌙 寝かしつけで読んだ', async () => { if (!confirm(`「${b.title}」を寝かしつけで読んだ記録をつけますか？`)) return; await recordNight(id); detailPage(id); }, 'wide') : null,
    history,
    el('table', { className: 'facts' },
      fact('読んだ', `${s.reads}回${s.nights ? `（うち寝かしつけ ${s.nights}回）` : ''} ${FACES[s.face] || ''}`),
      fact('場所', b.own === 'have' ? 'おうちの本' : b.own === 'gone' ? 'おうちの本（手放した）' : ''),
      fact('値段', b.price ? `${b.price.toLocaleString()}円（税抜）` : '未登録'),
      ...b.loans.slice().reverse().map(l => fact('借りた', `${l.borrowed} 〜 ${l.returned ? `${l.returned} 返却` : `期限 ${l.due}`}`)),
      fact('分類', [cLabel(b.ccode), b.ndc && `図書館 ${b.ndc}`].filter(Boolean).join('／')),
      fact('件名', (b.subjects || []).join('、')),
      fact('ISBN', b.isbn || '未登録'),
      fact('図書館の番号', b.own ? '' : b.id)),
    favLoan(b) ? favCard(b, favLoan(b), photos, events) : null,
    voices.length ? el('section', { className: 'card' }, ...voices.map(playable)) : null,
    pages.length ? el('div', { className: 'photos' }, ...pages.map(p => zoomable(p.blob))) : null,
    btn('本の情報を直す', () => editPage(id), 'wide sub'),
    btn('裏のバーコードを読む（値段・ISBN）', () => backCode(id), 'wide' + (b.price && b.isbn ? ' sub' : '')),
    btn(photos.some(p => p.book === id && p.type === 'cover') ? '表紙を撮り直す' : '表紙を撮る', () => shoot(id, 'cover', () => detailPage(id)), 'wide sub'),
    b.own ? btn(b.own === 'have' ? '手放した（一覧から外す）' : 'おうちの本に戻す', async () => {
      if (b.own === 'have' && !confirm(`「${b.title}」を一覧から外しますか？（読んだ記録は残ります）`)) return;
      await setOwn(id, b.own === 'have' ? 'gone' : 'have'); shelfPlace = 'home'; parent();
    }, 'wide sub') : null);
}

// 本の情報を手で直す。空欄にした項目は、元の値のまま
// 手で入れた番号を13桁にそろえる。古い本は10桁（末尾がXのこともある）。打ち間違いは空にする
function toIsbn13(text) {
  const c = String(text).normalize('NFKC').toUpperCase().replace(/[^0-9X]/g, '');
  if (/^97[89][0-9]{10}$/.test(c)) return eanOk(c) ? c : '';
  if (!/^[0-9]{9}[0-9X]$/.test(c) || [...c].reduce((a, d, i) => a + (d === 'X' ? 10 : Number(d)) * (10 - i), 0) % 11) return '';
  const body = '978' + c.slice(0, 9);
  return body + (10 - [...body].reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0) % 10) % 10;
}

async function editPage(id) {
  const b = await getBook(id);
  const field = (label, value, props) => { const input = el(props && props.rows ? 'textarea' : 'input', { ...props }); input.value = value || ''; return [el('label', null, label, input), input]; };
  const [tl, title] = field('書名', b.title), [al, author] = field('作者', b.author), [il, isbn] = field('ISBN（10桁か13桁。本に印刷された数字）', b.isbn);
  const [pl, price] = field('値段（税抜・円）', b.price || '', { inputMode: 'numeric' }), [gl, genre] = field('ジャンル', b.genre);
  const [hl, themes] = field('テーマ（「、」で区切る）', (b.themes || []).join('、')), [sl, summary] = field('概要', b.summary, { rows: 4 });
  const msg = el('p');
  // openBD はアプリから直接引ける（ISBN指定のみ）
  const search = btn('ISBNから調べて入れる', async () => {
    const code = toIsbn13(isbn.value);
    if (!code) { msg.textContent = 'ISBNの数字を確認してください'; return; }
    msg.textContent = '調べています…';
    try {
      const [r] = await (await fetch('https://api.openbd.jp/v1/get?isbn=' + code)).json();
      if (!r) { msg.textContent = '見つかりません。裏表紙を見て入れてください'; return; }
      const yen = ((((r.onix || {}).ProductSupply || {}).SupplyDetail || {}).Price || [])[0];
      title.value = r.summary.title || title.value;
      author.value = authorName((r.summary.author || '').replace(/／\S*/g, '').split(' ').filter(Boolean)) || author.value;
      price.value = (yen && Number(yen.PriceAmount)) || price.value;
      msg.textContent = '入れました。確認して「保存」を押してください';
    } catch (e) { msg.textContent = '調べられません: ' + e.message; }
  }, 'wide sub');
  const save = btn('保存', async () => {
    const now = await getBook(id), code = toIsbn13(isbn.value);
    if (isbn.value.trim() && !code) { msg.textContent = 'ISBNの数字が合いません。見直してください'; msg.scrollIntoView({ block: 'center' }); return; }
    if (title.value.trim()) now.title = title.value.trim();
    if (author.value.trim()) now.author = author.value.trim();
    if (code) now.isbn = code;
    if (Number(price.value) > 0) now.price = Number(price.value);
    if (genre.value.trim()) now.genre = genre.value.trim();
    if (themes.value.trim()) now.themes = themes.value.split(/[、,\s]+/).filter(Boolean);
    if (summary.value.trim()) now.summary = summary.value.trim();
    now.infoSrc = 'parent'; now.edition = 'checked'; now.updated = Date.now();
    await put('books', now);
    scheduleSync();
    detailPage(id);
  }, 'wide');
  pShow('shelf', '本の情報を直す', btn('← もどる', () => detailPage(id), 'chip'),
    el('div', { className: 'edit' }, tl, al, il, search, msg, pl, gl, hl, sl), save);
}

/* ---------- おうちの本の登録 ---------- */
async function setOwn(id, own) {
  const b = await getBook(id);
  b.own = own; b.updated = Date.now();
  await put('books', b);
  scheduleSync();
}

// 裏のバーコードを続けて写す。上の段（ISBN）で本を登録し、下の段（192…）があれば値段を入れる
function addOwnPage() {
  shelfPlace = 'home';
  const video = cameraBox(), msg = el('p', { textContent: '裏のバーコード（978…）を写してください' }), list = el('div');
  const added = [], seen = new Set();
  let lastId = '';
  const draw = async () => {
    const photos = await all('photos');
    const books = [];
    for (const id of added) books.push(await getBook(id));
    list.replaceChildren(...books.reverse().map(b => el('button', { className: 'row-item', onclick: () => detailPage(b.id) }, thumb(b, photos),
      el('span', { className: 'main' }, el('b', { textContent: b.title }),
        el('small', { textContent: [b.author, b.price ? `${b.price.toLocaleString()}円（税抜）` : '値段未登録'].filter(Boolean).join('・') })))));
  };
  const keep = async b => {
    await put('books', b);
    scheduleSync(); beep();
    lastId = b.id; added.push(b.id);
    await draw();
  };
  const addIsbn = async isbn => {
    const id = 'o' + isbn, old = await getBook(id);
    if (old && old.own === 'have') { lastId = id; msg.textContent = `「${old.title}」はもう登録されています`; return; }
    if (old) { old.own = 'have'; old.updated = Date.now(); await keep(old); msg.textContent = `「${old.title}」をおうちの本に戻しました`; return; }
    msg.textContent = '調べています…';
    const b = { id, loans: [], own: 'have', isbn, title: '', author: '', price: 0, updated: Date.now() };
    try {
      const [r] = await (await fetch('https://api.openbd.jp/v1/get?isbn=' + isbn)).json();
      if (r) {
        const yen = ((((r.onix || {}).ProductSupply || {}).SupplyDetail || {}).Price || [])[0];
        b.title = r.summary.title || '';
        b.author = authorName((r.summary.author || '').replace(/／\S*/g, '').split(' ').filter(Boolean));
        b.price = (yen && Number(yen.PriceAmount)) || 0;
      }
    } catch (e) { /* 調べられなくても登録はする */ }
    const known = Boolean(b.title);
    if (!known) b.title = `書名未入力（${isbn.slice(-4)}）`;
    await keep(b);
    msg.textContent = known ? `「${b.title}」を登録しました。次の本をどうぞ` : '登録しましたが、書名が分かりません。下の行を押して入れてください';
  };
  const start = () => withCamera(scan(video, async text => {
    if (!eanOk(text)) return false;
    if (/^97[89]/.test(text)) {
      if (!seen.has(text)) { seen.add(text); await addIsbn(text); }
    } else if (/^192/.test(text) && lastId) {
      const b = await getBook(lastId), price = Number(text.slice(7, 12));
      if (b && price && !b.price) { b.price = price; b.ccode = text.slice(3, 7); b.updated = Date.now(); await put('books', b); scheduleSync(); beep(); await draw(); }
    }
    return false;
  }), msg);
  const title = el('input', { placeholder: 'バーコードがない本は、書名を入れて追加' });
  const manual = btn('書名で追加', async () => {
    if (!title.value.trim()) return;
    await keep({ id: 'o-' + crypto.randomUUID(), loans: [], own: 'have', isbn: '', title: title.value.trim(), author: '', price: 0, updated: Date.now() });
    msg.textContent = '追加しました。下の行を押すと、表紙を撮れます';
    title.value = '';
  }, 'wide sub');
  pShow('shelf', 'おうちの本を登録', btn('← 本棚にもどる', parent, 'chip'), msg, video,
    btn('内側／外側カメラ', () => { localStorage.setItem('facing', facing() === 'user' ? 'environment' : 'user'); start(); }, 'chip'),
    list, el('div', { className: 'edit' }, title), manual);
  start();
}

async function returnCheck() {
  const checked = new Set();
  const [books, photos] = await Promise.all([all('books'), all('photos')]);
  const shelf = books.filter(onLoan).sort((a, b) => a.title.localeCompare(b.title, 'ja'));
  if (!shelf.length) return pShow('return', '返却チェック', el('p', { className: 'empty', textContent: '返す本はありません' }));
  const video = cameraBox(), msg = el('p', { className: 'count' }), bar = el('progress', { max: shelf.length }), list = el('div'), note = el('p');
  video.hidden = true;
  const finish = btn('', async () => {
    const rest = shelf.length - checked.size;
    if (!confirm(`${checked.size}冊を返却済みにしますか？${rest ? `（チェックしていない${rest}冊は借りたままです）` : ''}`)) return;
    for (const b of shelf.filter(x => checked.has(x.id))) { lastLoan(b).returned = today(); b.updated = Date.now(); await put('books', b); }
    scheduleSync();
    parent();
  }, 'wide float');
  const allBtn = btn('', () => {
    const full = checked.size === shelf.length;
    for (const b of shelf) full ? checked.delete(b.id) : checked.add(b.id);
    draw();
  }, 'wide sub');
  const draw = () => {
    const rest = shelf.length - checked.size;
    msg.textContent = `チェック ${checked.size}／${shelf.length}冊（あと${rest}冊）`;
    bar.value = checked.size;
    allBtn.textContent = rest ? '全部そろった（一括チェック）' : '全部のチェックを外す';
    finish.textContent = `${checked.size}冊を返却済みにする`;
    finish.hidden = !checked.size;
    list.replaceChildren(...shelf.map(b => {
      const box = el('input', { type: 'checkbox', checked: checked.has(b.id) });
      box.onchange = () => { box.checked ? checked.add(b.id) : checked.delete(b.id); draw(); };
      return el('label', { className: 'row-item' }, box, thumb(b, photos),
        el('span', { className: 'main' }, el('b', { textContent: b.title }), el('small', { textContent: b.id })));
    }));
  };
  // シールの読み取りは、使いたいときだけカメラを開く
  const start = () => withCamera(scan(video, async text => {
    const id = libraryId(text);
    if (id && shelf.some(b => b.id === id) && !checked.has(id)) { checked.add(id); beep(); draw(); }
    return false;
  }), note);
  const flip = btn('内側／外側カメラ', () => { localStorage.setItem('facing', facing() === 'user' ? 'environment' : 'user'); start(); }, 'chip');
  flip.hidden = true;
  const toggle = btn('📷 シールを写して確認する', () => {
    video.hidden = !video.hidden;
    flip.hidden = video.hidden;
    toggle.textContent = video.hidden ? '📷 シールを写して確認する' : 'カメラを閉じる';
    note.textContent = '';
    video.hidden ? stopCamera() : start();
  }, 'chip');
  pShow('return', '返却チェック', btn('♡ 先に、今回のお気に入りを選ぶ', favPage, 'wide pink'), msg, bar, allBtn, toggle, video, flip, note, list, finish);
  draw();
}

function settingsPage() {
  const item = (label, sub, go) => el('button', { className: 'row-item', onclick: go },
    el('span', { className: 'main' }, el('b', { textContent: label }), el('small', { textContent: sub })), el('span', { className: 'side', textContent: '›' }));
  const role = el('input', { type: 'checkbox', checked: isParentDevice() });
  role.onchange = () => localStorage.setItem('role', role.checked ? 'parent' : '');
  pShow('settings', '設定',
    el('label', { className: 'row-item' }, el('span', { className: 'main' }, el('b', { textContent: 'この端末は親が使う' }),
      el('small', { textContent: '開くと本棚が出ます。娘さんの端末ではオフに' })), role),
    item('スマホ・タブレットの同期', syncConfig() ? syncStatus || 'つながっています' : 'まだつないでいません', pairPage),
    item('QRコードで取り込む', '貸出の一覧をQRから登録', importPage),
    item('バックアップ', 'ファイルに書き出す・戻す', backupPage),
    el('p', { className: 'note', textContent: `アプリの版 ${VERSION}` }));
}
