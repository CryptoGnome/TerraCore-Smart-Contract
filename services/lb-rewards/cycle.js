const ctx = require('./context');
const { sleep, retryWithBackoff } = require('../../shared/retry');
const { logError } = require('../../shared/error-logger');
const {
    getStatus,
    getBalance,
    getMarkets,
    getOracleMarketPrice,
    getOpenOrders,
    fromRawAmount,
    sweepOrderBook,
    burnToken,
    chunkTransferMany,
    chunkIssueMany,
    issueManyToken,
    broadcastOp,
    createSellOrder,
    cancelSellOrder,
    buildProgressiveSellLadder,
    toRawAmount,
} = require('../../shared/hivedex');
const { COLONY_COSTS, getPlanet } = require('../../shared/colonies-config');
var seedrandom = require('seedrandom');

const FLUX_ORDER_EXPIRY_BLOCKS = 201600; // ~7 days at 28,800 Hive blocks/day
const FLUX_LADDER_RUNGS = 15;            // 10-20 progressive rungs (smaller near spread -> larger up to +50%)
const FLUX_LADDER_MIN_MARKUP = 0.02;     // +2% closest rung
const FLUX_LADDER_MAX_MARKUP = 0.50;     // +50% top rung
const HIVEDEX_MAX_OPEN_ORDERS = 25;      // HiveDEX consensus cap per account per token
const FLUX_MIN_SELL_PRICE_HIVE = 0.5;    // hard floor for the sell ladder (env FLUX_MIN_SELL_PRICE_HIVE overrides)
// A broadcast that failed this way may still have reached the chain, so it must not be repeated blindly.
const AMBIGUOUS_BROADCAST = /timed? ?out|ETIMEDOUT|ECONNRESET|socket hang up|\b50[234]\b|network|fetch failed/i;

async function fetchWithTimeout(url, timeoutMs = 10000, options = {}) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timeoutId);
    }
}

const TIER_DURATION   = { 1: 1,   2: 4,   3: 12,   4: 24,   5: 48   };
const TIER_BASE_ROLLS = { 1: 2,   2: 3,   3: 4,    4: 6,    5: 10   };
const QUEST_TARGET_PRICE_DEFAULT = 0.0003;       // target SCRAP price in HIVE
const QUEST_FLUX_TARGET_DEFAULT  = 3.0;           // target FLUX price in HIVE (~$0.185 at current HIVE)
const ORACLE_INTERVAL_MS = 4 * 60 * 60 * 1000;   // 4 hours
const ORACLE_MAX_CYCLE_CHANGE = 0.50;
const ORACLE_MAX_MULTIPLIER = 50.0;               // raised from 20 to allow flux-adjusted range
const QUEST_TYPES = ['combat', 'salvage', 'stealth', 'fortune', 'defense'];

// Weighted tier draw for random slots (Tier 1:10%, 2:20%, 3:30%, 4:25%, 5:15%)
const WEIGHTED_TIER_POOL = [1,1,2,2,2,2,3,3,3,3,3,3,4,4,4,4,4,5,5,5];

async function ensureMongoConnection() {
    try {
        await ctx.client.db('admin').command({ ping: 1 });
        return true;
    } catch (err) {
        console.error('MongoDB connection lost, attempting reconnect...');
        try {
            await ctx.client.connect();
            console.log('MongoDB reconnected successfully');
            return true;
        } catch (reconnectErr) {
            console.error('MongoDB reconnect failed:', reconnectErr.message);
            throw new Error('MongoDB connection unavailable');
        }
    }
}

async function fetchScrapBalance() {
    return await retryWithBackoff(
        () => getBalance('terracore', 'SCRAP'),
        { maxAttempts: 3, initialDelay: 2000, functionName: 'fetchScrapBalance' }
    );
}

async function getRewards() {
    return await retryWithBackoff(async () => {
        await ensureMongoConnection();
        const response = await fetchWithTimeout('https://api.terracoregame.com/leaderboard', 10000);
        if (!response.ok) throw new Error(`Leaderboard API HTTP ${response.status}`);
        const json = await response.json();

        const db = ctx.client.db('terracore');
        const stats = await db.collection('stats').findOne({ date: 'global' });
        if (!stats) throw new Error('No global stats found in database');

        const rewardTime = stats.rewardtime;
        if (Date.now() < rewardTime) {
            console.log('Not Time to Distribute Rewards');
            return;
        }

        let scrapBalance;
        try {
            scrapBalance = await fetchScrapBalance();
        } catch (err) {
            logError('LB_SCRAP_BALANCE_FAIL', err, { fn: 'getRewards', service: 'LB' });
            console.error('Failed to fetch terracore SCRAP balance — skipping reward distribution');
            return;
        }

        await db.collection('stats').updateOne(
            { date: 'global' },
            { $set: { terracoreScrap: scrapBalance } }
        );

        const pool = scrapBalance * 0.0001;
        if (pool <= 0) {
            console.log('terracore SCRAP balance is 0 — skipping reward distribution');
            return;
        }

        const totalApiRewards = json.reduce((sum, u) => sum + (u.reward || 0), 0);
        if (totalApiRewards <= 0) {
            console.log('No reward data from API');
            return;
        }
        for (const user of json) {
            user.calculatedReward = (user.reward / totalApiRewards) * pool;
        }

        console.log(`Processing rewards for ${json.length} players... Pool: ${pool.toFixed(8)} SCRAP`);
        const playersCol = db.collection('players');
        const eligible = [];

        for (let i = 0; i < json.length; i++) {
            const entry = json[i];
            if (!entry || !entry.username || entry.username === 'null' || entry.username === 'terracore') {
                continue;
            }
            if (!Number.isFinite(entry.calculatedReward) || entry.calculatedReward <= 0) {
                console.warn(`[LB] skipping invalid reward for ${entry.username}: ${entry.calculatedReward}`);
                continue;
            }
            const rawAmount = toRawAmount(entry.calculatedReward.toFixed(8), 8);
            if (BigInt(rawAmount) <= 0n) {
                continue;
            }

            const player = await playersCol.findOne({ username: entry.username });
            if (!player) {
                console.log(`Player ${entry.username} not found in database`);
                continue;
            }
            if (player.lastRewardTime && player.lastRewardTime >= rewardTime) {
                console.log('Player ' + entry.username + ' already received rewards');
                continue;
            }

            eligible.push([entry.username, rawAmount]);
        }

        let successCount = 0;
        let errorCount = 0;

        if (eligible.length === 0) {
            console.log('[LB] No eligible players to pay this cycle');
        } else {
            const chunks = chunkTransferMany({
                symbol: 'SCRAP',
                recipients: eligible,
                memo: 'terracore_reward',
                isRaw: true,
            });
            console.log(`[LB] Broadcasting ${eligible.length} SCRAP rewards in ${chunks.length} HiveDEX transfer_many tx(s)`);

            for (let c = 0; c < chunks.length; c++) {
                const payload = chunks[c];
                try {
                    await broadcastOp({ hive: ctx.hive, wif: ctx.wif, account: 'terracore', payload });
                    const ops = payload.recipients.map(([username]) => ({
                        updateOne: {
                            filter: { username },
                            update: { $set: { lastRewardTime: rewardTime }, $inc: { version: 1 } },
                        },
                    }));
                    await playersCol.bulkWrite(ops, { ordered: false });
                    successCount += payload.recipients.length;
                    if (c < chunks.length - 1) await sleep(3000);
                } catch (err) {
                    errorCount += payload.recipients.length;
                    console.error(`[LB] transfer_many chunk ${c + 1}/${chunks.length} failed: ${err.message}`);
                }
            }
        }

        if (errorCount === 0) {
            const newRewardTime = Date.now() + 86400000;
            await db.collection('stats').updateOne({ date: 'global' }, { $set: { rewardtime: newRewardTime } });
        } else {
            console.warn(`[LB] Leaving rewardtime unchanged due to ${errorCount} failed payout(s) so next cycle retries`);
        }
        console.log(`Leaderboard Rewards Distribution Complete: ${successCount} successful, ${errorCount} errors`);
    }, {
        maxAttempts: 2,
        initialDelay: 3000,
        functionName: 'getRewards',
    }).catch(err => {
        logError('LB_CYCLE_FAIL', err, { fn: 'getRewards', service: 'LB' });
    });
}

async function checkBalance() {
    try {
        var balance = await ctx.hive.api.getAccountsAsync(['terracore']);
        var hiveBalance = balance[0].balance.split(' ')[0].replace(/\s/g, '');
        console.log('Current Hive Balance: ' + hiveBalance);
        return hiveBalance;
    } catch (err) {
        console.log(err.stack);
    }
}

async function sendHive(to, amount, memo) {
    console.log('Sending ' + amount + ' HIVE to ' + to);
    return new Promise((resolve, reject) => {
        ctx.hive.broadcast.transfer(ctx.wif, 'terracore', to, amount + ' HIVE', memo, function (err, result) {
            if (err) {
                console.log(err);
                reject(err);
            } else {
                console.log(result);
                resolve(result);
            }
        });
    });
}

// Reference price for treasury trades, from signals that take real volume or time to move: the 24h
// candle VWAP, the last trade, and the average of the stored oracle history. best_ask is never used
// (anyone can post an ask at any price). Pass Math.min when buying (never pay above the lowest signal)
// and Math.max when selling (never list below the highest). null means no usable price: do not trade.
async function getTreasuryRefPrice(symbol, market, pick) {
    const last = market ? Number(market.last_price_hive) : NaN;
    const oracle = await getOracleMarketPrice(symbol, { last_price_hive: last });
    const feed = await ctx.client.db('terracore').collection('price_feed').findOne({ date: 'global' });
    const history = feed && feed[`${symbol.toLowerCase()}_price_history`];
    const twap = Array.isArray(history) && history.length > 0 ? history.reduce((a, b) => a + b, 0) / history.length : NaN;
    const signals = [oracle.price, last, twap].filter(p => Number.isFinite(p) && p > 0);
    return signals.length > 0 ? pick(...signals) : null;
}

async function distributeRevenue() {
    // Gated OFF by default until ENABLE_REVENUE_SWEEP=true is set in .env.
    if (process.env.ENABLE_REVENUE_SWEEP !== 'true') {
        console.log('[Revenue] Revenue sweep disabled (ENABLE_REVENUE_SWEEP !== "true") — skipping');
        return;
    }

    return await retryWithBackoff(async () => {
        await ensureMongoConnection();
        const rawReserve = Number(process.env.REVENUE_RESERVE_HIVE || 10);
        // Referral rewards for citizenship paid on another chain wait for HIVE (smart-contract/lib/citizenship.js).
        const owed = await ctx.client.db('terracore').collection('citizenship_orders').find({ 'referral.status': 'owed' }).toArray();
        const reserveHive = (Number.isFinite(rawReserve) && rawReserve >= 0 ? rawReserve : 10) +
            owed.reduce((sum, order) => sum + parseFloat(order.referral.amount), 0);
        const rawSlip = Number(process.env.SCRAP_BUYBACK_MAX_SLIPPAGE_PCT || 15);
        const maxSlippagePct = Number.isFinite(rawSlip) && rawSlip > 0 ? rawSlip : 15;

        const hive_balance = await checkBalance();
        const balance = parseFloat(hive_balance);
        if (!Number.isFinite(balance)) {
            throw new Error(`Invalid HIVE balance returned: ${hive_balance}`);
        }

        const excess = balance - reserveHive;
        // Need >= 0.205 HIVE excess so 50% buyback clears HiveDEX's 0.100 HIVE minimum fill + 0.10% lock fee
        if (excess < 0.205) {
            console.log(`[Revenue] HIVE balance ${balance.toFixed(3)} <= reserve+min (${(reserveHive + 0.205).toFixed(3)}) — not enough Hive to distribute`);
            return;
        }

        // Step 1: 50% SCRAP buyback via HiveDEX zero-custody order book sweep
        // Capped per cycle so one bad price or a balance spike can't be spent in a single sweep.
        const rawCap = Number(process.env.REVENUE_MAX_BUYBACK_HIVE || 100);
        const maxBuybackHive = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : 100;
        const buybackBudget = Math.min(Math.floor(excess * 0.5 * 1000) / 1000, maxBuybackHive);
        const marketsData = await getMarkets();
        const scrapMarket = (marketsData.markets || []).find(m => m.symbol === 'SCRAP');
        const refPrice = await getTreasuryRefPrice('SCRAP', scrapMarket, Math.min);
        if (refPrice === null) {
            // No price limit would mean buying at whatever the cheapest ask happens to be.
            console.log('[Revenue] No trustworthy SCRAP reference price — skipping buyback and distribution this cycle');
            return;
        }
        const maxUnitPriceHive = refPrice * (1 + maxSlippagePct / 100);

        console.log(`[Revenue] Sweeping up to ${buybackBudget.toFixed(3)} HIVE into SCRAP on HiveDEX (ref=${refPrice}, maxPrice=${maxUnitPriceHive ? maxUnitPriceHive.toFixed(8) : 'none'})`);
        const sweep = await sweepOrderBook({
            hive: ctx.hive,
            wif: ctx.wif,
            buyer: 'terracore',
            token: 'SCRAP',
            maxHiveAmount: buybackBudget.toFixed(3),
            maxUnitPriceHive,
        });

        if (!sweep.filled || sweep.spentHive <= 0) {
            console.log(`[Revenue] No eligible SCRAP sell orders on HiveDEX (reason=${sweep.reason || 'empty'}) — deferring revenue distribution to preserve SCRAP buyback`);
            return;
        }

        console.log(`[Revenue] SCRAP buyback complete: ${sweep.fills.length} fill(s), fillHive=${sweep.fillHive.toFixed(3)}, lockFee=${sweep.lockFeeHive.toFixed(3)}, claimTx=${sweep.claimTxId}, fillTx=${sweep.fillTxId}`);
        await sleep(3000);

        // Step 2: Distribute matched HIVE 70% crypt0gnome / 30% asgarth (never exceeds what was spent on SCRAP buyback, preserving exact 50/50 split even on thin books)
        const hive_balance_after = await checkBalance();
        const balance_after = parseFloat(hive_balance_after);
        if (!Number.isFinite(balance_after)) {
            throw new Error(`Invalid post-buyback HIVE balance returned: ${hive_balance_after}`);
        }
        const remainingExcess = Math.max(0, balance_after - reserveHive);
        const distributable = Math.min(remainingExcess, sweep.spentHive);

        const gnome = Math.floor(distributable * 0.7 * 1000) / 1000;
        const asgarth = Math.floor(distributable * 0.3 * 1000) / 1000;

        if (gnome > 0) {
            await sendHive('crypt0gnome', gnome.toFixed(3), 'terracore_revenue_distribution');
            await sleep(3000);
        }
        if (asgarth > 0) {
            await sendHive('asgarth', asgarth.toFixed(3), 'terracore_revenue_distribution');
        }
        console.log(`[Revenue] Revenue distribution completed (reserve=${reserveHive.toFixed(3)} HIVE, buyback=${sweep.spentHive.toFixed(3)} HIVE, distributed=${(gnome + asgarth).toFixed(3)} HIVE)`);
    }, {
        maxAttempts: 3,
        initialDelay: 2000,
        functionName: 'distributeRevenue',
    }).catch(err => {
        logError('LB_REVENUE_DIST_FAIL', err, { fn: 'distributeRevenue', service: 'LB' });
    });
}

async function manageFlux({ db: dbOverride } = {}) {
    // The burn happens at most once per cycle: a retry after a later error (a rejected sell order,
    // say) must not burn again.
    let burnDone = false;
    return await retryWithBackoff(async () => {
        const flux = await getBalance('terracore', 'FLUX');
        console.log('Current FLUX Balance: ' + flux);

        if (flux > 5) {
            const marketsData = await getMarkets();
            const fluxMarket = (marketsData.markets || []).find(m => m.symbol === 'FLUX');
            const marketRef = await getTreasuryRefPrice('FLUX', fluxMarket, Math.max);

            if (!Number.isFinite(marketRef) || marketRef <= 0) {
                console.log('[FLUX] No reference FLUX price on HiveDEX /v1/markets yet (Day 0) — deferring FLUX burn and sell orders');
                return;
            }
            // Never list under the floor, whatever the market signals say.
            const rawFloor = Number(process.env.FLUX_MIN_SELL_PRICE_HIVE);
            const refPrice = Math.max(marketRef, Number.isFinite(rawFloor) && rawFloor > 0 ? rawFloor : FLUX_MIN_SELL_PRICE_HIVE);

            const status = await getStatus();
            const currentBlock = status.synced_block || status.chain_lib;
            if (!Number.isInteger(currentBlock) || currentBlock <= 0) {
                throw new Error(`Invalid HiveDEX synced_block: ${currentBlock}`);
            }
            const expiryBlock = currentBlock + FLUX_ORDER_EXPIRY_BLOCKS;

            // Step 1: Burn 25% of newly received FLUX only. Receipts are recorded in `flux-inflows` by
            // the event handler; FLUX returning from expired or cancelled sell orders has already had
            // its burn and is simply listed again.
            let burn = 0;
            if (!burnDone) {
                const inflows = (dbOverride || ctx.client.db('terracore')).collection('flux-inflows');
                const fresh = await inflows.find({ taxed: false }).toArray();
                const freshFlux = fresh.reduce((sum, d) => sum + parseFloat(fromRawAmount(d.raw, 8)), 0);
                burn = Math.min(flux, freshFlux) * 0.25;
                const ids = fresh.map(d => d._id);
                // Marked before the broadcast, so a burn whose outcome is unknown is never repeated.
                if (ids.length > 0) await inflows.updateMany({ _id: { $in: ids } }, { $set: { taxed: true, taxed_at: Date.now() } });
                if (burn >= 0.00000001) {
                    try {
                        await burnToken({
                            hive: ctx.hive,
                            wif: ctx.wif,
                            account: 'terracore',
                            symbol: 'FLUX',
                            amount: burn.toFixed(8),
                            memo: 'Burn $FLUX',
                            precision: 8,
                        });
                    } catch (err) {
                        // Definitely not broadcast: put the receipts back so the burn happens next time.
                        if (!AMBIGUOUS_BROADCAST.test(err.message || '')) {
                            await inflows.updateMany({ _id: { $in: ids } }, { $set: { taxed: false } });
                        }
                        throw err;
                    }
                    console.log(`[FLUX] Burned ${burn.toFixed(8)} FLUX on HiveDEX (25% of ${freshFlux.toFixed(8)} newly received)`);
                }
                burnDone = true;
            }

            // Step 2: Respect HiveDEX's 25 open-order cap per account/token.
            // If placing 15 new rungs would exceed 25 open orders, cancel existing non-claimed
            // @terracore FLUX orders, wait for LIB unlock, and re-ladder everything cleanly together.
            let sellTotal = flux - burn;
            let openResp = await getOpenOrders('FLUX', 100);
            let ownOpen = (openResp.orders || []).filter(o => o.seller === 'terracore' && o.status === 'open');
            let availableSlots = HIVEDEX_MAX_OPEN_ORDERS - ownOpen.length;

            if (availableSlots < FLUX_LADDER_RUNGS && ownOpen.length > 0) {
                const cancellable = ownOpen.filter(o => BigInt(o.sell_claimed || '0') === 0n);
                if (cancellable.length > 0) {
                    console.log(`[FLUX] Consolidating ${cancellable.length} open @terracore FLUX order(s) to stay under HiveDEX 25-order cap`);
                    const cancelledIds = new Set();
                    for (const ord of cancellable) {
                        await cancelSellOrder({
                            hive: ctx.hive,
                            wif: ctx.wif,
                            account: 'terracore',
                            orderId: ord.order_id,
                        });
                        cancelledIds.add(Number(ord.order_id));
                        await sleep(2000);
                    }

                    // Wait up to 120s for LIB to unlock cancelled FLUX before re-laddering
                    const deadline = Date.now() + 120000;
                    while (Date.now() < deadline) {
                        await sleep(5000);
                        openResp = await getOpenOrders('FLUX', 100);
                        ownOpen = (openResp.orders || []).filter(o => o.seller === 'terracore' && o.status === 'open');
                        const stillPending = ownOpen.some(o => cancelledIds.has(Number(o.order_id)));
                        if (!stillPending) break;
                    }

                    availableSlots = HIVEDEX_MAX_OPEN_ORDERS - ownOpen.length;
                    // Re-read exact unlocked liquid FLUX after burn + cancels settled
                    const unlockedExpected = cancellable.reduce(
                        (sum, o) => sum + parseFloat(fromRawAmount(o.sell_available || '0', 8)),
                        0
                    );
                    const freshBalance = await getBalance('terracore', 'FLUX');
                    sellTotal = Math.min(freshBalance, (flux - burn) + unlockedExpected);
                }
            }

            const targetRungs = Math.max(1, Math.min(FLUX_LADDER_RUNGS, availableSlots));
            const ladder = buildProgressiveSellLadder(sellTotal, refPrice, {
                rungs: targetRungs,
                minMarkup: FLUX_LADDER_MIN_MARKUP,
                maxMarkup: FLUX_LADDER_MAX_MARKUP,
            });

            if (ladder.length === 0) {
                console.log('[FLUX] Sell total too small for HiveDEX 0.100 HIVE minimum — skipping sell orders');
                return;
            }

            console.log(`[FLUX] Reference price=${refPrice} HIVE. Placing ${ladder.length} progressive sell orders totaling ${sellTotal.toFixed(3)} FLUX (+${(FLUX_LADDER_MIN_MARKUP * 100).toFixed(0)}% to +${(FLUX_LADDER_MAX_MARKUP * 100).toFixed(0)}%, smaller near spread -> larger up high, expiry_block=${expiryBlock})`);
            for (const rung of ladder) {
                await createSellOrder({
                    hive: ctx.hive,
                    wif: ctx.wif,
                    account: 'terracore',
                    token: 'FLUX',
                    sellAmount: rung.sellAmount,
                    wantHive: rung.wantHive,
                    minFillHive: '100',
                    expiryBlock,
                    tokenPrecision: 8,
                    hivePrecision: 3,
                });
                await sleep(2500);
            }
            console.log('FLUX management completed successfully');
        } else {
            console.log('Not enough FLUX to manage');
        }
    }, {
        maxAttempts: 3,
        initialDelay: 2000,
        functionName: 'manageFlux',
    }).catch(err => {
        console.error(`manageFlux failed after all retries: ${err.message}`);
        console.log('Skipping FLUX management for this iteration');
    });
}

// ─── Quest Oracle ─────────────────────────────────────────────────────────────

async function updateQuestOracle({
    db: dbOverride,
    now = Date.now(),
    _getMarkets = getMarkets,
    _getOracleMarketPrice = getOracleMarketPrice,
} = {}) {
    try {
        const db = dbOverride || ctx.client.db('terracore');
        const priceFeed = await db.collection('price_feed').findOne({ date: 'global' });
        if (!priceFeed) {
            console.log('[QuestOracle] price_feed not found, skipping');
            return;
        }

        const lastUpdated = priceFeed.quest_oracle_updated_at || 0;
        if (now - lastUpdated < ORACLE_INTERVAL_MS) {
            console.log('[QuestOracle] < 4h since last update, skipping');
            return;
        }

        // Fetch SCRAP and FLUX prices in HIVE from HiveDEX (24h candle VWAP >= 1 HIVE vol, fallback to /v1/markets)
        let marketsData;
        try {
            marketsData = await retryWithBackoff(
                () => _getMarkets(),
                { maxAttempts: 3, initialDelay: 1500, functionName: 'updateQuestOracle:getMarkets' }
            );
        } catch (err) {
            logError('LB_QUEST_ORACLE_SCRAP', err, { fn: 'updateQuestOracle', service: 'LB' });
            console.error('[QuestOracle] Failed to fetch HiveDEX /v1/markets, skipping update');
            return;
        }

        const markets = Array.isArray(marketsData.markets) ? marketsData.markets : [];
        const scrapMarket = markets.find(m => m.symbol === 'SCRAP');
        const fluxMarket  = markets.find(m => m.symbol === 'FLUX');

        const [scrapRes, fluxRes] = await Promise.all([
            _getOracleMarketPrice('SCRAP', scrapMarket, { nowMs: now }),
            _getOracleMarketPrice('FLUX', fluxMarket, { nowMs: now }),
        ]);
        const scrapSpot = scrapRes.price;
        const fluxSpot  = fluxRes.price;

        // CRITICAL DAY-0 GUARD: before first HiveDEX trades fill, prices may be null or 0.
        // Skip updating price_feed so existing quest_cost_multiplier and prices remain intact.
        if (!Number.isFinite(scrapSpot) || scrapSpot <= 0 || !Number.isFinite(fluxSpot) || fluxSpot <= 0) {
            console.log(`[QuestOracle] Skipping update — missing/non-positive HiveDEX price (SCRAP=${scrapSpot}, FLUX=${fluxSpot}); preserving existing price_feed`);
            return;
        }

        // Maintain rolling 6-element TWAP histories for both tokens
        const scrapHistory = Array.isArray(priceFeed.scrap_price_history) ? [...priceFeed.scrap_price_history] : [];
        scrapHistory.push(scrapSpot);
        if (scrapHistory.length > 6) scrapHistory.shift();

        const fluxHistory = Array.isArray(priceFeed.flux_price_history) ? [...priceFeed.flux_price_history] : [];
        fluxHistory.push(fluxSpot);
        if (fluxHistory.length > 6) fluxHistory.shift();

        const scrapTwap = scrapHistory.reduce((a, b) => a + b, 0) / scrapHistory.length;
        const fluxTwap  = fluxHistory.reduce((a, b) => a + b, 0) / fluxHistory.length;

        const targetScrap = priceFeed.quest_target_price || QUEST_TARGET_PRICE_DEFAULT;
        const targetFlux  = priceFeed.quest_flux_target  || QUEST_FLUX_TARGET_DEFAULT;

        // Combined oracle formula:
        //   scrapFactor = targetScrap / scrapTwap  — keeps USD quest cost stable as SCRAP moves
        //   fluxFactor  = max(1, √(fluxTwap/targetFlux))  — ONE-WAY: only raises costs, never lowers
        const scrapFactor = targetScrap / scrapTwap;
        const fluxFactor  = Math.max(1.0, Math.sqrt(fluxTwap / targetFlux));
        const rawMultiplier = scrapFactor * fluxFactor;
        const uncappedMultiplier = Math.min(Math.max(rawMultiplier, 1.0), ORACLE_MAX_MULTIPLIER);

        // Step-clamp circuit breaker: >50% per-cycle swing is clamped to ±50% instead of
        // freezing forever — blocks flash manipulation while still converging on genuine moves.
        const prevMultiplier = priceFeed.quest_cost_multiplier || 1.0;
        const isWarmup = scrapHistory.length < 2 || fluxHistory.length < 2;
        const swing = prevMultiplier > 0 ? Math.abs(uncappedMultiplier - prevMultiplier) / prevMultiplier : 0;
        const breakerTripped = !isWarmup && swing > ORACLE_MAX_CYCLE_CHANGE;

        let appliedMultiplier = uncappedMultiplier;
        if (breakerTripped) {
            const maxStepUp = Math.min(ORACLE_MAX_MULTIPLIER, prevMultiplier * (1 + ORACLE_MAX_CYCLE_CHANGE));
            const maxStepDown = Math.max(1.0, prevMultiplier * (1 - ORACLE_MAX_CYCLE_CHANGE));
            appliedMultiplier = uncappedMultiplier > prevMultiplier ? maxStepUp : maxStepDown;

            console.warn(`[QuestOracle] Circuit breaker clamped: prev=${prevMultiplier.toFixed(4)} target=${uncappedMultiplier.toFixed(4)} clamped=${appliedMultiplier.toFixed(4)} swing=${(swing * 100).toFixed(1)}%`);
            try {
                const { Webhook } = require('discord-webhook-node');
                if (process.env.SC_DISCORD_WEBHOOK) {
                    const hook = new Webhook(process.env.SC_DISCORD_WEBHOOK);
                    await hook.send(`⚠️ Quest oracle circuit breaker clamped: prev=${prevMultiplier.toFixed(4)} → target=${uncappedMultiplier.toFixed(4)} → clamped=${appliedMultiplier.toFixed(4)} (SCRAP=${scrapSpot} [${scrapRes.source}], FLUX=${fluxSpot} [${fluxRes.source}]).`);
                }
            } catch (webhookErr) {
                console.error('[QuestOracle] Discord alert failed:', webhookErr.message);
            }
        }

        const updateFields = {
            scrap_price_history: scrapHistory,
            flux_price_history:  fluxHistory,
            quest_oracle_updated_at: now,
            quest_target_price: targetScrap,
            quest_flux_target:  targetFlux,
            quest_cost_multiplier: appliedMultiplier,
            // scrap_usd is NOT written here — it's the USD price maintained by fetch_cost() in the API.
            // scrapSpot is the HIVE price; overwriting scrap_usd with it would corrupt the USD display.
        };

        await db.collection('price_feed').updateOne(
            { date: 'global' },
            { $set: updateFields },
            { upsert: false }
        );

        console.log(`[QuestOracle] Updated: SCRAP=${scrapSpot.toFixed(8)} (${scrapRes.source}) FLUX=${fluxSpot.toFixed(4)} (${fluxRes.source}) scrapFactor=${scrapFactor.toFixed(3)} fluxFactor=${fluxFactor.toFixed(3)} multiplier=${appliedMultiplier.toFixed(4)} (prev=${prevMultiplier.toFixed(4)}${breakerTripped ? ', clamped' : ''})`);
        return { appliedMultiplier, uncappedMultiplier, breakerTripped, scrapSpot, fluxSpot, scrapSource: scrapRes.source, fluxSource: fluxRes.source };
    } catch (err) {
        logError('LB_QUEST_ORACLE_FAIL', err, { fn: 'updateQuestOracle', service: 'LB' });
    }
}

// ─── Quest Board Generation ───────────────────────────────────────────────────

function weightedTierPick(rng, allowedTiers) {
    const pool = WEIGHTED_TIER_POOL.filter(t => allowedTiers.includes(t));
    if (pool.length === 0) return allowedTiers[Math.floor(rng() * allowedTiers.length)];
    return pool[Math.floor(rng() * pool.length)];
}

function pickTemplate(rng, templates, usedIds) {
    const available = templates.filter(t => !usedIds.has(String(t._id)));
    if (available.length === 0) return null;
    return available[Math.floor(rng() * available.length)];
}

// `quiet` suppresses the already-current line for the 30s board watcher, which would otherwise
// add ~2,880 lines a day and shorten the retained log window.
async function generateQuestBoard(quiet = false) {
    try {
        const db = ctx.client.db('terracore');
        const todayDate = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"

        const existing = await db.collection('quest-board').findOne({});
        if (existing && existing.date === todayDate) {
            if (!quiet) console.log('[QuestBoard] Board is current for ' + todayDate + ', skipping generation');
            return;
        }

        // Fetch all active templates
        const allTemplates = await db.collection('quest-templates').find({ active: true }).toArray();
        if (allTemplates.length === 0) {
            console.warn('[QuestBoard] No active quest templates found — board not generated');
            return;
        }

        const rng = seedrandom(todayDate);
        const usedIds = new Set();
        const slots = [];

        // Shuffle the 5 quest types
        const types = [...QUEST_TYPES];
        for (let i = types.length - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            [types[i], types[j]] = [types[j], types[i]];
        }

        // Tier assignments: slot 0 = T1/T2, slot 1 = T2/T3, slot 2 = T3+, slots 3-4 = weighted random
        const tierRules = [
            [1, 2],
            [2, 3],
            [3, 4, 5],
            null, // weighted random
            null,
        ];

        for (let i = 0; i < 5; i++) {
            const questType = types[i];
            let tier;
            if (tierRules[i]) {
                tier = tierRules[i][Math.floor(rng() * tierRules[i].length)];
            } else {
                tier = weightedTierPick(rng, [1, 2, 3, 4, 5]);
            }

            // Find templates matching this type + tier (excluding already used)
            const candidates = allTemplates.filter(t => t.quest_type === questType && t.tier === tier && !usedIds.has(String(t._id)));
            // If no templates for this exact type+tier, try other tiers for this type
            let template = candidates.length > 0
                ? candidates[Math.floor(rng() * candidates.length)]
                : pickTemplate(rng, allTemplates.filter(t => t.quest_type === questType), usedIds);

            if (!template) {
                console.warn(`[QuestBoard] No template found for type=${questType} tier=${tier}, skipping slot`);
                continue;
            }

            usedIds.add(String(template._id));
            slots.push({
                template_id: template._id,
                quest_type: template.quest_type,
                tier: template.tier,
                name: template.name,
                flavor: template.flavor || '',
                image_url: template.image_url || '',
                duration_hours: TIER_DURATION[template.tier],
                base_rolls: TIER_BASE_ROLLS[template.tier],
            });
        }

        // Bonus 6th slot: 10% legendary, 90% weighted random.
        // It must not repeat a quest_type+tier already on the board. The smart contract's slot
        // lock is keyed { username, board_date, quest_type, tier }, so a duplicate pair is
        // unstartable — and the client cannot tell the two cards apart, showing one quest's
        // timer on both. Excluding used pairs here is the root fix for both.
        const usedSlotKeys = new Set(slots.map(s => `${s.quest_type}-${s.tier}`));
        const bonusEligible = allTemplates.filter(t => !usedSlotKeys.has(`${t.quest_type}-${t.tier}`));

        const legendaryRoll = rng();
        let bonusTemplate = null;
        if (legendaryRoll < 0.10) {
            const legendaries = bonusEligible.filter(t => t.legendary === true && !usedIds.has(String(t._id)));
            if (legendaries.length > 0) {
                bonusTemplate = legendaries[Math.floor(rng() * legendaries.length)];
            }
        }
        if (!bonusTemplate) {
            bonusTemplate = pickTemplate(rng, bonusEligible, usedIds);
        }
        if (bonusTemplate) {
            usedIds.add(String(bonusTemplate._id));
            slots.push({
                template_id: bonusTemplate._id,
                quest_type: bonusTemplate.quest_type,
                tier: bonusTemplate.tier,
                name: bonusTemplate.name,
                flavor: bonusTemplate.flavor || '',
                image_url: bonusTemplate.image_url || '',
                duration_hours: TIER_DURATION[bonusTemplate.tier],
                base_rolls: TIER_BASE_ROLLS[bonusTemplate.tier],
            });
        }

        await db.collection('quest-board').replaceOne(
            {},
            { date: todayDate, slots, generated_at: Date.now() },
            { upsert: true }
        );

        console.log(`[QuestBoard] Generated board for ${todayDate} with ${slots.length} slots`);
    } catch (err) {
        logError('LB_QUEST_BOARD_FAIL', err, { fn: 'generateQuestBoard', service: 'LB' });
    }
}

// ─── Quest Expiry Cleanup ─────────────────────────────────────────────────────

async function cleanupExpiredQuests() {
    try {
        const db = ctx.client.db('terracore');
        const result = await db.collection('active-quests').deleteMany({ expires_at: { $lt: Date.now() } });
        if (result.deletedCount > 0) {
            console.log(`[QuestCleanup] Deleted ${result.deletedCount} expired quest(s)`);
        }
    } catch (err) {
        logError('LB_QUEST_CLEANUP_FAIL', err, { fn: 'cleanupExpiredQuests', service: 'LB' });
    }
}

// ─── Colonies Weekly 70% Pool & 5% Jackpot Settlement ─────────────────────────

// The jackpot draw is seeded with the id of the newest irreversible L1 block at settlement time.
// The old seed (week id + totals) was known to everyone before the week closed, so the winner could
// be worked out, and steered with a last-minute burn.
async function getJackpotBlock() {
    try {
        const props = await ctx.hive.api.getDynamicGlobalPropertiesAsync();
        const num = props.last_irreversible_block_num;
        const block = await ctx.hive.api.getBlockAsync(num);
        return block && block.block_id ? { num, id: block.block_id } : null;
    } catch (err) {
        return null;
    }
}

// Weeks locked by this version carry payout_version 2: the payout is stored as a plan of batches
// before anything is sent, so a week interrupted part-way is finished by a later cycle.
const PAYOUT_VERSION = 2;

// Sends the batches of a stored payout plan that have not been sent, then marks the week settled.
// A batch is marked 'sending' before its broadcast. If the outcome is unknown (timeout) it stays
// 'sending' and is never sent again automatically — the week is flagged needs_review instead.
// Returns the settlement result, or null while batches remain.
async function payColonyWeek(db, week, _issueManyToken) {
    const weeksCol = db.collection('colony-weeks');
    const plan = week.payout_plan;
    let needsReview = false;

    for (let i = 0; i < plan.chunks.length; i++) {
        const chunk = plan.chunks[i];
        if (chunk.status === 'sent') continue;
        if (chunk.status === 'sending') { needsReview = true; continue; }

        await weeksCol.updateOne({ _id: week._id }, { $set: { [`payout_plan.chunks.${i}.status`]: 'sending' } });
        try {
            const res = await _issueManyToken({
                hive: ctx.hive,
                wif: ctx.wif,
                account: 'terracore',
                symbol: 'SCRAP',
                recipients: chunk.recipients,
                isRaw: true,
                memo: `colony_pool_${week._id}`,
                delayMs: 0,
            });
            chunk.status = 'sent';
            chunk.trx_id = res[0]?.result?.id || null;
            await weeksCol.updateOne({ _id: week._id }, { $set: { [`payout_plan.chunks.${i}.status`]: 'sent', [`payout_plan.chunks.${i}.trx_id`]: chunk.trx_id } });
        } catch (err) {
            logError('LB_COLONY_POOL_FAIL', err, { fn: 'payColonyWeek', service: 'LB' });
            if (AMBIGUOUS_BROADCAST.test(err.message || '')) {
                chunk.status = 'sending';
                needsReview = true;
            } else {
                await weeksCol.updateOne({ _id: week._id }, { $set: { [`payout_plan.chunks.${i}.status`]: 'pending' } });
                break; // a definite rejection would repeat for the next batch too: try again next cycle
            }
        }
        if (i < plan.chunks.length - 1) await sleep(3000);
    }

    if (needsReview && !week.needs_review) {
        await weeksCol.updateOne({ _id: week._id }, { $set: { needs_review: true } });
        logError('LB_COLONY_POOL_UNCERTAIN', new Error(`week ${week._id}: a payout batch has an unknown outcome and was not re-sent`), { fn: 'payColonyWeek', service: 'LB' });
    }
    if (!plan.chunks.every(c => c.status === 'sent')) return null;

    const trxIds = plan.chunks.map(c => c.trx_id).filter(Boolean);
    await weeksCol.updateOne(
        { _id: week._id },
        {
            $set: {
                status: 'settled',
                pool_scrap: plan.pool_scrap,
                jackpot_scrap: plan.jackpot_scrap,
                share_pool_scrap: plan.share_pool_scrap,
                jackpot_winner: plan.jackpot_winner,
                jackpot_block_num: plan.jackpot_block_num,
                jackpot_block_id: plan.jackpot_block_id,
                payout_count: plan.payout_count,
                payout_total: plan.payout_total,
                payout_trx_ids: trxIds,
                settled_at: Date.now(),
            },
        }
    );
    return { weekId: week._id, poolScrap: plan.pool_scrap, payoutTotal: plan.payout_total, payouts: plan.payout_count, jackpotWinner: plan.jackpot_winner, trxIds };
}

async function settleColonyWeek({ db: dbOverride, now = Date.now(), _issueManyToken = issueManyToken, _getJackpotBlock = getJackpotBlock } = {}) {
    try {
        const db = dbOverride || ctx.client.db('terracore');
        const weeksCol = db.collection('colony-weeks');
        const entriesCol = db.collection('colony-week-entries');
        const settledResults = [];

        // Finish weeks an earlier cycle locked but did not complete.
        const unfinished = await weeksCol.find({ status: 'settling', payout_version: PAYOUT_VERSION }).toArray();
        for (const week of unfinished) {
            if (!week.payout_plan) {
                // Stopped between the lock and the plan: nothing was sent, so it is settled again below.
                await weeksCol.updateOne({ _id: week._id, status: 'settling', payout_plan: { $exists: false } }, { $set: { status: 'open' } });
                continue;
            }
            const resumed = await payColonyWeek(db, week, _issueManyToken);
            if (resumed) {
                console.log(`[ColonyPool] Week ${week._id} settled after resuming: ${resumed.payoutTotal} SCRAP paid to ${resumed.payouts} players`);
                settledResults.push(resumed);
            }
        }

        // Find any prior open week whose Sunday 00:00 UTC end time has passed
        const dueWeeks = await weeksCol.find({ status: 'open', week_end: { $lte: now } }).sort({ week_start: 1 }).toArray();
        if (dueWeeks.length === 0) return settledResults;

        // Read before any week is locked, so a failed lookup just means "settle next cycle".
        const jackpotBlock = await _getJackpotBlock();
        if (!jackpotBlock) {
            console.warn('[ColonyPool] Could not read an L1 block for the jackpot seed — settling next cycle');
            return settledResults;
        }

        for (const week of dueWeeks) {
            // Atomically claim week so concurrent restarts can never double-pay
            const lock = await weeksCol.findOneAndUpdate(
                { _id: week._id, status: 'open' },
                { $set: { status: 'settling', settling_started_at: now, payout_version: PAYOUT_VERSION } }
            );
            const lockedDoc = lock && (lock.value !== undefined ? lock.value : lock);
            if (!lockedDoc) continue;

            const totalBurned = Number(week.total_scrap_burned || 0);
            const poolScrap = Math.floor(totalBurned * COLONY_COSTS.poolShare);
            const entries = await entriesCol
                .find({ week_id: week._id })
                .sort({ username: 1, planet: 1 })
                .toArray();

            const totalScore = entries.reduce((sum, e) => sum + Number(e.score || 0), 0);
            const totalTickets = entries.reduce((sum, e) => sum + Number(e.tickets || 0), 0);

            if (poolScrap <= 0 || entries.length === 0 || (totalScore <= 0 && totalTickets <= 0)) {
                await weeksCol.updateOne(
                    { _id: week._id },
                    {
                        $set: {
                            status: 'settled',
                            pool_scrap: poolScrap,
                            jackpot_scrap: 0,
                            share_pool_scrap: 0,
                            jackpot_winner: null,
                            payout_count: 0,
                            payout_total: 0,
                            payout_trx_ids: [],
                            settled_at: Date.now(),
                        },
                    }
                );
                console.log(`[ColonyPool] Week ${week._id} settled with 0 payouts (burn=${totalBurned}, entries=${entries.length})`);
                settledResults.push({ weekId: week._id, poolScrap: 0, payouts: 0 });
                continue;
            }

            const jackpotScrap = Math.floor(poolScrap * COLONY_COSTS.jackpotShare);
            const sharePoolScrap = poolScrap - jackpotScrap;

            // 1. Seeded weighted jackpot draw across entries (by tickets)
            let jackpotWinner = null;
            if (jackpotScrap > 0 && totalTickets > 0) {
                const rng = seedrandom(`colony-jackpot:${week._id}:${jackpotBlock.id}:${totalBurned}:${totalTickets}`);
                let roll = rng() * totalTickets;
                for (const e of entries) {
                    const t = Number(e.tickets || 0);
                    if (t <= 0) continue;
                    roll -= t;
                    if (roll <= 0) {
                        jackpotWinner = {
                            username: e.username,
                            planet: e.planet,
                            tickets: t,
                            total_tickets: totalTickets,
                            amount: jackpotScrap,
                        };
                        break;
                    }
                }
                if (!jackpotWinner) {
                    const fallback = entries.find(e => Number(e.tickets || 0) > 0);
                    if (fallback) {
                        jackpotWinner = {
                            username: fallback.username,
                            planet: fallback.planet,
                            tickets: Number(fallback.tickets || 0),
                            total_tickets: totalTickets,
                            amount: jackpotScrap,
                        };
                    }
                }
            }

            // 2. Aggregate score per player for 95% pro-rata split
            const scoreByUser = new Map();
            for (const e of entries) {
                const sc = Number(e.score || 0);
                if (sc <= 0) continue;
                scoreByUser.set(e.username, (scoreByUser.get(e.username) || 0) + sc);
            }

            const payoutByUser = new Map();
            if (sharePoolScrap > 0 && totalScore > 0) {
                for (const [username, userScore] of scoreByUser.entries()) {
                    const share = Math.floor((sharePoolScrap * userScore) / totalScore);
                    if (share > 0) payoutByUser.set(username, share);
                }
            }
            if (jackpotWinner && jackpotWinner.amount > 0) {
                payoutByUser.set(
                    jackpotWinner.username,
                    (payoutByUser.get(jackpotWinner.username) || 0) + jackpotWinner.amount
                );
            }

            const recipients = Array.from(payoutByUser.entries())
                .filter(([, amt]) => amt > 0)
                .sort((a, b) => a[0].localeCompare(b[0]))
                .map(([to, amount]) => [to, amount]);

            const payoutTotal = recipients.reduce((s, [, amt]) => s + amt, 0);

            // Hard safety invariant: minted total can NEVER exceed 70% of colony burn
            if (payoutTotal > poolScrap) {
                throw new Error(`[ColonyPool] Refusing payout: payoutTotal (${payoutTotal}) > poolScrap (${poolScrap})`);
            }

            // Store the whole payout as a plan of batches before sending anything.
            const payoutPlan = {
                pool_scrap: poolScrap,
                jackpot_scrap: jackpotScrap,
                share_pool_scrap: sharePoolScrap,
                jackpot_winner: jackpotWinner,
                jackpot_block_num: jackpotBlock.num,
                jackpot_block_id: jackpotBlock.id,
                payout_count: recipients.length,
                payout_total: payoutTotal,
                chunks: chunkIssueMany({ symbol: 'SCRAP', recipients, memo: `colony_pool_${week._id}` })
                    .map(payload => ({ recipients: payload.recipients, status: 'pending', trx_id: null })),
            };
            await weeksCol.updateOne({ _id: week._id }, { $set: { payout_plan: payoutPlan } });

            const paid = await payColonyWeek(db, { ...week, payout_plan: payoutPlan }, _issueManyToken);
            if (!paid) {
                console.warn(`[ColonyPool] Week ${week._id} payout not finished — it resumes next cycle`);
                continue;
            }
            const trxIds = paid.trxIds;

            // Announce weekly pool & jackpot winner in Discord (best-effort)
            const hookUrl = process.env.SC_DISCORD_WEBHOOK_3 || process.env.SC_DISCORD_WEBHOOK;
            if (hookUrl && jackpotWinner) {
                const pl = getPlanet(jackpotWinner.planet);
                const planetLabel = pl ? pl.name : jackpotWinner.planet;
                try {
                    await fetchWithTimeout(hookUrl, 8000, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            embeds: [{
                                title: `🏆 Weekly Colony Pool Settled (${week._id})`,
                                color: 0xfbbf24,
                                description: `**@${jackpotWinner.username}**'s **${planetLabel}** colony won the 5% Weekly Jackpot of **${jackpotWinner.amount.toLocaleString()} SCRAP**!`,
                                fields: [
                                    { name: 'Total Pool (70% Burn)', value: `${payoutTotal.toLocaleString()} SCRAP`, inline: true },
                                    { name: 'Colony Runners Paid', value: String(recipients.length), inline: true },
                                    { name: 'Winning Tickets', value: `${Number(jackpotWinner.tickets).toFixed(2)} / ${Number(totalTickets).toFixed(2)}`, inline: true },
                                ],
                                timestamp: new Date().toISOString(),
                            }],
                        }),
                    });
                } catch (hookErr) {
                    console.warn('[ColonyPool] Discord webhook failed:', hookErr.message);
                }
            }

            console.log(`[ColonyPool] Week ${week._id} settled: ${payoutTotal} SCRAP paid to ${recipients.length} players (jackpot=${jackpotWinner?.username || 'none'})`);
            settledResults.push({ weekId: week._id, poolScrap, payoutTotal, payouts: recipients.length, jackpotWinner, trxIds });
        }

        return settledResults;
    } catch (err) {
        logError('LB_COLONY_POOL_FAIL', err, { fn: 'settleColonyWeek', service: 'LB' });
        return [];
    }
}

// ─── Main Cycle ───────────────────────────────────────────────────────────────

async function runCycle() {
    console.log('\n[1/6] Managing FLUX...');
    await manageFlux();

    console.log('\n[2/6] Distributing rewards...');
    await getRewards();

    console.log('\n[3/6] Distributing revenue...');
    await distributeRevenue();

    console.log('\n[4/6] Updating quest oracle...');
    await updateQuestOracle();

    console.log('\n[5/6] Generating quest board + cleanup...');
    await generateQuestBoard();
    await cleanupExpiredQuests();

    console.log('\n[6/6] Settling weekly Colony SCRAP pool...');
    await settleColonyWeek();
}

module.exports = { runCycle, generateQuestBoard, manageFlux, getRewards, distributeRevenue, updateQuestOracle, settleColonyWeek };
