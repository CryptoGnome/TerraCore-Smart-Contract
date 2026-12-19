const crypto = require('crypto');
const seedrandom = require('seedrandom');
const ctx = require('../context');
const {
    COLONY_SHIFT_DURATION_MS,
    COLONY_REACTOR_ATTACH_WINDOW_MS,
    COLONY_COSTS,
    COLONY_BUILDINGS,
    COLONY_SHIFTS,
    COLONY_PLANETS,
    GEAR_SLOTS,
    getPlanet,
    getPlanetBySetKey,
    getGearTemplate,
    calcFoundCost,
    calcShiftCost,
    calcFuseCost,
    calcUpgradeCost,
    calcReactorFluxCost,
    calcReactorBonus,
    calcCraftCost,
    calcRarityUpgradeCost,
    calcPotionBrewCost,
    getWeekBounds,
    getColonyOracle,
    isColonyBetaAllowed,
} = require('../../../shared/colonies-config');
const { getPlayerLandmarks, recordCodexDiscovery } = require('../../../shared/colony-bonuses');
const { rollItemRarity, rollItemAttributes } = require('../../nft/lib/crate-loot');
const { getStake } = require('../../../shared/hivedex');
const { logError } = require('../../../shared/error-logger');

const ALL_ATTR_KEYS = ['damage', 'defense', 'engineering', 'dodge', 'crit', 'luck'];
const RARITY_INDEX_MAP = { common: 1, uncommon: 2, rare: 3, epic: 4, legendary: 6 };

function getTodayDateString() {
    return new Date().toISOString().split('T')[0];
}

async function allocateItemNumber(db) {
    const res = await db.collection('item-count').findOneAndUpdate(
        { supply: 'total' },
        { $inc: { count: 1 } },
        { upsert: true, returnDocument: 'after', returnOriginal: false }
    );
    const doc = res && (res.value !== undefined ? res.value : res);
    let num = doc && Number.isInteger(doc.count) ? doc.count : null;
    if (!num) {
        const fresh = await db.collection('item-count').findOne({ supply: 'total' });
        num = fresh ? fresh.count : 1;
    }
    // Defensive check against any non-atomic crate mint collision
    while (await db.collection('items').findOne({ item_number: num })) {
        const retry = await db.collection('item-count').findOneAndUpdate(
            { supply: 'total' },
            { $inc: { count: 1 } },
            { upsert: true, returnDocument: 'after', returnOriginal: false }
        );
        const rDoc = retry && (retry.value !== undefined ? retry.value : retry);
        num = (rDoc && rDoc.count) ? rDoc.count : (num + 1);
    }
    return num;
}

async function allocateSerial(db, templateId) {
    const res = await db.collection('colony-serials').findOneAndUpdate(
        { _id: Number(templateId) },
        { $inc: { count: 1 } },
        { upsert: true, returnDocument: 'after', returnOriginal: false }
    );
    const doc = res && (res.value !== undefined ? res.value : res);
    if (doc && Number.isInteger(doc.count)) return doc.count;
    const fresh = await db.collection('colony-serials').findOne({ _id: Number(templateId) });
    return fresh ? fresh.count : 1;
}

function rollSingleAttrValue(attr, rarityIndex, rng) {
    const base = rng() * (rarityIndex - 0.10 * rarityIndex) + 0.10 * rarityIndex;
    return (attr === 'damage' || attr === 'defense') ? base * 10 : base;
}

/**
 * Roll Colony Gear attributes matching crate-loot.js scale, guaranteeing `forcedStat`
 * first when defined (Oceana=defense, Celestia=damage, Arborealis=crit, Neptolith=dodge, Solisar=luck).
 */
function rollColonyGearAttributes(slot, rarity, forcedStat, rng) {
    if (!forcedStat) {
        return rollItemAttributes(slot, rarity, rng);
    }
    let rarityIndex = 1;
    if (rarity === 'uncommon') rarityIndex = 2;
    else if (rarity === 'rare') rarityIndex = 3;
    else if (rarity === 'epic') rarityIndex = (Math.floor(rng() * 100) + 1) <= 50 ? 4 : 5;
    else if (rarity === 'legendary') rarityIndex = 6;

    const pool = [...ALL_ATTR_KEYS];
    const chosen = [forcedStat];
    const idx = pool.indexOf(forcedStat);
    if (idx >= 0) pool.splice(idx, 1);

    for (let i = 1; i < rarityIndex && pool.length > 0; i++) {
        const pick = Math.floor(rng() * pool.length);
        chosen.push(pool[pick]);
        pool.splice(pick, 1);
    }

    const attributes = { damage: 0, defense: 0, engineering: 0, dodge: 0, crit: 0, luck: 0 };
    for (const attr of chosen) {
        attributes[attr] = rollSingleAttrValue(attr, rarityIndex, rng);
    }
    return { rarity_index: rarityIndex, attributes, att_count: chosen.length };
}

/**
 * Upgrade Colony Gear attributes to a higher rarity while preserving existing stats
 * and forge-level multipliers (`1.05^(level - 1)`).
 */
function upgradeColonyGearAttributes(currentAttrs, fromRarity, toRarity, itemLevel, rng) {
    const forgeMult = Math.pow(1.05, Math.max(0, (itemLevel || 1) - 1));
    const oldIndex = Math.max(1, Object.values(currentAttrs || {}).filter(v => Number(v) > 0).length || RARITY_INDEX_MAP[fromRarity] || 1);
    let newIndex = RARITY_INDEX_MAP[toRarity] || (oldIndex + 1);
    if (toRarity === 'epic') {
        newIndex = (Math.floor(rng() * 100) + 1) <= 50 ? 4 : 5;
    }
    if (newIndex <= oldIndex) newIndex = Math.min(6, oldIndex + 1);

    const scale = newIndex / oldIndex;
    const nextAttrs = { damage: 0, defense: 0, engineering: 0, dodge: 0, crit: 0, luck: 0 };
    const missing = [];

    for (const k of ALL_ATTR_KEYS) {
        const val = Number(currentAttrs?.[k] || 0);
        if (val > 0) {
            nextAttrs[k] = val * scale;
        } else {
            missing.push(k);
        }
    }

    const toAdd = Math.max(0, newIndex - (ALL_ATTR_KEYS.length - missing.length));
    for (let i = 0; i < toAdd && missing.length > 0; i++) {
        const pick = Math.floor(rng() * missing.length);
        const attr = missing[pick];
        missing.splice(pick, 1);
        nextAttrs[attr] = rollSingleAttrValue(attr, newIndex, rng) * forgeMult;
    }

    return nextAttrs;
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
    await recordCodexDiscovery(db, username, { core: coreType });
}

/**
 * Atomically debit `qty` UNLISTED Cores from `cores` collection.
 * Returns true if debited, false if player lacks enough unlisted Cores.
 */
async function debitAvailableCores(db, username, coreType, qty) {
    if (!qty || qty <= 0) return true;
    const col = db.collection('cores');
    const doc = await col.findOne({ username, type: coreType });
    if (!doc) return false;
    const listed = doc.market?.listed ? Number(doc.market.amount || 0) : 0;
    const available = Number(doc.amount || 0) - listed;
    if (available < qty) return false;

    const minAmount = listed + qty;
    const res = await col.updateOne(
        { username, type: coreType, amount: { $gte: minAmount } },
        { $inc: { amount: -qty } }
    );
    return res.modifiedCount > 0;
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
            crafted_count: 0,
            buildings: { command: 1, drill: 1, lab: 1, reactor: 1, landmark: 0 },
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
        return false; // not a rejection: state may be half-written, so the caller must not refund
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
        const shiftDef = Object.hasOwn(COLONY_SHIFTS, shiftType) ? COLONY_SHIFTS[shiftType] : null;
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
        return false; // not a rejection: state may be half-written, so the caller must not refund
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
        return false; // not a rejection: state may be half-written, so the caller must not refund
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
        const bDef = Object.hasOwn(COLONY_BUILDINGS, buildingKey) ? COLONY_BUILDINGS[buildingKey] : null;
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

        const rawCurrent = colony.buildings?.[buildingKey];
        const currentLevel = rawCurrent !== undefined && rawCurrent !== null ? rawCurrent : bDef.minLevel;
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
        const filter = (rawCurrent === undefined || rawCurrent === null)
            ? { _id: colony._id }
            : { _id: colony._id, [`buildings.${buildingKey}`]: currentLevel };

        const res = await coloniesCol.updateOne(
            filter,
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
            landmark_name: buildingKey === 'landmark' ? planet.landmark.name : undefined,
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
        return false; // not a rejection: state may be half-written, so the caller must not refund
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
        return false; // not a rejection: state may be half-written, so the caller must not refund
    }
}

/**
 * Stage 2 — Craft a Colony Gear set piece for a chosen planet & slot.
 * Memo: terracore_colony_craft-<planet>-<slot>
 */
async function craftColonyGear(username, planetSlug, slot, paidAmount, txId, { db: dbOverride, now = Date.now(), blockId } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] craftGear rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        const normSlot = typeof slot === 'string' ? slot.toLowerCase() : '';
        if (!planet || !GEAR_SLOTS.includes(normSlot)) {
            console.warn(`[Colonies] craftGear rejected: invalid planet=${planetSlug} slot=${slot}`);
            return null;
        }
        const template = getGearTemplate(planet.slug, normSlot);
        if (!template) return null;

        const player = await db.collection('players').findOne({ username });
        if (!player) return null;

        // Track crafted count per (username, planet) on colony-codex so first-2-pieces discount works even if player bought Cores on market
        const codexDoc = await db.collection('colony-codex').findOne({ username });
        const craftedCount = Number(codexDoc?.crafted_counts?.[planet.slug] || 0);

        const oracle = await getColonyOracle(db);
        const cost = calcCraftCost(planet, craftedCount, oracle);
        const minAccepted = Math.floor(cost.scrap * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] craftGear rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${cost.scrap})`);
            return null;
        }

        // Debit own-planet Cores first, then lower-planet Cores (rolling back own if lower fails)
        const debitedOwn = await debitAvailableCores(db, username, cost.ownCoreType, cost.ownCores);
        if (!debitedOwn) {
            console.warn(`[Colonies] craftGear rejected: ${username} lacks ${cost.ownCores} unlisted ${cost.ownCoreType}`);
            return null;
        }
        if (cost.lowerCores > 0 && cost.lowerCoreType) {
            const debitedLower = await debitAvailableCores(db, username, cost.lowerCoreType, cost.lowerCores);
            if (!debitedLower) {
                await creditCore(db, username, cost.ownCoreType, cost.ownCores);
                console.warn(`[Colonies] craftGear rejected: ${username} lacks ${cost.lowerCores} unlisted ${cost.lowerCoreType}`);
                return null;
            }
        }

        // blockId (the L1 block that carried the burn) is the part the player cannot choose in advance.
        const seed = `colony-craft:${blockId ? blockId + ':' : ''}${txId || now}:${username}:${planet.slug}:${normSlot}:${craftedCount}`;
        const rng = seedrandom(seed);
        const rarityRoll = Math.floor(rng() * 100000);
        const rarity = rollItemRarity('common', rarityRoll);
        const { attributes } = rollColonyGearAttributes(normSlot, rarity, planet.forcedStat, rng);

        const itemNumber = await allocateItemNumber(db);
        const serial = await allocateSerial(db, template.id);

        const coresInvested = { [cost.ownCoreType]: cost.ownCores };
        if (cost.lowerCores > 0 && cost.lowerCoreType) {
            coresInvested[cost.lowerCoreType] = cost.lowerCores;
        }

        const itemDoc = {
            name: template.name,
            id: template.id,
            edition: 'Colony',
            print: serial,
            max_supply: 0,
            description: template.description,
            image: `https://api.terracoregame.com/images/${template.id}.png`,
            owner: username,
            type: normSlot,
            rarity,
            level: 1,
            equiped: false,
            burnt: false,
            salvaged: false,
            item_number: itemNumber,
            attributes,
            colony_set: planet.setKey,
            colony_planet: planet.slug,
            cores_invested: coresInvested,
            market: {
                listed: false,
                price: 0,
                seller: null,
                created: 0,
                expires: 0,
                sold: 0,
            },
            created_at: now,
        };

        await db.collection('items').insertOne(itemDoc);
        await db.collection('colony-codex').updateOne(
            { username },
            {
                $setOnInsert: { username, titles: [], claimed_sets: [], claimed_master: false, created_at: now },
                $addToSet: { gear_ids: template.id },
                $inc: { [`crafted_counts.${planet.slug}`]: 1 },
                $set: { updated_at: now },
            },
            { upsert: true }
        );
        await db.collection('players').updateOne(
            { username },
            { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
        );
        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colony_gear_crafted: 1, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'craft',
            item_number: itemNumber,
            template_id: template.id,
            item_name: template.name,
            slot: normSlot,
            rarity,
            serial,
            discounted: cost.discounted,
            cores_spent: coresInvested,
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} crafted ${rarity} ${template.name} #${itemNumber} (serial #${serial})`);
        return itemDoc;
    } catch (err) {
        logError('HE_COLONY_CRAFT_FAIL', err, { fn: 'craftColonyGear', username, planetSlug, slot, service: 'HE' });
        return false; // not a rejection: state may be half-written, so the caller must not refund
    }
}

/**
 * Stage 2 — Upgrade Colony Gear rarity (common→uncommon→rare→epic→legendary).
 * Memo: terracore_colony_rarity-<item_number>
 */
async function upgradeColonyGearRarity(username, rawItemNumber, paidAmount, txId, { db: dbOverride, now = Date.now(), blockId } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] upgradeRarity rejected: ${username} not in colony beta`);
            return null;
        }
        const itemNumber = parseInt(rawItemNumber, 10);
        if (!Number.isInteger(itemNumber) || itemNumber <= 0) return null;

        const itemsCol = db.collection('items');
        const item = await itemsCol.findOne({ item_number: itemNumber, owner: username });
        if (!item || item.salvaged || item.is_artifact || !item.colony_set || item.market?.listed) {
            console.warn(`[Colonies] upgradeRarity rejected: invalid/unavailable item #${itemNumber} for ${username}`);
            return null;
        }

        const planet = getPlanet(item.colony_planet) || getPlanetBySetKey(item.colony_set);
        if (!planet) return null;

        const oracle = await getColonyOracle(db);
        const cost = calcRarityUpgradeCost(planet, item.rarity, oracle);
        if (!cost) {
            console.warn(`[Colonies] upgradeRarity rejected: item #${itemNumber} already ${item.rarity}`);
            return null;
        }

        const minAccepted = Math.floor(cost.scrap * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] upgradeRarity rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${cost.scrap})`);
            return null;
        }

        const debitedOwn = await debitAvailableCores(db, username, cost.ownCoreType, cost.ownCores);
        if (!debitedOwn) {
            console.warn(`[Colonies] upgradeRarity rejected: ${username} lacks ${cost.ownCores} unlisted ${cost.ownCoreType}`);
            return null;
        }
        if (cost.lowerCores > 0 && cost.lowerCoreType) {
            const debitedLower = await debitAvailableCores(db, username, cost.lowerCoreType, cost.lowerCores);
            if (!debitedLower) {
                await creditCore(db, username, cost.ownCoreType, cost.ownCores);
                console.warn(`[Colonies] upgradeRarity rejected: ${username} lacks ${cost.lowerCores} unlisted ${cost.lowerCoreType}`);
                return null;
            }
        }

        const rng = seedrandom(`colony-rarity:${blockId ? blockId + ':' : ''}${txId || now}:${username}:${itemNumber}:${cost.toRarity}`);
        const newAttributes = upgradeColonyGearAttributes(item.attributes, item.rarity, cost.toRarity, item.level || 1, rng);

        const nextInvested = { ...(item.cores_invested || {}) };
        nextInvested[cost.ownCoreType] = Number(nextInvested[cost.ownCoreType] || 0) + cost.ownCores;
        if (cost.lowerCores > 0 && cost.lowerCoreType) {
            nextInvested[cost.lowerCoreType] = Number(nextInvested[cost.lowerCoreType] || 0) + cost.lowerCores;
        }

        const res = await itemsCol.updateOne(
            { item_number: itemNumber, owner: username, rarity: item.rarity },
            {
                $set: {
                    rarity: cost.toRarity,
                    attributes: newAttributes,
                    cores_invested: nextInvested,
                    updated_at: now,
                },
            }
        );
        if (res.modifiedCount === 0) return null;

        // If currently equipped, sync updated rarity + attributes onto player.items[slot]
        if (item.equiped && GEAR_SLOTS.includes(item.type)) {
            await db.collection('players').updateOne(
                { username, [`items.${item.type}.item_number`]: itemNumber },
                {
                    $set: {
                        [`items.${item.type}.rarity`]: cost.toRarity,
                        [`items.${item.type}.attributes`]: newAttributes,
                        [`items.${item.type}.colony_set`]: item.colony_set,
                        last_upgrade_time: now,
                    },
                    $inc: { version: 1 },
                }
            );
        } else {
            await db.collection('players').updateOne(
                { username },
                { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
            );
        }

        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colony_gear_upgraded: 1, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'rarity_upgrade',
            item_number: itemNumber,
            item_name: item.name,
            from_rarity: cost.fromRarity,
            to_rarity: cost.toRarity,
            cores_spent: {
                [cost.ownCoreType]: cost.ownCores,
                ...(cost.lowerCores > 0 && cost.lowerCoreType ? { [cost.lowerCoreType]: cost.lowerCores } : {}),
            },
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} upgraded ${item.name} #${itemNumber}: ${cost.fromRarity} -> ${cost.toRarity}`);
        return { item_number: itemNumber, from_rarity: cost.fromRarity, to_rarity: cost.toRarity, attributes: newAttributes };
    } catch (err) {
        logError('HE_COLONY_RARITY_FAIL', err, { fn: 'upgradeColonyGearRarity', username, rawItemNumber, service: 'HE' });
        return false; // not a rejection: state may be half-written, so the caller must not refund
    }
}

/**
 * Stage 2 — Brew an existing tradable potion from planet shards + small SCRAP fee.
 * Oceana Protection potion is hard-capped at 150 base shards (discounted by Apothecary) + 1 brew/week.
 * Memo: terracore_colony_brew-<planet>
 */
async function brewColonyPotion(username, planetSlug, paidAmount, txId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[Colonies] brewPotion rejected: ${username} not in colony beta`);
            return null;
        }
        const planet = getPlanet(planetSlug);
        if (!planet || !planet.potion) return null;

        const landmarks = await getPlayerLandmarks(db, username);
        const oracle = await getColonyOracle(db);
        const cost = calcPotionBrewCost(planet, landmarks.levels.apothecary, oracle);

        const minAccepted = Math.floor(cost.scrap * COLONY_COSTS.slippageTolerance);
        const paid = parseFloat(paidAmount);
        if (!Number.isFinite(paid) || paid < minAccepted) {
            console.warn(`[Colonies] brewPotion rejected: ${username} paid ${paid} < min ${minAccepted} (expected ${cost.scrap})`);
            return null;
        }

        const { weekId } = getWeekBounds(now);
        const capId = `${weekId}:${username}:${planet.slug}`;
        if (cost.weeklyCap) {
            const capDoc = await db.collection('colony-potion-caps').findOne({ _id: capId });
            if (capDoc && Number(capDoc.count || 0) >= cost.weeklyCap) {
                console.warn(`[Colonies] brewPotion rejected: ${username} hit weekly cap (${cost.weeklyCap}) for ${planet.potion.type}`);
                return null;
            }
        }

        // Atomically debit shards from that planet's colony
        const res = await db.collection('colonies').updateOne(
            { username, planet: planet.slug, shards: { $gte: cost.shards } },
            {
                $inc: {
                    shards: -cost.shards,
                    'stats.total_scrap_burned': paid,
                },
                $set: { updated_at: now },
            }
        );
        if (res.modifiedCount === 0) {
            console.warn(`[Colonies] brewPotion rejected: ${username} lacks ${cost.shards} shards on ${planet.slug}`);
            return null;
        }

        if (cost.weeklyCap) {
            await db.collection('colony-potion-caps').updateOne(
                { _id: capId },
                {
                    $setOnInsert: { week_id: weekId, username, planet: planet.slug, created_at: now },
                    $inc: { count: 1 },
                    $set: { updated_at: now },
                },
                { upsert: true }
            );
        }

        // Credit tradable potion into existing `consumables` collection
        await db.collection('consumables').updateOne(
            { username, type: cost.potionType },
            {
                $setOnInsert: {
                    version: 1,
                    market: { listed: false, amount: 0, price: 0, seller: null, created: 0, expires: 0, sold: 0 },
                },
                $inc: { amount: 1 },
            },
            { upsert: true }
        );

        await db.collection('players').updateOne(
            { username },
            { $set: { last_upgrade_time: now }, $inc: { version: 1 } }
        );
        await recordWeeklyBurn(db, paid, now);
        await recordDailyStat(db, { colony_potions_brewed: 1, scrap_burned_colonies: paid });
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'brew_potion',
            potion_type: cost.potionType,
            potion_name: cost.potionName,
            shards_spent: cost.shards,
            scrap_burned: paid,
            oracle,
            tx_id: txId || null,
            time: now,
        });

        console.log(`[Colonies] ${username} brewed ${cost.potionName} (${cost.shards} shards + ${paid} SCRAP)`);
        return { potion_type: cost.potionType, potion_name: cost.potionName, shards_spent: cost.shards };
    } catch (err) {
        logError('HE_COLONY_BREW_FAIL', err, { fn: 'brewColonyPotion', username, planetSlug, service: 'HE' });
        return false; // not a rejection: state may be half-written, so the caller must not refund
    }
}

module.exports = {
    allocateItemNumber,
    allocateSerial,
    rollColonyGearAttributes,
    upgradeColonyGearAttributes,
    recordWeeklyBurn,
    creditCore,
    debitAvailableCores,
    foundColony,
    startColonyShift,
    attachReactorBoost,
    upgradeColonyBuilding,
    fuseColonyCore,
    craftColonyGear,
    upgradeColonyGearRarity,
    brewColonyPotion,
};
