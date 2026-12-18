const seedrandom = require('seedrandom');
const ctx = require('../context');
const { createSeed } = require('../../../shared/rng');
const {
    COLONY_BUILDINGS,
    COLONY_SHIFTS,
    getPlanet,
    calcReactorBonus,
    getWeekBounds,
    isColonyBetaAllowed,
} = require('../../../shared/colonies-config');
const { creditCore } = require('../../hive-engine/lib/colonies');
const { logError } = require('../../../shared/error-logger');

function getTodayDateString() {
    return new Date().toISOString().split('T')[0];
}

function rollShiftRewards(planet, colony, shift, seedStr) {
    const shiftDef = COLONY_SHIFTS[shift.type];
    if (!shiftDef) return { shards: 0, coreDropped: false, empty: true, ticketMult: 1 };

    const rng = seedrandom(seedStr);
    const drillLevel = Math.max(1, Math.min(10, shift.drill_level || colony.buildings?.drill || 1));
    const labLevel = Math.max(1, Math.min(10, shift.lab_level || colony.buildings?.lab || 1));
    const reactorBoosted = Boolean(shift.reactor_boosted);
    const reactorLevel = Math.max(1, Math.min(10, shift.reactor_level || colony.buildings?.reactor || 1));
    const reactorBonus = reactorBoosted ? calcReactorBonus(reactorLevel) : { shardBonus: 0, coreBonus: 0, ticketMult: 1 };

    // 1. Shard haul roll (whole numbers; Expedition has 30% empty haul chance)
    const empty = shiftDef.emptyChance > 0 && rng() < shiftDef.emptyChance;
    let shards = 0;
    if (!empty) {
        const span = shiftDef.maxShards - shiftDef.minShards + 1;
        const baseShards = shiftDef.minShards + Math.floor(rng() * span);
        const drillMult = 1 + COLONY_BUILDINGS.drill.perLevel * (drillLevel - 1);
        const reactorShardMult = 1 + reactorBonus.shardBonus;
        shards = Math.max(1, Math.round(baseShards * drillMult * reactorShardMult));
    }

    // 2. Whole Core drop roll (independent of empty shard haul, matching colony-economy-sim.js)
    const labMult = 1 + COLONY_BUILDINGS.lab.perLevel * (labLevel - 1);
    const reactorCoreMult = 1 + reactorBonus.coreBonus;
    const coreChance = Math.min(1, shiftDef.coreChance * labMult * reactorCoreMult);
    const coreDropped = rng() < coreChance;

    return {
        shards,
        coreDropped,
        empty,
        coreChance,
        ticketMult: reactorBonus.ticketMult,
    };
}

async function collectColonyShifts(username, planetTarget, blockId, trxId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[SC] colony-collect rejected: ${username} not in colony beta`);
            return [];
        }

        const target = typeof planetTarget === 'string' ? planetTarget.toLowerCase() : 'all';
        const query = {
            username,
            active_shift: { $ne: null },
            'active_shift.ends_at': { $lte: now },
        };
        if (target !== 'all') {
            const planet = getPlanet(target);
            if (!planet) {
                console.warn(`[SC] colony-collect rejected: invalid planet ${planetTarget}`);
                return [];
            }
            query.planet = planet.slug;
        }

        const coloniesCol = db.collection('colonies');
        const readyColonies = await coloniesCol.find(query).toArray();
        if (readyColonies.length === 0) {
            console.log(`[SC] colony-collect: no finished shifts for ${username} (target=${target})`);
            return [];
        }

        const { weekId, weekStart, weekEnd } = getWeekBounds(now);
        const results = [];
        let totalShardsCollected = 0;
        let totalCoresDropped = 0;

        for (const colony of readyColonies) {
            const shift = colony.active_shift;
            const planet = getPlanet(colony.planet);
            if (!shift || !planet) continue;

            // Atomically claim & clear active_shift so replay/concurrency cannot double-credit
            const claimed = await coloniesCol.findOneAndUpdate(
                {
                    _id: colony._id,
                    'active_shift.shift_id': shift.shift_id,
                    'active_shift.ends_at': { $lte: now },
                },
                { $set: { active_shift: null, updated_at: now } }
            );
            const claimedDoc = claimed && (claimed.value !== undefined ? claimed.value : claimed);
            if (!claimedDoc) continue;

            const seedStr = createSeed(blockId || 0, trxId || shift.shift_id, `${username}:${planet.slug}:${shift.shift_id}`);
            const roll = rollShiftRewards(planet, colony, shift, seedStr);

            await coloniesCol.updateOne(
                { _id: colony._id },
                {
                    $inc: {
                        shards: roll.shards,
                        'stats.total_shifts': 1,
                        'stats.total_shards': roll.shards,
                        'stats.total_cores_dropped': roll.coreDropped ? 1 : 0,
                    },
                    $set: { updated_at: now },
                }
            );

            if (roll.coreDropped) {
                await creditCore(db, username, planet.coreType, 1);
            }

            const scoreDelta = roll.shards * planet.mult;
            const ticketsDelta = planet.mult * roll.ticketMult;

            await db.collection('colony-weeks').updateOne(
                { _id: weekId },
                {
                    $setOnInsert: {
                        week_start: weekStart,
                        week_end: weekEnd,
                        status: 'open',
                        total_scrap_burned: 0,
                        created_at: now,
                    },
                    $inc: {
                        total_score: scoreDelta,
                        total_tickets: ticketsDelta,
                        total_shifts: 1,
                    },
                    $set: { updated_at: now },
                },
                { upsert: true }
            );

            await db.collection('colony-week-entries').updateOne(
                { week_id: weekId, username, planet: planet.slug },
                {
                    $setOnInsert: {
                        week_id: weekId,
                        username,
                        planet: planet.slug,
                        created_at: now,
                    },
                    $inc: {
                        score: scoreDelta,
                        tickets: ticketsDelta,
                        shifts: 1,
                        shards: roll.shards,
                        cores_dropped: roll.coreDropped ? 1 : 0,
                    },
                    $set: { updated_at: now },
                },
                { upsert: true }
            );

            const entry = {
                username,
                planet: planet.slug,
                action: 'collect',
                shift_id: shift.shift_id,
                shift_type: shift.type,
                reactor_boosted: Boolean(shift.reactor_boosted),
                shards: roll.shards,
                empty: roll.empty,
                core_dropped: roll.coreDropped,
                core_type: roll.coreDropped ? planet.coreType : null,
                score_delta: scoreDelta,
                tickets_delta: ticketsDelta,
                week_id: weekId,
                block_id: blockId || null,
                tx_id: trxId || null,
                time: now,
            };
            await db.collection('colony-logs').insertOne(entry);

            totalShardsCollected += roll.shards;
            if (roll.coreDropped) totalCoresDropped += 1;
            results.push(entry);
        }

        if (results.length > 0) {
            await db.collection('players').updateOne(
                { username },
                { $inc: { version: 1 } }
            );
            try {
                await db.collection('stats').updateOne(
                    { date: getTodayDateString() },
                    {
                        $inc: {
                            colony_shifts_collected: results.length,
                            colony_shards_collected: totalShardsCollected,
                            colony_cores_dropped: totalCoresDropped,
                        },
                    },
                    { upsert: true }
                );
            } catch {}
            console.log(`[SC] colony-collect: ${username} collected ${results.length} shift(s) → ${totalShardsCollected} shards, ${totalCoresDropped} Core(s)`);
        }

        return results;
    } catch (err) {
        logError('SC_COLONY_COLLECT_FAIL', err, { fn: 'collectColonyShifts', username, planetTarget, service: 'SC' });
        return [];
    }
}

module.exports = { rollShiftRewards, collectColonyShifts };
