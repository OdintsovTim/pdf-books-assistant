import { savedSettings } from './model-settings.js';

const hostName = 'com.pdf_books_assistant.chrome';

export class NativeClient {
  #port = null;
  #pending = null;
  // The provider of the latest request. It signs the finished answer.
  provider;

  #connect() {
    if (this.#port) return this.#port;
    const port = chrome.runtime.connectNative(hostName);
    this.#port = port;
    port.onMessage.addListener((message) => {
      const pending = this.#pending;
      if (!pending || message.id !== pending.id) return;
      switch (message.type) {
        case 'delta':
          pending.onDelta?.(message.text);
          break;
        case 'done':
          pending.finish(null, message.text);
          break;
        case 'error':
          pending.finish(new Error(message.message));
          break;
        case 'cancelled':
          pending.finish(new DOMException('Запрос остановлен.', 'AbortError'));
          break;
      }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message ?? '';
      if (this.#port !== port) return;
      this.#port = null;
      let message = 'Соединение с локальным хостом прервалось. Повторите запрос.';
      if (/not found|not registered/i.test(detail)) {
        message = 'Chrome не нашёл локальный хост. Откройте Терминал в папке проекта, выполните ./host/install.sh и нажмите «Повторить».';
      } else if (/forbidden/i.test(detail)) {
        message = 'Chrome запретил этому расширению подключаться к хосту. Загрузите папку extension из проекта и повторно выполните ./host/install.sh.';
      } else if (/failed to start/i.test(detail)) {
        message = 'Chrome нашёл регистрацию, но не смог запустить хост. Выполните ./host/install.sh из текущей папки проекта и нажмите «Повторить».';
      }
      this.#pending?.finish(new Error(message));
    });
    return port;
  }

  async run(prompt, { signal, onDelta, synthesis = false } = {}) {
    const settings = (await savedSettings())[synthesis ? 'long' : 'short'];
    signal?.throwIfAborted();
    if (this.#pending) throw new Error('Дождитесь завершения текущего запроса.');
    this.provider = settings?.provider ?? 'codex';
    const port = this.#connect();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error, text) => {
        signal?.removeEventListener('abort', abort);
        this.#pending = null;
        if (error) reject(error);
        else if (typeof text !== 'string' || !text.trim()) reject(new Error('Модель вернула пустой ответ.'));
        else resolve(text);
      };
      const abort = () => {
        try {
          port.postMessage({ type: 'cancel', id });
        } catch {
          // The port can already have disconnected.
        }
        this.#port = null;
        port.disconnect();
        finish(signal.reason);
      };
      this.#pending = { id, onDelta, finish };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        port.postMessage({ type: 'run', id, prompt, synthesis, settings });
      } catch {
        finish(new Error('Не удалось отправить запрос локальному хосту.'));
      }
    });
  }
}
