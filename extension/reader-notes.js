import { requestNote } from './note-source.js';
import { NativeClient } from './native-client.js';
import { appendNoteTurn, clearNotes, createNote, deleteNote, readNotes, saveNoteText } from './notes-store.js';
import { formatNote } from './note-markdown.js';
import { createNotesView } from './notes-view.js';

export function createReaderNotes({ readPage, readSectionPage, showPage, onBusyChange }) {
  const client = new NativeClient();
  const updates = new BroadcastChannel('pdf-reader-note-updates');
  let book = null;
  let notes = [];
  let selectedId = null;
  let job = null;
  let discussion = null;
  let status = '';
  let retry = null;
  let readVersion = 0;
  const view = createNotesView({
    onSelect(id) {
      discussion = null;
      selectedId = id;
      status = '';
      retry = null;
      render();
    },
    onDelete: id => run('Удаляю заметку…', target => deleteNote(target.key, id), null, () => {
      notes = notes.filter(note => note.id !== id);
      selectedId = notes[0]?.id ?? null;
    }),
    onClear: () => run('Очищаю заметки…', target => clearNotes(target.key), null, () => {
      notes = [];
      selectedId = null;
    }),
    onPage: showPage,
    onSave: save,
    onApply: save,
    onDiscuss: discuss,
    onCancel: () => job?.abort(),
    onRetry: () => retry?.(),
  });

  function render() {
    view.render({ notes, selectedId, busy: Boolean(job), discussion, status, canRetry: Boolean(retry) });
  }

  async function refresh(target) {
    const version = ++readVersion;
    try {
      const records = await readNotes(target.key);
      if (book !== target || version !== readVersion) return;
      notes = records;
      if (!notes.some(note => note.id === selectedId)) selectedId = notes[0]?.id ?? null;
    } catch (error) {
      if (book !== target || version !== readVersion) return;
      status = 'Не удалось прочитать заметки. ' + error.message;
      retry ??= () => {
        status = '';
        retry = null;
        return refresh(target);
      };
    }
    render();
  }

  updates.onmessage = event => {
    if (book?.key === event.data) void refresh(book);
  };

  function setBook(target) {
    job?.abort();
    job = null;
    book = target;
    notes = [];
    selectedId = null;
    status = '';
    retry = null;
    discussion = null;
    view.reset();
    render();
    onBusyChange();
    if (book) void refresh(book);
  }

  function selectRecord(record) {
    notes = [record, ...notes.filter(note => note.id !== record.id)];
    selectedId = record.id;
  }

  async function run(label, execute, again, applyResult = selectRecord, pendingDiscussion = null) {
    if (!book || job) return false;
    const target = book;
    const controller = new AbortController();
    job = controller;
    discussion = pendingDiscussion;
    status = label;
    retry = null;
    render();
    onBusyChange();
    try {
      const record = await execute(target, controller.signal);
      updates.postMessage(target.key);
      if (book !== target) return false;
      applyResult(record);
      discussion = null;
      status = '';
      await refresh(target);
      return true;
    } catch (error) {
      if (book !== target) return false;
      status = controller.signal.aborted ? 'Запрос остановлен.' : error.message;
      if (error.name === 'NoteConflictError') await refresh(target);
      else retry = again;
      return false;
    } finally {
      if (job === controller) {
        job = null;
        render();
        onBusyChange();
      }
    }
  }

  function save(id, text, revision) {
    return run('Сохраняю заметку…', target => saveNoteText(target.key, id, text, revision));
  }

  function request(target, signal, input) {
    return requestNote({
      ...input, book: target, signal, readPage, readSectionPage,
      run: (prompt, options) => client.run(prompt, options),
      onStatus(message) {
        if (signal.aborted) return;
        status = message;
        view.updateStatus(message);
      },
    });
  }

  function discuss(id, question) {
    const note = notes.find(item => item.id === id);
    if (!note || !question.trim()) return Promise.resolve(false);
    let answer;
    let provider;
    const turnId = crypto.randomUUID();
    const pending = { id: turnId, noteId: id, question, text: '' };
    const submit = () => run('Формируется ответ…', async (target, signal) => {
      pending.text = answer ?? '';
      view.updateAnswer(pending.text);
      if (answer === undefined) {
        ({ answer } = await request(target, signal, {
          note, question,
          onDelta(text) {
            if (signal.aborted) return;
            pending.text += text;
            view.updateAnswer(pending.text);
          },
        }));
        provider = client.provider;
      }
      pending.text = answer;
      view.updateAnswer(answer);
      signal.throwIfAborted();
      return appendNoteTurn(target.key, id, { id: turnId, question, answer, provider });
    }, submit, selectRecord, pending);
    return submit();
  }

  function add(selection) {
    if (!selection || !book || job) return;
    view.open();
    let draft;
    const submit = () => run('Составляю заметку…', async (target, signal) => {
      if (!draft) {
        const { answer, source } = await request(target, signal, { selection });
        const text = formatNote(answer, source.section?.entry.title ?? 'Заметка к странице ' + source.pages[0]);
        draft = { id: crypto.randomUUID(), time: Date.now(), text, ...source };
      }
      signal.throwIfAborted();
      return createNote(target.key, draft);
    }, submit);
    return submit();
  }

  return { setBook, add, get hasDrafts() { return view.hasDrafts; }, get busy() { return Boolean(job); } };
}
