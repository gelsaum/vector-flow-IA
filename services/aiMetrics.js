const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');

const currentTurn = new AsyncLocalStorage();
const recentTimes = [];
const totals = {
    turns: 0,
    directReplies: 0,
    turnsWithLlm: 0,
    llmCalls: 0,
    llmErrors: 0,
    callsWithTokenUsage: 0,
    tokens: 0
};

async function measureTurn(handler) {
    const started = performance.now();
    const turn = { calls: 0, direct: false };
    try {
        return await currentTurn.run(turn, handler);
    } finally {
        totals.turns++;
        if (turn.direct) totals.directReplies++;
        if (turn.calls > 0) totals.turnsWithLlm++;
        recentTimes.push(performance.now() - started);
        if (recentTimes.length > 256) recentTimes.shift();
    }
}

function recordDirectReply() {
    const turn = currentTurn.getStore();
    if (turn) turn.direct = true;
}

function recordLlmRequest(response) {
    totals.llmCalls++;
    const turn = currentTurn.getStore();
    if (turn) turn.calls++;
    if (!response) {
        totals.llmErrors++;
        return;
    }
    const tokens = response.usage?.total_tokens ?? response.usageMetadata?.totalTokenCount;
    if (Number.isFinite(tokens)) {
        totals.callsWithTokenUsage++;
        totals.tokens += tokens;
    }
}

function snapshot() {
    const times = [...recentTimes].sort((a, b) => a - b);
    return {
        ...totals,
        latencySampleSize: times.length,
        p50Ms: times.length ? Math.round(times[Math.ceil(times.length * 0.5) - 1]) : null,
        p95Ms: times.length ? Math.round(times[Math.ceil(times.length * 0.95) - 1]) : null
    };
}

module.exports = { measureTurn, recordDirectReply, recordLlmRequest, snapshot };
