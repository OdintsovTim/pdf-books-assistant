import { providerName } from './model-settings.js';
import { formatNote, noteTitle, renderNoteMarkdown } from './note-markdown.js';
import { openBook, openNotes, submitOnEnter } from './reader-layout.js';

const $ = id => document.getElementById(id);

export function createNotesView({ onSave, onDelete, onClear, onDiscuss, onApply, onSelect, onCancel, onRetry, onPage }) {
  const drafts = new Map();
  const questions = new Map();
  const editor = $('note-text');
  const question = $('note-question');
  const pendingMessages = $('note-pending');
  const sentQuestion = $('note-sent-question');
  const liveAnswer = $('note-live-answer');
  const discussionControls = $('note-discussion-controls');
  const statusRow = $('note-status').parentElement;
  const statusHome = $('notes-empty');
  const list = $('note-list');
  const navigation = $('note-navigation');
  const preview = $('note-preview');
  const copyId = $('note-copy-id');
  let copyTimer;
  let selected = null;
  let editing = false;
  let listedNotes = null;
  let previewText = null;
  let liveText = null;
  let busy = false;
  let lastTurns = null;

  function updateButtons() {
    const draft = drafts.get(selected?.id);
    const conflict = draft && draft.base !== selected.text;
    $('note-conflict').hidden = !conflict;
    $('note-conflict').querySelector('p').textContent = conflict ? selected.text : '';
    $('note-save').textContent = conflict ? 'Сохранить мою версию' : 'Сохранить';
    $('note-save').disabled = busy || !draft || !editor.value.trim();
    $('note-revert').hidden = !draft;
    $('note-dirty-hint').hidden = !draft;
    $('note-send').disabled = busy || !selected || Boolean(draft) || !question.value.trim();
    for (const button of $('note-history').querySelectorAll('.note-apply')) {
      button.disabled = busy || Boolean(draft) || button.hasAttribute('data-applied');
    }
  }

  function showFields() {
    const text = drafts.get(selected?.id)?.text ?? selected?.text ?? '';
    if (text !== editor.value) editor.value = text;
    const pending = questions.get(selected?.id) ?? '';
    if (pending !== question.value) question.value = pending;
    $('note-edit-form').hidden = !editing;
    $('note-edit').hidden = editing;
    preview.hidden = editing;
    if (!editing) {
      $('note-edit').textContent = drafts.has(selected?.id) ? 'Продолжить редактирование черновика' : 'Редактировать';
      if (text !== previewText) {
        renderNoteMarkdown(preview, text);
        previewText = text;
      }
    }
    updateButtons();
  }

  function setEditing(active) {
    editing = active;
    showFields();
    if (!$('notes-panel').hidden) (editing ? editor : preview).focus();
  }

  function resetCopyLabel() {
    clearTimeout(copyTimer);
    copyId.textContent = 'Копировать ID';
  }

  copyId.addEventListener('click', async () => {
    const id = selected.id;
    let message;
    try {
      await navigator.clipboard.writeText(id);
      message = 'Скопировано';
    } catch {
      message = 'Не удалось скопировать';
    }
    if (selected?.id !== id) return;
    clearTimeout(copyTimer);
    copyId.textContent = message;
    copyTimer = setTimeout(resetCopyLabel, 2500);
  });
  $('note-edit').addEventListener('click', () => setEditing(true));
  $('note-finish').addEventListener('click', () => setEditing(false));
  editor.addEventListener('input', () => {
    if (!selected) return;
    if (editor.value.trim() === selected.text) drafts.delete(selected.id);
    else {
      const base = drafts.get(selected.id)?.base ?? selected.text;
      drafts.set(selected.id, { text: editor.value, base });
    }
    updateButtons();
  });
  question.addEventListener('input', () => {
    if (selected) questions.set(selected.id, question.value);
    updateButtons();
  });
  list.addEventListener('change', () => onSelect(list.value));
  navigation.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button && !busy) onSelect(button.dataset.noteId);
  });
  $('note-delete').addEventListener('click', () => onDelete(selected.id));
  $('notes-clear').addEventListener('click', () => {
    if (window.confirm('Удалить все заметки этой книги вместе с их обсуждениями? Это действие нельзя отменить.')) {
      void onClear();
    }
  });
  $('note-cancel').addEventListener('click', onCancel);
  $('note-retry').addEventListener('click', onRetry);
  $('note-revert').addEventListener('click', () => {
    drafts.delete(selected.id);
    showFields();
  });
  $('note-edit-form').addEventListener('submit', async event => {
    event.preventDefault();
    if ($('note-save').disabled) return;
    const { id, revision } = selected;
    if (await onSave(id, editor.value.trim(), revision) && selected?.id === id && !drafts.has(id)) {
      setEditing(false);
    }
  });
  submitOnEnter(question, $('note-send'));
  $('note-discuss-form').addEventListener('submit', event => {
    event.preventDefault();
    if ($('note-send').disabled) return;
    const { id } = selected;
    const message = question.value.trim();
    questions.delete(id);
    showFields();
    void onDiscuss(id, message);
  });

  function showTurns() {
    const history = $('note-history');
    history.replaceChildren();
    for (const turn of selected.turns) {
      for (const [author, content] of [['user', turn.question], ['assistant', turn.answer]]) {
        const message = document.createElement('article');
        message.className = 'message message-' + author;
        const heading = document.createElement('h4');
        heading.textContent = author === 'user' ? 'Вы' : providerName(turn.provider);
        const body = document.createElement('div');
        body.className = 'message-body';
        if (author === 'assistant') {
          body.classList.add('note-markdown');
          renderNoteMarkdown(body, content);
        } else {
          body.textContent = content;
        }
        message.append(heading, body);
        if (author === 'assistant') {
          const proposed = formatNote(content, noteTitle(selected.text) || 'Заметка к странице ' + selected.pages[0]);
          const apply = document.createElement('button');
          apply.type = 'button';
          apply.className = 'note-apply';
          apply.textContent = 'Заменить заметку этим ответом';
          apply.toggleAttribute('data-applied', proposed === selected.text);
          apply.addEventListener('click', () => onApply(selected.id, proposed, selected.revision));
          message.append(apply);
        }
        history.append(message);
      }
    }
  }

  function showNavigation(notes) {
    if (notes !== listedNotes) {
      const focused = navigation.contains(document.activeElement) && document.activeElement.dataset.noteId;
      list.replaceChildren();
      navigation.replaceChildren();
      for (const note of notes) {
        const title = noteTitle(note.text) || note.text.replace(/\s+/g, ' ').trim();
        const snippet = title.length > 100 ? title.slice(0, 100) + '…' : title;
        const pageLabel = 'PDF ' + note.pages[0];
        list.add(new Option(pageLabel + ' · ' + snippet, note.id));
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.noteId = note.id;
        const page = document.createElement('small');
        page.textContent = pageLabel;
        const label = document.createElement('span');
        label.textContent = snippet;
        button.append(page, label);
        navigation.append(button);
        if (note.id === focused) button.focus({ preventScroll: true });
      }
      listedNotes = notes;
    }
    list.value = selected?.id ?? '';
    for (const button of navigation.children) {
      button.disabled = busy;
      button.setAttribute('aria-current', String(button.dataset.noteId === selected?.id));
    }
  }

  function render({ notes, selectedId, busy: pending, discussion, status, canRetry }) {
    busy = Boolean(pending);
    list.disabled = busy;
    $('note-delete').disabled = busy;
    $('notes-clear').disabled = busy;
    const ids = new Set(notes.map(note => note.id));
    for (const id of drafts.keys()) if (!ids.has(id)) drafts.delete(id);
    for (const id of questions.keys()) if (!ids.has(id)) questions.delete(id);
    const oldId = selected?.id;
    selected = notes.find(note => note.id === selectedId);
    if (oldId !== selected?.id) resetCopyLabel();
    $('notes-empty').hidden = Boolean(selected) || busy;
    $('note-editor').hidden = !selected;
    const inline = discussion && selected?.id === discussion.noteId && !selected.turns.some(turn => turn.id === discussion.id);
    const newlySent = inline && !pendingMessages.isConnected;
    if (inline) {
      if (newlySent) $('note-turns').append(pendingMessages);
      sentQuestion.textContent = discussion.question;
      updateAnswer(discussion.text);
      if (statusRow.parentElement !== discussionControls) discussionControls.append(statusRow);
    } else {
      if (statusRow.parentElement !== statusHome.parentElement) statusHome.before(statusRow);
      pendingMessages.remove();
    }
    updateStatus(inline && busy && discussion.text ? '' : status);
    $('note-cancel').hidden = !busy;
    $('note-retry').hidden = !canRetry || busy;
    showNavigation(notes);
    if (!selected) {
      lastTurns = null;
      return;
    }
    if (drafts.get(selected.id)?.text.trim() === selected.text) drafts.delete(selected.id);
    if (oldId !== selected.id) {
      editing = drafts.has(selected.id);
      $('note-quote').closest('details').open = false;
      $('note-conflict').open = false;
      $('note-detail').scrollTop = 0;
      editor.scrollTop = 0;
    }
    $('note-quote').textContent = selected.quote;
    $('note-pages').replaceChildren(...selected.pages.map(page => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'PDF ' + page;
      button.addEventListener('click', () => {
        openBook();
        onPage(page);
        $('pdf-pages').focus({ preventScroll: true });
      });
      return button;
    }));
    if (oldId !== selected.id || lastTurns !== selected.turns) showTurns();
    lastTurns = selected.turns;
    showFields();
    if (newlySent) discussionControls.scrollIntoView({ block: 'nearest' });
  }

  function updateStatus(text) {
    $('note-status').textContent = text ?? '';
  }

  function updateAnswer(text) {
    if (liveText !== text) {
      renderNoteMarkdown(liveAnswer, text ?? '');
      liveText = text;
    }
    if (text && busy) updateStatus('');
  }

  function reset() {
    drafts.clear();
    questions.clear();
    editing = false;
    previewText = null;
    preview.replaceChildren();
    render({ notes: [], selectedId: null });
    editor.value = '';
    question.value = '';
    $('note-history').replaceChildren();
    $('note-quote').textContent = '';
    $('note-pages').replaceChildren();
  }

  return { render, reset, updateStatus, updateAnswer, open: openNotes, get hasDrafts() { return drafts.size > 0 || [...questions.values()].some(Boolean); } };
}
