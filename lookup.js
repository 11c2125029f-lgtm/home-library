// 本の情報を国立国会図書館で調べて入れる。迷う場合は入れない
const normTitle = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s・…!?。、.,:\-~〜ー「」『』]/g, '');
const mainTitle = s => String(s || '').split(' : ')[0];
const otherEdition = /記念|英語版|点字|点訳|大型|ビッグ|ボードブック|ボックス|BOX|ポケット|シール|ミニ/i;
// 「姓, 名, 生年-」の形を、読みやすい名前にする
const oneName = n => {
  const parts = n.split(',').map(p => p.trim()).filter(p => p && !/\d/.test(p));
  // 欧文の名前は「名 姓」の順にする
  return /^[A-Za-z]/.test(parts[0] || '') ? parts.reverse().join(' ') : parts.join('').replace(/\s/g, '');
};
const authorName = list => [...new Set((list || []).slice(0, 3).map(oneName))].filter(Boolean).join('・');
const queryTitle = s => String(s || '').replace(/（.*?）|\(.*?\)/g, ' ').split('…')[0].trim();

function pickEdition(title, items) {
  const q = normTitle(queryTitle(title));
  if (!q) return null;
  // 大型絵本は、読み聞かせ用の付属品の説明か、ほかより大幅に高い値段で見分ける
  const named = items.filter(i => /^9784\d{9}$/.test(i.isbn) && !otherEdition.test(i.title) && !/大型|読み聞かせ用|点訳/.test(i.note || '') && normTitle(mainTitle(i.title)).startsWith(q));
  const cheapest = Math.min(...named.map(i => i.price).filter(Boolean));
  const main = named.filter(i => !i.price || i.price <= cheapest * 2.5);
  const exact = main.filter(i => normTitle(mainTitle(i.title)) === q);
  const pool = exact.length ? exact : main;
  // 書名や作者が何通りもあるときは、どの本か決められない
  if (!pool.length || new Set(pool.map(i => normTitle(mainTitle(i.title)))).size > 1) return null;
  if (new Set(pool.map(i => authorName(i.authors.slice(0, 1))).filter(Boolean)).size > 1) return null;
  const latest = pool.reduce((y, i) => (i.year > y ? i.year : y), '');
  const top = [...new Map(pool.filter(i => i.year === latest).map(i => [i.isbn, i])).values()];
  if (top.length >= 3) return null; // 同じ年に何冊もあるのは、巻ちがいのことが多い
  const best = top.find(i => i.price) || top[0];
  return { ...best, edition: new Set(pool.map(i => i.isbn)).size > 1 ? 'latest' : 'checked' };
}

// 空いている項目だけを埋める。分かっている値は書き換えない
function fillBook(b, found) {
  if (!b.isbn) { b.isbn = found.isbn; if (found.edition) b.edition = found.edition; }
  if (!b.price && found.price) b.price = found.price;
  if (!b.author) b.author = authorName(found.authors);
  if (!b.ndc && found.ndc) b.ndc = found.ndc;
  if (!(b.subjects || []).length && found.subjects.length) b.subjects = found.subjects;
}

const needsInfo = b => !b.isbn || !b.price || !b.author;
let lookingUp = false, lookupStatus = '';
async function lookupAll(force) {
  if (lookingUp || !syncConfig()) return;
  lookingUp = true;
  const day = 24 * 60 * 60 * 1000;
  const report = text => { lookupStatus = text; const s = document.getElementById('lookupStatus'); if (s) s.textContent = text; };
  try {
    const books = (await all('books')).filter(b => onLoan(b) && needsInfo(b) && (force || !b.looked || Date.now() - b.looked > day));
    let n = 0, filled = 0;
    for (const target of books) {
      report(`本の情報を調べています… ${++n}／${books.length}`);
      const wait = () => new Promise(ok => setTimeout(ok, window.LOOKUP_WAIT ?? 8000));
      // 貸出票の作者カナで絞り、見つからなければ書名だけで引き直す
      let res = await api('lookup', target.isbn ? { isbn: target.isbn } : { title: queryTitle(target.title), creator: target.hint || '' });
      if (!res.busy && !target.isbn && target.hint && !pickEdition(target.title, res.items)) {
        await wait();
        res = await api('lookup', { title: queryTitle(target.title) });
      }
      if (res.busy) { report('図書館の検索が混んでいます。時間をおいて、もう一度試してください'); return; }
      // 問い合わせの間に他の変更が入るので、読み直してから書く
      const b = await getBook(target.id);
      const found = b.isbn ? res.items.find(i => i.isbn === b.isbn.replace(/-/g, '')) : pickEdition(b.title, res.items);
      if (found) { fillBook(b, b.isbn ? { ...found, edition: '' } : found); filled++; }
      b.looked = b.updated = Date.now();
      await put('books', b);
      scheduleSync();
      if (n < books.length) await wait();
    }
    report(books.length ? `${books.length}冊を調べて、${filled}冊の情報を入れました` : '調べる本はありません');
    if (filled && screen) screen();
  } catch (e) { report('調べられません: ' + e.message); }
  finally { lookingUp = false; }
}
