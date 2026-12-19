/* eslint-disable no-console */
// Unit & integration test suite for Colonies Stage 1 (in-memory Mongo mock — no live DB needed).
const assert = require('assert');
const {
    COLONY_PLANETS,
    COLONY_COSTS,
    calcFoundCost,
    calcShiftCost,
    calcFuseCost,
    calcUpgradeCost,
    calcReactorFluxCost,
    calcReactorBonus,
    getWeekBounds,
    isColonyBetaAllowed,
} = require('../shared/colonies-config');
const { chunkIssueMany, computeCandleVwap, getOracleMarketPrice } = require('../shared/hivedex');
const {
    foundColony,
    startColonyShift,
    attachReactorBoost,
    upgradeColonyBuilding,
    fuseColonyCore,
    craftColonyGear,
    upgradeColonyGearRarity,
    brewColonyPotion,
    creditCore,
} = require('../services/hive-engine/lib/colonies');
const { collectColonyShifts, rollShiftRewards, mintPlanetArtifact, claimColonyCodexReward } = require('../services/smart-contract/lib/colonies');
const { getPlayerSetBonuses, getPlayerLandmarks } = require('../shared/colony-bonuses');
const { settleColonyWeek, updateQuestOracle } = require('../services/lb-rewards/cycle');

// ─── Minimal In-Memory MongoDB Mock ───────────────────────────────────────────

function getNested(obj, path) {
    return path.split('.').reduce((cur, k) => (cur && cur[k] !== undefined ? cur[k] : undefined), obj);
}

function setNested(obj, path, val) {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
}

function matchesQuery(doc, query = {}) {
    for (const [key, cond] of Object.entries(query)) {
        const val = getNested(doc, key);
        if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
            if ('$ne' in cond) {
                if (Array.isArray(val)) {
                    if (val.includes(cond.$ne)) return false;
                } else if (val === cond.$ne) {
                    return false;
                }
            }
            if ('$in' in cond && !cond.$in.includes(val)) return false;
            if ('$lte' in cond && !(val <= cond.$lte)) return false;
            if ('$lt' in cond && !(val < cond.$lt)) return false;
            if ('$gte' in cond && !(val >= cond.$gte)) return false;
            if ('$gt' in cond && !(val > cond.$gt)) return false;
        } else {
            if (val !== cond) return false;
        }
    }
    return true;
}

function applyUpdate(doc, update, isInsert) {
    if (isInsert && update.$setOnInsert) {
        for (const [k, v] of Object.entries(update.$setOnInsert)) {
            if (getNested(doc, k) === undefined) setNested(doc, k, JSON.parse(JSON.stringify(v)));
        }
    }
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
            setNested(doc, k, JSON.parse(JSON.stringify(v)));
        }
    }
    if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
            const cur = Number(getNested(doc, k) || 0);
            setNested(doc, k, cur + v);
        }
    }
    if (update.$addToSet) {
        for (const [k, v] of Object.entries(update.$addToSet)) {
            const cur = getNested(doc, k);
            const arr = Array.isArray(cur) ? cur : [];
            if (!arr.includes(v)) arr.push(v);
            setNested(doc, k, arr);
        }
    }
}

function createMockDb() {
    const collections = new Map();
    let seq = 1;

    function getCol(name) {
        if (!collections.has(name)) collections.set(name, []);
        const rows = collections.get(name);
        return {
            async findOne(q) {
                const hit = rows.find(r => matchesQuery(r, q));
                return hit ? JSON.parse(JSON.stringify(hit)) : null;
            },
            find(q = {}) {
                let res = rows.filter(r => matchesQuery(r, q)).map(r => JSON.parse(JSON.stringify(r)));
                const cursor = {
                    sort(spec) {
                        const keys = Object.entries(spec);
                        res.sort((a, b) => {
                            for (const [k, dir] of keys) {
                                const av = getNested(a, k);
                                const bv = getNested(b, k);
                                if (av < bv) return dir < 0 ? 1 : -1;
                                if (av > bv) return dir < 0 ? -1 : 1;
                            }
                            return 0;
                        });
                        return cursor;
                    },
                    async toArray() { return res; },
                };
                return cursor;
            },
            async insertOne(doc) {
                const copy = JSON.parse(JSON.stringify(doc));
                if (copy._id === undefined) copy._id = `id_${seq++}`;
                rows.push(copy);
                return { insertedId: copy._id };
            },
            async updateOne(q, update, opts = {}) {
                const idx = rows.findIndex(r => matchesQuery(r, q));
                if (idx >= 0) {
                    applyUpdate(rows[idx], update, false);
                    return { matchedCount: 1, modifiedCount: 1 };
                }
                if (opts.upsert) {
                    const base = {};
                    for (const [k, v] of Object.entries(q)) {
                        if (!(v && typeof v === 'object')) setNested(base, k, v);
                    }
                    if (base._id === undefined) base._id = `id_${seq++}`;
                    applyUpdate(base, update, true);
                    rows.push(base);
                    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
                }
                return { matchedCount: 0, modifiedCount: 0 };
            },
            async findOneAndUpdate(q, update, opts = {}) {
                let idx = rows.findIndex(r => matchesQuery(r, q));
                if (idx < 0) {
                    if (!opts.upsert) return { value: null };
                    const base = {};
                    for (const [k, v] of Object.entries(q)) {
                        if (!(v && typeof v === 'object')) setNested(base, k, v);
                    }
                    if (base._id === undefined) base._id = `id_${seq++}`;
                    applyUpdate(base, update, true);
                    rows.push(base);
                    return { value: JSON.parse(JSON.stringify(base)) };
                }
                const before = JSON.parse(JSON.stringify(rows[idx]));
                applyUpdate(rows[idx], update, false);
                const after = JSON.parse(JSON.stringify(rows[idx]));
                return { value: (opts.returnDocument === 'after' || opts.returnOriginal === false) ? after : before };
            },
            _rows: rows,
        };
    }

    return { collection: getCol };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

async function run() {
    // 1. Math & Draft 5 Constants
    const oracle = 5.837;
    const tc = COLONY_PLANETS[0];
    const oc = COLONY_PLANETS[1];
    const sol = COLONY_PLANETS[5];

    assert.strictEqual(calcFoundCost(tc, oracle), Math.ceil(300 * 1 * oracle));
    assert.strictEqual(calcShiftCost(tc, oracle), Math.ceil(80 * 1 * oracle));
    assert.strictEqual(calcFuseCost(tc, 1, oracle), Math.ceil(100 * 1 * oracle));
    assert.strictEqual(calcUpgradeCost(tc, 'command', 1, oracle), Math.ceil(60 * 1 * oracle));
    assert.strictEqual(calcUpgradeCost(tc, 'drill', 2, oracle), Math.ceil(40 * 4 * oracle));
    assert.strictEqual(calcUpgradeCost(tc, 'command', 10, oracle), null);
    assert.strictEqual(calcReactorFluxCost(tc), 0.015);
    assert.strictEqual(calcReactorFluxCost(oc), 0.0225);
    assert.deepStrictEqual(calcReactorBonus(1), { shardBonus: 0.35, coreBonus: 0.25, ticketMult: 2.0 });
    assert.deepStrictEqual(calcReactorBonus(5), { shardBonus: 0.55, coreBonus: 0.45, ticketMult: 2.5 });
    assert.deepStrictEqual(calcReactorBonus(10), { shardBonus: 0.80, coreBonus: 0.70, ticketMult: 3.0 });

    // chunkIssueMany
    const chunks = chunkIssueMany({
        symbol: 'SCRAP',
        recipients: [['crypt0gnome', 1000], ['alice', 500]],
        memo: 'colony_pool_2026-12-13',
    });
    assert.strictEqual(chunks.length, 1);
    assert.strictEqual(chunks[0].op, 'token.issue_many');
    assert.strictEqual(chunks[0].recipients.length, 2);
    assert.strictEqual(chunks[0].recipients[0][1], '100000000000');

    // 2. Beta gating
    const db = createMockDb();
    await db.collection('price_feed').insertOne({
        date: 'global',
        quest_cost_multiplier: 5.0,
        colony_beta_enabled: true,
        colony_beta_users: ['crypt0gnome'],
    });
    await db.collection('players').insertOne({ username: 'crypt0gnome', level: 20, hiveEngineStake: 50000, version: 1 });
    await db.collection('players').insertOne({ username: 'outsider', level: 20, hiveEngineStake: 50000, version: 1 });

    assert.strictEqual(await isColonyBetaAllowed(db, 'crypt0gnome'), true);
    assert.strictEqual(await isColonyBetaAllowed(db, 'outsider'), false);

    // Non-beta rejected
    const blocked = await foundColony('outsider', 'terracore', 1500, 'tx_block', { db });
    assert.strictEqual(blocked, null);

    // 3. Found Terracore colony (300 * 5 = 1500 SCRAP; 1% slippage = 1485)
    const underpaid = await foundColony('crypt0gnome', 'terracore', 1400, 'tx_low', { db });
    assert.strictEqual(underpaid, null);

    const t0 = Date.UTC(2026, 11, 14, 12, 0, 0); // Monday in week 2026-12-13
    const colTc = await foundColony('crypt0gnome', 'terracore', 1500, 'tx_found_tc', { db, now: t0 });
    assert(colTc && colTc.planet === 'terracore' && colTc.buildings.command === 1);

    // Cannot found Oceana before Terracore Command Center L5
    const earlyOc = await foundColony('crypt0gnome', 'oceana', 3000, 'tx_early_oc', { db, now: t0 });
    assert.strictEqual(earlyOc, null);

    // 4. Start shift + bundled Reactor FLUX boost in same tx
    const shiftTxId = 'tx_shift_1';
    const shift = await startColonyShift('crypt0gnome', 'terracore', 'steady', 400, shiftTxId, {
        db,
        now: t0,
        _getStake: async () => 5000,
    });
    assert(shift && shift.type === 'steady' && shift.reactor_boosted === false);

    const boosted = await attachReactorBoost('crypt0gnome', 'terracore', 0.015, shiftTxId, { db, now: t0 + 1000 });
    assert(boosted && boosted.reactor_level === 1 && boosted.bonus.ticketMult === 2.0);

    // Cannot collect before 22h
    const earlyCollect = await collectColonyShifts('crypt0gnome', 'all', 100, 'tx_early_col', { db, now: t0 + 10000 });
    assert.strictEqual(earlyCollect.length, 0);

    // Collect after 22h
    const t22 = t0 + 22 * 3600 * 1000 + 1000;
    const collected = await collectColonyShifts('crypt0gnome', 'all', 1000, 'tx_collect_1', { db, now: t22 });
    assert.strictEqual(collected.length, 1);
    assert(collected[0].shards >= 27, `Expected boosted steady shards >= 27, got ${collected[0].shards}`);
    assert.strictEqual(collected[0].tickets_delta, 2.0);

    // Replay collect does nothing (shift cleared)
    const replay = await collectColonyShifts('crypt0gnome', 'all', 1000, 'tx_collect_1', { db, now: t22 });
    assert.strictEqual(replay.length, 0);

    // 5. Building upgrades & Command Center cap
    const blockedDrill = await upgradeColonyBuilding('crypt0gnome', 'terracore', 'drill', 200, 'tx_up_fail', { db, now: t22 });
    assert.strictEqual(blockedDrill, null, 'Drill L1 cannot upgrade past Command L1');

    const upCmd = await upgradeColonyBuilding('crypt0gnome', 'terracore', 'command', 300, 'tx_up_cmd2', { db, now: t22 });
    assert(upCmd && upCmd.level === 2);

    const upDrill = await upgradeColonyBuilding('crypt0gnome', 'terracore', 'drill', 200, 'tx_up_drill2', { db, now: t22 });
    assert(upDrill && upDrill.level === 2);

    // Upgrade Command Center to L5 so Oceana unlocks
    await upgradeColonyBuilding('crypt0gnome', 'terracore', 'command', calcUpgradeCost(tc, 'command', 2, 5), 'tx_c3', { db, now: t22 });
    await upgradeColonyBuilding('crypt0gnome', 'terracore', 'command', calcUpgradeCost(tc, 'command', 3, 5), 'tx_c4', { db, now: t22 });
    await upgradeColonyBuilding('crypt0gnome', 'terracore', 'command', calcUpgradeCost(tc, 'command', 4, 5), 'tx_c5', { db, now: t22 });

    const colOc = await foundColony('crypt0gnome', 'oceana', calcFoundCost(oc, 5), 'tx_found_oc', { db, now: t22 });
    assert(colOc && colOc.planet === 'oceana');

    // Stake licence check on Oceana (needs 2500 staked SCRAP)
    const lowStakeShift = await startColonyShift('crypt0gnome', 'oceana', 'deep', calcShiftCost(oc, 5), 'tx_oc_fail', {
        db,
        now: t22,
        _getStake: async () => 1000,
    });
    assert.strictEqual(lowStakeShift, null);

    const okStakeShift = await startColonyShift('crypt0gnome', 'oceana', 'deep', calcShiftCost(oc, 5), 'tx_oc_ok', {
        db,
        now: t22,
        _getStake: async () => 2500,
    });
    assert(okStakeShift && okStakeShift.type === 'deep');

    // 6. Fuse Core (give 150 shards, fuse 1x Dune Core for 100 shards + 500 SCRAP)
    await db.collection('colonies').updateOne({ username: 'crypt0gnome', planet: 'terracore' }, { $set: { shards: 150 } });
    const fused = await fuseColonyCore('crypt0gnome', 'terracore', 1, 500, 'tx_fuse_1', { db, now: t22 });
    assert(fused && fused.core_type === 'dune_core' && fused.qty === 1);
    const afterCol = await db.collection('colonies').findOne({ username: 'crypt0gnome', planet: 'terracore' });
    assert.strictEqual(afterCol.shards, 50);
    const coreDoc = await db.collection('cores').findOne({ username: 'crypt0gnome', type: 'dune_core' });
    assert(coreDoc && coreDoc.amount >= 1 && coreDoc.market && coreDoc.market.listed === false);

    // 7. Weekly 70% pool + 5% jackpot settlement via token.issue_many
    const { weekId, weekEnd } = getWeekBounds(t0);
    const issuedCalls = [];
    const settled = await settleColonyWeek({
        db,
        now: weekEnd + 1000,
        _getJackpotBlock: async () => ({ num: 1, id: 'test-block-id' }),
        _issueManyToken: async (args) => {
            issuedCalls.push(args);
            return [{ result: { id: 'tx_weekly_payout_1' } }];
        },
    });
    assert.strictEqual(settled.length, 1);
    assert.strictEqual(settled[0].weekId, weekId);
    assert.strictEqual(issuedCalls.length, 1);
    assert.strictEqual(issuedCalls[0].symbol, 'SCRAP');
    assert.strictEqual(issuedCalls[0].recipients[0][0], 'crypt0gnome');
    const weekDoc = await db.collection('colony-weeks').findOne({ _id: weekId });
    assert.strictEqual(weekDoc.status, 'settled');
    assert(weekDoc.payout_total <= Math.floor(weekDoc.total_scrap_burned * COLONY_COSTS.poolShare));
    assert(weekDoc.jackpot_winner && weekDoc.jackpot_winner.username === 'crypt0gnome');

    // Idempotent second run does nothing
    const settledAgain = await settleColonyWeek({
        db,
        now: weekEnd + 5000,
        _issueManyToken: async () => { throw new Error('Should not re-issue settled week'); },
    });
    assert.strictEqual(settledAgain.length, 0);

    // 8. Check rollShiftRewards deterministic & Expedition EV
    const r1 = rollShiftRewards(sol, { buildings: { drill: 10, lab: 10, reactor: 10 } }, { type: 'expedition', reactor_boosted: true, drill_level: 10, lab_level: 10, reactor_level: 10 }, 'seed-abc');
    const r2 = rollShiftRewards(sol, { buildings: { drill: 10, lab: 10, reactor: 10 } }, { type: 'expedition', reactor_boosted: true, drill_level: 10, lab_level: 10, reactor_level: 10 }, 'seed-abc');
    assert.deepStrictEqual(r1, r2);
    assert.strictEqual(r1.ticketMult, 3.0);

    // 9. Oracle hardening: 24h candle VWAP wash-trade resistance & fallback
    const tNow = Date.UTC(2026, 11, 18, 15, 0, 0);
    const candles = [
        // 100 HIVE legit trade at 0.00005 HIVE/SCRAP (2,000,000 SCRAP)
        { timestamp: '2026-12-18T12:00:00', volume_hive: '100000', volume_token: '200000000000000' },
        // 0.100 HIVE wash trade at 10x price (0.0005 HIVE/SCRAP -> 200 SCRAP)
        { timestamp: '2026-12-18T14:55:00', volume_hive: '100', volume_token: '20000000000' },
    ];
    const vwap = computeCandleVwap(candles, { nowMs: tNow });
    assert(vwap && Math.abs(vwap - 0.000050045) < 1e-7, `Wash trade should barely move VWAP, got ${vwap}`);

    // Below 1 HIVE min volume -> returns null and falls back to last_price_hive
    const lowVol = computeCandleVwap([{ timestamp: '2026-12-18T14:55:00', volume_hive: '500', volume_token: '1000000000000' }], { nowMs: tNow });
    assert.strictEqual(lowVol, null);
    const fallbackRes = await getOracleMarketPrice('SCRAP', { last_price_hive: 0.00006 }, {
        nowMs: tNow,
        _getMarketCandles: async () => ({ candles: [] }),
    });
    assert.strictEqual(fallbackRes.source, 'last_price');
    assert.strictEqual(fallbackRes.price, 0.00006);

    // 10. Oracle hardening: circuit-breaker ±50% step clamp converges instead of deadlocking
    const oDb = createMockDb();
    await oDb.collection('price_feed').insertOne({
        date: 'global',
        quest_cost_multiplier: 5.0,
        quest_target_price: 0.0003,
        quest_flux_target: 3.0,
        scrap_price_history: [0.00006, 0.00006, 0.00006, 0.00006, 0.00006, 0.00006],
        flux_price_history: [1.0, 1.0, 1.0, 1.0, 1.0, 1.0],
        quest_oracle_updated_at: 0,
    });
    // Suppose SCRAP dumps 10x (0.000006 -> target mult skyrockets); should clamp to +50% (7.5x), not freeze at 5.0!
    // Force full history jump to test >50% swing directly:
    await oDb.collection('price_feed').updateOne(
        { date: 'global' },
        { $set: { scrap_price_history: [0.000015, 0.000015, 0.000015, 0.000015, 0.000015] } }
    );
    const step1 = await updateQuestOracle({
        db: oDb,
        now: tNow,
        _getMarkets: async () => ({ markets: [{ symbol: 'SCRAP', last_price_hive: 0.000015 }, { symbol: 'FLUX', last_price_hive: 1.0 }] }),
        _getOracleMarketPrice: async (sym) => ({ price: sym === 'SCRAP' ? 0.000015 : 1.0, source: 'vwap_24h' }),
    });
    assert.strictEqual(step1.breakerTripped, true);
    assert.strictEqual(step1.appliedMultiplier, 7.5, 'Should step-clamp up by +50% from 5.0 to 7.5');
    // Second 4h cycle continues converging (7.5 -> 11.25) instead of staying stuck!
    const step2 = await updateQuestOracle({
        db: oDb,
        now: tNow + 5 * 3600 * 1000,
        _getMarkets: async () => ({ markets: [{ symbol: 'SCRAP', last_price_hive: 0.000015 }, { symbol: 'FLUX', last_price_hive: 1.0 }] }),
        _getOracleMarketPrice: async (sym) => ({ price: sym === 'SCRAP' ? 0.000015 : 1.0, source: 'vwap_24h' }),
    });
    assert.strictEqual(step2.appliedMultiplier, 11.25, 'Should keep converging to 11.25 on next cycle');

    // 11. Stage 2 & 3: Landmarks, Gear Crafting (first-2 discount + lower-planet Core), Rarity Upgrade, Potions, Artifacts, Codex
    // Landmark 0->1 on Terracore (Vault)
    const upVault = await upgradeColonyBuilding('crypt0gnome', 'terracore', 'landmark', 300, 'tx_vault1', { db, now: t22 });
    assert(upVault && upVault.building === 'landmark' && upVault.level === 1);
    const lm = await getPlayerLandmarks(db, 'crypt0gnome');
    assert.strictEqual(lm.levels.vault, 1);
    assert.strictEqual(lm.vaultProtectionPct, 0.04);

    // Craft 1st & 2nd Oceana pieces (discounted: 2 tide_core + 1 dune_core + 200*1.5*5 = 1500 SCRAP)
    await creditCore(db, 'crypt0gnome', 'tide_core', 10);
    await creditCore(db, 'crypt0gnome', 'dune_core', 10);
    const ocPiece1 = await craftColonyGear('crypt0gnome', 'oceana', 'weapon', 1500, 'tx_craft_oc1', { db, now: t22 });
    assert(ocPiece1 && ocPiece1.colony_set === 'leviathan' && ocPiece1.id === 5005 && ocPiece1.print === 1);
    assert(ocPiece1.attributes.defense > 0, 'Leviathan piece must guarantee forced defense stat');
    const ocPiece2 = await craftColonyGear('crypt0gnome', 'oceana', 'armor', 1500, 'tx_craft_oc2', { db, now: t22 });
    assert(ocPiece2 && ocPiece2.colony_set === 'leviathan' && ocPiece2.id === 5006);
    // 3rd piece costs 6 tide_core + 2 dune_core + 600*1.5*5 = 4500 SCRAP
    const ocPiece3Under = await craftColonyGear('crypt0gnome', 'oceana', 'ship', 1500, 'tx_craft_oc3_low', { db, now: t22 });
    assert.strictEqual(ocPiece3Under, null, '3rd piece must not get first-2 discount');
    const ocPiece3 = await craftColonyGear('crypt0gnome', 'oceana', 'ship', 4500, 'tx_craft_oc3', { db, now: t22 });
    assert(ocPiece3 && ocPiece3.id === 5007);

    // Set bonus check (2/3/5 Leviathan equipped)
    const setBon = await getPlayerSetBonuses(db, {
        username: 'crypt0gnome',
        items: {
            weapon: { item_equipped: true, item_number: ocPiece1.item_number, item_id: 5005, colony_set: 'leviathan' },
            armor:  { item_equipped: true, item_number: ocPiece2.item_number, item_id: 5006, colony_set: 'leviathan' },
            ship:   { item_equipped: true, item_number: ocPiece3.item_number, item_id: 5007, colony_set: 'leviathan' },
        },
    });
    assert.strictEqual(setBon.leviathanStealReduction, 0.30, '3pc Leviathan gives 30% steal reduction');

    // Rarity upgrade common -> uncommon on Terracore piece (5 dune_core + 500*5 = 2500 SCRAP)
    const tcPiece1 = await craftColonyGear('crypt0gnome', 'terracore', 'weapon', 1000, 'tx_craft_tc1', { db, now: t22 });
    await db.collection('items').updateOne({ item_number: tcPiece1.item_number }, { $set: { rarity: 'common' } });
    await creditCore(db, 'crypt0gnome', 'dune_core', 5);
    const upRar = await upgradeColonyGearRarity('crypt0gnome', tcPiece1.item_number, 2500, 'tx_rar_tc1', { db, now: t22 });
    assert(upRar && upRar.to_rarity === 'uncommon');
    const upgradedItem = await db.collection('items').findOne({ item_number: tcPiece1.item_number });
    assert.strictEqual(upgradedItem.cores_invested.dune_core, 7);

    // Brew Potion: Oceana Protection (150 shards + 25*1.5*5 = 188 SCRAP, hard cap 1/week)
    await db.collection('colonies').updateOne({ username: 'crypt0gnome', planet: 'oceana' }, { $set: { shards: 400 } });
    const brew1 = await brewColonyPotion('crypt0gnome', 'oceana', 188, 'tx_brew1', { db, now: t22 });
    assert(brew1 && brew1.potion_type === 'protection_consumable' && brew1.shards_spent === 150);
    const brew2 = await brewColonyPotion('crypt0gnome', 'oceana', 188, 'tx_brew2', { db, now: t22 });
    assert.strictEqual(brew2, null, 'Protection potion must be hard-capped at 1 brew/week');

    // Artifact mint + Codex claim
    const art = await mintPlanetArtifact(db, 'crypt0gnome', tc, t22);
    assert(art && art.id === 6000 && art.is_artifact === true && art.print === 1);
    // Complete Terracore set in codex & claim title + 3 Dune Cores
    await db.collection('colony-codex').updateOne(
        { username: 'crypt0gnome' },
        { $set: { gear_ids: [5000, 5001, 5002, 5003, 5004] } }
    );
    const claimedCodex = await claimColonyCodexReward('crypt0gnome', 'terracore', 1001, 'tx_codex_tc', { db, now: t22 });
    assert(claimedCodex && claimedCodex.title === 'Sandworm Warden' && claimedCodex.cores === 3);
    const claimedAgain = await claimColonyCodexReward('crypt0gnome', 'terracore', 1002, 'tx_codex_tc2', { db, now: t22 });
    assert.strictEqual(claimedAgain, null, 'Cannot claim same Codex set twice');

    console.log('ALL COLONIES STAGE 1+2+3 SMART CONTRACT TESTS PASSED!');
}

run().catch(err => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
