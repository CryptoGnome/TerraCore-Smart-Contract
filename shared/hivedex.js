const HIVEDEX_ID = 'hivedex';
const CLAIM_FEE_ACCOUNT = 'hive-swap-fees';
const MIN_ORDER_FILL_HIVE_RAW = 100n; // 0.100 HIVE consensus minimum
const DEFAULT_RPC_URLS = [
    'https://rpc.hive-swap.com',
    'https://hiveswap.hashscore.fun',
];
const TOKEN_PRECISION = {
    SCRAP: 8,
    FLUX: 8,
    HIVE: 3,
};
const MAX_TRANSFER_MANY_RECIPIENTS = 200;
const MAX_CUSTOM_JSON_BYTES = 8192;

function getRpcUrls() {
    const urls = [];
    const envUrl = process.env.HIVEDEX_RPC_URL && process.env.HIVEDEX_RPC_URL.trim();
    if (envUrl) urls.push(envUrl.replace(/\/+$/, ''));
    for (const url of DEFAULT_RPC_URLS) {
        const clean = url.replace(/\/+$/, '');
        if (!urls.includes(clean)) urls.push(clean);
    }
    return urls;
}

// ─── Exact BigInt Amount Helpers ──────────────────────────────────────────────

function expandScientific(str) {
    const match = /^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(str);
    if (!match) return str;
    const sign = match[1];
    const intPart = match[2];
    const fracPart = match[3] || '';
    const exp = parseInt(match[4], 10);
    const digits = intPart + fracPart;
    const decimalPos = intPart.length + exp;

    if (decimalPos <= 0) {
        return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
    }
    if (decimalPos >= digits.length) {
        return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
    }
    return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Convert a human-readable decimal amount (string, number, or BigInt) into a
 * canonical base-10 raw integer string at the given precision (default 8).
 * Uses string/BigInt parsing so large numbers (e.g. "136979742.39612448") never
 * lose precision. Rounds half-up if extra fractional digits are provided.
 */
function toRawAmount(whole, precision = 8) {
    if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
        throw new RangeError(`Invalid precision: ${precision}`);
    }
    if (whole === null || whole === undefined || typeof whole === 'boolean') {
        throw new TypeError(`Invalid amount: ${whole}`);
    }

    if (typeof whole === 'bigint') {
        if (whole < 0n) throw new RangeError(`Negative amount not allowed: ${whole}`);
        return (whole * (10n ** BigInt(precision))).toString();
    }

    let str;
    if (typeof whole === 'number') {
        if (!Number.isFinite(whole)) throw new RangeError(`Non-finite amount: ${whole}`);
        if (whole < 0) throw new RangeError(`Negative amount not allowed: ${whole}`);
        // Avoid IEEE-754 float noise (e.g. 0.1 + 0.2 = 0.30000000000000004) for normal numbers.
        str = Math.abs(whole) < 1e20 ? whole.toFixed(precision) : String(whole);
    } else if (typeof whole === 'string') {
        str = whole.trim();
        if (!str) throw new RangeError('Empty amount string');
    } else {
        throw new TypeError(`Unsupported amount type: ${typeof whole}`);
    }

    str = expandScientific(str);
    if (str.startsWith('-')) {
        throw new RangeError(`Negative amount not allowed: ${whole}`);
    }
    if (str.startsWith('+')) {
        str = str.slice(1);
    }

    const match = /^(\d*)(?:\.(\d*))?$/.exec(str);
    if (!match || (match[1] === '' && (!match[2] || match[2] === ''))) {
        throw new RangeError(`Invalid decimal amount: "${whole}"`);
    }

    const intPart = match[1] || '0';
    const fracPart = match[2] || '';

    let raw;
    if (fracPart.length <= precision) {
        const paddedFrac = fracPart.padEnd(precision, '0');
        raw = BigInt(intPart + paddedFrac);
    } else {
        const keptFrac = fracPart.slice(0, precision);
        const nextDigit = fracPart.charCodeAt(precision) - 48;
        raw = BigInt(intPart + keptFrac) + (nextDigit >= 5 ? 1n : 0n);
    }

    return raw.toString();
}

/**
 * Convert a canonical base-10 raw integer string (or BigInt) into an exact
 * decimal string at the given precision (default 8), trimming trailing zeros.
 */
function fromRawAmount(rawStr, precision = 8) {
    if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
        throw new RangeError(`Invalid precision: ${precision}`);
    }
    if (rawStr === null || rawStr === undefined || rawStr === '') {
        return '0';
    }

    let raw;
    if (typeof rawStr === 'bigint') {
        raw = rawStr;
    } else if (typeof rawStr === 'number') {
        if (!Number.isInteger(rawStr) || !Number.isSafeInteger(rawStr)) {
            throw new RangeError(`Raw amount number must be a safe integer: ${rawStr}`);
        }
        raw = BigInt(rawStr);
    } else if (typeof rawStr === 'string') {
        const trimmed = rawStr.trim();
        if (!/^\d+$/.test(trimmed)) {
            throw new RangeError(`Invalid raw amount string: "${rawStr}"`);
        }
        raw = BigInt(trimmed);
    } else {
        throw new TypeError(`Unsupported raw amount type: ${typeof rawStr}`);
    }

    if (raw < 0n) throw new RangeError(`Negative raw amount not allowed: ${rawStr}`);
    if (precision === 0) return raw.toString();

    const scale = 10n ** BigInt(precision);
    const intPart = raw / scale;
    const fracPart = (raw % scale).toString().padStart(precision, '0').replace(/0+$/, '');
    return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart.toString();
}

function validatePositiveRaw(rawStr, label = 'amount') {
    const str = typeof rawStr === 'bigint' ? rawStr.toString() : String(rawStr).trim();
    if (!/^\d+$/.test(str)) {
        throw new RangeError(`Invalid canonical raw ${label}: "${rawStr}"`);
    }
    const val = BigInt(str);
    if (val <= 0n) {
        throw new RangeError(`Raw ${label} must be > 0, got "${str}"`);
    }
    return val.toString();
}

// ─── HTTP Read Helpers (with RPC Failover) ────────────────────────────────────

async function rpcGet(endpointPath, { timeoutMs = 8000 } = {}) {
    const urls = getRpcUrls();
    const errors = [];

    for (const baseUrl of urls) {
        const url = `${baseUrl}${endpointPath}`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: controller.signal,
            });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const data = await res.json();
            if (!data || data.ok === false) {
                throw new Error(data?.error || 'RPC returned ok=false');
            }
            return data;
        } catch (err) {
            errors.push(`${baseUrl}: ${err.message}`);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    throw new Error(`HiveDEX RPC GET ${endpointPath} failed on all nodes (${errors.join('; ')})`);
}

async function getStatus(opts) {
    return rpcGet('/v1/status', opts);
}

async function getBalances(account, opts) {
    if (!account || typeof account !== 'string') {
        throw new TypeError('account must be a non-empty string');
    }
    return rpcGet(`/v1/balances/${encodeURIComponent(account)}`, opts);
}

async function getBalanceRaw(account, symbol, opts) {
    const data = await getBalances(account, opts);
    return data?.balances?.[symbol] || '0';
}

async function getBalance(account, symbol, precision, opts) {
    const prec = precision ?? TOKEN_PRECISION[symbol] ?? 8;
    const raw = await getBalanceRaw(account, symbol, opts);
    return parseFloat(fromRawAmount(raw, prec));
}

async function getStakeRaw(account, symbol, opts) {
    const data = await getBalances(account, opts);
    return data?.staked?.[symbol] || '0';
}

async function getStake(account, symbol, precision, opts) {
    const prec = precision ?? TOKEN_PRECISION[symbol] ?? 8;
    const raw = await getStakeRaw(account, symbol, opts);
    return parseFloat(fromRawAmount(raw, prec));
}

async function getMarkets(opts) {
    return rpcGet('/v1/markets', opts);
}

async function getMarketCandles(symbol, { interval = '1h', limit = 24 } = {}, opts) {
    if (!symbol || typeof symbol !== 'string') {
        throw new TypeError('symbol must be a non-empty string');
    }
    const qs = new URLSearchParams({ interval: String(interval), limit: String(limit) });
    return rpcGet(`/v1/markets/${encodeURIComponent(symbol.toUpperCase())}/candles?${qs.toString()}`, opts);
}

/**
 * Compute volume-weighted average price (in HIVE per 1 whole token) across HiveDEX
 * candles within `windowMs` (default 24h). Returns `null` if total HIVE volume is
 * below `minHiveRaw` (default 1000n = 1.000 HIVE) so low-volume dust trades cannot
 * skew the oracle.
 */
function computeCandleVwap(candles, {
    nowMs = Date.now(),
    windowMs = 24 * 60 * 60 * 1000,
    minHiveRaw = 1000n,
    tokenPrecision = 8,
} = {}) {
    if (!Array.isArray(candles) || candles.length === 0) return null;
    const cutoff = nowMs - windowMs;
    let hiveRaw = 0n;
    let tokenRaw = 0n;

    for (const c of candles) {
        if (!c || !c.timestamp) continue;
        const tsStr = String(c.timestamp);
        const ts = Date.parse(tsStr.endsWith('Z') ? tsStr : `${tsStr}Z`);
        if (!Number.isFinite(ts) || ts < cutoff) continue;
        try {
            const h = BigInt(c.volume_hive || '0');
            const t = BigInt(c.volume_token || '0');
            if (h > 0n && t > 0n) {
                hiveRaw += h;
                tokenRaw += t;
            }
        } catch {}
    }

    if (hiveRaw < minHiveRaw || tokenRaw <= 0n) return null;
    const price = (Number(hiveRaw) / 1e3) / (Number(tokenRaw) / (10 ** tokenPrecision));
    return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Prefer 24h candle VWAP (>= 1.000 HIVE volume) to neutralize 0.100 HIVE wash-trade
 * nudges on `last_price_hive`; fall back cleanly to `last_price_hive || best_ask_hive`
 * on quiet days or transient candle-endpoint errors.
 */
async function getOracleMarketPrice(symbol, marketFallback, {
    nowMs = Date.now(),
    windowMs = 24 * 60 * 60 * 1000,
    minHiveRaw = 1000n,
    _getMarketCandles = getMarketCandles,
} = {}) {
    const sym = String(symbol).toUpperCase();
    const tokenPrecision = TOKEN_PRECISION[sym] ?? 8;
    try {
        const data = await _getMarketCandles(sym, { interval: '1h', limit: 24 });
        const vwap = computeCandleVwap(data?.candles, { nowMs, windowMs, minHiveRaw, tokenPrecision });
        if (vwap !== null) return { price: vwap, source: 'vwap_24h' };
    } catch {}

    const last = marketFallback ? Number(marketFallback.last_price_hive) : NaN;
    if (Number.isFinite(last) && last > 0) return { price: last, source: 'last_price' };
    const ask = marketFallback ? Number(marketFallback.best_ask_hive) : NaN;
    if (Number.isFinite(ask) && ask > 0) return { price: ask, source: 'best_ask' };
    return { price: null, source: 'none' };
}

async function getOpenOrders(token, limit = 100, opts) {
    const qs = new URLSearchParams({ status: 'open', limit: String(limit) });
    if (token) qs.set('token', String(token).toUpperCase());
    return rpcGet(`/v1/orders?${qs.toString()}`, opts);
}

// ─── Zero-Custody Order Book Sweep (Buy Token with Native L1 HIVE) ────────────

/**
 * Consensus claim-lock fee: max(0.001 HIVE, ceil(hive_amount * 10 / 10_000)) (0.10%).
 * Inputs and output are raw milli-HIVE BigInts (precision 3).
 */
function computeClaimLockFeeRaw(hiveAmountRaw) {
    const amt = typeof hiveAmountRaw === 'bigint' ? hiveAmountRaw : BigInt(hiveAmountRaw);
    if (amt <= 0n) throw new RangeError('hiveAmountRaw must be > 0');
    const fee = (amt * 10n + 9999n) / 10000n;
    return fee < 1n ? 1n : fee;
}

/**
 * Plans a cheapest-first sweep across open HiveDEX sell orders.
 * - Excludes self-orders (`seller === buyer`) and asks above `maxUnitPriceHive` (slippage guard).
 * - Accounts for the 0.10% claim lock fee so total HIVE spent (fills + lock fees) <= `maxHiveRaw`.
 */
function planOrderBookSweep(orders, maxHiveRaw, {
    buyer = '',
    tokenPrecision = 8,
    maxUnitPriceHive = null,
    maxOrders = 10,
} = {}) {
    const budgetRaw = typeof maxHiveRaw === 'bigint' ? maxHiveRaw : BigInt(maxHiveRaw);
    const scale = 10 ** tokenPrecision;
    const eligible = [];

    for (const o of orders || []) {
        if (!o || o.status !== 'open') continue;
        if (buyer && o.seller === buyer) continue;

        const avail = BigInt(o.sell_available || '0');
        const sellTot = BigInt(o.sell_total || '0');
        const wantTot = BigInt(o.want_hive || '0');
        if (avail <= 0n || sellTot <= 0n || wantTot <= 0n) continue;

        const unitPriceHive = (Number(wantTot) / 1000) / (Number(sellTot) / scale);
        if (!Number.isFinite(unitPriceHive) || unitPriceHive <= 0) continue;
        if (Number.isFinite(maxUnitPriceHive) && maxUnitPriceHive > 0 && unitPriceHive > maxUnitPriceHive) {
            continue;
        }

        const maxRem = avail >= sellTot ? wantTot : (avail * wantTot) / sellTot;
        if (maxRem < MIN_ORDER_FILL_HIVE_RAW) continue;

        const rawMin = BigInt(o.min_fill_hive || '100');
        const minFill = rawMin > maxRem ? maxRem : (rawMin < MIN_ORDER_FILL_HIVE_RAW ? MIN_ORDER_FILL_HIVE_RAW : rawMin);

        eligible.push({
            orderId: Number(o.order_id),
            seller: o.seller,
            unitPriceHive,
            maxRem,
            minFill,
        });
    }

    // Sort cheapest asks first (tie-break by orderId ascending)
    eligible.sort((a, b) => (a.unitPriceHive - b.unitPriceHive) || (a.orderId - b.orderId));

    const legs = [];
    let remainingBudget = budgetRaw;

    for (const entry of eligible) {
        if (legs.length >= maxOrders) break;
        if (remainingBudget < entry.minFill + computeClaimLockFeeRaw(entry.minFill)) continue;

        let take = entry.maxRem;
        if (take + computeClaimLockFeeRaw(take) > remainingBudget) {
            take = (remainingBudget * 10000n) / 10010n;
            while (take > 0n && take + computeClaimLockFeeRaw(take) > remainingBudget) {
                take -= 1n;
            }
        }
        if (take < entry.minFill) continue;

        const lockFeeRaw = computeClaimLockFeeRaw(take);
        legs.push({
            orderId: entry.orderId,
            seller: entry.seller,
            hiveRaw: take,
            lockFeeRaw,
            unitPriceHive: entry.unitPriceHive,
        });
        remainingBudget -= (take + lockFeeRaw);
    }

    const totalFillHiveRaw = legs.reduce((s, l) => s + l.hiveRaw, 0n);
    const totalLockFeeRaw = legs.reduce((s, l) => s + l.lockFeeRaw, 0n);
    return {
        legs,
        totalFillHiveRaw,
        totalLockFeeRaw,
        totalSpentHiveRaw: totalFillHiveRaw + totalLockFeeRaw,
    };
}

function broadcastOperations(hive, wif, operations) {
    return new Promise((resolve, reject) => {
        hive.broadcast.send({ operations, extensions: [] }, { active: wif }, (err, res) => {
            if (err) reject(err);
            else resolve(res);
        });
    });
}

function formatHiveRaw(rawMilli) {
    const val = typeof rawMilli === 'bigint' ? rawMilli : BigInt(rawMilli);
    const whole = val / 1000n;
    const frac = (val % 1000n).toString().padStart(3, '0');
    return `${whole}.${frac} HIVE`;
}

/**
 * Executes a 2-step zero-custody HiveDEX order-book sweep:
 *   1. Batches all `hivedex:claim:<order_id>:<hive_raw>` lock transfers to @hive-swap-fees in 1 L1 tx.
 *   2. Waits for HiveDEX LIB `order.claimed` events for that tx_id to obtain exact `claim_id`s.
 *   3. Batches all `hivedex:fill:<claim_id>` native L1 HIVE transfers directly to sellers in 1 L1 tx.
 */
async function sweepOrderBook({
    hive,
    wif,
    buyer,
    token,
    maxHiveAmount,
    maxUnitPriceHive = null,
    maxOrders = 10,
    waitTimeoutMs = 150000,
    pollIntervalMs = 3000,
    _getOpenOrders = getOpenOrders,
    _getEvents = getEvents,
    _broadcast = broadcastOperations,
}) {
    const sym = String(token).toUpperCase();
    const maxHiveRaw = BigInt(toRawAmount(maxHiveAmount, 3));
    if (maxHiveRaw < MIN_ORDER_FILL_HIVE_RAW + 1n) {
        return { filled: false, reason: 'below_min_trade', spentHive: 0, fillHive: 0, lockFeeHive: 0, fills: [] };
    }

    const ordersResp = await _getOpenOrders(sym, 100);
    const plan = planOrderBookSweep(ordersResp.orders || [], maxHiveRaw, {
        buyer,
        tokenPrecision: TOKEN_PRECISION[sym] ?? 8,
        maxUnitPriceHive,
        maxOrders,
    });

    if (plan.legs.length === 0) {
        return { filled: false, reason: 'no_eligible_orders', spentHive: 0, fillHive: 0, lockFeeHive: 0, fills: [] };
    }

    const claimOps = plan.legs.map((leg) => [
        'transfer',
        {
            from: buyer,
            to: CLAIM_FEE_ACCOUNT,
            amount: formatHiveRaw(leg.lockFeeRaw),
            memo: `hivedex:claim:${leg.orderId}:${leg.hiveRaw.toString()}`,
        },
    ]);
    const claimRes = await _broadcast(hive, wif, claimOps);
    const claimTxId = claimRes && (claimRes.id || claimRes.tx_id);
    if (!claimTxId) {
        throw new Error('HiveDEX claim broadcast returned no tx_id');
    }

    const deadline = Date.now() + waitTimeoutMs;
    let claimedEvents = [];
    while (Date.now() < deadline) {
        try {
            const evResp = await _getEvents({ tx_id: claimTxId, kind: 'order.claimed', limit: 50 });
            if (Array.isArray(evResp.events) && evResp.events.length > 0) {
                claimedEvents = evResp.events;
                break;
            }
        } catch {}
        await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (claimedEvents.length === 0) {
        throw new Error(`Timed out waiting for HiveDEX order.claimed events for tx ${claimTxId}`);
    }

    const legByOrderId = new Map(plan.legs.map((l) => [l.orderId, l]));
    const fillOps = [];
    const fills = [];
    let actualFillRaw = 0n;

    for (const ev of claimedEvents) {
        const d = ev.details || {};
        const orderId = Number(d.order_id);
        const claimId = Number(d.claim_id);
        const expectedHiveRaw = BigInt(d.expected_hive || '0');
        const leg = legByOrderId.get(orderId);
        if (!leg || !Number.isInteger(claimId) || claimId <= 0 || expectedHiveRaw <= 0n) continue;
        // The amount comes from the indexer's event. Pay at most the leg that was planned from the
        // budget, and each planned leg once, so a wrong or forged event can't drain the account.
        if (expectedHiveRaw > leg.hiveRaw) {
            console.warn(`[HiveDEX] claim ${claimId} expects ${expectedHiveRaw} raw HIVE, planned ${leg.hiveRaw} for order ${orderId} — not filling`);
            continue;
        }
        legByOrderId.delete(orderId);
        const seller = leg.seller;

        fillOps.push([
            'transfer',
            {
                from: buyer,
                to: seller,
                amount: formatHiveRaw(expectedHiveRaw),
                memo: `hivedex:fill:${claimId}`,
            },
        ]);
        actualFillRaw += expectedHiveRaw;
        fills.push({ orderId, claimId, seller, hive: Number(expectedHiveRaw) / 1000, tokenAmountRaw: d.token_amount });
    }

    if (fillOps.length === 0) {
        return { filled: false, reason: 'claims_unmatched', claimTxId, spentHive: Number(plan.totalLockFeeRaw) / 1000, fillHive: 0, lockFeeHive: Number(plan.totalLockFeeRaw) / 1000, fills: [] };
    }

    const fillRes = await _broadcast(hive, wif, fillOps);
    const fillTxId = fillRes && (fillRes.id || fillRes.tx_id);

    return {
        filled: true,
        claimTxId,
        fillTxId,
        fillHive: Number(actualFillRaw) / 1000,
        lockFeeHive: Number(plan.totalLockFeeRaw) / 1000,
        spentHive: Number(actualFillRaw + plan.totalLockFeeRaw) / 1000,
        fills,
    };
}

async function getEvents(params = {}, opts) {
    const qs = new URLSearchParams();
    for (const [key, val] of Object.entries(params)) {
        if (val !== undefined && val !== null && val !== '') {
            qs.set(key, String(val));
        }
    }
    const query = qs.toString();
    return rpcGet(`/v1/events${query ? '?' + query : ''}`, opts);
}

/**
 * Walk `/v1/events` backwards from head until `event_id <= lastEventId` and
 * return all events with `event_id > lastEventId` sorted ascending by `event_id`.
 */
async function fetchEventsSince(lastEventId, { pageSize = 200, maxPages = 100, timeoutMs = 8000 } = {}) {
    const seen = new Map();
    let beforeEventId = undefined;

    for (let page = 0; page < maxPages; page++) {
        const params = { limit: pageSize };
        if (beforeEventId !== undefined) params.before_event_id = beforeEventId;

        const data = await getEvents(params, { timeoutMs });
        const events = Array.isArray(data.events) ? data.events : [];
        if (events.length === 0) break;

        let minId = Infinity;
        let hitBoundary = false;

        for (const ev of events) {
            if (typeof ev.event_id !== 'number') continue;
            if (ev.event_id < minId) minId = ev.event_id;
            if (ev.event_id <= lastEventId) {
                hitBoundary = true;
            } else if (!seen.has(ev.event_id)) {
                seen.set(ev.event_id, ev);
            }
        }

        if (hitBoundary || events.length < pageSize || !Number.isFinite(minId)) {
            break;
        }
        if (beforeEventId !== undefined && minId >= beforeEventId) {
            break;
        }
        beforeEventId = minId;
    }

    return Array.from(seen.values()).sort((a, b) => a.event_id - b.event_id);
}

// ─── Event Verification Against Hive L1 ──────────────────────────────────────

// HiveDEX events come from an indexer node. Before a payment event is acted on, it is matched to the
// custom_json the player actually signed on Hive L1, so an indexer cannot invent a burn or transfer
// (or change its account, amount or memo). `block` is the L1 block from getBlock(ev.block_num).
// Returns { ok: true, blockId } or { ok: false, reason }.
const EVENT_KIND_OPS = {
    'token.burned': ['token.burn'],
    'token.transferred': ['token.transfer', 'token.transfer_many'],
    'token.staked': ['token.stake'],
};

function sameMemo(a, b) {
    const norm = (m) => (m === undefined || m === null || m === '') ? '' : (typeof m === 'string' ? m : JSON.stringify(m));
    return norm(a) === norm(b);
}

function matchEventToL1Op(ev, block) {
    const fail = (reason) => ({ ok: false, reason });
    const ops = EVENT_KIND_OPS[ev && ev.kind];
    if (!ops) return fail(`unsupported kind ${ev && ev.kind}`);
    if (!block || !Array.isArray(block.transaction_ids) || !block.block_id) return fail('block has no transactions');

    const txIndex = block.transaction_ids.indexOf(ev.tx_id);
    if (txIndex < 0) return fail('transaction not in block');
    const op = block.transactions[txIndex].operations[ev.op_index];
    if (!op || op[0] !== 'custom_json' || op[1].id !== HIVEDEX_ID) return fail('operation is not a hivedex custom_json');
    if (!Array.isArray(op[1].required_auths) || !op[1].required_auths.includes(ev.actor)) return fail('not signed by actor');

    let payload;
    try { payload = JSON.parse(op[1].json); } catch { return fail('unreadable json'); }
    if (!payload || typeof payload !== 'object' || !ops.includes(payload.op)) return fail(`op is ${payload && payload.op}`);

    const d = ev.details || {};
    if (payload.symbol !== d.symbol) return fail('symbol differs');
    if (!sameMemo(payload.memo, d.memo)) return fail('memo differs');
    if (payload.op === 'token.transfer_many') {
        const hit = Array.isArray(payload.recipients) && payload.recipients.some(r => Array.isArray(r) && r[0] === d.to && String(r[1]) === String(d.amount));
        if (!hit) return fail('recipient and amount not in batch');
    } else {
        if (String(payload.amount) !== String(d.amount)) return fail('amount differs');
        if (ev.kind === 'token.transferred' && payload.to !== d.to) return fail('recipient differs');
        if (ev.kind === 'token.staked' && (payload.to || ev.actor) !== (d.to || ev.actor)) return fail('stake recipient differs');
    }
    return { ok: true, blockId: block.block_id };
}

// ─── Hive L1 Broadcast Helpers (`custom_json` id="hivedex", Active Auth) ──────

function broadcastOp({ hive, wif, account = 'terracore', payload }) {
    const h = hive || require('@hiveio/hive-js');
    if (!wif) return Promise.reject(new Error('Missing Active WIF key for HiveDEX broadcast'));
    if (!account) return Promise.reject(new Error('Missing account for HiveDEX broadcast'));

    const json = JSON.stringify(payload);
    const byteLen = Buffer.byteLength(json, 'utf8');
    if (byteLen > MAX_CUSTOM_JSON_BYTES) {
        return Promise.reject(new Error(`HiveDEX payload exceeds ${MAX_CUSTOM_JSON_BYTES} UTF-8 bytes (${byteLen} bytes)`));
    }

    return new Promise((resolve, reject) => {
        h.broadcast.customJson(wif, [account], [], HIVEDEX_ID, json, (err, result) => {
            if (err) reject(err);
            else resolve(result);
        });
    });
}

async function issueToken({ hive, wif, account = 'terracore', symbol, to, amount, memo, precision, isRaw = false }) {
    if (!symbol) throw new TypeError('symbol is required');
    if (!to || typeof to !== 'string') throw new TypeError('to is required');
    const prec = precision ?? TOKEN_PRECISION[symbol] ?? 8;
    const rawAmount = validatePositiveRaw(isRaw ? amount : toRawAmount(amount, prec), 'amount');

    const payload = { op: 'token.issue', symbol, to, amount: rawAmount };
    if (memo !== undefined && memo !== null && memo !== '') {
        payload.memo = String(memo);
    }
    return broadcastOp({ hive, wif, account, payload });
}

async function transferToken({ hive, wif, account = 'terracore', symbol, to, amount, memo, precision, isRaw = false }) {
    if (!symbol) throw new TypeError('symbol is required');
    if (!to || typeof to !== 'string') throw new TypeError('to is required');
    if (to === 'null') {
        throw new Error('HiveDEX token.transfer rejects to="null"; use burnToken instead');
    }
    const prec = precision ?? TOKEN_PRECISION[symbol] ?? 8;
    const rawAmount = validatePositiveRaw(isRaw ? amount : toRawAmount(amount, prec), 'amount');

    const payload = { op: 'token.transfer', symbol, to, amount: rawAmount };
    if (memo !== undefined && memo !== null && memo !== '') {
        payload.memo = String(memo);
    }
    return broadcastOp({ hive, wif, account, payload });
}

/**
 * Split recipients into `token.transfer_many` payload chunks obeying both the
 * HiveDEX 200-recipient cap and the 8192-byte UTF-8 custom_json cap.
 */
function chunkBatchOp({
    op,
    symbol,
    recipients,
    memo,
    precision,
    isRaw = false,
    maxRecipients = MAX_TRANSFER_MANY_RECIPIENTS,
    maxBytes = MAX_CUSTOM_JSON_BYTES,
}) {
    if (!symbol) throw new TypeError('symbol is required');
    if (!Array.isArray(recipients)) throw new TypeError('recipients must be an array');
    if (recipients.length === 0) return [];

    const prec = precision ?? TOKEN_PRECISION[symbol] ?? 8;
    const normalized = recipients.map((entry, idx) => {
        const to = Array.isArray(entry) ? entry[0] : entry?.to;
        const amt = Array.isArray(entry) ? entry[1] : entry?.amount;
        if (!to || typeof to !== 'string') {
            throw new TypeError(`Invalid recipient at index ${idx}: ${to}`);
        }
        if (to === 'null') {
            throw new Error(`HiveDEX ${op} rejects to="null" at index ${idx}; use burnToken instead`);
        }
        const rawAmount = validatePositiveRaw(isRaw ? amt : toRawAmount(amt, prec), `recipients[${idx}].amount`);
        return [to, rawAmount];
    });

    const buildPayload = (chunk) => {
        const p = { op, symbol, recipients: chunk };
        if (memo !== undefined && memo !== null && memo !== '') {
            p.memo = String(memo);
        }
        return p;
    };

    const payloads = [];
    let current = [];

    for (const pair of normalized) {
        const candidate = [...current, pair];
        const candidatePayload = buildPayload(candidate);
        const bytes = Buffer.byteLength(JSON.stringify(candidatePayload), 'utf8');

        if (candidate.length <= maxRecipients && bytes <= maxBytes) {
            current = candidate;
            continue;
        }

        if (current.length > 0) {
            payloads.push(buildPayload(current));
            current = [pair];
            const singleBytes = Buffer.byteLength(JSON.stringify(buildPayload(current)), 'utf8');
            if (singleBytes > maxBytes) {
                throw new Error(`Single recipient payload exceeds ${maxBytes} UTF-8 bytes (${singleBytes} bytes)`);
            }
        } else {
            throw new Error(`Single recipient payload exceeds ${maxBytes} UTF-8 bytes (${bytes} bytes)`);
        }
    }

    if (current.length > 0) {
        payloads.push(buildPayload(current));
    }

    return payloads;
}

function chunkTransferMany(opts) {
    return chunkBatchOp({ ...opts, op: 'token.transfer_many' });
}

function chunkIssueMany(opts) {
    return chunkBatchOp({ ...opts, op: 'token.issue_many' });
}

async function transferManyToken({
    hive,
    wif,
    account = 'terracore',
    symbol,
    recipients,
    memo,
    precision,
    isRaw = false,
    delayMs = 3000,
}) {
    const chunks = chunkTransferMany({ symbol, recipients, memo, precision, isRaw });
    const results = [];
    for (let i = 0; i < chunks.length; i++) {
        const payload = chunks[i];
        const result = await broadcastOp({ hive, wif, account, payload });
        results.push({ payload, result });
        if (i < chunks.length - 1 && delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
    return results;
}

async function issueManyToken({
    hive,
    wif,
    account = 'terracore',
    symbol,
    recipients,
    memo,
    precision,
    isRaw = false,
    delayMs = 3000,
}) {
    const chunks = chunkIssueMany({ symbol, recipients, memo, precision, isRaw });
    const results = [];
    for (let i = 0; i < chunks.length; i++) {
        const payload = chunks[i];
        const result = await broadcastOp({ hive, wif, account, payload });
        results.push({ payload, result });
        if (i < chunks.length - 1 && delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
    return results;
}

async function burnToken({ hive, wif, account = 'terracore', symbol, amount, memo, precision, isRaw = false }) {
    if (!symbol) throw new TypeError('symbol is required');
    const prec = precision ?? TOKEN_PRECISION[symbol] ?? 8;
    const rawAmount = validatePositiveRaw(isRaw ? amount : toRawAmount(amount, prec), 'amount');

    const payload = { op: 'token.burn', symbol, amount: rawAmount };
    if (memo !== undefined && memo !== null && memo !== '') {
        payload.memo = String(memo);
    }
    return broadcastOp({ hive, wif, account, payload });
}

async function createSellOrder({
    hive,
    wif,
    account = 'terracore',
    token,
    sellAmount,
    wantHive,
    minFillHive = '100',
    expiryBlock,
    tokenPrecision,
    hivePrecision = 3,
    isRaw = false,
}) {
    if (!token) throw new TypeError('token is required');
    if (!Number.isInteger(expiryBlock) || expiryBlock <= 0) {
        throw new RangeError(`expiryBlock must be a positive integer, got ${expiryBlock}`);
    }
    const tokPrec = tokenPrecision ?? TOKEN_PRECISION[token] ?? 8;
    const sell_amount = validatePositiveRaw(isRaw ? sellAmount : toRawAmount(sellAmount, tokPrec), 'sell_amount');
    const want_hive = validatePositiveRaw(isRaw ? wantHive : toRawAmount(wantHive, hivePrecision), 'want_hive');
    const min_fill_hive = validatePositiveRaw(minFillHive, 'min_fill_hive');

    const payload = {
        op: 'order.create',
        token,
        sell_amount,
        want_hive,
        min_fill_hive,
        expiry_block: expiryBlock,
    };
    return broadcastOp({ hive, wif, account, payload });
}

async function cancelSellOrder({ hive, wif, account = 'terracore', orderId }) {
    const id = typeof orderId === 'number' ? orderId : Number(orderId);
    if (!Number.isInteger(id) || id <= 0) {
        throw new RangeError(`orderId must be a positive integer, got ${orderId}`);
    }
    return broadcastOp({
        hive,
        wif,
        account,
        payload: { op: 'order.cancel', order_id: id },
    });
}

/**
 * Builds a progressive sell ladder: smaller orders near the spread so price moves
 * up easily, scaling up in both spacing and size as price rises toward maxMarkup.
 * Automatically folds any tiny bottom rung below HiveDEX's 0.100 HIVE minimum
 * into the next rung so 100% of sellTotal is listed with zero overdraw.
 */
function buildProgressiveSellLadder(sellTotal, refPrice, {
    rungs = 15,
    minMarkup = 0.02,
    maxMarkup = 0.50,
    priceCurvePower = 1.35,
    sizeCurvePower = 1.8,
    minOrderHive = 0.100,
    qtyDecimals = 3,
} = {}) {
    const total = Number(sellTotal);
    const ref = Number(refPrice);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(ref) || ref <= 0) {
        return [];
    }
    const n = Math.max(1, Math.min(25, Math.floor(rungs)));
    const qtyScale = 10 ** qtyDecimals;
    // Floor total to qtyDecimals so sum of rungs can never exceed available balance
    const totalUnits = Math.floor(total * qtyScale);
    if (totalUnits <= 0) return [];

    const weights = [];
    let weightSum = 0;
    for (let i = 0; i < n; i++) {
        const w = Math.pow(i + 1, sizeCurvePower);
        weights.push(w);
        weightSum += w;
    }

    const rawRungs = [];
    let allocatedUnits = 0;
    for (let i = 0; i < n; i++) {
        const t = n === 1 ? 0 : i / (n - 1);
        const markup = minMarkup + (maxMarkup - minMarkup) * Math.pow(t, priceCurvePower);
        const unitPrice = ref * (1 + markup);
        const units = i === n - 1
            ? Math.max(0, totalUnits - allocatedUnits)
            : Math.floor((totalUnits * weights[i]) / weightSum);
        allocatedUnits += units;
        rawRungs.push({ index: i + 1, markup, unitPrice, units });
    }

    // Fold any bottom rungs below minOrderHive forward so every emitted order satisfies HiveDEX >= 0.100 HIVE
    const minHiveMilli = BigInt(toRawAmount(minOrderHive, 3));
    const orders = [];
    let carryUnits = 0;

    for (const r of rawRungs) {
        const combinedUnits = r.units + carryUnits;
        if (combinedUnits <= 0) continue;
        const qty = combinedUnits / qtyScale;
        const wantHiveStr = (qty * r.unitPrice).toFixed(3);
        const wantHiveRaw = BigInt(toRawAmount(wantHiveStr, 3));

        if (wantHiveRaw < minHiveMilli) {
            carryUnits = combinedUnits;
            continue;
        }

        orders.push({
            rung: orders.length + 1,
            markup: r.markup,
            unitPrice: r.unitPrice,
            qtyUnits: combinedUnits,
            sellAmount: qty.toFixed(8),
            wantHive: wantHiveStr,
            wantHiveRaw: wantHiveRaw.toString(),
        });
        carryUnits = 0;
    }

    // If trailing dust carried past the last rung, fold into the top emitted rung
    if (carryUnits > 0 && orders.length > 0) {
        const top = orders[orders.length - 1];
        top.qtyUnits += carryUnits;
        const qty = top.qtyUnits / qtyScale;
        const wantHiveStr = (qty * top.unitPrice).toFixed(3);
        top.sellAmount = qty.toFixed(8);
        top.wantHive = wantHiveStr;
        top.wantHiveRaw = toRawAmount(wantHiveStr, 3);
    }

    return orders.map(({ qtyUnits, ...rest }) => rest);
}

// ─── Event Poller ─────────────────────────────────────────────────────────────

function startHiveDexEventPoller({
    db,
    onEvent,
    onHeartbeat,
    onError,
    pollMs = 3000,
    cursorId = 'hivedex_events',
    pageSize = 200,
} = {}) {
    if (!db) throw new TypeError('db is required');
    if (typeof onEvent !== 'function') throw new TypeError('onEvent callback is required');

    const cursors = db.collection('cursors');
    let lastEventId = null;
    let stopped = false;
    let timer = null;
    // A failing event is retried on the next poll instead of being skipped. After MAX_EVENT_ATTEMPTS
    // it is parked in `hivedex-failed-events` for an operator and the cursor moves on, so one bad
    // event cannot hold up everyone else's. Errors marked `retryable` (the event could not be checked
    // yet, e.g. Hive L1 unreachable) are never parked: nothing has been done with the event.
    const MAX_EVENT_ATTEMPTS = 3;
    let failing = { eventId: null, attempts: 0 };

    async function ensureCursor() {
        if (lastEventId !== null) return lastEventId;

        const existing = await cursors.findOne({ _id: cursorId });
        if (existing && typeof existing.lastEventId === 'number') {
            lastEventId = existing.lastEventId;
            console.log(`[HiveDEX] Resuming event poller from cursor ${cursorId}=${lastEventId}`);
            return lastEventId;
        }

        // Fresh startup: seed cursor to current latest event_id so ancient history is never replayed.
        const latest = await getEvents({ limit: 1 });
        const latestId = (Array.isArray(latest.events) && latest.events.length > 0)
            ? latest.events[0].event_id
            : 0;

        await cursors.updateOne(
            { _id: cursorId },
            { $set: { lastEventId: latestId, initializedAt: Date.now(), updatedAt: Date.now() } },
            { upsert: true }
        );
        lastEventId = latestId;
        console.log(`[HiveDEX] Initialized fresh cursor ${cursorId}=${lastEventId} (skipping historical events)`);
        return lastEventId;
    }

    async function poll() {
        if (stopped) return;
        try {
            const cursor = await ensureCursor();
            const newEvents = await fetchEventsSince(cursor, { pageSize });

            // Healthy poll succeeded — refresh heartbeat even when 0 new events arrived.
            if (onHeartbeat) onHeartbeat();

            for (const ev of newEvents) {
                if (stopped) break;
                try {
                    await onEvent(ev);
                } catch (err) {
                    if (err && err.name === 'MongoTopologyClosedError') throw err;
                    if (onError) onError(err, ev);
                    else console.error(`[HiveDEX] Event handler error (event_id=${ev.event_id}):`, err);

                    if (failing.eventId !== ev.event_id) failing = { eventId: ev.event_id, attempts: 0 };
                    failing.attempts++;
                    if ((err && err.retryable) || failing.attempts < MAX_EVENT_ATTEMPTS) break; // same event again next poll
                    await db.collection('hivedex-failed-events').updateOne(
                        { _id: ev.event_id },
                        { $set: { event: ev, error: String((err && err.message) || err), attempts: failing.attempts, time: Date.now() } },
                        { upsert: true }
                    );
                    if (onError) onError(new Error(`event ${ev.event_id} parked in hivedex-failed-events after ${failing.attempts} attempts`), ev);
                }

                lastEventId = ev.event_id;
                await cursors.updateOne(
                    { _id: cursorId },
                    { $set: { lastEventId, lastBlockNum: ev.block_num, updatedAt: Date.now() } },
                    { upsert: true }
                );
                if (onHeartbeat) onHeartbeat();
            }
        } catch (err) {
            if (onError) onError(err, null);
            else console.error('[HiveDEX] Event poll error:', err.message);
        } finally {
            if (!stopped) {
                timer = setTimeout(poll, pollMs);
            }
        }
    }

    poll();

    return {
        stop() {
            stopped = true;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },
        getLastEventId() {
            return lastEventId;
        },
    };
}

module.exports = {
    HIVEDEX_ID,
    CLAIM_FEE_ACCOUNT,
    MIN_ORDER_FILL_HIVE_RAW,
    DEFAULT_RPC_URLS,
    TOKEN_PRECISION,
    MAX_TRANSFER_MANY_RECIPIENTS,
    MAX_CUSTOM_JSON_BYTES,
    getRpcUrls,
    toRawAmount,
    fromRawAmount,
    getStatus,
    getBalances,
    getBalanceRaw,
    getBalance,
    getStakeRaw,
    getStake,
    getMarkets,
    getMarketCandles,
    computeCandleVwap,
    getOracleMarketPrice,
    getOpenOrders,
    getEvents,
    fetchEventsSince,
    matchEventToL1Op,
    computeClaimLockFeeRaw,
    planOrderBookSweep,
    sweepOrderBook,
    broadcastOp,
    issueToken,
    transferToken,
    chunkTransferMany,
    transferManyToken,
    chunkIssueMany,
    issueManyToken,
    burnToken,
    createSellOrder,
    cancelSellOrder,
    buildProgressiveSellLadder,
    startHiveDexEventPoller,
};
