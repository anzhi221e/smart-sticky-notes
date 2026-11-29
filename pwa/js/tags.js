import { fetchTagRows, fetchNotesInTagTree, rewriteNotesForTags, softDeleteNote, readConfig, writeConfig } from './db.js';
import { renderNoteBubble } from './notes.js';
import { showToast, navigateTo, getTagColor, getPalette } from './ui.js';
import {
    buildTagTree, visibleTreeNodes, normalizeTagPath, tagParent, isTagInTree,
    renameTagInText, removeTagFromText, remapTagColors, remapPinnedTags, dropTagSettings,
    movedTagPath, collapseNestedSelection,
} from './tag-tree.js';

const ALL_SCOPE = '__all__';
const SCOPE_KEY = 'ssn-tag-scope';
const COLLAPSED_KEY = 'ssn-tag-collapsed';

const PIN_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" style="width:14px;height:14px;display:inline-block;vertical-align:-2px;"><path d="M16,12V4H17V2H7V4H8V12L6,14V16H11.2V22H12.8V16H18V14L16,12Z"/></svg>';
const CHEVRON_DOWN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
const CHEVRON_RIGHT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 6 15 12 9 18"/></svg>';

function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- Shared state: scope (which workspace's tags) and collapsed tree nodes ---

export function getTagScope() {
    return localStorage.getItem(SCOPE_KEY) || ALL_SCOPE;
}

function setTagScope(scope) {
    localStorage.setItem(SCOPE_KEY, scope || ALL_SCOPE);
}

function scopeWorkspace() {
    const scope = getTagScope();
    return scope === ALL_SCOPE ? null : scope;
}

function getCollapsed() {
    try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')); } catch { return new Set(); }
}

function toggleCollapsed(tag) {
    const set = getCollapsed();
    if (set.has(tag)) set.delete(tag); else set.add(tag);
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set]));
}

async function loadTagSettings() {
    const cfg = await readConfig().catch(() => ({}));
    let colors = {}, pinned = [];
    try { colors = JSON.parse(cfg.tag_colors || '{}'); } catch { /* keep default */ }
    try { pinned = JSON.parse(cfg.pinned_tags || '[]'); } catch { /* keep default */ }
    return { colors, pinned };
}

async function saveTagSettings(colors, pinned) {
    await writeConfig('tag_colors', JSON.stringify(colors));
    await writeConfig('pinned_tags', JSON.stringify(pinned));
    window._tagColorCache = colors;
}

// --- History ---

function replaceTagHistoryState(tagsView, extra = {}) {
    history.replaceState({
        ...history.state,
        ssnNavigation: true,
        screen: 'tags',
        tagsView,
        ...extra,
    }, '');
}

function pushTagHistoryState(tagsView, extra = {}) {
    history.pushState({
        ...history.state,
        ssnNavigation: true,
        screen: 'tags',
        tagsView,
        ...extra,
    }, '');
}

// --- Tag manager page ---

let _mode = 'card';
let _selecting = false;
const _selected = new Set();

export async function showTagsView({ historyMode = 'auto' } = {}) {
    if (historyMode !== 'none') {
        navigateTo('tags');
        replaceTagHistoryState('list', { tag: null, ascending: false });
    }
    const content = document.getElementById('tags-content');
    if (!content) return;

    let rows;
    try { rows = await fetchTagRows(scopeWorkspace(), { withText: true }); } catch { rows = []; }
    const { colors, pinned } = await loadTagSettings();
    const nodes = buildTagTree(rows.map(r => r.tags || []), { pinned });
    const known = new Set(nodes.map(n => n.tag));
    [..._selected].forEach(t => { if (!known.has(t)) _selected.delete(t); });

    content.innerHTML = `
        <div class="workspace-filter tag-scope-filter"></div>
        <div class="tag-manager-bar">
            <button id="tags-select-toggle" class="sort-btn">${_selecting ? '完成' : '批量管理'}</button>
            <button id="tags-mode-toggle" class="icon-btn" aria-label="切换视图">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/>
                    <rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>
                </svg>
            </button>
        </div>
        <div id="tags-grid" class="${_mode === 'card' ? 'tag-cards-grid' : 'tag-list'}"></div>
        <div id="tag-batch-bar" class="tag-batch-bar${_selecting ? '' : ' hidden'}"></div>
    `;

    const { getWorkspaces, renderWorkspaceFilter } = await import('./workspaces.js');
    const workspaces = await getWorkspaces().catch(() => []);
    renderWorkspaceFilter(content.querySelector('.tag-scope-filter'), workspaces, getTagScope(), (scope) => {
        setTagScope(scope);
        void showTagsView({ historyMode: 'none' });
        void refreshSidebarTagTree();
    });

    const grid = document.getElementById('tags-grid');
    const previews = buildPreviews(rows, nodes);
    renderTagItems(grid, nodes, { colors, pinned, previews });
    renderBatchBar(nodes, pinned);

    document.getElementById('tags-mode-toggle').addEventListener('click', () => {
        _mode = _mode === 'card' ? 'list' : 'card';
        grid.className = _mode === 'card' ? 'tag-cards-grid' : 'tag-list';
        renderTagItems(grid, nodes, { colors, pinned, previews });
    });
    document.getElementById('tags-select-toggle').addEventListener('click', () => {
        _selecting = !_selecting;
        _selected.clear();
        void showTagsView({ historyMode: 'none' });
    });
}

// Latest note text for every node (subtree-aware), from rows already in memory.
function buildPreviews(rows, nodes) {
    const previews = {};
    for (const node of nodes) {
        const row = rows.find(r => (r.tags || []).some(t => isTagInTree(t, node.tag)));
        previews[node.tag] = row ? (row.text || '').substring(0, 80) : '暂无内容';
    }
    return previews;
}

function applyTagCardColor(card, color) {
    card.style.background = color.startsWith('linear-gradient')
        ? color.replace('135deg', _mode === 'card' ? '100deg' : '90deg')
        : color;
    card.style.color = '#fff';
    card.style.border = 'none';
}

function renderTagItems(container, allNodes, { colors, pinned, previews }) {
    container.innerHTML = '';
    if (!allNodes.length) {
        container.innerHTML = '<p style="padding:24px;color:var(--text-secondary);text-align:center;grid-column:1/-1;">这里还没有标签。在笔记里写 #标签 或 #父标签/子标签 就会出现在这里。</p>';
        return;
    }
    const isMulti = document.documentElement.dataset.multi === '1';
    // Card view shows every tag as a flat card; list view is an indented, collapsible tree.
    const nodes = _mode === 'list' ? visibleTreeNodes(allNodes, getCollapsed()) : allNodes;

    for (const node of nodes) {
        const { tag, count } = node;
        const card = document.createElement('div');
        card.className = _mode === 'card' ? 'tag-card' : 'tag-list-item';
        card.dataset.tag = tag;
        const isPinned = pinned.includes(tag);
        const isSelected = _selected.has(tag);
        if (isSelected) card.classList.add('is-selected');
        if (isMulti) applyTagCardColor(card, getTagColor(tag, colors));

        const parent = tagParent(tag);
        const nameHTML = _mode === 'card'
            ? (parent ? `<span class="tag-name-parent">#${esc(parent)}/</span>${esc(node.name)}` : `#${esc(tag)}`)
            : esc(node.name);
        const toggle = _mode === 'list'
            ? `<span class="tag-tree-toggle" data-toggle="1">${node.hasChildren ? (getCollapsed().has(tag) ? CHEVRON_RIGHT : CHEVRON_DOWN) : ''}</span>`
            : '';
        const check = _selecting ? `<span class="tag-check${isSelected ? ' is-checked' : ''}" aria-hidden="true"></span>` : '';

        card.innerHTML = `
            <div class="tag-card-header">
                ${check}${toggle}
                <span class="tag-name">${isPinned ? PIN_SVG + ' ' : ''}${nameHTML}</span>
                <span class="tag-count">${count} 条</span>
            </div>
            ${_mode === 'card' ? `<div class="tag-card-preview"></div>` : ''}
        `;
        if (_mode === 'list') card.style.paddingLeft = (18 + node.depth * 20) + 'px';
        const preview = card.querySelector('.tag-card-preview');
        if (preview) preview.textContent = previews[tag] || '';

        card.addEventListener('click', (e) => {
            if (e.target.closest('[data-toggle]') && node.hasChildren) {
                toggleCollapsed(tag);
                renderTagItems(container, allNodes, { colors, pinned, previews });
                return;
            }
            if (_selecting) {
                if (_selected.has(tag)) _selected.delete(tag); else _selected.add(tag);
                renderTagItems(container, allNodes, { colors, pinned, previews });
                renderBatchBar(allNodes, pinned);
                return;
            }
            showTagNotes(tag);
        });
        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showTagContextMenu(e, tag, count, isPinned, allNodes);
        });
        container.appendChild(card);
    }
}

function renderBatchBar(nodes, pinned) {
    const bar = document.getElementById('tag-batch-bar');
    if (!bar) return;
    const tags = [..._selected];
    const n = tags.length;
    const allPinned = n > 0 && tags.every(t => pinned.includes(t));
    bar.innerHTML = `
        <span class="tag-batch-count">已选 ${n} 个</span>
        <button class="sort-btn" data-op="all">${n === nodes.length && n > 0 ? '全不选' : '全选'}</button>
        <button class="sort-btn" data-op="rename" ${n === 1 ? '' : 'data-disabled="1"'}>改名</button>
        <button class="sort-btn" data-op="move">移动到…</button>
        <button class="sort-btn" data-op="merge" ${n >= 2 ? '' : 'data-disabled="1"'}>合并</button>
        <button class="sort-btn" data-op="color">改颜色</button>
        <button class="sort-btn" data-op="pin">${allPinned ? '取消置顶' : '置顶'}</button>
        <button class="sort-btn" data-op="download">下载</button>
        <button class="sort-btn" data-op="untag">去掉标签</button>
        <button class="sort-btn tag-batch-danger" data-op="delete">删除笔记</button>
    `;
    bar.querySelectorAll('[data-op]').forEach(btn => btn.addEventListener('click', async () => {
        const op = btn.dataset.op;
        if (op === 'all') {
            if (n === nodes.length) _selected.clear(); else nodes.forEach(node => _selected.add(node.tag));
            void showTagsView({ historyMode: 'none' });
            return;
        }
        if (!n) { showToast('先选择要管理的标签'); return; }
        if (op === 'rename' && n !== 1) { showToast('改名一次只能选 1 个标签，多个请用「合并」或「移动到」'); return; }
        if (op === 'merge' && n < 2) { showToast('合并至少需要选 2 个标签'); return; }
        await runTagOperation(op, tags, nodes);
    }));
}

function showTagContextMenu(e, tag, count, isPinned, nodes) {
    document.querySelector('.context-menu')?.remove();
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.style.left = Math.min(e.clientX, window.innerWidth - 190) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - 260) + 'px';
    menu.innerHTML = `
        <button class="context-item" data-action="pin">${PIN_SVG} ${isPinned ? '取消置顶' : '置顶'}</button>
        <button class="context-item" data-action="color">
            <span style="display:inline-block;width:14px;height:14px;border-radius:3px;vertical-align:-2px;margin-right:6px;background:linear-gradient(135deg,#667eea,#f093fb,#f5576c);"></span>
            更改颜色
        </button>
        <button class="context-item" data-action="rename">改名</button>
        <button class="context-item" data-action="move">移动到…</button>
        <button class="context-item" data-action="download">下载</button>
        <button class="context-item" data-action="untag">去掉标签（保留笔记）</button>
        <button class="context-item context-item--danger" data-action="delete">删除标签笔记 (${count})</button>
    `;
    menu.querySelectorAll('[data-action]').forEach(btn => btn.addEventListener('click', () => {
        menu.remove();
        void runTagOperation(btn.dataset.action, [tag], nodes);
    }));
    document.body.appendChild(menu);
    setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 10);
}

// --- Batch operations ---

let _opRunning = false;

function countNotesIn(nodes, roots) {
    // Root nodes' counts are per-subtree; roots are disjoint after collapseNestedSelection.
    return roots.reduce((sum, t) => sum + (nodes.find(n => n.tag === t)?.count || 0), 0);
}

async function runTagOperation(op, rawTags, nodes) {
    if (_opRunning) { showToast('上一个标签操作还在进行中'); return; }
    const { colors, pinned } = await loadTagSettings();

    if (op === 'color') { showColorPicker(rawTags); return; }
    if (op === 'pin') {
        const allPinned = rawTags.every(t => pinned.includes(t));
        const next = allPinned ? pinned.filter(t => !rawTags.includes(t)) : [...new Set([...pinned, ...rawTags])];
        await writeConfig('pinned_tags', JSON.stringify(next));
        await refreshAfterTagChange();
        return;
    }
    if (op === 'download') { await downloadTags(rawTags); return; }
    if (!navigator.onLine) { showToast('离线时无法批量修改标签', { status: 'warning' }); return; }

    const roots = collapseNestedSelection(rawTags);
    const suggestions = nodes.map(n => n.tag);

    if (op === 'delete') {
        const ws = scopeWorkspace();
        const notes = (await Promise.all(roots.map(t => fetchNotesInTagTree(t, { workspace: ws }))))
            .flat()
            .filter((n, i, arr) => arr.findIndex(m => m.id === n.id) === i);
        const where = ws ? `对话「${ws}」中` : '所有对话中';
        if (!confirm(`确定删除${where} ${roots.map(t => '#' + t).join(' ')}（含子标签）下的 ${notes.length} 条笔记？\n它们将移至回收站，30 天后自动清除。`)) return;
        await withProgress('正在删除笔记…', async () => {
            for (const note of notes) await softDeleteNote(note.id);
            return `已删除 ${notes.length} 条笔记`;
        });
        return;
    }

    if (op === 'untag') {
        const n = countNotesIn(nodes, roots);
        if (!confirm(`从所有对话的笔记中去掉 ${roots.map(t => '#' + t).join(' ')}（含子标签）？\n大约涉及 ${n} 条笔记，笔记本身会保留。`)) return;
        await withProgress('正在去掉标签…', async (update) => {
            const changed = await rewriteNotesForTags(roots, text => roots.reduce((t, tag) => removeTagFromText(t, tag), text), update);
            let next = { colors, pinned };
            roots.forEach(tag => { next = dropTagSettings(next.colors, next.pinned, tag); });
            await saveTagSettings(next.colors, next.pinned);
            return `已更新 ${changed} 条笔记`;
        });
        return;
    }

    // rename / move / merge all boil down to "tag X becomes tag Y" for each selected root.
    let plan = [];
    if (op === 'rename') {
        const tag = roots[0];
        const target = await askTagPath({
            title: `改名 #${tag}`,
            initial: tag,
            hint: '用 / 表示层级，例如 工作/项目a。子标签会跟着一起改名。',
            suggestions,
        });
        if (!target || target === tag) return;
        plan = [[tag, target]];
    } else if (op === 'move') {
        const parent = await askTagPath({
            title: `移动 ${roots.length} 个标签到…`,
            initial: '',
            hint: '输入父标签，例如 工作。留空表示移到最顶层。',
            allowEmpty: true,
            suggestions,
        });
        if (parent === null) return;
        const bad = roots.find(t => parent && isTagInTree(parent, t));
        if (bad) { showToast(`不能把 #${bad} 移到它自己下面`, { status: 'warning' }); return; }
        plan = roots.map(t => [t, movedTagPath(t, parent)]).filter(([a, b]) => a !== b);
    } else if (op === 'merge') {
        const target = await askTagPath({
            title: `合并 ${roots.length} 个标签为…`,
            initial: roots[0],
            hint: '所有选中的标签（连同子标签）都会改成这个名字。',
            suggestions,
        });
        if (!target) return;
        plan = roots.filter(t => t !== target).map(t => [t, target]);
    }
    if (!plan.length) return;

    const n = countNotesIn(nodes, plan.map(([from]) => from));
    const summary = plan.map(([a, b]) => `#${a} → #${b}`).join('\n');
    if (!confirm(`将在所有对话的笔记中修改标签（子标签会跟着改）：\n${summary}\n\n大约涉及 ${n} 条笔记。`)) return;

    await withProgress('正在修改标签…', async (update) => {
        const changed = await rewriteNotesForTags(
            plan.map(([from]) => from),
            text => plan.reduce((t, [from, to]) => renameTagInText(t, from, to), text),
            update,
        );
        let nextColors = colors, nextPinned = pinned;
        for (const [from, to] of plan) {
            nextColors = remapTagColors(nextColors, from, to);
            nextPinned = remapPinnedTags(nextPinned, from, to);
        }
        await saveTagSettings(nextColors, nextPinned);
        return `已更新 ${changed} 条笔记`;
    });
}

async function withProgress(startMessage, work) {
    _opRunning = true;
    const status = showToast(startMessage, { status: 'loading', duration: 0 });
    try {
        const doneMessage = await work((done, total) => status.update(`${startMessage} ${done}/${total}`, { status: 'loading', duration: 0 }));
        status.update(doneMessage, { status: 'success', duration: 3000 });
        _selected.clear();
    } catch (e) {
        status.update('标签操作失败：' + (e.message || e), { status: 'error', duration: 5000 });
    } finally {
        _opRunning = false;
        await refreshAfterTagChange();
    }
}

async function refreshAfterTagChange() {
    const cfg = await readConfig().catch(() => null);
    if (cfg) { try { window._tagColorCache = JSON.parse(cfg.tag_colors || '{}'); } catch { /* keep */ } }
    if (document.getElementById('screen-tags')?.classList.contains('active')) {
        if (history.state?.tagsView === 'detail' && history.state.tag) {
            void showTagNotes(history.state.tag, !!history.state.ascending, { historyMode: 'none' });
        } else {
            void showTagsView({ historyMode: 'none' });
        }
    }
    void refreshSidebarTagTree();
    import('./app.js').then(m => m.loadNotes(true)).catch(() => {});
}

// --- Download tags as Markdown files (same layout as the PC sync's tag files) ---

function tagFileName(tag) {
    return (tag.replace(/[/\\:*?"<>|]/g, '_').replace(/^[. ]+|[. ]+$/g, '') || 'untagged') + '.md';
}

function formatNoteTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso || '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function renderNotesMarkdown(notes, headingLevel = 3) {
    const h = '#'.repeat(headingLevel);
    return [...notes]
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
        .map(n => {
            const parts = [`${h} ${formatNoteTime(n.created_at)} | \`id:${String(n.id).slice(0, 8)}\``, '', (n.text || '').trim()];
            if (n.audio_path) {
                const dur = Math.round(n.audio_duration || 0);
                parts.push('', `> 语音笔记（${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, '0')}）`);
            }
            parts.push('', '---', '');
            return parts.join('\n');
        })
        .join('\n');
}

function saveTextFile(filename, content) {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function askDownloadMode(count) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'tag-color-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:300;display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `
            <div class="tag-dialog">
                <h3 style="margin-bottom:8px;">下载 ${count} 个标签</h3>
                <p class="tag-dialog-hint">每个标签都包含它所有子标签的笔记。</p>
                <div class="tag-dialog-actions" style="flex-direction:column;align-items:stretch;">
                    <button class="sort-btn tag-dialog-ok" data-mode="single">合并成 1 个文件</button>
                    <button class="sort-btn" data-mode="multiple">每个标签 1 个文件（共 ${count} 个）</button>
                    <button class="sort-btn" data-mode="">取消</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        const close = (v) => { overlay.remove(); resolve(v); };
        overlay.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => close(b.dataset.mode || null)));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
    });
}

async function downloadTags(tags) {
    const mode = tags.length === 1 ? 'single' : await askDownloadMode(tags.length);
    if (!mode) return;
    const workspace = scopeWorkspace();
    const status = showToast('正在准备下载…', { status: 'loading', duration: 0 });
    try {
        const sections = [];
        for (const tag of tags) {
            sections.push({ tag, notes: await fetchNotesInTagTree(tag, { workspace, ascending: true }) });
        }
        const scopeNote = workspace ? `> 对话：${workspace}` : '> 范围：全部对话';
        if (mode === 'single') {
            const body = tags.length === 1
                ? `# ${tags[0]}\n\n${scopeNote}\n\n${renderNotesMarkdown(sections[0].notes, 3)}`
                : `# 标签导出\n\n${scopeNote}\n\n` + sections.map(s => `## #${s.tag}\n\n${renderNotesMarkdown(s.notes, 3)}`).join('\n');
            const name = tags.length === 1 ? tagFileName(tags[0]) : `标签导出_${new Date().toISOString().slice(0, 10)}.md`;
            saveTextFile(name, body);
        } else {
            // Separate files, no zip. Browsers may ask once to allow multiple downloads.
            for (let i = 0; i < sections.length; i++) {
                const s = sections[i];
                saveTextFile(tagFileName(s.tag), `# ${s.tag}\n\n${scopeNote}\n\n${renderNotesMarkdown(s.notes, 3)}`);
                if (i < sections.length - 1) await new Promise(r => setTimeout(r, 400));
            }
        }
        const total = sections.reduce((n, s) => n + s.notes.length, 0);
        status.update(mode === 'single' ? `已下载 1 个文件（${total} 条笔记）` : `已下载 ${sections.length} 个文件`, { status: 'success', duration: 4000 });
    } catch (e) {
        status.update('下载失败：' + (e.message || e), { status: 'error', duration: 5000 });
    }
}

// Small modal with one text input; resolves to a normalized tag path, '' (if allowEmpty) or null.
function askTagPath({ title, initial = '', hint = '', allowEmpty = false, suggestions = [] }) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'tag-color-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:300;display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `
            <div class="tag-dialog">
                <h3 style="margin-bottom:8px;">${esc(title)}</h3>
                <p class="tag-dialog-hint">${esc(hint)}</p>
                <input type="text" class="tag-dialog-input" list="tag-dialog-suggestions" value="${esc(initial)}" autocomplete="off">
                <datalist id="tag-dialog-suggestions">${suggestions.map(s => `<option value="${esc(s)}">`).join('')}</datalist>
                <p class="tag-dialog-error" role="alert"></p>
                <div class="tag-dialog-actions">
                    <button class="sort-btn" data-act="cancel">取消</button>
                    <button class="sort-btn tag-dialog-ok" data-act="ok">确定</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        const input = overlay.querySelector('input');
        const error = overlay.querySelector('.tag-dialog-error');
        input.focus();
        input.select();

        const close = (value) => { overlay.remove(); resolve(value); };
        const submit = () => {
            const raw = input.value.trim().replace(/^#/, '');
            if (!raw && allowEmpty) { close(''); return; }
            const path = normalizeTagPath(raw);
            if (!path) { error.textContent = '标签只能包含中文、字母、数字、下划线，用 / 分隔层级'; return; }
            close(path);
        };
        input.addEventListener('input', () => { error.textContent = ''; });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
            if (e.key === 'Escape') close(null);
        });
        overlay.querySelector('[data-act="ok"]').addEventListener('click', submit);
        overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
    });
}

async function showColorPicker(tags) {
    const list = Array.isArray(tags) ? tags : [tags];
    const palette = getPalette();
    const { colors: tagColors } = await loadTagSettings();

    const overlay = document.createElement('div');
    overlay.className = 'tag-color-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:300;display:flex;align-items:center;justify-content:center;';
    const title = list.length === 1 ? `为 #${esc(list[0])} 选择颜色` : `为 ${list.length} 个标签选择颜色`;
    overlay.innerHTML = `
        <div style="background:var(--surface);border-radius:16px;padding:20px;max-width:360px;width:90%;">
            <h3 style="margin-bottom:12px;">${title}</h3>
            <div id="palette-grid" style="display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-bottom:12px;"></div>
            <button id="palette-reset" style="width:100%;padding:10px;margin-bottom:8px;background:var(--surface);border:1px solid var(--border);border-radius:8px;color:var(--text);cursor:pointer;font-size:14px;">恢复自动配色</button>
            <button id="palette-cancel" style="width:100%;padding:10px;background:var(--surface);border:1px solid var(--border);border-radius:8px;color:var(--text);cursor:pointer;font-size:14px;">关闭</button>
        </div>
    `;
    document.body.appendChild(overlay);

    const save = async () => {
        await writeConfig('tag_colors', JSON.stringify(tagColors));
        overlay.remove();
        await refreshAfterTagChange();
    };

    const grid = overlay.querySelector('#palette-grid');
    palette.forEach((color, idx) => {
        const swatch = document.createElement('div');
        swatch.style.cssText = `width:100%;aspect-ratio:1;border-radius:8px;cursor:pointer;background:${color};border:2px solid transparent;`;
        if (list.length === 1 && tagColors[list[0]] === idx) swatch.style.borderColor = 'var(--accent)';
        swatch.addEventListener('click', async () => {
            list.forEach(tag => { tagColors[tag] = idx; });
            await save();
        });
        grid.appendChild(swatch);
    });

    overlay.querySelector('#palette-reset').addEventListener('click', async () => {
        list.forEach(tag => { delete tagColors[tag]; });
        await save();
    });
    overlay.querySelector('#palette-cancel').addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}

// --- Tag detail: notes of a tag and all its child tags ---

export async function showTagNotes(tag, ascending = false, { historyMode = 'auto' } = {}) {
    if (historyMode !== 'none') {
        const currentState = history.state;
        const isTagsState = currentState?.ssnNavigation && currentState.screen === 'tags';
        if (!isTagsState) {
            navigateTo('tags');
            replaceTagHistoryState('list', { tag: null, ascending: false });
            pushTagHistoryState('detail', { tag, ascending });
        } else if (currentState.tagsView === 'detail') {
            replaceTagHistoryState('detail', { tag, ascending });
        } else {
            if (currentState.tagsView !== 'list') {
                replaceTagHistoryState('list', { tag: null, ascending: false });
            }
            pushTagHistoryState('detail', { tag, ascending });
        }
    }
    const content = document.getElementById('tags-content');
    if (!content) return;

    const workspace = scopeWorkspace();
    let notes;
    try { notes = await fetchNotesInTagTree(tag, { workspace, ascending }); } catch { notes = []; }

    const sortIcon = ascending
        ? '<polyline points="6 15 12 9 18 15"/>'
        : '<polyline points="6 9 12 15 18 9"/>';
    content.innerHTML = `
        <div style="padding:8px 16px;display:flex;align-items:center;gap:8px;">
            <button id="tag-notes-back" class="icon-btn">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
            </button>
            <h2 style="flex:1;min-width:0;overflow-wrap:anywhere;">#${esc(tag)}</h2>
            <button id="tag-notes-sort" class="sort-btn" title="${ascending ? '切换为最新优先' : '切换为最早优先'}">
                <span id="sort-label">${ascending ? '显示最早' : '显示最新'}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${sortIcon}</svg>
            </button>
        </div>
        <p class="tag-notes-scope">${workspace ? `对话「${esc(workspace)}」` : '全部对话'} · 含子标签 · 共 ${notes.length} 条</p>
        <div id="tag-notes-list"></div>
    `;

    const notesContainer = document.getElementById('tag-notes-list');
    // Inside a single tag, use theme accent color, not multi-color
    const savedMulti = document.documentElement.dataset.multi;
    document.documentElement.dataset.multi = '0';
    if (notes.length === 0) {
        const empty = document.createElement('p');
        empty.style.cssText = 'padding:24px;color:var(--text-secondary);text-align:center;';
        empty.textContent = '没有该标签的笔记';
        notesContainer.appendChild(empty);
    } else {
        notes.forEach(n => {
            const bubble = renderNoteBubble(n);
            if (!workspace && n.workspace) {
                const wsEl = document.createElement('span');
                wsEl.className = 'note-workspace';
                wsEl.textContent = n.workspace;
                bubble.querySelector('.note-meta')?.appendChild(wsEl);
            }
            notesContainer.appendChild(bubble);
        });
    }
    document.documentElement.dataset.multi = savedMulti;
    document.getElementById('tag-notes-back').addEventListener('click', () => {
        if (history.state?.tagsView === 'detail') history.back();
        else showTagsView();
    });
    document.getElementById('tag-notes-sort').addEventListener('click', () => {
        showTagNotes(tag, !ascending);
    });
}

// --- Sidebar tag tree (replaces the old workspace list in the side menu) ---

let _sidebarNav = null;

export async function renderSidebarTagTree(sidebarNav) {
    _sidebarNav = sidebarNav;
    let section = sidebarNav.querySelector('.sidebar-tags');
    if (!section) {
        section = document.createElement('div');
        section.className = 'sidebar-tags';
        sidebarNav.appendChild(section);
    }

    const { getWorkspaces } = await import('./workspaces.js');
    const workspaces = await getWorkspaces().catch(() => []);
    // Same scope as the tag manager page; a deleted/renamed workspace falls back to "all".
    let workspace = scopeWorkspace();
    if (workspace && !workspaces.includes(workspace)) { setTagScope(ALL_SCOPE); workspace = null; }
    let rows;
    try { rows = await fetchTagRows(workspace); } catch { rows = []; }
    const { colors, pinned } = await loadTagSettings();
    const allNodes = buildTagTree(rows.map(r => r.tags || []), { pinned });
    const nodes = visibleTreeNodes(allNodes, getCollapsed());

    section.innerHTML = `
        <div class="sidebar-tags-separator"></div>
        <div class="sidebar-tags-header">
            <span>标签</span>
            <button class="sidebar-tags-scope" title="选择显示哪个对话的标签">${workspace ? '对话：' + esc(workspace) : '全部对话'} ${CHEVRON_DOWN}</button>
        </div>
        <div class="sidebar-tags-list"></div>
    `;
    const scopeBtn = section.querySelector('.sidebar-tags-scope');
    scopeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showSidebarScopeMenu(scopeBtn, workspaces, workspace, sidebarNav);
    });

    const list = section.querySelector('.sidebar-tags-list');
    if (!nodes.length) {
        list.innerHTML = '<p class="sidebar-tags-empty">还没有标签</p>';
        return;
    }
    for (const node of nodes) {
        const row = document.createElement('button');
        row.className = 'sidebar-tag-item';
        row.dataset.tag = node.tag;
        row.style.paddingLeft = (8 + node.depth * 16) + 'px';
        const collapsed = getCollapsed().has(node.tag);
        row.innerHTML = `
            <span class="tag-tree-toggle" data-toggle="1">${node.hasChildren ? (collapsed ? CHEVRON_RIGHT : CHEVRON_DOWN) : ''}</span>
            <span class="sidebar-tag-dot"></span>
            <span class="sidebar-tag-name">${pinned.includes(node.tag) ? PIN_SVG + ' ' : ''}${esc(node.name)}</span>
            <span class="sidebar-tag-count">${node.count}</span>
        `;
        row.querySelector('.sidebar-tag-dot').style.background = getTagColor(node.tag, colors);
        let longPressed = false;
        row.addEventListener('click', (e) => {
            // The click that follows a long press must not reach the document listener
            // that closes the menu we just opened.
            if (longPressed) { longPressed = false; e.stopPropagation(); return; }
            if (e.target.closest('[data-toggle]') && node.hasChildren) {
                toggleCollapsed(node.tag);
                void renderSidebarTagTree(sidebarNav);
                return;
            }
            closeSidebar();
            void showTagNotes(node.tag);
        });
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showSidebarTagMenu(e.clientX, e.clientY, node.tag, allNodes);
        });
        // Long press on touch screens opens the same menu.
        let timer = null;
        row.addEventListener('touchstart', (e) => {
            const t = e.touches[0];
            timer = setTimeout(() => {
                longPressed = true;
                showSidebarTagMenu(t.clientX, t.clientY, node.tag, allNodes);
            }, 500);
        }, { passive: true });
        const cancel = () => clearTimeout(timer);
        row.addEventListener('touchend', cancel);
        row.addEventListener('touchmove', cancel);
        list.appendChild(row);
    }
}

function closeSidebar() {
    const sidebar = document.getElementById('sidebar');
    sidebar?.classList.remove('open');
    sidebar?.classList.add('hidden');
}

function openFloatingMenu(x, y, html) {
    document.querySelector('.context-menu')?.remove();
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = html;
    document.body.appendChild(menu);
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + 'px';
    setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 10);
    return menu;
}

// Filters the sidebar tree (and the tag manager page) by workspace. It does not switch
// the workspace you're writing in — that stays with the top-bar dropdown.
function showSidebarScopeMenu(anchor, workspaces, current, sidebarNav) {
    const rect = anchor.getBoundingClientRect();
    const items = [[ALL_SCOPE, '全部对话'], ...workspaces.map(w => [w, w])];
    const menu = openFloatingMenu(rect.left, rect.bottom + 4, items.map(([value, label]) => `
        <button class="context-item${(current || ALL_SCOPE) === value ? ' context-item--active' : ''}" data-scope="${esc(value)}">${esc(label)}</button>
    `).join(''));
    menu.classList.add('sidebar-scope-menu');
    menu.querySelectorAll('[data-scope]').forEach(btn => btn.addEventListener('click', () => {
        menu.remove();
        setTagScope(btn.dataset.scope);
        void renderSidebarTagTree(sidebarNav);
        if (document.getElementById('screen-tags')?.classList.contains('active') && history.state?.tagsView !== 'detail') {
            void showTagsView({ historyMode: 'none' });
        }
    }));
}

function showSidebarTagMenu(x, y, tag, allNodes) {
    const menu = openFloatingMenu(x, y, `
        <button class="context-item" data-action="child">新建子标签</button>
        <button class="context-item" data-action="rename">改名</button>
        <button class="context-item" data-action="move">移动到…</button>
    `);
    menu.querySelectorAll('[data-action]').forEach(btn => btn.addEventListener('click', () => {
        menu.remove();
        const action = btn.dataset.action;
        if (action === 'child') startChildTag(tag);
        else void runTagOperation(action, [tag], allNodes);
    }));
}

// A tag only exists through the notes that use it, so "new child tag" starts a note
// with "#parent/" filled in instead of storing an empty tag somewhere else.
function startChildTag(parent) {
    closeSidebar();
    navigateTo('main');
    const input = document.getElementById('text-input');
    if (!input) return;
    const prefix = input.value && !/\s$/.test(input.value) ? ' ' : '';
    input.value = input.value + prefix + '#' + parent + '/';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    showToast(`接着输入子标签名和笔记内容，发送后 #${parent}/… 就会出现在标签树里`);
}

export async function refreshSidebarTagTree() {
    const nav = _sidebarNav || document.querySelector('.sidebar-nav');
    if (nav) await renderSidebarTagTree(nav);
}

window.addEventListener('ssn:navigation-applied', (event) => {
    const state = event.detail;
    if (state?.screen !== 'tags') return;
    if (state.tagsView === 'detail' && state.tag) {
        void showTagNotes(state.tag, !!state.ascending, { historyMode: 'none' });
    } else {
        void showTagsView({ historyMode: 'none' });
    }
});
