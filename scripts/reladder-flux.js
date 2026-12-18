#!/usr/bin/env node
'use strict';

/**
 * One-shot helper to cancel @terracore's existing open FLUX sell orders on HiveDEX
 * (skipping any with an active buyer claim) and repost the unlocked FLUX onto the
 * progressive 15-rung ladder (+2% to +50%, smaller near spread -> larger further out)
 * WITHOUT burning 25% again.
 *
 * Dry-run by default. Pass `--apply` to broadcast.
 */
const path = require('path');
try {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
} catch {}
const { sleep } = require('../shared/retry');
const {
    getStatus,
    getBalance,
    getMarkets,
    getOpenOrders,
    fromRawAmount,
    cancelSellOrder,
    createSellOrder,
    buildProgressiveSellLadder,
} = require('../shared/hivedex');

const FLUX_ORDER_EXPIRY_BLOCKS = 201600; // ~7 days
const APPLY = process.argv.includes('--apply');

let hive = null;
if (APPLY) {
    hive = require('@hiveio/hive-js');
    hive.api.setOptions({
        url: 'https://api.hive.blog',
        alternative_api_endpoints: [
            'https://api.deathwing.me',
            'https://api.openhive.network',
            'https://techcoderx.com',
        ],
        failover_threshold: 2,
    });
}

async function main() {
    const [openResp, marketsResp, status, liquidBefore] = await Promise.all([
        getOpenOrders('FLUX', 100),
        getMarkets(),
        getStatus(),
        getBalance('terracore', 'FLUX'),
    ]);

    const fluxMarket = (marketsResp.markets || []).find(m => m.symbol === 'FLUX');
    const refPrice = fluxMarket ? (fluxMarket.last_price_hive || fluxMarket.best_ask_hive) : 0;
    if (!Number.isFinite(refPrice) || refPrice <= 0) {
        throw new Error('No reference FLUX price on HiveDEX /v1/markets');
    }

    const ownOpen = (openResp.orders || []).filter(o => o.seller === 'terracore' && o.status === 'open');
    const cancellable = ownOpen.filter(o => BigInt(o.sell_claimed || '0') === 0n);
    const claimedSkipped = ownOpen.length - cancellable.length;

    const unlockedExpected = cancellable.reduce(
        (sum, o) => sum + parseFloat(fromRawAmount(o.sell_available || '0', 8)),
        0
    );
    const projectedTotal = liquidBefore + unlockedExpected;

    console.log(`Mode: ${APPLY ? 'LIVE (--apply)' : 'DRY-RUN (pass --apply to broadcast)'}`);
    console.log(`Reference FLUX price: ${refPrice.toFixed(6)} HIVE`);
    console.log(`Current liquid FLUX: ${liquidBefore.toFixed(8)} FLUX`);
    console.log(`Open @terracore FLUX orders: ${ownOpen.length} (${cancellable.length} cancellable, ${claimedSkipped} skipped with active claims)`);
    for (const o of cancellable) {
        const qty = parseFloat(fromRawAmount(o.sell_available, 8));
        const unit = (Number(o.want_hive) / 1000) / parseFloat(fromRawAmount(o.sell_total, 8));
        console.log(`  cancel #${o.order_id}: ${qty.toFixed(3)} FLUX @ ${unit.toFixed(4)} HIVE`);
    }

    const previewLadder = buildProgressiveSellLadder(projectedTotal, refPrice, {
        rungs: 15,
        minMarkup: 0.02,
        maxMarkup: 0.50,
    });
    console.log(`\nProposed ${previewLadder.length}-rung progressive ladder for ${projectedTotal.toFixed(3)} FLUX:`);
    let cumQty = 0;
    let cumHive = 0;
    for (const r of previewLadder) {
        const qty = parseFloat(r.sellAmount);
        const hiveAmt = parseFloat(r.wantHive);
        cumQty += qty;
        cumHive += hiveAmt;
        console.log(
            `  rung ${String(r.rung).padStart(2, ' ')}: +${(r.markup * 100).toFixed(1).padStart(4, ' ')}% ` +
            `@ ${r.unitPrice.toFixed(4)} HIVE | ${qty.toFixed(3).padStart(7, ' ')} FLUX = ${hiveAmt.toFixed(3).padStart(7, ' ')} HIVE ` +
            `(cum ${cumQty.toFixed(2)} FLUX / ${cumHive.toFixed(2)} HIVE)`
        );
    }

    if (!APPLY) {
        console.log('\nDry-run complete. Re-run with --apply to cancel & repost.');
        return;
    }

    const wif = process.env.ACTIVE_KEY;
    if (!wif) {
        throw new Error('Missing ACTIVE_KEY in environment');
    }

    // 1. Cancel existing non-claimed open orders
    const cancelledIds = new Set();
    for (const o of cancellable) {
        console.log(`Cancelling order #${o.order_id}...`);
        await cancelSellOrder({ hive, wif, account: 'terracore', orderId: o.order_id });
        cancelledIds.add(Number(o.order_id));
        await sleep(2000);
    }

    // 2. Wait for HiveDEX LIB to confirm cancellations & unlock FLUX
    if (cancelledIds.size > 0) {
        console.log(`Waiting for HiveDEX LIB to confirm ${cancelledIds.size} cancellation(s)...`);
        const deadline = Date.now() + 180000;
        let allCleared = false;
        while (Date.now() < deadline) {
            await sleep(5000);
            const check = await getOpenOrders('FLUX', 100);
            const stillOpen = (check.orders || []).filter(
                o => o.seller === 'terracore' && o.status === 'open' && cancelledIds.has(Number(o.order_id))
            );
            if (stillOpen.length === 0) {
                allCleared = true;
                break;
            }
            console.log(`  still awaiting LIB for ${stillOpen.length} order(s)...`);
        }
        if (!allCleared) {
            throw new Error('Timed out waiting for cancelled FLUX orders to clear at LIB — aborting repost');
        }
    }

    // 3. Re-read exact unlocked liquid FLUX & fresh market price, then post progressive ladder
    const [freshFlux, freshMarkets, freshStatus] = await Promise.all([
        getBalance('terracore', 'FLUX'),
        getMarkets(),
        getStatus(),
    ]);
    const freshFluxMkt = (freshMarkets.markets || []).find(m => m.symbol === 'FLUX');
    const freshRef = (freshFluxMkt && (freshFluxMkt.last_price_hive || freshFluxMkt.best_ask_hive)) || refPrice;
    const currentBlock = freshStatus.synced_block || freshStatus.chain_lib;
    const expiryBlock = currentBlock + FLUX_ORDER_EXPIRY_BLOCKS;

    const finalLadder = buildProgressiveSellLadder(freshFlux, freshRef, {
        rungs: 15,
        minMarkup: 0.02,
        maxMarkup: 0.50,
    });
    if (finalLadder.length === 0) {
        console.log(`Liquid FLUX (${freshFlux}) too small to list.`);
        return;
    }

    console.log(`\nPosting ${finalLadder.length} progressive FLUX sell orders (${freshFlux.toFixed(3)} FLUX, ref=${freshRef}, expiry=${expiryBlock})...`);
    for (const r of finalLadder) {
        const res = await createSellOrder({
            hive,
            wif,
            account: 'terracore',
            token: 'FLUX',
            sellAmount: r.sellAmount,
            wantHive: r.wantHive,
            minFillHive: '100',
            expiryBlock,
            tokenPrecision: 8,
            hivePrecision: 3,
        });
        console.log(`  rung ${r.rung}: ${r.sellAmount} FLUX for ${r.wantHive} HIVE (@ ${r.unitPrice.toFixed(4)}) -> tx ${res?.id || 'ok'}`);
        await sleep(2500);
    }

    console.log('\nRe-ladder complete!');
}

main().catch((err) => {
    console.error('[reladder-flux] FAILED:', err.message);
    process.exit(1);
});
