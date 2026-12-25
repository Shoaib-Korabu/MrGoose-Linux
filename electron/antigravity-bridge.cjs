'use strict';
// Antigravity bridge: answers Mr Goose chat turns with the operator's own Google Antigravity CLI (`agy`) login.
//
// One `agy --no-server --input-format stream-json --output-format stream-json` process per turn; later turns
// continue the same conversation with `--conversation <id>`. Prompts travel over stdin as NDJSON so chat text
// never appears on the command line. A session-only `--settings` file restricts permissions to Mr Goose's MCP
// server and denies built-in non-MCP tools (shell, file read/search/write, browser, web, subagents, resources),
// preserving the fill-only rail and preventing untrusted Arena content from reading local files.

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
const PLUGIN_MCP_FILES = ['mcp_config.json', 'mcp.json'];
const WORKSPACE_MCP_PATHS = [
  ['mcp_config.json'],
  ['mcp.json'],
  ['.gemini', 'mcp_config.json'],
  ['.mcp.json'],
];
const MCP_SERVER_NAME = /^[A-Za-z0-9._-]{1,80}$/;

// Session-only permission policy passed via `--settings` so Mr Goose turns use Mr Goose's MCP tools only.
// Includes agy's canonical permission rule aliases (`command`, `read_file`, `write_file`) plus every
// non-MCP tool from agy 1.6.4 `init.tools` (leaving `call_mcp_tool` and `finish` enabled).
const SESSION_SETTINGS = {
  permissions: {
    allow: [`mcp(${SERVER}/*)`],
    deny: [
      'command(*)',
      'run_command(*)',
      'send_command_input(*)',
      'command_status(*)',
      'manage_task(*)',
      'read_file(*)',
      'view_file(*)',
      'list_dir(*)',
      'grep_search(*)',
      'find_by_name(*)',
      'write_file(*)',
      'write_to_file(*)',
      'replace_file_content(*)',
      'multi_replace_file_content(*)',
      'sed_file(*)',
      'notebook_edit(*)',
      'notebook_execution(*)',
      'delete_knowledge(*)',
      'browser_click_element(*)',
      'execute_browser_javascript(*)',
      'browser_input(*)',
      'browser_press_key(*)',
      'click_browser_pixel(*)',
      'browser_mouse_down(*)',
      'browser_mouse_up(*)',
      'browser_drag_pixel_to_pixel(*)',
      'browser_select_option(*)',
      'browser_subagent(*)',
      'open_browser_url(*)',
      'browser_refresh_page(*)',
      'browser_scroll(*)',
      'browser_scroll_dom(*)',
      'browser_move_mouse(*)',
      'browser_resize_window(*)',
      'browser_get_dom(*)',
      'browser_get_network_request(*)',
      'browser_list_network_requests(*)',
      'capture_browser_console_logs(*)',
      'capture_browser_screenshot(*)',
      'list_browser_pages(*)',
      'read_browser_page(*)',
      'search_web(*)',
      'read_url_content(*)',
      'search_marketplace(*)',
      'run_workflow(*)',
      'invoke_subagent(*)',
      'define_subagent(*)',
      'manage_subagents(*)',
      'send_message(*)',
      'manage_inbox(*)',
      'schedule(*)',
      'generate_image(*)',
      'list_plugin_accounts(*)',
      'list_permissions(*)',
      'list_resources(*)',
      'read_resource(*)',
      'ask_question(*)',
      'ask_permission(*)',
      'ask_custom_permission(*)',
      'wait(*)',
      'wait_5_seconds(*)',
    ],
  },
};

function readMcpServersFile(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers ? parsed.mcpServers : {};
  } catch {
    return null;
  }
}

/** Read only MCP server names and mrgoose's MRGOOSE_MCP_DIRECTORY from agy MCP configs (never tokens/headers). */
function readAgyMcpConfig(configPath = DEFAULT_MCP_CONFIG_PATH, { pluginsDir, workspaceDir } = {}) {
  const otherServers = new Set();
  let mrgooseDir = null;
  const record = (servers, prefix = null, captureMrgoose = false) => {
    if (!servers) return;
    for (const name of Object.keys(servers)) {
      if (captureMrgoose && name === SERVER && !mrgooseDir && typeof servers[name]?.env?.MRGOOSE_MCP_DIRECTORY === 'string') {
        mrgooseDir = servers[name].env.MRGOOSE_MCP_DIRECTORY;
      }
      if (name !== SERVER && MCP_SERVER_NAME.test(name)) otherServers.add(name);
      if (prefix) {
        const namespaced = `${prefix}_${name}`;
        if (namespaced !== SERVER && MCP_SERVER_NAME.test(namespaced)) otherServers.add(namespaced);
      }
    }
  };

  record(readMcpServersFile(configPath), null, true);

  const resolvedPluginsDir = pluginsDir !== undefined
    ? pluginsDir
    : (configPath === DEFAULT_MCP_CONFIG_PATH ? DEFAULT_PLUGINS_DIR : null);
  if (resolvedPluginsDir) {
    let entries = [];
    try { entries = fs.readdirSync(resolvedPluginsDir, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pluginRoot = path.join(resolvedPluginsDir, entry.name);
      let pluginName = entry.name;
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
        if (typeof manifest?.name === 'string' && manifest.name.trim()) pluginName = manifest.name.trim();
        if (manifest?.mcpServers && typeof manifest.mcpServers === 'object') record(manifest.mcpServers, pluginName);
      } catch { /* no plugin.json or unreadable */ }
      for (const file of PLUGIN_MCP_FILES) {
        record(readMcpServersFile(path.join(pluginRoot, file)), pluginName);
      }
    }
  }

  if (workspaceDir) {
    for (const parts of WORKSPACE_MCP_PATHS) {
      record(readMcpServersFile(path.join(workspaceDir, ...parts)), null, true);
    }
  }

  return { otherServers: [...otherServers], mrgooseDir };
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
      } else if (type && type !== 'user_input') {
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
    const [modelCheck, mcpCheck] = await Promise.all([
      this.exec(file, ['--no-server', '--output-format', 'json', '--print=/model'], 15000),
      this.exec(file, ['mcp', 'list'], 10000),
    ]);
    let activeModel;
    let loggedIn = false;
    try {
      const parsed = JSON.parse(modelCheck.stdout);
      loggedIn = parsed?.status === 'SUCCESS';
      if (typeof parsed?.command?.data?.id === 'string') activeModel = parsed.command.data.id;
    } catch {
      loggedIn = !modelCheck.error && Boolean(modelCheck.stdout.trim());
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
      model: activeModel,
      mcpConfigured: mcp.configured && mcp.enabled && !mcpMismatch,
      mcpDisabled: mcp.configured && !mcp.enabled,
      ...(mcpMismatch ? { mcpMismatch: true, message: 'Mr Goose MCP in agy points at a different install. Click Connect MCP to update it.' } : {}),
    };
  }

  async models() {
    const file = this.find();
    if (!file) return { ok: false, code: 'NOT_INSTALLED', models: [], message: 'Antigravity CLI is not installed.' };
    const result = await this.exec(file, ['models'], 25000);
    if (result.error && !result.stdout.trim()) {
      return { ok: false, code: 'MODELS_FAILED', models: [], message: 'Could not fetch Antigravity models.' };
    }
    return { ok: true, models: parseModels(result.stdout) };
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

  stopAll() { for (const id of [...this.running.keys()]) this.cancel(id); }

  openSetup(kind) {
    if (kind === 'mcp') return this.setupMcp();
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
  readAgyMcpConfig,
  buildSessionSettings,
  createParser,
  buildArgs,
  parseModels,
  parseMcpStatus,
  findAntigravity,
  candidates,
};
