'use strict';

// ── Suggestion mode ─────────────────────────────────────────────
//
// With it on, typing does not change the prose - it proposes a change. New
// words go in as <ins> and deleted ones are marked <del> rather than removed,
// so the author can see what an editor is asking for and answer it a piece at
// a time. The marks live in the prose itself, so they travel with the scene.

let suggestionMode = false;

let suggestionAuthor = '';

window.setSuggestionMode = function (on, author) {
    suggestionMode = !!on;
    suggestionAuthor = author || '';
    window.NovalistEditorState.editor.classList.toggle('nv-suggesting', suggestionMode);
};

/**
 * Takes the writer to a suggested edit and says which one.
 *
 * An empty id means the first one in the scene, which is what "there are two
 * waiting in this scene" resolves to when it is followed. The marks are already
 * drawn in the prose, but a scene is long: being told a scene has edits and
 * being shown one of them are different things.
 */
window.scrollToSuggestionById = function (changeId) {
    var root = window.getWritingServiceRoot?.() || window.NovalistEditorState.editor;
    var node = changeId
        ? root.querySelector('[data-nl-change="' + CSS.escape(changeId) + '"]')
        : root.querySelector('ins[data-nl-change], del[data-nl-change]');
    if (!node) return;
    window.cancelWritingReveal?.();
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.add('nv-change-flash');
    setTimeout(function () { node.classList.remove('nv-change-flash'); }, 1400);
};

const suggestionPopup = document.getElementById('suggestion-popup');

function showSuggestionPopup(markEl) {
    if (!suggestionPopup || !markEl) return;
    const changeId = markEl.getAttribute('data-nl-change');
    if (!changeId) return;
    suggestionPopup.dataset.changeId = changeId;
    const labels = window.NovalistEditorState.contextMenuLabels || {};
    const isIns = markEl.tagName.toLowerCase() === 'ins';
    const author = markEl.getAttribute('data-nl-author') || '';
    const kindLabel = isIns
        ? (labels.suggestionInserted || 'Suggested insertion')
        : (labels.suggestionDeleted || 'Suggested deletion');
    const metaEl = suggestionPopup.querySelector('.sp-meta');
    if (metaEl) metaEl.textContent = author ? `${kindLabel} · ${author}` : kindLabel;
    const acceptBtn = suggestionPopup.querySelector('.sp-accept');
    const rejectBtn = suggestionPopup.querySelector('.sp-reject');
    if (acceptBtn) acceptBtn.textContent = labels.acceptSuggestion || 'Accept';
    if (rejectBtn) rejectBtn.textContent = labels.rejectSuggestion || 'Reject';

    const rect = markEl.getBoundingClientRect();
    suggestionPopup.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - 260)) + 'px';
    suggestionPopup.style.top = (rect.bottom + 6) + 'px';
    suggestionPopup.classList.add('visible');
    const ph = suggestionPopup.offsetHeight;
    if (rect.bottom + 6 + ph > window.innerHeight) {
        suggestionPopup.style.top = Math.max(4, rect.top - ph - 6) + 'px';
    }
}

function hideSuggestionPopup() {
    if (!suggestionPopup) return;
    suggestionPopup.classList.remove('visible');
    delete suggestionPopup.dataset.changeId;
}

window.showSuggestionPopup = showSuggestionPopup;
window.hideSuggestionPopup = hideSuggestionPopup;

if (suggestionPopup) {
    suggestionPopup.addEventListener('mousedown', (e) => e.preventDefault());
    suggestionPopup.querySelector('.sp-accept')?.addEventListener('click', () => {
        const id = suggestionPopup.dataset.changeId;
        if (id) window.resolveSuggestionInDom?.(id, true);
    });
    suggestionPopup.querySelector('.sp-reject')?.addEventListener('click', () => {
        const id = suggestionPopup.dataset.changeId;
        if (id) window.resolveSuggestionInDom?.(id, false);
    });
}

window.NovalistEditorState.editor.addEventListener('click', (e) => {
    const mark = e.target?.closest?.('ins[data-nl-change], del[data-nl-change]');
    if (mark && window.NovalistEditorState.editor.contains(mark)) {
        showSuggestionPopup(mark);
    } else {
        hideSuggestionPopup();
    }
});

window.NovalistEditorState.wrapper?.addEventListener('scroll', () => hideSuggestionPopup());
document.addEventListener('click', (e) => {
    if (suggestionPopup && !suggestionPopup.contains(e.target) && !e.target?.closest?.('ins[data-nl-change], del[data-nl-change]')) {
        hideSuggestionPopup();
    }
});

window.NovalistEditorState.editor.addEventListener('beforeinput', (e) => {
    if (e.defaultPrevented || window.NovalistEditorState.isSettingContent || window.isCompositionInput(e)) return;

    if (!suggestionMode) {
        if (e.inputType === 'insertText' && e.data) {
            if (window.breakOutOfSuggestionAtCaret?.(e.data)) {
                e.preventDefault();
                window.NovalistEditorState.editor.dispatchEvent(new Event('input'));
            }
        } else if (e.inputType === 'insertFromPaste' || e.inputType === 'insertParagraph') {
            window.breakOutOfSuggestionAtCaret?.();
        }
        return;
    }

    if (e.inputType === 'insertText' && e.data) {
        e.preventDefault();
        window.insertSuggested(e.data);
        window.NovalistEditorState.editor.dispatchEvent(new Event('input'));
        return;
    }

    if (/^delete(?:Content|Word)(?:Backward|Forward)$/.test(e.inputType)) {
        e.preventDefault();
        if (window.selectDeletionTarget(e) && window.markSelectionDeleted()) {
            window.NovalistEditorState.editor.dispatchEvent(new Event('input'));
        }
        return;
    }

    if (e.inputType === 'insertReplacementText' || e.inputType === 'insertFromPaste') {
        // A paste is many words at once; the same rule applies to all of them.
        const text = e.dataTransfer ? e.dataTransfer.getData('text/plain') : e.data;
        if (!text) return;
        e.preventDefault();
        window.insertSuggested(text);
        window.NovalistEditorState.editor.dispatchEvent(new Event('input'));
    }
}, true);

Object.defineProperties(window.NovalistEditorState, {
    suggestionAuthor: { get() { return suggestionAuthor; }, set(value) { suggestionAuthor = value; } },
    suggestionMode: { get() { return suggestionMode; }, set(value) { suggestionMode = value; } }
});
