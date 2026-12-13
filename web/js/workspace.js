// workspace.js — the "work" pane: a listing of the workspace directory.
// One surface, two affordances: the lines are plain text, so several
// names can be dragged over with the mouse and copied for a prompt; and a
// plain click on one name (or the root path under the heading) copies
// that absolute OS path — directories and the root carry a trailing
// slash, ready for a filename to follow. The confirmation is a static
// element opposite the title; it is never inserted or removed, so the
// tree does not jump. The listing comes from GET /workspace (capped
// server-side) and refreshes when it is stale. Needs core.js (apiFetch,
// setStatus, writeOsClipboard) and tabs.js (deactivatePanes, showSession,
// renderTabBar).
let workActive = false;

// The last listing and when it arrived. Opening the pane refetches a
// stale copy, so a run that wrote files is reflected the next time the
// pane is opened; the refresh button forces it.
let workListing = null;
let workFetchedAt = 0;
let workBusy = false;
let workCopyTimer = null;
const WORK_STALE_MS = 30000;

// Display order: files or directories first, tree-wide. Remembered per
// browser; the header pill flips it.
let workOrder = 'files';
const WORK_ORDER_KEY = 'harness.work.order';

// Directories the person has collapsed, by workspace-relative path.
// Right-click toggles; a refresh re-renders but keeps the set.
const collapsedWorkDirs = new Set();
// Every directory with children seen in the current workspace. The first
// listing starts fully condensed; after that only newly appearing
// directories start condensed, so a refresh never undoes a manual expand.
const knownWorkDirs = new Set();
// The work pane edits the same workspace setting as config. Keep an
// unsaved edit from being overwritten by a background listing refresh.
let workRootDirty = false;
let workRootSaved = '';
let workRootSaving = false;

function loadWorkOrder() {
    try {
        if (typeof localStorage === 'undefined' || !localStorage.getItem) return 'files';
        const stored = localStorage.getItem(WORK_ORDER_KEY);
        if (stored === 'files' || stored === 'dirs') return stored;
    } catch (e) {}
    return 'files';
}
workOrder = loadWorkOrder();

function showWork() {
    if (typeof deactivatePanes === 'function') deactivatePanes();
    workActive = true;
    document.getElementById('output').style.display = 'none';
    document.getElementById('workView').style.display = '';
    setStatus('');
    renderTabBar();
    ensureWorkSkeleton();
    // Stale-based: toggling the pane in and out does not re-read an
    // unchanged tree; the refresh button is the explicit re-read.
    maybeRefreshWork(false);
}

// Leaving the pane lands back on the active session, like history's back.
function closeWork() {
    if (typeof activeSid !== 'undefined' && typeof getSession === 'function'
        && activeSid && getSession(activeSid)) {
        showSession(activeSid);
    } else {
        workActive = false;
        document.getElementById('workView').style.display = 'none';
    }
}

// The pane is built once, then only the tree is refilled. Nothing here
// is model-controlled, so the names are set through textContent and the
// paths ride a data attribute, never markup. The large title is the top
// boundary of the box, level with every other pane's title.
function ensureWorkSkeleton() {
    const view = document.getElementById('workView');
    if (!view || view.getAttribute('data-built') === '1') return;
    view.setAttribute('data-built', '1');
    // The title and the copy flash share one row. The flash is created
    // once and only toggles visibility, so a click cannot push the tree.
    const titleRow = document.createElement('div');
    titleRow.className = 'work-title-row';
    const title = document.createElement('h2');
    title.className = 'pane-title';
    title.textContent = 'Workspace';
    titleRow.appendChild(title);
    const copyNote = document.createElement('span');
    copyNote.id = 'workCopyNote';
    copyNote.className = 'work-copy-note';
    copyNote.setAttribute('aria-live', 'polite');
    copyNote.setAttribute('aria-hidden', 'true');
    copyNote.style.visibility = 'hidden';
    titleRow.appendChild(copyNote);
    view.appendChild(titleRow);
    const headRow = document.createElement('div');
    headRow.className = 'work-head-row';
    // The workspace is editable here as well as in config. Both inputs
    // post the same /role payload, so the saved path, the work listing,
    // and the next run's system prompt stay in step.
    const rootInput = document.createElement('input');
    rootInput.type = 'text';
    rootInput.id = 'workRoot';
    rootInput.className = 'workspace-path work-root-input';
    rootInput.spellcheck = false;
    rootInput.title = 'Workspace directory. Save to list this directory and name it in the system prompt. Relative tool paths and shell commands start here.';
    rootInput.oninput = () => { workRootDirty = true; };
    rootInput.onchange = () => saveWorkWorkspace();
    rootInput.onkeydown = (event) => {
        if (!event || event.key !== 'Enter') return;
        if (event.preventDefault) event.preventDefault();
        saveWorkWorkspace();
    };
    headRow.appendChild(rootInput);
    const save = document.createElement('button');
    save.className = 'copy-btn';
    save.type = 'button';
    save.id = 'workSaveBtn';
    save.textContent = 'save';
    save.title = 'Save this workspace directory for the next run';
    save.onclick = () => saveWorkWorkspace();
    const reset = document.createElement('button');
    reset.className = 'copy-btn';
    reset.type = 'button';
    reset.id = 'workRootResetBtn';
    reset.textContent = 'Harness root';
    reset.title = 'Set the workspace back to the harness launch directory';
    reset.onclick = () => resetWorkWorkspace();
    const refresh = document.createElement('button');
    refresh.className = 'copy-btn';
    refresh.type = 'button';
    refresh.textContent = 'refresh';
    refresh.title = 'Re-read the directory now';
    refresh.onclick = () => maybeRefreshWork(true);
    const orderBtn = document.createElement('button');
    orderBtn.className = 'copy-btn';
    orderBtn.type = 'button';
    orderBtn.id = 'workOrderBtn';
    orderBtn.title = 'Toggle whether files or subdirectories list first at every level.';
    orderBtn.onclick = () => toggleWorkOrder();
    const actions = document.createElement('span');
    actions.className = 'round-actions';
    actions.appendChild(save);
    actions.appendChild(reset);
    actions.appendChild(refresh);
    actions.appendChild(orderBtn);
    headRow.appendChild(actions);
    view.appendChild(headRow);
    syncWorkRootFromConfig(false);
    const note = document.createElement('p');
    note.id = 'workNote';
    note.className = 'hint';
    view.appendChild(note);
    const tree = document.createElement('pre');
    tree.id = 'workTree';
    view.appendChild(tree);
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Directories start condensed. Left-click to copy the full path; right-click to expand or condense a subdirectory.';
    view.appendChild(hint);
    if (typeof tree.addEventListener === 'function') {
        tree.addEventListener('click', onWorkTreeClick);
        // Right-click never reaches the copy path: it folds or unfolds
        // the directory under the pointer. The browser menu is replaced.
        tree.addEventListener('contextmenu', onWorkTreeContextMenu);
    }
}

function configuredWorkPath() {
    const c = typeof cachedConfig !== 'undefined' && cachedConfig ? cachedConfig : {};
    if (c.workspace_env) return String(c.workspace_env);
    if (c.workspace_dir) return String(c.workspace_dir);
    return workListing && workListing.root ? String(workListing.root) : '';
}

// Keep the editable root in step with config. A save forces this so the
// normalized path the server returns replaces what was typed.
function syncWorkRootFromConfig(force) {
    const input = document.getElementById('workRoot');
    if (!input) return;
    if (workRootDirty && !force) return;
    const value = configuredWorkPath();
    if (value || force) input.value = value;
    workRootSaved = input.value;
    workRootDirty = false;
}

async function saveWorkWorkspace() {
    const input = document.getElementById('workRoot');
    if (!input) return false;
    if (workRootSaving) return false;
    if (!workRootDirty && input.value === workRootSaved) return true;
    workRootDirty = true;
    if (typeof postWorkspaceFrom !== 'function') return false;
    workRootSaving = true;
    try {
        const ok = await postWorkspaceFrom(input.value);
        if (ok) {
            workRootSaved = input.value;
            workRootDirty = false;
            syncWorkRootFromConfig(true);
        }
        return ok;
    } finally {
        workRootSaving = false;
    }
}

function resetWorkWorkspace() {
    const input = document.getElementById('workRoot');
    if (!input) return;
    const c = typeof cachedConfig !== 'undefined' && cachedConfig ? cachedConfig : {};
    input.value = c.workspace_dir ? String(c.workspace_dir) : '';
    workRootDirty = true;
    saveWorkWorkspace();
}

// `force` skips the staleness check; the plain call is what opening the
// pane uses, so an unchanged tree is not re-read every visit.
async function maybeRefreshWork(force) {
    const note = document.getElementById('workNote');
    if (workBusy) return;
    const stale = !workListing
        || (typeof Date === 'function' && Date.now() - workFetchedAt > WORK_STALE_MS);
    if (!force && !stale) return;
    workBusy = true;
    if (note) note.textContent = 'loading…';
    try {
        const res = await apiFetch('/workspace');
        if (!res.ok) throw new Error(await res.text() || ('HTTP ' + res.status));
        workListing = await res.json();
        workFetchedAt = typeof Date === 'function' ? Date.now() : 0;
        renderWorkListing(workListing);
    } catch (e) {
        if (note) note.textContent = 'The workspace listing failed: ' + String((e && e.message) || e);
    } finally {
        workBusy = false;
    }
}

function invalidateWorkListing() {
    workListing = null;
    workFetchedAt = 0;
    collapsedWorkDirs.clear();
    knownWorkDirs.clear();
    if (workActive) maybeRefreshWork(true);
}

function renderWorkListing(listing) {
    const note = document.getElementById('workNote');
    const tree = document.getElementById('workTree');
    if (!tree || !listing) return;
    syncWorkRootFromConfig(false);
    if (typeof tree.replaceChildren === 'function') tree.replaceChildren();
    else tree.textContent = '';
    if (listing.error) {
        if (note) note.textContent = String(listing.error);
        const orderBtn = document.getElementById('workOrderBtn');
        if (orderBtn) orderBtn.textContent = workOrder === 'dirs' ? 'dirs first' : 'files first';
        return;
    }
    const entries = Array.isArray(listing.entries) ? listing.entries : [];
    // First render of a workspace starts fully condensed. After that the
    // person's own expand/collapse choices are preserved across refreshes.
    rememberWorkDirectories(entries, '');
    appendWorkEntries(tree, entries, '', 0);
    if (listing.truncated) {
        const cap = document.createElement('span');
        cap.className = 'work-cap';
        cap.textContent = '… (listing capped: open the directory for more)';
        tree.appendChild(cap);
    }
    if (note) {
        note.textContent = entries.length ? '' : 'The workspace directory is empty (or nothing readable is in it).';
    }
    const orderBtn = document.getElementById('workOrderBtn');
    if (orderBtn) orderBtn.textContent = workOrder === 'dirs' ? 'dirs first' : 'files first';
}

// Files or directories first, tree-wide, alphabetical within each group.
function orderedWorkEntries(entries) {
    const filesFirst = workOrder !== 'dirs';
    return entries.slice().sort((a, b) => {
        const aDir = !!(a && a.dir);
        const bDir = !!(b && b.dir);
        if (aDir !== bDir) {
            if (filesFirst) return aDir ? 1 : -1;
            return aDir ? -1 : 1;
        }
        const aName = String((a && a.name) || '').toLowerCase();
        const bName = String((b && b.name) || '').toLowerCase();
        return aName < bName ? -1 : aName > bName ? 1 : 0;
    });
}

function rememberWorkDirectories(entries, prefix) {
    for (const entry of entries || []) {
        if (!entry || !entry.dir) continue;
        const name = String(entry.name || '');
        if (!name) continue;
        const path = prefix + name + '/';
        const children = Array.isArray(entry.children) ? entry.children : [];
        if (children.length) {
            if (!knownWorkDirs.has(path)) {
                knownWorkDirs.add(path);
                collapsedWorkDirs.add(path);
            }
            rememberWorkDirectories(children, path);
        }
    }
}

function appendWorkEntries(parent, entries, prefix, depth) {
    for (const entry of orderedWorkEntries(entries)) {
        const name = String((entry && entry.name) || '');
        if (!name) continue;
        // Directories carry their trailing slash in the copied path, so a
        // pasted directory is ready for a filename to follow it. `prefix`
        // always ends with a slash (children only exist under directories).
        const path = prefix + name + (entry.dir ? '/' : '');
        const hasChildren = !!entry.dir && Array.isArray(entry.children) && entry.children.length > 0;
        const line = document.createElement('span');
        line.className = 'work-entry' + (entry.dir ? ' work-dir' : '');
        line.setAttribute('data-path', path);
        if (entry.dir) line.setAttribute('data-has-children', hasChildren ? '1' : '0');
        // The hover note names the current state, so a collapsed
        // directory is not mistaken for an empty one.
        if (hasChildren) {
            line.title = collapsedWorkDirs.has(path) ? 'right-click to expand' : 'right-click to collapse';
        }
        line.textContent = '  '.repeat(depth) + name + (entry.dir ? '/' : '');
        parent.appendChild(line);
        parent.appendChild(document.createTextNode('\n'));
        if (hasChildren && !collapsedWorkDirs.has(path)) {
            appendWorkEntries(parent, entry.children, path, depth + 1);
        }
    }
}

function toggleWorkOrder() {
    workOrder = workOrder === 'dirs' ? 'files' : 'dirs';
    try {
        if (typeof localStorage !== 'undefined' && localStorage.setItem) {
            localStorage.setItem(WORK_ORDER_KEY, workOrder);
        }
    } catch (e) {}
    renderWorkListing(workListing);
}

// Right-click on a directory folds or unfolds it. The browser context
// menu is replaced on the tree only; left-click still copies the path.
function onWorkTreeContextMenu(event) {
    const target = event && event.target;
    if (!target || typeof target.getAttribute !== 'function') return;
    if (String(target.getAttribute('data-has-children') || '') !== '1') return;
    const path = String(target.getAttribute('data-path') || '');
    if (!path) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (collapsedWorkDirs.has(path)) collapsedWorkDirs.delete(path);
    else collapsedWorkDirs.add(path);
    renderWorkListing(workListing);
}

// The absolute workspace path with its trailing separator: a pasted
// root is ready for a filename the same way a pasted directory is. A
// Windows root keeps backslashes; everything else uses `/`.
function workRootPath() {
    const root = workListing && workListing.root ? String(workListing.root) : '';
    if (!root) return '';
    if (/[\\/]$/.test(root)) return root;
    return root + (root.includes('\\') && !root.includes('/') ? '\\' : '/');
}

// Tree rows store a workspace-relative path so collapse keys stay stable.
// The clipboard and the flash use the absolute OS path, so a paste tells
// the model exactly where the file or directory is.
function absoluteWorkPath(path) {
    const text = String(path || '');
    if (!text) return '';
    if (text.startsWith('/') || text.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(text)) return text;
    const root = workRootPath();
    if (!root) return text;
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    return root + text.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep);
}

// One copy path for every clickable element in the pane. A drag that
// selected text is not a click: the selection is the person's own copy,
// so it is left alone.
function copyWorkPath(path) {
    const full = absoluteWorkPath(path);
    if (!full) return;
    let selected = '';
    try {
        if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
            selected = String(window.getSelection().toString());
        }
    } catch (e) {}
    if (selected && selected.trim()) return;
    if (typeof writeOsClipboard !== 'function') return;
    writeOsClipboard(full).then(ok => flashWorkNote(
        ok ? ('copied: ' + full) : ('copy failed: ' + full)
    ));
}

function onWorkTreeClick(event) {
    const target = event && event.target;
    if (!target || typeof target.getAttribute !== 'function') return;
    copyWorkPath(String(target.getAttribute('data-path') || ''));
}

// The flash is the static element opposite the title. Visibility flips;
// the node stays, so the listing cannot shift when the message appears.
function flashWorkNote(text) {
    const note = document.getElementById('workCopyNote');
    if (!note) return;
    const label = String(text || '');
    note.title = label;
    note.setAttribute('data-full', label);
    note.setAttribute('aria-hidden', 'false');
    note.style.visibility = 'visible';
    if (note.classList && typeof note.classList.add === 'function') note.classList.add('is-visible');
    fitWorkCopyNote(note, label);
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
            if (note.getAttribute('data-full') !== label) return;
            if (note.style.visibility === 'hidden') return;
            fitWorkCopyNote(note, label);
        });
    }
    if (workCopyTimer && typeof clearTimeout === 'function') clearTimeout(workCopyTimer);
    workCopyTimer = typeof setTimeout === 'function'
        ? setTimeout(() => {
            note.style.visibility = 'hidden';
            if (note.classList && typeof note.classList.remove === 'function') note.classList.remove('is-visible');
            note.setAttribute('aria-hidden', 'true');
            workCopyTimer = null;
        }, 1500)
        : null;
}

// On-screen label only. A line that fits is unchanged. A line that does
// not keeps the `copied: ` / `copy failed: ` prefix and replaces the head
// of the path with `...`, so the filename stays visible:
// `copied: ...rest/of/path.txt`. `maxLen` is a character budget.
function cropCopiedLabel(full, maxLen) {
    const text = String(full || '');
    const limit = Number(maxLen) || 0;
    if (limit < 1 || text.length <= limit) return text;
    const match = /^(copied: |copy failed: )([\s\S]*)$/.exec(text);
    const prefix = match ? match[1] : '';
    const path = match ? match[2] : text;
    const mark = '...';
    const room = limit - prefix.length - mark.length;
    if (room >= 1) return prefix + mark + path.slice(path.length - room);
    if (limit <= mark.length) return mark.slice(0, limit);
    return mark + text.slice(text.length - (limit - mark.length));
}

// Crop only when the static flash actually overflows. No layout (a test
// DOM, or a pane that is not shown) leaves the full label in place.
function fitWorkCopyNote(note, full) {
    if (!note) return;
    const text = String(full || '');
    note.textContent = text;
    const limit = Number(note.clientWidth) || 0;
    const scroll = Number(note.scrollWidth) || 0;
    if (!limit || !scroll || scroll <= limit) return;
    let lo = 1;
    let hi = text.length - 1;
    let best = cropCopiedLabel(text, 1);
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = cropCopiedLabel(text, mid);
        note.textContent = candidate;
        const width = Number(note.scrollWidth) || 0;
        if (width && width <= limit) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    note.textContent = best;
}
