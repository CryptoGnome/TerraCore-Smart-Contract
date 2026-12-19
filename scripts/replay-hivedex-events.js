// Recovery script: inspect or replay a range of HiveDEX events through handleHiveDexEvent().
//
// Dry run by default: lists matching SCRAP/FLUX TerraCore events in [startEventId, endEventId]
// without modifying MongoDB. Pass `--apply` to pass each event through handleHiveDexEvent().
//
// All handlers deduplicate on `${ev.tx_id}-${ev.op_index}` (in `hashes` and `he-transactions`),
// so overlapping an already-processed range with `--apply` is safe and idempotent.
//
// Usage:
//   node scripts/replay-hivedex-events.js <startEventId> [endEventId] [--apply] [--advance-cursor]
//
// Run `--apply` while tc-terracore is up: queued ops (upgrades/forges/crates) are inserted into
// `he-transactions` here and drained by the live process's checkTransactions loop.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { MongoClient } = require('mongodb');
const { Webhook } = require('discord-webhook-node');

const ctx = require('../services/hive-engine/context');
const { handleHiveDexEvent } = require('../services/hive-engine/lib/handlers');
const { fetchEventsSince, fromRawAmount } = require('../shared/hivedex');

const CURSOR_ID = 'hivedex_events';

function parseArgs(argv) {
    const positional = [];
    const args = { startEventId: null, endEventId: null, apply: false, advanceCursor: false };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--apply') args.apply = true;
        else if (argv[i] === '--advance-cursor') args.advanceCursor = true;
        else if (argv[i].startsWith('--')) throw new Error(`Unknown flag: ${argv[i]}`);
        else positional.push(argv[i]);
    }
    args.startEventId = parseInt(positional[0], 10);
    if (positional[1] !== undefined) {
        args.endEventId = parseInt(positional[1], 10);
    }
    if (!Number.isInteger(args.startEventId) || args.startEventId < 1) {
        throw new Error('Usage: node scripts/replay-hivedex-events.js <startEventId> [endEventId] [--apply] [--advance-cursor]');
    }
    if (args.endEventId !== null && (!Number.isInteger(args.endEventId) || args.endEventId < args.startEventId)) {
        throw new Error('endEventId must be an integer >= startEventId');
    }
    return args;
}

function isTerraCoreEvent(ev) {
    if (!ev || !ev.details) return false;
    const sym = ev.details.symbol;
    if (sym !== 'SCRAP' && sym !== 'FLUX') return false;
    return ev.kind === 'token.burned' || ev.kind === 'token.transferred' || ev.kind === 'token.staked';
}

function describeEvent(ev) {
    const qty = ev.details.amount ? fromRawAmount(ev.details.amount, 8) : '?';
    const memo = ev.details.memo ? ` memo=${JSON.stringify(ev.details.memo)}` : '';
    const to = ev.details.to ? ` to=${ev.details.to}` : '';
    return `#${ev.event_id} block=${ev.block_num} ${ev.kind} ${ev.actor} ${qty} ${ev.details.symbol}${to}${memo} (${ev.tx_id}-${ev.op_index})`;
}

async function main() {
    const args = parseArgs(process.argv);
    const mode = args.apply ? 'APPLY' : 'DRY-RUN';
    console.log(`[${mode}] Fetching HiveDEX events starting from event_id=${args.startEventId}${args.endEventId ? ` up to ${args.endEventId}` : ' to head'}...`);

    // fetchEventsSince returns strictly `event_id > cursor`, so pass `startEventId - 1`.
    const allEvents = await fetchEventsSince(args.startEventId - 1, { pageSize: 200, maxPages: 200 });
    const inRange = args.endEventId !== null
        ? allEvents.filter(ev => ev.event_id <= args.endEventId)
        : allEvents;
    const matching = inRange.filter(isTerraCoreEvent);

    console.log(`Fetched ${inRange.length} total event(s) in range; ${matching.length} SCRAP/FLUX event(s) match.`);

    if (!args.apply) {
        for (const ev of matching) {
            console.log('  ' + describeEvent(ev));
        }
        console.log('\nDry run complete. Re-run with --apply to process these events.');
        return;
    }

    const client = new MongoClient(process.env.MONGO_URL, {
        connectTimeoutMS: 30000,
        serverSelectionTimeoutMS: 30000,
    });
    await client.connect();

    try {
        const db = client.db('terracore');
        ctx.db          = db;
        ctx.client      = client;
        ctx.wif         = process.env.ACTIVE_KEY;
        ctx.hive        = require('@hiveio/hive-js'); // boss fights and crafts read the L1 block id for their seed
        ctx.hook        = new Webhook(process.env.HE_DISCORD_WEBHOOK);
        ctx.market_hook = new Webhook(process.env.HE_MARKET_WEBHOOK);
        ctx.boss_hook   = new Webhook(process.env.HE_BOSS_WEBHOOK);
        ctx.forge_hook  = new Webhook(process.env.HE_FORGE_WEBHOOK);
        ctx.quest_hook  = new Webhook(process.env.SC_DISCORD_WEBHOOK_3);

        let replayed = 0;
        let errors = 0;
        for (const ev of matching) {
            console.log('Replaying ' + describeEvent(ev));
            try {
                await handleHiveDexEvent(ev);
                replayed++;
            } catch (err) {
                errors++;
                console.error(`Handler error on event_id=${ev.event_id}: ${err.message}`);
            }
        }

        if (args.advanceCursor && inRange.length > 0) {
            const maxEvent = inRange[inRange.length - 1];
            await db.collection('cursors').updateOne(
                { _id: CURSOR_ID },
                { $set: { lastEventId: maxEvent.event_id, lastBlockNum: maxEvent.block_num, updatedAt: Date.now() } },
                { upsert: true }
            );
            console.log(`✓ Advanced cursor ${CURSOR_ID}.lastEventId to ${maxEvent.event_id}`);
        }

        console.log(`Done. Replayed ${replayed} matching event(s), ${errors} error(s).`);
        // Give queued webhook sends a moment to flush before exiting
        await new Promise(r => setTimeout(r, 5000));
    } finally {
        await client.close();
    }
}

main().catch(err => {
    console.error('Replay failed:', err);
    process.exit(1);
});
