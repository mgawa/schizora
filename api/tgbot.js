// SCHIZORA Telegram bot (webhook on Vercel, free).
//
// Setup (once):
//   1. Telegram → @BotFather → /newbot → copy the bot token.
//   2. Vercel → Project → Settings → Environment Variables:
//        TG_BOT_TOKEN = the token from BotFather (keep it private)
//        TG_SECRET    = any long random password of letters and digits (no # or spaces)
//      then Redeploy.
//   3. Open once in the browser:  https://schizora.vercel.app/api/tgbot?setup=YOUR_TG_SECRET
//      It must answer {"ok":true,...}. The bot is live.
//
// Commands: /check 0x… · /szr · /launch · /help. In private chat a bare address is enough.

const crypto = require('crypto');

const SITE = 'https://schizora.vercel.app';
const ADDR = /0x[0-9a-fA-F]{40}/;
const DEAD = ['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead'];
const SCHIZORA_LOCKERS = [
  '0xf279b946058913b58fb059fca7194848b0811c9e', // SCHIZORA Launch V1
  '0xa991c9c4815d62b93b66c89936fddf1f74305f02', // SCHIZORA Launch V2
];
const LOCK_TAGS = /pinksale|pink lock|unicrypt|team\.finance|mudra|dxsale|gempad|schizora/i;

// optional counters in the same Upstash database as /api/stats
const RURL = process.env.STATS_REDIS_KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const RTOK = process.env.STATS_REDIS_KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';

const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const num = v => (v === undefined || v === null || v === '' ? null : Number(v));
const pct = v => (v * 100).toFixed(v * 100 < 10 ? 1 : 0).replace(/\.0$/, '') + '%';
const usd = v => v == null || !isFinite(v) ? '—' : '$' + (v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : v >= 1 ? v.toFixed(2) : v.toLocaleString('en-US', { maximumSignificantDigits: 3, maximumFractionDigits: 20 }));

async function tg(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}

async function getJSON(url, ms = 7000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

const RPC = 'https://bsc-dataseed.bnbchain.org';
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000) });
  return (await r.json()).result;
}
async function isContract(a) { try { const c = await rpc('eth_getCode', [a, 'latest']); return !!c && c !== '0x'; } catch (e) { return false; } }
// token launched with SCHIZORA Launch? (launchIdPlusOne(token) > 0 on V1 or V2)
const word = (hex, i) => '0x' + (hex.slice(2 + i * 64, 2 + (i + 1) * 64) || '0');
const call = async (to, data) => { try { const r = await rpc('eth_call', [{ to, data }, 'latest']); return r && r !== '0x' ? r : null; } catch (e) { return null; } };
async function schizoraLaunched(a) {
  const arg = a.toLowerCase().replace('0x', '').padStart(64, '0');
  for (const lp of SCHIZORA_LOCKERS) {
    const r = await call(lp, '0x5c097e9c' + arg);
    if (r && BigInt(r) > 0n) {
      const id = BigInt(r) - 1n;
      const L = await call(lp, '0x5930d3ce' + id.toString(16).padStart(64, '0'));
      // getLaunch returns a tuple with a dynamic member: word0 = offset, then token, pair, creator, szrPair, withdrawn, external_, createdAt, unlockAt
      const info = { unlockAt: L ? Number(BigInt(word(L, 8))) : 0, withdrawn: L ? BigInt(word(L, 5)) === 1n : false, external: L ? BigInt(word(L, 6)) === 1n : false };
      if (!info.external) {
        const [b, t, w] = await Promise.all([call(a, '0x53deb3d6'), call(a, '0x3eacd2f8'), call(a, '0x82328ffc')]);
        info.burn = b ? Number(BigInt(b)) : 0; info.tax = t ? Number(BigInt(t)) : 0; info.reward = w ? Number(BigInt(w)) : 0;
      }
      return info;
    }
  }
  return null;
}
async function decimalsOf(t) { const r = await call(t, '0x313ce567'); return r ? Number(BigInt(r)) : 18; }
async function reservesOf(pair, token) {
  if (!pair) return null;
  const [t0, rs] = await Promise.all([call(pair, '0x0dfe1681'), call(pair, '0x0902f1ac')]);
  if (!t0 || !rs) return null;
  const token0 = '0x' + t0.slice(-40), r0 = BigInt(word(rs, 0)), r1 = BigInt(word(rs, 1));
  return token0.toLowerCase() === token.toLowerCase() ? { tok: r0, oth: r1 } : { tok: r1, oth: r0 };
}
const STABLE = ['0x55d398326f99059ff775485246999027b3197955', '0xe9e7cea3dedca5984780bafc599bd69add087d56', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'];
async function usdOf(t) {
  t = (t || '').toLowerCase();
  if (STABLE.includes(t)) return 1;
  try {
    const d = await getJSON('https://api.dexscreener.com/latest/dex/tokens/' + t, 5000);
    const ps = (d.pairs || []).filter(x => x.chainId === 'bsc' && (x.baseToken?.address || '').toLowerCase() === t && Number(x.priceUsd) > 0)
      .sort((x, y) => (y.liquidity?.usd || 0) - (x.liquidity?.usd || 0));
    return ps.length ? Number(ps[0].priceUsd) : null;
  } catch (e) { return null; }
}
const fmtN = v => v >= 1e12 ? (v / 1e12).toFixed(2) + 'T' : v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(+v.toFixed(4));
const ageTxt = ms => { const h = ms / 36e5; return h < 1 ? Math.max(1, Math.round(h * 60)) + ' min' : h < 48 ? Math.round(h) + 'h' : h < 24 * 60 ? Math.round(h / 24) + ' days' : (h / 24 / 365).toFixed(1).replace(/\.0$/, '') + ' years'; };
const dateTxt = s => new Date(s * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

async function count(chatId) {
  if (!RURL || !RTOK) return;
  const h = crypto.createHash('sha256').update('chat:' + chatId).digest('hex');
  try {
    await fetch(RURL + '/pipeline', {
      method: 'POST', headers: { Authorization: 'Bearer ' + RTOK, 'Content-Type': 'application/json' },
      body: JSON.stringify([['INCR', 'szr:stats:botchecks'], ['PFADD', 'szr:stats:botchats', h]]),
      signal: AbortSignal.timeout(3000),
    });
  } catch (e) { /* counters are best-effort */ }
}

async function report(addr) {
  const a = addr.toLowerCase();
  const [gp, dx, sl] = await Promise.allSettled([
    getJSON('https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=' + a),
    getJSON('https://api.dexscreener.com/latest/dex/tokens/' + a),
    schizoraLaunched(a),
  ]);
  const launchInfo = sl.status === 'fulfilled' ? sl.value : null;
  const viaSchizora = !!launchInfo && !launchInfo.withdrawn;
  const g = gp.status === 'fulfilled' ? (gp.value?.result || {})[a] : null;
  const pairs = dx.status === 'fulfilled' ? (dx.value?.pairs || []).filter(p => p.chainId === 'bsc') : [];
  const p = pairs.sort((x, y) => (y.liquidity?.usd || 0) - (x.liquidity?.usd || 0))[0] || null;

  const name = g?.token_name || p?.baseToken?.name || 'Unknown token';
  const sym = g?.token_symbol || p?.baseToken?.symbol || '?';
  const red = [], warn = [], ok = [];

  if (!g) {
    warn.push('Security data is not available yet (very new or not a token).');
  } else {
    const flag = k => g[k] === '1';
    const buy = num(g.buy_tax), sell = num(g.sell_tax);
    const owner = (g.owner_address || '').toLowerCase();
    const renounced = !owner || DEAD.includes(owner);

    if (flag('is_honeypot')) red.push('Honeypot: you may not be able to sell');
    if (flag('cannot_sell_all')) red.push('You cannot sell your whole balance');
    if (sell != null && sell >= 0.25) red.push('Sell tax ' + pct(sell));
    if (buy != null && buy >= 0.25) red.push('Buy tax ' + pct(buy));
    if (flag('hidden_owner')) red.push('Hidden owner');
    if (flag('can_take_back_ownership')) red.push('Ownership can be taken back');
    if (flag('owner_change_balance')) red.push('Owner can change balances');
    if (flag('is_mintable') && !renounced) {
      if (await isContract(owner)) warn.push('Mintable by a contract (often protocol emissions)');
      else red.push('Owner wallet can mint new tokens');
    }
    if (flag('transfer_pausable') && !renounced) red.push('Trading can be paused');

    if (sell != null && sell >= 0.1 && sell < 0.25) warn.push('Sell tax ' + pct(sell));
    if (buy != null && buy >= 0.1 && buy < 0.25) warn.push('Buy tax ' + pct(buy));
    if (flag('is_blacklisted') && !renounced) warn.push('Has a blacklist');
    if (flag('slippage_modifiable') && !renounced) warn.push('Owner can change the tax');
    if (flag('is_proxy')) warn.push('Upgradeable contract (code can change)');
    if (g.is_open_source === '0') warn.push('Source code not verified');

    // liquidity lock
    const lps = g.lp_holders || [];
    if (viaSchizora) { /* LP locked inside SCHIZORA Launch: shown in the launch line */ }
    else if (lps.length) {
      g._lockKnown = true;
      let locked = 0;
      for (const h of lps) {
        const ad = (h.address || '').toLowerCase();
        if (h.is_locked === 1 || h.is_locked === '1' || DEAD.includes(ad) || SCHIZORA_LOCKERS.includes(ad) || LOCK_TAGS.test(h.tag || '')) locked += Number(h.percent || 0);
      }
      locked = Math.min(1, locked);
      if (locked < 0.5) red.push('Liquidity locked only ' + pct(locked));
      else if (locked < 0.9) warn.push('Liquidity locked ' + pct(locked));
      g._locked = locked;
    }

    // biggest holder that is a real wallet
    const pairAddrs = pairs.map(x => (x.pairAddress || '').toLowerCase());
    const whales = (g.holders || []).filter(h => {
      const ad = (h.address || '').toLowerCase();
      return h.is_contract !== 1 && h.is_locked !== 1 && !DEAD.includes(ad) && !pairAddrs.includes(ad) && !SCHIZORA_LOCKERS.includes(ad);
    });
    const top = whales.length ? Number(whales[0].percent || 0) : 0;
    if (top >= 0.3) red.push('One wallet holds ' + pct(top));
    else if (top >= 0.15) warn.push('One wallet holds ' + pct(top));

    const holders = Number(g.holder_count || 0);
    if (holders && holders < 50) warn.push('Only ' + holders + ' holders');

    if (!flag('is_honeypot')) ok.push('Not a honeypot');
    if (renounced) ok.push('Ownership renounced');
    if (!flag('is_mintable')) ok.push('No mint');
  }

  if (p?.pairCreatedAt && Date.now() - p.pairCreatedAt < 864e5) warn.push('Pool is less than 1 day old');
  if (!p) warn.push('No PancakeSwap pool found');

  const lines = [];
  lines.push('🧠 <b>SCHIZORA Token Check</b>');
  lines.push(`<b>${esc(name)}</b> (${esc(sym)})`);
  lines.push(`<code>${addr}</code>`);
  lines.push('');
  lines.push('@@VERDICT@@');
  if (p) {
    const isBase = (p.baseToken?.address || '').toLowerCase() === a;
    const oth = isBase ? p.quoteToken : p.baseToken;
    const othUsd = await usdOf(oth?.address);
    const pn = Number(p.priceNative);
    let price = isBase ? (Number(p.priceUsd) || (pn > 0 && othUsd ? pn * othUsd : null)) : (pn > 0 && othUsd ? othUsd / pn : null);
    let ch = p.priceChange?.h24 ?? null;
    if (!isBase && ch != null) ch = (1 / (1 + ch / 100) - 1) * 100;
    let liqUsd = p.liquidity?.usd ?? null, poolTxt = '';
    const rs = await reservesOf(p.pairAddress, a).catch(() => null);
    if (rs) {
      const [dt, dq] = await Promise.all([decimalsOf(a), decimalsOf(oth.address)]);
      const tokAmt = Number(rs.tok) / 10 ** dt, othAmt = Number(rs.oth) / 10 ** dq;
      if (tokAmt > 0) poolTxt = `${fmtN(tokAmt)} ${esc(sym)} + ${fmtN(othAmt)} ${esc(oth.symbol)}`;
      if (liqUsd == null && othUsd) liqUsd = 2 * othAmt * othUsd;
      if (price == null && othUsd && tokAmt > 0) price = othAmt * othUsd / tokAmt;
    }
    const supply = Number(g?.total_supply || 0);
    const mc = p.marketCap || p.fdv || (price && supply ? price * supply : null);
    lines.push(`💰 Price ${usd(price)}${ch != null ? ' · 24h ' + (ch > 0 ? '+' : '') + Number(ch).toFixed(1) + '%' : ''}${mc ? ' · MC ' + usd(mc) : ''}`);
    const tx = p.txns?.h24;
    lines.push(`💧 Liquidity ${usd(liqUsd)} · Vol 24h ${usd(p.volume?.h24)}${tx ? ' · B ' + tx.buys + ' / S ' + tx.sells : ''}`);
    if (poolTxt) lines.push(`🏊 Pool ${poolTxt}`);
    if (liqUsd != null && liqUsd < 5000 && !warn.some(x => x.startsWith('Low liquidity'))) warn.push('Low liquidity (' + usd(liqUsd) + ')');
    const dexName = { pancakeswap: 'PancakeSwap', uniswap: 'Uniswap', biswap: 'Biswap', thena: 'Thena', apeswap: 'ApeSwap', babyswap: 'BabySwap', mdex: 'MDEX', fourmeme: 'four.meme' }[p.dexId] || p.dexId || 'DEX';
    const ver = (p.labels || []).filter(x => /^v\d/i.test(x)).join(' ');
    const soc = [];
    const web = (p.info?.websites || [])[0]?.url;
    if (web) soc.push(`<a href="${esc(web)}">Website</a>`);
    for (const x of (p.info?.socials || [])) { const t = (x.type || '').toLowerCase(); if ((t === 'telegram' || t === 'twitter') && x.url) soc.push(`<a href="${esc(x.url)}">${t === 'twitter' ? 'X' : 'Telegram'}</a>`); }
    p._soc = soc.slice(0, 3);
    lines.push(`🔁 Trade on ${esc(dexName)}${ver ? ' ' + esc(ver) : ''} · pair ${esc(sym)}/${esc(oth?.symbol || '?')}${p.pairCreatedAt ? ' · pool age ' + ageTxt(Date.now() - p.pairCreatedAt) : ''}`);
  }
  if (g) {
    const buy = num(g.buy_tax), sell = num(g.sell_tax);
    lines.push(buy == null && sell == null ? '🧾 Tax: none detected' : `🧾 Tax buy ${buy == null ? '0%' : pct(buy)} | sell ${sell == null ? '0%' : pct(sell)}`);
    const pairSet = pairs.map(x => (x.pairAddress || '').toLowerCase());
    const top5 = (g.holders || []).filter(h => !DEAD.includes((h.address || '').toLowerCase()) && !pairSet.includes((h.address || '').toLowerCase()))
      .slice(0, 5).map(h => (Number(h.percent) * 100).toFixed(1) + '%');
    lines.push(`👥 Holders <a href="https://bscscan.com/token/${a}#balances">${Number(g.holder_count || 0).toLocaleString('en-US')}</a>${top5.length ? ' · top: ' + top5.join(' | ') : ''}`);
    const ow = (g.owner_address || '').toLowerCase();
    const cp = num(g.creator_percent);
    lines.push(`👤 Owner ${!ow || DEAD.includes(ow) ? 'none / renounced' : `<a href="https://bscscan.com/address/${ow}">${ow.slice(0, 6)}…${ow.slice(-4)}</a>`}${cp != null ? ' · creator holds ' + pct(cp) : ''}`);
    const v3 = (p?.labels || []).some(x => /^v3/i.test(x));
    if (!viaSchizora) lines.push(g._lockKnown ? `🔒 LP lock ${pct(g._locked || 0)}` : v3 ? '🔒 LP: v3 pool (positions, no LP token to lock)' : '🔒 LP lock: unknown');
  }
  if (p && p._soc && p._soc.length) lines.push('🌐 Socials: ' + p._soc.join(' · '));
  if (launchInfo) {
    const f = [launchInfo.burn ? 'Burn ' + launchInfo.burn / 100 + '%' : '', launchInfo.tax ? 'Tax ' + launchInfo.tax / 100 + '%' : '', launchInfo.reward ? 'Reward ' + launchInfo.reward / 100 + '%' : ''].filter(Boolean);
    lines.push(`🚀 Launched on SCHIZORA${launchInfo.withdrawn ? ' · LP withdrawn by creator' : launchInfo.unlockAt ? ' · LP locked until ' + dateTxt(launchInfo.unlockAt) : ''}${launchInfo.external ? ' · existing token' : f.length ? ' · ' + f.join(' · ') : ' · clean template'}`);
  }
  const level = red.length ? 'risk' : warn.length >= 2 ? 'warn' : 'ok';
  const verdict = level === 'risk' ? '🔴 <b>HIGH RISK</b>' : level === 'warn' ? '🟡 <b>CAUTION</b>' : '🟢 <b>NO MAJOR RED FLAGS</b>';
  lines[lines.indexOf('@@VERDICT@@')] = verdict;
  if (red.length) { lines.push(''); lines.push('🚩 <b>Red flags</b>'); red.slice(0, 6).forEach(x => lines.push('• ' + esc(x))); }
  if (warn.length) { lines.push(''); lines.push('⚠️ <b>Warnings</b>'); warn.slice(0, 6).forEach(x => lines.push('• ' + esc(x))); }
  if (ok.length) { lines.push(''); lines.push('✅ ' + ok.slice(0, 4).map(esc).join(' · ')); }
  lines.push('');
  lines.push('<i>Automated check, not a guarantee and not financial advice.</i>');
  lines.push(`🌐 <a href="${SITE}">schizora.vercel.app</a>`);
  const chart = p?.url || `https://dexscreener.com/bsc/${a}`;
  const quote = (p?.quoteToken?.address || '').toLowerCase();
  const isPcs = !p || p.dexId === 'pancakeswap';
  const trade = isPcs
    ? `https://pancakeswap.finance/swap?chain=bsc&inputCurrency=${quote && quote !== '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' ? quote : 'BNB'}&outputCurrency=${addr}`
    : chart;
  return { text: lines.join('\n'), level, chart, trade, dex: p ? (p.dexId === 'pancakeswap' ? 'PancakeSwap' : 'DEX') : 'PancakeSwap' };
}

function buttons(addr, r) {
  const rows = [];
  if (addr && r) rows.push([{ text: '📈 Chart', url: r.chart }, { text: '💱 Trade on ' + r.dex, url: r.trade }]);
  if (addr) rows.push([{ text: '🔎 Full report + 7-day outlook', url: `${SITE}/?t=${addr}#analyze` }]);
  rows.push([{ text: '🚀 Launch a token', url: `${SITE}/#launch` }, { text: '💜 $SZR', url: `${SITE}/#trade` }]);
  return { inline_keyboard: rows };
}

const IMG = k => `${SITE}/bot/bot-${k}.jpg?v=1`;
const plainLen = h => h.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt);/g, 'x').length;

const HELP = [
  '🧠 <b>SCHIZORA bot</b>: instant token checks for BNB Chain.',
  '',
  '• <code>/check 0x…</code> scans any BNB Chain token',
  '• In a private chat, just paste the address',
  '• <code>/launch</code> launch your own token with locked liquidity',
  '• <code>/szr</code> about SCHIZORA',
  '',
  'Add me to your group: everyone can type /check 0x…',
  '',
  `🌐 <a href="${SITE}">schizora.vercel.app</a>`,
].join('\n');

const SZR = [
  '💜 <b>SCHIZORA ($SZR)</b>',
  'Seven minds. One token. On BNB Chain.',
  '',
  '• Token Check, 7-day outlook and trading tools',
  '• Launch your own token with locked liquidity',
  '',
  `Contract: <code>0x19435589903409Ad15B3b4c4c3ECA6cb2d66c064</code>`,
].join('\n');

module.exports = async (req, res) => {
  const T = process.env.TG_BOT_TOKEN, S = process.env.TG_SECRET || '';
  if (!T) return res.status(503).send('Bot not configured.');

  if (req.method === 'GET') {
    if (S && String(req.query?.setup || '') === S) {
      const url = 'https://' + req.headers.host + '/api/tgbot';
      const w = await tg(T, 'setWebhook', { url, secret_token: S, allowed_updates: ['message'], drop_pending_updates: true });
      await tg(T, 'setMyCommands', { commands: [
        { command: 'check', description: 'Check a BNB Chain token: /check 0x…' },
        { command: 'launch', description: 'Launch your own token' },
        { command: 'szr', description: 'About SCHIZORA' },
        { command: 'help', description: 'How to use the bot' },
      ] });
      await tg(T, 'setMyDescription', { description: 'Instant safety checks for any BNB Chain token: honeypot, taxes, owner powers, liquidity lock, whales. By SCHIZORA.' });
      return res.status(200).json(w);
    }
    return res.status(200).send('SCHIZORA bot');
  }

  if (!S || req.headers['x-telegram-bot-api-secret-token'] !== S) return res.status(403).end();

  const m = req.body?.message;
  const text = (m?.text || m?.caption || '').trim();
  if (!m || !text) return res.status(200).end();

  const chat = m.chat.id, priv = m.chat.type === 'private';
  const cmd = ((text.match(/^\/([a-z]+)(@\w+)?/i) || [])[1] || '').toLowerCase();
  const addr = (text.match(ADDR) || [])[0];
  const reply = (t, kb) => tg(T, 'sendMessage', {
    chat_id: chat, text: t, parse_mode: 'HTML', disable_web_page_preview: true,
    reply_to_message_id: priv ? undefined : m.message_id, allow_sending_without_reply: true,
    reply_markup: kb,
  });
  // message with the SCHIZORA image on top; falls back to text + large image preview if the caption is too long
  const replyImg = async (t, img, kb) => {
    const base = { chat_id: chat, parse_mode: 'HTML', reply_markup: kb, reply_to_message_id: priv ? undefined : m.message_id, allow_sending_without_reply: true };
    if (plainLen(t) <= 1000) {
      const r = await tg(T, 'sendPhoto', { ...base, photo: img, caption: t });
      if (r && r.ok) return r;
    }
    return tg(T, 'sendMessage', { ...base, text: t, link_preview_options: { url: img, prefer_large_media: true, show_above_text: true } });
  };

  try {
    if (cmd === 'start' || cmd === 'help') await replyImg(HELP, IMG('banner'), buttons(null));
    else if (cmd === 'szr') await reply(SZR, buttons(null));
    else if (cmd === 'launch') await reply('🚀 <b>Launch your own token</b>\nToken + PancakeSwap pool + locked liquidity in one transaction. Optional burn, tax and holder rewards. Pair with $SZR for half the fee.', buttons(null));
    // in groups a message that is just a contract address also triggers a check (like other scanner bots)
    else if (cmd === 'check' || (addr && !cmd && (priv || /^\s*0x[0-9a-fA-F]{40}\s*$/.test(text)))) {
      if (!addr) await reply('Send it like this:\n<code>/check 0x…token address</code>');
      else {
        await tg(T, 'sendChatAction', { chat_id: chat, action: 'typing' });
        const r = await report(addr);
        await replyImg(r.text, IMG(r.level), buttons(addr, r));
        await count(chat);
      }
    } else if (priv && !cmd) {
      await reply('Paste a BNB Chain token address (0x…) and I will check it.', buttons(null));
    }
  } catch (e) {
    try { await reply('The check could not be completed right now. Try again in a minute.'); } catch (_) {}
  }
  return res.status(200).end();
};
