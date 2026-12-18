const ctx = require('../context');
const { issueToken, fromRawAmount } = require('../../../shared/hivedex');
const { logError } = require('../../../shared/error-logger');

// Boss-fight FLUX is burned to `null`, so it can't be sent back: a refund re-issues the same amount
// from the FLUX issuer (terracore) with token.issue — the primitive salvage already uses to pay FLUX
// (nft/lib/economy.js mintFLUX).
//
// At most one refund per HiveDEX op: the `flux-refunds` doc keyed on dedupKey (`${tx_id}-${op_index}`)
// is claimed before broadcasting, so a replayed event never refunds twice. A failed broadcast is left
// as status 'failed' for an operator to settle by hand rather than retried automatically.
async function refundFlux(username, rawAmount, reason, dedupKey) {
    let raw;
    try {
        raw = BigInt(String(rawAmount));
    } catch (err) {
        logError('HE_FLUX_REFUND_FAIL', err, { fn: 'refundFlux', username, service: 'HE' });
        return false;
    }
    if (!username || !dedupKey || raw <= 0n) return false;

    const amount = fromRawAmount(raw.toString(), 8);
    const col = ctx.db.collection('flux-refunds');
    const claim = await col.updateOne(
        { dedupKey },
        { $setOnInsert: { dedupKey, username, amount: parseFloat(amount), rawAmount: raw.toString(), reason, status: 'pending', time: Date.now() } },
        { upsert: true }
    );
    if (claim.upsertedCount !== 1) {
        console.warn(`[HiveDEX] FLUX refund already recorded, skipping: key=${dedupKey} user=${username}`);
        return false;
    }

    try {
        const result = await issueToken({
            wif: ctx.wif,
            account: 'terracore',
            symbol: 'FLUX',
            to: username,
            amount: raw.toString(),
            isRaw: true,
            memo: 'terracore_boss_refund',
        });
        await col.updateOne({ dedupKey }, { $set: { status: 'sent', trxId: (result && result.id) || null, sentAt: Date.now() } });
        console.log(`[HiveDEX] FLUX refund: ${amount} FLUX -> ${username} (${reason}) key=${dedupKey}`);
        return true;
    } catch (err) {
        await col.updateOne({ dedupKey }, { $set: { status: 'failed', error: err.message } });
        logError('HE_FLUX_REFUND_FAIL', err, { fn: 'refundFlux', username, service: 'HE' });
        return false;
    }
}

module.exports = { refundFlux };
