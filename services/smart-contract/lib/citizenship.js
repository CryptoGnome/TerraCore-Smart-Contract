const ctx = require('../context');
const { createPlayer, storeRegistration } = require('./registration');
const { logError } = require('../../../shared/error-logger');

// Citizenship paid on another chain (USDC, USDT, USDG or SOL). The API confirms the payment on its chain and sets the order to `paid`
// (terracore-api lib/citizenship-payments.js); this side creates the player, like a HIVE registration does.
// The hand-over goes through the database, so nothing is missed while this process restarts.

const POLL_MS = 5000;
const REFERRAL_POLL_MS = 60_000;

async function processOrder(order, referrerFee) {
    const orders = ctx.db.collection('citizenship_orders');
    if (!order.username) throw new Error(`order ${order._id} has no username`);

    // The order id on the player tells a repeat of this order (after a crash) from someone who already was a citizen.
    const existing = await ctx.db.collection('players').findOne({ username: order.username });
    if (existing && existing.citizenshipOrder !== order._id) {
        await orders.updateOne({ _id: order._id }, { $set: { status: 'already_citizen' } });
        logError('SC_CITIZENSHIP_REVIEW', new Error(`Order ${order._id}: @${order.username} was already a citizen, refund ${order.option} payment ${order.txId}`), { fn: 'processOrder', service: 'SC', username: order.username });
        return;
    }
    if (!existing) {
        console.log(`[SC] register: ${order.username} paid with ${order.option} (${order.txId})`);
        await createPlayer(order.username, order.referrer || undefined, null, { citizenshipOrder: order._id });
        await storeRegistration(order._id, order.username);
    }
    const { referrer } = order;
    const earned = !order.referral && referrer && referrer !== 'terracore' && referrer !== order.username;
    await orders.updateOne({ _id: order._id }, { $set: {
        status: 'registered', registeredAt: new Date(), ...(earned && { referral: { amount: referrerFee, status: 'owed' } }),
    } });
}

// The payment arrived on another chain, so @terracore may not have the HIVE for the reward yet: it stays `owed` until it
// does. The revenue sweep (lb-rewards/cycle.js) leaves what is owed alone.
async function payOwedReferrals() {
    const orders = ctx.db.collection('citizenship_orders');
    const owed = await orders.find({ 'referral.status': 'owed' }).sort({ registeredAt: 1 }).toArray();
    if (!owed.length) return;
    const [account] = await ctx.hive.api.getAccountsAsync(['terracore']);
    let balance = parseFloat(account.balance);
    for (const { _id, username, referrer, referral } of owed) {
        if (!(parseFloat(referral.amount) <= balance)) return;
        balance -= parseFloat(referral.amount);
        // Marked first: after a crash or a timeout nobody knows whether it was sent, so it is never sent again by itself.
        await orders.updateOne({ _id }, { $set: { 'referral.status': 'sending' } });
        try {
            await ctx.hive.broadcast.transferAsync(ctx.wif, 'terracore', referrer, referral.amount, `Here is your Refferal Bonus for inviting ${username} to TerraCore!`);
        } catch (err) {
            logError('SC_CITIZENSHIP_REVIEW', new Error(`Order ${_id}: sending ${referral.amount} to referrer @${referrer} failed (${err.message}). Check on Hive whether it arrived`), { fn: 'payOwedReferrals', service: 'SC', username: referrer });
            continue;
        }
        await orders.updateOne({ _id }, { $set: { 'referral.status': 'sent' } });
        await ctx.db.collection('referrers').insertOne({ referrer, username, amount: referral.amount, time: Date.now() });
    }
}

async function processCitizenshipOrders() {
    const paid = await ctx.db.collection('citizenship_orders').find({ status: 'paid' }).sort({ paidAt: 1 }).toArray();
    if (paid.length) {
        const feed = await ctx.db.collection('price_feed').findOne({ date: 'global' });
        if (!feed) console.error('[SC] price_feed global document missing — citizenship orders wait');
        for (const order of feed ? paid : []) {
            // An order that fails stays `paid` and is tried again; it must not hold up the ones behind it.
            try { await processOrder(order, feed.referral_fee); }
            catch (err) { logError('SC_REGISTER_FAIL', err, { fn: 'processOrder', service: 'SC', username: order.username }); }
        }
    }

    const payments = ctx.db.collection('citizenship_payments');
    for (const payment of await payments.find({ status: 'review', reported: { $ne: true } }).toArray()) {
        await payments.updateOne({ _id: payment._id }, { $set: { reported: true } });
        logError('SC_CITIZENSHIP_REVIEW', new Error(`${payment.option} payment ${payment.txId} (${payment.amount} base units) matches no open order`), { fn: 'processCitizenshipOrders', service: 'SC' });
    }
}

async function checkCitizenshipOrders() {
    try { await processCitizenshipOrders(); }
    catch (err) { logError('SC_REGISTER_FAIL', err, { fn: 'checkCitizenshipOrders', service: 'SC' }); }
    setTimeout(checkCitizenshipOrders, POLL_MS);
}

async function checkOwedReferrals() {
    try { await payOwedReferrals(); }
    catch (err) { logError('SC_REGISTER_FAIL', err, { fn: 'checkOwedReferrals', service: 'SC' }); }
    setTimeout(checkOwedReferrals, REFERRAL_POLL_MS);
}

module.exports = { processCitizenshipOrders, checkCitizenshipOrders, payOwedReferrals, checkOwedReferrals };
