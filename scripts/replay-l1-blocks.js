// Recovery script: replay a range of Hive L1 blocks through the SC and NFT handlers.
//
// Context: tc-terracore does not persist its last processed block. On start the L1 poller
// begins at the chain head, so every block produced while the process was down is skipped
// forever unless replayed (planned maintenance, e.g. the 2026-11-25 OS upgrade).
//
// UNLIKE replay-he-blocks.js, L1 OPS ARE NOT DEDUPLICATED. Replaying an op the live process
// already handled runs it a second time (a second battle, a marketplace purchase refunded
// after it was already delivered). Replay only the exact ops that were missed:
//   1. Run without --apply. It lists every TerraCore op in the range and changes nothing.
//   2. Compare that list with the tc-terracore log on both sides of the outage and narrow
//      the range with --after / --before until it holds only unprocessed ops.
//   3. Run once with --apply.
//
// Usage: node scripts/replay-l1-blocks.js <startBlock> <endBlock> [--after <trxId>] [--before <trxId>] [--apply]
//   --after <trxId>   skip everything up to and including this transaction
//   --before <trxId>  stop at this transaction (it is not replayed)
//
// Run --apply while tc-terracore is up: handlers insert into the queue collections
// (transactions, crate-/equip-/combine-/use-/market-transactions) and the live process's
// checkTransactions loops drain them. This script starts no queue processor of its own.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const hive = require('@hiveio/hive-js');
const { findNode } = require('../shared/l1-node');

function parseArgs(argv) {
    const args = { startBlock: parseInt(argv[2], 10), endBlock: parseInt(argv[3], 10), after: null, before: null, apply: false };
    for (let i = 4; i < argv.length; i++) {
        if (argv[i] === '--apply') args.apply = true;
        else if (argv[i] === '--after' && argv[i + 1]) args.after = argv[++i];
        else if (argv[i] === '--before' && argv[i + 1]) args.before = argv[++i];
        else throw new Error('Unknown argument: ' + argv[i]);
    }
    if (!args.startBlock || !args.endBlock || args.endBlock < args.startBlock) {
        throw new Error('Usage: node scripts/replay-l1-blocks.js <startBlock> <endBlock> [--after <trxId>] [--before <trxId>] [--apply]');
    }
    return args;
}

// The ops the SC and NFT handlers act on, described for the listing. Null for anything else.
function describe(operation) {
    const [type, body] = operation;
    if (type === 'transfer' && (body.to === 'terracore' || body.to === 'terracore.market')) {
        return `transfer ${body.from} → ${body.to} ${body.amount}`;
    }
    if (type === 'custom_json' && /^(terracore_|tm_)/.test(body.id)) {
        const user = (body.required_auths || [])[0] || (body.required_posting_auths || [])[0] || '?';
        return `${body.id} ${user}`;
    }
    return null;
}

async function getBlock(blockNum) {
    for (let attempt = 1; ; attempt++) {
        try {
            const block = await hive.api.getBlockAsync(blockNum);
            if (!block) throw new Error('block not available');
            return block;
        } catch (err) {
            if (attempt >= 6) throw err;
            console.warn(`Block ${blockNum} fetch failed (attempt ${attempt}): ${err.message} — retrying`);
            await new Promise(r => setTimeout(r, 1000 * attempt));
            if (attempt >= 2) hive.api.setOptions({ url: await findNode() });
        }
    }
}

async function main() {
    const args = parseArgs(process.argv);
    hive.api.setOptions({ url: await findNode() });

    let client = null;
    let scHandleOp = null;
    let nftHandleOp = null;
    if (args.apply) {
        const { MongoClient } = require('mongodb');
        const { Webhook } = require('discord-webhook-node');
        const scCtx = require('../services/smart-contract/context');
        const nftCtx = require('../services/nft/context');

        client = new MongoClient(process.env.MONGO_URL, { connectTimeoutMS: 30000, serverSelectionTimeoutMS: 30000 });
        await client.connect();
        const db = client.db('terracore');

        // Same wiring as services/app.js main()
        scCtx.db     = db;
        scCtx.client = client;
        scCtx.hive   = hive;
        scCtx.wif    = process.env.ACTIVE_KEY;
        scCtx.hook   = new Webhook(process.env.SC_DISCORD_WEBHOOK);
        scCtx.hook2  = new Webhook(process.env.SC_DISCORD_WEBHOOK_2);
        scCtx.hook3  = new Webhook(process.env.SC_DISCORD_WEBHOOK_3);

        nftCtx.db     = db;
        nftCtx.client = client;
        nftCtx.hive   = hive;
        nftCtx.wif    = process.env.NFT_ACTIVE_KEY;
        nftCtx.wif2   = process.env.ACTIVE_KEY2;
        nftCtx.hook   = new Webhook(process.env.NFT_DISCORD_WEBHOOK);
        nftCtx.hook2  = new Webhook(process.env.NFT_DISCORD_WEBHOOK2);
        nftCtx.hook3  = new Webhook(process.env.NFT_DISCORD_WEBHOOK3);
        nftCtx.hook4  = new Webhook(process.env.NFT_DISCORD_WEBHOOK4);

        scHandleOp  = require('../services/smart-contract/lib/handlers').handleOperation;
        nftHandleOp = require('../services/nft/lib/handlers').handleOperation;
    }

    console.log(`${args.apply ? 'REPLAYING' : 'Listing (dry run)'} L1 blocks ${args.startBlock} → ${args.endBlock}` +
        (args.after ? `, after trx ${args.after}` : '') + (args.before ? `, before trx ${args.before}` : ''));

    let inRange = !args.after;
    let afterSeen = !args.after;
    let done = false;
    let listed = 0;
    for (let blockNum = args.startBlock; blockNum <= args.endBlock && !done; blockNum++) {
        const block = await getBlock(blockNum);
        const blockId = block.block_id;
        // opHash counts every operation in the block, exactly like the live poller: it seeds crate rolls.
        let opHash = -1;
        for (const transaction of block.transactions) {
            const trxId = transaction.transaction_id;
            if (args.before && trxId === args.before) { done = true; break; }
            for (const operation of transaction.operations) {
                opHash++;
                if (!inRange) continue;
                const label = describe(operation);
                if (label) {
                    listed++;
                    console.log(`${blockNum} ${block.timestamp}Z ${trxId} ${label}`);
                }
                if (args.apply) {
                    try {
                        await scHandleOp(operation, blockId, trxId);
                        await nftHandleOp(operation, blockId, trxId, opHash);
                    } catch (err) {
                        console.error(`Handler error in block ${blockNum} trx ${trxId}: ${err.message}`);
                    }
                }
            }
            if (args.after && trxId === args.after) { inRange = true; afterSeen = true; }
        }
    }

    if (!afterSeen) console.error(`WARNING: --after trx ${args.after} was not found in the range: nothing was selected.`);
    if (args.before && !done) console.error(`WARNING: --before trx ${args.before} was not found in the range: the range ran to block ${args.endBlock}.`);
    console.log(`Done. ${listed} TerraCore ops ${args.apply ? 'replayed' : 'listed (nothing changed; add --apply to replay)'}.`);

    if (client) {
        // Give queued webhook sends a moment to flush before exiting
        await new Promise(r => setTimeout(r, 5000));
        await client.close();
    }
    process.exit(0);
}

main().catch(err => { console.error('Replay failed:', err.message || err); process.exit(1); });
