// 本の版を選ぶ決まり。国立国会図書館は中継(Google)からの接続を断るので、検索はMacで行う。迷う場合は入れない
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
