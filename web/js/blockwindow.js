// blockwindow.js — bounded browser residency for long text blocks.
// The server keeps the live stream (and history keeps completed blocks);
// the page holds a tail and loads earlier ranges on demand. Needs core.js
// (apiFetch/displaySessionText), rounds.js, and scroll.js (fullSession).
// Loaded after scroll.js.
const BLOCK_TAIL_CHARS = 262144;
const BLOCK_MAX_CHARS = 393216;
const BLOCK_FETCH_BYTES = 262144;

function blockState(s, n, kind, create) {
    if (!s || !s.data) return null;
    let data = s.data.rounds && s.data.rounds[n];
    if (!data) {
        if (!create) return null;
        data = roundData(s, n);
    }
    if (!data.blocks) {
        if (!create) return null;
        data.blocks = {};
    }
    const key = kind === 'content' ? 'content' : 'thinking';
    if (!data.blocks[key]) {
        if (!create) return null;
        data.blocks[key] = {
            base: 0,          // byte offset of the loaded text
            total: 0,         // bytes seen so far
            partial: false,   // the loaded text starts after byte 0
            complete: false,
            hid: 0,
            expanded: false,  // user asked for earlier text; stop trimming
            loading: false,
        };
    }
    return data.blocks[key];
}
function applyBlockWindowMetadata(s, n, kind, ev) {
    if (!ev || ev.block_start == null || typeof blockState !== 'function') return;
    const state = blockState(s, n, kind, true);
    if (!state) return;
    state.base = Number(ev.block_start) || 0;
    state.total = Number(ev.block_total) || state.base;
    state.partial = state.base > 0;
    state.complete = ev.block_complete !== false;
    if (ev.hid) state.hid = Number(ev.hid);
    state.expanded = false;
    state.loading = false;
    syncBlockMore(s, n, kind);
}
function blockIsPartial(s, n, kind) {
    if (!s || !s.data || !s.data.rounds) return false;
    const data = s.data.rounds[n];
    if (!data || data.evicted || !data.blocks) return false;
    const key = kind === 'content' ? 'content' : 'thinking';
    return !!(data.blocks[key] && data.blocks[key].partial);
}
function roundHasPartialBlock(s, n) {
    return blockIsPartial(s, n, 'thinking') || blockIsPartial(s, n, 'content');
}
function sessionHasPartialBlocks(s) {
    if (!s || !s.data || !s.data.rounds) return false;
    for (const n of s.data.order || []) {
        if (roundHasPartialBlock(s, n)) return true;
        if (typeof roundHasPartialTool === 'function' && roundHasPartialTool(s, n)) return true;
    }
    return false;
}
function utf8Bytes(text) {
    const value = String(text == null ? '' : text);
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length) {
            const next = value.charCodeAt(i + 1);
            if (next >= 0xDC00 && next <= 0xDFFF) { bytes += 4; i += 1; continue; }
            bytes += 3;
        } else bytes += 3;
    }
    return bytes;
}
function dropUtf8Prefix(text, bytes) {
    const value = String(text == null ? '' : text);
    let used = 0;
    let index = 0;
    while (index < value.length && used < bytes) {
        const code = value.charCodeAt(index);
        let width = 1;
        if (code < 0x80) width = 1;
        else if (code < 0x800) width = 2;
        else if (code >= 0xD800 && code <= 0xDBFF && index + 1 < value.length) {
            const next = value.charCodeAt(index + 1);
            width = next >= 0xDC00 && next <= 0xDFFF ? 4 : 3;
        } else width = 3;
        if (used + width > bytes) break;
        used += width;
        index += width === 4 ? 2 : 1;
    }
    return value.slice(index);
}
function safeDropIndex(text, drop) {
    if (drop <= 0) return 0;
    if (drop >= text.length) return text.length;
    const a = text.charCodeAt(drop - 1);
    const b = text.charCodeAt(drop);
    if (a >= 0xD800 && a <= 0xDBFF && b >= 0xDC00 && b <= 0xDFFF) return drop + 1;
    return drop;
}
function blockMoreButton(s, n, kind) {
    const ref = s && s.nodes && s.nodes.rounds && s.nodes.rounds.get(n);
    if (!ref) return null;
    const key = kind === 'content' ? 'contentMore' : 'thinkingMore';
    if (ref[key]) return ref[key];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle-link stream-load-earlier';
    btn.textContent = 'load earlier ' + kind;
    btn.style.display = 'none';
    btn.onclick = () => {
        if (typeof loadEarlierBlock === 'function') loadEarlierBlock(s, n, kind);
    };
    if (kind === 'content') {
        if (ref.contentEl && ref.contentEl.parentNode) ref.body.insertBefore(btn, ref.contentEl);
        else ref.body.appendChild(btn);
    } else {
        const head = ref.det && ref.det.firstChild;
        if (head && typeof head.appendChild === 'function') head.appendChild(btn);
        else ref.body.appendChild(btn);
    }
    ref[key] = btn;
    return btn;
}
function syncRenderOnDemand(s, n) {
    const ref = s && s.nodes && s.nodes.rounds && s.nodes.rounds.get(n);
    if (!ref || !ref.viewToggle) return;
    const state = blockState(s, n, 'content', false);
    const partial = !!(state && state.partial);
    if (!partial && !ref.renderOnDemand) return;
    ref.renderOnDemand = true;
    ref.viewToggle.style.display = '';
    ref.viewToggle.disabled = !!ref.renderLoading;
    if (ref.renderLoaded) return;
    ref.viewToggle.textContent = ref.renderLoading ? 'loading rendered…' : 'view rendered';
    ref.contentEl.style.display = '';
    ref.renderedEl.style.display = 'none';
    ref.showingRendered = false;
}
function syncBlockMore(s, n, kind) {
    const ref = s && s.nodes && s.nodes.rounds && s.nodes.rounds.get(n);
    if (!ref) return;
    if (kind === 'content' && typeof syncRenderOnDemand === 'function') syncRenderOnDemand(s, n);
    const key = kind === 'content' ? 'contentMore' : 'thinkingMore';
    const state = blockState(s, n, kind, false);
    const show = !!(state && state.partial && state.base > 0);
    if (!show && !ref[key]) return;
    const btn = blockMoreButton(s, n, kind);
    if (!btn) return;
    btn.style.display = show ? '' : 'none';
    const loading = !!(state && state.loading);
    btn.disabled = loading;
    btn.textContent = loading ? 'loading…' : ('load earlier ' + kind);
}
function appendLiveBlockText(s, n, kind, text) {
    const data = roundData(s, n);
    const state = blockState(s, n, kind, true);
    const value = text == null ? '' : String(text);
    data[kind] += value;
    state.total += utf8Bytes(value);
    if (state.expanded || !s.runId || data[kind].length <= BLOCK_MAX_CHARS) return;
    const drop = safeDropIndex(data[kind], data[kind].length - BLOCK_TAIL_CHARS);
    if (drop <= 0) return;
    const dropped = data[kind].slice(0, drop);
    data[kind] = data[kind].slice(drop);
    state.base += utf8Bytes(dropped);
    state.partial = true;
    syncBlockMore(s, n, kind);
}
function trimStreamBlockDom(s, n, kind) {
    const ref = s && s.nodes && s.nodes.rounds && s.nodes.rounds.get(n);
    const state = blockState(s, n, kind, false);
    if (!ref || !state || !state.partial || state.expanded) return;
    const paint = ref.streamPaint && ref.streamPaint[kind === 'content' ? 'content' : 'thinking'];
    if (!paint || !paint.node) return;
    const text = String(paint.node.textContent || '');
    if (text.length <= BLOCK_MAX_CHARS) return;
    const drop = safeDropIndex(text, text.length - BLOCK_TAIL_CHARS);
    paint.node.textContent = text.slice(drop);
    syncBlockMore(s, n, kind);
}
async function loadEarlierBlock(s, n, kind) {
    const data = s && s.data && s.data.rounds && s.data.rounds[n];
    const state = blockState(s, n, kind, false);
    if (!data || !state || state.loading || state.base <= 0 || !s.runId) return;
    const btn = blockMoreButton(s, n, kind);
    state.loading = true;
    if (btn) { btn.disabled = true; btn.textContent = 'loading…'; }
    try {
        if (typeof flushStreamPaint === 'function') flushStreamPaint(s, n, kind, false);
        const before = state.base;
        const url = '/history/' + encodeURIComponent(s.runId) + '/block?round=' + encodeURIComponent(n)
            + '&kind=' + encodeURIComponent(kind) + '&before=' + encodeURIComponent(before)
            + '&limit=' + BLOCK_FETCH_BYTES;
        const res = await apiFetch(url);
        if (!res.ok) throw new Error(await res.text() || ('HTTP ' + res.status));
        const doc = await res.json();
        const text = typeof doc.text === 'string' ? doc.text : '';
        if (!(doc.end >= before)) throw new Error('The block range did not reach the loaded tail.');
        state.base = Number(doc.start) || 0;
        state.total = Number(doc.total) || state.total;
        state.complete = !!doc.complete;
        if (doc.hid) state.hid = Number(doc.hid);
        state.partial = state.base > 0;
        state.expanded = true;
        const end = Number(doc.end) || 0;
        const overlap = Math.max(0, end - before);
        const tail = overlap ? dropUtf8Prefix(data[kind] || '', overlap) : (data[kind] || '');
        data[kind] = text + tail;
        // Keep a partial tag in the carry buffer: the DOM gets everything
        // before it, and the next delta completes the tag normally.
        const ref = s.nodes.rounds.get(n);
        const paint = ref && ref.streamPaint && ref.streamPaint[kind === 'content' ? 'content' : 'thinking'];
        const carry = paint ? paint.carry : '';
        const shown = carry && data[kind].length >= carry.length
            ? data[kind].slice(0, data[kind].length - carry.length)
            : data[kind];
        const el = kind === 'content' ? ref.contentEl : ref.thinkingBody;
        if (typeof paintPlain === 'function') paintPlain(el, displaySessionText(s, shown));
        else el.textContent = displaySessionText(s, shown);
        if (paint) {
            paint.pending = '';
            paint.carry = carry;
            paint.node = null;
        }
        syncBlockMore(s, n, kind);
    } catch (e) {
        if (typeof setStatus === 'function') setStatus('Could not load earlier ' + kind + ': ' + (e && e.message ? e.message : e));
    } finally {
        state.loading = false;
        if (btn) {
            btn.disabled = false;
            btn.textContent = 'load earlier ' + kind;
        }
        syncBlockMore(s, n, kind);
    }
}
async function fetchFullBlock(s, n, kind) {
    if (!s || !s.runId) return null;
    let offset = 0;
    let text = '';
    let target = null;
    let total = 0;
    let hid = 0;
    let complete = false;
    for (;;) {
        const url = '/history/' + encodeURIComponent(s.runId) + '/block?round=' + encodeURIComponent(n)
            + '&kind=' + encodeURIComponent(kind) + '&offset=' + offset + '&limit=' + BLOCK_FETCH_BYTES;
        const res = await apiFetch(url);
        if (!res.ok) throw new Error(await res.text() || ('HTTP ' + res.status));
        const doc = await res.json();
        text += typeof doc.text === 'string' ? doc.text : '';
        total = Number(doc.total) || total;
        if (target === null) target = total;
        if (doc.hid) hid = Number(doc.hid);
        complete = !!doc.complete;
        const next = Number(doc.end) || 0;
        if (next <= offset || next >= target) break;
        offset = next;
    }
    return { text, total, hid, complete };
}
function copyResponseText(s, n, button, body) {
    const copy = text => {
        if (typeof copyText === 'function') copyText(text, button);
    };
    if (typeof blockIsPartial === 'function' && blockIsPartial(s, n, 'content') && typeof fetchFullBlock === 'function') {
        fetchFullBlock(s, n, 'content')
            .then(full => copy(full && typeof displaySessionText === 'function' ? displaySessionText(s, full.text) : (full ? full.text : '')))
            .catch(err => {
                if (typeof setStatus === 'function') setStatus('Could not load the full response: ' + (err && err.message ? err.message : err));
            });
        return;
    }
    if (typeof flushRoundStreamPaints === 'function') flushRoundStreamPaints(s.id, n, true);
    copy(body ? rawBodyText({ body: body }) : '');
}
function copyRoundText(s, n, button) {
    const copyFrom = source => {
        if (source === s) {
            if (typeof flushRoundStreamPaints === 'function') flushRoundStreamPaints(s.id, n, true);
            copyText(rawBodyText({ body: s.nodes.rounds.get(n).body }), button);
            return;
        }
        const temp = {
            id: 'copy-' + s.id + '-' + n,
            data: { rounds: {}, order: [n], totals: { prompt: 0, completion: 0 } },
            nodes: { container: document.createElement('div'), rounds: new Map() },
            scroll: { engaged: false, silent: true, follow: false, heights: {}, maxRound: 0 },
            historyView: !!s.historyView,
            commentTag: s.commentTag || '',
        };
        const round = source && source.data && source.data.rounds && source.data.rounds[n];
        if (!round) { copyText('', button); return; }
        temp.data.rounds[n] = Object.assign({}, round);
        if (typeof mountRoundFromData === 'function') mountRoundFromData(temp, n);
        const ref = temp.nodes.rounds.get(n);
        copyText(ref ? rawBodyText(ref) : '', button);
    };
    const partial = roundHasPartialBlock(s, n)
        || (typeof roundHasPartialTool === 'function' && roundHasPartialTool(s, n));
    if (partial && typeof fullSession === 'function') {
        Promise.resolve(fullSession(s)).then(copyFrom).catch(err => {
            if (typeof setStatus === 'function') setStatus('Could not load the full round: ' + (err && err.message ? err.message : err));
        });
        return;
    }
    copyFrom(s);
}