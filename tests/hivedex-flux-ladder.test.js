'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
    buildProgressiveSellLadder,
    cancelSellOrder,
} = require('../shared/hivedex');

describe('buildProgressiveSellLadder', () => {
    test('builds 15 progressively larger rungs from +2% to +50% on a large FLUX stack', () => {
        const ladder = buildProgressiveSellLadder(80.22, 0.98, {
            rungs: 15,
            minMarkup: 0.02,
            maxMarkup: 0.50,
        });

        assert.equal(ladder.length, 15);
        assert.ok(Math.abs(ladder[0].markup - 0.02) < 1e-9);
        assert.ok(Math.abs(ladder[14].markup - 0.50) < 1e-9);

        // Strictly increasing unit prices and strictly increasing sizes
        let sumQty = 0;
        for (let i = 0; i < ladder.length; i++) {
            const qty = parseFloat(ladder[i].sellAmount);
            const wantRaw = BigInt(ladder[i].wantHiveRaw);
            assert.ok(wantRaw >= 100n, `rung ${i + 1} below 0.100 HIVE min`);
            sumQty += qty;
            if (i > 0) {
                assert.ok(ladder[i].unitPrice > ladder[i - 1].unitPrice, 'prices must strictly increase');
                assert.ok(qty > parseFloat(ladder[i - 1].sellAmount), 'sizes must grow further from spread');
            }
        }

        // Total listed <= sellTotal (never overdraws) and preserves > 99.9% of sellTotal
        assert.ok(sumQty <= 80.22 + 1e-9);
        assert.ok(sumQty >= 80.21);

        // Bottom 5 rungs hold < 12% of stack so price moves up easily; top 5 rungs hold > 50%
        const bottom5 = ladder.slice(0, 5).reduce((s, r) => s + parseFloat(r.sellAmount), 0);
        const top5 = ladder.slice(10).reduce((s, r) => s + parseFloat(r.sellAmount), 0);
        assert.ok(bottom5 / sumQty < 0.12, `expected thin bottom 5 (<12%), got ${(bottom5 / sumQty * 100).toFixed(1)}%`);
        assert.ok(top5 / sumQty > 0.50, `expected thick top 5 (>50%), got ${(top5 / sumQty * 100).toFixed(1)}%`);
    });

    test('folds sub-minimum bottom rungs forward on small batches (e.g. 4.5 FLUX) without dropping tokens', () => {
        const ladder = buildProgressiveSellLadder(4.5, 1.0, {
            rungs: 15,
            minMarkup: 0.02,
            maxMarkup: 0.50,
        });

        assert.ok(ladder.length >= 10 && ladder.length <= 15, `expected 10..15 rungs, got ${ladder.length}`);
        let sumQty = 0;
        for (const r of ladder) {
            assert.ok(BigInt(r.wantHiveRaw) >= 100n, `rung ${r.rung} below 0.100 HIVE min`);
            sumQty += parseFloat(r.sellAmount);
        }
        assert.ok(sumQty <= 4.5 + 1e-9);
        assert.ok(sumQty >= 4.499, `expected ~4.500 FLUX listed, got ${sumQty}`);
    });

    test('returns empty array on zero/negative inputs', () => {
        assert.deepEqual(buildProgressiveSellLadder(0, 1.0), []);
        assert.deepEqual(buildProgressiveSellLadder(10, 0), []);
    });
});

describe('cancelSellOrder', () => {
    test('broadcasts exact hivedex order.cancel payload', async () => {
        const calls = [];
        const fakeHive = {
            broadcast: {
                customJson: (wif, active, posting, id, json, cb) => {
                    calls.push({ wif, active, posting, id, payload: JSON.parse(json) });
                    cb(null, { id: 'tx-cancel-273' });
                },
            },
        };
        const res = await cancelSellOrder({ hive: fakeHive, wif: 'fake-wif', account: 'terracore', orderId: '273' });
        assert.equal(res.id, 'tx-cancel-273');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].id, 'hivedex');
        assert.deepEqual(calls[0].active, ['terracore']);
        assert.deepEqual(calls[0].payload, { op: 'order.cancel', order_id: 273 });
    });
});
