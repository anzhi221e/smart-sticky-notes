// Pure helpers for hierarchical tags ("#parent/child/grandchild").
// No DOM or Supabase access here, so the logic can be tested with plain Node.

const TAG_CHARS = '一-鿿\\w';
const TAG_SEGMENT = `[${TAG_CHARS}]+`;

export const TAG_PATH_SOURCE = `#(${TAG_SEGMENT}(?:\\/${TAG_SEGMENT})*)`;
export const MAX_TAGS_PER_NOTE = 20;

const VALID_TAG_PATH = new RegExp(`^${TAG_SEGMENT}(?:\\/${TAG_SEGMENT})*$`);

export function parseTagPaths(text) {
    const tags = [];
    for (const m of (text || '').matchAll(new RegExp(TAG_PATH_SOURCE, 'g'))) {
        const tag = m[1].toLowerCase();
        if (!tags.includes(tag)) tags.push(tag);
        if (tags.length >= MAX_TAGS_PER_NOTE) break;
    }
    return tags;
}

// Normalizes user input like " #读书 / 哲学 " to "读书/哲学". Returns null when invalid.
export function normalizeTagPath(input) {
    const cleaned = String(input || '')
        .trim()
        .replace(/^#/, '')
        .split('/')
        .map(part => part.trim())
        .join('/')
        .toLowerCase();
    return VALID_TAG_PATH.test(cleaned) ? cleaned : null;
}

export function tagLeaf(tag) {
    const parts = tag.split('/');
    return parts[parts.length - 1];
}

export function tagParent(tag) {
    const i = tag.lastIndexOf('/');
    return i === -1 ? '' : tag.slice(0, i);
}

export function tagAncestors(tag) {
    const parts = tag.split('/');
    const out = [];
    for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
    return out;
}

export function isTagInTree(tag, root) {
    return tag === root || tag.startsWith(root + '/');
}

// All stored tags that belong to `root`'s subtree (root itself included if present).
export function subtreeTags(allTags, root) {
    return [...new Set(allTags)].filter(t => isTagInTree(t, root));
}

/**
 * Builds a depth-first, flattened tree from per-note tag lists.
 * Parent nodes exist even if no note uses them directly ("工作" for "#工作/项目a").
 * `count` = number of notes in the node's subtree (each note counted once).
 *
 * @param {string[][]} noteTagLists one array of tags per note
 * @param {{ pinned?: string[] }} options pinned root-level tags float to the top
 * @returns {{ tag: string, name: string, depth: number, count: number, hasChildren: boolean, parent: string }[]}
 */
export function buildTagTree(noteTagLists, { pinned = [] } = {}) {
    const counts = new Map();
    for (const tags of noteTagLists) {
        const nodes = new Set();
        for (const tag of tags || []) {
            if (!tag) continue;
            nodes.add(tag);
            tagAncestors(tag).forEach(a => nodes.add(a));
        }
        nodes.forEach(n => counts.set(n, (counts.get(n) || 0) + 1));
    }

    const children = new Map();
    for (const tag of counts.keys()) {
        const parent = tagParent(tag);
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(tag);
    }

    const pinnedSet = new Set(pinned);
    const sortTags = (list) => list.sort((a, b) =>
        (pinnedSet.has(b) - pinnedSet.has(a))
        || counts.get(b) - counts.get(a)
        || a.localeCompare(b, 'zh-CN'));

    const out = [];
    const walk = (parent, depth) => {
        for (const tag of sortTags(children.get(parent) || [])) {
            out.push({
                tag,
                name: tagLeaf(tag),
                depth,
                count: counts.get(tag),
                hasChildren: children.has(tag),
                parent,
            });
            walk(tag, depth + 1);
        }
    };
    walk('', 0);
    return out;
}

// Hides nodes whose ancestor is collapsed.
export function visibleTreeNodes(nodes, collapsed) {
    const set = collapsed instanceof Set ? collapsed : new Set(collapsed || []);
    return nodes.filter(n => !tagAncestors(n.tag).some(a => set.has(a)));
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "#old" followed by "/", end, or any non-tag character. Case-insensitive like parseTags.
function tagOccurrence(tag) {
    return new RegExp(`#${escapeRegExp(tag)}(?=\\/|[^${TAG_CHARS}]|$)`, 'gi');
}

/**
 * Renames a tag inside note text. Descendants move with it:
 * renameTagInText("#读书/哲学 #读书", "读书", "阅读") -> "#阅读/哲学 #阅读"
 */
export function renameTagInText(text, oldTag, newTag) {
    if (!text || oldTag === newTag) return text;
    return text.replace(tagOccurrence(oldTag), '#' + newTag);
}

/**
 * Removes a tag (and its descendants) from note text, keeping the rest of the note.
 * Spacing: "a #tag b" -> "a b", "a #tag" -> "a", "#tag b" -> "b".
 */
export function removeTagFromText(text, tag) {
    if (!text) return text;
    const re = new RegExp(`([ \\t]?)#${escapeRegExp(tag)}(?:\\/${TAG_SEGMENT})*(?![${TAG_CHARS}])([ \\t]?)`, 'gi');
    return text.replace(re, (m, before, after) => (before && after ? ' ' : ''));
}

// Old tag → new tag for a stored path; null when the path isn't in old's subtree.
export function remapTagPath(tag, oldTag, newTag) {
    if (tag === oldTag) return newTag;
    if (tag.startsWith(oldTag + '/')) return newTag + tag.slice(oldTag.length);
    return null;
}

// Moves per-tag settings (colors, pins) along with a rename. Existing target values win.
export function remapTagColors(colors, oldTag, newTag) {
    const out = {};
    const moved = {};
    for (const [tag, value] of Object.entries(colors || {})) {
        const mapped = remapTagPath(tag, oldTag, newTag);
        if (mapped === null) out[tag] = value;
        else moved[mapped] = value;
    }
    for (const [tag, value] of Object.entries(moved)) {
        if (!(tag in out)) out[tag] = value;
    }
    return out;
}

export function remapPinnedTags(pinned, oldTag, newTag) {
    const out = [];
    for (const tag of pinned || []) {
        const mapped = remapTagPath(tag, oldTag, newTag) ?? tag;
        if (!out.includes(mapped)) out.push(mapped);
    }
    return out;
}

export function dropTagSettings(colors, pinned, tag) {
    const nextColors = {};
    for (const [t, v] of Object.entries(colors || {})) if (!isTagInTree(t, tag)) nextColors[t] = v;
    return { colors: nextColors, pinned: (pinned || []).filter(t => !isTagInTree(t, tag)) };
}

// Where a tag lands when moved under `newParent` ('' = top level).
export function movedTagPath(tag, newParent) {
    return newParent ? `${newParent}/${tagLeaf(tag)}` : tagLeaf(tag);
}

// Selecting both "a" and "a/b" for a batch op should only act on "a".
export function collapseNestedSelection(tags) {
    const unique = [...new Set(tags)];
    return unique.filter(t => !unique.some(o => o !== t && isTagInTree(t, o)));
}
