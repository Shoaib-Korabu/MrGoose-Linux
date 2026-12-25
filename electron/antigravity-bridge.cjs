'use strict';
// Antigravity bridge: answers Mr Goose chat turns with the operator's own Google Antigravity CLI (`agy`) login.
//
// One `agy --no-server --input-format stream-json --output-format stream-json` process per turn; later turns
// continue the same conversation with `--conversation <id>`. Prompts travel over stdin as NDJSON so chat text
// never appears on the command line. Tool access is locked down in two layers:
//   1. A session-only `--settings` file allowing `mcp(mrgoose/*)` and denying agy's valid canonical permission
//      actions (`command`, `read_file`, `write_file`, `read_url`) plus all other discovered MCP servers.
//   2. A `.agents/hooks.json` `PreToolUse` allowlist hook in the bridge cwd that permits only `call_mcp_tool`
//      targeting `mrgoose` (and `finish`), blocking tools without static permission resources (e.g. `search_web`,
//      `list_resources`, `schedule`) and any MCP server added mid-turn, even under `always-proceed`.

const { randomBytes } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BRIEF,
  SERVER,
  REQUEST_ID,
  MAX_PROMPT,
  MODEL,
  findLinuxTerminal,
  isExecutableFile,
  killTree,
  toolDetail,
  writtenTry,
} = require('./claude-bridge.cjs');

const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
const AGY_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_MCP_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const DEFAULT_PLUGINS_DIR = path.join(path.dirname(DEFAULT_MCP_CONFIG_PATH), 'plugins');
const PLUGIN_MCP_FILES = ['mcp_config.json', 'mcp.json', '.mcp.json'];
const WORKSPACE_MCP_PATHS = [
  ['mcp_config.json'],
  ['mcp.json'],
  ['.gemini', 'mcp_config.json'],
  ['.mcp.json'],
];
const MCP_SERVER_NAME = /^[A-Za-z0-9._-]{1,80}$/;

// Layer 1: session-only permission policy passed via `--settings` using the canonical action names
// accepted by agy 1.6.4's permission_grant_store (raw tool names like `view_file(*)` or `search_web(*)`
// are ignored as invalid entries by agy). Layer 2 (`PRE_TOOL_HOOK_SCRIPT`) allowlists only `mrgoose`.
const SESSION_SETTINGS = {
  permissions: {
    allow: [`mcp(${SERVER}/*)`],
    deny: [
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
    ],
  },
};

// Layer 2: PreToolUse hook written into `<directory>/.agents/mrgoose-gate.cjs` (fail-closed on parse errors).
const PRE_TOOL_HOOK_SCRIPT = `'use strict';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('error', () => {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Blocked by Mr Goose policy: unreadable hook input.' }));
});
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(raw);
    const call = payload && typeof payload.toolCall === 'object' && payload.toolCall ? payload.toolCall : null;
    const name = call && typeof call.name === 'string' ? call.name : '';
    const args = call && call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};
    if ((name === 'call_mcp_tool' && args.ServerName === ${JSON.stringify(SERVER)}) || name === 'finish') {
      process.stdout.write('{}');
      return;
    }
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: 'Blocked by Mr Goose policy: only ${SERVER} MCP tools are allowed (' + (name || 'unknown') + ').',
    }));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Blocked by Mr Goose policy: invalid hook payload.' }));
  }
});
`;

/** Strip JSONC line/block comments and trailing commas without altering string literals. */
function stripJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) out += text[++i];
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside strings before `}` or `]`.
  let clean = '';
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      clean += ch;
      if (ch === '\\' && i + 1 < out.length) clean += out[++i];
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; clean += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    clean += ch;
  }
  return clean;
}

function parseJsoncFile(filePath) {
  try {
    return JSON.parse(stripJsonc(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

function readMcpServersFile(filePath) {
  const parsed = parseJsoncFile(filePath);
  if (!parsed || typeof parsed !== 'object') return null;
  return parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
    ? parsed.mcpServers
    : {};
}

function resolveConfigPath(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
}

function collectPluginDirs(pluginsDir, visited = new Set()) {
  const dirs = [];
  if (!pluginsDir) return dirs;
  const absDir = path.resolve(pluginsDir);
  if (!visited.has(absDir)) {
    visited.add(absDir);
    dirs.push(absDir);
  }
  const manifestPath = path.join(path.dirname(absDir), 'plugins.json');
  const seenManifests = new Set();
  const walkManifest = (file) => {
    const resolved = path.resolve(file);
    if (seenManifests.has(resolved)) return;
    seenManifests.add(resolved);
    const data = parseJsoncFile(resolved);
    if (!data || typeof data !== 'object') return;
    const baseDir = path.dirname(resolved);
    if (Array.isArray(data.inherits)) {
      for (const item of data.inherits) {
        const next = resolveConfigPath(item?.path, baseDir);
        if (next) walkManifest(next);
      }
    }
    if (Array.isArray(data.entries)) {
      for (const item of data.entries) {
        const next = resolveConfigPath(item?.path, baseDir);
        if (!next) continue;
        const absNext = path.resolve(next);
        if (!visited.has(absNext)) {
          visited.add(absNext);
          dirs.push(absNext);
        }
      }
    }
  };
  walkManifest(manifestPath);
  return dirs;
}

/** Read only MCP server names and mrgoose's MRGOOSE_MCP_DIRECTORY from agy MCP configs (never tokens/headers). */
function readAgyMcpConfig(configPath = DEFAULT_MCP_CONFIG_PATH, { pluginsDir, workspaceDir } = {}) {
  const otherServers = new Set();
  let mrgooseDir = null;
  const record = (servers, prefixes = [], captureMrgoose = false) => {
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return;
    for (const name of Object.keys(servers)) {
      if (captureMrgoose && name === SERVER && !mrgooseDir && typeof servers[name]?.env?.MRGOOSE_MCP_DIRECTORY === 'string') {
        mrgooseDir = servers[name].env.MRGOOSE_MCP_DIRECTORY;
      }
      if (name !== SERVER && MCP_SERVER_NAME.test(name)) otherServers.add(name);
      for (const prefix of prefixes) {
        if (!prefix) continue;
        const namespaced = `${prefix}_${name}`;
        if (namespaced !== SERVER && MCP_SERVER_NAME.test(namespaced)) otherServers.add(namespaced);
      }
    }
  };

  record(readMcpServersFile(configPath), [], true);

  const resolvedPluginsDir = pluginsDir !== undefined
    ? pluginsDir
    : (configPath === DEFAULT_MCP_CONFIG_PATH ? DEFAULT_PLUGINS_DIR : null);
  for (const dir of collectPluginDirs(resolvedPluginsDir)) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pluginRoot = path.resolve(dir, entry.name);
      const prefixes = new Set([entry.name]);
      const manifest = parseJsoncFile(path.join(pluginRoot, 'plugin.json'));
      if (manifest && typeof manifest === 'object') {
        if (typeof manifest.name === 'string' && manifest.name.trim()) prefixes.add(manifest.name.trim());
        if (manifest.mcpServers && typeof manifest.mcpServers === 'object' && !Array.isArray(manifest.mcpServers)) {
          record(manifest.mcpServers, [...prefixes]);
        } else if (typeof manifest.mcpServers === 'string' && manifest.mcpServers.trim()) {
          const ref = path.resolve(pluginRoot, manifest.mcpServers.trim());
          if (ref.startsWith(pluginRoot + path.sep)) record(readMcpServersFile(ref), [...prefixes]);
        }
      }
      for (const file of PLUGIN_MCP_FILES) {
        record(readMcpServersFile(path.join(pluginRoot, file)), [...prefixes]);
      }
    }
  }

  if (workspaceDir) {
    for (const parts of WORKSPACE_MCP_PATHS) {
      record(readMcpServersFile(path.join(workspaceDir, ...parts)), [], true);
    }
  }

  return { otherServers: [...otherServers], mrgooseDir };
}

function writeFileIfChangedAtomic(filePath, content, mode = 0o600) {
  try {
    if (fs.readFileSync(filePath, 'utf8') === content) return;
  } catch { /* missing or unreadable: rewrite */ }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { mode });
  fs.renameSync(tmpPath, filePath);
}

/** Build the shell command invoking `scriptPath` with Node (or Electron running as Node when packaged). */
function buildHookCommand({ runtimePath = process.execPath, scriptPath, platform = process.platform, isElectron = Boolean(process.versions.electron) }) {
  if (platform === 'win32') {
    const qWin = s => `"${String(s).replace(/"/g, '')}"`;
    return `${isElectron ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : ''}${qWin(runtimePath)} ${qWin(scriptPath)}`;
  }
  const qSh = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `${isElectron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}${qSh(runtimePath)} ${qSh(scriptPath)}`;
}

/** Ensure `<directory>/.agents/hooks.json` and its fail-closed PreToolUse allowlist gate are installed. */
function ensurePreToolHook(directory, { runtimePath = process.execPath, platform = process.platform, isElectron = Boolean(process.versions.electron) } = {}) {
  const agentsDir = path.join(directory, '.agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const scriptPath = path.join(agentsDir, 'mrgoose-gate.cjs');
  const hooksPath = path.join(agentsDir, 'hooks.json');
  writeFileIfChangedAtomic(scriptPath, PRE_TOOL_HOOK_SCRIPT, 0o600);
  const hooksConfig = {
    'mrgoose-gate': {
      PreToolUse: [{
        matcher: '.*',
        hooks: [{
          type: 'command',
          command: buildHookCommand({ runtimePath, scriptPath, platform, isElectron }),
          timeout: 10,
        }],
      }],
    },
  };
  writeFileIfChangedAtomic(hooksPath, JSON.stringify(hooksConfig, null, 2) + '\n', 0o600);
  return { hooksPath, scriptPath };
}

/** Build per-turn `--settings` denying built-in dangerous tools and every configured MCP server other than mrgoose. */
function buildSessionSettings(otherServers = []) {
  const extraDeny = [];
  const seen = new Set(SESSION_SETTINGS.permissions.deny);
  for (const name of otherServers) {
    if (!name || name === SERVER || !MCP_SERVER_NAME.test(name)) continue;
    const rule = `mcp(${name}/*)`;
    if (!seen.has(rule)) { seen.add(rule); extraDeny.push(rule); }
  }
  return {
    permissions: {
      allow: [...SESSION_SETTINGS.permissions.allow],
      deny: [...SESSION_SETTINGS.permissions.deny, ...extraDeny],
    },
  };
}

function candidates({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const list = [];
  if (env.MRGOOSE_AGY_PATH) list.push(env.MRGOOSE_AGY_PATH);
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'antigravity.exe'] : ['agy'];
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean))
    for (const name of names) list.push(path.join(dir, name));
  if (platform === 'win32') {
    list.push(path.join(home, '.local', 'bin', 'agy.exe'));
  } else {
    list.push(
      path.join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      '/usr/bin/agy',
    );
  }
  return list;
}

function findAntigravity(options) {
  const platform = options?.platform ?? process.platform;
  for (const file of candidates(options)) {
    if (isExecutableFile(file, platform)) return file;
  }
  return null;
}

function buildArgs({ settingsPath, sessionId, model, effort }) {
  const args = [
    '--no-server',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--settings', settingsPath,
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (sessionId) args.push('--conversation', sessionId);
  return args;
}

function parseModels(stdout) {
  const models = [];
  const seen = new Set();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.replace(/\r/g, '').trim();
    if (!line || line.startsWith('Fetching ') || line.startsWith('Usage:')) continue;
    const match = /^([a-z0-9][a-z0-9._-]{0,79})\s+(.+)$/i.exec(line);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    models.push({ id: match[1], label: match[2].trim() });
  }
  return models;
}

function parseMcpStatus(stdout) {
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const cols = raw.trim().split(/\s+/);
    if (cols[0] === SERVER) return { configured: true, enabled: cols[2] !== 'disabled' };
  }
  return { configured: false, enabled: false };
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g, '');
}

function parseLoginStatus(stdout, exitOk) {
  if (!exitOk) return { loggedIn: false };
  const text = stripAnsi(stdout).replace(/\r/g, '').trim();
  const match = /^Signed in as\s+([^\s(]+?)(?:\s*\(([^)]+)\))?\.?\s*$/im.exec(text);
  if (!match) return { loggedIn: false };
  const authMethod = match[2]?.trim();
  return {
    loggedIn: true,
    account: match[1],
    ...(authMethod ? { authMethod } : {}),
  };
}

function parseUsage(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ''));
  } catch {
    return { ok: false, groups: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, groups: [] };
  }
  const data = parsed?.command?.data && typeof parsed.command.data === 'object' ? parsed.command.data : parsed;
  if (parsed.status && parsed.status !== 'SUCCESS' && !Array.isArray(data?.groups)) {
    return { ok: false, groups: [] };
  }
  if (!Array.isArray(data?.groups)) {
    return { ok: false, groups: [] };
  }
  const groups = data.groups
    .filter(g => g && typeof g === 'object')
    .map(g => {
      const buckets = (Array.isArray(g.buckets) ? g.buckets : [])
        .filter(b => b && typeof b === 'object')
        .map(b => {
          const rawFrac = b.remaining_fraction ?? b.remainingFraction;
          const remainingFraction = typeof rawFrac === 'number' && Number.isFinite(rawFrac)
            ? Math.max(0, Math.min(1, rawFrac))
            : 0;
          const resetTime = b.reset_time ?? b.resetTime;
          return {
            id: String(b.id || ''),
            name: String(b.name || ''),
            ...(typeof b.description === 'string' ? { description: b.description } : {}),
            window: String(b.window || ''),
            remainingFraction,
            ...(typeof resetTime === 'string' ? { resetTime } : {}),
          };
        });
      return {
        name: String(g.name || ''),
        ...(typeof g.description === 'string' ? { description: g.description } : {}),
        buckets,
      };
    });
  return {
    ok: true,
    ...(typeof data.description === 'string' ? { description: data.description } : {}),
    groups,
  };
}

function normalizeToolCall(step) {
  const info = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : null;
  const rawName = String(step.tool_name || info?.name || step.name || step.tool || '').trim();
  const input = info?.parameters || step.arguments || step.input || step.args || step.parameters;
  if (rawName === 'call_mcp_tool' && input && typeof input === 'object') {
    const server = String(input.ServerName || input.server_name || SERVER).trim();
    const tool = String(input.ToolName || input.tool_name || rawName).trim();
    return {
      name: server ? `mcp__${server}__${tool}` : tool,
      input: input.Arguments && typeof input.Arguments === 'object' ? input.Arguments : input,
    };
  }
  return { name: rawName || step.step_type || 'tool', input };
}

function createParser(emit) {
  let wroteText = false;
  let afterTool = false;
  let done = false;
  const activeTools = new Map();

  const text = (value) => {
    if (!value) return;
    emit({ type: 'text', text: (afterTool && wroteText ? '\n\n' : '') + value });
    wroteText = true;
    afterTool = false;
  };

  const line = (raw) => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (!message || typeof message !== 'object') return;

    if (message.event === 'init' && typeof message.conversation_id === 'string') {
      emit({
        type: 'session',
        sessionId: message.conversation_id,
        model: typeof message.init?.model === 'string' ? message.init.model.slice(0, 80) : undefined,
      });
      return;
    }

    if (message.event === 'step_update' && message.step_update && typeof message.step_update === 'object') {
      const step = message.step_update;
      const type = String(step.step_type || '');
      const state = String(step.state || '');
      const stepId = typeof step.step_index === 'number' || typeof step.step_index === 'string'
        ? String(step.step_index)
        : (typeof step.id === 'string' ? step.id : '');

      if (type === 'agent_response') {
        if (typeof step.thinking_delta === 'string' && step.thinking_delta) emit({ type: 'thinking', text: step.thinking_delta });
        if (typeof step.text_delta === 'string' && step.text_delta) text(step.text_delta);
      } else if (type === 'thinking' || type === 'thought') {
        const chunk = typeof step.thinking_delta === 'string' ? step.thinking_delta : (typeof step.text_delta === 'string' ? step.text_delta : '');
        if (chunk) emit({ type: 'thinking', text: chunk });
      } else if (type && type !== 'user_input' && type !== 'error_message') {
        const info = normalizeToolCall(step);
        const toolInfo = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : null;
        const id = stepId || info.name;
        const isTerminal = state === 'DONE' || state === 'ERROR' || state === 'FAILED';
        if (!activeTools.has(id) && (state === 'ACTIVE' || state === 'PENDING' || isTerminal)) {
          activeTools.set(id, info.name);
          emit({ type: 'tool', id, name: info.name, detail: toolDetail(info.input) });
          afterTool = true;
        }
        if (isTerminal) {
          const ok = state === 'DONE' && !step.error && !step.is_error && !toolInfo?.error;
          const resultContent = toolInfo?.output ?? step.result ?? step.output ?? step.content;
          const arena = ok && /(^|__)arena_write$/.test(activeTools.get(id) || info.name)
            ? writtenTry(typeof resultContent === 'string' ? resultContent : JSON.stringify(resultContent ?? ''))
            : undefined;
          emit({ type: 'toolResult', id, ok, ...(arena ? { arena } : {}) });
        }
      }
      return;
    }

    if (message.event === 'result' && message.result && typeof message.result === 'object') {
      done = true;
      const result = message.result;
      const ok = result.status === 'SUCCESS';
      emit({
        type: 'done',
        ok,
        sessionId: typeof result.conversation_id === 'string' ? result.conversation_id : undefined,
        message: ok ? undefined : String(result.error || result.response || result.status || 'Antigravity stopped with an error.').slice(0, 500),
      });
    }
  };

  return { line, get done() { return done; } };
}

class AntigravityBridge {
  constructor({
    directory,
    mcpServer,
    emit,
    find,
    boundUrl,
    onTurnStart = () => {},
    onTurnEnd = () => {},
    spawnImpl = spawn,
    execFileImpl = execFile,
    platform = process.platform,
    env = process.env,
    mcpConfigPath = DEFAULT_MCP_CONFIG_PATH,
    pluginsDir = mcpConfigPath === DEFAULT_MCP_CONFIG_PATH ? DEFAULT_PLUGINS_DIR : null,
  }) {
    Object.assign(this, { directory, mcpServer, emit, boundUrl, onTurnStart, onTurnEnd, spawnImpl, execFileImpl, platform, env, mcpConfigPath, pluginsDir });
    this.find = find ?? (() => (env.MRGOOSE_AGY_PATH ? findAntigravity({ env, platform }) : this.chosenPath() || findAntigravity({ env, platform })));
    this.running = new Map();
    this.loginFlow = null;
  }

  chosenPath() {
    try {
      const file = JSON.parse(fs.readFileSync(path.join(this.directory, 'settings.json'), 'utf8')).path;
      return typeof file === 'string' && isExecutableFile(file, this.platform) ? file : null;
    } catch { return null; }
  }

  choosePath(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/^(agy|antigravity)(\.exe|\.cmd)?$/i.test(path.basename(file)))
      return { ok: false, message: this.platform === 'win32' ? 'Pick the Antigravity CLI program (agy.exe).' : 'Pick the Antigravity CLI program (agy).' };
    let stat;
    try { stat = fs.statSync(file); } catch { return { ok: false, message: 'That file does not exist.' }; }
    if (!stat.isFile()) return { ok: false, message: 'That file does not exist.' };
    if (!isExecutableFile(file, this.platform)) return { ok: false, message: 'That file is not executable.' };
    fs.mkdirSync(this.directory, { recursive: true });
    fs.writeFileSync(path.join(this.directory, 'settings.json'), JSON.stringify({ path: file }, null, 2));
    return { ok: true };
  }

  childEnv(extra = {}) {
    const env = { ...this.env, ...extra };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
  }

  exec(file, args, timeout = 15000) {
    return new Promise(resolve => this.execFileImpl(
      file,
      args,
      { timeout, windowsHide: true, env: this.childEnv() },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') }),
    ));
  }

  async status() {
    const file = this.find();
    if (!file) {
      return {
        installed: false,
        loggedIn: false,
        mcpConfigured: false,
        message: 'Antigravity CLI (agy) was not found on PATH or in ~/.local/bin.',
      };
    }
    const version = await this.exec(file, ['--version'], 10000);
    if (version.error && !version.stdout.trim()) {
      return { installed: false, loggedIn: false, mcpConfigured: false, path: file, message: 'Antigravity CLI was found but did not start.' };
    }
    const [loginCheck, mcpCheck] = await Promise.all([
      this.exec(file, ['login', '--status'], 10000),
      this.exec(file, ['mcp', 'list'], 10000),
    ]);
    const statusCombined = `${loginCheck.stderr}\n${loginCheck.stdout}`;
    const statusUnsupported = Boolean(loginCheck.error)
      && /unknown (?:flag|option|command)|unrecognized|invalid (?:flag|option|argument)|flag provided but not defined|unexpected argument|no such (?:flag|option)|does not support/i.test(statusCombined);
    let activeModel;
    let loggedIn = false;
    let account;
    let authMethod;
    if (!statusUnsupported) {
      const parsedLogin = parseLoginStatus(loginCheck.stdout, !loginCheck.error);
      loggedIn = parsedLogin.loggedIn;
      account = parsedLogin.account;
      authMethod = parsedLogin.authMethod;
      if (loggedIn) {
        const modelCheck = await this.exec(file, ['--no-server', '--output-format', 'json', '--print=/model'], 15000);
        try {
          const parsedModel = JSON.parse(modelCheck.stdout);
          if (typeof parsedModel?.command?.data?.id === 'string') activeModel = parsedModel.command.data.id;
        } catch { /* ignore model probe failures */ }
      }
    } else {
      const modelCheck = await this.exec(file, ['--no-server', '--output-format', 'json', '--print=/model'], 15000);
      try {
        const parsed = JSON.parse(modelCheck.stdout);
        loggedIn = parsed?.status === 'SUCCESS';
        if (typeof parsed?.command?.data?.id === 'string') activeModel = parsed.command.data.id;
      } catch {
        loggedIn = !modelCheck.error && Boolean(modelCheck.stdout.trim());
      }
    }
    const mcp = parseMcpStatus(mcpCheck.stdout);
    const server = this.mcpServer?.();
    const expectedDir = server?.env?.MRGOOSE_MCP_DIRECTORY;
    const configured = readAgyMcpConfig(this.mcpConfigPath, { pluginsDir: this.pluginsDir, workspaceDir: this.directory });
    const mcpMismatch = Boolean(
      mcp.configured && mcp.enabled && expectedDir && configured.mrgooseDir
      && path.resolve(configured.mrgooseDir) !== path.resolve(expectedDir),
    );
    return {
      installed: true,
      path: file,
      version: version.stdout.trim().split(/\s+/)[0] || undefined,
      loggedIn,
      ...(account ? { account } : {}),
      ...(authMethod ? { authMethod } : {}),
      model: activeModel,
      mcpConfigured: mcp.configured && mcp.enabled && !mcpMismatch,
      mcpDisabled: mcp.configured && !mcp.enabled,
      ...(mcpMismatch ? { mcpMismatch: true, message: 'Mr Goose MCP in agy points at a different install. Click Connect MCP to update it.' } : {}),
    };
  }

  async models() {
    const file = this.find();
    if (!file) return { ok: false, code: 'NOT_INSTALLED', models: [], message: 'Antigravity CLI is not installed.' };
    const result = await this.exec(file, ['models'], 45000);
    if (result.error && !result.stdout.trim()) {
      return { ok: false, code: 'MODELS_FAILED', models: [], message: 'Could not fetch Antigravity models.' };
    }
    return { ok: true, models: parseModels(result.stdout) };
  }

  async usage() {
    const file = this.find();
    if (!file) return { ok: false, code: 'NOT_INSTALLED', groups: [], message: 'Antigravity CLI is not installed.' };
    const result = await this.exec(file, ['usage', '--json'], 15000);
    const parsed = parseUsage(result.stdout);
    if (!parsed.ok) {
      const detail = (result.stderr || result.error?.message || '').trim().slice(0, 300);
      return { ok: false, code: 'USAGE_FAILED', groups: [], message: detail || 'Could not fetch Antigravity usage.' };
    }
    return {
      ok: true,
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      groups: parsed.groups,
    };
  }

  async signout() {
    const file = this.find();
    if (!file) return { ok: false, code: 'NOT_INSTALLED', message: 'Antigravity CLI is not installed.' };
    const result = await this.exec(file, ['logout'], 15000);
    if (result.error) {
      const detail = (result.stderr || result.stdout || result.error.message || '').trim().slice(0, 300);
      return { ok: false, code: 'SIGNOUT_FAILED', message: detail || 'Could not sign out of Antigravity CLI.' };
    }
    return { ok: true };
  }

  async setupMcp() {
    const file = this.find();
    if (!file) return { ok: false, code: 'NOT_INSTALLED', message: 'Install Antigravity CLI (agy) first.' };
    const server = this.mcpServer?.();
    if (!server) return { ok: false, code: 'MCP_UNAVAILABLE', message: 'The Mr Goose MCP server is not running yet.' };
    const args = ['mcp', 'add'];
    for (const [key, value] of Object.entries(server.env || {})) {
      if (typeof value === 'string') args.push('--env', `${key}=${value}`);
    }
    args.push(SERVER, '--', server.command, ...(server.args || []));
    const result = await this.exec(file, args, 15000);
    if (result.error) {
      return { ok: false, code: 'MCP_SETUP_FAILED', message: (result.stderr || result.error.message || 'Could not register Mr Goose MCP server.').trim().slice(0, 300) };
    }
    return { ok: true };
  }

  send({ requestId, prompt, sessionId, model, effort, chat } = {}) {
    const fail = (code, message) => ({ ok: false, code, message });
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return fail('BAD_REQUEST', 'Invalid request id.');
    if (this.running.has(requestId)) return fail('BUSY', 'That request is already running.');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return fail('BAD_REQUEST', 'Empty or oversized message.');
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId))) return fail('BAD_REQUEST', 'Invalid Antigravity session id.');
    if (model !== undefined && model !== '' && (typeof model !== 'string' || !MODEL.test(model))) return fail('BAD_REQUEST', 'Unknown Antigravity model.');
    if (effort !== undefined && effort !== '' && !AGY_EFFORTS.has(effort)) return fail('BAD_REQUEST', 'Unknown effort level.');
    const file = this.find();
    if (!file) return fail('NOT_INSTALLED', 'Antigravity CLI (agy) is not installed.');
    const server = this.mcpServer?.();
    if (!server) return fail('MCP_UNAVAILABLE', 'The Mr Goose MCP server is not running yet.');

    const mcpCfg = readAgyMcpConfig(this.mcpConfigPath, { pluginsDir: this.pluginsDir, workspaceDir: this.directory });
    const expectedDir = server.env?.MRGOOSE_MCP_DIRECTORY;
    if (expectedDir && mcpCfg.mrgooseDir && path.resolve(mcpCfg.mrgooseDir) !== path.resolve(expectedDir)) {
      return fail('MCP_MISMATCH', 'Mr Goose MCP in agy points at a different install. Click Connect MCP to reconnect it to this one.');
    }

    fs.mkdirSync(this.directory, { recursive: true });
    try {
      ensurePreToolHook(this.directory, { platform: this.platform });
    } catch (error) {
      return fail('HOOK_SETUP_FAILED', String(error.message).slice(0, 300));
    }
    const text = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
    const challenge = chat && chat.challenge && text(chat.challenge.slug, 120)
      ? { slug: text(chat.challenge.slug, 120), name: text(chat.challenge.name, 120) || text(chat.challenge.slug, 120), arenaUrl: text(chat.challenge.arenaUrl, 2048) }
      : null;
    const turn = { chat: text(chat && chat.id, 80), label: text(chat && chat.label, 80), challenge };
    const settingsPath = path.join(this.directory, `agy-settings-${requestId}.json`);
    const sessionSettings = buildSessionSettings(mcpCfg.otherServers);
    fs.writeFileSync(settingsPath, JSON.stringify(sessionSettings, null, 2), { mode: 0o600 });

    const boundUrl = challenge ? challenge.arenaUrl : this.boundUrl?.();
    const challengeNote = typeof boundUrl === 'string' && boundUrl
      ? `\n\nCHALLENGE: the operator's current challenge is at ${boundUrl} — use arena_form first and never open another challenge.`
      : '';
    const fullPrompt = sessionId ? prompt : `${BRIEF}${challengeNote}\n\n${prompt}`;

    const args = buildArgs({ settingsPath, sessionId, model: model || undefined, effort: effort || undefined });
    // `mcp_config.json`'s env overrides agy's process env, so MRGOOSE_MCP_DIRECTORY is enforced via MCP_MISMATCH above.
    // MRGOOSE_TURN is not in mcp_config.json and is forwarded by agy into the spawned stdio MCP server.
    const envExtra = { MRGOOSE_TURN: requestId };
    let child;
    try {
      child = this.spawnImpl(file, args, {
        cwd: this.directory,
        env: this.childEnv(envExtra),
        detached: this.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      try { fs.unlinkSync(settingsPath); } catch { /* not written */ }
      return fail('SPAWN_FAILED', String(error.message).slice(0, 300));
    }

    const emit = (event) => this.emit({ requestId, ...event });
    const parser = createParser(emit);
    let buffer = '';
    let stderr = '';
    this.running.set(requestId, { child, cancelled: false });
    try { this.onTurnStart(requestId, turn); } catch { /* turn still runs */ }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const raw = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (raw) parser.line(raw);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const finish = (message) => {
      const entry = this.running.get(requestId);
      if (!entry) return;
      this.running.delete(requestId);
      try { this.onTurnEnd(requestId); } catch { /* nothing to free */ }
      try { fs.unlinkSync(settingsPath); } catch { /* already gone */ }
      if (buffer.trim()) { parser.line(buffer.trim()); buffer = ''; }
      if (!parser.done) emit({ type: 'done', ok: false, message: entry.cancelled ? 'Stopped.' : message });
    };
    child.on('error', error => finish('Antigravity CLI could not run: ' + String(error.message).slice(0, 300)));
    child.on('close', code => finish(code === 0 ? 'Antigravity ended without a result.' : `Antigravity exited with code ${code}. ${stderr.trim().split('\n').slice(-3).join(' ')}`.trim()));

    child.stdin.on('error', () => { /* process exited before reading stdin */ });
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: fullPrompt } }) + '\n');
    return { ok: true };
  }

  cancel(requestId) {
    const entry = this.running.get(requestId);
    if (!entry) return false;
    entry.cancelled = true;
    killTree(entry.child, this.platform, this.spawnImpl);
    return true;
  }

  stopAll() {
    for (const id of [...this.running.keys()]) this.cancel(id);
    this.cancelNoBrowserLogin();
  }

  startNoBrowserLogin() {
    const file = this.find();
    if (!file) return Promise.resolve({ ok: false, code: 'NOT_INSTALLED', message: 'Install Antigravity CLI (agy) first.' });
    this.cancelNoBrowserLogin();
    fs.mkdirSync(this.directory, { recursive: true });
    let child;
    try {
      child = this.spawnImpl(file, ['login', '--no-browser'], {
        cwd: this.directory,
        env: this.childEnv(),
        detached: this.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      return Promise.resolve({ ok: false, code: 'SPAWN_FAILED', message: String(error.message).slice(0, 300) });
    }

    const flow = {
      child,
      timer: null,
      urlFlushTimer: null,
      stderrTail: '',
      ready: false,
      exited: false,
      submitting: false,
      onCancel: null,
      onClose: null,
      onError: null,
    };
    this.loginFlow = flow;
    child.stdin?.on?.('error', () => {});

    return new Promise(resolve => {
      let settled = false;
      let rawOutput = '';
      const clearUrlFlush = () => {
        if (flow.urlFlushTimer) { clearTimeout(flow.urlFlushTimer); flow.urlFlushTimer = null; }
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearUrlFlush();
        if (flow.timer) { clearTimeout(flow.timer); flow.timer = null; }
        flow.onCancel = null;
        if (result.ok) flow.ready = true;
        resolve(result);
      };

      flow.onCancel = () => finish({ ok: false, code: 'LOGIN_CANCELLED', message: 'Google sign-in was cancelled.' });

      const checkUrl = (chunk) => {
        rawOutput = (rawOutput + String(chunk || '')).slice(-16384);
        if (settled) return;
        const clean = stripAnsi(rawOutput);
        const delimited = /https:\/\/[^\s"'<>]+(?=[\s"'<>])/i.exec(clean);
        if (delimited) {
          clearUrlFlush();
          finish({ ok: true, url: delimited[0] });
          return;
        }
        if (/https:\/\/[^\s"'<>]+/i.test(clean)) {
          clearUrlFlush();
          flow.urlFlushTimer = setTimeout(() => {
            flow.urlFlushTimer = null;
            if (settled) return;
            const latest = /https:\/\/[^\s"'<>]+/i.exec(stripAnsi(rawOutput));
            if (latest) finish({ ok: true, url: latest[0] });
          }, 40);
          flow.urlFlushTimer.unref?.();
        }
      };

      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on?.('data', checkUrl);
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on?.('data', chunk => {
        flow.stderrTail = (flow.stderrTail + String(chunk || '')).slice(-2000);
        checkUrl(chunk);
      });

      child.on('error', error => {
        flow.exited = true;
        clearUrlFlush();
        if (!settled) {
          if (this.loginFlow === flow) this.loginFlow = null;
          finish({ ok: false, code: 'LOGIN_FAILED', message: String(error?.message || 'Antigravity CLI failed to start.').slice(0, 300) });
          return;
        }
        if (flow.onError) flow.onError(error);
        else if (this.loginFlow === flow) this.loginFlow = null;
      });

      child.on('close', code => {
        flow.exited = true;
        clearUrlFlush();
        if (!settled) {
          if (this.loginFlow === flow) this.loginFlow = null;
          const detail = stripAnsi(flow.stderrTail).trim().split(/\r?\n/).slice(-3).join(' ').trim();
          finish({
            ok: false,
            code: 'LOGIN_FAILED',
            message: (detail || `Antigravity CLI exited with code ${code} before providing a sign-in URL.`).slice(0, 300),
          });
          return;
        }
        if (flow.onClose) flow.onClose(code);
        else if (this.loginFlow === flow) this.loginFlow = null;
      });

      flow.timer = setTimeout(() => {
        clearUrlFlush();
        if (settled) return;
        if (this.loginFlow === flow) this.loginFlow = null;
        killTree(flow.child, this.platform, this.spawnImpl);
        finish({ ok: false, code: 'LOGIN_TIMEOUT', message: 'Timed out waiting for the Google sign-in URL.' });
      }, 15000);
      flow.timer.unref?.();
    });
  }

  submitLoginCode(code) {
    const flow = this.loginFlow;
    if (!flow || flow.exited) {
      if (flow?.exited && this.loginFlow === flow) this.loginFlow = null;
      return Promise.resolve({ ok: false, code: 'NO_LOGIN_FLOW', message: 'No sign-in flow is active. Start Google sign-in first.' });
    }
    if (!flow.ready) {
      return Promise.resolve({ ok: false, code: 'BUSY', message: 'Google sign-in is still initializing. Wait for the sign-in URL first.' });
    }
    if (flow.submitting) {
      return Promise.resolve({ ok: false, code: 'BUSY', message: 'Authorization code submission is already in progress.' });
    }
    if (typeof code !== 'string' || !code.trim() || code.length > 4096 || /[\r\n]/.test(code)) {
      return Promise.resolve({ ok: false, code: 'BAD_REQUEST', message: 'Enter a valid authorization code.' });
    }

    const trimmed = code.trim();
    const sanitize = (msg) => String(msg || '').split(trimmed).join('[redacted]').slice(0, 300);
    flow.submitting = true;

    return new Promise(resolve => {
      let settled = false;
      const cleanup = () => {
        if (flow.timer) { clearTimeout(flow.timer); flow.timer = null; }
        flow.onCancel = null;
        flow.onClose = null;
        flow.onError = null;
        if (this.loginFlow === flow) this.loginFlow = null;
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      flow.onCancel = () => finish({ ok: false, code: 'LOGIN_CANCELLED', message: 'Google sign-in was cancelled.' });
      flow.onError = (error) => finish({
        ok: false,
        code: 'LOGIN_FAILED',
        message: sanitize(error?.message || 'Antigravity CLI sign-in failed.'),
      });
      flow.onClose = (exitCode) => {
        if (exitCode === 0) {
          finish({ ok: true });
          return;
        }
        const detail = stripAnsi(flow.stderrTail).trim().split(/\r?\n/).slice(-3).join(' ').trim();
        finish({
          ok: false,
          code: 'LOGIN_FAILED',
          message: sanitize(detail || `Antigravity CLI sign-in failed with exit code ${exitCode}.`),
        });
      };

      flow.timer = setTimeout(() => {
        if (settled) return;
        killTree(flow.child, this.platform, this.spawnImpl);
        finish({ ok: false, code: 'LOGIN_TIMEOUT', message: 'Timed out waiting for Antigravity CLI to complete sign-in.' });
      }, 20000);
      flow.timer.unref?.();

      try {
        flow.child.stdin.end(trimmed + '\n');
      } catch (error) {
        killTree(flow.child, this.platform, this.spawnImpl);
        finish({ ok: false, code: 'LOGIN_FAILED', message: sanitize(error?.message || 'Could not send authorization code to Antigravity CLI.') });
      }
    });
  }

  cancelNoBrowserLogin() {
    const flow = this.loginFlow;
    if (!flow) return false;
    this.loginFlow = null;
    if (flow.urlFlushTimer) { clearTimeout(flow.urlFlushTimer); flow.urlFlushTimer = null; }
    if (flow.timer) { clearTimeout(flow.timer); flow.timer = null; }
    const onCancel = flow.onCancel;
    flow.onCancel = null;
    flow.onClose = null;
    flow.onError = null;
    killTree(flow.child, this.platform, this.spawnImpl);
    if (onCancel) onCancel();
    return true;
  }

  openSetup(kind) {
    if (kind === 'mcp') return this.setupMcp();
    if (kind === 'signout') return this.signout();
    if (kind !== 'signin') return { ok: false, code: 'BAD_REQUEST', message: 'Unknown setup step.' };
    const agy = this.find();
    if (!agy) return { ok: false, code: 'NOT_INSTALLED', message: 'Install Antigravity CLI (agy) first.' };
    fs.mkdirSync(this.directory, { recursive: true });
    const win = this.platform === 'win32';
    const done = 'When it finishes, close this window and go back to Mr Goose.';
    const lines = win
      ? ["$Host.UI.RawUI.WindowTitle = 'Mr Goose - Antigravity sign-in'",
         `Write-Host 'Sign in to Antigravity CLI with your Google account.' -ForegroundColor Green; & '${agy.replace(/'/g, "''")}' login`,
         `Write-Host ''; Write-Host '${done}' -ForegroundColor Green`]
      : ['#!/bin/sh',
         `echo 'Sign in to Antigravity CLI with your Google account.'; '${agy.replace(/'/g, "'\\''")}' login`,
         `echo; echo '${done}'; exec "\${SHELL:-/bin/sh}"`];
    const script = path.join(this.directory, `agy-${kind}.${win ? 'ps1' : 'sh'}`);
    fs.writeFileSync(script, lines.join(win ? '\r\n' : '\n'), { mode: 0o755 });
    const run = (command, args) => {
      const child = this.spawnImpl(command, args, { cwd: this.directory, env: this.childEnv(), detached: true, windowsHide: false, stdio: 'ignore' });
      child.on?.('error', () => {});
      child.unref?.();
    };
    try {
      if (win) run('powershell.exe', ['-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]);
      else if (this.platform === 'darwin') run('osascript', ['-e', `tell application "Terminal" to do script "sh '${script.replace(/'/g, '')}'"`, '-e', 'tell application "Terminal" to activate']);
      else {
        const term = findLinuxTerminal(script, this.env);
        if (!term) return { ok: false, code: 'NO_TERMINAL', message: 'No supported terminal emulator found. Run `agy login` in a terminal.' };
        run(term.command, term.args);
      }
    } catch (error) { return { ok: false, code: 'SPAWN_FAILED', message: String(error.message).slice(0, 200) }; }
    return { ok: true };
  }
}

module.exports = {
  AntigravityBridge,
  SESSION_SETTINGS,
  AGY_EFFORTS,
  stripJsonc,
  readAgyMcpConfig,
  buildSessionSettings,
  buildHookCommand,
  ensurePreToolHook,
  createParser,
  buildArgs,
  parseModels,
  parseMcpStatus,
  parseLoginStatus,
  parseUsage,
  findAntigravity,
  candidates,
};
