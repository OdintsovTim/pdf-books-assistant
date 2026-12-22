#!/bin/sh
set -eu
umask 077

project_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
node_bin=${PDF_ASSISTANT_NODE:-$(command -v node || true)}
codex_bin=${PDF_ASSISTANT_CODEX:-$(command -v codex || true)}
claude_bin=${PDF_ASSISTANT_CLAUDE:-$(command -v claude || true)}
native_dir=${PDF_ASSISTANT_NATIVE_DIR:-"$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"}

if [ ! -x "$node_bin" ]; then
    printf '%s\n' 'Установите Node.js или укажите путь в PDF_ASSISTANT_NODE.' >&2
    exit 1
fi

if ! "$node_bin" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)'; then
    printf '%s\n' 'Для хоста нужен Node.js 22.13 или новее. Укажите путь в PDF_ASSISTANT_NODE.' >&2
    exit 1
fi

[ -x "$codex_bin" ] || codex_bin=
[ -x "$claude_bin" ] || claude_bin=
if [ -z "$codex_bin$claude_bin" ]; then
    printf '%s\n' 'Установите Codex CLI или Claude CLI либо укажите путь в PDF_ASSISTANT_CODEX или PDF_ASSISTANT_CLAUDE.' >&2
    exit 1
fi

"$node_bin" --input-type=module - "$project_dir" "$native_dir" "$codex_bin" "$claude_bin" <<'JS'
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [projectDir, nativeDir, codexBin, claudeBin] = process.argv.slice(2);
const hostName = 'com.pdf_books_assistant.chrome';
const hostModule = join(projectDir, 'host', 'host.mjs');

// The launcher runs under /bin/sh. Single quotes also preserve paths with spaces.
function quotePath(value) {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

try {
    if (!statSync(hostModule).isFile()) {
        throw new Error('Ожидался файл host/host.mjs. Запустите установку из папки проекта.');
    }

    const extension = JSON.parse(readFileSync(join(projectDir, 'extension', 'manifest.json'), 'utf8'));
    if (typeof extension.key !== 'string' || !extension.key) {
        throw new Error('В extension/manifest.json отсутствует ключ для постоянного ID расширения.');
    }
    const publicKey = Buffer.from(extension.key, 'base64');
    if (!publicKey.length) {
        throw new Error('Ключ расширения должен быть задан в Base64.');
    }
    const extensionId = createHash('sha256').update(publicKey).digest('hex').slice(0, 32)
        .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)));

    mkdirSync(nativeDir, { recursive: true });
    const directory = realpathSync(nativeDir);
    const launcher = join(directory, `${hostName}.sh`);
    const manifestPath = join(directory, `${hostName}.json`);
    const manifest = {
        name: hostName,
        description: 'PDF Books Assistant — локальное подключение к Codex CLI и Claude CLI',
        path: launcher,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${extensionId}/`],
    };
    const nodePath = process.execPath;
    const commands = Object.entries({ PDF_ASSISTANT_CODEX: codexBin, PDF_ASSISTANT_CLAUDE: claudeBin })
        .filter(([, path]) => path).map(([name, path]) => [name, resolve(path)]);
    const binaryDirectories = [...new Set([nodePath, ...commands.map(([, path]) => path)].map(path => dirname(path)))].join(':');
    const launcherSource = [
        '#!/bin/sh',
        `export PATH=${quotePath(binaryDirectories)}:"\${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"`,
        ...commands.map(([name, path]) => `export ${name}=${quotePath(path)}`),
        `exec ${quotePath(nodePath)} ${quotePath(hostModule)} "$@"`,
        '',
    ].join('\n');

    const staging = mkdtempSync(join(directory, '.pdf-assistant-'));
    try {
        const launcherDraft = join(staging, 'launcher');
        const manifestDraft = join(staging, 'manifest.json');
        writeFileSync(launcherDraft, launcherSource, { mode: 0o700 });
        writeFileSync(manifestDraft, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
        renameSync(launcherDraft, launcher);
        renameSync(manifestDraft, manifestPath);
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }

    console.log(`Хост Chrome зарегистрирован в ${manifestPath}`);
    console.log(`ID расширения ${extensionId}`);
} catch (error) {
    console.error(`Установка хоста Chrome завершилась ошибкой. ${error.message}`);
    process.exitCode = 1;
}
JS
