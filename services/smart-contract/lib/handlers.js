const ctx = require('../context');
const { register, storeRegistration } = require('./registration');
const { sendTransaction } = require('./queue');

function extractUser(op) {
    const auths = Array.isArray(op.required_auths) ? op.required_auths : [];
    const posting = Array.isArray(op.required_posting_auths) ? op.required_posting_auths : [];
    return auths[0] || posting[0] || null;
}

async function handleOperation(operation, blockId, trxId) {
    ctx.lastevent = Date.now();
    ctx.lastCheck = Date.now();

    if (operation[0] === 'transfer' && operation[1].to === 'terracore') {
        try {
            var memo = JSON.parse(operation[1].memo);
            if (memo.hash.includes('terracore_register')) {
                var hash = memo.hash.split('-')[1];
                var referrer = memo.referrer;
                console.log(`[SC] register: ${operation[1].from}` + (referrer ? ` (ref: ${referrer})` : ''));
                var registered = await register(operation[1].from, referrer, operation[1].amount);
                if (registered) {
                    await storeRegistration(hash, operation[1].from);
                }
            }
        } catch (err) {
            // memo is not valid JSON — ignore
            console.warn('[SC] non-JSON memo skipped from', operation[1].from, ':', err.message);
        }
    }

    if (operation[0] === 'custom_json' && operation[1].id === 'terracore_claim') {
        const user = extractUser(operation[1]);
        if (!user) return;
        console.log(`[SC] claim: ${user}`);
        await sendTransaction(user, 'claim', 'none', blockId, trxId);
    }

    if (operation[0] === 'custom_json' && operation[1].id === 'terracore_battle') {
        const user = extractUser(operation[1]);
        if (!user) return;
        let data;
        try {
            data = JSON.parse(operation[1].json);
        } catch {
            console.warn(`[SC] battle: invalid JSON from ${user}`);
            return;
        }
        if (!data || typeof data.target !== 'string') return;
        console.log(`[SC] battle: ${user} → ${data.target}`);
        await sendTransaction(user, 'battle', data.target, blockId, trxId, Date.now());
    }

    if (operation[0] === 'custom_json' && operation[1].id === 'terracore_quest_collect') {
        const user = extractUser(operation[1]);
        if (!user) return;
        let data;
        try {
            data = JSON.parse(operation[1].json);
        } catch {
            console.warn(`[SC] quest-collect: invalid JSON from ${user}`);
            return;
        }
        if (!data || typeof data !== 'object' || !data.quest_id) return;
        console.log(`[SC] quest-collect: ${user} quest=${data.quest_id}`);
        await sendTransaction(user, 'collect', data.quest_id, blockId, trxId);
    }

    if (operation[0] === 'custom_json' && operation[1].id === 'terracore_colony_collect') {
        const user = extractUser(operation[1]);
        if (!user) return;
        let data = {};
        try {
            data = JSON.parse(operation[1].json || '{}');
        } catch {
            console.warn(`[SC] colony-collect: invalid JSON from ${user}`);
            return;
        }
        if (!data || typeof data !== 'object') return;
        const planet = (typeof data.planet === 'string' && data.planet.trim()) ? data.planet.trim().toLowerCase() : 'all';
        console.log(`[SC] colony-collect: ${user} planet=${planet}`);
        await sendTransaction(user, 'colony_collect', planet, blockId, trxId);
    }

    if (operation[0] === 'custom_json' && operation[1].id === 'terracore_colony_codex_claim') {
        const user = extractUser(operation[1]);
        if (!user) return;
        let data = {};
        try {
            data = JSON.parse(operation[1].json || '{}');
        } catch {
            console.warn(`[SC] colony-codex-claim: invalid JSON from ${user}`);
            return;
        }
        if (!data || typeof data !== 'object') return;
        const scope = (typeof data.scope === 'string' && data.scope.trim()) ? data.scope.trim().toLowerCase() : '';
        if (!scope) return;
        console.log(`[SC] colony-codex-claim: ${user} scope=${scope}`);
        await sendTransaction(user, 'colony_codex_claim', scope, blockId, trxId);
    }
}

module.exports = { handleOperation };
