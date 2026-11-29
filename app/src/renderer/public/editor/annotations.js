'use strict';

// ── Inline Comments ─────────────────────────────────────────────

function wrapCommentTextRuns(range, commentId) {
    const createSpan = () => {
        const span = document.createElement('span');
        span.className = 'nv-comment';
        span.setAttribute('data-comment-id', commentId);
        return span;
    };
    if (typeof window.wrapRangeTextNodes === 'function') {
        return window.wrapRangeTextNodes(range, createSpan);
    }
    const root = range.commonAncestorContainer;
    const slices = [];
    const collect = (tn) => {
        if (!tn.data || tn.parentElement?.closest('[data-editor-chrome]')) return;
        const start = tn === range.startContainer ? range.startOffset : 0;
        const end = tn === range.endContainer ? range.endOffset : tn.data.length;
        if (start < end) slices.push({ node: tn, start, end });
    };
    if (root.nodeType === Node.TEXT_NODE) {
        collect(root);
    } else {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let tn;
        while ((tn = walker.nextNode())) {
            if (range.intersectsNode(tn)) collect(tn);
        }
    }
    const created = [];
    for (let i = slices.length - 1; i >= 0; i--) {
        const { node, start, end } = slices[i];
        let target = node;
        if (end < target.data.length) target.splitText(end);
        if (start > 0) target = target.splitText(start);
        const span = createSpan();
        target.parentNode.insertBefore(span, target);
        span.appendChild(target);
        created.unshift(span);
    }
    return created;
}

function wrapSelectionAsComment(commentId) {
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    var range = sel.getRangeAt(0);
    if (range.collapsed) return null;
    var anchorText = sel.toString();
    if (!anchorText) return null;

    var created = wrapCommentTextRuns(range, commentId);
    if (created.length === 0) return null;

    sel.removeAllRanges();
    // Notify host that the editor HTML changed so the comment span persists.
    try { window.NovalistEditorState.editor.dispatchEvent(new Event('input', { bubbles: true })); } catch (error) { console.warn("editor: wrapSelectionAsComment failed", error instanceof Error ? error.name : typeof error); }
    return anchorText;
}

function clearCommentMark(span) {
    span.classList.remove('nv-comment', 'nv-comment-active');
    if (!span.className) span.removeAttribute('class');
    span.removeAttribute('data-comment-id');
}

function removeCommentSpan(commentId) {
    const root = window.NovalistWritingDocument?.enabled ? window.getWritingSceneRoot() : window.NovalistEditorState.editor;
    root.querySelectorAll('span.nv-comment[data-comment-id]').forEach(span => {
        if (span.getAttribute('data-comment-id') === commentId) clearCommentMark(span);
    });
    window.NovalistEditorState.commentsState.delete(commentId);
    try { window.NovalistEditorState.editor.dispatchEvent(new Event('input', { bubbles: true })); } catch (error) { console.warn("editor: removeCommentSpan failed", error instanceof Error ? error.name : typeof error); }
    window.scheduleCommentRender();
}

function scrollToComment(commentId, doScroll) {
    document.querySelectorAll('span.nv-comment.nv-comment-active').forEach(function (n) {
        n.classList.remove('nv-comment-active');
    });
    if (window.NovalistEditorState.commentGutterEl) {
        Array.from(window.NovalistEditorState.commentGutterEl.children).forEach(function (c) {
            c.classList.toggle('active', c.dataset.commentId === commentId);
        });
    }
    var root = window.NovalistWritingDocument?.enabled ? window.getWritingSceneRoot() : document;
    var node = Array.from(root.querySelectorAll('span.nv-comment[data-comment-id]')).find(span => span.dataset.commentId === commentId);
    if (!node) return;
    node.classList.add('nv-comment-active');
    if (doScroll !== false) {
        window.cancelWritingReveal?.();
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
}

// ── Footnotes ──────────────────────────────────────────────────
//
// A footnote's number is not a property of the note: it is where its marker
// stands in the prose. Every message that changes the markers therefore carries
// the whole ordered list, because a note inserted ahead of an existing one
// changes that one's number too. Reporting only the new note's number is what
// put two footnotes on "1".
function renumberFootnotes() {
    var root = window.NovalistWritingDocument?.enabled ? window.getWritingSceneRoot() : window.NovalistEditorState.editor;
    var sups = root.querySelectorAll('sup.nv-fn[data-fn-id]');
    var i = 1;
    sups.forEach(function (sup) { sup.textContent = i; i++; });
    return Array.from(sups).map(function (s) { return s.getAttribute('data-fn-id'); });
}

Object.assign(window, {
    wrapSelectionAsComment,
    clearCommentMark,
    removeCommentSpan,
    scrollToComment,
    renumberFootnotes
});
