// streamingrender.test.js — live thinking/content paint in batches, keep
// the raw record intact, and never leak a split comment tag to the DOM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { document } = require('./testdom.js').createDom();

const timers = [];
function activeTimers() {
    return timers.filter(timer => !timer.cancelled).length;
}
function flushTimers() {
    const pending = timers.splice(0).filter(timer => !timer.cancelled);
    for (const timer of pending) timer.fn();
}
const sandbox = {
    document,
    console,
    setTimeout(fn) {
        const timer = { fn, id: timers.length + 1, cancelled: false };
        timers.push(timer);
        return timer.id;
    },
    clearTimeout(id) {
        const timer = timers.find(item => item.id === id);
        if (timer) timer.cancelled = true;
    },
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

sandbox.s = {
    id: 'tab-stream',
    num: 1,
    status: 'running',
    commentTag: '0123456789abcdef0123',
    data: { rounds: {}, order: [], totals: { prompt: 0, completion: 0 } },
    nodes: { container: document.createElement('div'), rounds: new Map() },
};
evaluate('sessions.push(s); activeSid = s.id;');
evaluate('handleEvent(s.id, { type: "round_start", round: 1, model: "m" }, true);');

// Many deltas produce one scheduled paint, not one full textContent rewrite.
for (let i = 0; i < 200; i++) {
    evaluate('handleEvent(s.id, { type: "thinking_delta", round: 1, text: "abcdefghij" }, true);');
}
assert.equal(evaluate('s.data.rounds[1].thinking.length'), 2000, 'the canonical text stays complete');
assert.equal(activeTimers(), 2, 'one paint and one scroll pass are scheduled for the batch');
flushTimers();
const thinkingBody = evaluate('s.nodes.rounds.get(1).thinkingBody');
assert.equal(thinkingBody.children.length, 1, 'the batch paints one text node');
assert.equal(thinkingBody.children[0].textContent.length, 2000);
assert.equal(evaluate('s.data.rounds[1].thinking'), thinkingBody.children[0].textContent);

// A tag split between deltas is held until it can be masked as a whole.
evaluate('handleEvent(s.id, { type: "content_delta", round: 1, text: "before <0123456789" }, true);');
flushTimers();
const content = evaluate('s.nodes.rounds.get(1).contentEl');
assert.equal(content.children[0].textContent, 'before ');
evaluate('handleEvent(s.id, { type: "content_delta", round: 1, text: "abcdef0123>inside</0123456789abcdef0123> after" }, true);');
flushTimers();
assert.equal(content.children[0].textContent, 'before <user_comment>inside</user_comment> after');
assert.equal(content.children[0].textContent.includes('0123456789abcdef0123'), false);
assert.equal(
    evaluate('s.data.rounds[1].content'),
    'before <0123456789abcdef0123>inside</0123456789abcdef0123> after',
    'the stored text keeps the real tag'
);

// Finalization flushes a pending tail before copy/condense reads the DOM.
evaluate('handleEvent(s.id, { type: "content_delta", round: 1, text: " tail" }, true);');
evaluate('flushRoundStreamPaints(s.id, 1, true);');
assert.equal(content.children[0].textContent, 'before <user_comment>inside</user_comment> after tail');

// Scroll work is batched separately from the data append.
let scrollPasses = 0;
sandbox.maintainScrollTail = () => { scrollPasses += 1; };
for (let i = 0; i < 100; i++) {
    evaluate('handleEvent(s.id, { type: "thinking_delta", round: 1, text: "x" }, true);');
}
assert.equal(activeTimers(), 2, 'one paint and one scroll pass are pending');
flushTimers();
assert.equal(scrollPasses, 1, 'the scroll tail is maintained once per batch');

// Once a single live block crosses the budget, both the JS data and the
// mounted DOM keep only the tail. The older text stays reachable through the
// block pager rather than being deleted.
const big = {
    id: 'tab-big',
    num: 2,
    runId: 'run-big',
    status: 'running',
    commentTag: '',
    data: { rounds: {}, order: [], totals: { prompt: 0, completion: 0 } },
    nodes: { container: document.createElement('div'), rounds: new Map() },
};
sandbox.big = big;
evaluate('sessions.push(big); handleEvent(big.id, { type: "round_start", round: 2, model: "m" }, true);');
evaluate('for (let i = 0; i < 5000; i++) handleEvent(big.id, { type: "thinking_delta", round: 2, text: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }, true);');
flushTimers();
const bigData = evaluate('big.data.rounds[2]');
const bigBody = evaluate('big.nodes.rounds.get(2).thinkingBody');
assert.equal(bigData.blocks.thinking.partial, true);
assert.ok(bigData.thinking.length <= evaluate('BLOCK_MAX_CHARS'), 'JS keeps a tail');
assert.ok(bigBody.children[0].textContent.length <= evaluate('BLOCK_MAX_CHARS'), 'the DOM keeps a tail');
assert.equal(evaluate('big.nodes.rounds.get(2).thinkingMore.style.display') === 'none', false, 'earlier text can be loaded');

console.log('streamingrender.test.js OK');