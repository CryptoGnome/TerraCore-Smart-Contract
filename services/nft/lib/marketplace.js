const { MongoTopologyClosedError } = require('mongodb');
const ctx = require('../context');
const { webhook, webhook4 } = require('./webhooks');
const { sendTransaction } = require('./queue');
const { isValidCoreType, isColonyBetaAllowed } = require('../../../shared/colonies-config');

// A listing's full value (unit price * amount) must reach the 0.05 HIVE per-transaction
// floor, otherwise it can never be purchased — the buy path rejects anything below 0.05.
// The frontend enforces this too, but the chain is the source of truth: reject sub-floor
// listings here so a bot or hand-crafted custom_json can't recreate un-buyable dust.
const MIN_LISTING_HIVE = 0.05;

// Single-unit NFT collections that can be listed, cancelled and bought by item_number. Crates were
// dropped from this path by fe92a1f (2026-04-23), which silently ignored every crate listing since.
// Crate docs carry owner / item_number / equiped:false / market like items, and open_crate only
// opens crates with market.listed false, so a listed crate can't be opened out from under a buyer.
// Transfers stay items-only: the site never sends a crate transfer.
const MARKET_ITEM_COLLECTIONS = ['items', 'crates'];

// Listing prices are stored exactly as sent and later compared with / multiplied against the HIVE
// paid, so only the format the site and bots send is accepted.
const LISTING_PRICE_RE = /^\d+(\.\d{1,3})? HIVE$/;
// A transfer amount as the chain formats it. The market pays sellers in HIVE, so HBD is refunded.
const HIVE_AMOUNT_RE = /^\d+\.\d{3} HIVE$/;
const HIVE_ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

async function marketplaceLog(_action, _id, _item_number, _buyer, _seller, _price, marketplace, rarity, qty) {
    try {
        let collection = ctx.db.collection('marketplace-logs');
        let log = {
            action: _action,
            id: _id,
            item_number: _item_number,
            buyer: _buyer,
            seller: _seller,
            price: _price,
            marketplace: marketplace,
            rarity: rarity,
            qty: qty,
            created: Date.now()
        };
        await collection.insertOne(log);
    } catch (err) {
        if (err instanceof MongoTopologyClosedError) {
            console.log('MongoDB connection is closed');
            process.exit(1);
        } else {
            console.log(err);
        }
    }
}

async function listItem(_item, seller) {
    try {
        console.log('Listing item ' + _item.item_number + ' type: ' + _item.type + ' for ' + _item.price + ' by ' + seller);

        if (typeof _item.price !== 'string' || !LISTING_PRICE_RE.test(_item.price)) {
            console.warn(`[NFT] listItem rejected: invalid price from ${seller}`);
            return;
        }
        if (_item.type.includes('relics') || _item.type.includes('consumable')) {
            // Stack listings add to market.amount: a string would concatenate and a negative would subtract.
            _item.amount = Number(_item.amount);
            if (!Number.isFinite(_item.amount) || _item.amount <= 0) {
                console.warn(`[NFT] listItem rejected: invalid amount from ${seller}`);
                return;
            }
        }

        if (_item.type.includes('relics')) {
            let relic = await ctx.db.collection('relics').findOne({ username: seller, type: _item.type, amount: { $gt: 0 } });
            if (relic) {
                // Resulting listed amount across both paths: capped sum if already listed, else the new amount.
                const baseAmount = relic.market.listed == true ? relic.market.amount : 0;
                const prospectiveAmount = Math.min(baseAmount + _item.amount, relic.amount);
                if ((parseFloat(_item.price) || 0) * prospectiveAmount < MIN_LISTING_HIVE) {
                    console.log(`Relic listing below ${MIN_LISTING_HIVE} HIVE floor (${_item.price} x ${prospectiveAmount}), rejecting`);
                    return;
                }
                if (relic.market.listed == true) {
                    let amount = relic.market.amount;
                    if (amount + _item.amount > relic.amount) {
                        relic.market.amount = relic.amount;
                    } else {
                        relic.market.amount = amount + _item.amount;
                    }
                    relic.market.price = _item.price;
                    relic.market.created = new Date().getTime();
                    await ctx.db.collection('relics').updateOne({ username: seller, type: _item.type }, { $set: relic });
                    webhook4('Relics Listing Updated', relic.type, relic.market.amount.toString(), relic.market.price.toString(), 'Update Listing', relic.market.seller);
                } else {
                    relic.market.listed = true;
                    relic.market.amount = Math.min(_item.amount, relic.amount);
                    relic.market.price = _item.price;
                    relic.market.seller = seller;
                    relic.market.created = new Date().getTime();
                    await ctx.db.collection('relics').updateOne({ username: seller, type: _item.type }, { $set: relic });
                    webhook4('New Relic Listing', relic.type, relic.market.amount.toString(), relic.market.price.toString(), 'New Listing', relic.market.seller);
                }
                marketplaceLog('create', relic.type, relic.type, null, seller, relic.market.price, null, relic.type, relic.market.amount);
            } else {
                console.log('Relic not found');
                return;
            }
        } else if (_item.type.includes('consumable')) {
            let consumable = await ctx.db.collection('consumables').findOne({ username: seller, type: _item.type, amount: { $gt: 0 } });
            if (consumable) {
                // Resulting listed amount across both paths: capped sum if already listed, else the new amount.
                const baseAmount = consumable.market.listed == true ? consumable.market.amount : 0;
                const prospectiveAmount = Math.min(baseAmount + _item.amount, consumable.amount);
                if ((parseFloat(_item.price) || 0) * prospectiveAmount < MIN_LISTING_HIVE) {
                    console.log(`Consumable listing below ${MIN_LISTING_HIVE} HIVE floor (${_item.price} x ${prospectiveAmount}), rejecting`);
                    return;
                }
                if (consumable.market.listed == true) {
                    let amount = consumable.market.amount;
                    if (amount + _item.amount > consumable.amount) {
                        consumable.market.amount = consumable.amount;
                    } else {
                        consumable.market.amount = amount + _item.amount;
                    }
                    consumable.market.price = _item.price;
                    consumable.market.created = new Date().getTime();
                    await ctx.db.collection('consumables').updateOne({ username: seller, type: _item.type }, { $set: consumable });
                    webhook4('Consumables Listing Updated', consumable.type, consumable.market.amount.toString(), consumable.market.price.toString(), 'Update Listing', consumable.market.seller);
                } else {
                    consumable.market.listed = true;
                    consumable.market.amount = Math.min(_item.amount, consumable.amount);
                    consumable.market.price = _item.price;
                    consumable.market.seller = seller;
                    consumable.market.created = new Date().getTime();
                    await ctx.db.collection('consumables').updateOne({ username: seller, type: _item.type }, { $set: consumable });
                    webhook4('New Consumable Listing', consumable.type, consumable.market.amount.toString(), consumable.market.price.toString(), 'New Listing', consumable.market.seller);
                }
                marketplaceLog('create', consumable.type, consumable.type, null, seller, consumable.market.price, null, consumable.type, consumable.market.amount);
            } else {
                console.log('Consumable not found');
                return;
            }
        } else if (isValidCoreType(_item.type)) {
            if (!(await isColonyBetaAllowed(ctx.db, seller))) {
                console.warn(`[NFT] core listing rejected: ${seller} not in colony beta`);
                return;
            }
            const coreType = _item.type.toLowerCase();
            let core = await ctx.db.collection('cores').findOne({ username: seller, type: coreType, amount: { $gt: 0 } });
            if (core) {
                if (!core.market) {
                    core.market = { listed: false, amount: 0, price: 0, seller: null, created: 0, expires: 0, sold: 0 };
                }
                const baseAmount = core.market.listed == true ? core.market.amount : 0;
                const reqAmount = Math.floor(Number(_item.amount) || 0);
                if (reqAmount <= 0) return;
                const prospectiveAmount = Math.min(baseAmount + reqAmount, core.amount);
                if ((parseFloat(_item.price) || 0) * prospectiveAmount < MIN_LISTING_HIVE) {
                    console.log(`Core listing below ${MIN_LISTING_HIVE} HIVE floor (${_item.price} x ${prospectiveAmount}), rejecting`);
                    return;
                }
                if (core.market.listed == true) {
                    core.market.amount = prospectiveAmount;
                    core.market.price = _item.price;
                    core.market.created = new Date().getTime();
                    await ctx.db.collection('cores').updateOne({ username: seller, type: coreType }, { $set: { market: core.market } });
                    webhook4('Cores Listing Updated', core.type, core.market.amount.toString(), core.market.price.toString(), 'Update Listing', core.market.seller);
                } else {
                    core.market.listed = true;
                    core.market.amount = prospectiveAmount;
                    core.market.price = _item.price;
                    core.market.seller = seller;
                    core.market.created = new Date().getTime();
                    await ctx.db.collection('cores').updateOne({ username: seller, type: coreType }, { $set: { market: core.market } });
                    webhook4('New Core Listing', core.type, core.market.amount.toString(), core.market.price.toString(), 'New Listing', core.market.seller);
                }
                marketplaceLog('create', core.type, core.type, null, seller, core.market.price, null, core.type, core.market.amount);
            } else {
                console.log('Core not found');
                return;
            }
        } else {
            if (!MARKET_ITEM_COLLECTIONS.includes(_item.type)) {
                console.warn(`[NFT] listItem rejected: invalid type '${_item.type}' from ${seller}`);
                return;
            }
            // Single-unit items: price is the full value, so it must clear the floor on its own.
            if ((parseFloat(_item.price) || 0) < MIN_LISTING_HIVE) {
                console.log(`Item listing below ${MIN_LISTING_HIVE} HIVE floor (${_item.price}), rejecting`);
                return;
            }
            let collection = ctx.db.collection(_item.type);
            let item = await collection.findOne({ item_number: parseInt(_item.item_number) });
            if (item.salvaged == true) {
                console.log('Item is salvaged');
                return;
            }
            if (item && item.market.listed == false && item.owner == seller && item.equiped == false) {
                console.log('Item found');
                item.market.listed = true;
                item.market.price = _item.price;
                item.market.seller = seller;
                item.market.created = new Date().getTime();
                await collection.updateOne({ item_number: parseInt(_item.item_number) }, { $set: item });
                webhook('New Item Listed', `Item # ${item.item_number}  ${item.name} was listed by ${seller} for ${_item.price}`, item.rarity, item.attributes, '#f7f75c', item.id);
                marketplaceLog('create', item.id, item.item_number, null, seller, item.market.price, null, item.rarity, 1);
                return;
            } else {
                console.log('Item not found');
                return;
            }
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

async function cancelItem(_item, seller) {
    try {
        if (_item.type.includes('relics')) {
            let relic = await ctx.db.collection('relics').findOne({ username: seller, type: _item.type, 'market.amount': { $gt: 0 } });
            if (relic) {
                relic.market.listed = false;
                relic.market.amount = 0;
                relic.market.price = 0;
                relic.market.seller = null;
                relic.market.created = 0;
                await ctx.db.collection('relics').updateOne({ username: seller, type: _item.type }, { $set: relic });
                webhook4('Relics Listing Cancelled', relic.type, relic.market.amount.toString(), relic.market.price.toString(), 'Cancel Listing', relic.market.seller);
                marketplaceLog('cancel', relic.type, relic.type, null, seller, relic.market.price, null, relic.type, relic.market.amount);
                return;
            } else {
                console.log('Relic not found');
                return;
            }
        }

        if (_item.type.includes('consumable')) {
            let consumable = await ctx.db.collection('consumables').findOne({ username: seller, type: _item.type, 'market.amount': { $gt: 0 } });
            if (consumable) {
                consumable.market.listed = false;
                consumable.market.amount = 0;
                consumable.market.price = 0;
                consumable.market.seller = null;
                consumable.market.created = 0;
                await ctx.db.collection('consumables').updateOne({ username: seller, type: _item.type }, { $set: consumable });
                webhook4('Consumables Listing Cancelled', consumable.type, consumable.market.amount.toString(), consumable.market.price.toString(), 'Cancel Listing', consumable.market.seller);
                marketplaceLog('cancel', consumable.type, consumable.type, null, seller, consumable.market.price, null, consumable.type, consumable.market.amount);
                return;
            } else {
                console.log('Consumable not found');
                return;
            }
        }

        if (isValidCoreType(_item.type)) {
            const coreType = _item.type.toLowerCase();
            let core = await ctx.db.collection('cores').findOne({ username: seller, type: coreType, 'market.amount': { $gt: 0 } });
            if (core) {
                core.market.listed = false;
                core.market.amount = 0;
                core.market.price = 0;
                core.market.seller = null;
                core.market.created = 0;
                await ctx.db.collection('cores').updateOne({ username: seller, type: coreType }, { $set: { market: core.market } });
                webhook4('Cores Listing Cancelled', core.type, '0', '0', 'Cancel Listing', seller);
                marketplaceLog('cancel', core.type, core.type, null, seller, 0, null, core.type, 0);
                return;
            } else {
                console.log('Core not found');
                return;
            }
        }

        if (!MARKET_ITEM_COLLECTIONS.includes(_item.type)) {
            console.warn(`[NFT] cancelItem rejected: invalid type '${_item.type}' from ${seller}`);
            return;
        }
        let collection = ctx.db.collection(_item.type);
        let item = await collection.findOne({ item_number: parseInt(_item.item_number) });
        if (item && item.market.listed == true && item.owner == seller && item.equiped == false) {
            item.market.listed = false;
            item.market.price = 0;
            item.market.seller = null;
            item.market.created = 0;
            await collection.updateOne({ item_number: parseInt(_item.item_number) }, { $set: item });
            webhook('Listing Cancelled', `Item # ${item.item_number}  ${item.name} was cancelled by ${seller}`, item.rarity, item.attributes, '#ff906e', item.id);
            marketplaceLog('cancel', item.id, item.item_number, null, seller, item.market.price, null, item.rarity, 1);
            return;
        } else {
            console.log('Item not found');
            return;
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

async function purchaseItem(memo, price, buyer) {
    try {
        let refundNeeded = true;
        let refundReason = 'Unknown error occurred';

        const refundBuyer = async (reason) => {
            console.log(`Refunding buyer ${buyer}: ${price} - Reason: ${reason}`);
            await sendTransaction(buyer, price, `Refund: ${reason}`);
        };

        // memo is player-written JSON. seller goes straight into Mongo filters, so it must be a plain
        // string: an object such as {"$ne":""} used to match any seller's listing.
        if (typeof memo.type !== 'string' || typeof memo.seller !== 'string') {
            await refundBuyer('Invalid purchase memo');
            return;
        }
        if (!HIVE_AMOUNT_RE.test(String(price))) {
            await refundBuyer('The marketplace only accepts HIVE');
            return;
        }

        if (memo.type.includes('relics') || memo.type.includes('consumable') || isValidCoreType(memo.type)) {
            const isCore = isValidCoreType(memo.type);
            if (isCore && !(await isColonyBetaAllowed(ctx.db, buyer))) {
                refundReason = 'Colonies is in closed beta';
                await refundBuyer(refundReason);
                return;
            }
            const collectionName = memo.type.includes('relics') ? 'relics' : (isCore ? 'cores' : 'consumables');
            const normalizedType = isCore ? memo.type.toLowerCase() : memo.type;
            let item = await ctx.db.collection(collectionName).findOne({ username: memo.seller, type: normalizedType, amount: { $gt: 0 } });

            if (!item) {
                refundReason = `${collectionName.charAt(0).toUpperCase() + collectionName.slice(1)} not found`;
                await refundBuyer(refundReason);
                return;
            }

            if (!item.market || !item.market.listed) {
                refundReason = `${collectionName.charAt(0).toUpperCase() + collectionName.slice(1)} not listed`;
                await refundBuyer(refundReason);
                return;
            }

            // Reject non-positive / non-numeric purchase quantities. A negative or NaN memo.amount
            // slips past the comparison guards below and INFLATES the seller's balance via the
            // `$inc: { amount: -memo.amount }` debit — a value-minting exploit. Coerce once, then use
            // the sanitized number everywhere downstream.
            // Relics drop in fractions, so nearly every relic listing is fractional and must stay
            // buyable; consumables and cores only exist in whole units.
            const qty = Number(memo.amount);
            const wholeUnitsOnly = collectionName !== 'relics';
            if (!Number.isFinite(qty) || qty <= 0 || (wholeUnitsOnly && !Number.isInteger(qty))) {
                refundReason = `Invalid ${collectionName} purchase amount`;
                await refundBuyer(refundReason);
                return;
            }
            memo.amount = qty;

            let item_price = parseFloat(String(item.market.price).split(' ')[0]);
            let amount = parseFloat(String(price).split(' ')[0]);
            let _total = parseFloat((item_price * memo.amount).toFixed(3));

            if (amount < _total) {
                refundReason = `Not enough Hive sent to purchase ${collectionName}`;
                await refundBuyer(refundReason);
                return;
            }

            if (memo.amount > item.market.amount) {
                refundReason = 'Amount is greater than listed';
                await refundBuyer(refundReason);
                return;
            }

            if (memo.amount > item.amount) {
                refundReason = `Seller no longer holds enough ${collectionName}`;
                await refundBuyer(refundReason);
                return;
            }

            try {
                // One conditional debit: it only applies while the listing still holds this many at
                // the price that was checked above, so two purchases can't both take the same units.
                const debit = await ctx.db.collection(collectionName).updateOne(
                    {
                        username: memo.seller, type: normalizedType,
                        amount: { $gte: memo.amount },
                        'market.listed': true, 'market.amount': { $gte: memo.amount }, 'market.price': item.market.price,
                    },
                    { $inc: { amount: -memo.amount, 'market.amount': -memo.amount } }
                );
                if (debit.modifiedCount !== 1) {
                    await refundBuyer('Listing changed before the purchase completed');
                    return;
                }
                await ctx.db.collection(collectionName).updateOne(
                    { username: memo.seller, type: normalizedType, 'market.amount': { $lte: 0 } },
                    { $set: { 'market.listed': false, 'market.amount': 0, 'market.price': 0, 'market.seller': null, 'market.created': 0 } }
                );

                // Credit the account that paid (the transfer sender), never the memo's buyer field.
                await ctx.db.collection(collectionName).updateOne(
                    { username: buyer, type: normalizedType },
                    {
                        $setOnInsert: {
                            version: 1,
                            market: { listed: false, amount: 0, price: 0, seller: null, created: 0, expires: 0, sold: 0 },
                        },
                        $inc: { amount: memo.amount },
                    },
                    { upsert: true }
                );
                refundNeeded = false;

                await marketplaceLog('purchase', item.type, item.type, buyer, memo.seller, item_price, memo.marketplace, item.rarity, memo.amount);

                let sellerAmount = amount * 0.95;
                let feeAmount = amount * 0.05;

                await sendTransaction(memo.seller, sellerAmount.toFixed(3) + ' HIVE', `${collectionName.charAt(0).toUpperCase() + collectionName.slice(1)} Sale: ${item.type} to ${buyer}`);
                await sendTransaction('terracore', feeAmount.toFixed(3) + ' HIVE', `Marketplace fee (Sale of ${item.type} to ${buyer})`);

                webhook4(`${collectionName.charAt(0).toUpperCase() + collectionName.slice(1)} Purchased`, item.type, memo.amount.toString(), item_price.toString(), buyer, memo.seller);

            } catch (error) {
                console.error('Purchase failed:', error);
                refundReason = 'Transaction failed';
            }
        } else {
            if (!MARKET_ITEM_COLLECTIONS.includes(memo.type)) {
                console.warn(`[NFT] purchaseItem rejected: invalid type '${memo.type}' for buyer ${buyer}`);
                await refundBuyer('Invalid item type');
                return;
            }
            let collection = ctx.db.collection(memo.type);
            let check = await collection.findOne({ item_number: parseInt(memo.item_number) });
            if (check) {
                if (check.lastTransfer && Date.now() - check.lastTransfer < 86400000) {
                    // Same 24h cooldown transferItem enforces — now applied to marketplace sales too,
                    // so an item's ownership can't be bounced between accounts faster than once/24h.
                    // This was the gap that let one gear kit be rotated across many alts to fake the
                    // quest gear-investment factor (which is snapshotted at quest start).
                    refundReason = 'Item is on a 24h transfer cooldown and cannot be bought yet';
                } else if (check.market.listed && parseFloat(check.market.price) === parseFloat(price) && check.market.seller == memo.seller && check.owner == memo.seller && !check.equiped) {
                    try {
                        const updateResult = await collection.updateOne(
                            { _id: check._id, 'market.listed': true, owner: memo.seller, equiped: { $ne: true } },
                            { $set: { owner: buyer, lastTransfer: Date.now(), market: { listed: false, seller: null, price: 0, sold: Date.now() } } }
                        );
                        if (updateResult.modifiedCount === 0) {
                            refundReason = 'Item no longer available — concurrent purchase';
                        } else {
                            let amount = parseFloat(price.split(' ')[0]);
                            let seller_amount = amount * 0.95;
                            let fee_amount = amount * 0.05;

                            await sendTransaction(memo.seller, seller_amount.toFixed(3) + ' HIVE', `Marketplace Sale of ${check.name} #${check.item_number} to ${buyer}`);
                            await marketplaceLog('purchase', check.id, check.item_number, buyer, memo.seller, price, memo.marketplace, check.rarity, 1);
                            await sendTransaction('terracore', fee_amount.toFixed(3) + ' HIVE', `Marketplace fee (Sale of ${check.name} #${check.item_number} to ${buyer})`);

                            refundNeeded = false;
                            webhook('Item Purchased', `Item # ${check.item_number}  ${check.name} was purchased by ${buyer} for ${price}`, check.rarity, check.attributes, '#81fc8d', check.id);
                        }
                    } catch (error) {
                        console.error('Purchase failed:', error);
                        refundReason = 'Transaction failed';
                    }
                } else {
                    console.log(`[NFT] purchaseItem reject #${memo.item_number}: listed=${check.market.listed} priceMatch=${parseFloat(check.market.price) === parseFloat(price)}(stored="${check.market.price}" sent="${price}") sellerMatch=${check.market.seller == memo.seller} ownerMatch=${check.owner == memo.seller} equipped=${check.equiped}`);
                    refundReason = 'Item is no longer available for purchase';
                }
            } else {
                refundReason = 'Item not found';
            }
        }

        if (refundNeeded) {
            await refundBuyer(refundReason);
        }

    } catch (err) {
        console.error('Error in purchaseItem:', err);
        if (err instanceof MongoTopologyClosedError) {
            console.log('MongoDB connection is closed');
            process.exit(1);
        } else {
            await sendTransaction(buyer, price, 'Refund: Unexpected error occurred');
        }
    }
}

async function transferItem(_item, sender) {
    try {
        const VALID_ITEM_COLLECTIONS = ['items'];
        if (!VALID_ITEM_COLLECTIONS.includes(_item.type)) {
            console.warn(`[NFT] transferItem rejected: invalid type '${_item.type}' from ${sender}`);
            return;
        }
        if (typeof _item.receiver !== 'string' || !HIVE_ACCOUNT_RE.test(_item.receiver)) {
            console.warn(`[NFT] transferItem rejected: invalid receiver from ${sender}`);
            return;
        }
        let collection = ctx.db.collection(_item.type);
        let item = await collection.findOne({ item_number: parseInt(_item.item_number), owner: sender });
        if (item && item.equiped == false) {
            if (item.lastTransfer != null) {
                if (Date.now() - item.lastTransfer < 86400000) {
                    console.log('Item was transferred less than 24 hours ago, cannot transfer');
                    webhook('Item Transfer Failed', `Item # ${item.item_number}  ${item.name} was transferred less than 24 hours ago, cannot transfer`, item.rarity, item.attributes, '#ff0000', item.id);
                    return;
                }
            }
            if (item.market.listed == true) {
                console.log('Item is listed in marketplace cannot be transferred');
            } else {
                const moved = await collection.updateOne(
                    { _id: item._id, owner: sender, equiped: { $ne: true }, 'market.listed': { $ne: true } },
                    { $set: { owner: _item.receiver, lastTransfer: Date.now() } }
                );
                if (moved.modifiedCount !== 1) return;
                webhook("Item Transferred", `Item ${item.name} was transferred from ${sender} to ${_item.receiver}`, item.rarity, item.attributes, '#c2fffe', item.id);
                marketplaceLog('transfer', item.id, item.item_number, _item.receiver, sender, null, null, item.rarity, 1);
            }
        } else {
            return;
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

module.exports = { marketplaceLog, listItem, cancelItem, purchaseItem, transferItem };
