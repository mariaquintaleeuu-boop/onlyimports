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
  [/(delinea|liner|lapiz|perfilador).*(labi|lip)|(labi|lip).*(delinea|liner|lapiz|perfilador)/, 'Labios', 'Delineadores de labios'],
  [/pestan|rimel/, 'Ojos', 'Máscaras de pestañas'],
  [/delinea|eyeliner|perfilador/, 'Ojos', 'Delineadores de ojos'],
  [/sombra|eyeshadow/, 'Ojos', 'Sombras y paletas'],
  [/balsamo|tinta|lip (oil|balm|tint)/, 'Labios', 'Bálsamos y tintes'],
  [/labial|lipstick|gloss|brillo de labios/, 'Labios', 'Labiales y gloss'],
  [/rubor|blush/, 'Rostro', 'Rubores'], [/iluminador|highlight/, 'Rostro', 'Iluminadores'],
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
const brandKey = (b) => plain(b).replace(/[^a-z0-9]/g, '').replace(/cosmetics$/, '');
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
  const key = (b) => plain(b).replace(/[^a-z0-9]/g, '').replace(/cosmetics$/, ''), raw = attr(it, 'BRAND');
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
const ML_READ = /^\/(products\/(search\?|MLA)|items\/bulk\?|items\/MLA\d+|categories\/MLA|sites\/MLA\/|domains\/|users\/me$|user-products\/)/;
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
  const [r, fr] = await Promise.all([search(q ? 'q=' + encodeURIComponent(q) : 'product_identifier=' + raw), readProducts(gh)]);
  if (!r.ok && r.status !== 404) return json(req, { ok: false, error: 'Mercado Libre no contestó (' + r.status + '). Probá de nuevo.' });
  if (!fr.ok) return json(req, { ok: false, error: 'No se pudieron leer los productos de la página.' });
  const products = JSON.parse(b64ToText((await fr.json()).content)), ref = (t) => t && { pid: t.p.id, tone: t.v ? t.v.name : '' };
  const own = raw ? findCode(products, [digits(raw)]) : null;
  const list = (r.ok ? (await r.json()).results || [] : []).filter((x) => !(x.children_ids || []).length).slice(0, 8).map((x) => {
    const it = { title: x.name, attributes: x.attributes || [] }, t = findTarget(products, [x.id]), same = t && !t.needsTone ? t : null;
    const rel = same ? null : relative(products, it), like = same || rel ? null : lookAlike(products, x.name);
    return { id: x.id, name: x.name, short: tidyName(x.name), brand: attr(it, 'BRAND'), tone: toneOf(it), img: String((((x.pictures || [])[0] || {}).url) || '').replace('http://', 'https://'),
      size: /perfum|parfum|colonia|body|corporal|shampoo|locion|exfoliante|splash|crema (facial|hidratante|de manos|de dia|de noche)/.test(plain(x.name)) ? 'mediano' : 'chico',
      same: ref(same), maybe: ref(rel && (rel.v || rel.twin) ? rel : like ? { p: like, v: null } : null), kin: rel && !rel.v && !rel.twin ? { pid: rel.p.id, tone: rel.tone || guessTone(x.name, rel.p) } : null };
  });
  return json(req, { ok: true, own: ref(own) || (raw && (list.find((x) => x.same) || {}).same) || null, list });
}

// Publishes in Mercado Libre: a shop product (or one of its tones), or something new from the catalog, which also enters the shop. With check:true it only validates.
const DOMAINS = Object.fromEntries('CONCEALERS:29875 FOUNDATIONS:29871 MAKEUP:409554 MAKEUP_PRIMERS:413227 PERFUMES:1271 BODY_SKIN_CARE_PRODUCTS:392701 FACIAL_SKIN_CARE_PRODUCTS:392452 EYESHADOWS:29907 MAKEUP_KITS:43686 EYELINERS:29902 EYEBROW_EYELINERS:412010 EYEBROW_AND_EYELASH_TREATMENTS:454715 EYEBROW_MASCARAS:456936 SKIN_CARE_KITS:432665 SUNSCREENS:392400 MAKEUP_SPONGES:389307 MAKEUP_BRUSHES:389306 LIP_BALMS:412637 LIPSTICKS:29883 LIP_GLOSSES:43676 LIP_LINERS:389205 MASCARAS:29901 BLUSHES_HIGHLIGHTERS_AND_COUNTOURS:389621 SUPPLEMENTS:8830 HAIR_TREATMENTS:29893 FACE_MASKS:392503 MAKEUP_REMOVERS:392393 BAR_SOAPS:411152 SKIN_CARE_SUPPLIES:392392 HAIR_SHAMPOOS_AND_CONDITIONERS:414007 NAIL_POLISH:29890 EYELASH_EXTENSIONS:389327'
  .split(' ').map((x) => x.split(':')).map(([d, c]) => ['MLA-' + d, 'MLA' + c]));
const PACKS = { chico: [4, 6, 18, 100], mediano: [8, 10, 18, 300], grande: [12, 15, 25, 700] }; // cm, cm, cm, g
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
  const isNew = !b.pid && !!cat;
  const t = isNew ? { p: { name: cat.name, brand: '', stock: Math.min(999, Math.floor(+b.qty || 0)), variants: [] }, v: null } : find(products); if (!t) return no('Guardá el producto antes de publicarlo.');
  const { p, v } = t, qty = +(v || p).stock || 0, price = Math.round(+b.price || 0), gtin = String(b.gtin || '').replace(/\D/g, ''), tone = v ? v.name : p.tone || '';
  if (qty < 1) return no(isNew ? 'Poné cuántos tenés.' : 'El producto no tiene stock en la página.');
  if (price < 1) return no('Poné el precio para Mercado Libre.');
  const name = (brandKey(p.name).includes(brandKey(p.brand)) || p.brand === 'Otras marcas' ? '' : p.brand + ' ') + p.name;
  const full = tone && !plain(name).includes(plain(tone)) ? name + ' ' + tone : name;
  const dd = (await get('/sites/MLA/domain_discovery/search?limit=8&q=' + encodeURIComponent(cat ? cat.name : (p.type || '') + ' ' + full))) || [];
  const dom = cat ? cat.domain_id : ((dd.find((x) => DOMAINS[x.domain_id]) || dd[0] || {}).domain_id); // the listing must go in the catalog product's own category
  const category = (dd.find((x) => x.domain_id === dom) || {}).category_id || DOMAINS[dom]; if (!category) return no('Mercado Libre no reconoce de qué categoría es. Probá con un nombre más completo.');
  const size = PACKS[b.size] || PACKS.chico;
  const attributes = ['HEIGHT', 'WIDTH', 'LENGTH', 'WEIGHT'].map((k, i) => ({ id: 'SELLER_PACKAGE_' + k, value_name: size[i] + (i === 3 ? ' g' : ' cm') }));
  const body = { site_id: 'MLA', category_id: category, price, currency_id: 'ARS', available_quantity: qty, buying_mode: 'buy_it_now', condition: 'new',
    listing_type_id: b.type === 'gold_pro' ? 'gold_pro' : 'gold_special', sale_terms: [{ id: 'WARRANTY_TYPE', value_name: 'Sin garantía' }] };
  if (cat) Object.assign(body, { catalog_product_id: cat.id, catalog_listing: true });
  else {
    const src = (x) => /^https?:/.test(x) ? x : /^img\//.test(x) ? 'https://raw.githubusercontent.com/' + REPO + '/main/' + x : '';
    body.family_name = full.slice(0, 60).trim();
    body.pictures = [v && v.img, p.img, ...(p.images || [])].filter(Boolean).map(src).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 8).map((source) => ({ source }));
    if (!body.pictures.length) return no('El producto no tiene fotos.');
    if (!p.brand || p.brand === 'Otras marcas') return no('Completá la marca del producto antes de publicarlo.');
    attributes.push({ id: 'BRAND', value_name: p.brand }, { id: 'MODEL', value_name: p.name.slice(0, 60) }, { id: 'UNITS_PER_PACK', value_name: '1' });
    if (tone) attributes.push({ id: 'COLOR', value_name: tone });
    if (gtin) attributes.push({ id: 'GTIN', value_name: gtin });
  }
  body.attributes = attributes;
  const val = await mlFetch(ML + '/items/validate', { method: 'POST', headers: H, body: JSON.stringify(body) });
  const vj = val.status === 204 ? {} : await val.json().catch(() => ({}));
  const errs = val.ok ? [] : (vj.cause || []).filter((c) => c.type !== 'warning').map((c) => /GTIN/.test(c.message) ? 'Falta el código de barras (o no es de este producto).' : /already|duplicat/i.test(c.message) ? 'Ya tenés una publicación igual en Mercado Libre.' : str(c.message, 200));
  if (!val.ok && !errs.length && !(vj.cause || []).length) errs.push(str(vj.message || val.status, 200));
  const sum = { name: cat ? cat.name : body.family_name, price, qty, catalog: !!cat, type: body.listing_type_id };
  if (errs.length || b.check) return json(req, { ok: !errs.length, errors: [...new Set(errs)], sum });
  const r = await mlFetch(ML + '/items', { method: 'POST', headers: H, body: JSON.stringify(body) }), it = await r.json().catch(() => ({}));
  if (!r.ok) { const e = str(((it.cause || []).find((c) => c.type !== 'warning') || {}).message || it.message || r.status, 200); await mlLog(db, 'Mercado Libre rechazó publicar "' + full + '": ' + e); return json(req, { ok: false, errors: [e], sum }); }
  // known from the start, so the sync doesn't add it to the shop as a new product
  const known = (await kvGet(db, 'ml_items')) || {}; known[it.id] = { q: qty }; await kvSet(db, 'ml_items', known);
  if (!cat && (v && v.desc || p.desc)) await mlFetch(ML + '/items/' + it.id + '/description', { method: 'POST', headers: H, body: JSON.stringify({ plain_text: [p.desc, v && v.desc].filter(Boolean).join('\n\n') }) }).catch(() => {});
  const link = it.catalog_product_id ? 'https://www.mercadolibre.com.ar/p/' + it.catalog_product_id + '?pdp_filters=seller_id%3A' + tok.user : it.permalink;
  let linked = false, placed = null;
  const codes = [...new Set([digits(gtin), ...(cat ? gtinsOf(cat) : [])].filter((x) => x.length > 6))];
  for (let i = 0; i < 3 && !linked; i++) {
    const fr2 = await readProducts(gh); if (!fr2.ok) continue;
    const f = await fr2.json(), l = JSON.parse(b64ToText(f.content));
    const x = isNew ? place(l, { ...it, title: cat.name, attributes: cat.attributes, pictures: cat.pictures, price, available_quantity: qty, permalink: link }, (cat.short_description || {}).content, b) : find(l); if (!x) break;
    const k = x.v || x.p; k.mlIds = [...new Set([...(k.mlIds || []), ...keysOf(it)])]; k.ml = link; if (!x.p.ml) x.p.ml = link; addCodes(k, codes);
    linked = (await saveProducts(gh, l, f.sha, isNew ? 'Producto nuevo desde el código de barras' : 'Publicado en Mercado Libre desde el panel')).ok;
    placed = { pid: x.p.id, tone: x.v ? x.v.name : '', name: x.p.name, price: +x.p.offer || x.p.price };
  }
  if (isNew && !linked) { delete known[it.id]; await kvSet(db, 'ml_items', known); } // the sync adds it to the shop later
  await mlLog(db, 'Publicado en Mercado Libre: ' + sum.name + ', a ' + pesos(price) + (linked ? '.' : isNew ? '. En la página se agrega en unos minutos.' : '. No pude unirlo con el de la página: pedí ayuda.'));
  return json(req, { ok: true, id: it.id, link, status: it.status, linked, placed, sum });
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

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    const url = new URL(req.url);
    const db = env.DB; env_db = db;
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
