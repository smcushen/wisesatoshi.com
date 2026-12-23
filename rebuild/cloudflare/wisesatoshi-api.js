// wisesatoshi-api — Cloudflare Worker
//
// Replaces the Netlify functions in netlify/functions/:
//   GET /mstr-price                 live MSTR quote from Finnhub (5-min cache)
//   GET /treasury-rate              10-year Treasury rate fallback (1-hour cache)
//   GET /capture-mnav-close-check   on-visit closing-mNAV capture (?force=true to test)
//   scheduled (cron)                4 PM ET closing-mNAV capture
//
// Secrets (Worker → Settings → Variables and Secrets, type "Secret"):
//   GITHUB_TOKEN     same token as Netlify's GITHUB_TOKEN (writes the snapshot file)
//   FINNHUB_API_KEY  same key as Netlify's FINNHUB_API_KEY
//
// Cron trigger (Worker → Settings → Trigger Events → Cron):
//   0,1,15,16 20,21 * * MON-FRI
// Fires in both the 20:00 and 21:00 UTC hours; the ET-hour guard below only
// lets the 4 PM New York hour through, so no edits are needed at DST changes.
//
// The mNAV formula in calcNetValuePerShare() must stay identical to
// index.html, scripts/update_btc_holdings_pine.py and the TradingView script.

const REPO_OWNER = 'smcushen';
const REPO_NAME = 'wisesatoshi.com';
const REPO_BRANCH = 'main';
const SNAPSHOT_PATH = 'data/mnav-close-snapshot.json';
const FUNDAMENTALS_PATH = 'data/strategy-fundamentals.json';

// NYSE holidays. Add next year's dates each December (also in
// .github/workflows/check-mnav-close-captured.yml).
const HOLIDAYS = new Set([
  '2026-01-01','2026-01-19','2026-02-16','2026-04-03','2026-05-25',
  '2026-06-19','2026-07-03','2026-09-07','2026-11-26','2026-12-25',
  '2027-01-01','2027-01-18','2027-02-15','2027-03-26','2027-05-31',
  '2027-06-18','2027-07-05','2027-09-06','2027-11-25','2027-12-24',
]);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: CORS });
}

// ---------- /mstr-price ----------
let priceCache = { price: null, timestamp: 0 };
const PRICE_TTL = 5 * 60 * 1000;

async function handleMstrPrice(env) {
  if (priceCache.price && Date.now() - priceCache.timestamp < PRICE_TTL) {
    return json({ price: priceCache.price, timestamp: Math.floor(priceCache.timestamp / 1000), cached: true });
  }
  if (!env.FINNHUB_API_KEY) return json({ error: 'API key not configured' }, 500);
  try {
    const res = await fetch(`https://finnhub.io/api/v1/quote?symbol=MSTR&token=${env.FINNHUB_API_KEY}`);
    if (!res.ok) throw new Error(`Finnhub error: ${res.status}`);
    const data = await res.json();
    if (!data.c || data.c === 0) throw new Error('no price returned');
    priceCache = { price: data.c, timestamp: Date.now() };
    return json({ price: data.c, timestamp: Math.floor(Date.now() / 1000) });
  } catch (err) {
    return json({ error: err.message }, 502);
  }
}

// ---------- /treasury-rate ----------
let rateCache = { rate: null, date: null, timestamp: 0 };
const RATE_TTL = 60 * 60 * 1000;

async function handleTreasuryRate() {
  if (rateCache.rate && Date.now() - rateCache.timestamp < RATE_TTL) {
    return json({ rate: rateCache.rate, date: rateCache.date, timestamp: Math.floor(rateCache.timestamp / 1000), cached: true });
  }
  try {
    const res = await fetch('https://yieldwatch.io/api/rates/latest');
    if (!res.ok) throw new Error(`fetch error: ${res.status}`);
    const data = await res.json();
    if (!data.success || !data.data || !data.data.rates) throw new Error('no data');
    const tenYear = data.data.rates.find(r => r.maturity === '10YR');
    if (!tenYear) throw new Error('10YR not found');
    const rate = parseFloat(tenYear.rate.toFixed(2));
    rateCache = { rate, date: data.data.date, timestamp: Date.now() };
    return json({ rate, date: data.data.date, timestamp: Math.floor(Date.now() / 1000) });
  } catch (err) {
    return json({ error: err.message }, 502);
  }
}

// ---------- closing-mNAV capture ----------
function easternDateString(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = t => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function easternHour(date) {
  return Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: '2-digit', hour12: false,
  }).format(date)) % 24;
}

function isAfterCloseET(date) {
  return easternHour(date) >= 16;
}

function isWeekday(date) {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(date);
  return !['Sat', 'Sun'].includes(day);
}

function mostRecentTradingDay(now) {
  let d = isAfterCloseET(now) ? new Date(now) : new Date(now.getTime() - 86400000);
  let s = easternDateString(d);
  while (!isWeekday(d) || HOLIDAYS.has(s)) {
    d = new Date(d.getTime() - 86400000);
    s = easternDateString(d);
  }
  return s;
}

function calcNetValuePerShare(btcHeld, btcPrice, debtB, preferredB, usdReserveB, usdCashB, sharesM) {
  const shares = sharesM * 1e6;
  const debtBtc = (debtB * 1e9) / btcPrice;
  const preferredBtc = (preferredB * 1e9) / btcPrice;
  const reserveBtc = (usdReserveB * 1e9) / btcPrice;
  const cashBtc = (usdCashB * 1e9) / btcPrice;
  const netBtc = btcHeld - debtBtc - preferredBtc + reserveBtc + cashBtc;
  return (netBtc / shares) * btcPrice;
}

// UTF-8-safe base64 (Workers have atob/btoa but no Buffer).
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'wisesatoshi-api-worker',
  };
}

async function githubGetFile(env, path) {
  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}?ref=${REPO_BRANCH}`;
  const res = await fetch(url, { headers: ghHeaders(env) });
  if (res.status === 404) return { content: null, sha: null };
  if (!res.ok) throw new Error(`GitHub GET ${path} failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return { content: JSON.parse(b64decode(data.content)), sha: data.sha };
}

async function githubPutFile(env, path, obj, sha, message) {
  const body = {
    message,
    content: b64encode(JSON.stringify(obj, null, 2) + '\n'),
    branch: REPO_BRANCH,
  };
  if (sha) body.sha = sha;
  const res = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, {
    method: 'PUT',
    headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub PUT ${path} failed: ${res.status} ${await res.text()}`);
}

async function fetchMstrPrice(env) {
  const res = await fetch(`https://finnhub.io/api/v1/quote?symbol=MSTR&token=${env.FINNHUB_API_KEY}`);
  const data = await res.json();
  if (!data || !data.c) throw new Error('Failed to fetch a valid MSTR price from Finnhub');
  return data.c;
}

async function fetchBtcPrice() {
  const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd', {
    headers: { 'User-Agent': 'wisesatoshi-api-worker' },
  });
  const data = await res.json();
  const price = data && data.bitcoin && data.bitcoin.usd;
  if (!price) throw new Error('Failed to fetch a valid BTC price from CoinGecko');
  return price;
}

async function captureIfNeeded(env, { force = false, allowOverwrite = false } = {}) {
  const now = new Date();
  const todayET = easternDateString(now);
  const marketDate = mostRecentTradingDay(now);

  if (!force) {
    if (HOLIDAYS.has(todayET)) return { skipped: true, reason: 'holiday', marketDate };
    if (!isWeekday(now)) return { skipped: true, reason: 'weekend', marketDate };
    if (!isAfterCloseET(now)) return { skipped: true, reason: 'before_close', marketDate };
  }

  const existing = await githubGetFile(env, SNAPSHOT_PATH);
  if (!force && !allowOverwrite && existing.content && existing.content.marketDate === marketDate) {
    return { skipped: true, reason: 'already_captured', marketDate };
  }

  const mstrPrice = await fetchMstrPrice(env);
  const btcPrice = await fetchBtcPrice();
  const f = (await githubGetFile(env, FUNDAMENTALS_PATH)).content;
  if (!f) throw new Error('strategy-fundamentals.json not found in repo');

  const netValuePerShare = calcNetValuePerShare(
    f.btcHeld, btcPrice, f.convertibleDebtBillions, f.preferredStockBillions,
    f.usdReserveBillions, f.usdCashBillions || 0, f.fdsoMillions || f.sharesOutstandingMillions,
  );
  const snapshot = {
    mstrClosePrice: mstrPrice,
    btcPriceAtClose: btcPrice,
    netValuePerShareAtClose: netValuePerShare,
    mnav: mstrPrice / netValuePerShare,
    marketDate,
    capturedAt: now.toISOString(),
  };
  await githubPutFile(env, SNAPSHOT_PATH, snapshot, existing.sha, 'Capture mNAV at market close (via Cloudflare)');
  return { captured: true, snapshot };
}

async function handleCaptureCheck(env, url) {
  try {
    const force = url.searchParams.get('force') === 'true';
    return json(await captureIfNeeded(env, { force }));
  } catch (err) {
    console.error('On-visit mNAV capture failed:', err);
    return json({ error: err.message }, 500);
  }
}

// ---------- entry points ----------
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/mstr-price') return handleMstrPrice(env);
    if (path === '/treasury-rate') return handleTreasuryRate();
    if (path === '/capture-mnav-close-check') return handleCaptureCheck(env, url);
    return json({ ok: true, endpoints: ['/mstr-price', '/treasury-rate', '/capture-mnav-close-check'] });
  },

  async scheduled(event, env, ctx) {
    if (easternHour(new Date()) !== 16) {
      console.log('Scheduled mNAV capture: skipped, not the 4 PM ET hour');
      return;
    }
    ctx.waitUntil(
      captureIfNeeded(env, { force: false, allowOverwrite: true })
        .then(r => console.log('Scheduled mNAV capture:', JSON.stringify(r)))
        .catch(err => console.error('Scheduled mNAV capture failed:', err)),
    );
  },
};
