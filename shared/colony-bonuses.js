const {
    COLONY_PLANETS,
    GEAR_SLOTS,
    GEAR_BY_ID,
    getPlanetBySetKey,
    resolveSetTierBonus,
} = require('./colonies-config');

const BASE_ATTACK_REGEN_MS = 4 * 60 * 60 * 1000; // 4 hours = 14,400,000 ms

/**
 * Count equipped Colony Gear pieces per set from a player doc.
 * Checks `colony_set` or template `item_id` (5000..5029) directly on `player.items`,
 * with an optional DB lookup fallback if older equipped entries only have `item_number`.
 */
async function getPlayerSetCounts(db, player) {
    const counts = {};
    if (!player || !player.items) return counts;

    const missingNumbers = [];
    for (const slot of GEAR_SLOTS) {
        const eq = player.items[slot];
        if (!eq || !eq.item_equipped) continue;

        if (eq.colony_set) {
            counts[eq.colony_set] = (counts[eq.colony_set] || 0) + 1;
        } else if (eq.item_id !== undefined && eq.item_id !== null && GEAR_BY_ID[Number(eq.item_id)]) {
            const setKey = GEAR_BY_ID[Number(eq.item_id)].setKey;
            counts[setKey] = (counts[setKey] || 0) + 1;
        } else if (eq.item_number && db) {
            missingNumbers.push(eq.item_number);
        }
    }

    if (missingNumbers.length > 0 && db) {
        try {
            const docs = await db.collection('items').find({ item_number: { $in: missingNumbers } }).toArray();
            for (const d of docs) {
                const setKey = d.colony_set || (GEAR_BY_ID[Number(d.id)] && GEAR_BY_ID[Number(d.id)].setKey);
                if (setKey) counts[setKey] = (counts[setKey] || 0) + 1;
            }
        } catch {}
    }

    return counts;
}

async function getPlayerSetBonuses(db, player) {
    const counts = await getPlayerSetCounts(db, player);
    const active = [];
    const values = {
        sandwormShardBonus: 0,      // +10% / +20% / +35%
        leviathanStealReduction: 0, // -15% / -30% / -50% stolen from defender
        voidTitanStealBonus: 0,     // +15% / +30% / +50% stolen by attacker
        overlordExtraDrawChance: 0, // 5% / 10% / 20% extra relic draw on quest collect
        krakenDodgeBonus: 0,        // +4 / +8 / +15 pts flat raid dodge
        phoenixBossRerollChance: 0, // 5% / 10% / 20% re-roll failed boss luck roll
    };

    for (const [setKey, count] of Object.entries(counts)) {
        const planet = getPlanetBySetKey(setKey);
        if (!planet) continue;
        const val = resolveSetTierBonus(planet, count);
        const tier = count >= 5 ? 5 : (count >= 3 ? 3 : (count >= 2 ? 2 : 0));
        active.push({
            setKey,
            setName: planet.setName,
            planet: planet.slug,
            count,
            tier,
            value: val,
            desc: planet.setBonusDesc,
        });
        if (val > 0) {
            if (setKey === 'sandworm') values.sandwormShardBonus = val;
            else if (setKey === 'leviathan') values.leviathanStealReduction = val;
            else if (setKey === 'void_titan') values.voidTitanStealBonus = val;
            else if (setKey === 'overlord') values.overlordExtraDrawChance = val;
            else if (setKey === 'kraken') values.krakenDodgeBonus = val;
            else if (setKey === 'phoenix') values.phoenixBossRerollChance = val;
        }
    }

    return { counts, active, ...values };
}

async function getPlayerLandmarks(db, username) {
    const levels = {
        vault: 0,
        hangar: 0,
        barracks: 0,
        apothecary: 0,
        signal_tower: 0,
        observatory: 0,
    };
    if (!db || !username) {
        return buildLandmarkEffects(levels);
    }

    const docs = await db.collection('colonies').find({ username }).toArray();
    for (const col of docs) {
        const lvl = Math.max(0, Math.min(10, Math.floor(col?.buildings?.landmark || 0)));
        if (lvl <= 0) continue;
        if (col.planet === 'terracore') levels.vault = lvl;
        else if (col.planet === 'oceana') levels.hangar = lvl;
        else if (col.planet === 'celestia') levels.barracks = lvl;
        else if (col.planet === 'arborealis') levels.apothecary = lvl;
        else if (col.planet === 'neptolith') levels.signal_tower = lvl;
        else if (col.planet === 'solisar') levels.observatory = lvl;
    }

    return buildLandmarkEffects(levels);
}

function buildLandmarkEffects(levels) {
    const vaultProtectionPct = Math.min(0.40, levels.vault * 0.04);
    const hangarFluxDiscountPct = Math.min(0.20, levels.hangar * 0.02);
    const barracksSpeedBonus = Math.min(0.20, levels.barracks * 0.02);
    const attackRegenIntervalMs = Math.round(BASE_ATTACK_REGEN_MS / (1 + barracksSpeedBonus));
    const apothecaryShardDiscountPct = Math.min(0.30, levels.apothecary * 0.03);
    const signalTowerQuestTimeDiscountPct = Math.min(0.20, levels.signal_tower * 0.02);
    const observatoryArtifactBonusPct = Math.min(0.50, levels.observatory * 0.05);

    return {
        levels,
        vaultProtectionPct,
        hangarFluxDiscountPct,
        barracksSpeedBonus,
        attackRegenIntervalMs,
        apothecaryShardDiscountPct,
        signalTowerQuestTimeDiscountPct,
        observatoryArtifactBonusPct,
    };
}

/**
 * Batch-load Barracks attackRegenIntervalMs for an array of usernames (used by API /players).
 */
async function getBarracksIntervalsForUsers(db, usernames) {
    const map = new Map();
    if (!db || !Array.isArray(usernames) || usernames.length === 0) return map;
    const docs = await db.collection('colonies')
        .find({ username: { $in: usernames }, planet: 'celestia', 'buildings.landmark': { $gt: 0 } })
        .toArray();
    for (const d of docs) {
        const lvl = Math.max(0, Math.min(10, Math.floor(d?.buildings?.landmark || 0)));
        if (lvl > 0) {
            const speed = Math.min(0.20, lvl * 0.02);
            map.set(d.username, Math.round(BASE_ATTACK_REGEN_MS / (1 + speed)));
        }
    }
    return map;
}

/**
 * Record Codex discovery (shard, core, gear template id, or artifact id) for a player.
 */
async function recordCodexDiscovery(db, username, { shard, core, gearId, artifactId } = {}, now = Date.now()) {
    if (!db || !username) return;
    const addToSet = {};
    if (shard) addToSet.shards = shard;
    if (core) addToSet.cores = core;
    if (gearId !== undefined && gearId !== null) addToSet.gear_ids = Number(gearId);
    if (artifactId !== undefined && artifactId !== null) addToSet.artifact_ids = Number(artifactId);
    if (Object.keys(addToSet).length === 0) return;

    await db.collection('colony-codex').updateOne(
        { username },
        {
            $setOnInsert: {
                username,
                titles: [],
                claimed_sets: [],
                claimed_master: false,
                created_at: now,
            },
            $addToSet: addToSet,
            $set: { updated_at: now },
        },
        { upsert: true }
    );
}

module.exports = {
    BASE_ATTACK_REGEN_MS,
    getPlayerSetCounts,
    getPlayerSetBonuses,
    getPlayerLandmarks,
    buildLandmarkEffects,
    getBarracksIntervalsForUsers,
    recordCodexDiscovery,
};
