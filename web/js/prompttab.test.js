// prompttab.test.js — Tab in the prompt box inserts spaces instead of
// moving focus. The behavior is the edit, not the help sentence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
    constructor(tag) {
        this.tagName = tag;
        this.id = '';
        this.style = {};
        this.children = [];
        this.value = '';
        this.textContent = '';
        this.disabled = false;
        this.readOnly = false;
        this.selectionStart = 0;
        this.selectionEnd = 0;
        this.listeners = {};
    }
    addEventListener(type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }
    dispatchEvent(event) {
        this.lastEvent = event && event.type;
        const list = this.listeners[event && event.type] || [];
        for (const fn of list) fn(event);
        return true;
    }
    setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
    }
    setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end);
        this.selectionStart = start + text.length;
        this.selectionEnd = this.selectionStart;
        this.rangeWrites = (this.rangeWrites || 0) + 1;
    }
    focus() { this.focused = true; }
    click() {}
}
const elements = new Map();
function el(id, tag) {
    if (!elements.has(id)) {
        const node = new Element(tag || 'div');
        node.id = id;
        elements.set(id, node);
    }
    return elements.get(id);
}
const fakeDocument = {
    getElementById(id) { return el(id); },
    createElement: tag => new Element(tag),
    body: new Element('body'),
    addEventListener() {},
};
const sandbox = {
    document: fakeDocument,
    composerDraft: '',
    activeSession: () => null,
    runningSid: null,
    promptExpanded: false,
    setStatus: () => {},
    renderTabBar: () => {},
    persistDebounced: () => {},
    Event: class Event {
        constructor(type, init) {
            this.type = type;
            this.bubbles = !!(init && init.bubbles);
        }
    },
};
sandbox.window = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext('const PROMPT_CLIP_LINES = 8;', ctx);
vm.runInContext(fs.readFileSync(__dirname + '/prompt.js', 'utf8'), ctx);

const prompt = el('prompt', 'textarea');
function key(over) {
    const event = {
        key: 'Tab',
        target: prompt,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        isComposing: false,
        keyCode: 0,
        prevented: false,
        preventDefault() { this.prevented = true; },
    };
    return Object.assign(event, over || {});
}
function edit(value, start, end, outdent) {
    return vm.runInContext(
        'promptTabEdit(' + JSON.stringify(value) + ',' + start + ',' + end + ',' + (outdent ? 'true' : 'false') + ')',
        ctx
    );
}

const atCaret = edit('hello', 5, 5, false);
assert.equal(atCaret.value, 'hello    ');
assert.equal(atCaret.selectionStart, 9);
assert.equal(atCaret.selectionEnd, 9);

const mid = edit('abcdef', 3, 3, false);
assert.equal(mid.value, 'abc    def');
assert.equal(mid.selectionStart, 7);

const empty = edit('', 0, 0, false);
assert.equal(empty.value, '    ');
assert.equal(empty.selectionStart, 4);

// A highlight is indented, not replaced.
const kept = edit('keep me', 0, 7, false);
assert.equal(kept.value, '    keep me');
assert.equal(kept.selectionStart, 0);
assert.equal(kept.selectionEnd, kept.value.length);

const lines = edit('alpha\nbeta\ngamma', 2, 10, false);
assert.equal(lines.value, '    alpha\n    beta\ngamma');
assert.ok(lines.value.includes('alpha'));
assert.ok(lines.value.includes('beta'));
assert.equal(lines.selectionStart, 0);
assert.equal(lines.value.slice(lines.selectionStart, lines.selectionEnd), '    alpha\n    beta');

// A selection that ends on the following line start does not indent that line.
const boundary = edit('alpha\nbeta', 0, 6, false);
assert.equal(boundary.value, '    alpha\nbeta');

const out = edit('    hello', 6, 6, true);
assert.equal(out.value, 'hello');
assert.equal(out.selectionStart, 2);

const partial = edit('  hello', 4, 4, true);
assert.equal(partial.value, 'hello');
assert.equal(partial.selectionStart, 2);

const tabChar = edit('\thello', 3, 3, true);
assert.equal(tabChar.value, 'hello');
assert.equal(tabChar.selectionStart, 2);

const bare = edit('hello', 2, 2, true);
assert.equal(bare.value, 'hello');
assert.equal(bare.selectionStart, 2);

const blockOut = edit('    one\n\ttwo\n  three', 0, 20, true);
assert.equal(blockOut.value, 'one\ntwo\nthree');

prompt.value = 'go';
prompt.selectionStart = 2;
prompt.selectionEnd = 2;
prompt.disabled = false;
prompt.readOnly = false;
const inserted = key();
sandbox.onPromptTabKey(inserted);
assert.equal(inserted.prevented, true);
assert.equal(prompt.value, 'go    ');
assert.equal(prompt.selectionStart, 6);
assert.equal(prompt.lastEvent, 'input');
assert.equal(prompt.rangeWrites, 1);

prompt.value = '    line\n    next';
prompt.selectionStart = 0;
prompt.selectionEnd = prompt.value.length;
const outdent = key({ shiftKey: true });
sandbox.onPromptTabKey(outdent);
assert.equal(outdent.prevented, true);
assert.equal(prompt.value, 'line\nnext');
assert.ok(prompt.value.indexOf('line') === 0);
assert.ok(prompt.value.indexOf('next') > 0);

for (const flag of ['ctrlKey', 'altKey', 'metaKey']) {
    prompt.value = 'stay';
    prompt.selectionStart = 4;
    const ev = key({ [flag]: true });
    sandbox.onPromptTabKey(ev);
    assert.equal(ev.prevented, false, flag);
    assert.equal(prompt.value, 'stay');
}

prompt.value = 'compose';
const composing = key({ isComposing: true });
sandbox.onPromptTabKey(composing);
assert.equal(composing.prevented, false);
assert.equal(prompt.value, 'compose');

const ime = key({ keyCode: 229 });
sandbox.onPromptTabKey(ime);
assert.equal(ime.prevented, false);

prompt.disabled = true;
const locked = key();
sandbox.onPromptTabKey(locked);
assert.equal(locked.prevented, false, 'a locked prompt still tabs away');
prompt.disabled = false;

prompt.readOnly = true;
const frozen = key();
sandbox.onPromptTabKey(frozen);
assert.equal(frozen.prevented, false);
prompt.readOnly = false;

const other = new Element('textarea');
other.id = 'note';
other.value = 'note';
other.selectionStart = 4;
other.selectionEnd = 4;
const elsewhere = key({ target: other });
sandbox.onPromptTabKey(elsewhere);
assert.equal(elsewhere.prevented, false);
assert.equal(other.value, 'note');

const enter = key({ key: 'Enter' });
sandbox.onPromptTabKey(enter);
assert.equal(enter.prevented, false);

console.log('prompttab.test.js OK');
