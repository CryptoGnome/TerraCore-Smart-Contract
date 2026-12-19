const { MongoTopologyClosedError } = require('mongodb');
const ctx = require('../context');
const { engineering, defense, damage, contribute } = require('./upgrades');
const { bossFight: _bossFight, buy_crate, issue: _issue } = require('./boss');
const { upgradeItem } = require('./items');
const { storeHash, checkHash } = require('./hashes');
const { refundScrap } = require('./refunds');
const { toRawAmount } = require('../../../shared/hivedex');

// Records the outcome of a queued burn. A burn that bought nothing ('rejected': wrong amount, price
// moved, unknown player) is handed back once and stored with amount 0 so daily stats don't count it.
async function settle(tx, result, what) {
    const key = tx.dedupKey || tx.hash;
    if (result === 'rejected') {
        await storeHash(tx.hash, tx.username, 0, key);
        await refundScrap(tx.username, toRawAmount(tx.quantity, 8), `${what} was not accepted`, key);
    } else if (result) {
        await storeHash(tx.hash, tx.username, tx.quantity, key);
    }
}

async function sendTransaction(username, quantity, type, hash, trxId) {
    try {
        let collection = ctx.db.collection('he-transactions');

        // Idempotency keys on the Hive Engine transaction id (server-observed, globally unique,
        // replay-proof). The memo (`hash`) is retained on the queue doc for routing only
        // (item_number, rarity, etc.). Falls back to the memo if trxId is ever absent.
        const dedupKey = trxId || hash;
        if (!trxId) console.warn(`[HE] missing transactionId for ${type} by ${username}; falling back to memo dedup: ${hash}`);

        // Reject already-queued or already-processed transactions
        const inQueue = await collection.findOne({ dedupKey: dedupKey });
        if (inQueue) {
            console.warn(`[HE] duplicate tx skipped (in queue): trxId=${dedupKey} type=${type} user=${username}`);
            return;
        }
        if (await checkHash(dedupKey)) {
            console.warn(`[HE] duplicate tx skipped (already processed): trxId=${dedupKey} type=${type} user=${username}`);
            return;
        }

        let result = await collection.insertOne({ username: username, quantity: quantity, type: type, hash: hash, dedupKey: dedupKey, time: new Date() });
        console.log('Transaction ' + result.insertedId + ' added to queue');
    } catch (err) {
        if (err instanceof MongoTopologyClosedError) {
            console.log('MongoDB connection closed');
            process.exit(1);
        } else {
            console.log(err);
        }
    }
}

async function sendTransactions() {
    try {
        let collection = ctx.db.collection('he-transactions');
        let transactions = await collection.find({}).toArray();

        for (let i = 0; i < transactions.length; i++) {
            ctx.lastCheck = Date.now();
            const tx = transactions[i];

            if (tx.type == 'engineering') {
                await settle(tx, await engineering(tx.username, tx.quantity), 'Engineering upgrade');
                await collection.deleteOne({ _id: tx._id });
            } else if (tx.type == 'contribute') {
                await settle(tx, await contribute(tx.username, tx.quantity), 'Contribution');
                await collection.deleteOne({ _id: tx._id });
            } else if (tx.type == 'defense') {
                await settle(tx, await defense(tx.username, tx.quantity), 'Defense upgrade');
                await collection.deleteOne({ _id: tx._id });
            } else if (tx.type == 'damage') {
                await settle(tx, await damage(tx.username, tx.quantity), 'Damage upgrade');
                await collection.deleteOne({ _id: tx._id });
            } else if (tx.type == 'buy_crate') {
                const memoParts = tx.hash.split('-');
                const VALID_RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary'];
                const rarity = VALID_RARITIES.includes(memoParts[1]) ? memoParts[1] : 'common';
                await settle(tx, await buy_crate(tx.username, tx.quantity, rarity), 'Crate purchase');
                await collection.deleteOne({ _id: tx._id });
            } else if (tx.type == 'forge') {
                const item_number = tx.hash.split('-')[1];
                console.log('Item #' + item_number + ' sent to forge');
                const result = await upgradeItem(tx.username, item_number, tx.quantity);
                if (result) await storeHash(tx.hash, tx.username, tx.quantity, tx.dedupKey || tx.hash);
                await collection.deleteOne({ _id: tx._id });
            } else {
                console.log('Unknown transaction type: ' + tx.type);
                await collection.deleteOne({ _id: tx._id });
            }
        }
        return true;
    } catch (err) {
        if (err instanceof MongoTopologyClosedError) {
            console.log('MongoDB connection closed');
            process.exit(1);
        } else {
            console.log(err);
            return true;
        }
    }
}

async function checkTransactions() {
    const done = await sendTransactions();
    if (done) {
        ctx.lastCheck = Date.now();
        setTimeout(checkTransactions, 1000);
    }
}

module.exports = { sendTransaction, sendTransactions, checkTransactions };
