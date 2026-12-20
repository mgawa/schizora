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
const usd = v => v == null || !isFinite(v) ? '—' : '$' + (v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : v >= 1 ? v.toFixed(2) : v.toPrecision(3));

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
async function schizoraLaunched(a) {
  const data = '0x5c097e9c' + a.toLowerCase().replace('0x', '').padStart(64, '0');
  for (const lp of SCHIZORA_LOCKERS) {
    try { const r = await rpc('eth_call', [{ to: lp, data }, 'latest']); if (r && BigInt(r) > 0n) return true; } catch (e) {}
  }
  return false;
}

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
  const viaSchizora = sl.status === 'fulfilled' && sl.value === true;
  const g = gp.status === 'fulfilled' ? (gp.value?.result || {})[a] : null;
  const pairs = dx.status === 'fulfilled' ? (dx.value?.pairs || []).filter(p => p.chainId === 'bsc') : [];
  const p = pairs.sort((x, y) => (y.liquidity?.usd || 0) - (x.liquidity?.usd || 0))[0] || null;

  const name = g?.token_name || p?.baseToken?.name || 'Unknown token';
  const sym = g?.token_symbol || p?.baseToken?.symbol || '?';
  const red = [], warn = [], ok = [];

  if (!g) {
    warn.push('Security data is not available yet (very new or not a token).');
    if (viaSchizora) ok.push('Launched on SCHIZORA, LP locked in contract');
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
    if (viaSchizora) ok.push('Launched on SCHIZORA, LP locked in contract');
    else if (lps.length) {
      let locked = 0;
      for (const h of lps) {
        const ad = (h.address || '').toLowerCase();
        if (h.is_locked === 1 || h.is_locked === '1' || DEAD.includes(ad) || SCHIZORA_LOCKERS.includes(ad) || LOCK_TAGS.test(h.tag || '')) locked += Number(h.percent || 0);
      }
      locked = Math.min(1, locked);
      if (locked < 0.5) red.push('Liquidity locked only ' + pct(locked));
      else if (locked < 0.9) warn.push('Liquidity locked ' + pct(locked));
      else ok.push('LP locked ' + pct(locked));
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

  const liq = p?.liquidity?.usd ?? null;
  if (p && liq != null && liq < 5000) warn.push('Low liquidity (' + usd(liq) + ')');
  if (p?.pairCreatedAt && Date.now() - p.pairCreatedAt < 864e5) warn.push('Pool is less than 1 day old');
  if (!p) warn.push('No PancakeSwap pool found');

  const level = red.length ? 'risk' : warn.length >= 2 ? 'warn' : 'ok';
  const verdict = level === 'risk' ? '🔴 <b>HIGH RISK</b>' : level === 'warn' ? '🟡 <b>CAUTION</b>' : '🟢 <b>NO MAJOR RED FLAGS</b>';
  const lines = [];
  lines.push('🧠 <b>SCHIZORA Token Check</b>');
  lines.push(`<b>${esc(name)}</b> (${esc(sym)})`);
  lines.push(`<code>${addr}</code>`);
  lines.push('');
  lines.push(verdict);
  if (p) {
    const ch = p.priceChange?.h24;
    lines.push(`💰 Price ${usd(Number(p.priceUsd))}${ch != null ? ' · 24h ' + (ch > 0 ? '+' : '') + Number(ch).toFixed(1) + '%' : ''}`);
    lines.push(`💧 Liquidity ${usd(liq)} · Vol 24h ${usd(p.volume?.h24)}`);
    const dexName = { pancakeswap: 'PancakeSwap', uniswap: 'Uniswap', biswap: 'Biswap', thena: 'Thena', apeswap: 'ApeSwap', babyswap: 'BabySwap', mdex: 'MDEX', fourmeme: 'four.meme' }[p.dexId] || p.dexId || 'DEX';
    const ver = (p.labels || []).filter(x => /^v\d/i.test(x)).join(' ');
    const qs = p.quoteToken?.symbol ? ' · pair ' + esc(p.baseToken?.symbol || sym) + '/' + esc(p.quoteToken.symbol) : '';
    lines.push(`🔁 Trade on ${esc(dexName)}${ver ? ' ' + esc(ver) : ''}${qs}`);
  }
  if (g) {
    const buy = num(g.buy_tax), sell = num(g.sell_tax);
    lines.push(`🧾 Tax buy ${buy == null ? '?' : pct(buy)} / sell ${sell == null ? '?' : pct(sell)} · 👥 ${Number(g.holder_count || 0).toLocaleString('en-US')} holders`);
  }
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
    else if (cmd === 'check' || (priv && addr && !cmd)) {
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
