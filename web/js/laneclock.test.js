// laneclock.test.js — elapsed time and phase skip link lifecycle. Loads
// icon.js alone; approval.js and stream.js are intentionally not loaded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const elements = new Map();
const displayed = id => {
    const el = elements.get(id);
    return !!el && el.style.display !== 'none';
};
function makeElement() {
    return {
        style: {},
        className: '',
        textContent: '',
        disabled: false,
    };
}
const fakeDocument = {
    getElementById(id) {
        if (!elements.has(id)) {
            if (id === 'deltaIcon') return null;
            elements.set(id, makeElement());
        }
        return elements.get(id);
    },
};
const timers = [];
const sandbox = {
    document: fakeDocument,
    runningSid: null,
    activeSession: () => ({ status: 'fresh' }),
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval: () => {},
    setTimeout: (fn) => { setTimeout(() => fn()); return 1; },
    clearTimeout: () => {},
    Date,
};
const ctx = vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/icon.js', 'utf8'), ctx);
const evaluate = code => vm.runInContext(code, ctx);

function paintNow(now) {
    // The VM has its own Date; monkey-patch the host Date globally for
    // the call, which the vm context shares by default.
    const real = Date.now;
    Date.now = () => now;
    try { evaluate('paintLaneClock()'); } finally { Date.now = real; }
}

// Idle and non-live runs leave the clock hidden.
evaluate('runningSid = null; activityIconMode = "idle"; syncLaneClock()');
assert.equal(displayed('runLaneElapsed'), false);
assert.equal(displayed('runLaneSkip'), false);

// Thinking starts a fresh one-second phase clock.
evaluate('runningSid = "run-1"; activityIconMode = "think"; syncLaneClock()');
assert.equal(displayed('runLaneElapsed'), true);
assert.equal(evaluate('laneClockMode'), 'think');
assert.equal(elements.get('runLaneSkip').textContent, 'skip-thinking');
paintNow(Number(evaluate('lanePhaseStarted')) + 25000);
assert.equal(elements.get('runLaneElapsed').textContent, '25s');

// Tool phase switches the link label without restarting the phase clock.
const started = Number(evaluate('lanePhaseStarted'));
const realNow = Date.now;
Date.now = () => started;
try { evaluate('activityIconMode = "tool"; syncLaneClock()'); }
finally { Date.now = realNow; }
assert.equal(displayed('runLaneElapsed'), true);
assert.equal(elements.get('runLaneSkip').textContent, 'end-wait');
assert.equal(Number(evaluate('lanePhaseStarted')), started, 'same phase clock continues');

// Back to think, then idle hides the clock and stops the timer.
evaluate('activityIconMode = "think"; syncLaneClock()');
assert.equal(elements.get('runLaneSkip').textContent, 'skip-thinking');
evaluate('activityIconMode = "idle"; syncLaneClock()');
assert.equal(displayed('runLaneElapsed'), false);
assert.equal(displayed('runLaneSkip'), false);
assert.equal(evaluate('laneClockMode'), '');

// phase skip modal disables the link while open.
evaluate('runningSid = "run-2"; activityIconMode = "tool"; syncLaneClock()');
evaluate('setPhaseSkipOpen(true)');
assert.equal(elements.get('runLaneSkip').disabled, true);
assert.equal(elements.get('runLaneSkip').textContent, 'end-wait');
evaluate('setPhaseSkipOpen(false)');
assert.equal(elements.get('runLaneSkip').disabled, false);

console.log('laneclock.test.js OK');
