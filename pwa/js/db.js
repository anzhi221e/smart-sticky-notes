import { getSupabase } from './supabase.js';
import { parseTagPaths, subtreeTags } from './tag-tree.js';

export async function fetchNotes(limit = 50, workspace = null) {
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('*')
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(limit);
    if (workspace) query = query.eq('workspace', workspace);
    const { data, error } = await query;
    if (error) throw error;
    return data;
}

export async function fetchDeletedNotes() {
    const sb = getSupabase();
    const { data, error } = await sb
        .from('smartstickynotes_items')
        .select('*')
        .eq('status', 'deleted')
        .order('deleted_at', { ascending: false });
    if (error) throw error;
    return data;
}

export async function fetchNotesByDateRange(from, to, workspace = null) {
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('id, type, text, tags, audio_path, audio_duration, created_at, status')
        .eq('status', 'active')
        .gte('created_at', from)
        .lte('created_at', to)
        .order('created_at', { ascending: false });
    if (workspace) query = query.eq('workspace', workspace);
    const { data, error } = await query;
    if (error) throw error;
    return data;
}

export async function fetchNoteDates(workspace = null) {
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('created_at')
        .eq('status', 'active');
    if (workspace) query = query.eq('workspace', workspace);
    const { data, error } = await query;
    if (error) throw error;
    return data.map(d => d.created_at);
}

export async function insertNote(note) {
    const sb = getSupabase();
    const row = {
        type: note.type,
        text: note.text,
        tags: note.tags || [],
        workspace: note.workspace || 'Main',
        audio_path: note.audio_path || null,
        audio_duration: note.audio_duration || null,
    };
    if (note.id) row.id = note.id;
    const { data, error } = await sb
        .from('smartstickynotes_items')
        .insert(row)
        .select()
        .single();
    if (error) throw error;
    return data;
}

export async function softDeleteNote(id) {
    const sb = getSupabase();
    const { error } = await sb
        .from('smartstickynotes_items')
        .update({ status: 'deleted', deleted_at: new Date().toISOString() })
        .eq('id', id);
    if (error) throw error;
}

export async function restoreNote(id) {
    const sb = getSupabase();
    const { error } = await sb
        .from('smartstickynotes_items')
        .update({ status: 'active', deleted_at: null })
        .eq('id', id);
    if (error) throw error;
}

export async function permanentDeleteNote(id, audioPath) {
    const sb = getSupabase();
    if (audioPath) {
        try { await sb.storage.from('smartstickynotes_audio').remove([audioPath]); } catch (e) { /* ignore */ }
    }
    await sb.from('deletion_events').insert({
        note_id: id,
        audio_path: audioPath || null,
    });
    const { error } = await sb.from('smartstickynotes_items').delete().eq('id', id);
    if (error) throw error;
}

export async function uploadAudio(noteId, blob) {
    const sb = getSupabase();
    const user = await sb.auth.getUser();
    const userId = user.data.user.id;
    const path = `${userId}/${noteId}.opus`;
    const { error } = await sb.storage
        .from('smartstickynotes_audio')
        .upload(path, blob, { contentType: 'audio/webm', upsert: true });
    if (error) throw error;
    return path;
}

export async function getAudioSignedUrl(audioPath) {
    const sb = getSupabase();
    const { data, error } = await sb.storage
        .from('smartstickynotes_audio')
        .createSignedUrl(audioPath, 3600);
    if (error) throw error;
    return data.signedUrl;
}

export async function moveNoteToWorkspace(noteId, newWorkspace) {
    const sb = getSupabase();
    const { error } = await sb
        .from('smartstickynotes_items')
        .update({ workspace: newWorkspace, updated_at: new Date().toISOString() })
        .eq('id', noteId);
    if (error) throw error;
}

export async function fetchTagSummary(workspace = null) {
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('tags, updated_at')
        .eq('status', 'active')
        .order('updated_at', { ascending: false });
    if (workspace) query = query.eq('workspace', workspace);
    const { data, error } = await query;
    if (error) throw error;
    const tagCounts = {};
    const recentTags = [];
    data.forEach(row => {
        (row.tags || []).forEach(tag => {
            if (!Object.prototype.hasOwnProperty.call(tagCounts, tag)) recentTags.push(tag);
            tagCounts[tag] = (tagCounts[tag] || 0) + 1;
        });
    });
    return { tagCounts, recentTags };
}

export async function fetchTags(workspace = null) {
    const { tagCounts } = await fetchTagSummary(workspace);
    return tagCounts;
}

export async function fetchNotesByTag(tag, workspace = null, ascending = false) {
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('*')
        .eq('status', 'active')
        .contains('tags', [tag])
        .order('created_at', { ascending });
    if (workspace) query = query.eq('workspace', workspace);
    const { data, error } = await query;
    if (error) throw error;
    return data;
}

// One row per active note, tags only — used to build the tag tree.
export async function fetchTagRows(workspace = null, { withText = false } = {}) {
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('id, tags, workspace, updated_at' + (withText ? ', text' : ''))
        .eq('status', 'active')
        .order('updated_at', { ascending: false });
    if (workspace) query = query.eq('workspace', workspace);
    const { data, error } = await query;
    if (error) throw error;
    return data || [];
}

// Notes tagged with `tag` or any of its descendants ("#读书" also returns "#读书/哲学").
export async function fetchNotesInTagTree(tag, { workspace = null, ascending = false, limit = null } = {}) {
    const rows = await fetchTagRows(workspace);
    const allTags = rows.flatMap(r => r.tags || []);
    const wanted = subtreeTags(allTags, tag);
    if (!wanted.length) return [];
    const sb = getSupabase();
    let query = sb
        .from('smartstickynotes_items')
        .select('*')
        .eq('status', 'active')
        .overlaps('tags', wanted)
        .order('created_at', { ascending });
    if (workspace) query = query.eq('workspace', workspace);
    if (limit) query = query.limit(limit);
    const { data, error } = await query;
    if (error) throw error;
    return data || [];
}

/**
 * Rewrites the text of every note (active and in the recycle bin) that carries a tag
 * from any of `roots`' subtrees, then re-derives `tags` from the new text.
 * `transform(text)` returns the new text. Returns the number of notes changed.
 */
export async function rewriteNotesForTags(roots, transform, onProgress = () => {}) {
    const sb = getSupabase();
    const { data: rows, error } = await sb
        .from('smartstickynotes_items')
        .select('id, tags')
        .in('status', ['active', 'deleted']);
    if (error) throw error;
    const ids = (rows || [])
        .filter(r => (r.tags || []).some(t => roots.some(root => t === root || t.startsWith(root + '/'))))
        .map(r => r.id);

    const notes = [];
    for (let i = 0; i < ids.length; i += 100) {
        const { data, error: e } = await sb
            .from('smartstickynotes_items')
            .select('id, text, tags')
            .in('id', ids.slice(i, i + 100));
        if (e) throw e;
        notes.push(...(data || []));
    }

    const changes = [];
    for (const note of notes) {
        const text = transform(note.text || '');
        const tags = parseTagPaths(text);
        if (text !== note.text || JSON.stringify(tags) !== JSON.stringify(note.tags || [])) {
            changes.push({ id: note.id, text, tags });
        }
    }

    let done = 0;
    for (let i = 0; i < changes.length; i += 8) {
        const batch = changes.slice(i, i + 8);
        await Promise.all(batch.map(async c => {
            const { error: e } = await sb
                .from('smartstickynotes_items')
                .update({ text: c.text, tags: c.tags, updated_at: new Date().toISOString() })
                .eq('id', c.id);
            if (e) throw e;
        }));
        done += batch.length;
        onProgress(done, changes.length);
    }
    return changes.length;
}

export async function readConfig() {
    const sb = getSupabase();
    const { data, error } = await sb
        .from('smartstickynotes_config')
        .select('key, value');
    if (error) throw error;
    const cfg = {};
    data.forEach(row => { cfg[row.key] = row.value; });
    return cfg;
}

export async function writeConfig(key, value) {
    const sb = getSupabase();
    const { data: { user } } = await sb.auth.getUser();
    if (!user) throw new Error('Not authenticated');
    const { error } = await sb
        .from('smartstickynotes_config')
        .upsert({ user_id: user.id, key, value, updated_at: new Date().toISOString() }, { onConflict: 'user_id,key' });
    if (error) throw error;
}

export async function batchUpdateWorkspace(oldName, newName) {
    const sb = getSupabase();
    const { error } = await sb
        .from('smartstickynotes_items')
        .update({ workspace: newName, updated_at: new Date().toISOString() })
        .eq('workspace', oldName);
    if (error) throw error;
}

export async function batchSoftDeleteByWorkspace(name) {
    const sb = getSupabase();
    const now = new Date().toISOString();
    const { error } = await sb
        .from('smartstickynotes_items')
        .update({ status: 'deleted', deleted_at: now, updated_at: now })
        .eq('workspace', name)
        .eq('status', 'active');
    if (error) throw error;
}
