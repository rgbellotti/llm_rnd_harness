// blockwindow.test.js — long live blocks keep a bounded tail, load earlier
// ranges on demand, and never let a tail overwrite a full export.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { document } = require('./testdom.js').createDom();

const timers = [];
const sandbox = {
    document,
    console,
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { addEventListener() {} },
    setActivityIcon() {},
    persistDebounced() {},
    maybeScroll() {},
    maintainScrollTail() {},
    setStatus() {},
};
vm.createContext(sandbox);
const load = name => vm.runInContext(fs.readFileSync(__dirname + '/' + name, 'utf8'), sandbox);
load('core.js');
load('rounds.js');
load('stream.js');
load('scroll.js');
load('blockwindow.js');
const evaluate = code => vm.runInContext(code, sandbox);

function makeSession(id) {
    const s = {
        id: id || 'tab-block',
        num: 1,
        runId: 'run-block',
        status: 'running',
        commentTag: '',
        data: { rounds: {}, order: [], totals: { prompt: 0, completion: 0 } },
        nodes: { container: document.createElement('div'), rounds: new Map() },
    };
    sandbox.s = s;
    evaluate('sessions.push(s)');
    return s;
}

const s = makeSession();
const full = 'a'.repeat(500000);
for (let i = 0; i < 500; i++) {
    evaluate('appendLiveBlockText(s, 1, "thinking", ' + JSON.stringify(full.slice(i * 1000, (i + 1) * 1000)) + ');');
}
const data = evaluate('s.data.rounds[1]');
const state = data.blocks.thinking;
assert.equal(state.partial, true, 'the prefix is offloaded');
assert.ok(data.thinking.length <= evaluate('BLOCK_MAX_CHARS'), 'only a bounded tail stays in JS');
assert.equal(state.total, 500000);
assert.equal(data.thinking, full.slice(full.length - data.thinking.length), 'the tail is contiguous');

// A surrogate pair is never split when the tail moves.
const emoji = '😀'.repeat(250000);
const e = makeSession('tab-emoji');
sandbox.e = e;
evaluate('appendLiveBlockText(e, 2, "thinking", ' + JSON.stringify(emoji) + ');');
const emojiState = evaluate('e.data.rounds[2].blocks.thinking');
const emojiTail = evaluate('e.data.rounds[2].thinking');
assert.equal(emojiState.total, 1000000);
assert.equal(emojiState.partial, true);
assert.ok(!/^[\uDC00-\uDFFF]/.test(emojiTail), 'the tail starts on a code-point boundary');
assert.ok(!/[\uD800-\uDBFF]$/.test(emojiTail), 'the tail ends on a code-point boundary');
assert.equal(evaluate('dropUtf8Prefix("a😀b", 5)'), 'b');
assert.equal(evaluate('dropUtf8Prefix("a😀b", 2)'), '😀b');

// Replay metadata from the summary round-window marks a tail as partial
// without pretending the omitted prefix is gone.
const meta = makeSession('tab-meta');
sandbox.meta = meta;
evaluate('handleEvent(meta.id, { type: "thinking_delta", round: 5, text: "tail", block_start: 123, block_total: 456, block_complete: true, hid: 42 }, false);');
assert.equal(evaluate('meta.data.rounds[5].thinking'), 'tail');
assert.equal(evaluate('meta.data.rounds[5].blocks.thinking.base'), 123);
assert.equal(evaluate('meta.data.rounds[5].blocks.thinking.total'), 456);
assert.equal(evaluate('meta.data.rounds[5].blocks.thinking.partial'), true);
assert.equal(evaluate('meta.nodes.rounds.get(5).thinkingMore.style.display') === 'none', false);

// The range request ends exactly at the loaded tail.
let requested = '';
const older = 'old-'.repeat(100000);
sandbox.apiFetch = async url => {
    requested = url;
    const before = Number(new URL(url, 'http://h').searchParams.get('before'));
    const limit = Number(new URL(url, 'http://h').searchParams.get('limit'));
    const start = Math.max(0, before - limit);
    return {
        ok: true,
        json: async () => ({
            text: older.slice(start, before),
            start,
            end: before,
            total: older.length,
            complete: false,
            hid: 7,
        }),
    };
};
const before = state.base;
sandbox.s = s;
evaluate('loadEarlierBlock(s, 1, "thinking")').then(() => {
    assert.match(requested, /before=/);
    assert.equal(evaluate('s.data.rounds[1].blocks.thinking.expanded'), true);
    assert.equal(evaluate('s.data.rounds[1].blocks.thinking.loading'), false);
    assert.ok(evaluate('s.data.rounds[1].thinking').startsWith('old-'));

    // fullSession hydrates a partial live block instead of merging the tail
    // over the canonical server text.
    const canonical = 'HEAD-' + 'z'.repeat(400000);
    sandbox.apiFetch = async url => {
        if (url === '/history/run-block') {
            return { ok: true, json: async () => ({ run: { prompt: 'p', comment_tag: '' }, events: [] }) };
        }
        const parsed = new URL(url, 'http://h');
        if (parsed.pathname.endsWith('/block')) {
            const offset = Number(parsed.searchParams.get('offset') || 0);
            const limit = Number(parsed.searchParams.get('limit') || 0);
            return {
                ok: true,
                json: async () => ({
                    text: canonical.slice(offset, offset + limit),
                    start: offset,
                    end: Math.min(canonical.length, offset + limit),
                    total: canonical.length,
                    complete: true,
                    hid: 9,
                }),
            };
        }
        return { ok: false, text: async () => 'unexpected ' + url };
    };
    const live = makeSession('tab-full');
    sandbox.live = live;
    live.runId = 'run-block';
    evaluate('appendLiveBlockText(live, 3, "thinking", "tail-only"); live.data.rounds[3].blocks.thinking.partial = true;');
    return evaluate('fullSession(live)').then(fullSession => {
        assert.equal(fullSession.data.rounds[3].thinking, canonical);
        assert.equal(fullSession.data.rounds[3].thinkingHid, 9);

        // With history unavailable, an unrecorded run still hydrates from
        // the process-local live store instead of silently exporting a tail.
        sandbox.cachedConfig = { history_recording: false };
        const unrecorded = makeSession('tab-unrecorded');
        sandbox.unrecorded = unrecorded;
        unrecorded.runId = 'run-unrecorded';
        evaluate('appendLiveBlockText(unrecorded, 4, "thinking", "tail-only"); unrecorded.data.rounds[4].blocks.thinking.partial = true;');
        return evaluate('fullSession(unrecorded)').then(fullUnrecorded => {
            assert.equal(fullUnrecorded.data.rounds[4].thinking, canonical);
            console.log('blockwindow.test.js OK');
        });
    });
}).catch(error => { console.error(error); process.exitCode = 1; });