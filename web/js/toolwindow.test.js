// toolwindow.test.js — lazy tool cards, lazy panes, and on-demand rendered
// responses keep large outputs out of the DOM until requested.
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
load('tabs.js');
load('rounds.js');
load('stream.js');
load('scroll.js');
load('blockwindow.js');
load('toolwindow.js');
load('storage.js');
const evaluate = code => vm.runInContext(code, sandbox);

function makeSession(id) {
    const s = {
        id: id || 'tab-tool',
        num: 1,
        runId: 'run-tool',
        status: 'done',
        commentTag: '',
        data: { rounds: {}, order: [], totals: { prompt: 0, completion: 0 } },
        nodes: { container: document.createElement('div'), rounds: new Map() },
    };
    sandbox.s = s;
    evaluate('sessions.push(s)');
    return s;
}

// Lazy tool output: only the tail stays on the item and in the DOM.
const s = makeSession();
const fullOutput = 'o'.repeat(200000);
const item = { kind: 'result', name: 'run_cmd', output: fullOutput, duration_ms: 3, hid: 42 };
sandbox.item = item;
assert.equal(evaluate('applyToolItemPartial(s, item, "result", item.output, item.hid)'), true);
assert.equal(item.partial, true);
assert.ok(item.output.length <= evaluate('TOOL_OUTPUT_TAIL_CHARS'));
assert.equal(item.totalBytes, 200000);
evaluate('s.data.rounds[1] = { toolCalls: [], toolPreviews: [], toolResults: [item], evidence: [item] }; s.data.order = [1];');
const node = document.createElement('div');
sandbox.node = node;
evaluate('paintToolItem(node, item, s, text => text, { round: 1 })');
assert.ok(node.textContent.includes('load full'));
assert.ok(node.textContent.length < 100000, 'the card renders a bounded tail');
assert.equal(evaluate('roundHasPartialTool(s, 1)'), true);

let requested = '';
sandbox.apiFetch = async url => {
    requested = url;
    return {
        ok: true,
        json: async () => ({
            payload: { name: 'run_cmd', output: fullOutput, duration_ms: 3 },
        }),
    };
};
evaluate('rememberToolDom(item, { node: node })');
(async () => {
    await evaluate('loadFullToolItem(s, 1, item)');
    assert.equal(requested, '/history/events/42');
    assert.equal(item.partial, false);
    assert.equal(item.output, fullOutput);
    assert.equal(item.output.length, 200000);
    assert.ok(node.textContent.includes('o'.repeat(1000)), 'the full output replaces the tail');
    assert.equal(evaluate('roundHasPartialTool(s, 1)'), false);
    const saved = evaluate('leanSession(s, true)').data.rounds[1];
    assert.equal(saved.toolResults[0].output.length <= 65536, true, 'persistence keeps a bounded tail');
    assert.equal(saved.toolResults[0].partial, true);
    assert.equal(item.output.length, 200000, 'the live item stays full for this session');

    // Tool calls can be paged too; their arguments come back from the same
    // HID endpoint.
    const call = { kind: 'call', name: 'write_file', arguments: { path: 'x', content: 'c'.repeat(100000) }, hid: 43 };
    sandbox.call = call;
    const callText = evaluate('JSON.stringify(call.arguments)');
    assert.equal(evaluate('applyToolItemPartial(s, call, "call", ' + JSON.stringify(callText) + ', call.hid)'), true);
    assert.equal(call.partialArguments, true);
    assert.equal(Object.keys(call.arguments).length, 0);
    const callNode = document.createElement('div');
    sandbox.callNode = callNode;
    evaluate('paintToolItem(callNode, call, s, text => text, { round: 1 })');
    assert.ok(callNode.textContent.includes('arguments are'));
    sandbox.apiFetch = async () => ({
        ok: true,
        json: async () => ({ payload: { name: 'write_file', arguments: { path: 'x', content: 'full' } } }),
    });
    evaluate('rememberToolDom(call, { node: callNode })');
    await evaluate('loadFullToolItem(s, 1, call)');
    assert.equal(call.partialArguments, false);
    assert.equal(call.arguments.content, 'full');

    // Large web-fetch panes build only the visible pane.
    const panes = [
        { label: 'Captured text', text: 'A'.repeat(100000) },
        { label: 'stderr', text: 'B'.repeat(100000) },
    ];
    sandbox.panes = panes;
    const paneHost = document.createElement('div');
    sandbox.paneHost = paneHost;
    evaluate('mountToolPanes(paneHost, "head", panes)');
    assert.equal(paneHost.children[2].textContent.length, 100000);
    assert.ok(!paneHost.children[3].textContent, 'hidden pane stays unbuilt');
    evaluate('paneHost.children[1].children[1].onclick()');
    assert.equal(paneHost.children[3].textContent.length, 100000, 'opening the tab builds it');

    // Large shell views keep the raw source out of the DOM until copy or
    // the raw toggle asks for it.
    const raw = 'R'.repeat(100000);
    const pretty = 'P'.repeat(100000);
    sandbox.raw = raw;
    sandbox.pretty = pretty;
    const shell = document.createElement('div');
    sandbox.shell = shell;
    evaluate('paintShellView(shell, raw, pretty)');
    assert.ok(!shell.children[2].textContent, 'raw stays unbuilt for a large command');
    shell.children[2].parentNode = shell;
    shell.querySelectorAll = selector => selector === '.shell-raw' ? [shell.children[2]] : [];
    evaluate('materializeShellRaw(shell)');
    assert.equal(shell.children[2].textContent.length, 100000);

    // A long response keeps only its raw tail, and the rendered view is
    // fetched and built on demand, then released when toggled away.
    const long = makeSession('tab-render');
    sandbox.long = long;
    const content = 'x'.repeat(500000);
    evaluate('ensureRound(long, 1); appendLiveBlockText(long, 1, "content", ' + JSON.stringify(content) + ');');
    evaluate('syncBlockMore(long, 1, "content");');
    const ref = evaluate('long.nodes.rounds.get(1)');
    assert.equal(ref.renderOnDemand, true);
    assert.equal(ref.viewToggle.style.display, '');
    sandbox.apiFetch = async (url, options) => {
        if (url === '/history/run-tool/block?round=1&kind=content&offset=0&limit=262144') {
            return {
                ok: true,
                json: async () => ({ text: content.slice(0, 262144), start: 0, end: 262144, total: content.length, complete: true }),
            };
        }
        if (url === '/history/run-tool/block?round=1&kind=content&offset=262144&limit=262144') {
            return {
                ok: true,
                json: async () => ({ text: content.slice(262144), start: 262144, end: content.length, total: content.length, complete: true }),
            };
        }
        if (url === '/render') {
            return { ok: true, json: async () => ({ html: '<p>rendered full</p>' }) };
        }
        return { ok: false, text: async () => 'unexpected ' + url };
    };
    sandbox.sanitizeRendered = html => html;
    evaluate('long.nodes.rounds.get(1).viewToggle.onclick()');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ref.showingRendered, true);
    assert.equal(ref.renderedEl.innerHTML, '<p>rendered full</p>');
    assert.equal(ref.contentEl.style.display, 'none');
    evaluate('long.nodes.rounds.get(1).viewToggle.onclick()');
    assert.equal(ref.showingRendered, false);
    assert.equal(ref.renderedEl.innerHTML, '', 'leaving the rendered view releases the HTML');
    assert.equal(ref.renderLoaded, false);

    // Export/continue must use the full tool event from history, never the
    // tail that remains in the live tab.
    const merge = makeSession('tab-merge');
    sandbox.merge = merge;
    merge.runId = 'run-merge';
    const tailItem = { kind: 'result', name: 'run_cmd', output: 'tail', duration_ms: 2, hid: 77, partial: true, totalBytes: 200000 };
    merge.data.rounds[1] = { toolCalls: [], toolPreviews: [], toolResults: [tailItem], evidence: [tailItem] };
    merge.data.order = [1];
    sandbox.apiFetch = async url => {
        if (url === '/history/run-merge') {
            return {
                ok: true,
                json: async () => ({
                    run: { prompt: 'p', comment_tag: '' },
                    events: [
                        { type: 'tool_result', round: 1, hid: 77, payload: { name: 'run_cmd', output: fullOutput, duration_ms: 2 } },
                    ],
                }),
            };
        }
        return { ok: false, text: async () => 'unexpected ' + url };
    };
    const merged = await evaluate('fullSession(merge)');
    assert.equal(merged.data.rounds[1].toolResults[0].output, fullOutput);
    assert.equal(merged.data.rounds[1].evidence[0].output, fullOutput);

    console.log('toolwindow.test.js OK');
})().catch(error => { console.error(error); process.exitCode = 1; });