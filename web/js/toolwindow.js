// toolwindow.js — lazy tool cards. Large tool calls and outputs keep a
// bounded tail in the browser; the full event is fetched by its history id
// when the user asks for it. Needs core.js, rounds.js, blockwindow.js
// (utf8Bytes/safeDropIndex), and storage.js's toolDom map at runtime.
const TOOL_OUTPUT_MAX_CHARS = 98304;
const TOOL_OUTPUT_TAIL_CHARS = 65536;
const TOOL_CALL_MAX_CHARS = 65536;

function toolPaintShown(el, text) {
    if (typeof paintShown === 'function') { paintShown(el, text); return; }
    if (typeof fillCommented === 'function') { fillCommented(el, text); return; }
    el.textContent = text == null ? '' : String(text);
}
function toolBytes(text) {
    if (typeof utf8Bytes === 'function') return utf8Bytes(text);
    return String(text == null ? '' : text).length;
}
function toolTail(text, max) {
    const value = String(text == null ? '' : text);
    if (value.length <= max) return value;
    if (typeof safeDropIndex === 'function') return value.slice(safeDropIndex(value, value.length - max));
    return value.slice(value.length - max);
}
function toolItemIsPartial(item) {
    return !!(item && (item.partial || item.partialArguments));
}
function toolKind(item) {
    if (!item) return 'result';
    if (item.kind) return item.kind;
    if (item.partialArguments || item.arguments) return 'call';
    if (item.partialKind) return item.partialKind;
    return 'result';
}
function toolItemTotalBytes(item) {
    if (!item) return 0;
    if (item.totalBytes > 0) return item.totalBytes;
    if (item.partialArguments) return toolBytes(JSON.stringify(item.arguments || {}));
    return toolBytes(item.output);
}
// Live events already carry a history id (the server records before it
// emits). Keep a tail and let the full event load on demand. Unrecorded
// events have no id, so they stay complete rather than losing text.
function applyToolItemPartial(s, item, kind, fullText, hid) {
    if (!item || !hid || (s && s.keepFullBlocks)) return false;
    const text = fullText == null ? '' : String(fullText);
    if (kind === 'call') {
        if (text.length <= TOOL_CALL_MAX_CHARS) return false;
        item.arguments = {};
        item.argumentsTail = toolTail(text, 4096);
        item.partialArguments = true;
        item.totalBytes = toolBytes(text);
        item.base = 0;
        return true;
    }
    if (text.length <= TOOL_OUTPUT_MAX_CHARS) return false;
    item.output = toolTail(text, TOOL_OUTPUT_TAIL_CHARS);
    item.partial = true;
    item.partialKind = kind;
    item.totalBytes = toolBytes(text);
    item.base = item.totalBytes - toolBytes(item.output);
    return true;
}
function applyToolSummaryPartial(s, item, kind, ev) {
    if (!item || !ev || !ev.block_kind || (s && s.keepFullBlocks)) return false;
    if (ev.block_kind !== 'tool_call' && ev.block_kind !== 'tool_preview' && ev.block_kind !== 'tool_result') return false;
    if (kind === 'call') {
        item.arguments = ev.arguments || {};
        item.partialArguments = true;
        item.totalBytes = Number(ev.block_total) || 0;
        item.base = Number(ev.block_start) || 0;
        return true;
    }
    item.partial = true;
    item.partialKind = kind;
    item.totalBytes = Number(ev.block_total) || 0;
    item.base = Number(ev.block_start) || 0;
    return true;
}
function toolLazyHeading(item) {
    const hid = Number(item && item.hid) || 0;
    const kind = toolKind(item);
    if (kind === 'call') {
        const base = '▶ TOOL CALL → ' + (item.name || 'tool');
        return typeof withHid === 'function' ? withHid(base, hid) : base;
    }
    if (kind === 'preview') {
        const base = '▶ ' + (typeof originalPreviewLabel === 'function' ? originalPreviewLabel(item.name) : 'TOOL OUTPUT')
            + ' (before review, ' + (item.duration_ms || 0) + ' ms)';
        return typeof withHid === 'function' ? withHid(base, hid) : base;
    }
    const base = '▶ TOOL RESULT (' + (item.duration_ms || 0) + ' ms)';
    return typeof withHid === 'function' ? withHid(base, hid) : base;
}
function paintToolLazy(d, item, s, show, round) {
    const kind = toolKind(item);
    d.className = kind === 'call' ? 'tool'
        : kind === 'preview' ? 'tool tool-preview' : 'tool tool-result';
    const heading = toolLazyHeading(item);
    const total = toolItemTotalBytes(item);
    let text;
    if (kind === 'call') {
        text = heading + '\n… [arguments are ' + total + ' bytes — load full to view]';
    } else {
        const tail = item.output == null ? '' : String(item.output);
        text = heading + '\n' + show(tail);
        if (tail) text += '\n';
        text += '… [full output is ' + total + ' bytes — load full to view]';
    }
    toolPaintShown(d, text);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle-link tool-load-full';
    btn.textContent = 'load full';
    btn.onclick = () => {
        if (typeof loadFullToolItem === 'function') loadFullToolItem(s, round, item);
    };
    d.appendChild(btn);
}
function paintToolItem(d, item, s, show, opts) {
    if (!d || !item) return;
    opts = opts || {};
    if (toolItemIsPartial(item)) {
        paintToolLazy(d, item, s, show, opts.round);
        return;
    }
    const kind = toolKind(item);
    if (kind === 'call') {
        d.className = 'tool';
        const rawCallText = (typeof formatToolCallText === 'function')
            ? formatToolCallText(item.name, item.arguments)
            : ('▶ TOOL CALL → ' + item.name);
        const shownCall = typeof withHid === 'function' ? withHid(rawCallText, item.hid) : rawCallText;
        if (typeof paintShellView === 'function' && item.arguments && typeof item.arguments.command === 'string') {
            const pretty = typeof withHid === 'function'
                ? withHid(formatToolCallText(item.name, item.arguments, true), item.hid)
                : formatToolCallText(item.name, item.arguments, true);
            paintShellView(d, shownCall, pretty);
        } else {
            toolPaintShown(d, shownCall);
        }
        return;
    }
    if (kind === 'preview') {
        d.className = 'tool tool-preview';
        const heading = (typeof withHid === 'function' ? withHid : (t) => t)(
            '▶ ' + (typeof originalPreviewLabel === 'function' ? originalPreviewLabel(item.name) : 'TOOL OUTPUT')
                + ' (before review, ' + (item.duration_ms || 0) + ' ms)', item.hid);
        if (item.name === 'web_fetch' && typeof renderWebFetchPreview === 'function') {
            renderWebFetchPreview(d, show, item, heading);
        } else {
            toolPaintShown(d, heading + '\n' + show(item.output));
        }
        return;
    }
    d.className = 'tool tool-result';
    if (item.name === 'web_fetch' && typeof renderWebFetchResult === 'function') {
        renderWebFetchResult(d, show, item, opts.stderr || '');
    } else {
        const heading = (typeof withHid === 'function' ? withHid : (t) => t)(
            '▶ TOOL RESULT (' + (item.duration_ms || 0) + ' ms)', item.hid);
        toolPaintShown(d, heading + '\n' + show(item.output));
    }
}
function roundHasPartialTool(s, n) {
    const data = s && s.data && s.data.rounds && s.data.rounds[n];
    if (!data || data.evicted) return false;
    for (const key of ['toolCalls', 'toolPreviews', 'toolResults', 'evidence']) {
        const list = data[key] || [];
        for (const item of list) if (toolItemIsPartial(item)) return true;
    }
    return false;
}
async function loadFullToolItem(s, n, item) {
    if (!item || item.loadingFull) return;
    const hid = Number(item.hid) || 0;
    if (!hid) {
        if (typeof setStatus === 'function') setStatus('This tool block has no history id; it cannot be loaded on demand.');
        return;
    }
    item.loadingFull = true;
    const fields = typeof toolDomFields === 'function' ? toolDomFields(item) : {};
    const node = fields.node;
    if (node) node.style.opacity = '0.6';
    try {
        const res = await apiFetch('/history/events/' + encodeURIComponent(hid));
        if (!res.ok) throw new Error(await res.text() || ('HTTP ' + res.status));
        const doc = await res.json();
        const payload = (doc && doc.payload) || {};
        const kind = toolKind(item);
        if (!item.kind) item.kind = kind;
        if (kind === 'call') {
            item.arguments = payload.arguments || {};
            item.partialArguments = false;
            delete item.argumentsTail;
        } else {
            item.output = payload.output == null ? '' : String(payload.output);
            if (payload.duration_ms != null) item.duration_ms = payload.duration_ms;
            if (payload.exit_code != null) item.exit_code = payload.exit_code;
            if (payload.provisional != null) item.provisional = !!payload.provisional;
            item.partial = false;
            delete item.partialKind;
        }
        if (kind !== 'call') item.partialArguments = false;
        else item.partial = false;
        item.totalBytes = 0;
        item.base = 0;
        item.loadedOnDemand = true;
        if (node) {
            node.style.opacity = '';
            node.textContent = '';
            const show = text => (typeof displaySessionText === 'function' ? displaySessionText(s, text) : (text == null ? '' : String(text)));
            const opts = { round: n };
            if (kind === 'result' && item.name === 'web_fetch') {
                const data = roundData(s, n);
                const list = (data.toolResults || []).filter(entry => entry && entry.name === 'web_fetch');
                const index = list.indexOf(item);
                opts.stderr = typeof webFetchStderrAt === 'function' ? webFetchStderrAt(data.toolPreviews, Math.max(0, index)) : '';
            }
            paintToolItem(node, item, s, show, opts);
        }
    } catch (e) {
        if (node) node.style.opacity = '';
        if (typeof setStatus === 'function') setStatus('Could not load the full tool block: ' + (e && e.message ? e.message : e));
    } finally {
        item.loadingFull = false;
    }
}
function materializeShellRaw(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const nodes = root.querySelectorAll('.shell-raw');
    for (const node of nodes) {
        const parent = node.parentNode;
        if (parent && typeof parent._shellRawText === 'string' && !node.textContent) {
            if (typeof fillCommented === 'function') fillCommented(node, parent._shellRawText);
            else node.textContent = parent._shellRawText;
            parent._shellRawText = '';
        }
    }
}