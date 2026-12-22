import { listModels as listClaude, runClaude } from './claude.mjs';
import { DEFAULTS, listModels as listCodex, runCodex } from './codex.mjs';
import { createBookTransfer, executeLibrary } from './library.mjs';

// Chrome Native Messaging uses four native-endian bytes followed by UTF-8 JSON.
// macOS on both supported architectures is little-endian.
const MAX_FRAME_BYTES = 512 * 1024;
const MAX_PROMPT_BYTES = 240 * 1024;
const MAX_REPLY_BYTES = 1024 * 1024;
let pending = Buffer.alloc(0);
let active;
let connected = true;
let noteRequest;
const bookTransfer = createBookTransfer();
const NOTE_CHUNK_LENGTH = 32 * 1024;

function send(message) {
  if (!connected) return;
  const payload = Buffer.from(JSON.stringify(message));
  if (payload.length > MAX_REPLY_BYTES) {
    send({ type: 'error', id: message.id, message: 'Ответ превышает размер сообщения Chrome.' });
    return;
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length);
  payload.copy(frame, 4);
  process.stdout.write(frame);
}

function disconnect() {
  connected = false;
  active?.controller.abort();
  bookTransfer.close();
  process.stdin.destroy();
}

async function start(id, { prompt, synthesis, settings }) {
  const controller = new AbortController();
  active = { id, controller };
  let outcome;
  try {
    // Settings saved by version 0.1.1 have no provider and mean Codex.
    const run = settings?.provider === 'claude' ? runClaude : runCodex;
    const text = await run(prompt, {
      signal: controller.signal,
      synthesis: synthesis === true,
      settings,
      onDelta: (text) => send({ type: 'delta', id, text }),
    });
    outcome = { type: 'done', id, text };
  } catch (error) {
    outcome = { type: 'error', id, message: error.message || 'Не удалось получить ответ.' };
  } finally {
    active = undefined;
  }
  send(controller.signal.aborted ? { type: 'cancelled', id } : outcome);
}

async function sendModels(id) {
  const describe = async (provider, name, list) => {
    try {
      return { provider, name, models: await list() };
    } catch (error) {
      return { provider, name, models: [], error: error.message };
    }
  };
  const providers = await Promise.all([
    describe('codex', 'Codex', listCodex),
    describe('claude', 'Claude', listClaude),
  ]);
  send({ type: 'models', id, providers, defaults: DEFAULTS });
}

async function finishNotes(id, chunks) {
  let envelope;
  try {
    const request = JSON.parse(chunks.join(''));
    if (typeof request.action === 'string' && request.action.startsWith('library')) {
      envelope = { result: executeLibrary(request) };
    } else {
      const { executeNotes } = await import('./notes.mjs');
      envelope = { result: await executeNotes(request) };
    }
  } catch (error) {
    envelope = { error: { name: error.name, message: error.message, note: error.note } };
  }
  const json = JSON.stringify(envelope);
  for (let offset = 0; offset < json.length;) {
    let end = Math.min(offset + NOTE_CHUNK_LENGTH, json.length);
    if (/[\uD800-\uDBFF]/.test(json[end - 1])) end--;
    send({ type: 'notes-chunk', id, text: json.slice(offset, end) });
    offset = end;
  }
  send({ type: 'notes-end', id });
}

function receive(message) {
  if (message?.type === 'ping') {
    send({ type: 'pong' });
    return;
  }
  const id = message?.id;
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(id)) {
    send({ type: 'error', id: null, message: 'Неверный идентификатор запроса.' });
    return;
  }
  if (typeof message.type === 'string' && message.type.startsWith('book-')) {
    try {
      send(bookTransfer.receive(message));
    } catch (error) {
      bookTransfer.close();
      send({ type: 'error', id, message: error.message });
    }
    return;
  }
  if (message.type === 'notes-chunk') {
    if (typeof message.text !== 'string' || message.text.length > NOTE_CHUNK_LENGTH ||
        (noteRequest && noteRequest.id !== id)) {
      send({ type: 'error', id, message: 'Некорректная часть запроса заметок.' });
      return;
    }
    noteRequest ??= { id, chunks: [] };
    noteRequest.chunks.push(message.text);
    return;
  }
  if (message.type === 'notes-end') {
    if (noteRequest?.id !== id) {
      send({ type: 'error', id, message: 'Хост не получил данные запроса заметок.' });
      return;
    }
    void finishNotes(id, noteRequest.chunks);
    noteRequest = undefined;
    return;
  }
  if (message.type === 'models') {
    void sendModels(id);
    return;
  }
  if (message.type === 'cancel') {
    if (active?.id === id) active.controller.abort();
    return;
  }
  if (message.type !== 'run' || typeof message.prompt !== 'string' || !message.prompt.trim() ||
      Buffer.byteLength(message.prompt) > MAX_PROMPT_BYTES) {
    send({ type: 'error', id, message: 'Запрос пустой, слишком большой или в неизвестном формате.' });
  } else if (active) {
    send({ type: 'error', id, message: 'Хост уже выполняет запрос в этой вкладке.' });
  } else {
    void start(id, message);
  }
}

process.stdin.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const length = pending.readUInt32LE();
    if (length > MAX_FRAME_BYTES || length === 0) {
      send({ type: 'error', id: null, message: 'Неверный размер сообщения Chrome.' });
      disconnect();
      return;
    }
    if (pending.length < 4 + length) return;
    const body = pending.toString('utf8', 4, 4 + length);
    pending = pending.subarray(4 + length);
    try {
      receive(JSON.parse(body));
    } catch {
      send({ type: 'error', id: null, message: 'Не удалось прочитать сообщение Chrome.' });
    }
  }
});

process.stdin.on('end', disconnect);
process.stdin.on('error', disconnect);
process.stdout.on('error', disconnect);
process.on('SIGTERM', disconnect);
process.on('SIGINT', disconnect);
