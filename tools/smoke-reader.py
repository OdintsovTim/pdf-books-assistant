"""Offline reader smoke test. Requires Python Playwright and its Chromium browser."""

import argparse
import json
import mimetypes
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright


EXTENSION = Path(__file__).resolve().parents[1] / "extension"
ORIGIN = "http://127.0.0.1"

# Capture exactly what leaves the reader at the Chrome Native Messaging boundary.
NATIVE_MOCK = """
window.runs = [];
window.cancellations = [];
window.answerMode = 'answer';
const runtime = {
  getURL: path => new URL(path, location.href).href,
  async sendMessage(message) {
    if (window.sendToTestWorker) return window.sendToTestWorker(message);
    if (message.type !== 'library-metadata') throw Error('Unexpected runtime message');
    try {
      const storage = await import('/library-metadata.js');
      return {result: await storage.enqueueLibraryRequest(message.request)};
    } catch (error) {
      return {error: error.message};
    }
  },
  async sendNativeMessage(name, message) {
    if (message.type !== 'models') throw Error('Unexpected message ' + message.type);
    return {
      type: 'models', id: message.id,
      providers: [
        {provider: 'codex', name: 'Codex', models: [
          {model: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'max']},
          {model: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low', 'medium']},
        ]},
        window.claudeMissing
          ? {provider: 'claude', name: 'Claude', models: [], error: 'Claude CLI не найден.'}
          : {provider: 'claude', name: 'Claude', models: [
              {model: 'opus', name: 'Opus', efforts: ['low', 'medium', 'high']},
              {model: 'haiku', name: 'Haiku', efforts: ['low', 'medium', 'high']},
            ]},
      ],
      defaults: {
        short: {provider: 'codex', model: 'gpt-6.3-astra', effort: 'medium'},
        long: {provider: 'codex', model: 'gpt-6.3-astra', effort: 'high'},
      },
    };
  },
  connectNative(name) {
    if (name !== 'com.pdf_books_assistant.chrome') throw Error('Unexpected host ' + name);
    let onMessage, onDisconnect;
    const notesFrames = [];
    return {
      onMessage: { addListener(fn) { onMessage = fn; } },
      onDisconnect: { addListener(fn) { onDisconnect = fn; } },
      disconnect() { queueMicrotask(onDisconnect); },
      postMessage(message) {
        const {type, id, prompt} = message;
        if (type.startsWith('book-')) {
          if (!window.bookHost) throw Error('Unexpected book transfer');
          window.bookHost(message).then(onMessage, error => onMessage({type:'error', id, message:String(error)}));
          return;
        }
        if (type === 'notes-chunk') {
          notesFrames.push(message);
          return;
        }
        if (type === 'notes-end') {
          if (window.notesHost) {
            window.notesHost([...notesFrames, message]).then(frames => frames.forEach(onMessage),
              error => onMessage({type:'error', id, message:String(error)}));
          } else {
            // Reader-only smoke tests open books with an empty notes library.
            const request = JSON.parse(notesFrames.map(frame => frame.text).join(''));
            let result;
            switch (request.action) {
              case 'read': case 'libraryList': result = []; break;
              case 'libraryHas': result = true; break;
              case 'libraryVisit': result = {...request, page: 1}; break;
              case 'libraryPosition': result = true; break;
              default: throw Error('Unexpected storage action ' + request.action);
            }
            queueMicrotask(() => {
              onMessage({type:'notes-chunk', id, text: JSON.stringify({result})});
              onMessage({type:'notes-end', id});
            });
          }
          return;
        }
        if (type === 'cancel') {
          window.cancellations.push(id);
          return;
        }
        if (type !== 'run') throw Error('Unexpected request ' + type);
        if (window.answerMode === 'missing') {
          queueMicrotask(() => {
            runtime.lastError = {message: 'Specified native messaging host not found.'};
            onDisconnect();
            delete runtime.lastError;
          });
          return;
        }
        window.runs.push(prompt);
        (window.runSettings ??= []).push(message.settings);
        if (window.answerMode === 'hold') return;
        if (window.answerMode === 'stream') {
          let answer = '';
          window.emitPart = text => { answer += text; onMessage({type: 'delta', id, text}); };
          window.finishStream = () => onMessage({type: 'done', id, text: answer});
          window.failStream = () => onMessage({type: 'error', id, message: 'Тестовая ошибка потока'});
          return;
        }
        queueMicrotask(() => {
          onMessage({type: 'delta', id, text: 'Тестовый ответ'});
          const text = window.mockAnswer?.(message) ?? 'Тестовый ответ [p:2] [p:3].';
          onMessage({type: 'done', id, text});
        });
      }
    };
  }
};
Object.defineProperty(window.chrome ??= {}, 'runtime', {value: runtime});
Object.defineProperty(window.chrome, 'storage', {value: {local: {
  async get(key) {
    const value = localStorage.getItem('storage:' + key);
    return value === null ? {} : {[key]: JSON.parse(value)};
  },
  async set(values) {
    for (const [key, value] of Object.entries(values)) localStorage.setItem('storage:' + key, JSON.stringify(value));
  },
}}});
"""


def serve_extension(route):
    url = urlsplit(route.request.url)
    if url.netloc != "127.0.0.1":
        route.abort()
        return
    path = (EXTENSION / unquote(url.path).lstrip("/")).resolve()
    if not path.is_relative_to(EXTENSION) or not path.is_file():
        route.fulfill(status=404)
        return
    types = {".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm"}
    route.fulfill(path=path, content_type=types.get(path.suffix) or mimetypes.guess_type(path)[0]
                  or "application/octet-stream")


def make_book(browser, destination):
    page = browser.new_page()
    page.set_content("""
      <meta charset="utf-8"><style>
        @page {size: A4; margin: 24mm} section + section {break-before: page}
      </style>
      <section><h1>Введение</h1><p>Задача книги состоит в изучении деревьев.</p></section>
      <section><h1>Деревья</h1><p>Берёза отличается белой корой.</p></section>
      <section><svg width="50" height="50"><circle cx="25" cy="25" r="20"/></svg></section>
      <section><h1>Заключение</h1><p>Осина размножается корневыми отпрысками.</p></section>
    """)
    page.pdf(path=destination, prefer_css_page_size=True)
    page.close()


def prompt_log(page, start=0):
    prompts = page.evaluate("start => window.runs.slice(start)", start)
    return [json.loads(prompt.split("Данные в JSON:\n", 1)[1]) for prompt in prompts]


def prompt_data(page):
    return prompt_log(page, -1)[0]


def exercise_reader(page, book):
    page.goto(ORIGIN + "/reader.html")
    with page.expect_file_chooser() as picker:
        page.locator("#empty-open-file").click()
    picker.value.set_files(book)
    expect(page.locator("#page-count")).to_contain_text("4")
    expect(page.locator('[data-page-number="1"] canvas')).to_be_attached()

    page.set_viewport_size({"width": 1490, "height": 980})
    page.locator("#zoom-in").click()
    reader = page.locator("#pdf-pages")
    page.wait_for_function("""() => {
      const reader = document.querySelector('#pdf-pages');
      const spare = reader.clientWidth - reader.querySelector('.pdf-page').offsetWidth;
      return spare >= 0 && spare < 48;
    }""")
    assert reader.evaluate("el => el.scrollWidth === el.clientWidth")
    reader.hover()
    page.mouse.wheel(40, 250)
    page.wait_for_function("document.querySelector('#pdf-pages').scrollTop > 0")
    assert reader.evaluate("el => el.scrollLeft === 0")
    page.locator("#zoom-in").click()
    assert reader.evaluate("el => { el.scrollLeft = 40; return el.scrollLeft > 0; }")
    page.locator("#zoom-reset").click()
    page.set_viewport_size({"width": 1360, "height": 980})

    page.locator("#toggle-search").click()
    page.locator("#search-query").fill("Берёза")
    page.locator("#search-query").press("Enter")
    page.locator("#search-results button").click()
    expect(page.locator("#page-number")).to_have_value("2")
    phrase = page.locator('[data-page-number="2"] .textLayer span').filter(has_text="Берёза").first
    phrase.evaluate("""el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.setEnd(el.firstChild, "Берёза".length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }""")
    expect(page.locator("#selection-text")).to_contain_text("Берёза")
    page.evaluate("window.answerMode = 'missing'")
    page.locator("#explain").click()
    expect(page.locator("#selection-context")).to_be_hidden(timeout=1000)
    expect(page.locator("#messages")).to_contain_text("./host/install.sh")
    page.evaluate("window.answerMode = 'answer'")
    page.get_by_role("button", name="Повторить").click()
    citation = page.locator("#messages a").first
    expect(citation).to_have_attribute("href", "#page=2")
    citation.click()
    explanation = prompt_data(page)
    assert explanation["mode"] == "explain"
    source = explanation["source"]
    assert source["pages"][0]["text"] == "Берёза"
    assert any(p["side"] == "after" and p["page"] == 2 and "белой корой" in p["text"] for p in source["context"])
    assert any(p["side"] == "before" and p["page"] == 1 and "Введение" in p["text"] for p in source["context"])

    expect(page.locator("#selection-context")).to_be_hidden()
    page.locator("#use-current-page").check()
    page.locator("#page-number").fill("3")
    page.locator("#page-number").press("Enter")
    page.locator("#question").fill("Что изображено на этой странице?")
    page.locator("#send-question").click()
    expect(page.locator("#messages")).to_contain_text("нет извлекаемого текста")
    assert page.evaluate("window.runs.length") == 1

    page.locator("#zoom-out").click()
    page.locator("#zoom-out").click()
    expect(page.locator("#zoom-reset")).to_have_text("50%")
    page.locator("#page-number").fill("4")
    page.locator("#page-number").press("Enter")
    # Let scroll and layout settle before asking about the current page.
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
    page.locator("#question").fill("Что сказано на последней странице?")
    page.locator("#send-question").click()
    page.wait_for_function("window.runs.length === 2")
    current_page = prompt_data(page)
    assert current_page["mode"] == "question"
    assert "Осина" in current_page["source"]["pages"][0]["text"], "Wrong page sent to Codex at 50% zoom"
    expect(page.locator("#page-number")).to_have_value("4")

    page.evaluate("window.answerMode = 'hold'")
    page.locator("#question").fill("Пример")
    page.locator("#send-question").click()
    page.wait_for_function("window.runs.length === 3")
    page.locator("#stop").click()
    page.wait_for_function("window.cancellations.length === 1")

    page.evaluate("window.answerMode = 'answer'")
    page.locator("#summary-panel > summary").click()
    page.locator("#summary-range").fill("4–2")
    expect(page.locator("#summarize")).to_be_disabled()
    expect(page.locator("#explain-range")).to_be_disabled()
    page.locator("#summary-range").fill("2–4")
    expect(page.locator("#explain-range")).to_be_enabled()
    page.locator("#summarize").click()
    page.wait_for_function("window.runs.length === 4")
    expect(page.locator("#stop")).to_be_hidden()
    summary = prompt_data(page)
    assert summary["mode"] == "summary" and summary["missingCount"] == 1
    assert [item["page"] for item in summary["group"]] == [2, 4]
    assert "Берёза" in summary["group"][0]["text"] and "Осина" in summary["group"][1]["text"]
    answer = page.locator(".message-assistant").last
    expect(answer).to_contain_text("Текст не извлечён: стр. 3")
    expect(answer).not_to_contain_text("[PDF 3]")
    expect(answer.locator('a[href="#page=2"]')).to_have_count(1)
    expect(answer.locator('a[href="#page=3"]')).to_have_count(0)
    # The book can be moved or renamed. Completed exchanges survive reopening.
    renamed = book.with_name("Та же книга.pdf")
    renamed.write_bytes(book.read_bytes())
    page.reload()
    page.locator("#file-picker").set_input_files(renamed)
    expect(page.locator(".follow-up")).to_have_count(3)
    expect(page.locator("#question-source")).to_contain_text("Пересказ")
    page.locator("#question").fill("Как связаны эти идеи?")
    page.locator("#send-question").click()
    expect(page.locator(".follow-up")).to_have_count(4)
    data = prompt_data(page)
    # Page 4 was not cited in the summary, but is still part of the source after reopening.
    assert data["mode"] == "question" and data["question"] == "Как связаны эти идеи?"
    assert data["group"] == summary["group"] and data["missingCount"] == 1
    assert len(data["history"]) == 2
    assert all("последней странице" not in item["text"] for item in data["history"])

    # Explicitly return to an earlier answer after the summary.
    page.locator(".follow-up").first.click()
    page.locator("#question").fill("Объясни проще")
    sent = page.evaluate("window.runs.length")
    page.locator("#question").press("Shift+Enter")
    expect(page.locator("#question")).to_have_value("Объясни проще\n")
    assert page.evaluate("window.runs.length") == sent
    page.locator("#question").press("Enter")
    expect(page.locator(".follow-up")).to_have_count(5)
    data = prompt_data(page)
    assert data["mode"] == "question"
    assert data["source"]["pages"][0]["text"].startswith("Берёза")
    assert len(data["history"]) == 2

    # A second selection on the same page starts its own discussion.
    page.locator("#messages a").first.click()
    heading = page.locator('[data-page-number="2"] .textLayer span').filter(has_text="Деревья").first
    heading.evaluate("""el => {
      const range = document.createRange(); range.selectNodeContents(el);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    }""")
    expect(page.locator("#selection-text")).to_contain_text("Деревья")
    page.locator("#explain").click()
    expect(page.locator(".follow-up")).to_have_count(6)
    assert prompt_data(page)["history"] == []

    # The same filename with different bytes must open a separate conversation.
    other = {"name": renamed.name, "mimeType": "application/pdf", "buffer": book.read_bytes() + b"\n% second edition\n"}
    page.locator("#file-picker").set_input_files(other)
    expect(page.locator("#chat-empty")).to_be_visible()
    expect(page.locator("#question")).to_be_enabled()
    expect(page.locator(".message")).to_have_count(0)
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator(".follow-up")).to_have_count(6)

    # Two tabs using one book must see new turns and clear the same transcript.
    second = page.context.new_page()
    second.goto(ORIGIN + "/reader.html")
    second.locator("#file-picker").set_input_files(book)
    expect(second.locator(".follow-up")).to_have_count(6)
    second.locator("#question").fill("Уточнение из другой вкладки")
    second.locator("#send-question").click()
    expect(page.locator(".follow-up")).to_have_count(7)
    second.once("dialog", lambda d: d.dismiss())
    second.locator("#clear-chat").click()
    expect(second.locator(".follow-up")).to_have_count(7)
    second.once("dialog", lambda d: d.accept())
    second.locator("#clear-chat").click()
    expect(page.locator(".message")).to_have_count(0)
    second.close()
    page.reload()
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator("#question")).to_be_enabled()
    expect(page.locator(".message")).to_have_count(0)
    page.evaluate("window.answerMode = 'stream'")
    page.locator("#question").fill("Длинный ответ для проверки прокрутки")
    page.locator("#question").press("Enter")
    page.wait_for_function("typeof window.emitPart === 'function'")
    log = page.locator("#messages")
    top = log.evaluate("el => el.scrollTop")
    for _ in range(45):
        page.evaluate("window.emitPart('Следующая строка ответа.\\n')")
    assert log.evaluate("el => el.scrollHeight > el.clientHeight")
    assert log.evaluate("el => el.scrollTop") == top, "New text moved the start of the answer"

    # Read near the end where the old 160 px threshold used to override the reader.
    top = log.evaluate("el => el.scrollTop = el.scrollHeight - el.clientHeight - 80")
    page.evaluate("window.emitPart('Ещё одна строка.\\n')")
    assert log.evaluate("el => el.scrollTop") == top, "A delta moved the reading position"
    page.evaluate("window.finishStream()")
    expect(page.locator("#stop")).to_be_hidden()
    assert log.evaluate("el => el.scrollTop") == top, "Final rendering moved the reading position"
    # Scroll back to a visible text line in the previous answer while a new answer arrives.
    page.locator("#question").fill("Продолжи")
    page.locator("#question").press("Enter")
    page.wait_for_function("window.runs.length === 2")
    page.evaluate("window.emitPart('Начало второго ответа.')")
    previous_top = log.evaluate("el => el.scrollTop")
    log.hover()
    page.mouse.wheel(0, -260)
    page.wait_for_function("top => document.querySelector('#messages').scrollTop < top", arg=previous_top)
    page.evaluate(r"""() => {
      const log = document.querySelector('#messages').getBoundingClientRect();
      const node = document.querySelector('.message-assistant .message-body').firstChild;
      const range = document.createRange();
      let offset = 0;
      for (const line of node.textContent.split('\n')) {
        if (!line) { offset++; continue; }
        range.setStart(node, offset);
        range.setEnd(node, offset + line.length);
        const rect = range.getBoundingClientRect();
        if (rect.top > log.top + 5 && rect.bottom < log.bottom) {
          window.readingLine = range;
          return;
        }
        offset += line.length + 1;
      }
      throw Error('Expected a visible line in the previous answer.');
    }""")
    line_top = page.evaluate("window.readingLine.getBoundingClientRect().top")
    page.evaluate("window.emitPart('Текст второго ответа. '.repeat(100))")
    assert page.evaluate("window.readingLine.getBoundingClientRect().top") == line_top
    page.evaluate("window.failStream()")
    expect(page.locator(".message-error").last).to_have_text("Тестовая ошибка потока")
    assert page.evaluate("window.readingLine.getBoundingClientRect().top") == line_top
    page.set_viewport_size({"width": 390, "height": 830})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def exercise_settings(page, book):
    page.goto(ORIGIN + "/reader.html")
    # Settings of version 0.1.1 have no provider.
    page.evaluate("""localStorage.setItem('storage:codexSettings', JSON.stringify({
      short: {model: 'gpt-6.3-astra', effort: 'medium'}, long: {model: 'gpt-6.3-astra', effort: 'high'},
    }))""")
    page.locator("#open-settings").click()
    expect(page.locator("#short-provider")).to_have_value("codex")
    expect(page.locator("#short-effort")).to_have_value("medium")
    page.locator("#short-provider").select_option("claude")
    expect(page.locator("#short-model")).to_have_value("opus")
    expect(page.locator("#short-effort")).to_have_value("medium")
    page.locator("#short-model").select_option("haiku")
    expect(page.locator("#long-effort")).to_have_value("high")
    page.locator("#long-model").select_option("gpt-6-luna")
    # Luna has no high level in this fixture, so the first supported level replaces it.
    expect(page.locator("#long-effort")).to_have_value("low")
    page.locator("#long-effort").select_option("medium")
    expect(page.locator("#settings-status")).to_contain_text("Сохранено")
    page.reload()
    page.locator("#open-settings").click()
    expect(page.locator("#long-model")).to_have_value("gpt-6-luna")
    expect(page.locator("#long-effort")).to_have_value("medium")
    page.evaluate("""async () => {
      const {NativeClient} = await import('./native-client.js');
      const client = new NativeClient();
      await client.run('short');
      await client.run('long', {synthesis: true});
    }""")
    assert page.evaluate("window.runSettings") == [
        {"provider": "claude", "model": "haiku", "effort": "medium"},
        {"provider": "codex", "model": "gpt-6-luna", "effort": "medium"},
    ]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.locator("#reset-settings").click()
    expect(page.locator("#long-model")).to_have_value("gpt-6.3-astra")
    expect(page.locator("#long-effort")).to_have_value("high")
    page.wait_for_function("localStorage.getItem('storage:codexSettings') === '{}'")

    page.locator("#short-provider").select_option("claude")
    expect(page.locator("#settings-status")).to_contain_text("Сохранено")
    page.locator("#close-settings").click()
    page.locator("#file-picker").set_input_files(book)
    expect(page.locator("#page-count")).to_contain_text("4")
    page.locator("#show-assistant").click()
    page.locator("#use-current-page").check()
    page.locator("#question").fill("Кто отвечает?")
    page.locator("#send-question").click()
    expect(page.locator(".message-assistant h3").last).to_have_text("Claude")
    page.reload()
    page.locator("#file-picker").set_input_files(book)
    page.locator("#show-assistant").click()
    expect(page.locator(".message-assistant h3").last).to_have_text("Claude")
    expect(page.locator(".message-assistant h3").first).to_have_text("Codex")

    page.evaluate("window.claudeMissing = true")
    page.locator("#open-settings").click()
    expect(page.locator("#settings-status")).to_contain_text("не найден")
    expect(page.locator("#short-provider")).to_have_value("claude")
    expect(page.locator("#long-provider option[value=claude]")).to_be_disabled()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="path to a Chromium executable")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="reader-smoke-") as work, sync_playwright() as playwright:
        browser = playwright.chromium.launch_persistent_context(
            str(Path(work) / "profile"), executable_path=args.chromium, headless=True,
            args=["--disable-crashpad-for-testing", "--single-process"],
            viewport={"width": 1360, "height": 980},
        )
        try:
            book = Path(work) / "Книга.pdf"
            make_book(browser, book)
            browser.route("**/*", serve_extension)
            browser.add_init_script(NATIVE_MOCK)
            page = browser.pages[0]
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            exercise_reader(page, book)
            exercise_settings(page, book)
            assert not errors, errors
        finally:
            browser.close()
    print("OK: PDF, search, selection, retry, citation, page context, cancel, summary, settings, mobile layout.")


if __name__ == "__main__":
    main()
