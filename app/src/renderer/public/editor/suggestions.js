'use strict';

function newChangeId() {
    // Unique within the scene, which is all an id has to be: it names one edit
    // out of the ones in front of the author.
    return 'c' + Math.random().toString(36).slice(2, 10);
}

function suggestionAttributes(el) {
    el.setAttribute('data-nl-change', newChangeId());
    el.setAttribute('data-nl-author', window.NovalistEditorState.suggestionAuthor);
    el.setAttribute('data-nl-at', new Date().toISOString());
}

/** The <ins> the caret is already inside, if it belongs to this author. */
function currentInsertion() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    let node = sel.getRangeAt(0).startContainer;
    if (node.nodeType === 3) node = node.parentNode;
    const ins = node && node.closest ? node.closest('ins[data-nl-change]') : null;
    if (!ins) return null;
    return ins.getAttribute('data-nl-author') === window.NovalistEditorState.suggestionAuthor ? ins : null;
}

/** Types text as a suggestion, continuing the current run where there is one. */
function insertSuggested(text) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);

    // Typing over a selection is a replacement: the old words are proposed for
    // deletion rather than thrown away.
    if (!range.collapsed) markSelectionDeleted();

    const open = currentInsertion();
    if (open) {
        document.execCommand('insertText', false, text);
        return;
    }

    const ins = document.createElement('ins');
    suggestionAttributes(ins);
    ins.textContent = text;
    const at = window.getSelection().getRangeAt(0);
    at.insertNode(ins);

    const after = document.createRange();
    after.setStart(ins.firstChild, ins.firstChild.length);
    after.collapse(true);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(after);
}

/**
 * Marks whatever is selected as deleted, leaving the words in place.
 *
 * Text this author just suggested is taken back out instead of being marked:
 * proposing to delete your own unaccepted insertion is a round trip nobody
 * wants to read.
 */
function markSelectionDeleted() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.getRangeAt(0).collapsed) return false;

    const scenes = window.NovalistWritingDocument?.enabled ? window.writingSelectedRanges() : [];
    if (scenes.length > 1) {
        let caret = null;
        for (const { range } of scenes) {
            sel.removeAllRanges();
            sel.addRange(range);
            if (markSelectionDeleted() && !caret) caret = sel.getRangeAt(0).cloneRange();
        }
        if (caret) { sel.removeAllRanges(); sel.addRange(caret); }
        return !!caret;
    }

    const range = sel.getRangeAt(0);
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
    if (slices.length === 0) return false;

    const author = window.NovalistEditorState.suggestionAuthor;
    const changeId = newChangeId();
    const at = new Date().toISOString();
    let changed = false;
    let caretNode = null;
    let caretOffset = 0;

    // Walk in reverse so splitting/removing later text nodes never invalidates earlier slices.
    for (let i = slices.length - 1; i >= 0; i--) {
        const { node: tn, start, end } = slices[i];
        const ownIns = tn.parentElement?.closest('ins[data-nl-change]');
        if (ownIns && ownIns.getAttribute('data-nl-author') === author) {
            // Drop this author's own pending insertion directly instead of wrapping it in <del>.
            tn.data = tn.data.slice(0, start) + tn.data.slice(end);
            changed = true;
            if (!ownIns.textContent && !ownIns.querySelector('img,hr,br')) {
                const parent = ownIns.parentNode;
                const index = Array.prototype.indexOf.call(parent.childNodes, ownIns);
                parent.removeChild(ownIns);
                if (!caretNode) { caretNode = parent; caretOffset = index; }
            } else if (!caretNode) {
                caretNode = tn;
                caretOffset = start;
            }
            continue;
        }
        const existingDel = tn.parentElement?.closest('del[data-nl-change]');
        if (existingDel) {
            if (!caretNode) {
                const parent = existingDel.parentNode;
                caretNode = parent;
                caretOffset = Array.prototype.indexOf.call(parent.childNodes, existingDel) + 1;
            }
            continue;
        }
        let target = tn;
        if (end < target.data.length) target.splitText(end);
        if (start > 0) target = target.splitText(start);
        const del = document.createElement('del');
        del.setAttribute('data-nl-change', changeId);
        del.setAttribute('data-nl-author', author);
        del.setAttribute('data-nl-at', at);
        target.parentNode.insertBefore(del, target);
        del.appendChild(target);
        changed = true;
        if (!caretNode) {
            const parent = del.parentNode;
            caretNode = parent;
            caretOffset = Array.prototype.indexOf.call(parent.childNodes, del) + 1;
        }
    }

    if (caretNode && caretNode.isConnected) {
        const after = document.createRange();
        after.setStart(caretNode, Math.min(caretOffset, caretNode.nodeType === Node.TEXT_NODE ? caretNode.data.length : caretNode.childNodes.length));
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
    }
    return changed;
}

/** Selects the text the native deletion would remove so it can be marked. */
function selectDeletionTarget(event) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return false;
    if (!sel.getRangeAt(0).collapsed) return true;
    const target = event.getTargetRanges?.()[0];
    if (target) {
        sel.setBaseAndExtent(target.startContainer, target.startOffset, target.endContainer, target.endOffset);
    } else {
        sel.modify('extend', event.inputType.endsWith('Backward') ? 'backward' : 'forward',
            event.inputType.startsWith('deleteWord') ? 'word' : 'character');
    }
    return !sel.getRangeAt(0).collapsed;
}

/** Resolves one tracked suggestion in the live DOM (accept or reject) and notifies input. */
function resolveSuggestionInDom(changeId, accept) {
    if (!changeId) return false;
    const root = window.getWritingServiceRoot?.() || window.NovalistEditorState.editor;
    const selector = '[data-nl-change="' + CSS.escape(changeId) + '"]';
    const nodes = Array.from(root.querySelectorAll(selector));
    if (nodes.length === 0) return false;
    const savedSelection = window.captureProofingSelection?.();
    for (const node of nodes) {
        const tag = node.tagName.toLowerCase();
        const keepText = (tag === 'ins' && accept) || (tag === 'del' && !accept);
        const parent = node.parentNode;
        if (!parent) continue;
        if (keepText) {
            while (node.firstChild) parent.insertBefore(node.firstChild, node);
            parent.removeChild(node);
        } else {
            parent.removeChild(node);
        }
    }
    root.normalize();
    window.restoreProofingSelection?.(savedSelection);
    window.hideSuggestionPopup?.();
    window.NovalistEditorState.editor.dispatchEvent(new Event('input'));
    return true;
}

/**
 * Unwraps <ins> or <del> tracked-suggestion tags intersecting the current
 * selection when the user clears underline/strikethrough outside Suggestion Mode.
 */
function unwrapSuggestionsInSelection(tagName) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return false;
    const range = sel.getRangeAt(0);
    const root = window.getWritingServiceRoot?.() || window.NovalistEditorState.editor;
    if (!root.contains(range.startContainer) && !root.contains(range.endContainer)) return false;
    const selector = tagName + '[data-nl-change]';
    const matches = new Set();
    const collect = (node) => {
        const el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
        const found = el?.closest?.(selector);
        if (found && root.contains(found)) matches.add(found);
    };
    collect(range.startContainer);
    collect(range.endContainer);
    if (!range.collapsed) {
        for (const el of root.querySelectorAll(selector)) {
            if (range.intersectsNode(el)) matches.add(el);
        }
    }
    if (matches.size === 0) return false;
    const savedSelection = window.captureProofingSelection?.();
    for (const el of matches) {
        const parent = el.parentNode;
        if (!parent) continue;
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
    }
    root.normalize();
    window.restoreProofingSelection?.(savedSelection);
    window.hideSuggestionPopup?.();
    return true;
}

/**
 * Outside Suggestion Mode, typing at the edge of an <ins> or <del> must write
 * plain prose beside it. Moving the caret alone is not enough: Chromium
 * canonicalizes a position just after an inline element back into it and the
 * keystroke would extend the suggestion. With {@code text}, the text is inserted
 * as its own node outside the mark and the caret placed after it; without, the
 * caret is only moved (paste and paragraph breaks keep their native handling).
 * Returns true when it acted.
 */
function breakOutOfSuggestionAtCaret(text) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    const el = range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const mark = el?.closest?.('ins[data-nl-change], del[data-nl-change]');
    if (!mark || !mark.parentNode) return false;

    const before = document.createRange();
    before.selectNodeContents(mark);
    before.setEnd(range.startContainer, range.startOffset);
    const atStart = before.toString().length === 0;

    const after = document.createRange();
    after.selectNodeContents(mark);
    after.setStart(range.startContainer, range.startOffset);
    const atEnd = after.toString().length === 0;

    if (!atStart && !atEnd) return false;
    const nextRange = document.createRange();
    if (text) {
        const neighbour = atEnd ? mark.nextSibling : mark.previousSibling;
        if (neighbour && neighbour.nodeType === Node.TEXT_NODE) {
            const at = atEnd ? 0 : neighbour.length;
            neighbour.insertData(at, text);
            nextRange.setStart(neighbour, at + text.length);
        } else {
            const node = document.createTextNode(text);
            mark.parentNode.insertBefore(node, atEnd ? mark.nextSibling : mark);
            nextRange.setStart(node, text.length);
        }
    } else if (atEnd) {
        nextRange.setStartAfter(mark);
    } else {
        nextRange.setStartBefore(mark);
    }
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);
    return true;
}

Object.assign(window, {
    newChangeId,
    suggestionAttributes,
    currentInsertion,
    insertSuggested,
    markSelectionDeleted,
    selectDeletionTarget,
    resolveSuggestionInDom,
    unwrapSuggestionsInSelection,
    breakOutOfSuggestionAtCaret
});
