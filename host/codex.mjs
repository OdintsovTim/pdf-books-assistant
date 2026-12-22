import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import {
  checkSettings, CliError, EFFORTS, failure, INSTRUCTIONS, MAX_ANSWER_BYTES, missing, stopProcess, timeoutFor,
} from './cli.mjs';

const exec = promisify(execFile);
const codexFailure = (detail) => failure('Codex', 'codex login', detail);
export const DEFAULTS = {
  short: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
  long: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
};
const CLIENT_INFO = { name: 'pdf_books_assistant', title: 'PDF Books Assistant', version: '0.1.0' };
const DISABLED_FEATURES = [
  'shell_tool', 'shell_snapshot', 'apps', 'plugins', 'hooks', 'memories',
  'browser_use', 'computer_use', 'code_mode', 'image_generation', 'multi_agent_v2',
  'request_permissions_tool', 'skill_mcp_dependency_install',
];

async function configuredMcpServers(command, cwd, signal) {
  try {
    const { stdout } = await exec(command, ['mcp', 'list', '--json'], {
      cwd, signal, timeout: 10_000, maxBuffer: 1024 * 1024,
    });
    const servers = JSON.parse(stdout);
    if (!Array.isArray(servers)) throw new Error('Invalid MCP list');
    return servers.map(({ name, transport }) => {
      if (!/^[a-z0-9_-]+$/i.test(name ?? '')) throw new Error('Invalid MCP server name');
      // The CLI validates transport fields before applying the user's config layer.
      // Supply an inert transport of the same type while disabling this server.
      let stub;
      if (transport?.type === 'stdio') stub = 'command="/usr/bin/false"';
      else if (transport?.type === 'streamable_http') stub = 'url="http://127.0.0.1:1/mcp"';
      else throw new Error('Unknown MCP transport');
      return 'mcp_servers.' + name + '={enabled=false,' + stub + '}';
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'ENOENT') {
      throw missing('Codex');
    }
    throw new CliError('Не удалось проверить конфигурацию инструментов Codex.');
  }
}

function streamTurn(child, { cwd, profile, prompt, signal, onDelta, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let stderr = '';
    let threadId;
    let turnId;
    let interruptTimer;
    let settled = false;
    let streamedBytes = 0;
    const streamed = new Map();
    const finalItems = new Map();
    const commentary = new Set();
    const timeout = setTimeout(() => finish(new CliError('Codex не ответил вовремя. Повтори запрос.')), timeoutMs);

    function finish(error, text) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', interrupt);
      clearTimeout(timeout);
      clearTimeout(interruptTimer);
      lines.close();
      if (error) reject(error);
      else resolve(text);
    }

    function send(message) {
      if (!settled && !child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n');
    }

    function request(method, params) {
      send({ id: method, method, params });
    }

    function interrupt() {
      if (!threadId || !turnId) {
        finish(signal.reason);
        return;
      }
      request('turn/interrupt', { threadId, turnId });
      interruptTimer = setTimeout(() => finish(signal.reason), 1_500);
    }

    function receiveReply(message) {
      if (message.error) {
        finish(signal.aborted ? signal.reason : codexFailure(message.error.message));
        return;
      }

      const result = message.result;
      switch (message.id) {
        case 'initialize':
          send({ method: 'initialized', params: {} });
          request('config/read', { cwd, includeLayers: false });
          break;
        case 'config/read': {
          const config = result?.config;
          if (!config || config.web_search !== 'disabled' ||
              DISABLED_FEATURES.some((name) => {
                const feature = config.features?.[name];
                return feature !== false && feature?.enabled !== false;
              }) ||
              Object.values(config.mcp_servers ?? {}).some((server) => server?.enabled !== false)) {
            finish(new CliError('Codex не подтвердил отключение инструментов.'));
            return;
          }
          request('thread/start', {
            cwd,
            approvalPolicy: 'never',
            permissions: profile,
            runtimeWorkspaceRoots: [],
            environments: [],
            ephemeral: true,
            developerInstructions: INSTRUCTIONS,
          });
          break;
        }
        case 'thread/start':
          threadId = result?.thread?.id;
          if (typeof threadId !== 'string' || result.thread.ephemeral !== true ||
              result.approvalPolicy !== 'never' || result.activePermissionProfile?.id !== profile) {
            finish(new CliError('Codex не подтвердил ограниченный режим. Обнови Codex CLI.'));
            return;
          }
          request('turn/start', { threadId, input: [{ type: 'text', text: prompt }], environments: [] });
          break;
        case 'turn/start':
          turnId ??= result?.turn?.id;
          break;
      }
    }

    function receiveEvent(method, params) {
      if (!threadId || params?.threadId !== threadId) return;
      if (method === 'turn/started') {
        turnId ??= params.turn?.id;
        return;
      }
      if (method === 'turn/completed') {
        if (turnId && params.turn?.id !== turnId) return;
        if (signal.aborted) {
          finish(signal.reason);
        } else if (params.turn?.status === 'completed') {
          for (const item of params.turn.items ?? []) collectFinalItem(item);
          const text = [...(finalItems.size ? finalItems : streamed).values()].join('\n\n').trim();
          if (!text || Buffer.byteLength(text) > MAX_ANSWER_BYTES) {
            finish(new CliError('Codex вернул пустой или слишком длинный ответ.'));
          } else {
            finish(null, text);
          }
        } else {
          finish(codexFailure(params.turn?.error?.message));
        }
        return;
      }
      if (signal.aborted || (turnId && params.turnId !== turnId)) return;
      if (method === 'item/started' && params.item?.type === 'agentMessage' && params.item.phase === 'commentary') {
        commentary.add(params.item.id);
      }
      if (method === 'item/agentMessage/delta' && !commentary.has(params.itemId) && typeof params.delta === 'string') {
        streamedBytes += Buffer.byteLength(params.delta);
        if (streamedBytes > MAX_ANSWER_BYTES) {
          finish(new CliError('Ответ Codex слишком длинный.'));
          return;
        }
        streamed.set(params.itemId, (streamed.get(params.itemId) ?? '') + params.delta);
        onDelta(params.delta);
      }
      if (method === 'item/completed') collectFinalItem(params.item);
    }

    function collectFinalItem(item) {
      if (item?.type !== 'agentMessage' || typeof item.text !== 'string') return;
      if (item.phase === 'commentary') streamed.delete(item.id);
      else if (item.text.trim()) finalItems.set(item.id, item.text);
    }

    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        if (message.method && message.id !== undefined) {
          send({ id: message.id, error: { code: -32601, message: 'Interactive tools are unavailable.' } });
          finish(new CliError('Codex запросил внешний инструмент. Запрос остановлен.'));
        } else if (message.method) {
          receiveEvent(message.method, message.params);
        } else if (message.id !== undefined) {
          receiveReply(message);
        }
      } catch {
        finish(new CliError('Codex вернул событие в неожиданном формате.'));
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4_096); });
    child.stdin.on('error', () => finish(codexFailure(stderr)));
    child.on('error', (error) => finish(codexFailure(error.message)));
    child.on('close', () => finish(signal.aborted ? signal.reason : codexFailure(stderr)));
    signal.addEventListener('abort', interrupt, { once: true });
    if (signal.aborted) {
      interrupt();
    } else {
      request('initialize', {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      });
    }
  });
}

function readModels(child) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    lines.on('line', (line) => {
      try {
        const { id, result, error } = JSON.parse(line);
        if (error) {
          reject(codexFailure(error.message));
        } else if (id === 'initialize') {
          send({ method: 'initialized', params: {} });
          send({ id: 'model/list', method: 'model/list', params: { limit: 100 } });
        } else if (id === 'model/list') {
          resolve(result.data.filter((item) => !item.hidden).map((item) => ({
            model: item.model,
            name: item.displayName,
            // The ultra and persistent levels need tools and agents that this host disables.
            efforts: item.supportedReasoningEfforts.map((option) => option.reasoningEffort)
              .filter((effort) => EFFORTS.includes(effort)),
          })));
        }
      } catch {
        reject(new CliError('Codex вернул список моделей в неожиданном формате.'));
      }
    });
    child.stdin.on('error', () => reject(codexFailure()));
    child.on('error', (error) => reject(error.code === 'ENOENT'
      ? missing('Codex')
      : codexFailure(error.message)));
    child.on('close', () => reject(codexFailure()));
    send({ id: 'initialize', method: 'initialize', params: { clientInfo: CLIENT_INFO, capabilities: null } });
  });
}

export async function listModels() {
  const command = process.env.PDF_ASSISTANT_CODEX || 'codex';
  const child = spawn(command, ['app-server', '--listen', 'stdio://'], {
    cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'],
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    return await readModels(child);
  } finally {
    clearTimeout(timeout);
    await stopProcess(child);
  }
}

export async function runCodex(prompt, { signal, onDelta, synthesis = false, settings }) {
  const { model, effort } = settings ?? DEFAULTS[synthesis ? 'long' : 'short'];
  checkSettings({ model, effort });
  const command = process.env.PDF_ASSISTANT_CODEX || 'codex';
  const cwd = await mkdtemp(join(tmpdir(), 'pdf-books-codex-'));
  const profile = 'pdf-books-assistant-' + randomUUID();
  let child;
  try {
    const mcp = await configuredMcpServers(command, cwd, signal);
    signal.throwIfAborted();
    const config = [
      'model_provider="openai"',
      'model="' + model + '"',
      'model_reasoning_effort="' + effort + '"',
      'approval_policy="never"',
      'default_permissions="' + profile + '"',
      'permissions.' + profile + '.filesystem={":root"="deny"}',
      'permissions.' + profile + '.network.enabled=false',
      'web_search="disabled"',
      ...DISABLED_FEATURES.map((name) => 'features.' + name + '=false'),
      'skills.bundled.enabled=false',
      'skills.include_instructions=false',
      ...mcp,
      'sqlite_home=' + JSON.stringify(cwd),
      'log_dir=' + JSON.stringify(cwd),
    ];
    child = spawn(command, [
      'app-server', '--listen', 'stdio://', ...config.flatMap((value) => ['-c', value]),
    ], {
      cwd,
      env: { ...process.env, CODEX_EXEC_SERVER_URL: 'none' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return await streamTurn(child, {
      cwd, profile, prompt, signal, onDelta,
      timeoutMs: timeoutFor(effort),
    });
  } finally {
    if (child) await stopProcess(child);
    await rm(cwd, { recursive: true, force: true });
  }
}
