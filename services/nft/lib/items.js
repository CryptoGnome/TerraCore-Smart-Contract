const { MongoTopologyClosedError } = require('mongodb');
const ctx = require('../context');
const { webhook2 } = require('./webhooks');
const { mintFLUX } = require('./economy');
const { salvageValue } = require('./crate-loot');
const { GEAR_SLOTS, COLONY_COSTS } = require('../../../shared/colonies-config');
const { creditCore } = require('../../hive-engine/lib/colonies');

function handleMongoError(err) {
    if (err instanceof MongoTopologyClosedError) {
        console.log('MongoDB connection is closed');
        process.exit(1);
    } else {
        console.log(err);
    }
}

async function hasItem(username, item_number) {
    try {
        var collection = ctx.db.collection('items');
        let item = await collection.findOne({ owner: username, item_number: item_number });
        return item ? true : false;
    } catch (err) {
        if (err instanceof MongoTopologyClosedError) {
            console.log('MongoDB connection is closed');
            process.exit(1);
        } else {
            console.log(err);
        }
    }
}

async function equipItem(username, item_number) {
    try {
        const collection = ctx.db.collection('players');
        const user = await collection.findOne({ username: username });

        if (user) {
            item_number = parseInt(item_number);
            // Look the item up by owner too: item numbers are not unique in old data.
            const item = await ctx.db.collection('items').findOne({ owner: username, item_number: item_number });
            if (item) {

                if (item.market.listed) {
                    console.log(`User: ${username} item is listed in marketplace, cannot equip!`);
                    return;
                }

                // Newly-registered players are seeded with items: {} (registration) and have no
                // per-type slot until they equip something. Without this guard, reading
                // user.items[item.type].item_equipped throws and the catch silently swallows it —
                // the equip no-ops forever. Seed the empty slot so the equip can proceed.
                if (!user.items || typeof user.items !== 'object') {
                    user.items = {};
                }
                if (!user.items[item.type]) {
                    user.items[item.type] = {
                        item_number: null,
                        item_id: null,
                        item_equipped: false,
                        attributes: { damage: 0, defense: 0, engineering: 0, dodge: 0, crit: 0, luck: 0 }
                    };
                }

                if (user.items[item.type].item_equipped) {
                    console.log(`User: ${username} already has item equipped, unequipping item: ${user.items[item.type].item_number}`);
                    await unequipItem(username, user.items[item.type].item_number);
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }

                if (!GEAR_SLOTS.includes(item.type) || item.is_artifact) {
                    console.log(`User: ${username} item #${item_number} type '${item.type}' cannot be equipped`);
                    return;
                }

                if (item.salvaged) {
                    console.log(`User: ${username} item has already been salvaged, cannot equip!`);
                    return;
                }

                user.items[item.type] = {
                    item_number: item_number,
                    item_id: item.id,
                    item_equipped: true,
                    rarity: item.rarity,
                    level: item.level || 1,
                    colony_set: item.colony_set || null,
                    attributes: item.attributes
                };

                // Claim the item first, and only if it is still this player's, unlisted and unequipped.
                // The checks above ran on a read that can be over a second old (the unequip wait), in
                // which time the item could be transferred or listed: the stats then stayed on the
                // old owner while the new owner equipped the same item.
                const updateResult = await ctx.db.collection('items').updateOne(
                    { _id: item._id, owner: username, equiped: { $ne: true }, salvaged: { $ne: true }, 'market.listed': { $ne: true } },
                    { $set: { equiped: true }, $inc: { version: 1 } }
                );
                if (updateResult.modifiedCount !== 1) {
                    console.log(`User: ${username} item ${item_number} is no longer available to equip`);
                    return;
                }

                await ctx.db.collection('players').updateOne(
                    { username: username },
                    { $set: { items: user.items }, $inc: { version: 1 } }
                );
                console.log(`User: ${username} equipped item: ${item_number}`);
            } else {
                console.log(`User: ${username} does not have item: ${item_number}`);
            }
        } else {
            console.log(`User: ${username} does not exist`);
        }
    } catch (err) {
        handleMongoError(err);
    }
}

async function unequipItem(username, item_number) {
    try {
        const collection = ctx.db.collection('players');
        const user = await collection.findOne({ username: username });

        if (user) {
            item_number = parseInt(item_number);
            const item = await ctx.db.collection('items').findOne({ item_number: item_number });

            if (item && user.items[item.type].item_number === item_number) {
                user.items[item.type] = {
                    item_number: null,
                    item_id: null,
                    item_equipped: false,
                    attributes: {
                        damage: 0,
                        defense: 0,
                        engineering: 0,
                        dodge: 0,
                        crit: 0,
                        luck: 0
                    }
                };

                await ctx.db.collection('players').updateOne(
                    { username: username },
                    { $set: { items: user.items }, $inc: { version: 1 } }
                );

                await ctx.db.collection('items').updateOne(
                    { item_number: item_number },
                    { $set: { equiped: false }, $inc: { version: 1 } }
                );

                console.log(`User: ${username} unequipped item: ${item_number}`);
            } else {
                console.log(`User: ${username} does not have item: ${item_number}`);
            }
        } else {
            console.log(`User: ${username} does not exist`);
        }
    } catch (err) {
        handleMongoError(err);
    }
}

async function salvageNFT(username, item_number) {
    try {
        let collection = ctx.db.collection('items');
        item_number = parseInt(item_number);
        let item = await collection.findOne({ owner: username, item_number: item_number });

        if (item == null) {
            console.log('Item: ' + item_number + ' does not exist or does not belong to user: ' + username);
            return false;
        }
        if (item.equiped == true) {
            console.log('Item: ' + item_number + ' is equiped and cannot be salvaged');
            return;
        }
        if (item.market.listed == true) {
            console.log('Item: ' + item_number + ' is listed in the market and cannot be salvaged');
            return;
        }
        if (item.owner != username) {
            console.log('Item: ' + item_number + ' does not belong to user: ' + username);
            return false;
        }
        if (item.is_artifact || item.type === 'artifact') {
            console.log('Item: ' + item_number + ' is a Legendary Artifact and cannot be salvaged');
            return false;
        }

        // Colony Gear NEVER salvages into FLUX — returns 50% of Cores invested.
        if (item.colony_set || item.edition === 'Colony') {
            if (item.salvaged == true) {
                console.log('Item: ' + item_number + ' has already been salvaged');
                return false;
            }
            const lock = await collection.updateOne(
                { item_number: item_number, owner: username, salvaged: { $ne: true } },
                { $set: { salvaged: true, equiped: false, owner: null, market: { listed: false, price: 0 } } }
            );
            if (lock.modifiedCount === 0) return false;

            const refunded = {};
            const invested = item.cores_invested || {};
            for (const [coreType, qty] of Object.entries(invested)) {
                const back = Math.floor(Number(qty || 0) * COLONY_COSTS.salvageCoreReturn);
                if (back > 0) {
                    await creditCore(ctx.db, username, coreType, back);
                    refunded[coreType] = back;
                }
            }
            await ctx.db.collection('salvage-log').insertOne({
                username,
                item_number,
                value: 0,
                cores_refunded: refunded,
                colony_set: item.colony_set || null,
                time: Date.now(),
            });
            console.log(`[NFT] colony salvage: ${username} salvaged #${item_number} (${item.name}) for Cores:`, refunded);
            webhook2('Colony Gear #' + item_number + ' Salvaged', `User: ${username} salvaged ${item.rarity} ${item.name} for 50% Cores (${JSON.stringify(refunded)})`, '#22d3ee');
            return true;
        }

        let value = salvageValue(item.attributes);
        console.log('Item: ' + item_number + ' has a salvage value of: ' + value);

        if (item.salvaged == undefined || item.salvaged == false) {
            console.log('Item: ' + item_number + ' has not been salvaged yet');
            // Mark this exact document salvaged before minting. Writing by item_number after the mint
            // could hit a different document with the same number and leave this one salvageable again.
            const lock = await collection.updateOne(
                { _id: item._id, owner: username, salvaged: { $ne: true }, equiped: { $ne: true }, 'market.listed': { $ne: true } },
                { $set: { salvaged: true, equiped: false, owner: null, market: { listed: false, price: 0 } } }
            );
            if (lock.modifiedCount === 0) return false;
            let mint = await mintFLUX(username, value);
            if (!mint) {
                await collection.updateOne({ _id: item._id }, { $set: { salvaged: false, equiped: item.equiped, owner: item.owner, market: item.market } });
            }
            if (mint) {
                await ctx.db.collection('salvage-log').insertOne({ username: username, item_number: item_number, value: value, time: Date.now() });
                console.log(`[NFT] salvage success: ${username} salvaged item #${item_number} (${item.rarity} ${item.type}) for ${value} FLUX`);
                webhook2("Item #" + item_number + " Salvaged", "User: " + username + " salvaged a " + item.rarity + " " + item.type + " item for " + value + " $FLUX", "#00ff00");
                return true;
            } else {
                return false;
            }
        } else {
            console.log('Item: ' + item_number + ' has already been salvaged');
            return false;
        }
    } catch (err) {
        if (err instanceof MongoTopologyClosedError) {
            console.log('MongoDB connection is closed');
            process.exit(1);
        } else {
            console.log(err);
        }
    }
}

module.exports = { hasItem, equipItem, unequipItem, salvageNFT };
