import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  checkSettings, CliError, EFFORTS, failure, INSTRUCTIONS, isModelName, MAX_ANSWER_BYTES, missing, stopProcess, timeoutFor,
} from './cli.mjs';

const claudeCommand = () => process.env.PDF_ASSISTANT_CLAUDE || 'claude';
const claudeFailure = (detail) => failure('Claude', 'claude auth login', detail);

// The CLI attaches files of its working directory that the prompt mentions as @name.
// An empty directory and --restricted keep local files out of the request.
const ARGUMENTS = [
  '--print', '--safe-mode', '--restricted', '--strict-mcp-config', '--tools', '',
  '--no-session-persistence', '--output-format', 'stream-json', '--verbose',
];

async function withClaude(extraArguments, use) {
  const cwd = await mkdtemp(join(tmpdir(), 'pdf-books-claude-'));
  let child;
  try {
    child = spawn(claudeCommand(), [...ARGUMENTS, ...extraArguments], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    return await use(child);
  } finally {
    if (child) await stopProcess(child);
    await rm(cwd, { recursive: true, force: true });
  }
}

function readModels(child) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new CliError('Claude не прислал список моделей вовремя.')), 20_000);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let stderr = '';
    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        if (message.type !== 'control_response') return;
        // "default" repeats another entry. Models without effort levels do not fit the settings form.
        resolve(message.response.response.models
          .filter((item) => item.value !== 'default' && isModelName(item.value) && item.supportedEffortLevels?.length)
          .map((item) => ({
            model: item.value,
            name: item.displayName,
            efforts: item.supportedEffortLevels.filter((effort) => EFFORTS.includes(effort)),
          })));
      } catch {
        reject(new CliError('Claude вернул список моделей в неожиданном формате. Обнови Claude CLI.'));
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4_096); });
    child.stdin.on('error', () => {});
    child.on('error', (error) => reject(error.code === 'ENOENT' ? missing('Claude') : claudeFailure(error.message)));
    child.on('close', () => {
      clearTimeout(timeout);
      reject(claudeFailure(stderr));
    });
    // This control request returns the model list and sends nothing to a model.
    child.stdin.write(JSON.stringify({
      type: 'control_request', request_id: 'models', request: { subtype: 'initialize' },
    }) + '\n');
  });
}

export function listModels() {
  return withClaude(['--input-format', 'stream-json'], readModels);
}

function readAnswer(child, { prompt, signal, onDelta, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let stderr = '';
    let streamedBytes = 0;
    let settled = false;
    const timeout = setTimeout(() => finish(new CliError('Claude не ответил вовремя. Повтори запрос.')), timeoutMs);
    const abort = () => finish(signal.reason);

    function finish(error, text) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
      lines.close();
      if (error) reject(error);
      else resolve(text);
    }

    function receive(message) {
      if (message.type === 'system' && message.subtype === 'init') {
        if (message.tools?.length !== 0 || message.mcp_servers?.length !== 0) {
          finish(new CliError('Claude не подтвердил отключение инструментов. Обнови Claude CLI.'));
        }
      } else if (message.type === 'stream_event') {
        const { type, delta } = message.event ?? {};
        if (type !== 'content_block_delta' || delta?.type !== 'text_delta') return;
        streamedBytes += Buffer.byteLength(delta.text);
        if (streamedBytes > MAX_ANSWER_BYTES) finish(new CliError('Ответ Claude слишком длинный.'));
        else onDelta(delta.text);
      } else if (message.type === 'result') {
        const text = typeof message.result === 'string' ? message.result.trim() : '';
        if (message.is_error || message.subtype !== 'success') {
          finish(claudeFailure([message.api_error_status, text].filter(Boolean).join(' ')));
        } else if (!text || Buffer.byteLength(text) > MAX_ANSWER_BYTES) {
          finish(new CliError('Claude вернул пустой или слишком длинный ответ.'));
        } else {
          finish(null, text);
        }
      }
    }

    lines.on('line', (line) => {
      if (settled) return;
      try {
        receive(JSON.parse(line));
      } catch {
        finish(new CliError('Claude вернул событие в неожиданном формате.'));
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4_096); });
    // An early exit also breaks this pipe. The close event then reports the reason.
    child.stdin.on('error', () => {});
    child.on('error', (error) => finish(error.code === 'ENOENT' ? missing('Claude') : claudeFailure(error.message)));
    child.on('close', () => finish(claudeFailure(stderr)));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else child.stdin.end(prompt);
  });
}

export async function runClaude(prompt, { signal, onDelta, settings }) {
  checkSettings(settings);
  signal.throwIfAborted();
  return withClaude([
    '--model', settings.model, '--effort', settings.effort,
    '--system-prompt', INSTRUCTIONS, '--include-partial-messages',
  ], (child) => readAnswer(child, { prompt, signal, onDelta, timeoutMs: timeoutFor(settings.effort) }));
}
