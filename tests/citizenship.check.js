/* Checks citizenship orders paid on another chain (services/smart-contract/lib/citizenship.js).
 * Usage: node tests/citizenship.check.js [mongod binary]
 * Starts its own throwaway MongoDB and runs the real registration code. Chain broadcasts are stubbed. */
const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MongoClient } = require('mongodb');

const ctx = require('../services/smart-contract/context');
const { processCitizenshipOrders, payOwedReferrals } = require('../services/smart-contract/lib/citizenship');
const { handleOperation } = require('../services/smart-contract/lib/handlers');
const errorLogger = require('../shared/error-logger');

const PORT = 27518;
const binaries = path.join(os.homedir(), '.cache/mongodb-binaries');
const mongodBinary = process.env.MONGOD || path.join(binaries, fs.readdirSync(binaries).find(f => /^mongod-.*-7\.\d+\.\d+$/.test(f)));

let mongod, dir, db;
let transfers = [];
let alerts = [];
let balance, broken;
before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-citizenship-'));
    mongod = spawn(mongodBinary, ['--dbpath', dir, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--wiredTigerCacheSizeGB', '0.25'], { stdio: 'ignore' });
    ctx.client = await MongoClient.connect(`mongodb://127.0.0.1:${PORT}`, { serverSelectionTimeoutMS: 30000 });
    db = ctx.db = ctx.client.db('terracore');
    await db.collection('players').createIndex({ username: 1 }, { unique: true });
    ctx.wif = 'fake';
    ctx.hook2 = { send: async () => {} };
    ctx.hive = {
        api: { getAccountsAsync: async () => [{ balance: `${balance.toFixed(3)} HIVE` }] },
        broadcast: { transferAsync: async (wif, from, to, amount) => {
            transfers.push({ to, amount });
            if (broken) throw new Error('timeout');
            balance -= parseFloat(amount);
        } },
    };
    errorLogger.setErrorHook({ send: async embed => { alerts.push(JSON.stringify(embed)); } });
});
after(async () => {
    await ctx.client?.close();
    mongod.kill('SIGKILL');
    await new Promise(done => mongod.once('exit', done));
    fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
    for (const c of await db.collections()) await c.deleteMany({});
    await db.collection('price_feed').insertOne({ date: 'global', registration_fee: '333.333 HIVE', referral_fee: '66.667 HIVE' });
    await db.collection('stats').insertOne({ date: 'global', players: 0 });
    transfers = [];
    alerts = [];
    balance = 1000;
    broken = false;
});

const pay = (username, patch = {}) => db.collection('citizenship_orders').insertOne({
    _id: `order-${username}`, username, option: 'base-usdc', status: 'paid', referrer: null, txId: '0xabc', paidAt: new Date(), ...patch,
});
const player = username => db.collection('players').findOne({ username });
const statusOf = async username => (await db.collection('citizenship_orders').findOne({ _id: `order-${username}` })).status;
const registerWithHive = (username, amount) =>
    handleOperation(['transfer', { from: username, to: 'terracore', amount, memo: '{"hash":"terracore_register-h1"}' }], 'b', 't');

test('a paid order creates the same commander as a HIVE payment, once', async () => {
    await registerWithHive('hive-payer', '333.333 HIVE');
    await pay('usdc-payer');
    await processCitizenshipOrders();
    await processCitizenshipOrders();

    const [a, b] = [await player('hive-payer'), await player('usdc-payer')];
    const shape = p => Object.keys(p).filter(k => k !== 'citizenshipOrder').sort();
    assert.deepEqual(shape(b), shape(a));
    assert.deepEqual(b.stats, a.stats);
    assert.equal(await statusOf('usdc-payer'), 'registered');
    assert.equal((await db.collection('stats').findOne({ date: 'global' })).players, 2);
    assert.equal(await db.collection('registrations').countDocuments({ username: 'usdc-payer' }), 1);
});

test('orders that are not paid create nobody', async () => {
    await pay('open-one', { status: 'open' });
    await processCitizenshipOrders();
    assert.equal(await player('open-one'), null);
    assert.equal(await statusOf('open-one'), 'open');
});

test('the referrer gets the usual HIVE reward, once', async () => {
    await pay('invited', { referrer: 'old-friend' });
    await processCitizenshipOrders();
    await payOwedReferrals();
    await processCitizenshipOrders();
    await payOwedReferrals();
    assert.deepEqual(transfers, [{ to: 'old-friend', amount: '66.667 HIVE' }]);
    assert.equal(await db.collection('referrers').countDocuments({ referrer: 'old-friend', username: 'invited' }), 1);
});

test('a reward @terracore cannot afford yet waits, because a USDC payment brings in no HIVE', async () => {
    balance = 10.002;
    await pay('first', { referrer: 'friend-a', paidAt: new Date(1) });
    await pay('second', { referrer: 'friend-b', paidAt: new Date(2) });
    await processCitizenshipOrders();
    await payOwedReferrals();
    assert.deepEqual(transfers, []);
    assert.equal(await statusOf('first'), 'registered');
    balance = 100;
    await payOwedReferrals();
    assert.deepEqual(transfers, [{ to: 'friend-a', amount: '66.667 HIVE' }]);
    balance = 100;
    await payOwedReferrals();
    await payOwedReferrals();
    assert.deepEqual(transfers.map(t => t.to), ['friend-a', 'friend-b']);
});

test('a reward whose transfer failed is reported and never sent twice', async () => {
    broken = true;
    await pay('invited', { referrer: 'old-friend' });
    await processCitizenshipOrders();
    await payOwedReferrals();
    broken = false;
    await payOwedReferrals();
    assert.equal(transfers.length, 1);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /old-friend/);
});

test('nobody gets a reward for inviting themselves or without a referrer', async () => {
    await pay('selfie', { referrer: 'selfie' });
    await pay('alone');
    await pay('official', { referrer: 'terracore' });
    await processCitizenshipOrders();
    await payOwedReferrals();
    assert.deepEqual(transfers, []);
});

test('paying while already a citizen changes nothing for the player and asks for a refund by hand', async () => {
    await registerWithHive('twice', '333.333 HIVE');
    await db.collection('players').updateOne({ username: 'twice' }, { $set: { scrap: 500 } });
    await pay('twice', { referrer: 'old-friend' });
    await processCitizenshipOrders();
    await processCitizenshipOrders();
    assert.equal((await player('twice')).scrap, 500);
    assert.equal(await statusOf('twice'), 'already_citizen');
    assert.deepEqual(transfers, []);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /order-twice/);
});

test('a crash after creating the commander is not mistaken for a second payment', async () => {
    await pay('crashed', { referrer: 'old-friend' });
    await processCitizenshipOrders();
    await db.collection('citizenship_orders').updateOne({ _id: 'order-crashed' }, { $set: { status: 'paid' } });
    await processCitizenshipOrders();
    await payOwedReferrals();
    assert.equal(await statusOf('crashed'), 'registered');
    assert.equal(transfers.length, 1);
    assert.deepEqual(alerts, []);
});

test('without a price feed the order waits instead of getting lost', async () => {
    await db.collection('price_feed').deleteMany({});
    await pay('patient');
    await processCitizenshipOrders();
    assert.equal(await statusOf('patient'), 'paid');
    await db.collection('price_feed').insertOne({ date: 'global', registration_fee: '333.333 HIVE', referral_fee: '66.667 HIVE' });
    await processCitizenshipOrders();
    assert.equal(await statusOf('patient'), 'registered');
});

test('one order that fails does not hold up the others', async () => {
    await pay('broken', { username: null, paidAt: new Date(0) });
    await pay('fine');
    await processCitizenshipOrders();
    assert.equal(await statusOf('fine'), 'registered');
});

test('a payment that matches no order is reported once', async () => {
    await db.collection('citizenship_payments').insertOne({ _id: 'base-usdc:0xdef:3', option: 'base-usdc', txId: '0xdef', amount: '9900000', status: 'review', seenAt: new Date() });
    await processCitizenshipOrders();
    await processCitizenshipOrders();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /0xdef/);
});

test('HIVE registration still refuses too little and a second time', async () => {
    await registerWithHive('cheap', '10.000 HIVE');
    assert.equal(await player('cheap'), null);
    await registerWithHive('normal', '400.000 HIVE');
    await registerWithHive('normal', '400.000 HIVE');
    assert.equal(await db.collection('registrations').countDocuments({ username: 'normal' }), 1);
});
