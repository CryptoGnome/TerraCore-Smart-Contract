/* Failure cases for the 2026-12-18 audit fixes (smart contract).
 * Usage: node tests/audit-fixes.check.js [checkout path] [mongo url]
 * Needs a throwaway MongoDB: podman run -d --rm --name tc-audit-sc-mongo -p 127.0.0.1:27517:27017 docker.io/library/mongo:7
 * It wipes the database tc_audit_sc_check on that server. Never point it at a real database.
 * Runs the real handler code against a throwaway MongoDB. Chain broadcasts are stubbed.
 * Each case states what MUST be true. Exit code 1 if any case fails. */
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const WT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const MONGO = process.argv[3] || 'mongodb://127.0.0.1:27517';
if (!/^mongodb:\/\/127\.0\.0\.1:27517(\/|$)/.test(MONGO)) {
    console.error('Refusing to run: this script wipes its database and only targets the throwaway server on 127.0.0.1:27517.');
    process.exit(2);
}
const R = (p) => require(path.join(WT, p));
const { MongoClient } = R('node_modules/mongodb');

process.env.ENABLE_REVENUE_SWEEP = 'true';
const quiet = { log: console.log, warn: console.warn, error: console.error };
if (!process.env.VERBOSE) { console.log = () => {}; console.warn = () => {}; console.error = () => {}; }

// ---- stubs installed BEFORE the service modules load (they destructure at require time) ----
const hd = R('shared/hivedex');
const realSweep = hd.sweepOrderBook;
const stub = {
    issueCalls: [], issueImpl: async () => ({ id: 'stub-tx' }),
    markets: [], oracle: {}, sweepCalls: [], sellOrders: [], burns: [], fluxBalance: 0,
};
hd.issueToken = async (a) => { stub.issueCalls.push(a); return stub.issueImpl(a); };
hd.getMarkets = async () => ({ markets: stub.markets });
hd.getOracleMarketPrice = async (sym) => stub.oracle[sym] || { price: null, source: 'none' };
hd.sweepOrderBook = async (a) => { stub.sweepCalls.push(a); return { filled: false, reason: 'stub', spentHive: 0, fills: [] }; };
hd.getBalance = async () => stub.fluxBalance;
hd.getStatus = async () => ({ synced_block: 1000, chain_lib: 1000 });
hd.getOpenOrders = async () => ({ orders: [] });
hd.burnToken = async (a) => { stub.burns.push(a); return { id: 'burn' }; };
hd.createSellOrder = async (a) => { stub.sellOrders.push(a); return { id: 'sell' }; };
hd.cancelSellOrder = async () => ({ id: 'cancel' });
const retry = R('shared/retry');
const realSleep = retry.sleep;
retry.sleep = async () => {};

const hook = { send: async () => {} };
const hiveStub = {
    blockId: 'blk-default', hiveBalance: '0.000 HIVE', transfers: [],
    api: {
        getBlockAsync: async () => ({ block_id: hiveStub.blockId, transactions: [] }),
        getAccountsAsync: async () => [{ balance: hiveStub.hiveBalance }],
        getDynamicGlobalPropertiesAsync: async () => ({ head_block_number: 1000, last_irreversible_block_num: 990 }),
    },
    broadcast: {
        transferAsync: async (...a) => { hiveStub.transfers.push(a); return { id: 't' }; },
        transfer: (wif, from, to, amount, memo, cb) => { hiveStub.transfers.push([from, to, amount, memo]); cb(null, { id: 't' }); },
        customJson: (wif, a, b, id, json, cb) => cb(null, { id: 'cj' }),
        send: (tx, keys, cb) => cb(null, { id: 'send' }),
    },
};

const ctxs = ['services/nft/context', 'services/smart-contract/context', 'services/hive-engine/context', 'services/lb-rewards/context'].map(R);
const [nftCtx, scCtx, heCtx, lbCtx] = ctxs;

const results = [];
let db, client;

// Clear rather than drop: on this throwaway server the first write to a new collection after a
// database drop takes ~2s, which let un-awaited queue writes from one case land in the next.
async function wipe() { for (const col of await db.collections()) await col.deleteMany({}); }
async function reset() {
    await wipe();
    stub.issueCalls = []; stub.issueImpl = async () => ({ id: 'stub-tx' });
    stub.markets = []; stub.oracle = {}; stub.sweepCalls = []; stub.sellOrders = []; stub.burns = []; stub.fluxBalance = 0;
    hiveStub.transfers = []; hiveStub.blockId = 'blk-default'; hiveStub.hiveBalance = '0.000 HIVE';
}
async function t(id, must, fn) {
    await reset();
    if (process.env.ONLY && !id.startsWith(process.env.ONLY)) return;
    try { await fn(); results.push({ id, must, pass: true }); }
    catch (e) { results.push({ id, must, pass: false, why: String(e && e.message || e).split('\n')[0].slice(0, 300) }); }
    await wait(250); // let un-awaited queue inserts from the handlers land before the next reset
}
const c = (n) => db.collection(n);
const wait = (ms) => realSleep ? new Promise(r => setTimeout(r, ms)) : null;
const cj = (id, json, user = 'mallory') => ['custom_json', { id, json: typeof json === 'string' ? json : JSON.stringify(json), required_auths: [user], required_posting_auths: [] }];
const xfer = (from, amount, memo) => ['transfer', { from, to: 'terracore.market', amount, memo: typeof memo === 'string' ? memo : JSON.stringify(memo) }];
const market0 = () => ({ listed: false, amount: 0, price: 0, seller: null, created: 0, expires: 0, sold: 0 });
const player = (username, o = {}) => ({
    username, version: 1, scrap: 0, cooldown: Date.now(), hiveEngineStake: 1000, attacks: 8, lastregen: Date.now(),
    last_upgrade_time: Date.now(), registrationTime: 1, claims: 5, lastclaim: Date.now(), lastPayout: 1, level: 10, experience: 0,
    stats: { damage: 10, defense: 10, engineering: 0, dodge: 0, crit: 0, luck: 0 },
    consumables: { protection: 0, protection_times: [], focus: 0 }, items: {}, ...o,
});
const item = (n, owner, o = {}) => ({
    item_number: n, id: 2000, name: 'Blade', type: 'weapon', rarity: 'common', owner, equiped: false, salvaged: false,
    attributes: { damage: 10, defense: 0, engineering: 0, dodge: 0, crit: 0, luck: 1 }, market: { listed: false, price: 0, seller: null, created: 0 }, ...o,
});
const relic = (username, amount, listed, price = '1.000 HIVE') => ({
    username, type: 'common_relics', version: 1, amount,
    market: listed ? { listed: true, amount: listed, price, seller: username, created: 1, expires: 0, sold: 0 } : market0(),
});

async function main() {
    client = await MongoClient.connect(MONGO);
    db = client.db('tc_audit_sc_check');
    await db.dropDatabase();
    // Creating a collection is slow on this server (~2s); make the ones the handlers write to without
    // awaiting up front, so those writes land in milliseconds and stay inside their own case.
    for (const n of ['crate-transactions', 'equip-transactions', 'combine-transactions', 'use-transactions']) await db.createCollection(n);
    for (const x of ctxs) Object.assign(x, { db, client, hive: hiveStub, wif: 'fake-active', wif2: 'fake-active2', hook, hook2: hook, hook3: hook, hook4: hook, market_hook: hook, boss_hook: hook, forge_hook: hook, quest_hook: hook });

    const nft = R('services/nft/lib/handlers').handleOperation;
    const sc = R('services/smart-contract/lib/handlers').handleOperation;
    const he = R('services/hive-engine/lib/handlers').handleHiveDexEvent;
    const { equipItem, salvageNFT } = R('services/nft/lib/items');
    const { transferItem } = R('services/nft/lib/marketplace');
    const { open_crate } = R('services/nft/lib/crates');
    const { battle } = R('services/smart-contract/lib/combat');
    const { claim } = R('services/smart-contract/lib/claims');
    const cycle = R('services/lb-rewards/cycle');
    const heColonies = R('services/hive-engine/lib/colonies');

    // ───────── C1: one malformed operation must never stop block processing ─────────
    await t('C1-poison-nft', 'NFT handler never throws on malformed player JSON', async () => {
        const ids = ['tm_create', 'tm_cancel', 'tm_transfer', 'terracore_open_crate', 'terracore_equip', 'terracore_unequip', 'terracore_salvage', 'terracore_combine', 'terracore_use_consumable'];
        const bodies = ['null', '[null]', '"x"', '5', '[]', '{}', '{bad', '[[null]]', '{"type":null}', '{"type":5,"item_number":{"$ne":1}}'];
        const thrown = [];
        for (const id of ids) for (const b of bodies) {
            try { await nft(cj(id, b), 'blk', 'trx', 0); } catch (e) { thrown.push(`${id} ${b}: ${e.message}`); }
        }
        for (const m of ['null', '[1]', '5', '{"action":"tm_purchase"}', '{"action":"tm_purchase","type":5}', '{"action":"tm_purchase","type":"items","item_number":{"$gt":0}}']) {
            try { await nft(xfer('mallory', '1.000 HIVE', m), 'blk', 'trx-' + m, 0); } catch (e) { thrown.push(`transfer ${m}: ${e.message}`); }
        }
        assert.deepStrictEqual(thrown, []);
    });
    await t('C1-poison-sc', 'SC handler never throws on malformed player JSON', async () => {
        const ids = ['terracore_claim', 'terracore_battle', 'terracore_quest_collect', 'terracore_colony_collect', 'terracore_colony_codex_claim'];
        const bodies = ['null', '[null]', '"x"', '5', '[]', '{}', '{bad'];
        const thrown = [];
        for (const id of ids) for (const b of bodies) {
            try { await sc(cj(id, b), 'blk', 'trx'); } catch (e) { thrown.push(`${id} ${b}: ${e.message}`); }
        }
        assert.deepStrictEqual(thrown, []);
    });
    await t('C1-battle-target-type', 'battle with a non-string target queues nothing', async () => {
        await sc(cj('terracore_battle', { target: { $ne: '' } }), 'blk', 'trx');
        assert.strictEqual(await c('transactions').countDocuments({ type: 'battle' }) + await c('transactions').countDocuments({ target: { $type: 'object' } }), 0);
    });
    await t('C1-loop-isolation (static)', 'app.js block loop wraps each handler call in its own try/catch', async () => {
        const src = fs.readFileSync(path.join(WT, 'services/app.js'), 'utf8');
        assert.ok(/try\s*\{\s*await scHandleOp\(/.test(src), 'scHandleOp is not inside a per-op try');
        assert.ok(/try\s*\{\s*await nftHandleOp\(/.test(src), 'nftHandleOp is not inside a per-op try');
    });
    await t('C1-refund-replay', 'the same stray deposit processed twice is refunded once', async () => {
        const op = xfer('bob', '1.000 HIVE', 'hello');
        await nft(op, 'blk', 'trxA', 7); await nft(op, 'blk', 'trxA', 7);
        assert.strictEqual(await c('market-transactions').countDocuments({ username: 'bob' }), 1);
    });
    await t('C1-purchase-replay', 'replaying a completed purchase does not refund the buyer', async () => {
        await c('items').insertOne(item(20, 'sam', { market: { listed: true, price: '1.000 HIVE', seller: 'sam', created: 1 } }));
        const op = xfer('bob', '1.000 HIVE', { action: 'tm_purchase-x', type: 'items', item_number: '20', buyer: 'bob', seller: 'sam' });
        await nft(op, 'blk', 'trxB', 3);
        assert.strictEqual((await c('items').findOne({ item_number: 20 })).owner, 'bob', 'legit purchase should succeed');
        const rows = await c('market-transactions').find({}).toArray();
        assert.deepStrictEqual(rows.map(r => `${r.username}:${r.amount}`).sort(), ['sam:0.950 HIVE', 'terracore:0.050 HIVE']);
        await nft(op, 'blk', 'trxB', 3);
        assert.strictEqual(await c('market-transactions').countDocuments({ username: 'bob' }), 0, 'buyer refunded on replay');
    });
    await t('C1-array-caps', 'equip / unequip / open_crate arrays are capped at 50 entries', async () => {
        await c('crates').insertOne({ owner: 'mallory', rarity: 'common', item_number: 1, market: market0() });
        await nft(cj('terracore_equip', Array.from({ length: 500 }, (_, i) => ({ item_number: i }))), 'blk', 'trx', 0);
        await nft(cj('terracore_open_crate', Array.from({ length: 500 }, () => ({ crate_type: 'common' }))), 'blk', 'trx', 1);
        await wait(400); // the handler does not await its queue inserts
        const e = await c('equip-transactions').countDocuments({}), o = await c('crate-transactions').countDocuments({});
        assert.ok(e === 50 && o === 50, `queued equip=${e} open=${o}`);
    });
    await t('C1-crate-type-operator', 'open_crate with a query-operator crate_type queues nothing', async () => {
        await c('crates').insertOne({ owner: 'mallory', rarity: 'epic', item_number: 1, market: market0() });
        await nft(cj('terracore_open_crate', { crate_type: { $ne: null } }), 'blk', 'trx', 0);
        await wait(300); // the handler does not await its queue insert
        const q = await c('crate-transactions').find({}).toArray();
        assert.strictEqual(q.length, 0, 'queued: ' + JSON.stringify(q.slice(0, 2)));
    });

    // ───────── C2: marketplace purchase ─────────
    await t('C2-seller-operator', 'a query-operator "seller" is refunded and changes nothing', async () => {
        await c('relics').insertOne(relic('sam', 5, 5));
        await nft(xfer('mallory', '1.000 HIVE', { action: 'tm_purchase-x', type: 'common_relics', seller: { $ne: '' }, buyer: 'mallory', amount: 1 }), 'blk', 'trx1', 0);
        assert.strictEqual((await c('relics').findOne({ username: 'sam' })).amount, 5, 'seller stack changed');
        assert.strictEqual(await c('relics').countDocuments({ username: 'mallory' }), 0, 'attacker credited');
        const rows = await c('market-transactions').find({}).toArray();
        assert.deepStrictEqual(rows.map(r => `${r.username}:${r.amount}`), ['mallory:1.000 HIVE']);
    });
    await t('C2-buyer-is-sender', 'goods go to the account that paid, not memo.buyer', async () => {
        await c('relics').insertOne(relic('sam', 5, 5));
        await nft(xfer('bob', '1.000 HIVE', { action: 'tm_purchase-x', type: 'common_relics', seller: 'sam', buyer: 'someoneelse', amount: 1 }), 'blk', 'trx1', 0);
        assert.strictEqual((await c('relics').findOne({ username: 'bob' }) || {}).amount, 1, 'payer not credited');
        assert.strictEqual(await c('relics').countDocuments({ username: 'someoneelse' }), 0);
    });
    await t('C2-relic-legit', 'a normal relic purchase moves the stack and pays 95% / 5%', async () => {
        await c('relics').insertOne(relic('sam', 5, 3));
        await nft(xfer('bob', '2.000 HIVE', { action: 'tm_purchase-x', type: 'common_relics', seller: 'sam', buyer: 'bob', amount: 2 }), 'blk', 'trx1', 0);
        const s = await c('relics').findOne({ username: 'sam' });
        assert.strictEqual(s.amount, 3); assert.strictEqual(s.market.amount, 1); assert.strictEqual(s.market.listed, true);
        assert.strictEqual((await c('relics').findOne({ username: 'bob' })).amount, 2);
        const rows = await c('market-transactions').find({}).toArray();
        assert.deepStrictEqual(rows.map(r => `${r.username}:${r.amount}`).sort(), ['sam:1.900 HIVE', 'terracore:0.100 HIVE']);
        await nft(xfer('bob', '1.000 HIVE', { action: 'tm_purchase-x', type: 'common_relics', seller: 'sam', buyer: 'bob', amount: 1 }), 'blk', 'trx2', 0);
        const s2 = await c('relics').findOne({ username: 'sam' });
        assert.strictEqual(s2.market.listed, false, 'listing should close when sold out'); assert.strictEqual(s2.market.amount, 0);
    });
    await t('C2-oversell-race', 'two simultaneous purchases cannot oversell a listing', async () => {
        await c('relics').insertOne(relic('sam', 3, 3));
        const m = (b) => xfer(b, '2.000 HIVE', { action: 'tm_purchase-x', type: 'common_relics', seller: 'sam', buyer: b, amount: 2 });
        await Promise.all([nft(m('bob'), 'blk', 'trx1', 0), nft(m('carl'), 'blk', 'trx2', 0)]);
        const s = await c('relics').findOne({ username: 'sam' });
        const bought = (await c('relics').find({ username: { $in: ['bob', 'carl'] } }).toArray()).reduce((a, r) => a + r.amount, 0);
        assert.strictEqual(s.amount + bought, 3, `relics conserved? seller=${s.amount} bought=${bought}`);
        assert.ok(s.amount >= 0 && s.market.amount >= 0, 'negative balance');
        assert.strictEqual(await c('market-transactions').countDocuments({ type: /^Refund/ }), 1, 'loser must be refunded');
    });
    await t('C2-hbd-payment', 'paying an item priced in HIVE with HBD is refunded in HBD', async () => {
        await c('items').insertOne(item(20, 'sam', { market: { listed: true, price: '1.000 HIVE', seller: 'sam', created: 1 } }));
        await nft(xfer('bob', '1.000 HBD', { action: 'tm_purchase-x', type: 'items', item_number: '20', buyer: 'bob', seller: 'sam' }), 'blk', 'trx1', 0);
        assert.strictEqual((await c('items').findOne({ item_number: 20 })).owner, 'sam');
        const rows = await c('market-transactions').find({}).toArray();
        assert.deepStrictEqual(rows.map(r => `${r.username}:${r.amount}`), ['bob:1.000 HBD']);
    });
    await t('C2-listing-price', 'only "N.NNN HIVE" prices can be listed; the site format still works', async () => {
        for (let i = 1; i <= 6; i++) await c('items').insertOne(item(i, 'sam'));
        const bad = ['abc HIVE', '1e3', -1, '1.000 HBD', '1.0000 HIVE'];
        for (let i = 0; i < bad.length; i++) await nft(cj('tm_create', { type: 'items', item_number: i + 1, price: bad[i] }, 'sam'), 'blk', 'trx', i);
        assert.strictEqual(await c('items').countDocuments({ 'market.listed': true }), 0, 'bad price was listed');
        await nft(cj('tm_create', { type: 'items', item_number: 6, price: '1.500 HIVE' }, 'sam'), 'blk', 'trx', 9);
        assert.strictEqual((await c('items').findOne({ item_number: 6 })).market.listed, true, 'valid listing rejected');
    });

    // ───────── H5: battle applies each side exactly once ─────────
    const battleCase = async (targetExtra, attackerExtra) => {
        await c('players').insertMany([
            player('att', { stats: { damage: 100, defense: 10, engineering: 0, dodge: 0, crit: 0, luck: 0 }, ...attackerExtra }),
            player('tgt', { scrap: 100, ...targetExtra }),
        ]);
        await battle('att', 'tgt', 'blk', 'trx', 'h1');
        const a = await c('players').findOne({ username: 'att' }), g = await c('players').findOne({ username: 'tgt' });
        const logs = await c('battle_logs').find({ scrap: { $gt: 0 } }).toArray();
        assert.strictEqual(logs.length, 1, 'expected one successful battle log');
        const gain = a.scrap, loss = 100 - g.scrap;
        assert.ok(Math.abs(gain - loss) < 0.01, `attacker gained ${gain} but target lost ${loss}`);
        assert.ok(Math.abs(gain - logs[0].scrap) < 0.01, `attacker gained ${gain}, log says ${logs[0].scrap}`);
    };
    await t('H5-first-battle', 'target with no lastBattle: attacker gain == target loss == logged steal', () => battleCase({}, {}));
    await t('H5-focus', 'attacker using focus: attacker gain == target loss == logged steal', () =>
        battleCase({ lastBattle: Date.now() - 120000 }, { consumables: { protection: 0, protection_times: [], focus: 1 } }));

    // ───────── H6: transfers and equip ─────────
    await t('H6-transfer-receiver', 'tm_transfer needs a valid Hive account name as receiver', async () => {
        const bad = [{ $ne: 1 }, ['a'], 5, '', 'A B', 'x'.repeat(40), null];
        for (let i = 0; i < bad.length; i++) {
            await c('items').insertOne(item(i + 1, 'sam'));
            await nft(cj('tm_transfer', { type: 'items', item_number: i + 1, receiver: bad[i] }, 'sam'), 'blk', 'trx', i);
        }
        assert.strictEqual(await c('items').countDocuments({ owner: 'sam' }), bad.length, 'an invalid receiver was accepted');
        await c('items').insertOne(item(99, 'sam'));
        await nft(cj('tm_transfer', { type: 'items', item_number: 99, receiver: 'bob.alt-1' }, 'sam'), 'blk', 'trx', 50);
        assert.strictEqual((await c('items').findOne({ item_number: 99 })).owner, 'bob.alt-1', 'valid transfer rejected');
    });
    await t('H6-equip-race', 'an item transferred away mid-equip is not left equipped on the old owner', async () => {
        const slot = { item_number: 1, item_id: 2000, item_equipped: true, attributes: item(1).attributes };
        await c('players').insertOne(player('pat', { items: { weapon: slot } }));
        await c('items').insertMany([item(1, 'pat', { equiped: true }), item(2, 'pat', { attributes: { damage: 99, defense: 0, engineering: 0, dodge: 0, crit: 0, luck: 0 } })]);
        const p = equipItem('pat', 2);
        await wait(300);
        await transferItem({ type: 'items', item_number: 2, receiver: 'alt' }, 'pat');
        await p;
        const pl = await c('players').findOne({ username: 'pat' }), it = await c('items').findOne({ item_number: 2 });
        assert.ok(!(pl.items.weapon.item_number === 2 && it.owner !== 'pat'), `pat still has #2 equipped but owner is ${it.owner}`);
        assert.ok(!(it.owner !== 'pat' && it.equiped), 'item is marked equipped for a non-owner');
    });
    await t('H6-equip-legit', 'a normal equip still works', async () => {
        await c('players').insertOne(player('pat'));
        await c('items').insertOne(item(2, 'pat'));
        await equipItem('pat', 2);
        assert.strictEqual((await c('players').findOne({ username: 'pat' })).items.weapon.item_number, 2);
        assert.strictEqual((await c('items').findOne({ item_number: 2 })).equiped, true);
    });

    // ───────── H7: salvage ─────────
    await t('H7-salvage-duplicate-number', 'an item sharing its number with another doc can be salvaged only once', async () => {
        await c('items').insertOne(item(380, null, { salvaged: true }));
        await c('items').insertOne(item(380, 'pat'));
        await salvageNFT('pat', 380); await salvageNFT('pat', 380);
        assert.strictEqual(stub.issueCalls.length, 1, `FLUX minted ${stub.issueCalls.length} times`);
        assert.strictEqual(await c('items').countDocuments({ item_number: 380, salvaged: true }), 2, 'owned item not marked salvaged');
    });
    await t('H7-salvage-mint-fails', 'if the FLUX mint fails the item is kept', async () => {
        await c('items').insertOne(item(5, 'pat'));
        stub.issueImpl = async () => { throw new Error('assert_exception'); };
        await salvageNFT('pat', 5);
        const it = await c('items').findOne({ item_number: 5 });
        assert.ok(it.owner === 'pat' && !it.salvaged, 'item lost without FLUX');
    });

    // ───────── M6: claims ─────────
    await t('M6-claim-rejected', 'a claim whose mint is rejected gives the SCRAP back', async () => {
        await c('players').insertOne(player('pat', { scrap: 50 }));
        stub.issueImpl = async () => { throw new Error('assert_exception: missing required active authority'); };
        await claim('pat');
        assert.ok((await c('players').findOne({ username: 'pat' })).scrap >= 50, 'SCRAP zeroed with no mint');
    });
    await t('M6-claim-timeout', 'a claim whose mint times out is recorded as pending, not silently lost', async () => {
        await c('players').insertOne(player('pat', { scrap: 50 }));
        stub.issueImpl = async () => { throw new Error('ETIMEDOUT'); };
        await claim('pat');
        assert.strictEqual((await c('players').findOne({ username: 'pat' })).scrap, 0, 'must not hand SCRAP back when the mint may have landed');
        assert.strictEqual(await c('claims').countDocuments({ username: 'pat', status: 'pending' }), 1, 'no pending record for the operator');
    });

    // ───────── M8/M20: crates ─────────
    await t('M8-crate-open-race', 'one crate opened twice at once mints one item', async () => {
        const ranges = [[0, 43], [1000, 1012], [2000, 2019], [3000, 3014], [4000, 4016]];
        const tpl = [];
        for (const [a, b] of ranges) for (let id = a; id <= b; id++) tpl.push({ id, name: 'T' + id, edition: 'x', max_supply: 1000, description: '', image: '', market: { listed: false, price: 0, seller: null } });
        await c('item-templates').insertMany(tpl);
        await c('item-count').insertOne({ supply: 'total', count: 100 });
        await c('crates').insertOne({ owner: 'pat', rarity: 'common', item_number: 1, market: market0() });
        await Promise.all([open_crate('pat', 'common', 'blk', 'trx', 0), open_crate('pat', 'common', 'blk', 'trx', 0)]);
        await wait(700);
        const n = await c('items').countDocuments({});
        assert.strictEqual(n, 1, `${n} items minted from one crate`);
        assert.strictEqual(await c('crates').countDocuments({}), 0);
    });

    await t('M20-crate-numbers', 'crates minted at the same moment never share a number', async () => {
        await c('crate-count').insertOne({ supply: 'total', count: 10 });
        const { mintCrate } = R('services/hive-engine/lib/boss');
        await Promise.all(Array.from({ length: 300 }, (_, i) => mintCrate('pat', 'Terracore', 1, 1, 'seed-' + i)));
        const nums = (await c('crates').find({}).toArray()).map(x => x.item_number);
        assert.ok(nums.length >= 5, 'setup: only ' + nums.length + ' crates dropped');
        assert.strictEqual(new Set(nums).size, nums.length, `${nums.length} crates share ${new Set(nums).size} numbers`);
    });

    // ───────── H3: boss fight outcome must depend on the block, not only on player-chosen text ─────────
    await t('H3-boss-seed', 'same memo in different blocks gives different rolls; same block gives the same roll', async () => {
        await c('crate-count').insertOne({ supply: 'total', count: 0 });
        const users = ['u1', 'u2', 'u3', 'u4'];
        await c('players').insertMany(users.map(u => player(u, { stats: { damage: 1, defense: 1, engineering: 0, dodge: 0, crit: 0, luck: 1 }, boss_data: [{ name: 'Terracore', level: 1 }] })));
        const blocks = ['blkA', 'blkB', 'blkC', 'blkA'];
        for (let i = 0; i < users.length; i++) {
            hiveStub.blockId = blocks[i];
            await he({ kind: 'token.burned', actor: users[i], tx_id: 'samehash', op_index: i, block_num: 100 + i, event_id: i,
                details: { symbol: 'FLUX', amount: '100000000', memo: JSON.stringify({ hash: 'terracore_boss_fight-fixed', planet: 'Terracore' }) } });
            await wait(250);
        }
        const logs = await c('boss-log').find({}).toArray();
        assert.strictEqual(logs.length, 4, `expected 4 fights, got ${logs.length} (refunds=${await c('flux-refunds').countDocuments({})})`);
        const roll = (u) => logs.find(l => l.username === u).roll;
        assert.ok(new Set([roll('u1'), roll('u2'), roll('u3')]).size > 1, 'roll ignores the block id: ' + roll('u1'));
        assert.strictEqual(roll('u1'), roll('u4'), 'same block + tx + memo must reproduce the same roll');
    });
    await t('H3-boss-no-block', 'if the block cannot be read the FLUX is refunded and no fight runs', async () => {
        await c('players').insertOne(player('u1', { boss_data: [{ name: 'Terracore', level: 1 }] }));
        const orig = hiveStub.api.getBlockAsync;
        hiveStub.api.getBlockAsync = async () => { throw new Error('node down'); };
        try {
            await he({ kind: 'token.burned', actor: 'u1', tx_id: 'tx9', op_index: 0, block_num: 100, event_id: 1,
                details: { symbol: 'FLUX', amount: '100000000', memo: JSON.stringify({ hash: 'terracore_boss_fight-z', planet: 'Terracore' }) } });
            await wait(250);
        } finally { hiveStub.api.getBlockAsync = orig; }
        assert.strictEqual(await c('boss-log').countDocuments({}), 0, 'fight ran without a block id');
        assert.strictEqual(await c('flux-refunds').countDocuments({ username: 'u1' }), 1, 'no refund');
    });

    // ───────── M2: weekly jackpot draw ─────────
    await t('M2-jackpot-seed', 'the jackpot winner depends on a block id fetched at settlement, stored on the week', async () => {
        const winners = new Set();
        for (const b of ['blk1', 'blk2', 'blk3', 'blk4', 'blk5', 'blk6']) {
            await wipe();
            hiveStub.blockId = b;
            const now = Date.now();
            await c('colony-weeks').insertOne({ _id: 'w1', status: 'open', week_start: now - 8 * 86400000, week_end: now - 1000, total_scrap_burned: 1000000 });
            await c('colony-week-entries').insertMany(Array.from({ length: 40 }, (_, i) => ({ week_id: 'w1', username: 'p' + String(i).padStart(2, '0'), planet: 'terracore', score: 1, tickets: 1 })));
            await cycle.settleColonyWeek({ db, now, _issueManyToken: async () => [{ result: { id: 'tx' } }] });
            const w = await c('colony-weeks').findOne({ _id: 'w1' });
            assert.ok(w.jackpot_winner && w.jackpot_winner.username, 'no jackpot winner: status=' + w.status);
            assert.strictEqual(w.jackpot_block_id, b, 'block id not stored on the week');
            winners.add(w.jackpot_winner.username);
        }
        assert.ok(winners.size > 1, 'same winner for every block id: ' + [...winners]);
    });

    // ───────── H4: colony craft roll ─────────
    await t('H4-craft-seed', 'crafted gear stats depend on the block id passed in', async () => {
        const rolls = new Set();
        for (const b of ['blk1', 'blk2', 'blk3', 'blk4']) {
            await wipe();
            await c('players').insertOne(player('crypt0gnome'));
            for (const type of ['dune_core']) await c('cores').insertOne({ username: 'crypt0gnome', type, amount: 100000, market: market0() });
            const g = await heColonies.craftColonyGear('crypt0gnome', 'terracore', 'weapon', 100000000, 'sametx', { db, now: 1700000000000, blockId: b });
            assert.ok(g, 'craft did not run (setup)');
            const it = await c('items').findOne({ owner: 'crypt0gnome' });
            rolls.add(it.rarity + JSON.stringify(it.attributes));
        }
        assert.ok(rolls.size > 1, 'identical gear for every block id');
    });

    // ───────── prototype keys ─────────
    await t('L-proto-keys', 'inherited object keys are not accepted as shift / building names', async () => {
        await c('players').insertOne(player('crypt0gnome'));
        await c('colonies').insertOne({ username: 'crypt0gnome', planet: 'terracore', level: 1, buildings: {}, active_shift: null });
        for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
            const s = await heColonies.startColonyShift('crypt0gnome', 'terracore', k, 1e9, 'tx-' + k, { db, _getStake: async () => 1e9 });
            const u = await heColonies.upgradeColonyBuilding('crypt0gnome', 'terracore', k, 1e9, 'txu-' + k, { db });
            assert.ok(!s && !u, `accepted key ${k}`);
        }
        const col = await c('colonies').findOne({ username: 'crypt0gnome' });
        assert.ok(!col.active_shift && Object.keys(col.buildings || {}).length === 0, 'colony state changed');
    });

    // ───────── H1: SCRAP buyback ─────────
    const scrapMkt = (o) => { stub.markets = [{ symbol: 'SCRAP', ...o }]; };
    await t('H1-no-reference', 'no trustworthy SCRAP price → no buyback at all', async () => {
        hiveStub.hiveBalance = '100.000 HIVE'; scrapMkt({ last_price_hive: null, best_ask_hive: 5 });
        await cycle.distributeRevenue();
        assert.strictEqual(stub.sweepCalls.length, 0, 'swept with maxUnitPriceHive=' + (stub.sweepCalls[0] || {}).maxUnitPriceHive);
    });
    await t('H1-min-reference', 'buyback price cap follows the lower of 24h VWAP and last trade', async () => {
        hiveStub.hiveBalance = '100.000 HIVE'; scrapMkt({ last_price_hive: 0.001, best_ask_hive: 0.001 });
        stub.oracle.SCRAP = { price: 0.00006, source: 'vwap_24h' };
        await cycle.distributeRevenue();
        assert.strictEqual(stub.sweepCalls.length, 1);
        assert.ok(stub.sweepCalls[0].maxUnitPriceHive <= 0.00006 * 1.151, 'cap=' + stub.sweepCalls[0].maxUnitPriceHive);
    });
    await t('H1-cycle-cap', 'one cycle never spends more than the per-cycle HIVE cap', async () => {
        hiveStub.hiveBalance = '10010.000 HIVE'; scrapMkt({ last_price_hive: 0.00006, best_ask_hive: 0.00006 });
        stub.oracle.SCRAP = { price: 0.00006, source: 'vwap_24h' };
        await cycle.distributeRevenue();
        assert.strictEqual(stub.sweepCalls.length, 1);
        assert.ok(Number(stub.sweepCalls[0].maxHiveAmount) <= 100, 'budget=' + stub.sweepCalls[0].maxHiveAmount);
    });
    await t('H1-fill-clamp', 'a claim event reporting more HIVE than planned is not paid', async () => {
        const sent = [];
        const res = await realSweep({
            hive: hiveStub, wif: 'fake-active', buyer: 'terracore', token: 'SCRAP', maxHiveAmount: '1.000', maxUnitPriceHive: 1, pollIntervalMs: 5, waitTimeoutMs: 500,
            _getOpenOrders: async () => ({ orders: [{ status: 'open', seller: 'sam', order_id: 7, sell_available: '100000000000', sell_total: '100000000000', want_hive: '500', min_fill_hive: '100' }] }),
            _getEvents: async () => ({ events: [{ details: { order_id: 7, claim_id: 1, expected_hive: '900000', token_amount: '1' } }] }),
            _broadcast: async (h, w, ops) => { sent.push(ops); return { id: 'tx' + sent.length }; },
        });
        const paid = sent.slice(1).flat().reduce((a, op) => a + parseFloat(op[1].amount), 0);
        assert.ok(paid <= 1.0, `paid ${paid} HIVE against a 1.000 HIVE budget (result filled=${res.filled})`);
    });

    // ───────── H2: FLUX sell ladder ─────────
    await t('H2-ladder-reference', 'a crashed last-trade price does not drag the FLUX sell ladder down', async () => {
        stub.fluxBalance = 100; stub.markets = [{ symbol: 'FLUX', last_price_hive: 0.01, best_ask_hive: 1.1 }];
        stub.oracle.FLUX = { price: 1.0, source: 'vwap_24h' };
        await c('price_feed').insertOne({ date: 'global', flux_price_history: [1, 1, 1, 1, 1, 1] });
        await cycle.manageFlux();
        assert.ok(stub.sellOrders.length > 0, 'no orders placed');
        const prices = stub.sellOrders.map(o => (Number(o.wantHive) / 1e3) / (Number(o.sellAmount) / 1e8));
        const alt = stub.sellOrders.map(o => Number(o.wantHive) / Number(o.sellAmount));
        const min = Math.min(...(Math.min(...prices) > 1e-6 && Math.min(...prices) < 1e6 && String(stub.sellOrders[0].sellAmount).indexOf('.') < 0 ? prices : alt));
        assert.ok(min >= 1.0, 'lowest rung priced at ' + min + ' HIVE');
    });
    await t('H2-no-reference', 'no trustworthy FLUX price → nothing burned or listed', async () => {
        stub.fluxBalance = 100; stub.markets = [{ symbol: 'FLUX', last_price_hive: null, best_ask_hive: 0.0001 }];
        await cycle.manageFlux();
        assert.strictEqual(stub.sellOrders.length + stub.burns.length, 0);
    });

    // ───────── M18: retired replay script ─────────
    await t('M18-retired-replay', 'replay-he-blocks.js refuses to run', async () => {
        const r = require('child_process').spawnSync(process.execPath, [path.join(WT, 'scripts/replay-he-blocks.js'), '1'], { timeout: 8000, encoding: 'utf8', env: { PATH: process.env.PATH } });
        assert.ok(r.status !== 0 && r.status !== null && /retired|HiveDEX|replay-hivedex-events/i.test(r.stderr + r.stdout), `exit=${r.status} out=${(r.stderr + r.stdout).slice(0, 120)}`);
    });

    await db.dropDatabase();
    await client.close();
    Object.assign(console, quiet);
    const failed = results.filter(r => !r.pass);
    const head = execHead();
    const lines = [`SC audit-fix checks — ${WT}`, `commit ${head}`, `${results.length - failed.length}/${results.length} passed`, ''];
    for (const r of results) lines.push(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id} — ${r.must}${r.pass ? '' : '\n        ↳ ' + r.why}`);
    console.log(lines.join('\n'));
    process.exit(failed.length ? 1 : 0);
}
function execHead() {
    try { return require('child_process').execSync('git rev-parse --short HEAD && git status --short | wc -l', { cwd: WT, encoding: 'utf8' }).trim().replace('\n', ' + ') + ' changed files'; } catch { return 'unknown'; }
}
main().catch(e => { Object.assign(console, quiet); console.error('HARNESS ERROR', e); process.exit(2); });
