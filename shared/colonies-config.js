const COLONY_SHIFT_DURATION_MS = 22 * 60 * 60 * 1000; // 22 hours
const COLONY_REACTOR_ATTACH_WINDOW_MS = 10 * 60 * 1000; // 10 min grace window for separate/bundled FLUX burn

const COLONY_COSTS = {
    foundBase: 300,
    shiftBase: 80,
    fuseBase: 100,
    shardsPerCore: 100,
    maxFuseBatch: 10,
    reactorFluxBase: 0.015,
    slippageTolerance: 0.99,
    poolShare: 0.70,
    jackpotShare: 0.05,
};

const COLONY_BUILDINGS = {
    command: { key: 'command', name: 'Command Center', baseCost: 60, maxLevel: 10 },
    drill:   { key: 'drill',   name: 'Drill',          baseCost: 40, maxLevel: 10, perLevel: 0.08 },
    lab:     { key: 'lab',     name: 'Lab',            baseCost: 40, maxLevel: 10, perLevel: 0.18 },
    reactor: { key: 'reactor', name: 'Reactor',        baseCost: 40, maxLevel: 10 },
};

const COLONY_SHIFTS = {
    steady: {
        key: 'steady',
        name: 'Steady Dig',
        emptyChance: 0,
        minShards: 20,
        maxShards: 28,
        meanShards: 24,
        coreChance: 0.02,
    },
    deep: {
        key: 'deep',
        name: 'Deep Dig',
        emptyChance: 0,
        minShards: 10,
        maxShards: 16,
        meanShards: 13,
        coreChance: 0.13,
    },
    expedition: {
        key: 'expedition',
        name: 'Expedition',
        emptyChance: 0.30,
        minShards: 18,
        maxShards: 26,
        meanShards: 22,
        coreChance: 0.09,
    },
};

const COLONY_PLANETS = [
    {
        index: 0,
        slug: 'terracore',
        name: 'Terracore',
        level: 1,
        mult: 1,
        stake: 0,
        shardType: 'dune_shard',
        shardName: 'Dune Shards',
        coreType: 'dune_core',
        coreName: 'Dune Core',
        setName: 'Sandworm',
        accent: '#f59e0b',
    },
    {
        index: 1,
        slug: 'oceana',
        name: 'Oceana',
        level: 4,
        mult: 1.5,
        stake: 2500,
        shardType: 'tide_shard',
        shardName: 'Tide Shards',
        coreType: 'tide_core',
        coreName: 'Tide Core',
        setName: 'Leviathan',
        accent: '#22d3ee',
    },
    {
        index: 2,
        slug: 'celestia',
        name: 'Celestia',
        level: 8,
        mult: 2.25,
        stake: 10000,
        shardType: 'void_shard',
        shardName: 'Void Shards',
        coreType: 'void_core',
        coreName: 'Void Core',
        setName: 'Void Titan',
        accent: '#a78bfa',
    },
    {
        index: 3,
        slug: 'arborealis',
        name: 'Arborealis',
        level: 10,
        mult: 3.375,
        stake: 25000,
        shardType: 'spore_shard',
        shardName: 'Spore Shards',
        coreType: 'spore_core',
        coreName: 'Spore Core',
        setName: 'Overlord',
        accent: '#4ade80',
    },
    {
        index: 4,
        slug: 'neptolith',
        name: 'Neptolith',
        level: 14,
        mult: 5.0625,
        stake: 60000,
        shardType: 'abyss_shard',
        shardName: 'Abyss Shards',
        coreType: 'abyss_core',
        coreName: 'Abyss Core',
        setName: 'Kraken',
        accent: '#3b82f6',
    },
    {
        index: 5,
        slug: 'solisar',
        name: 'Solisar',
        level: 18,
        mult: 7.59375,
        stake: 150000,
        shardType: 'sun_shard',
        shardName: 'Sun Shards',
        coreType: 'sun_core',
        coreName: 'Sun Core',
        setName: 'Phoenix',
        accent: '#fb923c',
    },
];

const PLANET_BY_SLUG = Object.fromEntries(COLONY_PLANETS.map(p => [p.slug, p]));
const PLANET_BY_CORE = Object.fromEntries(COLONY_PLANETS.map(p => [p.coreType, p]));
const CORE_TYPES = COLONY_PLANETS.map(p => p.coreType);
const ALWAYS_ALLOWED_ADMIN = 'crypt0gnome';

function getPlanet(slug) {
    if (!slug || typeof slug !== 'string') return null;
    return PLANET_BY_SLUG[slug.toLowerCase()] || null;
}

function getPlanetByCoreType(coreType) {
    if (!coreType || typeof coreType !== 'string') return null;
    return PLANET_BY_CORE[coreType.toLowerCase()] || null;
}

function isValidCoreType(type) {
    return typeof type === 'string' && Boolean(PLANET_BY_CORE[type.toLowerCase()]);
}

function calcScrapCost(base, mult, oracle) {
    return Math.ceil(base * mult * oracle);
}

function calcFoundCost(planet, oracle) {
    return calcScrapCost(COLONY_COSTS.foundBase, planet.mult, oracle);
}

function calcShiftCost(planet, oracle) {
    return calcScrapCost(COLONY_COSTS.shiftBase, planet.mult, oracle);
}

function calcFuseCost(planet, qty, oracle) {
    return calcScrapCost(COLONY_COSTS.fuseBase * qty, planet.mult, oracle);
}

function calcUpgradeCost(planet, buildingKey, currentLevel, oracle) {
    const b = COLONY_BUILDINGS[buildingKey];
    if (!b || !Number.isInteger(currentLevel) || currentLevel < 1 || currentLevel >= b.maxLevel) return null;
    return calcScrapCost(b.baseCost * currentLevel * currentLevel, planet.mult, oracle);
}

function calcReactorFluxCost(planet) {
    return Number((COLONY_COSTS.reactorFluxBase * planet.mult).toFixed(6));
}

function calcReactorBonus(reactorLevel) {
    const L = Math.max(1, Math.min(10, Math.floor(reactorLevel || 1)));
    const shardBonus = Number((0.35 + 0.05 * (L - 1)).toFixed(4)); // +35% at L1 -> +80% at L10
    const coreBonus = Number((0.25 + 0.05 * (L - 1)).toFixed(4));  // +25% at L1 -> +70% at L10
    const ticketMult = L >= 10 ? 3.0 : (L >= 5 ? 2.5 : 2.0);
    return { shardBonus, coreBonus, ticketMult };
}

function getWeekBounds(nowMs = Date.now()) {
    const d = new Date(nowMs);
    const utcDay = d.getUTCDay(); // 0 = Sunday
    const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - utcDay, 0, 0, 0, 0);
    const endMs = startMs + 7 * 24 * 60 * 60 * 1000;
    const startDate = new Date(startMs);
    const weekId = startDate.toISOString().slice(0, 10);
    return { weekId, weekStart: startMs, weekEnd: endMs };
}

async function getColonyOracle(db) {
    const feed = await db.collection('price_feed').findOne({ date: 'global' });
    const mult = feed && typeof feed.quest_cost_multiplier === 'number' && feed.quest_cost_multiplier > 0
        ? feed.quest_cost_multiplier
        : 1.0;
    return mult;
}

async function isColonyBetaAllowed(db, username) {
    if (!username || typeof username !== 'string') return false;
    const norm = username.trim().toLowerCase();
    if (norm === ALWAYS_ALLOWED_ADMIN) return true;

    const feed = await db.collection('price_feed').findOne({ date: 'global' });
    // Default beta enabled = true until explicitly disabled (`colony_beta_enabled === false`)
    if (feed && feed.colony_beta_enabled === false) return true;

    const users = Array.isArray(feed?.colony_beta_users) ? feed.colony_beta_users : [];
    return users.some(u => typeof u === 'string' && u.toLowerCase() === norm);
}

module.exports = {
    COLONY_SHIFT_DURATION_MS,
    COLONY_REACTOR_ATTACH_WINDOW_MS,
    COLONY_COSTS,
    COLONY_BUILDINGS,
    COLONY_SHIFTS,
    COLONY_PLANETS,
    CORE_TYPES,
    ALWAYS_ALLOWED_ADMIN,
    getPlanet,
    getPlanetByCoreType,
    isValidCoreType,
    calcScrapCost,
    calcFoundCost,
    calcShiftCost,
    calcFuseCost,
    calcUpgradeCost,
    calcReactorFluxCost,
    calcReactorBonus,
    getWeekBounds,
    getColonyOracle,
    isColonyBetaAllowed,
};
