const COLONY_SHIFT_DURATION_MS = 22 * 60 * 60 * 1000; // 22 hours
const COLONY_REACTOR_ATTACH_WINDOW_MS = 10 * 60 * 1000; // 10 min grace window

const COLONY_COSTS = {
    foundBase: 300,
    shiftBase: 80,
    fuseBase: 100,
    useFeePerCore: 100,       // base SCRAP per own-planet Core spent on crafting or rarity upgrading
    potionScrapBase: 25,      // small base SCRAP fee for shard-brewed potions
    shardsPerCore: 100,
    maxFuseBatch: 10,
    firstCraftCores: 2,       // first 2 pieces of each set discounted
    firstDiscountCount: 2,
    craftCores: 6,            // pieces #3+
    lowerCoreShare: 1 / 3,    // ceil(own * 1/3) from planet below
    upgradeCores: {
        common: 5,            // common -> uncommon
        uncommon: 12,         // uncommon -> rare
        rare: 30,             // rare -> epic
        epic: 75,             // epic -> legendary
    },
    salvageCoreReturn: 0.50,  // 50% of invested Cores returned on salvage, NEVER FLUX
    reactorFluxBase: 0.015,
    artifactBaseChance: 0.0001, // ~1 drop/week game-wide across active shifts (4x on Expedition)
    expeditionArtifactMult: 4,
    slippageTolerance: 0.99,
    poolShare: 0.70,
    jackpotShare: 0.05,
};

const RARITY_ORDER = ['common', 'uncommon', 'rare', 'epic', 'legendary'];
const NEXT_RARITY = {
    common: 'uncommon',
    uncommon: 'rare',
    rare: 'epic',
    epic: 'legendary',
};

const GEAR_SLOTS = ['weapon', 'armor', 'ship', 'avatar', 'special'];

const COLONY_BUILDINGS = {
    command:  { key: 'command',  name: 'Command Center', baseCost: 60, maxLevel: 10, minLevel: 1 },
    drill:    { key: 'drill',    name: 'Drill',          baseCost: 40, maxLevel: 10, minLevel: 1, perLevel: 0.08 },
    lab:      { key: 'lab',      name: 'Lab',            baseCost: 40, maxLevel: 10, minLevel: 1, perLevel: 0.18 },
    reactor:  { key: 'reactor',  name: 'Reactor',        baseCost: 40, maxLevel: 10, minLevel: 1 },
    landmark: { key: 'landmark', name: 'Landmark',       baseCost: 60, maxLevel: 10, minLevel: 0 },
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
        artifactMult: 1,
    },
    deep: {
        key: 'deep',
        name: 'Deep Dig',
        emptyChance: 0,
        minShards: 10,
        maxShards: 16,
        meanShards: 13,
        coreChance: 0.13,
        artifactMult: 1,
    },
    expedition: {
        key: 'expedition',
        name: 'Expedition',
        emptyChance: 0.30,
        minShards: 18,
        maxShards: 26,
        meanShards: 22,
        coreChance: 0.09,
        artifactMult: 4,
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
        setKey: 'sandworm',
        setName: 'Sandworm',
        forcedStat: null,
        setBonusDesc: '+10% / +20% / +35% shards on all colonies',
        setBonusTiers: { 2: 0.10, 3: 0.20, 5: 0.35 },
        codexTitle: 'Sandworm Warden',
        landmark: {
            key: 'vault',
            name: 'Vault',
            perLevel: 0.04,
            maxEffect: 0.40,
            desc: 'Protect 4%/lvl of unclaimed stash from raids (40% max)',
        },
        potion: {
            type: 'claim_consumable',
            name: 'Claim Potion',
            baseShards: 25,
            weeklyCap: null,
        },
        artifact: {
            id: 6000,
            name: 'Heart of the Sandworm',
            description: 'Ultra-rare legendary artifact recovered from the deep dunes of Terracore. Cannot be salvaged.',
        },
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
        setKey: 'leviathan',
        setName: 'Leviathan',
        forcedStat: 'defense',
        setBonusDesc: 'Raiders steal 15% / 30% / 50% less',
        setBonusTiers: { 2: 0.15, 3: 0.30, 5: 0.50 },
        codexTitle: 'Leviathan Guardian',
        landmark: {
            key: 'hangar',
            name: 'Hangar',
            perLevel: 0.02,
            maxEffect: 0.20,
            desc: '-2%/lvl boss fight FLUX cost (20% max)',
        },
        potion: {
            type: 'protection_consumable',
            name: 'Protection Potion',
            baseShards: 150,
            weeklyCap: 1,
        },
        artifact: {
            id: 6001,
            name: 'Eye of the Leviathan',
            description: 'Ultra-rare legendary artifact pulled from the trenches of Oceana. Cannot be salvaged.',
        },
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
        setKey: 'void_titan',
        setName: 'Void Titan',
        forcedStat: 'damage',
        setBonusDesc: 'Steal 15% / 30% / 50% more on winning raids',
        setBonusTiers: { 2: 0.15, 3: 0.30, 5: 0.50 },
        codexTitle: 'Void Titan',
        landmark: {
            key: 'barracks',
            name: 'Barracks',
            perLevel: 0.02,
            maxEffect: 0.20,
            desc: '+2%/lvl attack recharge speed (~7.2/day max)',
        },
        potion: {
            type: 'damage_consumable',
            name: 'Damage Potion',
            baseShards: 25,
            weeklyCap: null,
        },
        artifact: {
            id: 6002,
            name: 'Crown of the Void Titan',
            description: 'Ultra-rare legendary artifact forged in the orbital ruins of Celestia. Cannot be salvaged.',
        },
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
        setKey: 'overlord',
        setName: 'Overlord',
        forcedStat: 'crit',
        setBonusDesc: '5% / 10% / 20% extra relic draw on quest collect',
        setBonusTiers: { 2: 0.05, 3: 0.10, 5: 0.20 },
        codexTitle: 'Overlord of Spores',
        landmark: {
            key: 'apothecary',
            name: 'Apothecary',
            perLevel: 0.03,
            maxEffect: 0.30,
            desc: '-3%/lvl potion shard cost (30% max)',
        },
        potion: {
            type: 'crit_consumable',
            name: 'Crit Potion',
            baseShards: 25,
            weeklyCap: null,
        },
        artifact: {
            id: 6003,
            name: 'Bloom of the Overlord',
            description: 'Ultra-rare legendary artifact grown in the luminous canopy of Arborealis. Cannot be salvaged.',
        },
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
        setKey: 'kraken',
        setName: 'Kraken',
        forcedStat: 'dodge',
        setBonusDesc: '+4 / +8 / +15 pts raid dodge chance',
        setBonusTiers: { 2: 4, 3: 8, 5: 15 },
        codexTitle: 'Kraken Stalker',
        landmark: {
            key: 'signal_tower',
            name: 'Signal Tower',
            perLevel: 0.02,
            maxEffect: 0.20,
            desc: '-2%/lvl quest duration (20% max)',
        },
        potion: {
            type: 'dodge_consumable',
            name: 'Dodge Potion',
            baseShards: 25,
            weeklyCap: null,
        },
        artifact: {
            id: 6004,
            name: 'Ink of the Kraken',
            description: 'Ultra-rare legendary artifact distilled from the abyssal vents of Neptolith. Cannot be salvaged.',
        },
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
        setKey: 'phoenix',
        setName: 'Phoenix',
        forcedStat: 'luck',
        setBonusDesc: '5% / 10% / 20% re-roll on failed boss luck roll',
        setBonusTiers: { 2: 0.05, 3: 0.10, 5: 0.20 },
        codexTitle: 'Phoenix Reborn',
        landmark: {
            key: 'observatory',
            name: 'Observatory',
            perLevel: 0.05,
            maxEffect: 0.50,
            desc: '+5%/lvl artifact drop chance (+50% max)',
        },
        potion: {
            type: 'focus_consumable',
            name: 'Focus Potion',
            baseShards: 25,
            weeklyCap: null,
        },
        artifact: {
            id: 6005,
            name: 'Feather of the Phoenix',
            description: 'Ultra-rare legendary artifact tempered in the solar flares of Solisar. Cannot be salvaged.',
        },
        accent: '#fb923c',
    },
];

// 30 Colony Gear Templates (6 sets x 5 slots), numeric IDs 5000..5029
const COLONY_GEAR_TEMPLATES = [
    // Terracore — Sandworm
    { id: 5000, planet: 'terracore', setKey: 'sandworm',   slot: 'weapon',  name: 'Sandworm Fang',   description: 'Sandworm Colony Set weapon. Salvages into 50% of invested Cores.' },
    { id: 5001, planet: 'terracore', setKey: 'sandworm',   slot: 'armor',   name: 'Dunehide Plate',  description: 'Sandworm Colony Set armor. Salvages into 50% of invested Cores.' },
    { id: 5002, planet: 'terracore', setKey: 'sandworm',   slot: 'ship',    name: 'Dune Crawler',    description: 'Sandworm Colony Set ship. Salvages into 50% of invested Cores.' },
    { id: 5003, planet: 'terracore', setKey: 'sandworm',   slot: 'avatar',  name: 'Dune Prospector', description: 'Sandworm Colony Set avatar. Salvages into 50% of invested Cores.' },
    { id: 5004, planet: 'terracore', setKey: 'sandworm',   slot: 'special', name: 'Sandworm Drill',  description: 'Sandworm Colony Set special. Salvages into 50% of invested Cores.' },
    // Oceana — Leviathan
    { id: 5005, planet: 'oceana',    setKey: 'leviathan',  slot: 'weapon',  name: 'Leviathan Harpoon', description: 'Leviathan Colony Set weapon (Defense). Salvages into 50% of invested Cores.' },
    { id: 5006, planet: 'oceana',    setKey: 'leviathan',  slot: 'armor',   name: 'Tideplate',         description: 'Leviathan Colony Set armor (Defense). Salvages into 50% of invested Cores.' },
    { id: 5007, planet: 'oceana',    setKey: 'leviathan',  slot: 'ship',    name: 'Leviathan Hull',    description: 'Leviathan Colony Set ship (Defense). Salvages into 50% of invested Cores.' },
    { id: 5008, planet: 'oceana',    setKey: 'leviathan',  slot: 'avatar',  name: 'Tide Warden',       description: 'Leviathan Colony Set avatar (Defense). Salvages into 50% of invested Cores.' },
    { id: 5009, planet: 'oceana',    setKey: 'leviathan',  slot: 'special', name: 'Tidal Anchor',      description: 'Leviathan Colony Set special (Defense). Salvages into 50% of invested Cores.' },
    // Celestia — Void Titan
    { id: 5010, planet: 'celestia',  setKey: 'void_titan', slot: 'weapon',  name: 'Titan Maul',    description: 'Void Titan Colony Set weapon (Damage). Salvages into 50% of invested Cores.' },
    { id: 5011, planet: 'celestia',  setKey: 'void_titan', slot: 'armor',   name: 'Voidplate',     description: 'Void Titan Colony Set armor (Damage). Salvages into 50% of invested Cores.' },
    { id: 5012, planet: 'celestia',  setKey: 'void_titan', slot: 'ship',    name: 'Void Breaker',  description: 'Void Titan Colony Set ship (Damage). Salvages into 50% of invested Cores.' },
    { id: 5013, planet: 'celestia',  setKey: 'void_titan', slot: 'avatar',  name: 'Void Herald',   description: 'Void Titan Colony Set avatar (Damage). Salvages into 50% of invested Cores.' },
    { id: 5014, planet: 'celestia',  setKey: 'void_titan', slot: 'special', name: 'Titan Lens',    description: 'Void Titan Colony Set special (Damage). Salvages into 50% of invested Cores.' },
    // Arborealis — Overlord
    { id: 5015, planet: 'arborealis', setKey: 'overlord',  slot: 'weapon',  name: 'Sporelash',       description: 'Overlord Colony Set weapon (Crit). Salvages into 50% of invested Cores.' },
    { id: 5016, planet: 'arborealis', setKey: 'overlord',  slot: 'armor',   name: 'Mycelial Weave',  description: 'Overlord Colony Set armor (Crit). Salvages into 50% of invested Cores.' },
    { id: 5017, planet: 'arborealis', setKey: 'overlord',  slot: 'ship',    name: 'Bloomrunner',     description: 'Overlord Colony Set ship (Crit). Salvages into 50% of invested Cores.' },
    { id: 5018, planet: 'arborealis', setKey: 'overlord',  slot: 'avatar',  name: 'Spore Speaker',   description: 'Overlord Colony Set avatar (Crit). Salvages into 50% of invested Cores.' },
    { id: 5019, planet: 'arborealis', setKey: 'overlord',  slot: 'special', name: 'Overlord Censer', description: 'Overlord Colony Set special (Crit). Salvages into 50% of invested Cores.' },
    // Neptolith — Kraken
    { id: 5020, planet: 'neptolith', setKey: 'kraken',     slot: 'weapon',  name: 'Kraken Hook',   description: 'Kraken Colony Set weapon (Dodge). Salvages into 50% of invested Cores.' },
    { id: 5021, planet: 'neptolith', setKey: 'kraken',     slot: 'armor',   name: 'Inkshroud',     description: 'Kraken Colony Set armor (Dodge). Salvages into 50% of invested Cores.' },
    { id: 5022, planet: 'neptolith', setKey: 'kraken',     slot: 'ship',    name: 'Abyss Glider',  description: 'Kraken Colony Set ship (Dodge). Salvages into 50% of invested Cores.' },
    { id: 5023, planet: 'neptolith', setKey: 'kraken',     slot: 'avatar',  name: 'Deep Stalker',  description: 'Kraken Colony Set avatar (Dodge). Salvages into 50% of invested Cores.' },
    { id: 5024, planet: 'neptolith', setKey: 'kraken',     slot: 'special', name: 'Kraken Lure',   description: 'Kraken Colony Set special (Dodge). Salvages into 50% of invested Cores.' },
    // Solisar — Phoenix
    { id: 5025, planet: 'solisar',   setKey: 'phoenix',    slot: 'weapon',  name: 'Phoenix Talon', description: 'Phoenix Colony Set weapon (Luck). Salvages into 50% of invested Cores.' },
    { id: 5026, planet: 'solisar',   setKey: 'phoenix',    slot: 'armor',   name: 'Emberplate',    description: 'Phoenix Colony Set armor (Luck). Salvages into 50% of invested Cores.' },
    { id: 5027, planet: 'solisar',   setKey: 'phoenix',    slot: 'ship',    name: 'Sunwing',       description: 'Phoenix Colony Set ship (Luck). Salvages into 50% of invested Cores.' },
    { id: 5028, planet: 'solisar',   setKey: 'phoenix',    slot: 'avatar',  name: 'Ash Reborn',    description: 'Phoenix Colony Set avatar (Luck). Salvages into 50% of invested Cores.' },
    { id: 5029, planet: 'solisar',   setKey: 'phoenix',    slot: 'special', name: 'Phoenix Ember', description: 'Phoenix Colony Set special (Luck). Salvages into 50% of invested Cores.' },
];

const CODEX_MASTER_AVATAR = {
    id: 5999,
    name: 'Colony Sovereign',
    slot: 'avatar',
    rarity: 'epic',
    description: 'Numbered Epic Avatar awarded for completing all 6 planetary Colony Gear sets in the Codex.',
};

const PLANET_BY_SLUG = Object.assign(Object.create(null), Object.fromEntries(COLONY_PLANETS.map(p => [p.slug, p])));
const PLANET_BY_CORE = Object.assign(Object.create(null), Object.fromEntries(COLONY_PLANETS.map(p => [p.coreType, p])));
const PLANET_BY_SET  = Object.assign(Object.create(null), Object.fromEntries(COLONY_PLANETS.map(p => [p.setKey, p])));
const GEAR_BY_PLANET_SLOT = Object.fromEntries(COLONY_GEAR_TEMPLATES.map(g => [`${g.planet}:${g.slot}`, g]));
const GEAR_BY_ID = Object.fromEntries(COLONY_GEAR_TEMPLATES.map(g => [g.id, g]));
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

function getPlanetBySetKey(setKey) {
    if (!setKey || typeof setKey !== 'string') return null;
    return PLANET_BY_SET[setKey.toLowerCase()] || null;
}

function getGearTemplate(planetSlug, slot) {
    if (!planetSlug || !slot) return null;
    return GEAR_BY_PLANET_SLOT[`${String(planetSlug).toLowerCase()}:${String(slot).toLowerCase()}`] || null;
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
    const b = Object.hasOwn(COLONY_BUILDINGS, buildingKey) ? COLONY_BUILDINGS[buildingKey] : null;
    if (!b || !Number.isInteger(currentLevel) || currentLevel < b.minLevel || currentLevel >= b.maxLevel) return null;
    const n = Math.max(1, currentLevel);
    return calcScrapCost(b.baseCost * n * n, planet.mult, oracle);
}

function calcReactorFluxCost(planet) {
    return Number((COLONY_COSTS.reactorFluxBase * planet.mult).toFixed(6));
}

function calcReactorBonus(reactorLevel) {
    const L = Math.max(1, Math.min(10, Math.floor(reactorLevel || 1)));
    const shardBonus = Number((0.35 + 0.05 * (L - 1)).toFixed(4));
    const coreBonus = Number((0.25 + 0.05 * (L - 1)).toFixed(4));
    const ticketMult = L >= 10 ? 3.0 : (L >= 5 ? 2.5 : 2.0);
    return { shardBonus, coreBonus, ticketMult };
}

function calcCraftCost(planet, craftedCountForPlanet, oracle) {
    const isDiscounted = (craftedCountForPlanet || 0) < COLONY_COSTS.firstDiscountCount;
    const ownCores = isDiscounted ? COLONY_COSTS.firstCraftCores : COLONY_COSTS.craftCores;
    const lowerPlanet = planet.index > 0 ? COLONY_PLANETS[planet.index - 1] : null;
    const lowerCores = lowerPlanet ? Math.ceil(ownCores * COLONY_COSTS.lowerCoreShare) : 0;
    const scrap = calcScrapCost(ownCores * COLONY_COSTS.useFeePerCore, planet.mult, oracle);
    return {
        discounted: isDiscounted,
        ownCoreType: planet.coreType,
        ownCores,
        lowerCoreType: lowerPlanet ? lowerPlanet.coreType : null,
        lowerCores,
        scrap,
    };
}

function calcRarityUpgradeCost(planet, currentRarity, oracle) {
    const nextRarity = NEXT_RARITY[currentRarity];
    if (!nextRarity) return null;
    const ownCores = COLONY_COSTS.upgradeCores[currentRarity];
    const lowerPlanet = planet.index > 0 ? COLONY_PLANETS[planet.index - 1] : null;
    const lowerCores = lowerPlanet ? Math.ceil(ownCores * COLONY_COSTS.lowerCoreShare) : 0;
    const scrap = calcScrapCost(ownCores * COLONY_COSTS.useFeePerCore, planet.mult, oracle);
    return {
        fromRarity: currentRarity,
        toRarity: nextRarity,
        ownCoreType: planet.coreType,
        ownCores,
        lowerCoreType: lowerPlanet ? lowerPlanet.coreType : null,
        lowerCores,
        scrap,
    };
}

function calcPotionBrewCost(planet, apothecaryLevel, oracle) {
    const L = Math.max(0, Math.min(10, Math.floor(apothecaryLevel || 0)));
    const discount = Math.min(0.30, L * 0.03);
    const shards = Math.max(1, Math.ceil(planet.potion.baseShards * (1 - discount)));
    const scrap = calcScrapCost(COLONY_COSTS.potionScrapBase, planet.mult, oracle);
    return {
        potionType: planet.potion.type,
        potionName: planet.potion.name,
        shards,
        baseShards: planet.potion.baseShards,
        discountPct: Math.round(discount * 100),
        scrap,
        weeklyCap: planet.potion.weeklyCap,
    };
}

function resolveSetTierBonus(planet, pieceCount) {
    if (!planet || !planet.setBonusTiers) return 0;
    if (pieceCount >= 5) return planet.setBonusTiers[5];
    if (pieceCount >= 3) return planet.setBonusTiers[3];
    if (pieceCount >= 2) return planet.setBonusTiers[2];
    return 0;
}

function getWeekBounds(nowMs = Date.now()) {
    const d = new Date(nowMs);
    const utcDay = d.getUTCDay();
    const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - utcDay, 0, 0, 0, 0);
    const endMs = startMs + 7 * 24 * 60 * 60 * 1000;
    const weekId = new Date(startMs).toISOString().slice(0, 10);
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
    if (feed && feed.colony_beta_enabled === false) return true;

    const users = Array.isArray(feed?.colony_beta_users) ? feed.colony_beta_users : [];
    return users.some(u => typeof u === 'string' && u.toLowerCase() === norm);
}

module.exports = {
    COLONY_SHIFT_DURATION_MS,
    COLONY_REACTOR_ATTACH_WINDOW_MS,
    COLONY_COSTS,
    RARITY_ORDER,
    NEXT_RARITY,
    GEAR_SLOTS,
    COLONY_BUILDINGS,
    COLONY_SHIFTS,
    COLONY_PLANETS,
    COLONY_GEAR_TEMPLATES,
    CODEX_MASTER_AVATAR,
    GEAR_BY_ID,
    CORE_TYPES,
    ALWAYS_ALLOWED_ADMIN,
    getPlanet,
    getPlanetByCoreType,
    getPlanetBySetKey,
    getGearTemplate,
    isValidCoreType,
    calcScrapCost,
    calcFoundCost,
    calcShiftCost,
    calcFuseCost,
    calcUpgradeCost,
    calcReactorFluxCost,
    calcReactorBonus,
    calcCraftCost,
    calcRarityUpgradeCost,
    calcPotionBrewCost,
    resolveSetTierBonus,
    getWeekBounds,
    getColonyOracle,
    isColonyBetaAllowed,
};
