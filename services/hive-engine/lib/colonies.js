const crypto = require('crypto');
const ctx = require('../context');
const {
    COLONY_SHIFT_DURATION_MS,
    COLONY_REACTOR_ATTACH_WINDOW_MS,
    COLONY_COSTS,
    COLONY_BUILDINGS,
    COLONY_SHIFTS,
    COLONY_PLANETS,
    getPlanet,
    calcFoundCost,
    calcShiftCost,
    calcFuseCost,
    calcUpgradeCost,
    calcReactorFluxCost,
    calcReactorBonus,
    getWeekBounds,
    getColonyOracle,
    isColonyBetaAllowed,
} = require('../../../shared/colonies-config');
const { getStake } = require('../../../shared/hivedex');
const { logError } = require('../../../shared/error-logger');

function getTodayDateString() {
    return new Date().toISOString().split('T')[0];
}

async function recordWeeklyBurn(db, scrapAmount, nowMs = Date.now()) {
    const qty = Number(scrapAmount);
    if (!Number.isFinite(qty) || qty <= 0) return null;
    const { weekId, weekStart, weekEnd } = getWeekBounds(nowMs);
    await db.collection('colony-weeks').updateOne(
        { _id: weekId },
        {
            $setOnInsert: {
                week_start: weekStart,
                week_end: weekEnd,
                status: 'open',
                total_score: 0,
                total_tickets: 0,
                total_shifts: 0,
                created_at: nowMs,
            },
            $inc: { total_scrap_burned: qty },
            $set: { updated_at: nowMs },
        },
        { upsert: true }
    );
    return weekId;
}

async function creditCore(db, username, coreType, qty = 1) {
    const amount = Number(qty);
    if (!Number.isInteger(amount) || amount <= 0) return;
    await db.collection('cores').updateOne(
        { username, type: coreType },
        {
            $setOnInsert: {
                version: 1,
                market: {
                    listed: false,
                    amount: 0,
                    price: 0,
                    seller: null,
                    created: 0,
                    expires: 0,
                    sold: 0,
                },
            },
            $inc: { amount },
        },
        { upsert: true }
    );
}

async function recordDailyStat(db, incObj) {
    try {
        const today = getTodayDateString();
        await db.collection('stats').updateOne(
            { date: today },
            { $inc: incObj },
            { upsert: true }
        );
    } catch (err) {
        console.warn('[Colonies] stats update warning:', err.message);
    }
}

async function checkLiveStake(player, requiredStake, _getStake = getStake) {
    if (!requiredStake || requiredStake <= 0) return { ok: true, stake: player.hiveEngineStake || 0 };
    try {
        const liveStake = await _getStake(player.username, 'SCRAP', 8, { timeoutMs: 4000 });
        if (Number.isFinite(liveStake)) {
            return { ok: liveStake >= requiredStake, stake: liveStake };
        }
    } catch (err) {
        console.warn(`[Colonies] HiveDEX stake RPC fallback for ${player.username}: ${err.message}`);
    }
    const dbStake = Number(player.hiveEngineStake || 0);
    return { ok: dbStake >= requiredStake, stake: dbStake };
}

async function foundColony(username, planetSlug, paidAmount, txId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] foundColony rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        if (!planet) {
            console.warn(`[Colonies] foundColony rejected: invalid planet ${planetSlug}`);
            return null;
        }

        const player = await db.collection('players').findOne({ username });
        if (!player) {
            console.warn(`[Colonies] foundColony rejected: player ${username} not found`);
            return null;
        }
        if ((player.level || 0) < planet.level) {
            console.warn(`[Colonies] foundColony rejected: ${username} level ${player.level} < ${planet.level}`);
            return null;
        }

        const coloniesCol = db.collection('colonies');
        const existing = await coloniesCol.findOne({ username, planet: planet.slug });
        if (existing) {
            console.warn(`[Colonies] foundColony rejected: ${username} already founded ${planet.slug}`);
            return null;
        }

        if (planet.index > 0) {
            const prevPlanet = COLONY_PLANETS[planet.index - 1];
            const prevColony = await coloniesCol.findOne({ username, planet: prevPlanet.slug });
            const prevCmd = prevColony?.buildings?.command || 0;
            if (prevCmd < 5) {
                console.warn(`[Colonies] foundColony rejected: ${username} ${prevPlanet.slug} command=${prevCmd} < 5`);
                return null;
            }
        }

        const oracle = await getColonyOracle(db);
        const expectedCost = calcFoundCost(planet, oracle);
        const minAccepted = Math.floor(expectedCost * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] foundColony rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${expectedCost})`);
            return null;
        }

        const doc = {
            username,
            planet: planet.slug,
            founded_at: now,
            shards: 0,
            buildings: { command: 1, drill: 1, lab: 1, reactor: 1 },
            active_shift: null,
            stats: {
                total_shifts: 0,
                total_shards: 0,
                total_cores_dropped: 0,
                total_cores_fused: 0,
                total_scrap_burned: paid,
                total_flux_burned: 0,
            },
            updated_at: now,
        };
        await coloniesCol.insertOne(doc);

        await db.collection('players').updateOne(
            { username },
            { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
        );
        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colonies_founded: 1, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'found',
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} founded ${planet.name} (${paid} SCRAP)`);
        return doc;
    } catch (err) {
        logError('HE_COLONY_FOUND_FAIL', err, { fn: 'foundColony', username, planetSlug, service: 'HE' });
        return null;
    }
}

async function startColonyShift(username, planetSlug, shiftType, paidAmount, txId, { db: dbOverride, now = Date.now(), _getStake } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] startShift rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        const shiftDef = COLONY_SHIFTS[shiftType];
        if (!planet || !shiftDef) {
            console.warn(`[Colonies] startShift rejected: invalid planet=${planetSlug} type=${shiftType}`);
            return null;
        }

        const player = await db.collection('players').findOne({ username });
        if (!player) return null;

        const coloniesCol = db.collection('colonies');
        const colony = await coloniesCol.findOne({ username, planet: planet.slug });
        if (!colony) {
            console.warn(`[Colonies] startShift rejected: ${username} has no colony on ${planet.slug}`);
            return null;
        }
        if (colony.active_shift) {
            console.warn(`[Colonies] startShift rejected: ${username} already has active shift on ${planet.slug}`);
            return null;
        }

        // Verify staked SCRAP licence live on HiveDEX
        const stakeCheck = await checkLiveStake(player, planet.stake, _getStake);
        if (!stakeCheck.ok) {
            console.warn(`[Colonies] startShift rejected: ${username} staked=${stakeCheck.stake} < required ${planet.stake} for ${planet.slug}`);
            return null;
        }

        const oracle = await getColonyOracle(db);
        const expectedCost = calcShiftCost(planet, oracle);
        const minAccepted = Math.floor(expectedCost * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] startShift rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${expectedCost})`);
            return null;
        }

        const shiftId = crypto.randomUUID();
        const activeShift = {
            shift_id: shiftId,
            type: shiftDef.key,
            started_at: now,
            ends_at: now + COLONY_SHIFT_DURATION_MS,
            tx_id: txId || null,
            scrap_burned: paid,
            reactor_boosted: false,
            reactor_level: colony.buildings?.reactor || 1,
            flux_burned: 0,
            drill_level: colony.buildings?.drill || 1,
            lab_level: colony.buildings?.lab || 1,
        };

        const res = await coloniesCol.updateOne(
            { _id: colony._id, active_shift: null },
            {
                $set: { active_shift: activeShift, updated_at: now },
                $inc: { 'stats.total_scrap_burned': paid },
            }
        );
        if (res.modifiedCount === 0) {
            console.warn(`[Colonies] startShift race avoided for ${username} on ${planet.slug}`);
            return null;
        }

        await db.collection('players').updateOne(
            { username },
            { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
        );
        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colony_shifts_started: 1, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'shift_start',
            shift_id: shiftId,
            shift_type: shiftDef.key,
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} started ${shiftDef.key} shift on ${planet.name} (${paid} SCRAP)`);
        return activeShift;
    } catch (err) {
        logError('HE_COLONY_SHIFT_FAIL', err, { fn: 'startColonyShift', username, planetSlug, service: 'HE' });
        return null;
    }
}

async function attachReactorBoost(username, planetSlug, paidFlux, txId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] attachReactorBoost rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        if (!planet) {
            console.warn(`[Colonies] attachReactorBoost rejected: invalid planet ${planetSlug}`);
            return null;
        }

        const expectedFlux = calcReactorFluxCost(planet);
        const minAccepted = expectedFlux * COLONY_COSTS.slippageTolerance;
        const paid = parseFloat(paidFlux);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] attachReactorBoost rejected: ${username} paid ${paid} FLUX < min ${minAccepted} (expected ${expectedFlux})`);
            return null;
        }

        const coloniesCol = db.collection('colonies');
        const colony = await coloniesCol.findOne({ username, planet: planet.slug });
        const shift = colony?.active_shift;
        if (!shift || shift.reactor_boosted) {
            console.warn(`[Colonies] attachReactorBoost rejected: no unboosted active shift for ${username} on ${planet.slug}`);
            return null;
        }

        const sameTx = Boolean(txId && shift.tx_id && txId === shift.tx_id);
        const withinWindow = (now - shift.started_at) <= COLONY_REACTOR_ATTACH_WINDOW_MS;
        if (!sameTx && !withinWindow) {
            console.warn(`[Colonies] attachReactorBoost rejected: outside attach window for ${username} on ${planet.slug}`);
            return null;
        }

        const reactorLevel = colony.buildings?.reactor || 1;
        const bonus = calcReactorBonus(reactorLevel);
        const res = await coloniesCol.updateOne(
            {
                _id: colony._id,
                'active_shift.shift_id': shift.shift_id,
                'active_shift.reactor_boosted': false,
            },
            {
                $set: {
                    'active_shift.reactor_boosted': true,
                    'active_shift.reactor_level': reactorLevel,
                    'active_shift.flux_burned': paid,
                    'active_shift.reactor_tx_id': txId || null,
                    updated_at: now,
                },
                $inc: { 'stats.total_flux_burned': paid },
            }
        );
        if (res.modifiedCount === 0) return null;

        await recordDailyStat(db, { colony_reactor_boosts: 1, flux_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'reactor_boost',
            shift_id: shift.shift_id,
            reactor_level: reactorLevel,
            flux_burned: paid,
            bonus,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} Reactor L${reactorLevel} boosted ${planet.name} (${paid} FLUX)`);
        return { shift_id: shift.shift_id, reactor_level: reactorLevel, bonus, flux_burned: paid };
    } catch (err) {
        logError('HE_COLONY_REACTOR_FAIL', err, { fn: 'attachReactorBoost', username, planetSlug, service: 'HE' });
        return null;
    }
}

async function upgradeColonyBuilding(username, planetSlug, buildingKey, paidAmount, txId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] upgrade rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        const bDef = COLONY_BUILDINGS[buildingKey];
        if (!planet || !bDef) {
            console.warn(`[Colonies] upgrade rejected: invalid planet=${planetSlug} building=${buildingKey}`);
            return null;
        }

        const coloniesCol = db.collection('colonies');
        const colony = await coloniesCol.findOne({ username, planet: planet.slug });
        if (!colony) {
            console.warn(`[Colonies] upgrade rejected: ${username} has no colony on ${planet.slug}`);
            return null;
        }

        const currentLevel = colony.buildings?.[buildingKey] || 1;
        const commandLevel = colony.buildings?.command || 1;
        if (currentLevel >= bDef.maxLevel) {
            console.warn(`[Colonies] upgrade rejected: ${buildingKey} already max level ${currentLevel}`);
            return null;
        }
        if (buildingKey !== 'command' && currentLevel >= commandLevel) {
            console.warn(`[Colonies] upgrade rejected: ${buildingKey} L${currentLevel} capped by command L${commandLevel}`);
            return null;
        }

        const oracle = await getColonyOracle(db);
        const expectedCost = calcUpgradeCost(planet, buildingKey, currentLevel, oracle);
        const minAccepted = Math.floor(expectedCost * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] upgrade rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${expectedCost})`);
            return null;
        }

        const nextLevel = currentLevel + 1;
        const res = await coloniesCol.updateOne(
            { _id: colony._id, [`buildings.${buildingKey}`]: currentLevel },
            {
                $set: { [`buildings.${buildingKey}`]: nextLevel, updated_at: now },
                $inc: { 'stats.total_scrap_burned': paid },
            }
        );
        if (res.modifiedCount === 0) return null;

        await db.collection('players').updateOne(
            { username },
            { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
        );
        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colony_upgrades: 1, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'upgrade',
            building: buildingKey,
            from_level: currentLevel,
            to_level: nextLevel,
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} upgraded ${planet.name} ${buildingKey} L${currentLevel}->L${nextLevel} (${paid} SCRAP)`);
        return { planet: planet.slug, building: buildingKey, level: nextLevel };
    } catch (err) {
        logError('HE_COLONY_UPGRADE_FAIL', err, { fn: 'upgradeColonyBuilding', username, planetSlug, buildingKey, service: 'HE' });
        return null;
    }
}

async function fuseColonyCore(username, planetSlug, rawQty, paidAmount, txId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] fuseCore rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        const qty = Number.isInteger(rawQty) ? rawQty : parseInt(rawQty || '1', 10);
        if (!planet || !Number.isInteger(qty) || qty < 1 || qty > COLONY_COSTS.maxFuseBatch) {
            console.warn(`[Colonies] fuseCore rejected: invalid planet=${planetSlug} qty=${rawQty}`);
            return null;
        }

        const requiredShards = qty * COLONY_COSTS.shardsPerCore;
        const oracle = await getColonyOracle(db);
        const expectedCost = calcFuseCost(planet, qty, oracle);
        const minAccepted = Math.floor(expectedCost * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] fuseCore rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${expectedCost})`);
            return null;
        }

        const coloniesCol = db.collection('colonies');
        const res = await coloniesCol.updateOne(
            { username, planet: planet.slug, shards: { $gte: requiredShards } },
            {
                $inc: {
                    shards: -requiredShards,
                    'stats.total_cores_fused': qty,
                    'stats.total_scrap_burned': paid,
                },
                $set: { updated_at: now },
            }
        );
        if (res.modifiedCount === 0) {
            console.warn(`[Colonies] fuseCore rejected: ${username} lacks ${requiredShards} shards on ${planet.slug}`);
            return null;
        }

        await creditCore(db, username, planet.coreType, qty);
        await db.collection('players').updateOne(
            { username },
            { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
        );
        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colony_cores_fused: qty, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'fuse',
            core_type: planet.coreType,
            qty,
            shards_spent: requiredShards,
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} fused ${qty}x ${planet.coreType} (${requiredShards} shards + ${paid} SCRAP)`);
        return { core_type: planet.coreType, qty, shards_spent: requiredShards };
    } catch (err) {
        logError('HE_COLONY_FUSE_FAIL', err, { fn: 'fuseColonyCore', username, planetSlug, service: 'HE' });
        return null;
    }
}

module.exports = {
    recordWeeklyBurn,
    creditCore,
    foundColony,
    startColonyShift,
    attachReactorBoost,
    upgradeColonyBuilding,
    fuseColonyCore,
};
