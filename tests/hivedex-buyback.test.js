const assert = require('node:assert/strict');
const {
    computeClaimLockFeeRaw,
    planOrderBookSweep,
    sweepOrderBook,
} = require('../shared/hivedex');

async function runTests() {
    // 1. Lock fee math (0.10% ceiling, min 0.001 HIVE = 1n)
    assert.equal(computeClaimLockFeeRaw(100n), 1n, '0.100 HIVE -> 0.001 HIVE min fee');
    assert.equal(computeClaimLockFeeRaw(1000n), 1n, '1.000 HIVE -> 0.001 HIVE fee');
    assert.equal(computeClaimLockFeeRaw(1001n), 2n, '1.001 HIVE -> ceil 0.002 HIVE fee');
    assert.equal(computeClaimLockFeeRaw(10000n), 10n, '10.000 HIVE -> 0.010 HIVE fee');

    // 2. Plan sweep: cheapest first, excludes self-orders & overpriced asks, respects budget + lock fees
    const orders = [
        // Self-order (must skip)
        { order_id: 1, seller: 'terracore', status: 'open', sell_total: '1000000000000', sell_available: '1000000000000', want_hive: '400', min_fill_hive: '100' },
        // Overpriced bait ask (0.00010 HIVE/SCRAP > 0.000059 ceiling)
        { order_id: 2, seller: 'bait', status: 'open', sell_total: '1000000000000', sell_available: '1000000000000', want_hive: '1000', min_fill_hive: '100' },
        // Cheapest valid ask: 10,000 SCRAP for 0.500 HIVE (0.000050 HIVE/SCRAP)
        { order_id: 3, seller: 'alice', status: 'open', sell_total: '1000000000000', sell_available: '1000000000000', want_hive: '500', min_fill_hive: '100' },
        // Second valid ask: 20,000 SCRAP for 1.100 HIVE (0.000055 HIVE/SCRAP)
        { order_id: 4, seller: 'bob', status: 'open', sell_total: '2000000000000', sell_available: '2000000000000', want_hive: '1100', min_fill_hive: '100' },
    ];

    const plan = planOrderBookSweep(orders, 1000n, {
        buyer: 'terracore',
        maxUnitPriceHive: 0.0000514 * 1.15, // 0.00005911
    });
    assert.equal(plan.legs.length, 2);
    assert.equal(plan.legs[0].orderId, 3);
    assert.equal(plan.legs[0].hiveRaw, 500n);
    assert.equal(plan.legs[0].lockFeeRaw, 1n);
    assert.equal(plan.legs[1].orderId, 4);
    assert.equal(plan.legs[1].hiveRaw, 498n); // 1000 - 501 = 499 left -> 498 fill + 1 fee = 499!
    assert.equal(plan.legs[1].lockFeeRaw, 1n);
    assert.ok(plan.totalSpentHiveRaw <= 1000n, 'never exceeds budget including lock fees');

    // 3. Full batched claim -> event wait -> batched fill flow
    const broadcasts = [];
    const res = await sweepOrderBook({
        hive: {},
        wif: 'fake',
        buyer: 'terracore',
        token: 'SCRAP',
        maxHiveAmount: '1.000',
        maxUnitPriceHive: 0.000059,
        pollIntervalMs: 10,
        _getOpenOrders: async () => ({ orders }),
        _broadcast: async (_h, _w, ops) => {
            broadcasts.push(ops);
            return { id: broadcasts.length === 1 ? 'claim_tx_1' : 'fill_tx_1' };
        },
        _getEvents: async ({ tx_id }) => {
            assert.equal(tx_id, 'claim_tx_1');
            return {
                events: [
                    { details: { order_id: 3, claim_id: 701, expected_hive: '500', token_amount: '1000000000000' } },
                    { details: { order_id: 4, claim_id: 702, expected_hive: '498', token_amount: '905454545454' } },
                ],
            };
        },
    });
    assert.equal(res.filled, true);
    assert.equal(res.fills.length, 2);
    assert.equal(res.fillHive, 0.998);
    assert.equal(res.lockFeeHive, 0.002);
    assert.equal(res.spentHive, 1.0);
    assert.equal(broadcasts.length, 2);
    assert.deepEqual(broadcasts[0][0], ['transfer', { from: 'terracore', to: 'hive-swap-fees', amount: '0.001 HIVE', memo: 'hivedex:claim:3:500' }]);
    assert.deepEqual(broadcasts[1][0], ['transfer', { from: 'terracore', to: 'alice', amount: '0.500 HIVE', memo: 'hivedex:fill:701' }]);
    assert.deepEqual(broadcasts[1][1], ['transfer', { from: 'terracore', to: 'bob', amount: '0.498 HIVE', memo: 'hivedex:fill:702' }]);

    // 4. Empty book -> clean no-op deferral
    const empty = await sweepOrderBook({
        hive: {},
        wif: 'fake',
        buyer: 'terracore',
        token: 'SCRAP',
        maxHiveAmount: '5.000',
        _getOpenOrders: async () => ({ orders: [] }),
        _broadcast: async () => { throw new Error('should not broadcast on empty book'); },
    });
    assert.equal(empty.filled, false);
    assert.equal(empty.reason, 'no_eligible_orders');

    console.log('ALL HIVEDEX SCRAP BUYBACK TESTS PASSED!');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
