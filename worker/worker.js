// Only Imports — statistics and orders API (Cloudflare Worker + D1 database bound as "DB").
// Public:  POST /e      (visit events from the shop)
//          POST /order  (order sent to WhatsApp)
// Admin:   GET  /stats?days=30, GET /orders, POST /orders/:id  (needs the panel's GitHub token)
const OWNER = 'mariaquintaleeuu-boop';
const ALLOWED = ['https://onlyimports.lat', 'https://www.onlyimports.lat', 'http://localhost:8766'];
const TYPES = ['view', 'engage', 'products', 'time', 'open', 'add', 'buy_now', 'ml', 'checkout'];

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, ts INTEGER, day TEXT, vid TEXT, sid TEXT, type TEXT, pid TEXT, val REAL)',
  'CREATE INDEX IF NOT EXISTS ev_day ON events (day, type)',
  'CREATE TABLE IF NOT EXISTS suggestions (id INTEGER PRIMARY KEY, ts INTEGER, brand TEXT, product TEXT, details TEXT, name TEXT, contact TEXT, status TEXT DEFAULT \'nueva\')',
  'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS ml_orders (id TEXT PRIMARY KEY, ts INTEGER)',
  "CREATE TABLE IF NOT EXISTS asks (id INTEGER PRIMARY KEY, ts INTEGER, text TEXT, status TEXT DEFAULT 'pendiente', answer TEXT DEFAULT '', done INTEGER)",
  'CREATE TABLE IF NOT EXISTS ml_sales (id INTEGER PRIMARY KEY, ts INTEGER, pid TEXT, variant TEXT, qty INTEGER, title TEXT)',
  'CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, ts INTEGER, name TEXT, items TEXT, total INTEGER, delivery TEXT, source TEXT, status TEXT DEFAULT \'pendiente\')',
];
let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch(SCHEMA.map((q) => db.prepare(q)));
  ready = true;
}

const cors = (req) => {
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(o) ? o : ALLOWED[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin',
  };
};
const json = (req, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
const str = (x, n) => String(x == null ? '' : x).slice(0, n);
const today = (ts) => new Date(ts - 3 * 3600e3).toISOString().slice(0, 10); // Argentina time

// Admin check: the token must belong to the shop's GitHub account (the same token the panel already uses).
const authCache = new Map();
let env_db = null;
async function isAdmin(req) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const hit = authCache.get(token);
  if (hit && hit > Date.now()) return true;
  const r = await fetch('https://api.github.com/user', {
    headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'onlyimports-stats', Accept: 'application/vnd.github+json' },
  });
  if (!r.ok) return false;
  const u = await r.json();
  if (String(u.login).toLowerCase() !== OWNER) return false;
  authCache.set(token, Date.now() + 10 * 60e3);
  await kvSet(env_db, 'gh_token', token);
  return true;
}

async function stats(db, days) {
  const from = today(Date.now() - (days - 1) * 86400e3);
  const one = (q) => db.prepare(q).bind(from).first();
  const all = (q) => db.prepare(q).bind(from).all().then((r) => r.results);
  const [tot, eng, prod, time, perDay, perProduct, orders] = await Promise.all([
    one("SELECT COUNT(*) visits, COUNT(DISTINCT vid) visitors FROM events WHERE day >= ? AND type = 'view'"),
    one("SELECT COUNT(DISTINCT sid) n FROM events WHERE day >= ? AND type = 'engage'"),
    one("SELECT COUNT(DISTINCT sid) n FROM events WHERE day >= ? AND type = 'products'"),
    one("SELECT SUM(val) secs FROM events WHERE day >= ? AND type = 'time'"),
    all("SELECT day, COUNT(*) visits, COUNT(DISTINCT vid) visitors FROM events WHERE day >= ? AND type = 'view' GROUP BY day ORDER BY day"),
    all("SELECT pid, SUM(type = 'open') opens, SUM(type = 'add') adds, SUM(type = 'buy_now') buy_now, SUM(type = 'ml') ml FROM events WHERE day >= ? AND pid != '' GROUP BY pid"),
    db.prepare('SELECT status, items, total FROM orders WHERE ts >= ?').bind(Date.parse(from + 'T03:00:00Z')).all().then((r) => r.results),
  ]);
  const sold = {}, pendingQ = {};
  let salesTotal = 0, salesCount = 0, pending = 0, notSold = 0;
  for (const o of orders) {
    if (o.status === 'vendido') {
      salesCount++; salesTotal += o.total || 0;
      for (const it of JSON.parse(o.items || '[]')) sold[it.pid] = (sold[it.pid] || 0) + (+it.q || 0);
    } else if (o.status === 'no') notSold++;
    else { pending++; for (const it of JSON.parse(o.items || '[]')) pendingQ[it.pid] = (pendingQ[it.pid] || 0) + (+it.q || 0); }
  }
  const mlRows = await db.prepare('SELECT pid, title, SUM(qty) q FROM ml_sales WHERE ts >= ? GROUP BY pid, title').bind(Date.parse(from + 'T03:00:00Z')).all().then((r) => r.results);
  const mlSold = {}, mlOther = [];
  for (const r of mlRows) { if (r.pid) mlSold[r.pid] = (mlSold[r.pid] || 0) + r.q; else mlOther.push({ title: r.title, q: r.q }); }
  const pids = new Set([...perProduct.map((p) => p.pid), ...Object.keys(sold), ...Object.keys(pendingQ), ...Object.keys(mlSold)]);
  const base = Object.fromEntries(perProduct.map((p) => [p.pid, p]));
  const visits = tot.visits || 0;
  return {
    days, from, visits, visitors: tot.visitors || 0,
    engaged: eng.n || 0, sawProducts: prod.n || 0,
    avgSeconds: visits ? Math.round((time.secs || 0) / visits) : 0,
    perDay,
    products: [...pids].filter(Boolean).map((pid) => ({ pid, opens: 0, adds: 0, buy_now: 0, ml: 0, ...(base[pid] || {}), sold: sold[pid] || 0, pending: pendingQ[pid] || 0, mlSold: mlSold[pid] || 0 })),
    mlOther,
    orders: { total: orders.length, sold: salesCount, notSold, pending, salesTotal },
  };
}


// ======================= Mercado Libre: sales lower the shop's stock =======================
const SELF = 'https://onlyimports-api.mariaquintaleeuu.workers.dev';
const REPO = 'mariaquintaleeuu-boop/onlyimports';
const ML = 'https://api.mercadolibre.com';
// Mercado Libre sometimes answers 429 ("too fast") even to a single request: it did nothing, so it is safe to ask again
async function mlFetch(url, opt) {
  let r;
  for (const wait of [0, 700, 1500, 3000]) {
    if (wait) await new Promise((ok) => setTimeout(ok, wait));
    r = await fetch(url, opt);
    if (r.status !== 429) break;
  }
  return r;
}
// Several listings at once. Mercado Libre shut down /items?ids= in Dec 2026 (410); /items/bulk wants "body." before each field and answers status_code
const bulkUrl = (ids, fields) => ML + '/items/bulk?ids=' + ids.join(',') + '&attributes=' + ['id', 'status_code', ...fields.split(',').map((f) => 'body.' + f)].join(',');
const bulkItems = (arr) => (Array.isArray(arr) ? arr : (arr && arr.results) || []).filter((x) => x && x.body && (x.status_code || x.code || 200) === 200 && (x.body.id || x.id)).map((x) => ({ ...x.body, id: x.body.id || x.id }));
const kvGet = async (db, k) => { const r = await db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first(); return r ? JSON.parse(r.v) : null; };
const kvSet = (db, k, v) => db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v)).run();

async function mlLog(db, text) { // one line or several (oldest first)
  const log = (await kvGet(db, 'ml_log')) || [], ts = Date.now();
  for (const t of [].concat(text)) log.unshift({ ts, text: t });
  await kvSet(db, 'ml_log', log.slice(0, 40));
}
// Keeps the current problem visible in the panel; logs it once, not every 15 minutes
async function mlFail(db, msg, reconnect) {
  const prev = await kvGet(db, 'ml_err');
  if (!prev || prev.msg !== msg) await mlLog(db, msg);
  await kvSet(db, 'ml_err', { ts: prev && prev.msg === msg ? prev.ts : Date.now(), msg, reconnect: !!reconnect });
  return { ok: false, msg };
}
async function mlToken(db) {
  const cfg = await kvGet(db, 'ml_cfg'), tok = await kvGet(db, 'ml_tok');
  if (!cfg || !tok) return null;
  if (tok.exp > Date.now() + 5 * 60e3) return tok;
  const r = await mlFetch(ML + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: cfg.id, client_secret: cfg.secret, refresh_token: tok.refresh }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    // the refresh code works once: if another run renewed it at the same moment, use that one
    await new Promise((ok) => setTimeout(ok, 1500));
    const again = await kvGet(db, 'ml_tok');
    if (again && again.refresh !== tok.refresh && again.exp > Date.now()) return again;
    const expired = r.status >= 400 && r.status < 500 && r.status !== 429;
    await mlFail(db, expired ? 'Mercado Libre venció el permiso (' + (j.message || j.error || r.status) + '). Tocá "Volver a conectar".' : 'Mercado Libre no respondió (' + r.status + '). Se reintenta solo.', expired);
    return null;
  }
  const t = { access: j.access_token, refresh: j.refresh_token || tok.refresh, exp: Date.now() + j.expires_in * 1000, user: j.user_id || tok.user, nick: tok.nick };
  await kvSet(db, 'ml_tok', t);
  return t;
}
const b64ToText = (b) => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
const textToB64 = (t) => { const bytes = new TextEncoder().encode(t); let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
const ghHeaders = (gh) => ({ Authorization: 'Bearer ' + gh, Accept: 'application/vnd.github+json', 'User-Agent': 'onlyimports-api' });

// Matches a Mercado Libre listing to the shop product/tone whose link points to it.
function findTarget(products, keys) {
  const hit = (url) => !!url && (url.replace(/-/g, '').match(/MLAU?\d+/g) || []).some((x) => keys.includes(x));
  const has = (x) => hit(x.ml) || (x.mlIds || []).some((k) => keys.includes(k));
  for (const p of products) {
    const vs = p.variants || [];
    const v = vs.find(has);
    if (v) return { p, v };
    if (has(p)) return { p, v: null, needsTone: vs.length > 0 };
  }
  return null;
}
// Barcodes: kept on the product, so a photo of the box finds it even if Mercado Libre has it twice in its catalog
const digits = (x) => String(x || '').replace(/\D/g, '').replace(/^0+/, '');
const gtinsOf = (it) => [...new Set(attr(it, 'GTIN').split(/[^\d]+/).map(digits).filter((x) => x.length > 6))];
function findCode(products, codes) {
  for (const p of products) {
    const has = (x) => (x.gtin || []).some((g) => codes.includes(g)), v = (p.variants || []).find(has);
    if (v) return { p, v };
    if (has(p) && !(p.variants || []).length) return { p, v: null };
  }
  return null;
}
const addCodes = (k, codes) => { if (codes.length) k.gtin = [...new Set([...(k.gtin || []), ...codes])]; };
const keysOf = (it) => [it.catalog_product_id, it.user_product_id, it.id].filter(Boolean).map((k) => String(k).replace('-', ''));

// Builds a shop product from a Mercado Libre listing (20% cheaper, same photos)
const CLASSIFY = [
  [/perfum|parfum|colonia|body (splash|mist)/, 'Perfumes', 'Perfumes'],
  [/brocha|pincel|esponja|brush/, 'Brochas y accesorios', 'Brochas y esponjas'],
  [/ceja|brow/, 'Cejas', 'Productos para cejas'],
  [/^(?!.*(delinea|liner|perfilador)).*(lapiz|barra) (de )?labi/, 'Labios', 'Labiales y gloss'],
  [/(delinea|liner|lapiz|perfilador).*(labi|lip)|(labi|lip).*(delinea|liner|lapiz|perfilador)/, 'Labios', 'Delineadores de labios'],
  [/pestan|rimel/, 'Ojos', 'Máscaras de pestañas'],
  [/delinea|eyeliner|perfilador/, 'Ojos', 'Delineadores de ojos'],
  [/sombra|eyeshadow/, 'Ojos', 'Sombras y paletas'],
  [/balsamo|tinta|lip (oil|balm|tint)/, 'Labios', 'Bálsamos y tintes'],
  [/labial|lipstick|gloss|brillo de labios/, 'Labios', 'Labiales y gloss'],
  [/rubor|blush|colorete/, 'Rostro', 'Rubores'], [/iluminador|highlight/, 'Rostro', 'Iluminadores'],
  [/corrector|concealer/, 'Rostro', 'Correctores'], [/bronce|bronz/, 'Rostro', 'Bronceadores'], [/contorno|contour/, 'Rostro', 'Contorno'],
  [/primer|prebase/, 'Rostro', 'Primers'], [/polvo|powder/, 'Rostro', 'Polvos'], [/base de maquillaje|foundation/, 'Rostro', 'Bases'],
  [/paleta/, 'Ojos', 'Sombras y paletas'],
  [/protector solar|spf/, 'Skincare', 'Protector solar'], [/serum/, 'Skincare', 'Sérums'],
  [/exfoliante|scrub/, 'Cuerpo y bienestar', 'Exfoliantes'], [/vitamina|biotina|gomitas/, 'Cuerpo y bienestar', 'Vitaminas'],
  [/crema|cream|lotion|locion/, 'Skincare', 'Cremas'],
];
const plain = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const words = (t) => [...new Set(plain(t).replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 2 && !['para', 'con', 'the', 'and', 'del', 'los', 'las', 'color', 'tono', 'cosmetics'].includes(w)))];
const pesos = (n) => '$ ' + String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, '.');
const mlOff = (price) => Math.round(price * 0.8 / 10) * 10;
const attr = (it, id) => ((it.attributes || []).find((x) => x.id === id) || {}).value_name || '';
// The tone is in a different field for each kind of product (CONCEALER_TONE, FOUNDATION_TONE… or COLOR)
const toneOf = (it) => { const x = (it.attributes || []).find((a) => /(^|_)(TONE|SHADE)$/.test(a.id) && !/SKIN|HAIR/.test(a.id) && a.value_name), t = x ? x.value_name : attr(it, 'COLOR'); return t ? t[0].toUpperCase() + t.slice(1) : ''; };
// When Mercado Libre doesn't say it: what is left of the title without the product's own words
const guessTone = (title, p) => { const no = [...words(p.name), ...COMMON, ...words(p.brand), 'elf', 'nyx', 'maquillaje', 'corrector', 'tono', 'color', 'cosmetics', 'professional'].map((x) => x.slice(0, 5)); return String(title).split(/[\s,|-]+/).filter((x) => x && !/^[\d.,]+(ml|g|gr|grs|oz)$/i.test(x) && !no.some((n) => plain(x).startsWith(n))).slice(-3).join(' '); };
function lookAlike(products, title) {
  const w = words(title);
  return products.find((p) => { const n = words(p.name), min = Math.min(n.length, w.length); return min >= 3 && !p.ml && n.filter((x) => w.includes(x)).length / min >= 0.7; });
}
// Same product already in the shop? A new tone goes inside it; a second listing of the same tone is only linked
const brandKey = (b) => plain(b).replace(/[^a-z0-9]/g, '').replace(/(cosmetics|professionalmakeup)$/, '');
const COMMON = 'lip lips liner labial labios tinta tint cheek mejillas mas mascara mascaras pestanas delineador lapiz sombra sombras ojos crema set kit pack larga duracion maquillaje makeup original para rostro facial piel'.split(' ');
const coreWords = (t, brand, tone) => { const no = words(tone || ''); return words(t).filter((w) => !COMMON.includes(w) && !no.includes(w) && !brandKey(brand).includes(w)); };
function sameTone(a, b) {
  const x = brandKey(a), y = brandKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  let d = [...Array(y.length + 1).keys()];
  for (let i = 1; i <= x.length; i++) { const n = [i]; for (let j = 1; j <= y.length; j++) n[j] = Math.min(n[j - 1] + 1, d[j] + 1, d[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)); d = n; }
  return Math.min(x.length, y.length) >= 6 && d[y.length] <= 2;
}
function relative(products, it) {
  const brand = attr(it, 'BRAND'), tone = toneOf(it), w = words(it.title);
  for (const p of products) {
    if (brandKey(p.brand) !== brandKey(brand)) continue;
    const c = coreWords(p.name, p.brand, p.tone), mine = coreWords(it.title, brand, tone), hit = c.filter((x) => w.includes(x)).length;
    if (hit < 2) continue;
    if ((p.variants || []).length) {
      if (hit / c.length < 0.6) continue;
      const v = p.variants.find((x) => words(x.name).length && words(x.name).every((y) => w.includes(y))) || p.variants.find((x) => sameTone(x.name, tone));
      return { p, v: v || null, tone };
    }
    if (hit / Math.min(c.length, mine.length || 1) >= 0.7 && sameTone(p.tone, tone)) return { p, v: null, twin: true };
  }
  return null;
}
const tidyName = (t) => { const seen = new Set(), out = []; for (const w of String(t || '').split(/\s+/)) { const k = plain(w).replace(/[^a-z0-9]/g, ''); if (k.length > 2 && seen.has(k)) continue; seen.add(k); if ((out.join(' ') + ' ' + w).length > 75) break; out.push(w); } return out.join(' '); };
function productFrom(it, desc, products) {
  const t = plain(it.title), c = CLASSIFY.find((x) => x[0].test(t)) || [null, 'Cuerpo y bienestar', 'Cuidado personal'];
  const key = (b) => plain(b).replace(/[^a-z0-9]/g, '').replace(/(cosmetics|professionalmakeup)$/, ''), raw = attr(it, 'BRAND');
  const brand = raw ? (products.find((p) => key(p.brand) === key(raw)) || { brand: raw }).brand : 'Otras marcas';
  const img = (x) => /^\d+-ML[A-Z]\d+_\d+$/.test(x.id) ? 'https://http2.mlstatic.com/D_NQ_NP_2X_' + x.id + '-F.webp' : x.secure_url;
  const pics = (it.pictures || []).slice(0, 5).map(img).filter(Boolean);
  let d = String(desc || '').replace(/\s*Sin garantía\s*$/i, '').trim();
  if (d.length > 600) { d = d.slice(0, 600); d = d.slice(0, Math.max(d.lastIndexOf('. ') + 1, 300)); }
  const n = Math.max(0, ...products.map((p) => +(String(p.id).match(/^p(\d+)$/) || [])[1] || 0)) + 1;
  const tone = toneOf(it);
  return Object.assign({ id: 'p' + n, name: tidyName(it.title), brand, cat: [c[1]], type: c[2], price: mlOff(it.price), offer: 0, stock: Math.max(0, +it.available_quantity || 0),
    img: pics[0] || '', mp: '', ml: it.permalink, mlIds: keysOf(it), variants: [], images: pics.slice(1), desc: d, mlPrice: it.price, pop: 0 }, tone ? { tone } : {}, gtinsOf(it).length ? { gtin: gtinsOf(it) } : {});
}

// Only one sync at a time: the panel and the 15-minute timer could otherwise count the same sale twice
async function mlSync(db, sha, force) {
  const now = Date.now();
  const got = await db.prepare("INSERT INTO kv (k, v) VALUES ('ml_lock', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE CAST(kv.v AS INTEGER) < ?").bind(String(now), now - 90e3).run();
  if (!got.meta.changes) return { ok: true, busy: true, applied: 0, lines: [] };
  try { return await mlSyncRun(db, sha, force || []); }
  finally { await db.prepare("UPDATE kv SET v = '0' WHERE k = 'ml_lock'").run(); }
}
const PRODUCTS = 'https://api.github.com/repos/' + REPO + '/contents/data/products.json';
const readProducts = (gh) => fetch(PRODUCTS + '?ref=main&t=' + Date.now(), { headers: ghHeaders(gh) });
const saveProducts = (gh, products, sha, message) => fetch(PRODUCTS, { method: 'PUT', headers: ghHeaders(gh), body: JSON.stringify({ message, content: textToB64(JSON.stringify(products, null, 1)), sha, branch: 'main' }) });
const targetKey = (t) => t.p.id + (t.v ? '|' + t.v.name : '');
const PENDING = -1; // this product's stock still has to be sent to Mercado Libre

async function mlSyncRun(db, sha, force) { // force: products counted by hand in the panel, their stock goes to Mercado Libre even if the shop's number did not change
  const gh = await kvGet(db, 'gh_token'), tok = await mlToken(db);
  if (!tok) { const e = await kvGet(db, 'ml_err'); return { ok: false, msg: (e && e.msg) || 'Mercado Libre no está conectado.' }; }
  if (!gh) return mlFail(db, 'Falta la clave de GitHub: entrá al panel para que se guarde.');
  const H = { Authorization: 'Bearer ' + tok.access };

  // 1) current stock of every listing (active ones + the ones we already know, so a listing that ran out is not lost)
  const known = (await kvGet(db, 'ml_items')) || {}, firstRun = !Object.keys(known).length, v2 = !(await kvGet(db, 'ml_v2'));
  const ids = new Set(Object.keys(known));
  for (let off = 0; off < 500; off += 100) {
    const r = await mlFetch(ML + '/users/' + tok.user + '/items/search?limit=100&offset=' + off, { headers: H });
    if (!r.ok) return mlFail(db, 'Error leyendo tus publicaciones (' + r.status + ').', r.status === 401);
    const j = await r.json();
    (j.results || []).forEach((x) => ids.add(x));
    if (!j.paging || off + 100 >= j.paging.total) break;
  }
  const items = [], list = [...ids];
  for (let i = 0; i < list.length; i += 20) {
    const r = await mlFetch(bulkUrl(list.slice(i, i + 20), 'id,title,price,available_quantity,status,permalink,catalog_product_id,user_product_id'), { headers: H });
    if (!r.ok) return mlFail(db, 'Error leyendo stock de Mercado Libre (' + r.status + ').', r.status === 401);
    items.push(...bulkItems(await r.json()));
  }
  if (list.length && !items.length) return mlFail(db, 'Mercado Libre contestó sin datos de stock. Se reintenta solo.', false);

  // 2) shop products
  let fr = await readProducts(gh);
  if (!fr.ok) return mlFail(db, 'No se pudo leer los productos de la web (GitHub ' + fr.status + ').' + (fr.status === 401 ? ' La clave venció: entrá al panel con una nueva.' : ''));
  const exp = fr.headers.get('github-authentication-token-expiration'); // the panel warns before its key expires
  if (exp && exp !== (await kvGet(db, 'gh_exp'))) await kvSet(db, 'gh_exp', exp);
  let file = await fr.json();
  if (sha && file.sha !== sha) { await new Promise((ok) => setTimeout(ok, 2000)); fr = await readProducts(gh); if (fr.ok) file = await fr.json(); } // the panel has just saved
  const products = JSON.parse(b64ToText(file.content));
  const snap = (await kvGet(db, 'ml_web')) || {}; // the shop's stock as Mercado Libre last got it

  // 3) every change of stock in Mercado Libre (sale, manual change, restock) is applied to the web
  const next = {}, lines = [], tot = (p) => { p.stock = p.variants.reduce((a, x) => a + (+x.stock || 0), 0); };
  const setQ = (t, q) => { if (t.v) { t.v.stock = q; tot(t.p); } else t.p.stock = q; };
  const getQ = (t) => +(t.v || t.p).stock || 0, nameOf = (t) => t.p.name + (t.v ? ' (' + t.v.name + ')' : '');
  let changed = false;
  const level = v2 && !firstRun, groups = new Map(); // listings grouped by shop product: two listings of one product count once
  for (const it of items) {
    const raw = Math.max(0, +it.available_quantity || 0);
    const prev = known[it.id];
    it.off = raw > 0 && !['active', 'under_review'].includes(it.status); // paused or closed by hand: not for sale
    it.q = it.off ? 0 : raw;
    if (prev && prev.at > Date.now() - 10 * 60e3 && it.q === prev.was) it.q = prev.q; // Mercado Libre still shows the number from before our change
    next[it.id] = it.off ? { q: 0, off: 1 } : prev && prev.at && it.q === prev.q ? { ...prev, off: undefined } : { q: it.q };
    const delta = prev ? it.q - prev.q : 0, t = findTarget(products, keysOf(it));
    if (!t || t.needsTone) {
      const what = (delta < 0 ? '−' : '+') + Math.abs(delta);
      if (delta && !level && !it.off) lines.push('Mercado Libre ' + what + (t ? ' en "' + t.p.name + '": no sé de qué tono, cambialo a mano.' : ' en "' + it.title + '", que no está en la página.'));
      continue;
    }
    const k = t.v || t.p, g = groups.get(k) || { t, q: 0, all: [], list: [], edited: force.includes(targetKey(t)) || (snap[targetKey(t)] !== undefined && snap[targetKey(t)] !== getQ(t)) };
    g.list.push(it);
    g.q = Math.max(g.q, it.q); g.all.push({ q: it.q, delta, hand: it.off || !!(prev && prev.off), fresh: !prev && !firstRun });
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    const { t, q, all, edited } = g;
    const have = getQ(t);
    // pausing (or reactivating) one of two listings of the same product does not touch the shop
    const deltas = all.filter((x) => x.delta && !(x.hand && all.some((y) => y !== x && y.q > 0))).map((x) => x.delta);
    if (!have && !edited && !deltas.length) deltas.push(...all.filter((x) => x.fresh && x.q).map((x) => x.q).slice(0, 1)); // published again: back in stock
    if (level) { // first run of this version: catch up with everything missed
      if (have > q) { setQ(t, q); changed = true; lines.push(nameOf(t) + ': en Mercado Libre hay ' + q + ', la página pasó de ' + have + ' a ' + q + '.'); }
      else if (have < q) lines.push('Revisar: "' + nameOf(t) + '" tiene ' + have + ' en la página y ' + q + ' en Mercado Libre.');
      continue;
    }
    if (!deltas.length) continue;
    const delta = Math.min(...deltas) < 0 ? Math.min(...deltas) : Math.max(...deltas);
    const now = q === 0 && !edited ? 0 : Math.max(0, have + delta); // sold out there = sold out here
    g.sold = delta < 0;
    if (now === have) continue;
    setQ(t, now); changed = true;
    lines.push((delta < 0 ? 'Bajó' : 'Subió') + ' en Mercado Libre: ' + nameOf(t) + '. En la página ' + (now ? 'ahora hay ' + now : 'quedó sin stock') + '.');
  }
  // 3b) new listings go to the shop by themselves; the 20% discount follows Mercado Libre's price
  let added = 0; const prices = new Map(), fresh = new Set();
  for (const it of items) {
    const t = findTarget(products, keysOf(it));
    if (t) {
      if (t.p.mlPrice && !t.v && it.status === 'active' && it.price) prices.set(t.p, [...(prices.get(t.p) || []), it.price]);
      continue;
    }
    if (it.status !== 'active' || !it.q) continue;
    if (firstRun || known[it.id]) { if (level) lines.push('Está en Mercado Libre y no en la página: "' + it.title + '".'); continue; }
    if (added >= 5) { delete next[it.id]; continue; } // the rest go in the next run
    const like = lookAlike(products, it.title);
    if (like) { lines.push('"' + it.title + '" parece ser "' + like.name + '", que ya está en la página: no lo agregué para no repetirlo.'); continue; }
    const [full, desc] = await Promise.all([mlFetch(ML + '/items/' + it.id, { headers: H }), mlFetch(ML + '/items/' + it.id + '/description', { headers: H })]);
    if (!full.ok) { delete next[it.id]; continue; }
    const it2 = await full.json(), code = gtinsOf(it2), twin = findCode(products, code);
    const rel = twin ? { p: twin.p, v: twin.v, twin: true } : relative(products, { ...it2, title: it2.title || it.title });
    let text = desc.ok ? (await desc.json()).plain_text : '';
    if (!text && !rel && it2.catalog_product_id) { const c = await mlFetch(ML + '/products/' + it2.catalog_product_id, { headers: H }); if (c.ok) text = ((await c.json()).short_description || {}).content; }
    const p = productFrom(it2, text, products);
    if (rel) {
      let v = rel.v;
      if (!rel.twin && !v) {
        if (!rel.tone) { lines.push('Revisar: "' + it.title + '" parece ser un tono de "' + rel.p.name + '", pero Mercado Libre no dice cuál.'); continue; }
        v = { name: rel.tone, stock: 0, img: p.img, ml: it.permalink, mlIds: [] }; rel.p.variants.unshift(v);
      }
      const k = v || rel.p; k.mlIds = [...new Set([...(k.mlIds || []), ...keysOf(it)])]; if (!k.ml) k.ml = it.permalink; addCodes(k, code);
      setQ({ p: rel.p, v }, Math.max(0, ...items.filter((x) => keysOf(x).some((y) => k.mlIds.includes(y))).map((x) => x.q)));
      added++; changed = true;
      lines.push('Vinculado: "' + it.title + '" → ' + nameOf({ p: rel.p, v }) + ', stock ' + getQ({ p: rel.p, v }) + '.');
      continue;
    }
    products.unshift(p); added++; changed = true; fresh.add(p); prices.set(p, [it.price]);
    lines.push('Producto nuevo en la página: ' + p.name + ', a ' + pesos(p.price) + ' (20% menos que en Mercado Libre).');
  }
  // a product with two listings (Clásica and Premium) keeps following the one it has; if that price is gone, the cheapest
  for (const [p, l] of prices) {
    const low = Math.min(...l);
    if (p.price !== mlOff(p.mlPrice) || (fresh.has(p) ? p.mlPrice === low : l.includes(p.mlPrice))) continue;
    p.mlPrice = low; p.price = mlOff(low); changed = true;
    lines.push('Cambió el precio en Mercado Libre: ' + p.name + '. En la página ahora cuesta ' + pesos(p.price) + ' (20% menos).');
  }
  for (const id of Object.keys(known)) if (!next[id] && !items.some((x) => x.id === id)) next[id] = known[id]; // keep listings we could not read this time

  if (changed) {
    const put = await saveProducts(gh, products, file.sha, 'Actualizado desde Mercado Libre');
    if (!put.ok) return mlFail(db, 'No se pudo guardar en la web (GitHub ' + put.status + '). ' + (put.status === 409 ? 'Se reintenta solo.' : 'Revisá la clave del panel.'));
  }

  // 3c) the other way: stock changed in the shop (panel, sale confirmed) goes to Mercado Libre
  const web = {}, jobs = [];
  for (const p of products) { if (!(p.variants || []).length) web[p.id] = getQ({ p }); else for (const v of p.variants) web[targetKey({ p, v })] = getQ({ p, v }); }
  for (const { t, list: ls, edited, sold } of groups.values()) {
    const q = getQ(t), key = targetKey(t), live = ls.filter((x) => x.status === 'active');
    if (t.p.soon || !(edited || sold)) continue;
    // sold in one listing: its twin can't keep offering units that are gone. Changed in the shop: every live listing gets the new number
    let go = live.filter((x) => (edited ? x.q !== q : x.q > q));
    if (edited && !live.length && q > 0) {
      const back = ls.filter((x) => x.status === 'paused' && !x.off).sort((a, b) => +b.id.slice(3) - +a.id.slice(3))[0]; // sold out there: stock brings it back
      if (back) go = [back];
      else lines.push(nameOf(t) + ': en la página hay ' + q + ', pero su publicación de Mercado Libre está pausada a mano o en revisión. No la toqué.');
    }
    for (const x of go) { web[key] = PENDING; jobs.push({ t, key, x, q }); }
  }
  // saved before sending anything, so nothing is counted twice if this run is cut
  await db.batch([['ml_items', next], ['ml_web', web]].map(([k, v]) => db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v))));
  let sent = 0;
  if (jobs.length) {
    const bad = (await kvGet(db, 'ml_bad')) || {}, failed = new Set();
    for (const j of jobs.slice(0, 15)) { // the rest go in the next run
      const r = await mlFetch(ML + '/items/' + j.x.id, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ available_quantity: j.q }) });
      const d = await r.json().catch(() => ({}));
      if (r.ok) { next[j.x.id] = { q: j.q, was: j.x.q, at: Date.now() }; j.done = true; continue; }
      failed.add(j.key);
      const why = str(((d.cause || [])[0] || {}).message || d.message || r.status, 140);
      if (bad[j.key] !== why) { bad[j.key] = why; lines.push('Mercado Libre no aceptó el stock de ' + nameOf(j.t) + ' (' + why + '). Se reintenta solo.'); }
    }
    for (const j of jobs) {
      if (!j.done || failed.has(j.key) || jobs.some((o) => o.key === j.key && !o.done) || web[j.key] !== PENDING) continue;
      web[j.key] = j.q; delete bad[j.key];
      sent++; lines.push(j.q ? 'En Mercado Libre ahora hay ' + j.q + ' de ' + nameOf(j.t) + '.' : nameOf(j.t) + ' quedó sin stock en Mercado Libre.');
    }
    await kvSet(db, 'ml_items', next); await kvSet(db, 'ml_web', web); await kvSet(db, 'ml_bad', bad);
  }
  if (lines.length) await mlLog(db, lines);
  if (v2) await kvSet(db, 'ml_v2', Date.now());
  if (firstRun) await mlLog(db, 'Listo: ' + items.length + ' publicaciones vigiladas. Desde ahora cualquier cambio en Mercado Libre pasa a la página.');

  // 4) count Mercado Libre sales (for "Cálculo"); stock is already handled above
  try {
    const since = (await kvGet(db, 'ml_since')) || new Date().toISOString();
    const r = await mlFetch(ML + '/orders/search?seller=' + tok.user + '&order.status=paid&sort=date_asc&limit=50&order.date_created.from=' + encodeURIComponent(since), { headers: H });
    if (r.ok) {
      const orders = (await r.json()).results || [];
      for (const o of orders) {
        if (await db.prepare('SELECT 1 FROM ml_orders WHERE id = ?').bind(String(o.id)).first()) continue;
        for (const oi of o.order_items || []) {
          const it = items.find((x) => x.id === oi.item.id) || { id: oi.item.id };
          const t = findTarget(products, keysOf(it));
          await db.prepare('INSERT INTO ml_sales (ts, pid, variant, qty, title) VALUES (?, ?, ?, ?, ?)')
            .bind(Date.parse(o.date_created) || Date.now(), t ? t.p.id : '', t && t.v ? t.v.name : '', +oi.quantity || 1, str(oi.item.title, 120)).run();
        }
        await db.prepare('INSERT OR IGNORE INTO ml_orders (id, ts) VALUES (?, ?)').bind(String(o.id), Date.now()).run();
      }
      if (orders.length && orders[orders.length - 1].date_created) await kvSet(db, 'ml_since', orders[orders.length - 1].date_created);
    }
  } catch (e) {}
  await kvSet(db, 'ml_synced', Date.now());
  await db.prepare("DELETE FROM kv WHERE k = 'ml_err'").run();
  return { ok: true, applied: lines.length, sent, lines };
}

// Create and change listings (panel key required). Only what is needed to sell: it can't close or delete
// listings, and it can't read buyers, messages or money.
const ML_READ = /^\/(products\/(search\?|MLA)|items\/bulk\?|items\/MLA\d+|categories\/MLA|sites\/MLA\/|domains\/|users\/me$|user-products\/|suggestions\/items\/MLA\d+\/details|users\/\d+\/shipping_options\/free\?|moderations\/)/;
const ML_WRITE = { POST: /^\/items(\/validate|\/catalog_listings|\/MLA\d+\/description)?$/, PUT: /^\/items\/MLA\d+(\/description\?api_version=2)?$/ };
const ML_FIELDS = ['price', 'available_quantity', 'status', 'pictures', 'attributes', 'title', 'family_name', 'sale_terms', 'plain_text'];
async function mlApi(req, db) {
  const b = await req.json(), method = String(b.method || 'GET').toUpperCase(), path = String(b.path || '');
  const ok = method === 'GET' ? ML_READ.test(path) : ML_WRITE[method] && ML_WRITE[method].test(path);
  if (!ok || path.includes('..')) return json(req, { error: 'Operación no permitida.' }, 400);
  if (method === 'PUT') {
    const extra = Object.keys(b.body || {}).filter((k) => !ML_FIELDS.includes(k));
    if (extra.length) return json(req, { error: 'Campo no permitido: ' + extra.join(', ') }, 400);
    if (b.body.status && !['active', 'paused'].includes(b.body.status)) return json(req, { error: 'Solo se puede activar o pausar.' }, 400);
  }
  const tok = await mlToken(db);
  if (!tok) return json(req, { error: 'Mercado Libre no está conectado.' }, 400);
  const r = await mlFetch(ML + path, { method, headers: { Authorization: 'Bearer ' + tok.access, 'Content-Type': 'application/json', Accept: 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(b.body || {}) });
  const text = await r.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = text.slice(0, 500); }
  if (method !== 'GET' && !path.endsWith('/validate')) {
    const what = path === '/items' ? 'Publicado: "' + (((data || {}).title) || (b.body || {}).family_name || '') + '"' : 'Cambiaste ' + Object.keys(b.body || {}).map((k) => ({ price: 'el precio a ' + pesos(b.body.price), available_quantity: 'el stock', pictures: 'las fotos', status: b.body.status === 'paused' ? 'a pausada' : 'a activa', plain_text: 'la descripción' })[k] || 'los datos').join(', ') + ' la publicación "' + str((data || {}).title || path.split('/')[2].split('?')[0], 60) + '"';
    await mlLog(db, r.ok ? what + ' (Mercado Libre).' : 'Mercado Libre rechazó un cambio (' + r.status + '): ' + str((data || {}).message || (data || {}).error, 160));
  }
  return json(req, { status: r.status, ok: r.ok, data });
}

// What is this barcode? (or this name, when the code is not in Mercado Libre's catalog)
async function mlScan(req, db) {
  const b = await req.json(), raw = String(b.code || '').replace(/\D/g, '').slice(0, 14), q = str(b.q, 120).trim(), gh = await kvGet(db, 'gh_token'), tok = await mlToken(db);
  if (!tok || !gh) return json(req, { ok: false, error: 'Mercado Libre no está conectado.' });
  if (!raw && q.length < 3) return json(req, { ok: false, error: 'Falta el código.' });
  const search = (s) => mlFetch(ML + '/products/search?status=active&site_id=MLA&limit=10&' + s, { headers: { Authorization: 'Bearer ' + tok.access, Accept: 'application/json' } });
  let used = q;
  let [r, fr] = await Promise.all([search(q ? 'q=' + encodeURIComponent(q) : 'product_identifier=' + raw), readProducts(gh)]);
  let hits = r.ok ? (await r.json()).results || [] : [];
  if (q && r.ok && !hits.length) { // the name is not recognized: spelling fixed, then with fewer words
    const w = q.split(/\s+/), tries = [await fixName(q), w.slice(0, 4).join(' '), w.slice(0, 3).join(' ')].filter((x, i, a) => x && x !== q && a.indexOf(x) === i);
    for (const t of tries) { r = await search('q=' + encodeURIComponent(t)); hits = r.ok ? (await r.json()).results || [] : []; if (hits.length) { used = t; break; } }
  }
  if (!r.ok && r.status !== 404) return json(req, { ok: false, error: 'Mercado Libre no contestó (' + r.status + '). Probá de nuevo.' });
  if (!fr.ok) return json(req, { ok: false, error: 'No se pudieron leer los productos de la página.' });
  const products = JSON.parse(b64ToText((await fr.json()).content)), ref = (t) => t && { pid: t.p.id, tone: t.v ? t.v.name : '' };
  const own = raw ? findCode(products, [digits(raw)]) : null;
  const list = hits.filter((x) => !(x.children_ids || []).length).slice(0, 8).map((x) => {
    const it = { title: x.name, attributes: x.attributes || [] }, t = findTarget(products, [x.id]), same = t && !t.needsTone ? t : null;
    const rel = same ? null : relative(products, it), like = same || rel ? null : lookAlike(products, x.name);
    return { id: x.id, name: x.name, short: tidyName(x.name), brand: attr(it, 'BRAND'), tone: toneOf(it), img: String((((x.pictures || [])[0] || {}).url) || '').replace('http://', 'https://'),
      size: /perfum|parfum|colonia|body|corporal|shampoo|locion|exfoliante|splash|crema (facial|hidratante|de manos|de dia|de noche)/.test(plain(x.name)) ? 'mediano' : 'chico',
      cat: DOMAINS[x.domain_id] || '', same: ref(same), maybe: ref(rel && (rel.v || rel.twin) ? rel : like ? { p: like, v: null } : null), kin: rel && !rel.v && !rel.twin ? { pid: rel.p.id, tone: rel.tone || guessTone(x.name, rel.p) } : null };
  });
  return json(req, { ok: true, own: ref(own) || (raw && (list.find((x) => x.same) || {}).same) || null, list, used: used !== q ? used : '' });
}

// Publishes in Mercado Libre: a shop product (or one of its tones), or something new from the catalog, which also enters the shop. With check:true it only validates.
const DOMAINS = Object.fromEntries('CONCEALERS:29875 FOUNDATIONS:29871 MAKEUP:409554 MAKEUP_PRIMERS:413227 PERFUMES:1271 BODY_SKIN_CARE_PRODUCTS:392701 FACIAL_SKIN_CARE_PRODUCTS:392452 EYESHADOWS:29907 MAKEUP_KITS:43686 EYELINERS:29902 EYEBROW_EYELINERS:412010 EYEBROW_AND_EYELASH_TREATMENTS:454715 EYEBROW_MASCARAS:456936 SKIN_CARE_KITS:432665 SUNSCREENS:392400 MAKEUP_SPONGES:389307 MAKEUP_BRUSHES:389306 LIP_BALMS:412637 LIPSTICKS:29883 LIP_GLOSSES:43676 LIP_LINERS:389205 MASCARAS:29901 BLUSHES_HIGHLIGHTERS_AND_COUNTOURS:389621 SUPPLEMENTS:8830 HAIR_TREATMENTS:29893 FACE_MASKS:392503 MAKEUP_REMOVERS:392393 BAR_SOAPS:411152 SKIN_CARE_SUPPLIES:392392 HAIR_SHAMPOOS_AND_CONDITIONERS:414007 NAIL_POLISH:29890 EYELASH_EXTENSIONS:389327'
  .split(' ').map((x) => x.split(':')).map(([d, c]) => ['MLA-' + d, 'MLA' + c]));
const TYPES_DOM = { Bases: 'FOUNDATIONS', 'Brochas y esponjas': 'MAKEUP_BRUSHES', Bronceadores: 'BLUSHES_HIGHLIGHTERS_AND_COUNTOURS', 'Bálsamos y tintes': 'LIP_BALMS', Contorno: 'BLUSHES_HIGHLIGHTERS_AND_COUNTOURS', Correctores: 'CONCEALERS', Cremas: 'FACIAL_SKIN_CARE_PRODUCTS', 'Cuidado personal': 'BODY_SKIN_CARE_PRODUCTS', 'Delineadores de labios': 'LIP_LINERS', 'Delineadores de ojos': 'EYELINERS', Exfoliantes: 'BODY_SKIN_CARE_PRODUCTS', Iluminadores: 'BLUSHES_HIGHLIGHTERS_AND_COUNTOURS', 'Labiales y gloss': 'LIPSTICKS', 'Máscaras de pestañas': 'MASCARAS', Perfumes: 'PERFUMES', Polvos: 'FOUNDATIONS', Primers: 'MAKEUP_PRIMERS', 'Productos para cejas': 'EYEBROW_EYELINERS', 'Protector solar': 'SUNSCREENS', Rubores: 'BLUSHES_HIGHLIGHTERS_AND_COUNTOURS', 'Sombras y paletas': 'EYESHADOWS', 'Sérums': 'FACIAL_SKIN_CARE_PRODUCTS', Vitaminas: 'SUPPLEMENTS' };
const PACKS = { chico: [4, 6, 18, 100], mediano: [8, 10, 18, 300], grande: [12, 15, 25, 700] }; // cm, cm, cm, g

// Installments: Mercado Libre charges the seller more for offering them, so that listing costs more and leaves the same money.
// Below a limit ($33.000 in Dec 2026) there is a fixed fee; from there on there is none, but the seller has to pay the shipping
const CUOTAS = { 3: '3x_campaign', 6: '', 9: '9x_campaign', 12: '12x_campaign' }, LIMIT = 33000;
async function feeOf(H, price, category, type, n) {
  const r = await mlFetch(ML + '/sites/MLA/listing_prices?price=' + price + '&listing_type_id=' + type + '&category_id=' + category + (n && CUOTAS[n] ? '&tags=' + CUOTAS[n] : ''), { headers: H });
  if (!r.ok) return null;
  const x = [].concat(await r.json()).find((y) => y.listing_type_id === type), d = x && x.sale_fee_details;
  return d && d.percentage_fee >= 0 && d.percentage_fee < 90 ? { pct: d.percentage_fee / 100, fix: +d.fixed_fee || 0 } : null;
}
async function shipCost(H, user, price, size) { // what the seller pays when the shipping is free for the buyer
  const s = PACKS[size] || PACKS.chico;
  const r = await mlFetch(ML + '/users/' + user + '/shipping_options/free?dimensions=' + s.slice(0, 3).join('x') + ',' + s[3] + '&item_price=' + price + '&listing_type_id=gold_special&mode=me2&condition=new&logistic_type=xd_drop_off&verbose=true', { headers: H });
  const j = r.ok ? await r.json().catch(() => null) : null, c = j && j.coverage && j.coverage.all_country && +j.coverage.all_country.list_cost;
  return c > 0 ? c : 6200;
}
const up10 = (x) => Math.ceil(x / 10 - 1e-6) * 10;
// → { price: with installments, less: money lost per unit to stay under the limit, ship: shipping included in the price, tip: selling under the limit leaves more }
async function cuotasPrice(H, user, base, category, n, size) {
  const [a, b] = await Promise.all([feeOf(H, base, category, 'gold_special'), feeOf(H, base, category, 'gold_pro', n)]);
  if (!a || !b || b.pct < a.pct) return null;
  const under = base < LIMIT, first = up10(base * (1 - a.pct) / (1 - b.pct)), near = under ? first >= LIMIT : base < LIMIT * 1.35, S = near ? await shipCost(H, user, LIMIT, size) : 0;
  if (!under) {
    const low = near && await feeOf(H, LIMIT - 10, category, 'gold_special'), win = low ? Math.round((LIMIT - 10) * (1 - low.pct) - low.fix - (base * (1 - a.pct) - S)) : 0;
    return { price: first, ...(win > 200 ? { tip: win } : {}) };
  }
  const net = base * (1 - a.pct) - a.fix;
  if (!near) { const f = await feeOf(H, first, category, 'gold_pro', n); return { price: f && f.fix !== a.fix ? Math.min(up10((net + f.fix) / (1 - f.pct)), LIMIT - 10) : first }; }
  const c = await feeOf(H, LIMIT - 10, category, 'gold_pro', n), short = c ? Math.round(net - ((LIMIT - 10) * (1 - c.pct) - c.fix)) : 1e9;
  if (short <= net * 0.03) return { price: LIMIT - 10, ...(short > 20 ? { less: short } : {}) };
  return { price: Math.max(LIMIT, up10((net + S) / (1 - b.pct))), ship: S };
}
async function mlQuote(req, db) {
  const b = await req.json(), tok = await mlToken(db), price = Math.round(+b.price || 0), n = CUOTAS[b.cuotas] === undefined ? 3 : +b.cuotas;
  if (!tok || price < 1) return json(req, { ok: false });
  const q = await cuotasPrice({ Authorization: 'Bearer ' + tok.access }, tok.user, price, /^MLA\d+$/.test(b.category || '') ? b.category : DOMAINS['MLA-MAKEUP'], n, b.size);
  return json(req, q ? { ok: true, cuotas: n, ...q } : { ok: false });
}

// Prices of the other sellers of a catalog product. Mercado Libre may keep them closed for this app: then only who is winning (for something already listed)
async function mlRivals(req, db) {
  const b = await req.json(), tok = await mlToken(db);
  if (!tok || !/^MLA\d+$/.test(b.catalog || '')) return json(req, { ok: false });
  const H = { Authorization: 'Bearer ' + tok.access, Accept: 'application/json' }, out = { ok: true, open: false, list: [], page: 'https://www.mercadolibre.com.ar/p/' + b.catalog + '/s' };
  const r = await mlFetch(ML + '/products/' + b.catalog + '/items?limit=50', { headers: H });
  if (r.ok) {
    out.open = true;
    out.list = ((await r.json()).results || []).filter((x) => +x.price > 0).map((x) => ({ price: +x.price, cuotas: x.listing_type_id === 'gold_pro' || (x.tags || []).includes('pcj-co-funded'), free: !!(x.shipping && x.shipping.free_shipping), own: x.seller_id === tok.user })).sort((x, y) => x.price - y.price);
    const o = out.list.filter((x) => !x.own); if (o.length) { out.low = o[0].price; out.high = o[o.length - 1].price; }
  }
  const mine = (Array.isArray(b.items) ? b.items : []).filter((x) => /^MLA\d{9,}$/.test(x)).slice(0, 3); // our own listings of this product
  for (const id of mine) {
    const w = out.win ? null : await mlFetch(ML + '/items/' + id + '/price_to_win?version=v2&siteId=MLA', { headers: H }), d = w && w.ok ? await w.json() : null;
    if (d && d.winner) out.win = { mine: d.current_price, price: d.winner.price, status: d.status, toWin: d.price_to_win, cuotas: (d.winner.boosts || []).some((x) => x.id === 'free_installments' && x.status === 'boosted') };
    if (out.open) continue;
    // price references: what the others charge for the same product (it doesn't say who offers installments)
    const s = await mlFetch(ML + '/suggestions/items/' + id + '/details', { headers: H }), g = s.ok ? await s.json() : null;
    const all = ((g && g.metadata && g.metadata.graph) || []).map((x) => ({ price: +(x.price || {}).amount, cuotas: null, own: false })).filter((x) => x.price > 0).sort((x, y) => x.price - y.price);
    const own = all.find((x) => x.price === +((g && g.current_price) || {}).amount); if (own) own.own = true;
    const o = all.filter((x) => !x.own); if (o.length > (out.list.filter((x) => !x.own)).length) { out.list = all; out.low = o[0].price; out.high = o[o.length - 1].price; }
  }
  return json(req, out);
}

// A block by the brand (intellectual property) or by a rule is not a mistake to fix: insisting puts the account at risk
const BLOCK = /intelect|intellect|infring|infracc|denunci|brand.?protect|\bbpp\b|\bpppi?\b|counterfeit|falsific|prohibi|not[ _]allowed[ _]to[ _](sell|list)|unable[ _]to[ _](sell|list)/i;
const causeText = (c) => String(c.code || '') + ' ' + String(c.message || '');
function sayError(c) {
  if (BLOCK.test(causeText(c))) return 'Mercado Libre no deja que esta cuenta venda este producto, por un reclamo de la marca o una regla de ellos.';
  if (/GTIN/.test(c.message)) return 'Falta el código de barras (o no es de este producto).';
  if (/already|duplicat/i.test(c.message)) return 'Ya tenés una publicación igual en Mercado Libre.';
  return str(c.message, 200);
}
async function categoryFor(get, name, type, cat) {
  if (cat && DOMAINS[cat.domain_id]) return DOMAINS[cat.domain_id];
  for (const q of [cat ? cat.name : (type || '') + ' ' + name, name, type].filter(Boolean)) {
    const dd = (await get('/sites/MLA/domain_discovery/search?limit=8&q=' + encodeURIComponent(q))) || [];
    const x = cat ? dd.find((y) => y.domain_id === cat.domain_id) : dd.find((y) => DOMAINS[y.domain_id]);
    if (x) return x.category_id;
  }
  return cat ? '' : DOMAINS['MLA-' + (TYPES_DOM[type] || 'MAKEUP')];
}

async function mlPublish(req, db) {
  const b = await req.json(), gh = await kvGet(db, 'gh_token'), tok = await mlToken(db);
  const no = (error) => json(req, { ok: false, error });
  if (!tok || !gh) return no('Mercado Libre no está conectado.');
  const fr = await readProducts(gh); if (!fr.ok) return no('No se pudo leer el producto (GitHub ' + fr.status + ').');
  const products = JSON.parse(b64ToText((await fr.json()).content));
  const find = (l) => { const p = l.find((x) => x.id === b.pid), v = p && b.tone ? (p.variants || []).find((x) => x.name === b.tone) : null; return p && (v || !(p.variants || []).length) ? { p, v } : null; };
  const H = { Authorization: 'Bearer ' + tok.access, 'Content-Type': 'application/json', Accept: 'application/json' };
  const get = async (path) => { const r = await mlFetch(ML + path, { headers: H }); return r.ok ? r.json() : null; };
  const cat = /^MLA\d+$/.test(b.catalog || '') ? await get('/products/' + b.catalog) : null;
  if (b.catalog && !cat) return no('No encontré ese producto en el catálogo de Mercado Libre.');
  const isNew = !b.pid && !!cat, codes = [...new Set([digits(b.gtin), ...(cat ? gtinsOf(cat) : [])].filter((x) => x.length > 6))];
  const t = isNew ? { p: { name: cat.name, brand: '', stock: Math.min(999, Math.floor(+b.qty || 0)), variants: [] }, v: null } : find(products); if (!t) return no('Guardá el producto antes de publicarlo.');
  const { p, v } = t, qty = +(v || p).stock || 0, price = Math.round(+b.price || 0), gtin = String(b.gtin || '').replace(/\D/g, ''), tone = v ? v.name : p.tone || '';
  if (qty < 1) return no(isNew ? 'Poné cuántos tenés.' : 'El producto no tiene stock en la página.');
  if (price < 1) return no('Poné el precio.');

  // puts it in the shop (new) or links it (already there); tries again if someone saved at the same time
  const toShop = async (link, keys, listed) => {
    for (let i = 0; i < 4; i++) {
      if (i) await new Promise((ok) => setTimeout(ok, 800 * i));
      const fr2 = await readProducts(gh); if (!fr2.ok) continue;
      const f = await fr2.json(), l = JSON.parse(b64ToText(f.content));
      const x = isNew ? place(l, { title: cat.name, attributes: cat.attributes, pictures: cat.pictures, price, available_quantity: qty, permalink: link }, (cat.short_description || {}).content, b) : find(l); if (!x) return null;
      const k = x.v || x.p; if (keys.length) k.mlIds = [...new Set([...(k.mlIds || []), ...keys])];
      if (link) { k.ml = link; if (!x.p.ml) x.p.ml = link; }
      if (isNew && !x.v) { if (listed) x.p.mlPrice = listed; else { delete x.p.mlPrice; x.p.ml = ''; } }
      addCodes(k, codes);
      if ((await saveProducts(gh, l, f.sha, isNew ? 'Producto nuevo desde el código de barras' : 'Publicado en Mercado Libre desde el panel')).ok) return { pid: x.p.id, tone: x.v ? x.v.name : '', name: x.p.name, price: +x.p.offer || x.p.price };
    }
    return null;
  };
  if (b.type === 'shop') { // only in the shop (for example, when Mercado Libre does not accept it)
    if (!isNew) return no('Ese producto ya está en la página.');
    if (b.check) return json(req, { ok: true, errors: [], sum: { name: cat.name, price, qty, catalog: true, type: 'shop' } });
    const placed = await toShop('', [], 0);
    if (placed) await mlLog(db, 'Producto nuevo, solo en la página: ' + placed.name + ', a ' + pesos(placed.price) + '.');
    return json(req, placed ? { ok: true, linked: true, placed, made: [] } : { ok: false, error: 'No se pudo guardar. Probá de nuevo.' });
  }

  const name = (brandKey(p.name).includes(brandKey(p.brand)) || p.brand === 'Otras marcas' ? '' : p.brand + ' ') + p.name;
  const full = tone && !plain(name).includes(plain(tone)) ? name + ' ' + tone : name;
  const category = await categoryFor(get, full, p.type, cat); if (!category) return no('Mercado Libre no reconoce de qué categoría es. Buscalo por nombre.');
  const n = CUOTAS[b.cuotas] === undefined ? 3 : +b.cuotas, plans = [];
  if (b.type !== 'gold_pro') plans.push({ type: 'gold_special', price });
  if (b.type === 'gold_pro' || b.type === 'both') {
    const q = await cuotasPrice(H, tok.user, price, category, n, b.size); if (!q) return no('No pude calcular cuánto cobra Mercado Libre por las cuotas. Probá de nuevo en un rato.');
    plans.push({ type: 'gold_pro', price: q.price, cuotas: n });
  }
  const size = PACKS[b.size] || PACKS.chico;
  const attributes = ['HEIGHT', 'WIDTH', 'LENGTH', 'WEIGHT'].map((k, i) => ({ id: 'SELLER_PACKAGE_' + k, value_name: size[i] + (i === 3 ? ' g' : ' cm') }));
  const base = { site_id: 'MLA', category_id: category, currency_id: 'ARS', available_quantity: qty, buying_mode: 'buy_it_now', condition: 'new', sale_terms: [{ id: 'WARRANTY_TYPE', value_name: 'Sin garantía' }], attributes };
  if (cat) Object.assign(base, { catalog_product_id: cat.id, catalog_listing: true });
  else {
    const src = (x) => /^https?:/.test(x) ? x : /^img\//.test(x) ? 'https://raw.githubusercontent.com/' + REPO + '/main/' + x : '';
    base.family_name = full.slice(0, 60).trim();
    base.pictures = [v && v.img, p.img, ...(p.images || [])].filter(Boolean).map(src).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 8).map((source) => ({ source }));
    if (!base.pictures.length) return no('El producto no tiene fotos.');
    if (!p.brand || p.brand === 'Otras marcas') return no('Completá la marca del producto antes de publicarlo.');
    attributes.push({ id: 'BRAND', value_name: p.brand }, { id: 'MODEL', value_name: p.name.slice(0, 60) }, { id: 'UNITS_PER_PACK', value_name: '1' });
    if (tone) attributes.push({ id: 'COLOR', value_name: tone });
    if (gtin) attributes.push({ id: 'GTIN', value_name: gtin });
  }
  const bodyOf = (pl) => ({ ...base, price: pl.price, listing_type_id: pl.type, ...(pl.cuotas && CUOTAS[pl.cuotas] ? { tags: [CUOTAS[pl.cuotas]] } : {}) });
  const send = async (path, pl) => { const r = await mlFetch(ML + path, { method: 'POST', headers: H, body: JSON.stringify(bodyOf(pl)) }); return { ok: r.ok, status: r.status, j: r.status === 204 ? {} : await r.json().catch(() => ({})) }; };
  const wrong = (r) => { if (r.ok) return []; const c = (r.j.cause || []).filter((x) => x.type !== 'warning'); return c.length ? c : (r.j.cause || []).length && r.status === 400 ? [] : [{ code: r.j.error || r.j.code, message: r.j.message || 'error ' + r.status }]; };
  let bad = [], renamed = '';
  for (let turn = 0; turn < 2; turn++) {
    bad = [];
    for (const pl of plans) bad.push(...wrong(await send('/items/validate', pl)));
    // only the wording is fixed (never a block): the name is corrected once and tried again
    if (turn || cat || !bad.length || bad.some((c) => BLOCK.test(causeText(c))) || !bad.some((c) => /family_name|title|nombre|t[ií]tulo/i.test(causeText(c)))) break;
    const fixed = await fixName(base.family_name); if (!fixed || fixed === base.family_name) break;
    renamed = base.family_name = fixed.slice(0, 60);
  }
  const blocked = bad.some((c) => BLOCK.test(causeText(c)));
  const sum = { name: cat ? cat.name : base.family_name, price, qty, catalog: !!cat, type: b.type === 'both' ? 'both' : plans[0].type, plans, renamed };
  if (bad.length || b.check) return json(req, { ok: !bad.length, blocked, errors: [...new Set(bad.map(sayError))], sum });

  const made = [], failed = [];
  for (const pl of plans) {
    const r = await send('/items', pl);
    if (r.ok) made.push({ ...pl, id: r.j.id, status: r.j.status, it: r.j }); else failed.push({ ...pl, bad: wrong(r) });
  }
  const why = failed.flatMap((f) => f.bad);
  if (!made.length) { await mlLog(db, 'Mercado Libre no aceptó "' + full + '": ' + str(why.map(sayError).join(' '), 200)); return json(req, { ok: false, blocked: why.some((c) => BLOCK.test(causeText(c))), errors: [...new Set(why.map(sayError))], sum }); }
  // known from the start, so the sync doesn't add it to the shop as a new product
  const known = (await kvGet(db, 'ml_items')) || {}; for (const m of made) known[m.id] = { q: qty }; await kvSet(db, 'ml_items', known);
  if (!cat && (v && v.desc || p.desc)) for (const m of made) await mlFetch(ML + '/items/' + m.id + '/description', { method: 'POST', headers: H, body: JSON.stringify({ plain_text: [p.desc, v && v.desc].filter(Boolean).join('\n\n') }) }).catch(() => {});
  const first = made[0].it, link = first.catalog_product_id ? 'https://www.mercadolibre.com.ar/p/' + first.catalog_product_id + '?pdp_filters=seller_id%3A' + tok.user : first.permalink;
  const placed = await toShop(link, [...new Set(made.flatMap((m) => keysOf(m.it)))], made[0].price);
  if (isNew && !placed) { for (const m of made) delete known[m.id]; await kvSet(db, 'ml_items', known); } // the sync adds it to the shop later
  await mlLog(db, 'Publicado en Mercado Libre: ' + sum.name + ', ' + made.map((m) => (m.cuotas ? 'en ' + m.cuotas + ' cuotas a ' : 'a ') + pesos(m.price)).join(' y ') + (placed ? '.' : isNew ? '. En la página se agrega en unos minutos.' : '. No pude unirlo con el de la página: pedí ayuda.'));
  return json(req, { ok: true, id: made[0].id, link, status: made[0].status, linked: !!placed, placed, sum, made: made.map(({ it, ...m }) => m), failed: failed.map((f) => ({ cuotas: f.cuotas || 0, price: f.price, why: [...new Set(f.bad.map(sayError))].join(' ') })) });
}

// A catalog product enters the shop: as a tone of one that is already there, or as a new product
function place(products, item, desc, b) {
  const rel = b.alone ? null : relative(products, item), fresh = productFrom(item, desc, products);
  const tone = str(b.toneName, 60).trim() || (rel && rel.tone);
  if (rel && !rel.twin && !rel.v && tone) {
    const v = { name: tone, stock: 0, img: fresh.img, ml: item.permalink, mlIds: [] };
    v.stock = fresh.stock; rel.p.variants.unshift(v); rel.p.stock = rel.p.variants.reduce((a, x) => a + (+x.stock || 0), 0);
    return { p: rel.p, v };
  }
  if (str(b.name, 90).trim()) fresh.name = str(b.name, 90).trim();
  products.unshift(fresh);
  return { p: fresh, v: null };
}

async function mlRoutes(req, url, db, admin) {
  // OAuth return from Mercado Libre (public, checked with the one-time state)
  if (url.pathname === '/ml/callback') {
    const st = await kvGet(db, 'ml_state'), cfg = await kvGet(db, 'ml_cfg');
    const back = (q) => Response.redirect('https://onlyimports.lat/admin/?ml=' + q, 302);
    if (!st || st.v !== url.searchParams.get('state') || st.exp < Date.now() || !cfg) return back('error');
    const r = await mlFetch(ML + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cfg.id, client_secret: cfg.secret, code: url.searchParams.get('code') || '', redirect_uri: SELF + '/ml/callback' }) });
    const j = await r.json();
    if (!r.ok) { await mlLog(db, 'Mercado Libre rechazó la conexión: ' + (j.message || j.error || r.status)); return back('error'); }
    const me = await mlFetch(ML + '/users/me', { headers: { Authorization: 'Bearer ' + j.access_token } }).then((x) => x.json()).catch(() => ({}));
    await kvSet(db, 'ml_tok', { access: j.access_token, refresh: j.refresh_token, exp: Date.now() + j.expires_in * 1000, user: j.user_id, nick: me.nickname || '' });
    if (!(await kvGet(db, 'ml_since'))) await kvSet(db, 'ml_since', new Date().toISOString());
    await db.prepare("DELETE FROM kv WHERE k IN ('ml_state', 'ml_err')").run();
    await mlLog(db, 'Mercado Libre conectado' + (me.nickname ? ' (' + me.nickname + ')' : '') + '. Desde ahora el stock va en los dos sentidos.');
    return back('ok');
  }
  if (!admin) return null;
  if (req.method === 'POST' && url.pathname === '/ml/config') {
    const b = await req.json();
    if (!/^\d{5,}$/.test(String(b.id || '').trim()) || !String(b.secret || '').trim()) return json(req, { error: 'Revisá el Client ID y el Client Secret.' }, 400);
    await kvSet(db, 'ml_cfg', { id: String(b.id).trim(), secret: String(b.secret).trim() });
    return json(req, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/ml/start') {
    const cfg = await kvGet(db, 'ml_cfg');
    if (!cfg) return json(req, { error: 'Primero guardá el Client ID y el Client Secret.' }, 400);
    const state = crypto.randomUUID();
    await kvSet(db, 'ml_state', { v: state, exp: Date.now() + 15 * 60e3 });
    return json(req, { url: 'https://auth.mercadolibre.com.ar/authorization?response_type=code&client_id=' + cfg.id + '&redirect_uri=' + encodeURIComponent(SELF + '/ml/callback') + '&state=' + state });
  }
  if (req.method === 'GET' && url.pathname === '/ml/status') {
    const cfg = await kvGet(db, 'ml_cfg'), tok = await kvGet(db, 'ml_tok');
    return json(req, { configured: !!cfg, clientId: cfg ? cfg.id : '', connected: !!tok, nick: tok ? tok.nick : '', synced: await kvGet(db, 'ml_synced'), error: await kvGet(db, 'ml_err'), keyExp: await kvGet(db, 'gh_exp'), log: (await kvGet(db, 'ml_log')) || [] });
  }
  if (req.method === 'POST' && url.pathname === '/ml/sync') {
    const b = await req.json().catch(() => ({}));
    return json(req, await mlSync(db, str(b.sha, 60), Array.isArray(b.force) ? b.force.slice(0, 20).map((x) => str(x, 120)) : []));
  }
  if (req.method === 'POST' && url.pathname === '/ml/publish') return await mlPublish(req, db);
  if (req.method === 'POST' && url.pathname === '/ml/scan') return await mlScan(req, db);
  if (req.method === 'POST' && url.pathname === '/ml/quote') return await mlQuote(req, db);
  if (req.method === 'POST' && url.pathname === '/ml/rivals') return await mlRivals(req, db);
  if (req.method === 'POST' && url.pathname === '/ml/api') return await mlApi(req, db);
  // Mercado Libre metrics, in small parts (the free plan allows ~50 requests per call)
  if (req.method === 'GET' && url.pathname === '/ml/metrics') {
    const tok = await mlToken(db);
    if (!tok) return json(req, { error: 'Mercado Libre no está conectado.' }, 400);
    const H = { Authorization: 'Bearer ' + tok.access };
    const part = url.searchParams.get('part') || 'items';
    const days = Math.max(7, Math.min(+url.searchParams.get('days') || 30, 90));
    const to = new Date(), from = new Date(Date.now() - days * 86400e3), iso = (d) => d.toISOString().slice(0, 10);
    if (part === 'items') {
      const ids = new Set();
      for (let off = 0; off < 500; off += 100) {
        const r = await mlFetch(ML + '/users/' + tok.user + '/items/search?limit=100&offset=' + off, { headers: H });
        if (!r.ok) return json(req, { error: 'ML ' + r.status }, 502);
        const j = await r.json(); (j.results || []).forEach((x) => ids.add(x));
        if (!j.paging || off + 100 >= j.paging.total) break;
      }
      for (const id of Object.keys((await kvGet(db, 'ml_items')) || {})) ids.add(id);
      const list = [...ids], items = [];
      for (let i = 0; i < list.length; i += 20) {
        const r = await mlFetch(bulkUrl(list.slice(i, i + 20), 'id,title,price,available_quantity,sold_quantity,status,permalink,catalog_listing,listing_type_id,health,catalog_product_id,user_product_id'), { headers: H });
        if (!r.ok) return json(req, { error: 'ML ' + r.status }, 502);
        items.push(...bulkItems(await r.json()));
      }
      return json(req, { items });
    }
    if (part === 'visits') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter((x) => /^MLA\d+$/.test(x)).slice(0, 40);
      const out = {};
      const r = await mlFetch(ML + '/visits/items?ids=' + ids.join(',') + '&date_from=' + iso(from) + '&date_to=' + iso(to), { headers: H });
      if (r.ok) { const j = await r.json(); for (const id of ids) out[id] = +((j || {})[id]) || 0; return json(req, { visits: out, via: 'multi' }); }
      for (const id of ids) {
        const rr = await mlFetch(ML + '/items/' + id + '/visits/time_window?last=' + days + '&unit=day', { headers: H });
        out[id] = rr.ok ? ((await rr.json()).total_visits || 0) : null;
      }
      return json(req, { visits: out, via: 'single', multiStatus: r.status });
    }
    if (part === 'orders') {
      const per = {}, list = []; let orders = 0, revenue = 0;
      for (let off = 0; off < 1000; off += 50) {
        const r = await mlFetch(ML + '/orders/search?seller=' + tok.user + '&order.status=paid&order.date_created.from=' + from.toISOString().replace('Z', '-00:00') + '&sort=date_desc&limit=50&offset=' + off, { headers: H });
        if (!r.ok) return json(req, { error: 'ML ' + r.status }, 502);
        const j = await r.json();
        for (const o of j.results || []) {
          if (o.date_created && Date.parse(o.date_created) < from.getTime()) continue; // safety: only the chosen period
          orders++; revenue += +o.total_amount || 0;
          list.push({ id: o.id, date: o.date_created, status: o.status, total: o.total_amount, buyer: o.buyer && o.buyer.id === tok.user ? 'self' : '', items: (o.order_items || []).map((oi) => (+oi.quantity || 1) + 'x ' + oi.item.title) });
          for (const oi of o.order_items || []) per[oi.item.id] = (per[oi.item.id] || 0) + (+oi.quantity || 1);
        }
        if (!j.paging || off + 50 >= j.paging.total) break;
      }
      return json(req, { orders, revenue, per, list, seller: tok.user, nick: tok.nick });
    }
    if (part === 'buybox') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter((x) => /^MLA\d+$/.test(x)).slice(0, 40), out = {};
      for (const id of ids) {
        const r = await mlFetch(ML + '/products/' + id + '/items?limit=10', { headers: H });
        if (!r.ok) { out[id] = { err: r.status }; continue; }
        const res = ((await r.json()).results || []).filter((x) => x && x.price);
        if (!res.length) { out[id] = null; continue; }
        const first = res[0], others = res.filter((x) => String(x.seller_id) !== String(tok.user));
        const best = others.reduce((m, x) => (!m || x.price < m.price ? x : m), null);
        out[id] = { price: +first.price, mine: String(first.seller_id) === String(tok.user), seller: first.seller_id, bestOther: best ? +best.price : null, sellers: res.length };
      }
      return json(req, { buybox: out });
    }
    return json(req, { error: 'part' }, 400);
  }

  return null;
}

// ---------- Assistant (Cloudflare Workers AI, free daily allowance: past it, it just stops until tomorrow) ----------
let AI = null;
const MODELS = ['@cf/openai/gpt-oss-120b', '@cf/zai-org/glm-4.7-flash', '@cf/google/gemma-4-26b-a4b-it'];
async function aiText(messages, max) {
  if (!AI) throw new Error('sin IA');
  let last; const why = [];
  for (const m of MODELS) {
    let t0 = Date.now();
    try {
      const r = await Promise.race([AI.run(m, { messages, max_tokens: max || 2500, temperature: 0.1, reasoning_effort: 'low' }), new Promise((ok, no) => setTimeout(() => no(new Error('tardó')), 20e3))]);
      const t = r && (typeof r.response === 'string' ? r.response : r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content);
      if (t) { aiText.used = m; return t; }
      last = new Error('respuesta vacía'); why.push(m.split('/').pop() + ' vacía ' + str(JSON.stringify(r), 200));
    } catch (e) { last = e; why.push(m.split('/').pop() + ' ' + (Date.now() - t0) + 'ms ' + str(e && e.message, 160)); }
  }
  throw Object.assign(last, { why });
}
const aiJSON = (t) => { const i = t.indexOf('{'), j = t.lastIndexOf('}'); return JSON.parse(t.slice(i, j + 1)); };
// Spelling of a product name ("santin concealer elf" → "e.l.f. Satin Concealer"). Never throws
async function fixName(name) {
  try {
    const t = aiJSON(await aiText([{ role: 'system', content: 'Corregís la ortografía de nombres de cosméticos importados para buscarlos en una tienda. Respondé solo JSON: {"name":"..."}. Mismo producto, misma marca, mismo tono: no agregues datos ni cambies de producto. Máximo 60 caracteres.' }, { role: 'user', content: str(name, 120) }], 500)).name;
    return str(t, 60).trim();
  } catch (e) { return ''; }
}
const AI_RULES = `Sos la ayudante del panel de Only Imports, una tienda argentina de maquillaje importado. Te escribe la dueña, que no sabe de computación. Entendé lo que pide y devolvé SOLO un JSON, sin texto alrededor:
{"say":"respuesta corta en español rioplatense","do":[acciones]}
Acciones posibles (usá el id exacto de la lista; "tone" solo si el producto tiene tonos, copiado igual):
{"a":"price","id":"p1","v":12000} precio en la página
{"a":"offer","id":"p1","v":10000} precio de oferta en la página (0 saca la oferta)
{"a":"stock","id":"p1","tone":"Taupe","v":3} deja el stock en ese número
{"a":"add","id":"p1","tone":"Taupe","v":2} suma (o resta, con número negativo) al stock
{"a":"pct","k":"price","v":-10,"type":"Labiales y gloss","brand":"","ids":[]} para cambiar muchos juntos en un porcentaje: k es "price", "offer" o "mlprice"; elegí por type, por brand, por las dos cosas o por ids. Sin ninguna, son todos. Usalo siempre que sean más de 3 productos
{"a":"name","id":"p1","v":"texto"} nombre; {"a":"desc","id":"p1","v":"texto"} descripción; {"a":"soon","id":"p1","v":true} preventa sí o no
{"a":"mlprice","id":"p1","tone":"","v":20000} precio en Mercado Libre; {"a":"mlpause","id":"p1","tone":""} pausar allá; {"a":"mlon","id":"p1","tone":""} volver a activar allá
{"a":"set","k":"clave","v":valor} datos de la página. Claves: tagline, heroTitle, heroHighlight, heroText, badges (lista completa de textos), place, email, instagram, tiktok, transferDiscount (% de descuento pagando en efectivo), freeShippingFrom ($), shipping.avellaneda, shipping.lanus, shipping.caba15, shipping.caba20, shipping.caba25, colors.pink, colors.purple, colors.peach (#rrggbb)
{"a":"claude"} para todo lo que no está en esta lista: cambiar el diseño, agregar secciones o funciones, arreglar un error, borrar un producto, cambiar la clave
Reglas: hacé solo lo que pide, nada más. Si puede ser más de un producto o tono, o falta un número, no hagas nada: "do" vacío y preguntá en "say" nombrando las opciones con sus nombres. Nunca le hables de ids, claves ni JSON. "Descuento", "oferta" o "rebaja" es offer; "subir" o "bajar el precio" es price. "Precio" sin aclarar es el de la página. Con porcentajes, calculá y redondeá a 10. En "say" nunca digas que ya está hecho: ella todavía lo tiene que confirmar. Nunca inventes productos ni precios. Si solo pregunta algo, contestá con los datos de la lista y "do" vacío.`;
const AI_SCAN = `Sos la ayudante del panel de Only Imports, una tienda argentina de maquillaje importado. La dueña está por publicar un producto y te pide cambios en el formulario. Devolvé SOLO un JSON: {"say":"respuesta corta en español rioplatense","do":[acciones]}
Acciones: {"a":"form","k":"campo","v":valor}. Campos: price (precio sin cuotas en Mercado Libre, número), qty (cantidad), name (nombre en la página), tone (nombre del tono), type ("both" con y sin cuotas, "gold_special" solo sin cuotas, "gold_pro" solo con cuotas), cuotas (3, 6, 9 o 12), size ("chico", "mediano" o "grande").
Si el formulario tiene "items" (varios productos), agregá "i" con el número del producto en price, qty, name, tone y size; sin "i" vale para todos. type y cuotas son siempre para todos.
{"a":"claude"} para lo que no se puede hacer con esos campos.
El precio de la página siempre es 20% menos que el de Mercado Libre. Hacé solo lo que pide; si falta un dato, preguntá en "say" y dejá "do" vacío. No inventes precios de la competencia.`;
async function aiRoute(req, db) {
  const b = await req.json(), text = str(b.text, 800).trim();
  if (!text) return json(req, { ok: false, error: 'Escribí qué querés cambiar.' });
  const scan = b.ctx === 'scan'; let products = [], context;
  if (scan) context = 'Formulario actual: ' + str(JSON.stringify(b.form || {}), 6000);
  else {
    const gh = await kvGet(db, 'gh_token'), fr = gh && await readProducts(gh);
    if (!fr || !fr.ok) return json(req, { ok: false, error: 'No pude leer los productos. Probá de nuevo.' });
    products = JSON.parse(b64ToText((await fr.json()).content));
    context = 'Productos (id | nombre | marca | tipo | precio página | oferta | stock | precio ML):\n' + products.map((p) => [p.id, str(p.name, 70), p.brand, p.type, p.price, p.offer || 0, (p.variants || []).length ? p.variants.map((v) => v.name + '=' + (+v.stock || 0)).join(', ') : (+p.stock || 0) + (p.tone ? ' (tono ' + p.tone + ')' : ''), p.mlPrice || ''].join(' | ')).join('\n') + '\n\nDatos de la página: ' + str(JSON.stringify(b.settings || {}), 1800);
  }
  const past = (Array.isArray(b.past) ? b.past : []).slice(-6).map((m) => ({ role: m.me ? 'user' : 'assistant', content: str(m.t, 400) }));
  let r;
  try { r = aiJSON(await aiText([{ role: 'system', content: (scan ? AI_SCAN : AI_RULES) + '\n\n' + context }, ...past, { role: 'user', content: text }])); }
  catch (e) {
    console.log('ia', String(e && e.message), JSON.stringify(e.why || ''));
    const full = /neuron|allocation|limit|429|4006/i.test(String(e && e.message));
    return json(req, { ok: false, busy: true, error: full ? 'La IA ya usó todo lo gratis de hoy. Vuelve a andar a la noche.' : 'La IA no contestó. Probá de nuevo.', why: e.why || str(e && e.message, 200) });
  }
  const num = (v, max) => Number.isFinite(+v) && Math.abs(+v) <= max ? Math.round(+v) : null;
  const many = (x) => { // "10% off every lip gloss" → one change per product
    const v = x.k === 'offer' ? -Math.abs(+x.v) : +x.v, ids = Array.isArray(x.ids) ? x.ids : [], t = plain(x.type || ''), br = brandKey(x.brand || '');
    if (!['price', 'offer', 'mlprice'].includes(x.k) || !Number.isFinite(v) || !v || v <= -90 || v > 300) return [null];
    const l = products.filter((p) => (!ids.length || ids.includes(p.id)) && (!t || plain(p.type) === t) && (!br || brandKey(p.brand) === br) && (x.k !== 'mlprice' || p.mlPrice));
    return l.length ? l.map((p) => ({ a: x.k, id: p.id, v: Math.round((x.k === 'mlprice' ? p.mlPrice : p.price) * (1 + v / 100) / 10) * 10 })) : [null];
  };
  const seenAsk = new Set();
  const todo = (Array.isArray(r.do) ? r.do : []).flatMap((x) => x && x.a === 'pct' && !scan ? many(x) : x && x.a === 'claude' && seenAsk.has(1) ? [] : (x && x.a === 'claude' && seenAsk.add(1), [x])).slice(0, 80).map((x) => {
    if (!x || typeof x !== 'object') return null;
    if (x.a === 'claude') return { a: 'claude', v: text }; // her own words
    if (scan) {
      const ok = { price: () => num(x.v, 1e8) > 0 && num(x.v, 1e8), qty: () => num(x.v, 999) > 0 && num(x.v, 999), name: () => str(x.v, 90), tone: () => str(x.v, 60), type: () => ['both', 'gold_special', 'gold_pro'].includes(x.v) && x.v, cuotas: () => [3, 6, 9, 12].includes(+x.v) && +x.v, size: () => PACKS[x.v] && x.v }[x.k];
      const v = x.a === 'form' && ok && ok(); return v ? { a: 'form', k: x.k, v, ...(+x.i > 0 ? { i: Math.round(+x.i) } : {}) } : null;
    }
    if (x.a === 'set') {
      const nums = /^(transferDiscount|freeShippingFrom|shipping\.(avellaneda|lanus|caba15|caba20|caba25))$/, txt = /^(tagline|heroTitle|heroHighlight|heroText|place|email|instagram|tiktok)$/;
      if (nums.test(x.k)) { const v = num(x.v, x.k === 'transferDiscount' ? 90 : 1e8); return v === null || v < 0 ? null : { a: 'set', k: x.k, v }; }
      if (/^colors\.(pink|purple|peach)$/.test(x.k)) return /^#[0-9a-f]{6}$/i.test(x.v) ? { a: 'set', k: x.k, v: x.v } : null;
      if (x.k === 'badges') return Array.isArray(x.v) && x.v.length ? { a: 'set', k: 'badges', v: x.v.slice(0, 4).map((y) => str(y, 80)) } : null;
      return txt.test(x.k) && typeof x.v === 'string' ? { a: 'set', k: x.k, v: str(x.v, 300) } : null;
    }
    const p = products.find((y) => y.id === x.id); if (!p) return null;
    const vs = p.variants || [], tone = x.tone ? (vs.find((v) => plain(v.name) === plain(x.tone)) || {}).name : '';
    const o = { a: x.a, id: p.id, ...(tone ? { tone } : {}) };
    if (x.tone && vs.length && !tone) return null;
    if (['stock', 'add'].includes(x.a)) { if (vs.length && !tone) return null; const v = num(x.v, 9999); return v === null || (x.a === 'stock' && v < 0) || (x.a === 'add' && !v) ? null : { ...o, v }; }
    if (['price', 'mlprice'].includes(x.a)) { const v = num(x.v, 1e8); return v > 0 ? { ...o, v } : null; }
    if (x.a === 'offer') { const v = num(x.v, 1e8); return v === null || v < 0 || v >= p.price ? null : { ...o, v }; }
    if (['name', 'desc'].includes(x.a)) return typeof x.v === 'string' && x.v.trim() ? { ...o, v: str(x.v, x.a === 'name' ? 90 : 1500).trim() } : null;
    if (x.a === 'soon') return { ...o, v: !!x.v };
    if (['mlpause', 'mlon'].includes(x.a)) return o;
    return null;
  });
  // stock of a tone she didn't name: ask, never guess
  const lastSay = past.length && past[past.length - 1].role === 'assistant' ? ' ' + plain(past[past.length - 1].content) + ' ' : '', said = ' ' + plain(text) + ' ';
  const named = (tone, s) => plain(tone).split(' ').some((x) => /^\d+$/.test(x) ? s.includes(' ' + x + ' ') : x.length > 2 && s.includes(' ' + x.slice(0, 4))), asks = [];
  const good = todo.filter((x) => {
    if (!x) return false;
    const p = products.find((y) => y.id === x.id), vs = (p && p.variants) || [];
    if (scan || !['stock', 'add'].includes(x.a) || vs.length < 2 || named(x.tone, said) || /\b(tod[oa]s|cada)\b/.test(said)) return true;
    if (lastSay && named(x.tone, lastSay) && vs.filter((v) => named(v.name, lastSay)).length === 1) return true;
    if (!asks.some((y) => y.id === p.id)) asks.push({ id: p.id, t: '¿Qué tono de ' + p.name + '? Tenés: ' + vs.map((v) => v.name + ' (' + (+v.stock || 0) + ')').join(', ') + '.' });
    return false;
  });
  const ask = asks.map((x) => x.t).join(' '), lost = todo.length - good.length;
  let say = str(r.say, 700).replace(/\s*\((?:id\s*)?(p\w{1,14})\)/g, (m, id) => products.some((p) => p.id === id) ? '' : m).trim();
  if (ask && !good.length) say = ask;
  else if (!good.length && !scan && (lost || !say || /^\s*(listo|hecho|ya )|aplicad|cambi[eé] |actualic/i.test(say))) say = 'No cambié nada, porque no me quedó claro. Decime el nombre del producto y qué le cambio.';
  return json(req, { ok: true, say: say || 'Esto es lo que voy a cambiar:', do: good, lost, ask, model: String(aiText.used || '').split('/').pop() });
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    const url = new URL(req.url);
    const db = env.DB; env_db = db; AI = env.AI;
    await setup(db);
    try {
      // ---- public: visit events (sent with sendBeacon as text) ----
      if (req.method === 'POST' && url.pathname === '/e') {
        const b = JSON.parse(await req.text());
        const ts = Date.now(), day = today(ts), vid = str(b.v, 40), sid = str(b.s, 40);
        const evs = (Array.isArray(b.e) ? b.e : []).slice(0, 20).filter((e) => TYPES.includes(e.t));
        if (vid && sid && evs.length) {
          await db.batch(evs.map((e) => db.prepare('INSERT INTO events (ts, day, vid, sid, type, pid, val) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(ts, day, vid, sid, e.t, str(e.p, 30), Math.max(0, Math.min(+e.n || 0, 1800)))));
        }
        return json(req, { ok: true });
      }
      // ---- public: order sent to WhatsApp ----
      if (req.method === 'POST' && url.pathname === '/order') {
        const o = JSON.parse(await req.text());
        const items = (Array.isArray(o.items) ? o.items : []).slice(0, 50).map((it) => ({
          pid: str(it.pid, 30), v: str(it.v, 60), label: str(it.label, 160), q: Math.max(1, Math.min(+it.q || 1, 99)), price: Math.max(0, +it.price || 0),
        }));
        if (!items.length) return json(req, { error: 'empty' }, 400);
        await db.prepare('INSERT OR IGNORE INTO orders (id, ts, name, items, total, delivery, source) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(str(o.id, 12), Date.now(), str(o.name, 80), JSON.stringify(items), Math.max(0, Math.round(+o.total || 0)), str(o.delivery, 80), str(o.source, 20)).run();
        return json(req, { ok: true });
      }
      // ---- public: "most wanted" scores for ordering the shop (no personal data) ----
      if (req.method === 'GET' && url.pathname === '/popular') {
        const from = today(Date.now() - 29 * 86400e3);
        const ev = await db.prepare("SELECT pid, SUM(CASE type WHEN 'open' THEN 1 WHEN 'add' THEN 3 WHEN 'buy_now' THEN 3 WHEN 'ml' THEN 1 ELSE 0 END) s FROM events WHERE day >= ? AND pid != '' GROUP BY pid").bind(from).all();
        const out = {};
        for (const r of ev.results) out[r.pid] = (out[r.pid] || 0) + r.s;
        const os = await db.prepare("SELECT items FROM orders WHERE status = 'vendido' AND ts >= ?").bind(Date.parse(from + 'T03:00:00Z')).all();
        for (const o of os.results) for (const it of JSON.parse(o.items || '[]')) out[it.pid] = (out[it.pid] || 0) + 10 * (+it.q || 1);
        const ms = await db.prepare("SELECT pid, SUM(qty) q FROM ml_sales WHERE ts >= ? AND pid != '' GROUP BY pid").bind(Date.parse(from + 'T03:00:00Z')).all();
        for (const r of ms.results) out[r.pid] = (out[r.pid] || 0) + 10 * r.q;
        return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', ...cors(req) } });
      }
      // ---- public: is the Mercado Libre sync alive? (no private data) ----
      if (req.method === 'GET' && url.pathname === '/health') {
        const synced = await kvGet(db, 'ml_synced'), err = await kvGet(db, 'ml_err');
        return json(req, { ok: !err && !!synced && Date.now() - synced < 3600e3, synced: synced ? new Date(synced).toISOString() : null, reconnect: !!(err && err.reconnect) });
      }
      // ---- public: product suggestion ("traigan este producto") ----
      if (req.method === 'POST' && url.pathname === '/suggest') {
        const b = JSON.parse(await req.text());
        if (b.website) return json(req, { ok: true }); // honeypot: bots fill every field
        const brand = str(b.brand, 60).trim(), product = str(b.product, 120).trim();
        if (!brand || !product) return json(req, { error: 'missing' }, 400);
        const recent = await db.prepare('SELECT COUNT(*) n FROM suggestions WHERE ts > ?').bind(Date.now() - 3600e3).first();
        if (recent.n > 200) return json(req, { error: 'busy' }, 429);
        await db.prepare('INSERT INTO suggestions (ts, brand, product, details, name, contact) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(Date.now(), brand, product, str(b.details, 300).trim(), str(b.name, 60).trim(), str(b.contact, 40).trim()).run();
        return json(req, { ok: true });
      }
      // ---- admin ----
      if (url.pathname === '/ml/callback') return await mlRoutes(req, url, db, false);
      const admin = await isAdmin(req);
      if (url.pathname.startsWith('/ml/') && admin) { const r = await mlRoutes(req, url, db, true); if (r) return r; }
      if (!admin) return json(req, { error: 'unauthorized' }, 401);
      if (req.method === 'GET' && url.pathname === '/stats') {
        const days = Math.max(1, Math.min(+url.searchParams.get('days') || 30, 365));
        return json(req, await stats(db, days));
      }
      if (req.method === 'GET' && url.pathname === '/orders') {
        const r = await db.prepare('SELECT * FROM orders ORDER BY ts DESC LIMIT 200').all();
        return json(req, r.results.map((o) => ({ ...o, items: JSON.parse(o.items || '[]') })));
      }
      if (req.method === 'POST' && url.pathname === '/ai') return await aiRoute(req, db);
      // things the assistant can't do by itself wait here for Claude
      if (req.method === 'GET' && url.pathname === '/asks') return json(req, (await db.prepare('SELECT * FROM asks ORDER BY id DESC LIMIT 40').all()).results);
      if (req.method === 'POST' && url.pathname === '/asks') {
        const text = str((await req.json()).text, 1500).trim(); if (!text) return json(req, { error: 'vacío' }, 400);
        await db.prepare('INSERT INTO asks (ts, text) VALUES (?, ?)').bind(Date.now(), text).run();
        return json(req, { ok: true });
      }
      const ak = url.pathname.match(/^\/asks\/(\d+)$/);
      if (req.method === 'POST' && ak) {
        const b = await req.json(); if (!['pendiente', 'hecho', 'no'].includes(b.status)) return json(req, { error: 'bad status' }, 400);
        await db.prepare('UPDATE asks SET status = ?, answer = ?, done = ? WHERE id = ?').bind(b.status, str(b.answer, 600), Date.now(), +ak[1]).run();
        return json(req, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/suggestions') {
        const r = await db.prepare('SELECT * FROM suggestions ORDER BY ts DESC LIMIT 300').all();
        return json(req, r.results);
      }
      const sg = url.pathname.match(/^\/suggestions\/(\d+)$/);
      if (req.method === 'POST' && sg) {
        const { status } = await req.json();
        if (status === 'borrar') await db.prepare('DELETE FROM suggestions WHERE id = ?').bind(+sg[1]).run();
        else if (['nueva', 'vista', 'traido'].includes(status)) await db.prepare('UPDATE suggestions SET status = ? WHERE id = ?').bind(status, +sg[1]).run();
        else return json(req, { error: 'bad status' }, 400);
        return json(req, { ok: true });
      }
      const m = url.pathname.match(/^\/orders\/([\w-]+)$/);
      if (req.method === 'POST' && m) {
        const { status } = await req.json();
        if (!['pendiente', 'vendido', 'no'].includes(status)) return json(req, { error: 'bad status' }, 400);
        await db.prepare('UPDATE orders SET status = ? WHERE id = ?').bind(status, m[1]).run();
        return json(req, { ok: true });
      }
      return json(req, { error: 'not found' }, 404);
    } catch (e) {
      return json(req, { error: String(e && e.message || e) }, 500);
    }
  },
  // every 15 minutes (Cron Trigger): apply new Mercado Libre sales to the shop's stock
  async scheduled(event, env, ctx) {
    env_db = env.DB;
    await setup(env.DB);
    ctx.waitUntil(mlSync(env.DB).catch((e) => mlFail(env.DB, 'Error: ' + (e && e.message || e))));
  },
};
