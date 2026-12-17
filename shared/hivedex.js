const HIVEDEX_ID = 'hivedex';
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

async function getMarkets(opts) {
    return rpcGet('/v1/markets', opts);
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
function chunkTransferMany({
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
            throw new Error(`HiveDEX token.transfer_many rejects to="null" at index ${idx}; use burnToken instead`);
        }
        const rawAmount = validatePositiveRaw(isRaw ? amt : toRawAmount(amt, prec), `recipients[${idx}].amount`);
        return [to, rawAmount];
    });

    const buildPayload = (chunk) => {
        const p = { op: 'token.transfer_many', symbol, recipients: chunk };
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
    getMarkets,
    getEvents,
    fetchEventsSince,
    broadcastOp,
    issueToken,
    transferToken,
    chunkTransferMany,
    transferManyToken,
    burnToken,
    createSellOrder,
    startHiveDexEventPoller,
};
