// Undo hard line wraps left by copying from PDFs and other documents.
// Runs entirely in the browser: no network, no AI. Pure functions, testable with Node.

const CJK = /[　-〿぀-ヿ㐀-䶿一-鿿＀-￯]/;
// Sentence-final CJK punctuation, possibly followed by closing quotes or markdown emphasis.
const CJK_END_PUNCT = /[。！？：；…」』）】][”’"'」』）)*_]*$/;
const LATIN_END_PUNCT = /[.!?:;]["'”’)\]*]*$/;
const STRUCTURAL_START = /^\s*(#{1,6}\s|[-*+]\s|\d+[.)、]\s?|[一二三四五六七八九十]+、|>|\||```|→|\[|!\[|\S+::)/;
const LIGATURES = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl' };
// Prefixes whose hyphen is part of the word ("self-reflexive"), not a line-break hyphen.
const KEEP_HYPHEN = /(?:^|[^A-Za-z])(self|non|well|cross|semi|quasi)-$/i;

// Structure, not prose: headings, lists, quotes, tables, code, metadata ("书名::"), "**bold headings**".
function isStructural(line) {
    return STRUCTURAL_START.test(line) || /\S::/.test(line) || /^\s*\*\*.+\*\*\s*$/.test(line);
}

function width(s) {
    let w = 0;
    for (const ch of s) w += CJK.test(ch) ? 2 : 1;
    return w;
}

// 75th-percentile line width: robust to one over-long line (two PDF lines pasted as one).
function typicalWidth(lines) {
    const ws = lines.map(l => width(l.trim())).sort((x, y) => x - y);
    if (!ws.length) return 0;
    return ws.length < 4 ? ws[ws.length - 1] : ws[Math.floor((ws.length - 1) * 0.75)];
}

function joinPair(a, b) {
    if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) {
        return KEEP_HYPHEN.test(a) ? a + b : a.slice(0, -1) + b; // "mov-" + "ing" -> "moving"
    }
    if (/#[^\s#]+$/.test(a)) return a + ' ' + b;                  // never glue text onto a #tag
    if (CJK.test(a.slice(-1)) || CJK.test(b[0] || '')) return a + b;
    return a + ' ' + b;
}

// A break after `line` is a soft wrap when the line runs close to the block's typical
// width (PDF columns are near-uniform) and doesn't end like a deliberate line.
function isSoftWrap(line, next, typical) {
    if (isStructural(line) || isStructural(next)) return false;
    if (/[A-Za-z]-$/.test(line) && /^[a-z]/.test(next)) return true;
    if (typical < 40 || width(line) < typical * 0.7) return false;
    if (CJK_END_PUNCT.test(line)) return false;
    // An English sentence ending right before a Chinese line is a deliberate break.
    if (LATIN_END_PUNCT.test(line) && CJK.test(next[0] || '')) return false;
    return true;
}

export function reflowText(text) {
    if (!text) return text;
    const src = text.replace(/\r\n?/g, '\n').replace(/[ﬁﬂﬀﬃﬄ]/g, c => LIGATURES[c]).replace(/ /g, ' ');
    const lines = src.split('\n');
    const out = [];
    let i = 0, inFence = false;
    while (i < lines.length) {
        const raw = lines[i];
        if (/^\s*```/.test(raw)) { inFence = !inFence; out.push(raw); i++; continue; }
        if (inFence) { out.push(raw); i++; continue; }
        if (raw.trim() === '') { out.push(''); i++; continue; }

        const start = i;
        while (i < lines.length && lines[i].trim() !== '' && !/^\s*```/.test(lines[i])) i++;
        const block = lines.slice(start, i);
        const typical = typicalWidth(block.filter(l => !isStructural(l)));

        let cur = block[0].replace(/\s+$/, '');
        for (let k = 1; k < block.length; k++) {
            if (isSoftWrap(block[k - 1].trim(), block[k].trim(), typical)) {
                cur = joinPair(cur.replace(/\s+$/, ''), block[k].trim());
            } else {
                out.push(cur);
                cur = block[k].replace(/\s+$/, '');
            }
        }
        out.push(cur);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
}

// True when reflowing would actually merge lines (ignores trailing-whitespace-only changes).
export function needsReflow(text) {
    if (!text) return false;
    const normalized = text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
    return reflowText(text) !== normalized;
}
