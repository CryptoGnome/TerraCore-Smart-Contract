const { MongoClient } = require('mongodb');
const { Webhook } = require('discord-webhook-node');
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const ctx = require('./context');
const { checkTransactions } = require('./lib/queue');
const { handleHiveDexEvent } = require('./lib/handlers');
const { startHiveDexEventPoller } = require('../../shared/hivedex');

// Populate context
ctx.wif = process.env.ACTIVE_KEY;
ctx.hook        = new Webhook(process.env.HE_DISCORD_WEBHOOK);
ctx.market_hook = new Webhook(process.env.HE_MARKET_WEBHOOK);
ctx.boss_hook   = new Webhook(process.env.HE_BOSS_WEBHOOK);
ctx.forge_hook  = new Webhook(process.env.HE_FORGE_WEBHOOK);
if (process.env.SC_DISCORD_WEBHOOK_3) {
    ctx.quest_hook = new Webhook(process.env.SC_DISCORD_WEBHOOK_3);
}

const client = new MongoClient(process.env.MONGO_URL, { useNewUrlParser: true, useUnifiedTopology: true, serverSelectionTimeoutMS: 30000 });
ctx.client = client;
ctx.db = client.db('terracore');

async function listen() {
    checkTransactions();
    startHiveDexEventPoller({
        db: ctx.db,
        pollMs: 3000,
        onEvent: async (ev) => {
            await handleHiveDexEvent(ev);
        },
        onHeartbeat: () => {
            ctx.lastevent = Date.now();
        },
        onError: (err, ev) => {
            console.error(`[HiveDEX] ${ev ? `event ${ev.event_id}` : 'poll'} error:`, err);
        },
    });
}

async function main() {
    await client.connect();
    console.log('-------------------------------------------------------');
    console.log('Starting to listen for HiveDEX events...');
    console.log('-------------------------------------------------------');
    listen();
}

main().catch(err => console.log(err));

setInterval(function () {
    console.log('Last event: ' + (Date.now() - ctx.lastevent) + ' ms ago');
    if (Date.now() - ctx.lastevent > 20000) {
        console.log('No events received in 20 seconds, shutting down so pm2 can restart');
        client.close();
        process.exit(1);
    }
}, 1000);

setInterval(function () {
    if (Date.now() - ctx.lastCheck > 20000) {
        console.log('Error : No events received in 20 seconds, shutting down so PM2 can restart & try to reconnect...');
        client.close();
        process.exit(1);
    }
}, 1000);
