const seedrandom = require('seedrandom');
const ctx = require('../context');
const { createSeed } = require('../../../shared/rng');
const {
    COLONY_BUILDINGS,
    COLONY_SHIFTS,
    COLONY_COSTS,
    COLONY_GEAR_TEMPLATES,
    CODEX_MASTER_AVATAR,
    getPlanet,
    calcReactorBonus,
    getWeekBounds,
    isColonyBetaAllowed,
} = require('../../../shared/colonies-config');
const {
    getPlayerSetBonuses,
    getPlayerLandmarks,
    recordCodexDiscovery,
} = require('../../../shared/colony-bonuses');
const {
    creditCore,
    allocateItemNumber,
    allocateSerial,
    rollColonyGearAttributes,
} = require('../../hive-engine/lib/colonies');
const { logError } = require('../../../shared/error-logger');

function getTodayDateString() {
    return new Date().toISOString().split('T')[0];
}

function rollShiftRewards(planet, colony, shift, seedStr, { sandwormShardBonus = 0, observatoryBonusPct = 0 } = {}) {
    const shiftDef = COLONY_SHIFTS[shift.type];
    if (!shiftDef) return { shards: 0, coreDropped: false, artifactDropped: false, empty: true, ticketMult: 1 };

    const rng = seedrandom(seedStr);
    const drillLevel = Math.max(1, Math.min(10, shift.drill_level || colony.buildings?.drill || 1));
    const labLevel = Math.max(1, Math.min(10, shift.lab_level || colony.buildings?.lab || 1));
    const reactorBoosted = Boolean(shift.reactor_boosted);
    const reactorLevel = Math.max(1, Math.min(10, shift.reactor_level || colony.buildings?.reactor || 1));
    const reactorBonus = reactorBoosted ? calcReactorBonus(reactorLevel) : { shardBonus: 0, coreBonus: 0, ticketMult: 1 };

    // 1. Shard haul roll (whole numbers; Expedition has 30% empty haul chance; Sandworm set adds +10/20/35%)
    const empty = shiftDef.emptyChance > 0 && rng() < shiftDef.emptyChance;
    let shards = 0;
    if (!empty) {
        const span = shiftDef.maxShards - shiftDef.minShards + 1;
        const baseShards = shiftDef.minShards + Math.floor(rng() * span);
        const drillMult = 1 + COLONY_BUILDINGS.drill.perLevel * (drillLevel - 1);
        const reactorShardMult = 1 + reactorBonus.shardBonus;
        const sandwormMult = 1 + Math.max(0, sandwormShardBonus || 0);
        shards = Math.max(1, Math.round(baseShards * drillMult * reactorShardMult * sandwormMult));
    }

    // 2. Whole Core drop roll (independent of empty shard haul)
    const labMult = 1 + COLONY_BUILDINGS.lab.perLevel * (labLevel - 1);
    const reactorCoreMult = 1 + reactorBonus.coreBonus;
    const coreChance = Math.min(1, shiftDef.coreChance * labMult * reactorCoreMult);
    const coreDropped = rng() < coreChance;

    // 3. Stage 3 Ultra-Rare Artifact roll (~1/week game-wide; 4x on Expedition; +5%/lvl Observatory)
    const artMult = shiftDef.artifactMult || 1;
    const obsMult = 1 + Math.max(0, observatoryBonusPct || 0);
    const artifactChance = Math.min(1, COLONY_COSTS.artifactBaseChance * artMult * obsMult);
    const artifactDropped = rng() < artifactChance;

    return {
        shards,
        coreDropped,
        artifactDropped,
        empty,
        coreChance,
        artifactChance,
        ticketMult: reactorBonus.ticketMult,
    };
}

async function mintPlanetArtifact(db, username, planet, now = Date.now()) {
    const art = planet.artifact;
    if (!art) return null;
    const itemNumber = await allocateItemNumber(db);
    const serial = await allocateSerial(db, art.id);

    const artifactDoc = {
        name: art.name,
        id: art.id,
        edition: 'Artifact',
        print: serial,
        max_supply: 0,
        description: art.description,
        image: `https://api.terracoregame.com/images/${art.id}.png`,
        owner: username,
        type: 'artifact',
        rarity: 'legendary',
        level: 1,
        equiped: false,
        burnt: false,
        salvaged: false,
        is_artifact: true,
        colony_planet: planet.slug,
        item_number: itemNumber,
        attributes: { damage: 0, defense: 0, engineering: 0, dodge: 0, crit: 0, luck: 0 },
        market: { listed: false, price: 0, seller: null, created: 0, expires: 0, sold: 0 },
        created_at: now,
    };

    await db.collection('items').insertOne(artifactDoc);
    await recordCodexDiscovery(db, username, { artifactId: art.id }, now);

    // Best-effort Discord alert for ultra-rare Artifact discovery
    const hookUrl = process.env.SC_DISCORD_WEBHOOK_3 || process.env.SC_DISCORD_WEBHOOK;
    if (hookUrl && typeof fetch === 'function') {
        try {
            await fetch(hookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    embeds: [{
                        title: `✨ ULTRA-RARE ARTIFACT DISCOVERED!`,
                        color: 0xfbbf24,
                        description: `**@${username}** discovered **${art.name} #${serial}** on **${planet.name}**!`,
                        thumbnail: { url: artifactDoc.image },
                        fields: [
                            { name: 'Planet', value: planet.name, inline: true },
                            { name: 'Serial', value: `#${serial}`, inline: true },
                            { name: 'Item #', value: `#${itemNumber}`, inline: true },
                        ],
                        timestamp: new Date(now).toISOString(),
                    }],
                }),
            });
        } catch {}
    }

    return artifactDoc;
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

        const [player, landmarks] = await Promise.all([
            db.collection('players').findOne({ username }),
            getPlayerLandmarks(db, username),
        ]);
        const setBonuses = await getPlayerSetBonuses(db, player);

        const { weekId, weekStart, weekEnd } = getWeekBounds(now);
        const results = [];
        let totalShardsCollected = 0;
        let totalCoresDropped = 0;
        let totalArtifactsDropped = 0;

        for (const colony of readyColonies) {
            const shift = colony.active_shift;
            const planet = getPlanet(colony.planet);
            if (!shift || !planet) continue;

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
            const roll = rollShiftRewards(planet, colony, shift, seedStr, {
                sandwormShardBonus: setBonuses.sandwormShardBonus,
                observatoryBonusPct: landmarks.observatoryArtifactBonusPct,
            });

            await coloniesCol.updateOne(
                { _id: colony._id },
                {
                    $inc: {
                        shards: roll.shards,
                        'stats.total_shifts': 1,
                        'stats.total_shards': roll.shards,
                        'stats.total_cores_dropped': roll.coreDropped ? 1 : 0,
                        'stats.total_artifacts_dropped': roll.artifactDropped ? 1 : 0,
                    },
                    $set: { updated_at: now },
                }
            );

            if (roll.shards > 0) {
                await recordCodexDiscovery(db, username, { shard: planet.shardType }, now);
            }
            if (roll.coreDropped) {
                await creditCore(db, username, planet.coreType, 1);
            }
            let artifactDoc = null;
            if (roll.artifactDropped) {
                artifactDoc = await mintPlanetArtifact(db, username, planet, now);
                if (artifactDoc) totalArtifactsDropped += 1;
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
                sandworm_bonus: setBonuses.sandwormShardBonus,
                shards: roll.shards,
                empty: roll.empty,
                core_dropped: roll.coreDropped,
                core_type: roll.coreDropped ? planet.coreType : null,
                artifact_dropped: Boolean(artifactDoc),
                artifact_name: artifactDoc ? artifactDoc.name : null,
                artifact_serial: artifactDoc ? artifactDoc.print : null,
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
                            colony_artifacts_dropped: totalArtifactsDropped,
                        },
                    },
                    { upsert: true }
                );
            } catch {}
            console.log(`[SC] colony-collect: ${username} collected ${results.length} shift(s) → ${totalShardsCollected} shards, ${totalCoresDropped} Core(s), ${totalArtifactsDropped} Artifact(s)`);
        }

        return results;
    } catch (err) {
        logError('SC_COLONY_COLLECT_FAIL', err, { fn: 'collectColonyShifts', username, planetTarget, service: 'SC' });
        return [];
    }
}

/**
 * Stage 2 — Claim Codex completion reward (Posting key `terracore_colony_codex_claim`).
 * - scope = '<planet>': requires all 5 set pieces discovered → awards Profile Title + 3 Cores
 * - scope = 'all': requires all 30 set pieces discovered → awards numbered Epic Avatar (#5999 Colony Sovereign)
 */
async function claimColonyCodexReward(username, scope, blockId, trxId, { db: dbOverride, now = Date.now() } = {}) {
    const db = dbOverride || ctx.db;
    try {
        if (!(await isColonyBetaAllowed(db, username))) {
            console.warn(`[SC] codex-claim rejected: ${username} not in colony beta`);
            return null;
        }
        const normScope = typeof scope === 'string' ? scope.toLowerCase() : '';
        const codexCol = db.collection('colony-codex');
        const codex = await codexCol.findOne({ username });
        if (!codex) return null;

        const ownedGearIds = new Set((codex.gear_ids || []).map(Number));

        if (normScope === 'all') {
            if (codex.claimed_master) return null;
            const allRequired = COLONY_GEAR_TEMPLATES.map(g => g.id);
            if (!allRequired.every(id => ownedGearIds.has(id))) {
                console.warn(`[SC] codex-claim(all) rejected: ${username} has ${ownedGearIds.size}/${allRequired.length} pieces`);
                return null;
            }
            const lock = await codexCol.updateOne(
                { username, claimed_master: { $ne: true } },
                {
                    $set: { claimed_master: true, updated_at: now },
                    $addToSet: { titles: 'Colony Sovereign' },
                }
            );
            if (lock.modifiedCount === 0) return null;

            const itemNumber = await allocateItemNumber(db);
            const serial = await allocateSerial(db, CODEX_MASTER_AVATAR.id);
            const rng = seedrandom(createSeed(blockId || 0, trxId || 'codex-master', `${username}:sovereign`));
            const { attributes } = rollColonyGearAttributes('avatar', 'epic', null, rng);

            const avatarDoc = {
                name: CODEX_MASTER_AVATAR.name,
                id: CODEX_MASTER_AVATAR.id,
                edition: 'Codex',
                print: serial,
                max_supply: 0,
                description: CODEX_MASTER_AVATAR.description,
                image: `https://api.terracoregame.com/images/${CODEX_MASTER_AVATAR.id}.png`,
                owner: username,
                type: 'avatar',
                rarity: 'epic',
                level: 1,
                equiped: false,
                burnt: false,
                salvaged: false,
                item_number: itemNumber,
                attributes,
                market: { listed: false, price: 0, seller: null, created: 0, expires: 0, sold: 0 },
                created_at: now,
            };
            await db.collection('items').insertOne(avatarDoc);
            await db.collection('colony-logs').insertOne({
                username,
                planet: 'all',
                action: 'codex_claim',
                reward: 'Colony Sovereign (Epic Avatar)',
                item_number: itemNumber,
                serial,
                time: now,
            });
            console.log(`[SC] codex-claim: ${username} claimed Master Codex Epic Avatar #${itemNumber} (serial #${serial})`);
            return { scope: 'all', item_number: itemNumber, serial, title: 'Colony Sovereign' };
        }

        const planet = getPlanet(normScope);
        if (!planet) return null;
        if (Array.isArray(codex.claimed_sets) && codex.claimed_sets.includes(planet.slug)) return null;

        const reqIds = COLONY_GEAR_TEMPLATES.filter(g => g.planet === planet.slug).map(g => g.id);
        if (!reqIds.every(id => ownedGearIds.has(id))) {
            console.warn(`[SC] codex-claim(${planet.slug}) rejected: ${username} missing pieces`);
            return null;
        }

        const lock = await codexCol.updateOne(
            { username, claimed_sets: { $ne: planet.slug } },
            {
                $addToSet: { claimed_sets: planet.slug, titles: planet.codexTitle },
                $set: { updated_at: now },
            }
        );
        if (lock.modifiedCount === 0) return null;

        await creditCore(db, username, planet.coreType, 3);
        await db.collection('colony-logs').insertOne({
            username,
            planet: planet.slug,
            action: 'codex_claim',
            title_awarded: planet.codexTitle,
            cores_awarded: 3,
            core_type: planet.coreType,
            time: now,
        });

        console.log(`[SC] codex-claim: ${username} claimed ${planet.setName} Codex reward (${planet.codexTitle} + 3 ${planet.coreType})`);
        return { scope: planet.slug, title: planet.codexTitle, cores: 3, core_type: planet.coreType };
    } catch (err) {
        logError('SC_COLONY_CODEX_FAIL', err, { fn: 'claimColonyCodexReward', username, scope, service: 'SC' });
        return null;
    }
}

module.exports = { rollShiftRewards, mintPlanetArtifact, collectColonyShifts, claimColonyCodexReward };
