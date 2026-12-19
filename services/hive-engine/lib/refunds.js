const ctx = require('../context');
const { issueToken, fromRawAmount } = require('../../../shared/hivedex');
const { logError } = require('../../../shared/error-logger');

// Tokens paid for an action are burned to `null`, so they can't be sent back: a refund re-issues the
// same amount from the issuer (terracore) with token.issue — the primitive salvage already uses to
// pay FLUX (nft/lib/economy.js mintFLUX).
//
// At most one refund per HiveDEX op: the refund doc keyed on dedupKey (`${tx_id}-${op_index}`) is
// claimed before broadcasting, so a replayed event never refunds twice. A failed broadcast is left
// as status 'failed' for an operator to settle by hand rather than retried automatically.
// One account gets at most MAX_REFUNDS_PER_DAY automatic refunds; more are recorded as 'held'.
const MAX_REFUNDS_PER_DAY = 20;
const REFUND_COLLECTIONS = { FLUX: 'flux-refunds', SCRAP: 'scrap-refunds' };

async function refundBurn(symbol, username, rawAmount, reason, dedupKey) {
    let raw;
    try {
        raw = BigInt(String(rawAmount));
    } catch (err) {
        logError('HE_FLUX_REFUND_FAIL', err, { fn: 'refundBurn', username, service: 'HE' });
        return false;
    }
    if (!username || !dedupKey || raw <= 0n) return false;

    const amount = fromRawAmount(raw.toString(), 8);
    const col = ctx.db.collection(REFUND_COLLECTIONS[symbol]);
    let status;
    try {
        const recent = await col.countDocuments({ username, time: { $gt: Date.now() - 86400000 }, status: { $ne: 'held' } });
        status = recent >= MAX_REFUNDS_PER_DAY ? 'held' : 'pending';
        const claim = await col.updateOne(
            { dedupKey },
            { $setOnInsert: { dedupKey, username, amount: parseFloat(amount), rawAmount: raw.toString(), reason, status, time: Date.now() } },
            { upsert: true }
        );
        if (claim.upsertedCount !== 1) {
            console.warn(`[HiveDEX] ${symbol} refund already recorded, skipping: key=${dedupKey} user=${username}`);
            return false;
        }
    } catch (err) {
        // Nothing was sent. The event is already marked as handled, so this is not retried: an operator
        // settles it from the log.
        logError('HE_FLUX_REFUND_FAIL', new Error(`${amount} ${symbol} refund to ${username} (key ${dedupKey}) not recorded: ${err.message}`), { fn: 'refundBurn', username, service: 'HE' });
        return false;
    }
    if (status === 'held') {
        logError('HE_REFUND_HELD', new Error(`${username} passed ${MAX_REFUNDS_PER_DAY} ${symbol} refunds in 24h; ${amount} ${symbol} held for review`), { fn: 'refundBurn', username, service: 'HE' });
        return false;
    }

    try {
        const result = await issueToken({
            wif: ctx.wif,
            account: 'terracore',
            symbol,
            to: username,
            amount: raw.toString(),
            isRaw: true,
            memo: symbol === 'FLUX' ? 'terracore_boss_refund' : 'terracore_refund',
        });
        await col.updateOne({ dedupKey }, { $set: { status: 'sent', trxId: (result && result.id) || null, sentAt: Date.now() } });
        console.log(`[HiveDEX] ${symbol} refund: ${amount} ${symbol} -> ${username} (${reason}) key=${dedupKey}`);
        return true;
    } catch (err) {
        await col.updateOne({ dedupKey }, { $set: { status: 'failed', error: err.message } });
        logError('HE_FLUX_REFUND_FAIL', err, { fn: 'refundBurn', username, service: 'HE' });
        return false;
    }
}

const refundFlux = (username, rawAmount, reason, dedupKey) => refundBurn('FLUX', username, rawAmount, reason, dedupKey);
const refundScrap = (username, rawAmount, reason, dedupKey) => refundBurn('SCRAP', username, rawAmount, reason, dedupKey);

module.exports = { refundFlux, refundScrap };
