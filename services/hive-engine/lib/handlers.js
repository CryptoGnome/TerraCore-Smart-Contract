const ctx = require('../context');
const { sendTransaction } = require('./queue');
const { storeHash, storeRejectedHash, checkHash } = require('./hashes');
const { bossFight, getExpectedFluxCost } = require('./boss');
const { startQuest } = require('./quests');
const {
    foundColony,
    startColonyShift,
    attachReactorBoost,
    upgradeColonyBuilding,
    fuseColonyCore,
    craftColonyGear,
    upgradeColonyGearRarity,
    brewColonyPotion,
} = require('./colonies');
const { webhook } = require('./webhooks');
const { logError } = require('../../../shared/error-logger');
const { fromRawAmount, toRawAmount } = require('../../../shared/hivedex');
const { refundFlux } = require('./refunds');
const { sleep } = require('../../../shared/retry');
const { createSeed } = require('../../../shared/rng');

// The id of the L1 block that carried an event. Random outcomes are seeded with it because it is the
// one input the player cannot know when signing: memo text and transaction id are both chosen (or
// grindable) by the signer, so a seed built only from those lets them pick a winning roll in advance.
async function getL1BlockId(blockNum) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const block = await ctx.hive.api.getBlockAsync(blockNum);
            if (block && block.block_id) return block.block_id;
        } catch (err) {
            console.warn(`[HiveDEX] block ${blockNum} lookup failed (attempt ${attempt + 1}): ${err.message}`);
        }
        await sleep(1000);
    }
    return null;
}

async function handleHiveDexEvent(ev) {
    if (!ev || !ev.kind || !ev.details) return;

    const details = ev.details;
    const symbol = details.symbol;
    if (symbol !== 'SCRAP' && symbol !== 'FLUX') return;
    if (!details.amount) return;

    const from = ev.actor;
    const dedupId = `${ev.tx_id}-${ev.op_index}`;
    const quantity = fromRawAmount(details.amount, 8);

    // SCRAP burned → stat upgrades, crate buys, or quest starts
    if (ev.kind === 'token.burned' && symbol === 'SCRAP') {
        const hashStore = typeof details.memo === 'string' ? details.memo : '';
        if (!hashStore) return;
        const event = hashStore.split('-')[0];

        if      (event == 'terracore_engineering') { console.log(`[HiveDEX] engineering: ${from} (${quantity} SCRAP)`); await sendTransaction(from, quantity, 'engineering', hashStore, dedupId); }
        else if (event == 'terracore_damage')      { console.log(`[HiveDEX] damage: ${from} (${quantity} SCRAP)`);      await sendTransaction(from, quantity, 'damage',      hashStore, dedupId); }
        else if (event == 'terracore_defense')     { console.log(`[HiveDEX] defense: ${from} (${quantity} SCRAP)`);     await sendTransaction(from, quantity, 'defense',     hashStore, dedupId); }
        else if (event == 'terracore_contribute')  { console.log(`[HiveDEX] contribute: ${from} (${quantity} SCRAP)`);  await sendTransaction(from, quantity, 'contribute',  hashStore, dedupId); }
        else if (event == 'tm_buy_crate') {
            console.log(`[HiveDEX] buy-crate: ${from} (${quantity} SCRAP)`);
            await sendTransaction(from, quantity, 'buy_crate', hashStore, dedupId);
        } else if (event == 'terracore_quest_start') {
            const memoParts = hashStore.split('-');
            const questType = memoParts[1];
            const tier = parseInt(memoParts[2], 10);
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate quest-start skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            console.log(`[HiveDEX] quest-start: ${from} type=${questType} tier=${tier} (${quantity} SCRAP)`);
            startQuest(from, questType, tier, quantity)
                .then(result => {
                    if (!result) console.warn(`[HiveDEX] quest-start failed for ${from}`);
                })
                .catch(err => logError('HE_QUEST_START_FAIL', err, { fn: 'startQuest', username: from, service: 'HE' }));
        } else if (event == 'terracore_colony_found') {
            const planetSlug = hashStore.split('-')[1];
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-found skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            await foundColony(from, planetSlug, quantity, ev.tx_id);
        } else if (event == 'terracore_colony_shift') {
            const memoParts = hashStore.split('-');
            const planetSlug = memoParts[1];
            const shiftType = memoParts[2];
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-shift skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            // Await synchronously so a bundled op_index+1 Reactor FLUX burn sees active_shift immediately.
            await startColonyShift(from, planetSlug, shiftType, quantity, ev.tx_id);
        } else if (event == 'terracore_colony_upgrade') {
            const memoParts = hashStore.split('-');
            const planetSlug = memoParts[1];
            const buildingKey = memoParts[2];
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-upgrade skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            await upgradeColonyBuilding(from, planetSlug, buildingKey, quantity, ev.tx_id);
        } else if (event == 'terracore_colony_fuse') {
            const memoParts = hashStore.split('-');
            const planetSlug = memoParts[1];
            const qty = memoParts[2] ? parseInt(memoParts[2], 10) : 1;
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-fuse skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            await fuseColonyCore(from, planetSlug, qty, quantity, ev.tx_id);
        } else if (event == 'terracore_colony_craft') {
            const memoParts = hashStore.split('-');
            const planetSlug = memoParts[1];
            const slot = memoParts[2];
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-craft skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            // SCRAP is already burned and can't be refunded here, so if the block can't be read the
            // craft still runs on the old seed rather than taking the payment for nothing.
            const blockId = await getL1BlockId(ev.block_num);
            if (!blockId) logError('HE_SEED_BLOCK_MISSING', new Error(`no block id for ${ev.block_num}`), { fn: 'craftColonyGear', username: from, service: 'HE' });
            await craftColonyGear(from, planetSlug, slot, quantity, ev.tx_id, { blockId });
        } else if (event == 'terracore_colony_rarity') {
            const memoParts = hashStore.split('-');
            const itemNumber = parseInt(memoParts[1], 10);
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-rarity skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            const blockId = await getL1BlockId(ev.block_num);
            if (!blockId) logError('HE_SEED_BLOCK_MISSING', new Error(`no block id for ${ev.block_num}`), { fn: 'upgradeColonyGearRarity', username: from, service: 'HE' });
            await upgradeColonyGearRarity(from, itemNumber, quantity, ev.tx_id, { blockId });
        } else if (event == 'terracore_colony_brew') {
            const memoParts = hashStore.split('-');
            const planetSlug = memoParts[1];
            const dedupKey = dedupId || hashStore;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-brew skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(hashStore, from, quantity, dedupKey);
            await brewColonyPotion(from, planetSlug, quantity, ev.tx_id);
        } else {
            console.log('[HiveDEX] Unknown SCRAP burn event: ' + event);
        }
        return;
    }

    // FLUX burned → colony reactor boost OR boss fight
    if (ev.kind === 'token.burned' && symbol === 'FLUX') {
        const rawMemo = details.memo;
        if (!rawMemo) return;

        if (typeof rawMemo === 'string' && rawMemo.startsWith('terracore_colony_reactor-')) {
            const planetSlug = rawMemo.split('-')[1];
            const dedupKey = dedupId || rawMemo;
            if (await checkHash(dedupKey)) {
                console.warn(`[HiveDEX] duplicate colony-reactor skipped: trxId=${dedupKey} user=${from}`);
                return;
            }
            await storeHash(rawMemo, from, parseFloat(quantity), dedupKey);
            await attachReactorBoost(from, planetSlug, quantity, ev.tx_id);
            return;
        }

        let memoObj = null;
        if (typeof rawMemo === 'object') {
            memoObj = rawMemo;
        } else if (typeof rawMemo === 'string') {
            if (!rawMemo.includes('terracore_boss_fight-')) return;
            try {
                memoObj = JSON.parse(rawMemo);
            } catch (err) {
                logError('HE_HANDLER_FLUX_PARSE', err, { fn: 'handleHiveDexEvent', service: 'HE' });
                // Boss-fight marker but unreadable memo: the FLUX is burned and no fight can run.
                if (await checkHash(dedupId)) return;
                await storeHash(rawMemo, from, 0, dedupId);
                await refundFlux(from, details.amount, 'Unreadable boss-fight memo', dedupId);
                return;
            }
        } else {
            return;
        }

        try {
            const memoHash = memoObj && typeof memoObj.hash === 'string' ? memoObj.hash.split('-')[0] : null;
            if (memoHash == 'terracore_boss_fight') {
                const { hash, planet } = memoObj;
                const qtyNum = parseFloat(quantity);
                const expectedFlux = await getExpectedFluxCost(planet, from);
                console.log(`[HiveDEX] boss-fight: ${from} → ${planet} (${qtyNum} FLUX, expected ${expectedFlux})`);

                const dedupKey = dedupId || hash;
                if (await checkHash(dedupKey)) {
                    console.warn(`[HiveDEX] duplicate boss-fight skipped: trxId=${dedupKey} user=${from}`);
                    return;
                }

                // Paid but no fight possible (unknown/inactive planet, or too little FLUX): the burn
                // is final, so re-issue all of it. Stored with amount 0 so the API's daily stats
                // don't count FLUX that was handed back.
                if (expectedFlux === null || !(qtyNum >= expectedFlux - 1e-6)) {
                    const reason = expectedFlux === null
                        ? `Planet ${planet} is not open for boss fights`
                        : `Sent ${qtyNum} FLUX, ${planet} costs ${expectedFlux}`;
                    await storeHash(hash, from, 0, dedupKey);
                    await refundFlux(from, details.amount, reason, dedupKey);
                    return;
                }

                // The roll is seeded with the block id. Without it there is no fair roll, so the FLUX
                // goes back (stored with amount 0, like the other refunds above).
                const blockId = await getL1BlockId(ev.block_num);
                if (!blockId) {
                    await storeHash(hash, from, 0, dedupKey);
                    await refundFlux(from, details.amount, 'Could not read the block for this fight, please try again', dedupKey);
                    return;
                }

                // Store key before fight to prevent replay
                await storeHash(hash, from, qtyNum, dedupKey);
                const excessRaw = BigInt(details.amount) - BigInt(toRawAmount(expectedFlux, 8));
                bossFight(from, planet, createSeed(blockId, ev.tx_id, hash))
                    .then(async result => {
                        console.log(`[HiveDEX] boss-fight result: ${from} → ${planet}:`, result);
                        if (result && result.rejected) {
                            // No fight (cooldown, level/access, unknown player): refund everything.
                            await refundFlux(from, details.amount, result.reason, dedupKey);
                        } else if (excessRaw > 0n) {
                            // Fight happened: refund only what was paid above the planet's cost.
                            await refundFlux(from, excessRaw.toString(), `Overpaid ${qtyNum} FLUX, ${planet} costs ${expectedFlux}`, dedupKey);
                        }
                    })
                    .catch(err => logError('HE_BOSS_FIGHT_FAIL', err, { fn: 'bossFight', username: from, service: 'HE' }));
            }
        } catch (err) {
            logError('HE_HANDLER_FLUX_PARSE', err, { fn: 'handleHiveDexEvent', service: 'HE' });
        }
        return;
    }

    // FLUX sent to terracore → item forge
    if (ev.kind === 'token.transferred' && symbol === 'FLUX' && details.to === 'terracore') {
        const hashStore = typeof details.memo === 'string' ? details.memo : '';
        if (hashStore.split('-')[0] == 'terracore_forge') {
            console.log(`[HiveDEX] forge: ${from} (${quantity} FLUX)`);
            await sendTransaction(from, quantity, 'forge', hashStore, dedupId);
        }
        return;
    }

    // SCRAP staked → log and notify
    if (ev.kind === 'token.staked' && symbol === 'SCRAP') {
        if (await checkHash(dedupId)) {
            console.warn(`[HiveDEX] duplicate stake skipped: trxId=${dedupId} user=${from}`);
            return;
        }
        const recipient = details.to || from;
        // Keep "stake" in `hash` so terracore-api's daily staked stats (`hash.includes("stake")`) stay accurate.
        const hashStore = (typeof details.memo === 'string' && details.memo.includes('stake'))
            ? details.memo
            : `terracore_stake-${dedupId}`;
        console.log(`[HiveDEX] stake: ${from} → ${recipient} (${quantity} SCRAP)`);
        webhook('New Stake', recipient + ' has staked ' + quantity + ' SCRAP', '#FFA500');
        await storeHash(hashStore, recipient, quantity, dedupId);
    }
}

async function handleTransaction(transaction) {
    if (transaction['contract'] != 'tokens') return;

    // Replay-dedup keys on the Hive Engine transaction id (server-observed, globally unique) —
    // not the client-supplied memo. The memo is still used for ROUTING (action type, item_number,
    // rarity, tier, etc.); only the idempotency key is trxId. This mirrors the L1 smart-contract
    // queue, which already dedups on transaction_id, and removes the silent-FLUX-loss class of bug
    // where a stale client reuses a deterministic memo that collides with a prior on-chain action.
    const trxId = transaction.transactionId;

    if (transaction['action'] == 'transfer') {
        const payload = JSON.parse(transaction['payload']);

        // SCRAP burned → stat upgrades or crate buy
        if (payload.to == 'null' && payload.symbol == 'SCRAP') {
            const event    = payload.memo.split('-')[0];
            const from     = transaction['sender'];
            const quantity = payload.quantity;
            const hashStore = payload.memo;

            if (transaction.logs.includes('errors')) {
                storeRejectedHash(hashStore, from);
                return;
            }

            if      (event == 'terracore_engineering') { console.log(`[HE] engineering: ${from} (${quantity} SCRAP)`); sendTransaction(from, quantity, 'engineering', hashStore, trxId); }
            else if (event == 'terracore_damage')      { console.log(`[HE] damage: ${from} (${quantity} SCRAP)`);      sendTransaction(from, quantity, 'damage',      hashStore, trxId); }
            else if (event == 'terracore_defense')     { console.log(`[HE] defense: ${from} (${quantity} SCRAP)`);     sendTransaction(from, quantity, 'defense',     hashStore, trxId); }
            else if (event == 'terracore_contribute')  { console.log(`[HE] contribute: ${from} (${quantity} SCRAP)`);  sendTransaction(from, quantity, 'contribute',  hashStore, trxId); }
            else if (event == 'tm_buy_crate') {
                console.log(`[HE] buy-crate: ${from} (${quantity} SCRAP)`);
                sendTransaction(from, quantity, 'buy_crate', hashStore, trxId);
            } else if (event == 'terracore_quest_start') {
                const memoParts = hashStore.split('-');
                const questType = memoParts[1];
                const tier = parseInt(memoParts[2], 10);
                const dedupKey = trxId || hashStore;
                if (await checkHash(dedupKey)) {
                    console.warn(`[HE] duplicate quest-start skipped: trxId=${dedupKey} user=${from}`);
                    return;
                }
                await storeHash(hashStore, from, quantity, dedupKey);
                console.log(`[HE] quest-start: ${from} type=${questType} tier=${tier} (${quantity} SCRAP)`);
                startQuest(from, questType, tier, quantity)
                    .then(result => {
                        if (!result) console.warn(`[HE] quest-start failed for ${from}`);
                    })
                    .catch(err => logError('HE_QUEST_START_FAIL', err, { fn: 'startQuest', username: from, service: 'HE' }));
            } else {
                console.log('Unknown SCRAP burn event: ' + event);
            }
            return;
        }

        // FLUX burned → boss fight or quest start
        if (payload.to == 'null' && payload.symbol == 'FLUX') {
            try {
                const memoHash = payload.memo.hash ? payload.memo.hash.split('-')[0] : null;

                if (memoHash == 'terracore_boss_fight') {
                    const from = transaction['sender'];
                    if (transaction.logs.includes('errors')) {
                        storeRejectedHash(payload.memo, from);
                        return;
                    }

                    const { hash, planet } = payload.memo;
                    const quantity = parseFloat(payload.quantity);
                    const expectedFlux = await getExpectedFluxCost(planet);
                    console.log(`[HE] boss-fight: ${from} → ${planet} (${quantity} FLUX)`);

                    if (expectedFlux !== null && expectedFlux == quantity) {
                        const dedupKey = trxId || hash;
                        if (await checkHash(dedupKey)) {
                            console.warn(`[HE] duplicate boss-fight skipped: trxId=${dedupKey} user=${from}`);
                            return;
                        }
                        // Store key before fight to prevent replay
                        await storeHash(hash, from, quantity, dedupKey);
                        bossFight(from, planet, hash)
                            .then(result => {
                                console.log(`[HE] boss-fight result: ${from} → ${planet}:`, result);
                            })
                            .catch(err => logError('HE_BOSS_FIGHT_FAIL', err, { fn: 'bossFight', username: from, service: 'HE' }));
                    }
                }
            } catch (err) {
                logError('HE_HANDLER_FLUX_PARSE', err, { fn: 'handleTransaction', service: 'HE' });
            }
            return;
        }

        // FLUX sent to terracore → item forge
        if (payload.to == 'terracore' && payload.symbol == 'FLUX') {
            const hashStore = payload.memo;
            if (payload.memo.split('-')[0] == 'terracore_forge') {
                console.log(`[HE] forge: ${transaction['sender']} (${payload.quantity} FLUX)`);
                const from = transaction['sender'];
                if (transaction.logs.includes('errors')) {
                    storeRejectedHash(hashStore, from);
                    return;
                }
                sendTransaction(from, payload.quantity, 'forge', hashStore, trxId);
            }
            return;
        }
    }

    // SCRAP staked → log and notify
    if (transaction['action'] == 'stake') {
        const payload = JSON.parse(transaction['payload']);
        if (payload.symbol == 'SCRAP') {
            const sender    = transaction['sender'];
            const qty       = payload.quantity;
            const hashStore = payload.memo;
            const stakeLogs = JSON.parse(transaction.logs);
            if (stakeLogs.errors && stakeLogs.errors.length > 0) {
                console.warn(`[HE] stake rejected by HE: ${sender} — ${JSON.stringify(stakeLogs.errors)}`);
                storeRejectedHash(hashStore, sender);
                return;
            }
            console.log(`[HE] stake: ${sender} (${qty} SCRAP)`);
            webhook('New Stake', sender + ' has staked ' + qty + ' SCRAP', '#FFA500');
            storeHash(hashStore, sender, qty, trxId);
        }
    }
}

module.exports = { handleHiveDexEvent, handleTransaction };
