const ctx = require('../context');
const { purchaseItem, listItem, cancelItem, transferItem } = require('./marketplace');
const { queOpenCrates, queEquip, queCombine, queUse, sendTransaction } = require('./queue');
const { salvageNFT } = require('./items');
const { logError } = require('../../../shared/error-logger');

// Accounts allowed to send HIVE to terracore.market without it being bounced back —
// e.g. an intentional float top-up by an operator. Everything else that isn't a valid
// purchase is refunded to the sender.
const REFUND_WHITELIST = ['terracore'];

function extractUser(op) {
    const auths = Array.isArray(op.required_auths) ? op.required_auths : [];
    const posting = Array.isArray(op.required_posting_auths) ? op.required_posting_auths : [];
    return auths[0] || posting[0] || null;
}

// Player-supplied custom_json: anything that is not a JSON object (or array of objects) is ignored
// instead of throwing — a throw here used to stall the whole L1 block loop.
function parseJson(op) {
    try {
        const data = JSON.parse(op.json);
        return (data && typeof data === 'object') ? data : null;
    } catch {
        return null;
    }
}

// Batched ops (equip / unequip / open crate) accept one object or an array of them, at most this many.
const MAX_BATCH = 50;
function asBatch(data) {
    return (Array.isArray(data) ? data.slice(0, MAX_BATCH) : [data]).filter(d => d && typeof d === 'object');
}

async function handleOperation(operation, blockId, trxId, hash) {
    if (operation[0] === 'transfer' && operation[1].to == 'terracore.market') {
        const from = operation[1].from;
        const amount = operation[1].amount;

        // Each deposit is handled once. Replaying a block range (replay-l1-blocks.js) used to refund
        // stray deposits again and refund buyers whose purchase had already gone through.
        if (trxId) {
            try {
                await ctx.db.collection('market-deposits').insertOne({ _id: `${trxId}-${hash}`, from: from, amount: amount, time: Date.now() });
            } catch (err) {
                if (err && err.code === 11000) {
                    console.warn(`[NFT] deposit ${trxId}-${hash} from ${from} already handled, skipping`);
                    return;
                }
                throw err;
            }
        }

        // Refund HIVE that doesn't result in a successful purchase, so it's never stranded
        // in the market account. Valid-purchase failures are refunded inside purchaseItem;
        // this covers everything that never reaches it (bad memo / wrong action).
        const refundStray = async (reason) => {
            if (REFUND_WHITELIST.includes(from)) return;
            // Dust is kept: refunding it costs a broadcast each, which a flood of 0.001 transfers
            // could use to hold up real payouts in the same queue.
            if (!(parseFloat(amount) >= 0.01)) {
                console.log(`[NFT] stray deposit from ${from} (${amount}) is under 0.010, not refunded: ${reason}`);
                return;
            }
            console.log(`[NFT] refund stray deposit from ${from} (${amount}): ${reason}`);
            await sendTransaction(from, amount, `Refund: ${reason}`);
        };

        let memo;
        try {
            memo = JSON.parse(operation[1].memo);
        } catch (err) {
            logError('NFT_MEMO_PARSE_FAIL', err, { fn: 'handleOperation', from: from, service: 'NFT', extra: { amount: amount } });
            await refundStray('Invalid purchase memo');
            return;
        }

        if (memo && typeof memo.action === 'string' && memo.action.includes('tm_purchase')) {
            console.log(`[NFT] purchase: ${from} (${amount})`);
            await purchaseItem(memo, amount, from);
        } else {
            await refundStray('Unrecognized marketplace memo');
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'tm_create') {
        const auths = Array.isArray(operation[1].required_auths) ? operation[1].required_auths : [];
        var data = parseJson(operation[1]);
        if (auths[0] && data && typeof data.type === 'string') {
            console.log(`[NFT] list-item: ${auths[0]}`);
            await listItem(data, auths[0]);
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'tm_cancel') {
        var data = parseJson(operation[1]);
        const user = extractUser(operation[1]);
        if (!user || !data || typeof data.type !== 'string') return;
        console.log(`[NFT] cancel-listing: ${user}`);
        await cancelItem(data, user);
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'tm_transfer') {
        const auths = Array.isArray(operation[1].required_auths) ? operation[1].required_auths : [];
        var data = parseJson(operation[1]);
        if (auths[0] && data && typeof data.type === 'string') {
            console.log(`[NFT] transfer-item: ${auths[0]} → ${data.receiver}`);
            await transferItem(data, auths[0]);
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'terracore_open_crate') {
        var data = parseJson(operation[1]);
        const user = extractUser(operation[1]);
        if (!user || !data) return;
        var collection = ctx.db.collection('crates');

        for (const entry of asBatch(data)) {
            var rarity = entry.crate_type;
            if (typeof rarity !== 'string') continue;
            let item = await collection.findOne({ owner: user, rarity: rarity });
            if (item != null) {
                console.log(`[NFT] open-crate: ${user} (${rarity})`);
                queOpenCrates(user, rarity, blockId, trxId, hash);
            }
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'terracore_equip') {
        var data = parseJson(operation[1]);
        const user = extractUser(operation[1]);
        if (!user || !data) return;
        const batch = asBatch(data);
        console.log(`[NFT] equip: ${user} (${batch.length} items)`);
        for (const entry of batch) {
            queEquip(user, entry.item_number, 'equip');
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'terracore_unequip') {
        var data = parseJson(operation[1]);
        const user = extractUser(operation[1]);
        if (!user || !data) return;
        const batch = asBatch(data);
        console.log(`[NFT] unequip: ${user} (${batch.length} items)`);
        for (const entry of batch) {
            queEquip(user, entry.item_number, 'unequip');
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'terracore_salvage') {
        const auths = Array.isArray(operation[1].required_auths) ? operation[1].required_auths : [];
        var data = parseJson(operation[1]);
        if (auths[0] && data) {
            console.log(`[NFT] salvage: ${auths[0]} item #${data.item_number}`);
            await salvageNFT(auths[0], data.item_number);
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'terracore_combine') {
        const auths = Array.isArray(operation[1].required_auths) ? operation[1].required_auths : [];
        var data = parseJson(operation[1]);
        if (auths[0] && data && typeof data.type === 'string') {
            console.log(`[NFT] combine: ${auths[0]} (${data.type})`);
            queCombine(auths[0], data.type);
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id == 'terracore_use_consumable') {
        var data = parseJson(operation[1]);
        const user = extractUser(operation[1]);
        if (!user || !data || typeof data.type !== 'string') return;
        console.log(`[NFT] use-consumable: ${user} (${data.type})`);
        queUse(user, data.type);
    }
}

module.exports = { handleOperation };
