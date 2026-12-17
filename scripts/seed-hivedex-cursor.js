// Phase 4 cutover & operations utility: inspect or seed the HiveDEX event poller cursor
// stored in MongoDB (`cursors` collection, `_id: 'hivedex_events'`).
//
// Usage:
//   node scripts/seed-hivedex-cursor.js                      # inspect current DB cursor & RPC head (read-only)
//   node scripts/seed-hivedex-cursor.js --set latest         # seed cursor to current HiveDEX latest event_id
//   node scripts/seed-hivedex-cursor.js --set <eventId>      # seed cursor to a specific integer event_id
//   node scripts/seed-hivedex-cursor.js --set latest --force # overwrite an existing cursor document

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { MongoClient } = require('mongodb');
const { getStatus, getEvents } = require('../shared/hivedex');

const CURSOR_ID = 'hivedex_events';

function parseArgs(argv) {
    const args = { set: null, force: false };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--set' && argv[i + 1]) {
            args.set = argv[++i];
        } else if (argv[i] === '--force') {
            args.force = true;
        } else {
            throw new Error(`Unknown argument: ${argv[i]}`);
        }
    }
    return args;
}

async function main() {
    const args = parseArgs(process.argv);

    const status = await getStatus();
    const latestRes = await getEvents({ limit: 1 });
    const latestEv = Array.isArray(latestRes.events) && latestRes.events.length > 0 ? latestRes.events[0] : null;
    const latestEventId = latestEv ? latestEv.event_id : 0;

    console.log(`HiveDEX RPC status: synced_block=${status.synced_block} chain_lib=${status.chain_lib} op_count=${status.op_count}`);
    if (latestEv) {
        console.log(`Latest HiveDEX event: event_id=${latestEv.event_id} block=${latestEv.block_num} kind=${latestEv.kind} actor=${latestEv.actor}`);
    } else {
        console.log('Latest HiveDEX event: none (event_id=0)');
    }

    const client = new MongoClient(process.env.MONGO_URL, {
        connectTimeoutMS: 30000,
        serverSelectionTimeoutMS: 30000,
    });
    await client.connect();

    try {
        const db = client.db('terracore');
        const cursors = db.collection('cursors');
        const existing = await cursors.findOne({ _id: CURSOR_ID });

        if (existing) {
            console.log(`Current Mongo cursor (${CURSOR_ID}): lastEventId=${existing.lastEventId} lastBlockNum=${existing.lastBlockNum ?? 'n/a'} updatedAt=${existing.updatedAt ? new Date(existing.updatedAt).toISOString() : 'n/a'}`);
            if (latestEventId >= existing.lastEventId) {
                console.log(`Events behind head: ${latestEventId - existing.lastEventId}`);
            }
        } else {
            console.log(`Current Mongo cursor (${CURSOR_ID}): NOT SET`);
        }

        if (args.set === null) {
            return;
        }

        if (existing && !args.force) {
            console.error(`Refusing to overwrite existing cursor (lastEventId=${existing.lastEventId}) without --force`);
            process.exitCode = 1;
            return;
        }

        let targetId;
        if (args.set === 'latest') {
            targetId = latestEventId;
        } else {
            targetId = parseInt(args.set, 10);
            if (!Number.isInteger(targetId) || targetId < 0) {
                throw new Error(`Invalid --set value: ${args.set} (expected "latest" or non-negative integer)`);
            }
        }

        const now = Date.now();
        await cursors.updateOne(
            { _id: CURSOR_ID },
            {
                $set: {
                    lastEventId: targetId,
                    seededAt: now,
                    updatedAt: now,
                },
            },
            { upsert: true }
        );
        console.log(`✓ Seeded Mongo cursor ${CURSOR_ID}.lastEventId = ${targetId}`);
    } finally {
        await client.close();
    }
}

main().catch(err => {
    console.error('seed-hivedex-cursor failed:', err.message);
    process.exit(1);
});
