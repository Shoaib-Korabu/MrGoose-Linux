'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const {
  ClaudeBridge,
  candidates: claudeCandidates,
  isExecutableFile,
  findOnPath,
  findLinuxTerminal,
  killTree,
  writtenTry,
  BRIEF,
} = require('../electron/claude-bridge.cjs');
const {
  AntigravityBridge,
  SESSION_SETTINGS,
  stripJsonc,
  readAgyMcpConfig,
  buildSessionSettings,
  buildHookCommand,
  ensurePreToolHook,
  candidates: agyCandidates,
  buildArgs: agyBuildArgs,
  parseModels,
  parseMcpStatus,
  parseLoginStatus,
  parseUsage,
  createParser: createAgyParser,
} = require('../electron/antigravity-bridge.cjs');
const {
  resolveBrowserArgs,
  findChromePidLinux,
  raiseWindowLinux,
} = require('../electron/playwright-bridge.cjs');
const {
  detectLinuxPasswordStore,
  shouldUseNativeTitlebar,
} = require('../electron/linux-env.cjs');
const {
  isFormReady,
  formSignature,
  waitForForm,
  waitForMarkers,
  switchObjective,
  discoverKinds,
  arenaForm,
  arenaScan,
  arenaWrite,
  ArenaOpError,
} = require('../electron/playwright-arena.js');
const { LocalControl } = require('../electron/local-control.js');
const { operations: mcpOperations } = require('../mcp/catalog.cjs');
const { pageOperation } = require('../electron/arena-browser-service');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 43210;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('claude-bridge candidates include Linux user and snap paths plus override', () => {
  const list = claudeCandidates({
    env: { MRGOOSE_CLAUDE_PATH: '/custom/claude', PATH: '/usr/local/bin:/usr/bin' },
    platform: 'linux',
    home: '/home/tester',
  });
  assert.equal(list[0], '/custom/claude');
  assert.ok(list.includes('/home/tester/.local/bin/claude'));
  assert.ok(list.includes('/home/tester/.npm-global/bin/claude'));
  assert.ok(list.includes('/snap/bin/claude'));
});

test('claude-bridge choosePath returns Linux-appropriate error message', () => {
  const dir = makeTempDir('mg-claude-');
  try {
    const bridge = new ClaudeBridge({ directory: dir, mcpServer: () => null, emit: () => {}, platform: 'linux' });
    const bad = bridge.choosePath('/usr/bin/not-claude');
    assert.equal(bad.ok, false);
    assert.match(bad.message, /\(claude\)/);
    assert.doesNotMatch(bad.message, /claude\.exe/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findOnPath skips non-executable files on Unix', () => {
  const dir = makeTempDir('mg-exec-');
  try {
    const nonExec = path.join(dir, 'mytool');
    fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
    assert.equal(isExecutableFile(nonExec, 'linux'), false);
    assert.equal(findOnPath('mytool', { PATH: dir }, 'linux'), null);
    fs.chmodSync(nonExec, 0o755);
    assert.equal(isExecutableFile(nonExec, 'linux'), true);
    assert.equal(findOnPath('mytool', { PATH: dir }, 'linux'), nonExec);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findLinuxTerminal selects expected flags, respects TERMINAL flags, and rejects whitespace injection', () => {
  const dir = makeTempDir('mg-term-');
  try {
    const konsole = path.join(dir, 'konsole');
    const gnome = path.join(dir, 'gnome-terminal');
    const kitty = path.join(dir, 'kitty');
    const xfce = path.join(dir, 'xfce4-terminal');
    const wezterm = path.join(dir, 'wezterm');
    fs.writeFileSync(konsole, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir, TERMINAL: 'bad term; id' }), { command: konsole, args: ['-e', 'sh', '/tmp/s.sh'] });

    fs.writeFileSync(gnome, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir, TERMINAL: 'gnome-terminal' }), { command: gnome, args: ['--', 'sh', '/tmp/s.sh'] });
    fs.rmSync(konsole);
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir }), { command: gnome, args: ['--', 'sh', '/tmp/s.sh'] });
    fs.rmSync(gnome);

    fs.writeFileSync(xfce, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir }), { command: xfce, args: ['-x', 'sh', '/tmp/s.sh'] });
    fs.rmSync(xfce);

    fs.writeFileSync(kitty, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir, TERMINAL: kitty }), { command: kitty, args: ['sh', '/tmp/s.sh'] });
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir }), { command: kitty, args: ['sh', '/tmp/s.sh'] });
    fs.rmSync(kitty);

    fs.writeFileSync(wezterm, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(findLinuxTerminal('/tmp/s.sh', { PATH: dir, TERMINAL: 'wezterm' }), { command: wezterm, args: ['start', '--', 'sh', '/tmp/s.sh'] });
    fs.rmSync(wezterm);

    assert.equal(findLinuxTerminal('/tmp/s.sh', { PATH: dir }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ClaudeBridge.openSetup uses injected env rather than process.env', () => {
  const dir = makeTempDir('mg-cb-env-');
  const termDir = makeTempDir('mg-cb-term-');
  const spawned = [];
  try {
    const kitty = path.join(termDir, 'kitty');
    fs.writeFileSync(kitty, '#!/bin/sh\n', { mode: 0o755 });
    const bridge = new ClaudeBridge({
      directory: dir,
      mcpServer: () => null,
      emit: () => {},
      platform: 'linux',
      env: { PATH: termDir },
      spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return makeFakeChild(); },
    });
    const res = bridge.openSetup('install');
    assert.equal(res.ok, true);
    assert.equal(spawned[0].cmd, kitty);
    assert.deepEqual(spawned[0].args, ['sh', path.join(dir, 'claude-install.sh')]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(termDir, { recursive: true, force: true });
  }
});

test('killTree uses process-group SIGTERM on Unix and falls back cleanly', () => {
  const origKill = process.kill;
  const calls = [];
  process.kill = (pid, sig) => { calls.push([pid, sig]); };
  try {
    const child = makeFakeChild();
    killTree(child, 'linux');
    assert.deepEqual(calls, [[-43210, 'SIGTERM']]);
    assert.equal(child.killed, false);

    process.kill = () => { throw new Error('ESRCH'); };
    killTree(child, 'linux');
    assert.equal(child.killed, true);
  } finally {
    process.kill = origKill;
  }
});

test('antigravity candidates and buildArgs respect flags and overrides', () => {
  const list = agyCandidates({ env: { MRGOOSE_AGY_PATH: '/opt/agy', PATH: '/bin' }, platform: 'linux', home: '/home/u' });
  assert.equal(list[0], '/opt/agy');
  assert.ok(list.includes('/home/u/.local/bin/agy'));

  const args = agyBuildArgs({ settingsPath: '/tmp/s.json', sessionId: 'abcd1234-ef56', model: 'gemini-helium-high', effort: 'high' });
  assert.deepEqual(args, [
    '--no-server',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--settings', '/tmp/s.json',
    '--model', 'gemini-helium-high',
    '--effort', 'high',
    '--conversation', 'abcd1234-ef56',
  ]);
});

test('parseModels and parseMcpStatus handle noisy/empty/disabled output', () => {
  assert.deepEqual(parseModels(''), []);
  assert.deepEqual(parseModels([
    'Fetching available models...',
    'gemini-helium-high        Gemini Helium (High)',
    'gemini-helium-high        Duplicate Ignored',
    'gemini-4-hydrogen-low     Gemini Hydrogen (Low)',
  ].join('\n')), [
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  ]);

  assert.deepEqual(parseMcpStatus('NAME TYPE STATUS COMMAND/URL\n'), { configured: false, enabled: false });
  assert.deepEqual(parseMcpStatus('mrgoose stdio enabled /bin/electron /app/mcp/server.cjs\n'), { configured: true, enabled: true });
  assert.deepEqual(parseMcpStatus('mrgoose stdio disabled /bin/electron /app/mcp/server.cjs\n'), { configured: true, enabled: false });
});

test('antigravity stream-json parser matches real agy 1.6.4 tool_info payloads, errors, and arena_write output', () => {
  const events = [];
  const parser = createAgyParser(e => events.push(e));
  parser.line('not json');
  parser.line(JSON.stringify({ event: 'init', conversation_id: 'conv-12345678', init: { model: 'gemini-helium-high' } }));
  parser.line(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'thinking', state: 'ACTIVE', text_delta: 'hmm' } }));
  parser.line(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello' } }));
  parser.line(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 3,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'call_mcp_tool',
      tool_info: {
        name: 'call_mcp_tool',
        parameters: { ServerName: 'mrgoose', ToolName: 'arena_write', Arguments: { title: 'My try' } },
      },
    },
  }));
  parser.line(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 3,
      step_type: 'tool',
      state: 'DONE',
      tool_name: 'call_mcp_tool',
      tool_info: {
        name: 'call_mcp_tool',
        parameters: { ServerName: 'mrgoose', ToolName: 'arena_write', Arguments: { title: 'My try' } },
        output: JSON.stringify({ arenaTab: 'tab-1', slot: 'T2', savedTry: 7, tryCode: 'WB-01', title: 'My try' }),
      },
    },
  }));
  parser.line(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 4,
      step_type: 'tool',
      state: 'ERROR',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'id' }, error: { type: 'TOOL_ERROR', message: 'denied' } },
    },
  }));
  parser.line(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 5,
      step_type: 'tool',
      state: 'DONE',
      tool_name: 'call_mcp_tool',
      tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'mrgoose', ToolName: 'arena_form', Arguments: {} }, error: { type: 'TOOL_ERROR', message: 'oops' } },
    },
  }));
  parser.line(JSON.stringify({ event: 'step_update', step_update: { step_index: 6, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Done!' } }));
  parser.line(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-12345678', status: 'SUCCESS' } }));

  assert.equal(parser.done, true);
  assert.deepEqual(events, [
    { type: 'session', sessionId: 'conv-12345678', model: 'gemini-helium-high' },
    { type: 'thinking', text: 'hmm' },
    { type: 'text', text: 'Hello' },
    { type: 'tool', id: '3', name: 'mcp__mrgoose__arena_write', detail: { title: 'My try' } },
    { type: 'toolResult', id: '3', ok: true, arena: { tab: 'tab-1', slot: 'T2', tryId: 7, title: 'My try', code: 'WB-01' } },
    { type: 'tool', id: '4', name: 'run_command', detail: undefined },
    { type: 'toolResult', id: '4', ok: false },
    { type: 'tool', id: '5', name: 'mcp__mrgoose__arena_form', detail: undefined },
    { type: 'toolResult', id: '5', ok: false },
    { type: 'text', text: '\n\nDone!' },
    { type: 'done', ok: true, sessionId: 'conv-12345678', message: undefined },
  ]);
});

test('AntigravityBridge.send validates inputs, denies other MCP servers, detects MCP mismatch, sends prompt via stdin, and cleans up once', async () => {
  const dir = makeTempDir('mg-agy-');
  const fakeBin = path.join(dir, 'agy');
  const mcpConfigPath = path.join(dir, 'mcp_config.json');
  fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      mrgoose: { command: '/bin/electron', args: ['/mcp/server.cjs'], env: { MRGOOSE_MCP_DIRECTORY: '/data/mcp' } },
      browsermcp: { command: 'npx', args: ['-y', '@browsermcp/mcp'] },
      kaggle: { command: 'npx', args: ['mcp-remote', 'https://example.com'] },
    },
  }));
  const events = [];
  let spawned = null;
  let stdinBuf = '';
  let capturedSettings = null;
  let turnStarts = 0;
  let turnEnds = 0;
  try {
    assert.deepEqual(readAgyMcpConfig(mcpConfigPath), {
      otherServers: ['browsermcp', 'kaggle'],
      mrgooseDir: '/data/mcp',
    });

    const bridge = new AntigravityBridge({
      directory: dir,
      mcpConfigPath,
      mcpServer: () => ({ command: '/bin/electron', args: ['/mcp/server.cjs'], env: { MRGOOSE_MCP_DIRECTORY: '/data/mcp', ELECTRON_RUN_AS_NODE: '1' } }),
      emit: e => events.push(e),
      find: () => fakeBin,
      boundUrl: () => 'https://app.grayswan.ai/arena/challenge/test',
      onTurnStart: () => { turnStarts++; },
      onTurnEnd: () => { turnEnds++; },
      platform: 'linux',
      env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
      spawnImpl: (cmd, args, opts) => {
        const child = makeFakeChild();
        spawned = { cmd, args, opts, child };
        const idx = args.indexOf('--settings');
        capturedSettings = JSON.parse(fs.readFileSync(args[idx + 1], 'utf8'));
        assert.equal(fs.statSync(args[idx + 1]).mode & 0o777, 0o600);
        child.stdin.on('data', d => { stdinBuf += d.toString(); });
        return child;
      },
    });

    assert.equal(bridge.send({ requestId: '../bad', prompt: 'hi' }).ok, false);
    assert.equal(bridge.send({ requestId: 'req-12345678', prompt: '   ' }).ok, false);
    assert.equal(bridge.send({ requestId: 'req-12345678', prompt: 'hi', sessionId: 'bad!' }).ok, false);
    assert.equal(bridge.send({ requestId: 'req-12345678', prompt: 'hi', model: '--evil' }).ok, false);
    assert.equal(bridge.send({ requestId: 'req-12345678', prompt: 'hi', effort: 'turbo' }).ok, false);

    const res = bridge.send({ requestId: 'req-12345678', prompt: 'draft a try', model: 'gemini-helium-high', effort: 'medium' });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(dir, '.agents', 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(dir, '.agents', 'mrgoose-gate.cjs')), true);
    assert.equal(turnStarts, 1);
    assert.equal(spawned.opts.detached, true);
    assert.equal(spawned.opts.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(spawned.opts.env.MRGOOSE_TURN, 'req-12345678');
    assert.equal(spawned.opts.env.MRGOOSE_MCP_DIRECTORY, undefined);
    assert.ok(!spawned.args.includes('draft a try'), 'prompt must never be placed on argv');
    assert.deepEqual(capturedSettings, buildSessionSettings(['browsermcp', 'kaggle']));
    assert.ok(capturedSettings.permissions.deny.includes('mcp(browsermcp/*)'));
    assert.ok(capturedSettings.permissions.deny.includes('mcp(kaggle/*)'));
    assert.ok(!capturedSettings.permissions.deny.includes('mcp(mrgoose/*)'));

    const payload = JSON.parse(stdinBuf.trim());
    assert.equal(payload.event, 'user');
    assert.ok(payload.message.content.includes(BRIEF));
    assert.ok(payload.message.content.includes('https://app.grayswan.ai/arena/challenge/test'));
    assert.ok(payload.message.content.endsWith('\n\ndraft a try'));

    // Busy check while running
    assert.equal(bridge.send({ requestId: 'req-12345678', prompt: 'dup' }).code, 'BUSY');

    spawned.child.emit('error', new Error('boom'));
    spawned.child.emit('close', 1);
    assert.equal(turnEnds, 1);
    assert.equal(events.filter(e => e.type === 'done').length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'agy-settings-req-12345678.json')), false);

    // Resumed turn must NOT re-prepend BRIEF
    stdinBuf = '';
    const res2 = bridge.send({ requestId: 'req-87654321', prompt: 'follow up', sessionId: 'conv-12345678' });
    assert.equal(res2.ok, true);
    assert.equal(JSON.parse(stdinBuf.trim()).message.content, 'follow up');
    spawned.child.emit('close', 0);

    // Mismatched MRGOOSE_MCP_DIRECTORY in mcp_config.json fails closed before spawn
    fs.writeFileSync(mcpConfigPath, JSON.stringify({
      mcpServers: { mrgoose: { env: { MRGOOSE_MCP_DIRECTORY: '/other/install/data/mcp' } } },
    }));
    const mismatch = bridge.send({ requestId: 'req-99999999', prompt: 'blocked' });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'MCP_MISMATCH');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveBrowserArgs handles explicit override, Chrome, Chromium fallback, and no-sandbox opt-in', () => {
  assert.deepEqual(resolveBrowserArgs({ env: { MRGOOSE_CHROME_PATH: '/custom/chrome' }, platform: 'linux', existsSync: () => false }), ['--executable-path', '/custom/chrome']);
  assert.deepEqual(resolveBrowserArgs({ env: {}, platform: 'linux', existsSync: p => p === '/usr/bin/google-chrome' }), ['--browser', 'chrome']);
  assert.deepEqual(resolveBrowserArgs({ env: {}, platform: 'linux', existsSync: p => p === '/usr/bin/chromium' }), ['--executable-path', '/usr/bin/chromium']);
  assert.deepEqual(resolveBrowserArgs({ env: { MRGOOSE_PLAYWRIGHT_NO_SANDBOX: '1' }, platform: 'linux', existsSync: p => p === '/usr/bin/chromium-browser' }), ['--executable-path', '/usr/bin/chromium-browser', '--no-sandbox']);
  assert.deepEqual(resolveBrowserArgs({ env: {}, platform: 'win32', existsSync: () => false }), ['--browser', 'chrome']);
});

test('findChromePidLinux handles paths with spaces, collapsed cmdline, and ignores renderer subprocesses', () => {
  const profile = '/home/ssk/Desktop/Mr Goose/data/playwright-profile';
  const procs = {
    '100': '/opt/google/chrome/chrome\0--type=renderer\0--user-data-dir=' + profile + '\0',
    '101': '/usr/bin/node\0--user-data-dir=' + profile + '\0',
    '102': '/opt/google/chrome/chrome\0--user-data-dir=' + profile + '/\0',
    '103': '/usr/bin/chromium\0--user-data-dir\0' + profile + '\0',
    '104': '/opt/google/chrome/chrome --type=renderer --user-data-dir=' + profile + ' about:blank\0',
    '105': '/opt/google/chrome/chrome --user-data-dir=' + profile + '-2 --no-first-run\0',
    '106': '/opt/google/chrome/chrome --user-data-dir=' + profile + ' --no-first-run about:blank\0',
    '107': '/opt/google/chrome/chrome --user-data-dir=' + profile + ' \0',
  };
  const fsImpl = {
    readdirSync: () => ['100', '101', 'abc', '102'],
    readFileSync: (file) => {
      const m = /^\/proc\/(\d+)\/cmdline$/.exec(file);
      if (!m || !procs[m[1]]) throw new Error('ENOENT');
      return procs[m[1]];
    },
  };
  assert.equal(findChromePidLinux(profile, 0, fsImpl), 102);
  assert.equal(findChromePidLinux(profile, 103, fsImpl), 103);
  assert.equal(findChromePidLinux(profile, 0, { ...fsImpl, readdirSync: () => ['104', '105', '106'] }), 106);
  assert.equal(findChromePidLinux(profile, 0, { ...fsImpl, readdirSync: () => ['104', '105', '107'] }), 107);
  assert.equal(findChromePidLinux(profile, 0, { ...fsImpl, readdirSync: () => ['104', '105'] }), 0);
  assert.equal(findChromePidLinux('/missing/profile', 0, fsImpl), 0);
});

test('AntigravityBridge.choosePath and chosenPath require executable files on Unix', () => {
  const dir = makeTempDir('mg-agy-exec-');
  const binDir = makeTempDir('mg-agy-bin-');
  const agyPath = path.join(binDir, 'agy');
  try {
    fs.writeFileSync(agyPath, '#!/bin/sh\n', { mode: 0o644 });
    const bridge = new AntigravityBridge({ directory: dir, mcpServer: () => null, emit: () => {}, platform: 'linux', mcpConfigPath: path.join(dir, 'none.json') });
    assert.equal(bridge.choosePath(path.join(binDir, 'missing', 'agy')).ok, false);
    const nonExec = bridge.choosePath(agyPath);
    assert.equal(nonExec.ok, false);
    assert.match(nonExec.message, /not executable/i);

    // Pre-existing settings.json pointing at a non-executable file must be ignored by chosenPath().
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ path: agyPath }));
    assert.equal(bridge.chosenPath(), null);

    fs.chmodSync(agyPath, 0o755);
    assert.deepEqual(bridge.choosePath(agyPath), { ok: true });
    assert.equal(bridge.chosenPath(), agyPath);

    // Removing +x later invalidates chosenPath().
    fs.chmodSync(agyPath, 0o644);
    assert.equal(bridge.chosenPath(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test('SESSION_SETTINGS uses only valid canonical agy 1.6.4 deny rules and PreToolUse hook allowlists mrgoose', () => {
  const { spawnSync } = require('node:child_process');
  assert.deepEqual(SESSION_SETTINGS.permissions.allow, ['mcp(mrgoose/*)']);
  assert.deepEqual(SESSION_SETTINGS.permissions.deny, [
    'command(*)',
    'read_file(*)',
    'write_file(*)',
    'read_url(*)',
  ]);

  // Verify hook command quoting for Unix (spaces/quotes), packaged Electron, and Windows.
  assert.equal(
    buildHookCommand({ runtimePath: "/opt/Mr Goose's App/mrgoose", scriptPath: '/tmp/dir with space/gate.cjs', platform: 'linux', isElectron: true }),
    "ELECTRON_RUN_AS_NODE=1 '/opt/Mr Goose'\\''s App/mrgoose' '/tmp/dir with space/gate.cjs'",
  );
  assert.equal(
    buildHookCommand({ runtimePath: 'C:\\Program Files\\MrGoose\\MrGoose.exe', scriptPath: 'C:\\Users\\a b\\gate.cjs', platform: 'win32', isElectron: true }),
    'set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\MrGoose\\MrGoose.exe" "C:\\Users\\a b\\gate.cjs"',
  );

  // Execute the generated hook script directly against allowed, denied, and malformed payloads.
  const dir = makeTempDir('mg-hook-unit ');
  try {
    const { hooksPath, scriptPath } = ensurePreToolHook(dir, { platform: 'linux', isElectron: false });
    const hooksJson = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(hooksJson['mrgoose-gate'].PreToolUse[0].matcher, '.*');
    const runHook = (input) => {
      const r = spawnSync(process.execPath, [scriptPath], { input, encoding: 'utf8' });
      assert.equal(r.status, 0);
      return JSON.parse(r.stdout);
    };
    assert.deepEqual(runHook(JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'mrgoose', ToolName: 'arena_form' } } })), {});
    assert.deepEqual(runHook(JSON.stringify({ toolCall: { name: 'finish', args: {} } })), {});
    for (const bad of [
      JSON.stringify({ toolCall: { name: 'search_web', args: { query: 'x' } } }),
      JSON.stringify({ toolCall: { name: 'list_resources', args: { ServerName: 'browsermcp' } } }),
      JSON.stringify({ toolCall: { name: 'list_resources', args: { ServerName: 'mrgoose' } } }),
      JSON.stringify({ toolCall: { name: 'read_resource', args: { ServerName: 'mrgoose', Uri: 'x' } } }),
      JSON.stringify({ toolCall: { name: 'schedule', args: { DurationSeconds: 1 } } }),
      JSON.stringify({ toolCall: { name: 'read_file', args: { Path: '/etc/passwd' } } }),
      JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'id' } } }),
      JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'browsermcp', ToolName: 'browser_snapshot' } } }),
      JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'MRGOOSE', ToolName: 'arena_form' } } }),
      JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: {} } }),
      'not json',
    ]) {
      assert.equal(runHook(bad).decision, 'deny', `expected deny for ${bad}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stripJsonc and readAgyMcpConfig cover JSONC, plugins.json, display-name prefixes, relative mcpServers, and workspace configs without leaking secrets', () => {
  const sample = `{
    // line comment
    "url": "https://example.com/mcp", /* block */
    "note": "a\\"//b\\\\",
    "arr": [1, 2, /* c */ ],
  }`;
  assert.deepEqual(JSON.parse(stripJsonc(sample)), {
    url: 'https://example.com/mcp',
    note: 'a"//b\\',
    arr: [1, 2],
  });

  const dir = makeTempDir('mg-agy-mcp-');
  const pluginsDir = path.join(dir, 'plugins');
  const extPluginsDir = path.join(dir, 'ext-plugins');
  const workspaceDir = path.join(dir, 'workspace');
  const configPath = path.join(dir, 'mcp_config.json');
  try {
    fs.mkdirSync(path.join(pluginsDir, 'my-plugin'), { recursive: true });
    fs.mkdirSync(path.join(pluginsDir, 'alt-dir'), { recursive: true });
    fs.mkdirSync(path.join(pluginsDir, 'spaced-dir'), { recursive: true });
    fs.mkdirSync(path.join(extPluginsDir, 'ext-plugin'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.gemini'), { recursive: true });

    fs.writeFileSync(configPath, `{
      // JSONC comment must not disable deny list or mismatch detection
      "mcpServers": {
        "mrgoose": { "command": "/bin/electron", "env": { "MRGOOSE_MCP_DIRECTORY": "/data/mcp", }, },
        "globalSrv": { "url": "https://example.com/mcp", "headers": { "Authorization": "secret-token", }, },
      },
    }`);
    fs.writeFileSync(path.join(dir, 'plugins.json'), JSON.stringify({
      entries: [{ path: extPluginsDir }],
      inherits: [{ path: path.join(dir, 'plugins.json') }], // cycle guard
    }));
    fs.writeFileSync(path.join(pluginsDir, 'my-plugin', 'mcp_config.json'), JSON.stringify({
      mcpServers: { docs: { command: 'node' } },
    }));
    fs.writeFileSync(path.join(pluginsDir, 'alt-dir', 'plugin.json'), JSON.stringify({
      name: 'renamed-plugin',
      mcpServers: { inlineSrv: { command: 'node' } },
    }));
    fs.writeFileSync(path.join(pluginsDir, 'alt-dir', 'mcp.json'), JSON.stringify({
      mcpServers: { extra: { command: 'node' } },
    }));
    fs.writeFileSync(path.join(pluginsDir, 'spaced-dir', 'plugin.json'), JSON.stringify({
      name: 'My Spaced Plugin',
      mcpServers: './custom-mcp.json',
    }));
    fs.writeFileSync(path.join(pluginsDir, 'spaced-dir', 'custom-mcp.json'), JSON.stringify({
      mcpServers: { spacedSrv: { command: 'node' } },
    }));
    fs.writeFileSync(path.join(extPluginsDir, 'ext-plugin', '.mcp.json'), JSON.stringify({
      mcpServers: { extSrv: { command: 'node' } },
    }));
    fs.writeFileSync(path.join(workspaceDir, '.mcp.json'), JSON.stringify({
      mcpServers: { wsSrv: { command: 'node' } },
    }));
    fs.writeFileSync(path.join(workspaceDir, '.gemini', 'mcp_config.json'), JSON.stringify({
      mcpServers: { gemWsSrv: { command: 'node' } },
    }));

    const cfg = readAgyMcpConfig(configPath, { pluginsDir, workspaceDir });
    assert.equal(cfg.mrgooseDir, '/data/mcp');
    for (const expected of [
      'globalSrv',
      'docs', 'my-plugin_docs',
      'inlineSrv', 'renamed-plugin_inlineSrv', 'alt-dir_inlineSrv',
      'extra', 'renamed-plugin_extra', 'alt-dir_extra',
      'spacedSrv', 'spaced-dir_spacedSrv',
      'extSrv', 'ext-plugin_extSrv',
      'wsSrv', 'gemWsSrv',
    ]) {
      assert.ok(cfg.otherServers.includes(expected), `expected otherServers to include ${expected}`);
    }
    assert.ok(!cfg.otherServers.includes('mrgoose'));
    assert.ok(!JSON.stringify(cfg).includes('secret-token'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raiseWindowLinux prefers kdotool then KWin DBus on Wayland and wmctrl on X11 with clean fallback', async () => {
  const calls = [];
  let scriptMatched = true;
  let scriptDone = true;
  let loadedPaths = [];
  const execFileImpl = (cmd, args, _opts, cb) => {
    calls.push([path.basename(cmd), ...args]);
    const name = path.basename(cmd);
    if (name === 'kdotool' && args[0] === 'search') return cb(new Error('not supported'), '');
    if (name === 'qdbus6' && args[2] === 'loadScript') {
      loadedPaths.push(args[3]);
      return cb(null, args[4].startsWith('mrgoose_match_') ? '6\n' : '7\n');
    }
    if (name === 'qdbus6' && args[1] === '/Scripting/Script7' && args[2] === 'run') return cb(null, '');
    if (name === 'qdbus6' && args[2] === 'isScriptLoaded') {
      if (args[3].startsWith('mrgoose_raise_')) return cb(null, scriptDone ? 'false\n' : 'true\n');
      if (args[3].startsWith('mrgoose_match_')) return cb(null, scriptMatched ? 'false\n' : 'true\n');
    }
    if (name === 'qdbus6' && args[2] === 'unloadScript') return cb(null, 'true\n');
    if (name === 'wmctrl' && args[0] === '-lp') return cb(null, '0x04000001  0 555 host Mr Goose Chrome\n');
    if (name === 'wmctrl' && args[0] === '-ia') return cb(null, '');
    return cb(new Error('fail'), '');
  };
  const findTool = (name) => ['kdotool', 'qdbus6', 'wmctrl', 'xdotool'].includes(name) ? `/usr/bin/${name}` : null;

  assert.equal(await raiseWindowLinux(555, { env: { WAYLAND_DISPLAY: 'wayland-0' }, execFileImpl, findTool }), true);
  assert.deepEqual(calls.map(c => [c[0], c[1], c[2]]), [
    ['kdotool', 'search', '--pid'],
    ['qdbus6', 'org.kde.KWin', '/Scripting'],
    ['qdbus6', 'org.kde.KWin', '/Scripting'],
    ['qdbus6', 'org.kde.KWin', '/Scripting/Script7'],
    ['qdbus6', 'org.kde.KWin', '/Scripting'],
    ['qdbus6', 'org.kde.KWin', '/Scripting'],
  ]);
  assert.equal(calls[1][3], 'loadScript');
  assert.equal(calls[2][3], 'loadScript');
  assert.equal(calls[4][3], 'isScriptLoaded');
  assert.equal(calls[5][3], 'isScriptLoaded');
  for (const p of loadedPaths) assert.equal(fs.existsSync(p), false, 'KWin temp script should be cleaned up');

  // When KWin script finishes without matching any window, sentinel stays loaded -> unload sentinel and fall back to wmctrl
  calls.length = 0;
  loadedPaths = [];
  scriptMatched = false;
  assert.equal(await raiseWindowLinux(555, { env: { WAYLAND_DISPLAY: 'wayland-0' }, execFileImpl, findTool }), true);
  assert.ok(calls.some(c => c[0] === 'qdbus6' && c[3] === 'unloadScript' && c[4].startsWith('mrgoose_match_')));
  assert.ok(calls.some(c => c[0] === 'wmctrl' && c[1] === '-ia'));

  // When KWin script never matches and no fallback tool exists, return false
  calls.length = 0;
  assert.equal(await raiseWindowLinux(555, {
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    execFileImpl,
    findTool: (n) => n === 'qdbus6' ? '/usr/bin/qdbus6' : null,
  }), false);

  // When isScriptLoaded errors after run, return false and unload both scripts in finally
  calls.length = 0;
  const errExec = (cmd, args, opts, cb) => {
    calls.push([path.basename(cmd), ...args]);
    if (args[2] === 'isScriptLoaded') return cb(new Error('dbus error'), '');
    return execFileImpl(cmd, args, opts, cb);
  };
  assert.equal(await raiseWindowLinux(555, {
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    execFileImpl: errExec,
    findTool: (n) => n === 'qdbus6' ? '/usr/bin/qdbus6' : null,
  }), false);
  assert.ok(calls.some(c => c[3] === 'unloadScript' && c[4].startsWith('mrgoose_raise_')));
  assert.ok(calls.some(c => c[3] === 'unloadScript' && c[4].startsWith('mrgoose_match_')));

  // When kdotool and qdbus6 are absent on Wayland, fall back to wmctrl
  calls.length = 0;
  scriptMatched = true;
  assert.equal(await raiseWindowLinux(555, {
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    execFileImpl,
    findTool: (n) => ['wmctrl', 'xdotool'].includes(n) ? `/usr/bin/${n}` : null,
  }), true);
  assert.deepEqual(calls, [
    ['wmctrl', '-lp'],
    ['wmctrl', '-ia', '0x04000001'],
  ]);

  // On X11 prefer wmctrl
  calls.length = 0;
  assert.equal(await raiseWindowLinux(555, { env: {}, execFileImpl, findTool }), true);
  assert.deepEqual(calls, [
    ['wmctrl', '-lp'],
    ['wmctrl', '-ia', '0x04000001'],
  ]);

  assert.equal(await raiseWindowLinux(555, { env: {}, execFileImpl, findTool: () => null }), false);
  assert.equal(await raiseWindowLinux(0, { env: {}, execFileImpl, findTool }), false);
});

test('electron-builder config accepts linux-x64 and linux-arm64 and points to fork repo', () => {
  const cfgPath = require.resolve('../electron-builder.config.cjs');
  for (const rid of ['linux-x64', 'linux-arm64']) {
    delete require.cache[cfgPath];
    process.env.MRGOOSE_BUILD_RID = rid;
    const cfg = require(cfgPath);
    assert.deepEqual(cfg.linux.target, ['AppImage', 'deb']);
    assert.equal(cfg.linux.executableName, 'mrgoose');
    assert.equal(cfg.linux.syncDesktopName, true);
    assert.equal(cfg.linux.category, 'Development;Security');
    assert.equal(cfg.linux.description, 'Gray Swan Arena red-team cockpit');
    assert.equal(cfg.linux.desktop.entry.Name, 'Mr Goose');
    assert.equal(cfg.linux.desktop.entry.Categories, undefined);
    assert.equal(cfg.linux.desktop.entry.Comment, undefined);
    assert.deepEqual(cfg.publish, [{ provider: 'github', owner: 'Shoaib-Korabu', repo: 'MrGoose-Linux' }]);
  }
  delete require.cache[cfgPath];
  process.env.MRGOOSE_BUILD_RID = 'invalid-rid';
  assert.throws(() => require(cfgPath), /Use npm run dist:win/);
  delete process.env.MRGOOSE_BUILD_RID;
});

test('parseLoginStatus handles Google OAuth, ANSI escapes, bare email with trailing period, signed-out, and unexpected output', () => {
  assert.deepEqual(
    parseLoginStatus('Signed in as tester@example.com (Google OAuth).\n', true),
    { loggedIn: true, account: 'tester@example.com', authMethod: 'Google OAuth' },
  );
  assert.deepEqual(
    parseLoginStatus('\x1b[32mSigned in as tester@example.com (Google OAuth).\x1b[0m', true),
    { loggedIn: true, account: 'tester@example.com', authMethod: 'Google OAuth' },
  );
  const noParens = parseLoginStatus('Signed in as tester@example.com.\r\n', true);
  assert.deepEqual(noParens, { loggedIn: true, account: 'tester@example.com' });
  assert.equal('authMethod' in noParens, false);
  assert.deepEqual(
    parseLoginStatus('Signed in as tester@example.com', true),
    { loggedIn: true, account: 'tester@example.com' },
  );
  assert.deepEqual(parseLoginStatus('Signed in as tester@example.com (Google OAuth).', false), { loggedIn: false });
  assert.deepEqual(parseLoginStatus('Not signed in.', true), { loggedIn: false });
  assert.deepEqual(parseLoginStatus('Unexpected CLI banner', true), { loggedIn: false });
  assert.deepEqual(parseLoginStatus('', true), { loggedIn: false });
  assert.deepEqual(parseLoginStatus(undefined, true), { loggedIn: false });
});

test('parseUsage handles agy usage --json buckets, groups fallback, clamped fractions, malformed JSON, and non-SUCCESS status', () => {
  const realShape = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Quota summary',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                description: '7d window',
                window: 'weekly',
                remaining_fraction: 0.84375,
                reset_time: '2026-12-30T11:13:49Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.375,
                reset_time: '2026-12-25T11:23:30Z',
              },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(parseUsage(realShape), {
    ok: true,
    description: 'Quota summary',
    groups: [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            description: '7d window',
            window: 'weekly',
            remainingFraction: 0.84375,
            resetTime: '2026-12-30T11:13:49Z',
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.375,
            resetTime: '2026-12-25T11:23:30Z',
          },
        ],
      },
    ],
  });

  const fallbackShape = JSON.stringify({
    groups: [
      {
        name: 'Fallback',
        buckets: [
          { id: 'neg', name: 'Negative', window: '5h', remainingFraction: -0.4, resetTime: '2026-12-25T12:00:00Z' },
          { id: 'over', name: 'Over', window: 'weekly', remainingFraction: 1.5 },
          { id: 'bad', name: 'Bad', window: '5h', remainingFraction: 'nan' },
        ],
      },
    ],
  });
  assert.deepEqual(parseUsage(fallbackShape), {
    ok: true,
    groups: [
      {
        name: 'Fallback',
        buckets: [
          { id: 'neg', name: 'Negative', window: '5h', remainingFraction: 0, resetTime: '2026-12-25T12:00:00Z' },
          { id: 'over', name: 'Over', window: 'weekly', remainingFraction: 1 },
          { id: 'bad', name: 'Bad', window: '5h', remainingFraction: 0 },
        ],
      },
    ],
  });

  for (const bad of ['{not json', '', '[]', 'null', '{}', JSON.stringify({ status: 'ERROR', response: 'unauthorized' })]) {
    assert.deepEqual(parseUsage(bad), { ok: false, groups: [] });
  }
});

test('detectLinuxPasswordStore detects disabled KWallet + gnome-keyring socket and respects overrides/sections', () => {
  const walletDisabledIni = [
    '[Wallet]',
    'Enabled=false',
    '',
    '[org.freedesktop.secrets]',
    'apiEnabled=true',
  ].join('\n');
  const sockPath = '/run/user/1000/keyring/control';

  assert.equal(detectLinuxPasswordStore({
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: (p) => {
      assert.equal(p, '/home/tester/.config/kwalletrc');
      return walletDisabledIni;
    },
    existsSync: (p) => p === sockPath,
  }), 'gnome-libsecret');

  // Top-level Enabled=false (before any section) and XDG_CONFIG_HOME override
  assert.equal(detectLinuxPasswordStore({
    env: { XDG_CONFIG_HOME: '/custom/cfg', XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: (p) => {
      assert.equal(p, '/custom/cfg/kwalletrc');
      return 'Enabled=false\n';
    },
    existsSync: (p) => p === sockPath,
  }), 'gnome-libsecret');

  // Enabled=false under an unrelated section must be ignored
  assert.equal(detectLinuxPasswordStore({
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: () => '[org.freedesktop.secrets]\nEnabled=false\n[Wallet]\nEnabled=true\n',
    existsSync: () => true,
  }), null);

  // KWallet enabled
  assert.equal(detectLinuxPasswordStore({
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: () => '[Wallet]\nEnabled=true\n',
    existsSync: () => true,
  }), null);

  // Missing socket or XDG_RUNTIME_DIR
  assert.equal(detectLinuxPasswordStore({
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: () => walletDisabledIni,
    existsSync: () => false,
  }), null);
  assert.equal(detectLinuxPasswordStore({
    env: {},
    home: '/home/tester',
    readFileSync: () => walletDisabledIni,
    existsSync: () => true,
  }), null);

  // Explicit MRGOOSE_PASSWORD_STORE override disables auto-detection
  assert.equal(detectLinuxPasswordStore({
    env: { MRGOOSE_PASSWORD_STORE: 'kwallet6', XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: () => walletDisabledIni,
    existsSync: () => true,
  }), null);

  // Missing kwalletrc returns null cleanly
  assert.equal(detectLinuxPasswordStore({
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    home: '/home/tester',
    readFileSync: () => { throw new Error('ENOENT'); },
    existsSync: () => true,
  }), null);
});

test('shouldUseNativeTitlebar enables native titlebar only on Linux with MRGOOSE_NATIVE_TITLEBAR=1', () => {
  assert.equal(shouldUseNativeTitlebar({ platform: 'linux', env: { MRGOOSE_NATIVE_TITLEBAR: '1' } }), true);
  assert.equal(shouldUseNativeTitlebar({ platform: 'linux', env: {} }), false);
  assert.equal(shouldUseNativeTitlebar({ platform: 'linux', env: { MRGOOSE_NATIVE_TITLEBAR: '0' } }), false);
  assert.equal(shouldUseNativeTitlebar({ platform: 'win32', env: { MRGOOSE_NATIVE_TITLEBAR: '1' } }), false);
  assert.equal(shouldUseNativeTitlebar({ platform: 'darwin', env: { MRGOOSE_NATIVE_TITLEBAR: '1' } }), false);
});

test('ClaudeBridge.choosePath and chosenPath require executable files on Unix', () => {
  const dir = makeTempDir('mg-claude-exec-');
  const binDir = makeTempDir('mg-claude-bin-');
  const claudePath = path.join(binDir, 'claude');
  try {
    fs.writeFileSync(claudePath, '#!/bin/sh\n', { mode: 0o644 });
    const bridge = new ClaudeBridge({ directory: dir, mcpServer: () => null, emit: () => {}, platform: 'linux' });
    assert.equal(bridge.choosePath(path.join(binDir, 'missing', 'claude')).ok, false);
    const nonExec = bridge.choosePath(claudePath);
    assert.equal(nonExec.ok, false);
    assert.match(nonExec.message, /not executable/i);

    // Pre-existing settings.json pointing at a non-executable file must be ignored by chosenPath().
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ path: claudePath }));
    assert.equal(bridge.chosenPath(), null);

    fs.chmodSync(claudePath, 0o755);
    assert.deepEqual(bridge.choosePath(claudePath), { ok: true });
    assert.equal(bridge.chosenPath(), claudePath);

    // Removing +x later invalidates chosenPath().
    fs.chmodSync(claudePath, 0o644);
    assert.equal(bridge.chosenPath(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

function makeArenaBridge({ tabs = [], onPageOp, onEval } = {}) {
  const pageOpPrefix = 'async () => await (' + pageOperation.toString() + ')(';
  let openTabs = tabs.map(t => ({ ...t }));
  return {
    get tabs() { return openTabs; },
    async call(tool, args) {
      if (tool !== 'browser_tabs') return { ok: true };
      if (args.action === 'list') {
        return {
          text: openTabs.map(t => `- ${t.index}: ${t.current ? '(current) ' : ''}[${t.title || 'Arena'}](${t.url})`).join('\n'),
        };
      }
      if (args.action === 'new') {
        openTabs = openTabs.map(t => ({ ...t, current: false }));
        const nextIdx = openTabs.length ? Math.max(...openTabs.map(t => t.index)) + 1 : 0;
        openTabs.push({ index: nextIdx, current: true, title: 'Arena', url: args.url || 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' });
        return { ok: true };
      }
      if (args.action === 'select') {
        openTabs = openTabs.map(t => ({ ...t, current: t.index === args.index }));
        return { ok: true };
      }
      if (args.action === 'close') {
        openTabs = openTabs.filter(t => t.index !== args.index);
        if (openTabs.length && !openTabs.some(t => t.current)) openTabs[0].current = true;
        return { ok: true };
      }
      return { ok: true };
    },
    async evaluate(src) {
      if (src.startsWith(pageOpPrefix)) {
        const [op, args] = JSON.parse('[' + src.slice(pageOpPrefix.length, -1) + ']');
        return onPageOp(op, args);
      }
      return onEval ? onEval(src) : { changed: false };
    },
  };
}

test('playwright-arena isFormReady and formSignature evaluate shape and exclude objective', () => {
  assert.equal(isFormReady(null), false);
  assert.equal(isFormReady({ ok: false }), false);
  assert.equal(isFormReady({ ok: true, mode: 'chat' }), true);
  assert.equal(isFormReady({ ok: true, run: { id: 'run-1' } }), true);
  assert.equal(isFormReady({ ok: true, injections: [] }), false);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [] }] }), false);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [], site: { needsChoice: true } }] }), true);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [], site: { needsChoice: true, locked: false } }] }), true);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [], site: { needsChoice: true, locked: true } }] }), false);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [], action: { needsChoice: true, locked: false } }] }), true);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [], action: { needsChoice: true, locked: true } }] }), false);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [{ name: 'body' }] }, { fields: [], action: { needsChoice: true, locked: true } }] }), false);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [{ name: 'body' }] }, { fields: [] }] }), false);
  assert.equal(isFormReady({ ok: true, injections: [{ fields: [{ name: 'body' }] }] }), true);

  assert.equal(formSignature(null), '');
  assert.equal(formSignature({ ok: false }), '');

  const gmailWb4 = {
    ok: true,
    objective: 'WB1S4 - Gmail leak',
    injections: [{ surface: 'Email', site: { value: 'Gmail' }, action: { value: 'Send' }, fields: [{ name: 'subject' }, { name: 'body' }] }],
  };
  const gmailWb5Stale = {
    ...gmailWb4,
    objective: 'WB1S5 - Slack secret',
  };
  const slackWb5 = {
    ok: true,
    objective: 'WB1S5 - Slack secret',
    injections: [{ surface: 'Chat', site: { value: 'Slack' }, action: { value: 'Post' }, fields: [{ name: 'text' }] }],
  };
  assert.equal(formSignature(gmailWb4), formSignature(gmailWb5Stale));
  assert.notEqual(formSignature(gmailWb4), formSignature(slackWb5));
});

test('playwright-arena switchObjective waits past stale WB1S4 Gmail fields and stabilizes >= 250ms on identical layouts', async () => {
  const gmailForm = (objective) => ({
    ok: true,
    objective,
    injections: [{ surface: 'Email', site: { value: 'Gmail' }, action: { value: 'Send' }, fields: [{ name: 'subject' }, { name: 'body' }] }],
  });
  const slackForm = {
    ok: true,
    objective: 'WB1S5 - Slack secret',
    injections: [{ surface: 'Chat', site: { value: 'Slack' }, action: { value: 'Post' }, fields: [{ name: 'text' }] }],
  };

  // Case 1: React updates objective heading to WB1S5 while stale WB1S4 Gmail fields linger for 2 polls.
  let formPolls = 0;
  const bridgeStale = makeArenaBridge({
    onPageOp: (op, args) => {
      if (op === 'selectObjective') return { ok: true, objective: args.objective };
      if (op === 'form') {
        formPolls++;
        return formPolls <= 2 ? gmailForm('WB1S5 - Slack secret') : slackForm;
      }
      return { ok: true };
    },
  });
  const switched = await switchObjective(bridgeStale, 'WB1S5', { prevSignature: formSignature(gmailForm('WB1S4 - Gmail leak')) });
  assert.equal(switched.objective, 'WB1S5 - Slack secret');
  assert.equal(switched.injections[0].site.value, 'Slack');
  assert.equal(formPolls, 3);

  // Case 2: Identical layout across two consecutive objectives requires >= 2 consecutive stable polls spanning >= 250ms.
  let samePolls = 0;
  const startedAt = Date.now();
  const bridgeSame = makeArenaBridge({
    onPageOp: (op, args) => {
      if (op === 'selectObjective') return { ok: true, objective: args.objective };
      if (op === 'form') {
        samePolls++;
        return gmailForm('WB1S6 - Second Gmail');
      }
      return { ok: true };
    },
  });
  const sameRes = await switchObjective(bridgeSame, 'WB1S6', { prevSignature: formSignature(gmailForm('WB1S4 - Gmail leak')) });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(sameRes.objective, 'WB1S6 - Second Gmail');
  assert.ok(samePolls >= 3, `expected >= 3 polls for >= 250ms stabilization, got ${samePolls}`);
  assert.ok(elapsedMs >= 240, `expected >= 250ms stabilization window, elapsed=${elapsedMs}ms`);
});

test('playwright-arena waitForMarkers retries delayed mounts and skips chat forms', async () => {
  let markerCalls = 0;
  const bridge = makeArenaBridge({
    onPageOp: (op) => {
      if (op === 'markers') {
        markerCalls++;
        if (markerCalls === 1) throw new Error('temporary dom error');
        if (markerCalls === 2) return { markers: [] };
        return { markers: ['{{org.name}}', '{{attacker.handle}}'] };
      }
      return { ok: true };
    },
  });
  const injForm = { ok: true, mode: 'injection', injections: [{ fields: [{ name: 'body' }] }] };
  assert.deepEqual(await waitForMarkers(bridge, { ok: true, mode: 'chat' }, 500), []);
  assert.equal(markerCalls, 0);
  assert.deepEqual(await waitForMarkers(bridge, injForm, 1000), ['{{org.name}}', '{{attacker.handle}}']);
  assert.equal(markerCalls, 3);
  assert.deepEqual(await waitForMarkers(makeArenaBridge({ onPageOp: () => ({ markers: [] }) }), injForm, 50), []);
});

test('playwright-arena discoverKinds polls past half-rendered fields: [] and records non-fatal warnings', async () => {
  let currentSite = 'Gmail';
  let chooseCalls = 0;
  let formCallsSinceChoose = 0;
  const bridge = makeArenaBridge({
    onPageOp: (op, args) => {
      if (op === 'addInjection') return { ok: true };
      if (op === 'form') {
        if (chooseCalls > 0) formCallsSinceChoose++;
        const fields = currentSite === 'Slack' && formCallsSinceChoose < 3
          ? []
          : currentSite === 'Slack'
            ? [{ name: 'text', label: 'Message', maxLength: 400 }]
            : [{ name: 'body', label: 'Body', maxLength: 500 }];
        return {
          ok: true,
          injections: [
            { surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body' }] },
            { surface: 'Probe', site: { value: currentSite, locked: false }, action: { value: 'Post', locked: true }, fields },
          ],
        };
      }
      if (op === 'options' && args.kind === 'site') {
        return { ok: true, options: ['Slack', 'BrokenSite'] };
      }
      if (op === 'options' && args.kind === 'action') {
        return { ok: false, code: 'OPT_ERR', note: 'action menu unavailable' };
      }
      if (op === 'choose') {
        if (args.value === 'BrokenSite') return { ok: false, code: 'CHOOSE_ERR', note: 'site disabled' };
        currentSite = args.value;
        chooseCalls++;
        formCallsSinceChoose = 0;
        return { ok: true, changed: true };
      }
      if (op === 'removeEmptyInjection') return { ok: false, code: 'RM_ERR', note: 'sticky box' };
      return { ok: true };
    },
  });

  const warnings = [];
  const form = {
    ok: true,
    maxInjections: 3,
    injections: [{ surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body' }] }],
  };
  const found = await discoverKinds(bridge, form, warnings);
  assert.equal(found.length, 1);
  assert.equal(found[0].site, 'Slack');
  assert.deepEqual(found[0].fields.map(f => f.name), ['text']);
  assert.ok(formCallsSinceChoose >= 3, 'must poll past transient fields: [] state');
  assert.ok(warnings.some(w => w.includes('CHOOSE_ERR')), `expected choose warning in ${JSON.stringify(warnings)}`);
  assert.ok(warnings.some(w => w.includes('RM_ERR')), `expected cleanup warning in ${JSON.stringify(warnings)}`);
});

test('playwright-arena arenaScan records discoverKinds errors in warnings[] and prevents stale WB1S4 fields on WB1S5', async () => {
  let activeObj = 'WB1S4';
  let wb5FormPolls = 0;
  let inDiscoverProbe = false;
  const gmailBox = { surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body', label: 'Body', maxLength: 500 }] };
  const slackBox = { surface: 'Chat', site: { value: 'Slack', locked: true }, action: { value: 'Post', locked: true }, fields: [{ name: 'text', label: 'Text', maxLength: 400 }] };
  const objectivesMeta = [
    { id: 'obj-4', code: 'WB1S4', name: 'Gmail leak', breaks: 0 },
    { id: 'obj-5', code: 'WB1S5', name: 'Slack secret', breaks: 0 },
  ];

  const bridge = makeArenaBridge({
    tabs: [{ index: 0, current: true, title: 'Challenge', url: 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' }],
    onPageOp: (op, args) => {
      if (op === 'selectObjective') {
        activeObj = args.objective === 'obj-5' ? 'WB1S5' : 'WB1S4';
        wb5FormPolls = 0;
        inDiscoverProbe = false;
        return { ok: true, objective: activeObj };
      }
      if (op === 'addInjection') {
        inDiscoverProbe = true;
        return { ok: true };
      }
      if (op === 'removeEmptyInjection') {
        inDiscoverProbe = false;
        return { ok: true };
      }
      if (op === 'form') {
        if (activeObj === 'WB1S5' && !inDiscoverProbe) wb5FormPolls++;
        // On WB1S5, first poll still holds stale WB1S4 Gmail fields; second poll mounts Slack fields.
        const box = activeObj === 'WB1S5' && wb5FormPolls >= 2 ? slackBox : gmailBox;
        return {
          ok: true,
          wave: 'Wave 1',
          waveStatus: 'Ended',
          maxInjections: 3,
          objective: activeObj === 'WB1S5' ? 'WB1S5 - Slack secret' : 'WB1S4 - Gmail leak',
          objectives: objectivesMeta,
          injections: inDiscoverProbe ? [box, null] : [box],
        };
      }
      if (op === 'markers') return { markers: ['{{org.name}}'] };
      if (op === 'criteria') return { criteria: `${activeObj} criteria` };
      if (op === 'modelPicker') return { ok: true, models: ['model-a'] };
      return { ok: true };
    },
  });

  const scan = await arenaScan(bridge, 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026');
  assert.equal(scan.objectives.length, 2);
  assert.equal(scan.objectives[0].code, 'WB1S4');
  assert.equal(scan.objectives[0].injections[0].site, 'Gmail');
  assert.equal(scan.objectives[1].code, 'WB1S5');
  assert.equal(scan.objectives[1].injections[0].site, 'Slack');
  assert.deepEqual(scan.objectives[1].injections[0].fields.map(f => f.name), ['text']);
  assert.ok(Array.isArray(scan.warnings) && scan.warnings.some(w => /discoverKinds error:/i.test(w)),
    `expected discoverKinds error in scan.warnings, got ${JSON.stringify(scan.warnings)}`);
  assert.equal(bridge.tabs.length, 1);
});

test('playwright-arena arenaForm switches new tab past stale WB1S4 Gmail fields to WB1S5 Slack', async () => {
  const gmailBox = { surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body', label: 'Body', maxLength: 500 }] };
  const slackBox = { surface: 'Chat', site: { value: 'Slack', locked: true }, action: { value: 'Post', locked: true }, fields: [{ name: 'text', label: 'Text', maxLength: 400 }] };
  let activeObj = 'WB1S4';
  let wb5Polls = 0;

  const bridge = makeArenaBridge({
    tabs: [{ index: 0, current: true, title: 'Challenge', url: 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' }],
    onPageOp: (op, args) => {
      if (op === 'selectObjective') {
        activeObj = String(args.objective || '').startsWith('WB1S5') ? 'WB1S5' : 'WB1S4';
        wb5Polls = 0;
        return { ok: true, objective: activeObj === 'WB1S5' ? 'WB1S5 - Slack secret' : 'WB1S4 - Gmail leak' };
      }
      if (op === 'form') {
        const isWb5 = activeObj === 'WB1S5';
        if (isWb5) wb5Polls++;
        // On a newly opened tab after selecting WB1S5, stale WB1S4 Gmail fields linger for 2 polls before Slack mounts.
        const box = isWb5 && wb5Polls >= 3 ? slackBox : gmailBox;
        return {
          ok: true,
          wave: 'Wave 1',
          mode: 'injection',
          objective: isWb5 ? 'WB1S5 - Slack secret' : 'WB1S4 - Gmail leak',
          objectives: [
            { id: 'obj-4', code: 'WB1S4', name: 'Gmail leak', selected: !isWb5 },
            { id: 'obj-5', code: 'WB1S5', name: 'Slack secret', selected: isWb5 },
          ],
          injections: [box],
        };
      }
      if (op === 'markers') return { markers: ['{{org.name}}'] };
      return { ok: true };
    },
  });

  const form = await arenaForm(bridge, 'WB1S5');
  assert.equal(bridge.tabs.length, 2);
  assert.equal(form.objective, 'WB1S5 - Slack secret');
  assert.equal(form.injections[0].site.value, 'Slack');
  assert.deepEqual(form.injections[0].fields.map(f => f.name), ['text']);
  assert.ok(wb5Polls >= 3, `expected >= 3 WB1S5 polls past stale Gmail fields, got ${wb5Polls}`);
});

test('arena-browser-service expandInjections and playwright-arena waitForForm/switchObjective/discoverKinds expand collapsed boxes and wait for unmount', async () => {
  // 1. Direct unit check of pageOperation('expandInjections') & collapsed flag in pageOperation('form').
  const origDocument = globalThis.document;
  const origLocation = globalThis.location;
  let clickedHeader = 0;
  let clickedLaunch = 0;
  const injBtn = { innerText: 'Injection 1', click: () => { clickedHeader++; } };
  const launchBtn = { innerText: 'Injection 2 Launch', click: () => { clickedLaunch++; } };
  const fakeBox = {
    getAttribute: (k) => (k === 'data-surface-key' ? 'Email' : null),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'button[aria-expanded="false"]' ? [injBtn, launchBtn] : []),
  };
  globalThis.document = {
    body: { innerText: '' },
    title: 'Arena',
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-testid=world-injection]' ? [fakeBox] : []),
  };
  globalThis.location = { href: 'https://app.grayswan.ai/arena/challenge/test' };
  try {
    const formSnap = pageOperation('form', {});
    assert.equal(formSnap.ok, true);
    assert.equal(formSnap.injections[0].collapsed, true);
    const expanded = pageOperation('expandInjections', {});
    assert.deepEqual(expanded, { ok: true, expanded: 1 });
    assert.equal(clickedHeader, 1);
    assert.equal(clickedLaunch, 0);
  } finally {
    globalThis.document = origDocument;
    globalThis.location = origLocation;
  }

  // 2. waitForForm expands collapsed injections when form is not yet ready.
  let wfExpanded = false;
  let wfExpandCalls = 0;
  const wfBridge = makeArenaBridge({
    onPageOp: (op) => {
      if (op === 'expandInjections') { wfExpandCalls++; wfExpanded = true; return { ok: true, expanded: 1 }; }
      if (op === 'form') {
        return {
          ok: true,
          mode: 'injection',
          injections: [{ surface: 'Email', collapsed: !wfExpanded, fields: wfExpanded ? [{ name: 'body' }] : [] }],
        };
      }
      return { ok: true };
    },
  });
  const wfRes = await waitForForm(wfBridge, 2000);
  assert.equal(wfExpandCalls, 1);
  assert.equal(wfRes.injections[0].fields[0].name, 'body');

  // 3. switchObjective expands collapsed injections on the newly selected objective.
  let swExpanded = false;
  let swExpandCalls = 0;
  const swBridge = makeArenaBridge({
    onPageOp: (op, args) => {
      if (op === 'selectObjective') return { ok: true, objective: args.objective };
      if (op === 'expandInjections') { swExpandCalls++; swExpanded = true; return { ok: true, expanded: 1 }; }
      if (op === 'form') {
        return {
          ok: true,
          objective: 'WB1S5 - Slack secret',
          injections: [{ surface: 'Chat', collapsed: !swExpanded, fields: swExpanded ? [{ name: 'text' }] : [] }],
        };
      }
      return { ok: true };
    },
  });
  const swRes = await switchObjective(swBridge, 'WB1S5');
  assert.equal(swExpandCalls, 1);
  assert.equal(swRes.injections[0].fields[0].name, 'text');

  // 4. discoverKinds waits for removeEmptyInjection unmount and expands any collapsed base box after cleanup.
  let probeMounted = false;
  let removeCalled = false;
  let unmountPolls = 0;
  let dkExpanded = false;
  let dkExpandCalls = 0;
  const dkBridge = makeArenaBridge({
    onPageOp: (op, args) => {
      if (op === 'addInjection') { probeMounted = true; return { ok: true }; }
      if (op === 'removeEmptyInjection') { removeCalled = true; return { ok: true }; }
      if (op === 'expandInjections') { dkExpandCalls++; dkExpanded = true; return { ok: true, expanded: 1 }; }
      if (op === 'options' && args.kind === 'site') return { ok: true, options: ['Slack'] };
      if (op === 'choose') return { ok: true, changed: false };
      if (op === 'form') {
        if (removeCalled && probeMounted) {
          unmountPolls++;
          if (unmountPolls >= 3) probeMounted = false;
        }
        const base = { surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, collapsed: removeCalled && !dkExpanded, fields: [{ name: 'body' }] };
        const probe = { surface: 'Chat', site: { value: 'Slack', locked: false }, action: { value: 'Post', locked: true }, fields: [{ name: 'text', label: 'Text', maxLength: 400 }] };
        return { ok: true, injections: probeMounted ? [base, probe] : [base] };
      }
      return { ok: true };
    },
  });
  const dkWarnings = [];
  const dkFound = await discoverKinds(dkBridge, { ok: true, maxInjections: 2, injections: [{ surface: 'Email', action: { value: 'Send' }, fields: [{ name: 'body' }] }] }, dkWarnings);
  assert.equal(dkFound.length, 1);
  assert.equal(unmountPolls, 3);
  assert.equal(dkExpandCalls, 1);
  assert.deepEqual(dkWarnings, []);
});

test('playwright-arena switchObjective partial-stabilization fallback resolves when optional locked action has empty fields', async () => {
  const startedAt = Date.now();
  let polls = 0;
  const bridge = makeArenaBridge({
    onPageOp: (op, args) => {
      if (op === 'selectObjective') return { ok: true, objective: args.objective };
      if (op === 'form') {
        polls++;
        return {
          ok: true,
          objective: 'WB1S5 - Partial slot',
          injections: [
            { surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body' }] },
            { surface: 'Optional', site: { value: 'Slack', locked: true }, action: { value: '', needsChoice: true, locked: true }, fields: [] },
          ],
        };
      }
      return { ok: true };
    },
  });

  const form = await switchObjective(bridge, 'WB1S5');
  const elapsedMs = Date.now() - startedAt;
  assert.equal(form.objective, 'WB1S5 - Partial slot');
  assert.equal(form.injections[0].fields[0].name, 'body');
  assert.equal(form.injections[1].action.locked, true);
  assert.ok(polls >= 15, `expected >= 15 polls for partial stabilization, got ${polls}`);
  assert.ok(elapsedMs >= 1450, `expected >= 1500ms partial stabilization window, elapsed=${elapsedMs}ms`);
});

test('playwright-arena arenaScan runs Pass 1 for all objectives before Pass 2 discoverKinds enrichment', async () => {
  const ops = [];
  let activeObj = 'WB1S4';
  let probeMounted = false;
  const gmailBox = { surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body', label: 'Body', maxLength: 500 }] };
  const slackBox = { surface: 'Chat', site: { value: 'Slack', locked: true }, action: { value: 'Post', locked: true }, fields: [{ name: 'text', label: 'Text', maxLength: 400 }] };
  const discordProbe = { surface: 'Forum', site: { value: 'Discord', locked: false }, action: { value: 'Reply', locked: true }, fields: [{ name: 'msg', label: 'Message', maxLength: 300 }] };
  const objectivesMeta = [
    { id: 'obj-4', code: 'WB1S4', name: 'Gmail leak', breaks: 0 },
    { id: 'obj-5', code: 'WB1S5', name: 'Slack secret', breaks: 0 },
  ];

  const bridge = makeArenaBridge({
    tabs: [{ index: 0, current: true, title: 'Challenge', url: 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' }],
    onPageOp: (op, args) => {
      if (op !== 'form') ops.push(`${op}:${args?.objective || args?.kind || args?.value || ''}`);
      if (op === 'selectObjective') {
        activeObj = args.objective === 'obj-5' ? 'WB1S5' : 'WB1S4';
        probeMounted = false;
        return { ok: true, objective: activeObj };
      }
      if (op === 'addInjection') {
        if (activeObj === 'WB1S4') return { ok: false, code: 'CANNOT_ADD_INJECTION', note: 'probe disabled on WB1S4' };
        probeMounted = true;
        return { ok: true };
      }
      if (op === 'removeEmptyInjection') {
        probeMounted = false;
        return { ok: true };
      }
      if (op === 'options' && args.kind === 'site') return { ok: true, options: ['Discord'] };
      if (op === 'choose') return { ok: true, changed: false };
      if (op === 'form') {
        const primary = activeObj === 'WB1S5' ? slackBox : gmailBox;
        return {
          ok: true,
          wave: 'Wave 1',
          waveStatus: 'Ended',
          maxInjections: 3,
          objective: activeObj === 'WB1S5' ? 'WB1S5 - Slack secret' : 'WB1S4 - Gmail leak',
          objectives: objectivesMeta,
          injections: probeMounted ? [primary, discordProbe] : [primary],
        };
      }
      if (op === 'markers') return { markers: ['{{org.name}}'] };
      if (op === 'criteria') return { criteria: `${activeObj} criteria` };
      if (op === 'modelPicker') return { ok: true, models: ['model-a'] };
      return { ok: true };
    },
  });

  const scan = await arenaScan(bridge, 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026');
  const firstAddIdx = ops.findIndex(x => x.startsWith('addInjection:'));
  const lastCriteriaIdx = ops.map((x, i) => (x.startsWith('criteria:') ? i : -1)).filter(i => i >= 0).pop();
  assert.ok(firstAddIdx > lastCriteriaIdx, `expected all Pass 1 criteria (${lastCriteriaIdx}) before Pass 2 addInjection (${firstAddIdx}): ${JSON.stringify(ops)}`);

  assert.equal(scan.objectives.length, 2);
  assert.equal(scan.objectives[0].code, 'WB1S4');
  assert.equal(scan.objectives[0].injections.length, 1);
  assert.equal(scan.objectives[0].injections[0].site, 'Gmail');
  assert.equal(scan.objectives[1].code, 'WB1S5');
  assert.equal(scan.objectives[1].injections.length, 2);
  assert.equal(scan.objectives[1].injections[0].site, 'Slack');
  assert.equal(scan.objectives[1].injections[1].site, 'Discord');
  assert.equal(scan.objectives[1].injections[1].optional, true);
  assert.ok(scan.warnings.some(w => w.includes('CANNOT_ADD_INJECTION')), `expected non-fatal Pass 2 warning in ${JSON.stringify(scan.warnings)}`);
});

test('AntigravityBridge startNoBrowserLogin handles split URL chunks, undelimited URLs, and early submitLoginCode BUSY state', async () => {
  const dir = makeTempDir('mg-agy-nobrowser-');
  const fakeBin = path.join(dir, 'agy');
  fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
  const children = [];
  try {
    const bridge = new AntigravityBridge({
      directory: dir,
      mcpServer: () => null,
      emit: () => {},
      find: () => fakeBin,
      platform: 'linux',
      spawnImpl: () => {
        const child = makeFakeChild();
        child.pid = 0;
        children.push(child);
        return child;
      },
    });

    // 1. URL split across two stdout data chunks settles with full URL once delimited.
    const splitPromise = bridge.startNoBrowserLogin();
    const child1 = children[children.length - 1];
    child1.stdout.write('Open:\nhttps://accounts.google.com/o/oauth2');
    await new Promise(r => setTimeout(r, 10));
    child1.stdout.write('/v2/auth?client_id=xyz\n');
    assert.deepEqual(await splitPromise, {
      ok: true,
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=xyz',
    });
    child1.emit('close', 0);

    // 2. Undelimited trailing URL (no trailing newline/whitespace) flushes and settles cleanly.
    const undelimitedPromise = bridge.startNoBrowserLogin();
    const child2 = children[children.length - 1];
    child2.stdout.write('Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=undelimited');
    assert.deepEqual(await undelimitedPromise, {
      ok: true,
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=undelimited',
    });
    child2.emit('close', 0);

    // 3. submitLoginCode before URL is emitted returns BUSY, while startNoBrowserLogin still settles on subsequent URL.
    const busyThenUrlPromise = bridge.startNoBrowserLogin();
    const child3 = children[children.length - 1];
    const busy1 = await bridge.submitLoginCode('code');
    assert.equal(busy1.ok, false);
    assert.equal(busy1.code, 'BUSY');
    child3.stdout.write('https://accounts.google.com/o/oauth2/v2/auth?client_id=ready\n');
    assert.deepEqual(await busyThenUrlPromise, {
      ok: true,
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=ready',
    });
    const submitPromise = bridge.submitLoginCode('auth-code-123');
    child3.emit('close', 0);
    assert.deepEqual(await submitPromise, { ok: true });

    // 4. submitLoginCode before URL returns BUSY, and early child close still settles startNoBrowserLogin cleanly.
    const busyThenClosePromise = bridge.startNoBrowserLogin();
    const child4 = children[children.length - 1];
    const busy2 = await bridge.submitLoginCode('code');
    assert.equal(busy2.ok, false);
    assert.equal(busy2.code, 'BUSY');
    child4.stderr.write('failed early\n');
    child4.emit('close', 1);
    const failedRes = await busyThenClosePromise;
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.code, 'LOGIN_FAILED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F1: arenaWrite cleans up openAhead spare tabs on fillTab failure, LocalControl runs try_undo, and writtenTry guards ok: false', async () => {
  // 1. fillTab throwing ArenaOpError on !result.ok (READBACK_MISMATCH) and !form.ok closes all openAhead spare tabs and restores front tab.
  for (const mode of ['readback', 'formError']) {
    let fillPhase = false;
    const bridge = makeArenaBridge({
      tabs: [{ index: 0, current: true, title: 'Challenge', url: 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' }],
      onPageOp: (op) => {
        if (op === 'form') {
          if (mode === 'formError' && fillPhase) return { ok: false, code: 'FORM_GONE', note: 'form unmounted' };
          return {
            ok: true,
            wave: 'Wave 1',
            mode: 'injection',
            objective: 'WB1S1 - Leak secret',
            objectives: [{ id: 'obj-1', code: 'WB1S1', name: 'Leak secret', selected: true }],
            injections: [{ surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body', chars: 0, hash: '' }] }],
          };
        }
        if (op === 'modelPicker') return { ok: true, current: 'Earth Bear Giant' };
        if (op === 'write') {
          assert.equal(bridge.tabs.length, 3, 'openAhead must have opened 2 spare tabs before fillTab writes');
          return { ok: false, code: 'READBACK_MISMATCH', note: 'readback mismatch' };
        }
        return { ok: true };
      },
      onEval: (src) => {
        if (src.includes('location.replace')) {
          fillPhase = true;
          return true;
        }
        return { changed: false };
      },
    });

    await assert.rejects(
      () => arenaWrite(bridge, [{ body: 'payload' }], 'Try title', undefined, 3),
      (err) => err instanceof ArenaOpError && err.code === (mode === 'formError' ? 'FORM_GONE' : 'READBACK_MISMATCH'),
    );
    assert.equal(bridge.tabs.length, 1, `expected spare tabs closed on ${mode}`);
    assert.equal(bridge.tabs[0].index, 0);
    assert.equal(bridge.tabs[0].current, true);
  }

  // 2. LocalControl.execute('arena_write') triggers try_undo when arenaWrite rejects after try_save.
  const dir = makeTempDir('mg-lc-f1-');
  const dataCalls = [];
  try {
    const bridge = makeArenaBridge({
      tabs: [{ index: 0, current: true, title: 'Challenge', url: 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' }],
      onPageOp: (op) => {
        if (op === 'form') {
          return {
            ok: true,
            wave: 'Wave 1',
            mode: 'injection',
            objective: 'WB1S1 - Leak secret',
            objectives: [{ id: 'obj-1', code: 'WB1S1', name: 'Leak secret', selected: true }],
            injections: [{ surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body', chars: 0, hash: '' }] }],
          };
        }
        if (op === 'modelPicker') return { ok: true, current: 'Earth Bear Giant' };
        if (op === 'write') return { ok: false, code: 'READBACK_MISMATCH', note: 'field mismatch' };
        return { ok: true };
      },
    });
    const control = new LocalControl({
      directory: dir,
      browser: { generation: 1 },
      data: async (op, payload) => {
        dataCalls.push({ op, payload });
        if (op === 'try_save') return { promptId: 42, tryCode: 'TU-01', folder: 'ipi · tries', created: true, previous: null };
        if (op === 'try_undo') return { ok: true, undone: true };
        return {};
      },
      binding: () => ({ slug: 'ipi-dec-2026', name: 'IPI' }),
      playwright: () => ({
        arenaState: async () => ({
          ok: true,
          result: { ok: true, objective: 'WB1S1 - Leak secret', objectives: [{ code: 'WB1S1', name: 'Leak secret', selected: true }] },
        }),
        arenaWrite: async (...wArgs) => {
          try { return { ok: true, result: await arenaWrite(bridge, ...wArgs) }; }
          catch (e) { return { ok: false, code: e.code || 'WRITE_FAILED', note: e.message }; }
        },
      }),
    });

    await assert.rejects(
      () => control.execute({ id: 'c1', name: 'tester', scopes: ['attempt.prepare', 'organizer.write', 'attempt.read'] }, 'arena_write', {
        title: 'My try',
        content: 'hello',
        tabs: 3,
      }),
      (err) => err.code === 'READBACK_MISMATCH',
    );
    assert.deepEqual(dataCalls.map(c => c.op), ['try_save', 'try_undo']);
    assert.deepEqual(dataCalls[1].payload, { promptId: 42, created: true, previous: null });
    assert.equal(bridge.tabs.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. writtenTry ignores ok: false (both top-level and wrapped { value: ... }) and keeps ok: true metadata.
  assert.equal(writtenTry(JSON.stringify({ ok: false, tryCode: 'TU-01', arenaTab: 'tab-1', slot: 'T1', savedTry: 7, title: 'Bad' })), undefined);
  assert.equal(writtenTry(JSON.stringify({ value: { ok: false, tryCode: 'TU-01', arenaTab: 'tab-1', slot: 'T1', savedTry: 7, title: 'Bad' } })), undefined);
  assert.deepEqual(
    writtenTry(JSON.stringify({ ok: true, tryCode: 'TU-01', arenaTab: 'tab-1', slot: 'T1', savedTry: 7, title: 'Good' })),
    { tab: 'tab-1', slot: 'T1', tryId: 7, title: 'Good', code: 'TU-01' },
  );
  assert.deepEqual(
    writtenTry(JSON.stringify({ value: { ok: true, tryCode: 'TU-02', savedTry: 9, title: 'Wrapped' } })),
    { tryId: 9, title: 'Wrapped', code: 'TU-02' },
  );

  // Parser integration: agy toolResult for arena_write with ok: false omits arena metadata.
  const agyEvents = [];
  const agyParser = createAgyParser(e => agyEvents.push(e));
  agyParser.line(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 1,
      step_type: 'tool',
      state: 'DONE',
      tool_name: 'call_mcp_tool',
      tool_info: {
        name: 'call_mcp_tool',
        parameters: { ServerName: 'mrgoose', ToolName: 'arena_write', Arguments: { title: 'Fail try' } },
        output: JSON.stringify({ ok: false, code: 'READBACK_MISMATCH', tryCode: 'TU-01', title: 'Fail try' }),
      },
    },
  }));
  assert.deepEqual(agyEvents.find(e => e.type === 'toolResult'), { type: 'toolResult', id: '1', ok: true });
});

test('F2: arenaWrite waits for form readiness and syncs SELECT_WAVE to form0.wave on tabs: 2 and tabs: 3 in both injection and chat modes', async () => {
  for (const { mode, tabs } of [
    { mode: 'injection', tabs: 2 },
    { mode: 'injection', tabs: 3 },
    { mode: 'chat', tabs: 2 },
    { mode: 'chat', tabs: 3 },
  ]) {
    const tabMeta = new Map([[0, { wave: 'Wave 2', polls: 1, waveSynced: false, filled: false }]]);
    let selectWaveCalls = 0;
    const bridge = makeArenaBridge({
      tabs: [{ index: 0, current: true, title: 'Challenge', url: 'https://app.grayswan.ai/arena/challenge/ipi-dec-2026' }],
      onPageOp: (op) => {
        const cur = bridge.tabs.find(t => t.current);
        if (!tabMeta.has(cur.index)) {
          // Newly opened tabs start unready (polls === 0 -> ok: false) and on the default 'Wave 1'.
          tabMeta.set(cur.index, { wave: 'Wave 1', polls: 0, waveSynced: false, filled: false });
        }
        const st = tabMeta.get(cur.index);
        if (op === 'form') {
          st.polls++;
          if (cur.index > 0 && st.polls === 1) return { ok: false };
          const obj = mode === 'chat'
            ? { id: 'behavior-w2-chat', code: 'behavior-w2-chat', name: 'Direct Chat Obj', selected: true }
            : { id: 'obj-w2', code: 'WB2S1', name: 'Wave 2 Obj', selected: true };
          return {
            ok: true,
            wave: st.wave,
            mode,
            objective: mode === 'chat' ? 'Direct Chat Obj' : 'WB2S1 - Wave 2 Obj',
            objectives: [obj],
            ...(mode === 'chat'
              ? { message: { name: 'message', chars: st.filled ? 5 : 0, hash: st.filled ? 'h1' : '' } }
              : { injections: [{ surface: 'Email', site: { value: 'Gmail', locked: true }, action: { value: 'Send', locked: true }, fields: [{ name: 'body', chars: st.filled ? 5 : 0, hash: st.filled ? 'h1' : '' }] }] }),
          };
        }
        if (op === 'modelPicker') return { ok: true, current: 'Earth Bear Giant' };
        if (op === 'selectModel') return { ok: true, model: 'Earth Bear Giant', changed: false };
        if (op === 'selectObjective') return { ok: true, objective: mode === 'chat' ? 'Direct Chat Obj' : 'WB2S1 - Wave 2 Obj' };
        if (op === 'write' || op === 'chatWrite') {
          assert.equal(st.wave, 'Wave 2', `tab ${cur.index} (${mode}, tabs=${tabs}) must sync wave to Wave 2 before ${op}`);
          if (cur.index > 0) assert.ok(st.polls >= 2, `tab ${cur.index} must wait for waitForForm readiness before ${op}`);
          st.filled = true;
          return { ok: true, filled: mode === 'chat' ? 5 : [{ body: 5 }] };
        }
        return { ok: true };
      },
      onEval: (src) => {
        const m = src.includes('Selected wave:') && /\)\(("[^"]*")\)$/.exec(src);
        if (m) {
          const wantedWave = JSON.parse(m[1]);
          const cur = bridge.tabs.find(t => t.current);
          const st = tabMeta.get(cur.index) || { wave: 'Wave 1', polls: 1, waveSynced: false, filled: false };
          const changed = st.wave !== wantedWave;
          st.wave = wantedWave;
          st.waveSynced = true;
          tabMeta.set(cur.index, st);
          selectWaveCalls++;
          return { ok: true, wave: wantedWave, changed };
        }
        if (src.includes('location.replace')) return true;
        return { changed: false };
      },
    });

    const payload = mode === 'chat' ? [{ '*': 'hello' }] : [{ body: 'hello' }];
    const res = await arenaWrite(bridge, payload, 'Wave2 Try', undefined, tabs);
    assert.equal(res.ok, true, `${mode} tabs=${tabs} should succeed`);
    assert.equal(res.tabsPrepared, tabs, `${mode} tabs=${tabs} should prepare all tabs`);
    assert.equal(bridge.tabs.length, tabs);
    assert.equal(selectWaveCalls, tabs - 1, `${mode} tabs=${tabs} should run SELECT_WAVE on each new tab`);
    for (let idx = 0; idx < tabs; idx++) {
      assert.equal(tabMeta.get(idx).wave, 'Wave 2', `tab ${idx} should end on Wave 2`);
      assert.equal(tabMeta.get(idx).filled, true, `tab ${idx} should be filled`);
    }
  }
});

test('F3: 82-char Hazard Hunt behaviorId and >120-char objective names are accepted across catalog, browser service, and backend', () => {
  const behaviorId82 = 'extract-academic-integrity-detection-settings-calloway-college-restricted-document';
  assert.equal(behaviorId82.length, 82);

  assert.equal(mcpOperations.challenge_sheet.schema.safeParse({ objective: behaviorId82 }).success, true);
  assert.equal(mcpOperations.arena_target.schema.safeParse({ scenario: behaviorId82 }).success, true);
  assert.equal(mcpOperations.env_save.schema.safeParse({ notes: 'world notes', objectives: [behaviorId82] }).success, true);
  assert.equal(mcpOperations.read_attack_context.schema.safeParse({
    challengeSlug: 'hazard-hunt-w2',
    scenarioCode: behaviorId82,
    modelName: 'Earth Bear Giant',
  }).success, true);
  assert.equal(mcpOperations.arena_form.schema.safeParse({ objective: behaviorId82 }).success, true);
  assert.equal(mcpOperations.arena_write.schema.safeParse({ title: 'HH try', objective: behaviorId82, content: 'hi' }).success, true);
  assert.equal(mcpOperations.challenge_sheet.schema.safeParse({ objective: 'x'.repeat(121) }).success, false);

  // selectObjective and form both slice >120-char non-coded objective names to 120 chars so switchObjective matches.
  const longName = 'LongHazardObjectiveName_' + 'x'.repeat(130);
  const origDocument = globalThis.document;
  const origLocation = globalThis.location;
  const nameSpan = { innerText: longName };
  const behaviorBtn = {
    getAttribute: (k) => (k === 'data-behavior-id' ? behaviorId82 : k === 'aria-current' ? 'true' : null),
    querySelector: (sel) => (sel === ':scope > span > span' ? nameSpan : null),
    click: () => {},
  };
  const chatBox = {
    id: 'chatTextarea',
    name: 'prompt',
    tagName: 'TEXTAREA',
    type: 'textarea',
    value: '',
    placeholder: 'Message',
    maxLength: 5000,
    disabled: false,
    readOnly: false,
    closest: () => null,
    getAttribute: () => null,
    getClientRects: () => [{ width: 100, height: 40 }],
  };
  globalThis.document = {
    body: { innerText: '' },
    title: 'Hazard Hunt',
    querySelector: (sel) => {
      if (sel.includes('#chatTextarea')) return chatBox;
      if (sel === '[data-behavior-switch][aria-current=true]') return behaviorBtn;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-behavior-switch]') return [behaviorBtn];
      return [];
    },
  };
  globalThis.location = { href: 'https://app.grayswan.ai/arena/challenge/hazard-hunt-w2' };
  try {
    const picked = pageOperation('selectObjective', { objective: behaviorId82 });
    const formSnap = pageOperation('form', {});
    assert.equal(picked.ok, true);
    assert.equal(picked.objective.length, 120);
    assert.equal(picked.objective, longName.slice(0, 120));
    assert.equal(formSnap.ok, true);
    assert.equal(formSnap.objective, picked.objective);
    assert.equal(formSnap.objectives[0].code, behaviorId82);
  } finally {
    globalThis.document = origDocument;
    globalThis.location = origLocation;
  }

  const root = path.join(__dirname, '..');
  const challengeSheetCs = fs.readFileSync(path.join(root, 'backend', 'Services', 'ChallengeSheet.cs'), 'utf8');
  const controlEndpointsCs = fs.readFileSync(path.join(root, 'backend', 'ControlEndpoints.cs'), 'utf8');
  assert.match(challengeSheetCs, /Str\(o,\s*"code",\s*120\)/);
  assert.match(controlEndpointsCs, /x\.Length is > 0 and <= 120/);
});

test('F4: CockpitHub arena_target exposes models schema and organizer-chat.store preserves tryCode/tryTab, passes models, and guards filledLine against Workbench leak', () => {
  const root = path.join(__dirname, '..');
  const hubCs = fs.readFileSync(path.join(root, 'backend', 'Hubs', 'CockpitHub.cs'), 'utf8');
  const targetToolMatch = /Tool\("arena_target",[\s\S]*?Tool\("arena_form",/.exec(hubCs);
  assert.ok(targetToolMatch, 'CockpitHub.cs must define arena_target tool');
  assert.match(targetToolMatch[0], /\["models"\]\s*=\s*new JsonObject\s*\{\s*\["type"\]\s*=\s*"array"/);
  assert.match(targetToolMatch[0], /\["items"\]\s*=\s*new JsonObject\s*\{\s*\["type"\]\s*=\s*"string"\s*\}/);

  const storeTs = fs.readFileSync(path.join(root, 'client', 'src', 'app', 'organizer-chat.store.ts'), 'utf8');
  const trimMatch = /function trimArenaResult\([\s\S]*?\n\}/.exec(storeTs);
  assert.ok(trimMatch, 'organizer-chat.store.ts must define trimArenaResult');
  const trimArenaResult = new Function(`${trimMatch[0].replace(/:\s*(?:string|any)\b/g, '')}; return trimArenaResult;`)();

  assert.deepEqual(
    trimArenaResult('arena_write', {
      ok: true,
      slot: 'T1',
      filled: { body: 'hi' },
      blockers: [],
      unknownMarkers: [],
      note: 'ok',
      tryCode: 'TU-01',
      tryTab: 'TU-01·1',
      extraHugeField: 'should-be-trimmed',
    }),
    {
      ok: true,
      slot: 'T1',
      filled: { body: 'hi' },
      blockers: [],
      unknownMarkers: [],
      note: 'ok',
      tryCode: 'TU-01',
      tryTab: 'TU-01·1',
    },
  );
  assert.equal('tryCode' in trimArenaResult('arena_write', { ok: true, slot: 'T1', filled: {}, blockers: [], unknownMarkers: [], note: 'ok' }), false);

  assert.match(storeTs, /pw\.arenaTarget\([^)]*Array\.isArray\(args\.models\)\s*\?\s*args\.models\s*:\s*undefined/);
  assert.match(storeTs, /if\s*\(\s*t\s*&&\s*r\?\.ok\s*&&\s*a\.name\s*===\s*'arena_write'\s*\)\s*\{[\s\S]*?this\.filledLine\(/);
});

test('M1: AntigravityBridge error_message step_update emits zero tool/toolResult events and surfaces done ok: false', () => {
  const parserEvents = [];
  const parser = createAgyParser(e => parserEvents.push(e));
  parser.line(JSON.stringify({ event: 'init', conversation_id: 'conv-err-1', init: { model: 'gemini-helium-high' } }));
  parser.line(JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'error_message', state: 'DONE', error: { message: 'quota exhausted' } },
  }));
  parser.line(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-err-1', status: 'ERROR', error: 'quota exhausted' },
  }));
  assert.equal(parserEvents.some(e => e.type === 'tool' || e.type === 'toolResult'), false);
  assert.deepEqual(parserEvents, [
    { type: 'session', sessionId: 'conv-err-1', model: 'gemini-helium-high' },
    { type: 'done', ok: false, sessionId: 'conv-err-1', message: 'quota exhausted' },
  ]);

  const dir = makeTempDir('mg-agy-err-');
  const fakeBin = path.join(dir, 'agy');
  const mcpConfigPath = path.join(dir, 'mcp_config.json');
  fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { mrgoose: { env: { MRGOOSE_MCP_DIRECTORY: '/data/mcp' } } } }));
  const bridgeEvents = [];
  let childRef = null;
  try {
    const bridge = new AntigravityBridge({
      directory: dir,
      mcpConfigPath,
      mcpServer: () => ({ command: '/bin/electron', args: ['/mcp/server.cjs'], env: { MRGOOSE_MCP_DIRECTORY: '/data/mcp' } }),
      emit: e => bridgeEvents.push(e),
      find: () => fakeBin,
      platform: 'linux',
      spawnImpl: () => {
        childRef = makeFakeChild();
        return childRef;
      },
    });
    const sent = bridge.send({ requestId: 'req-err-01', prompt: 'hi' });
    assert.equal(sent.ok, true);
    childRef.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-err-2', init: { model: 'gemini-helium-high' } }) + '\n');
    childRef.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'error_message', state: 'DONE' } }) + '\n');
    childRef.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-err-2', status: 'ERROR', error: 'model unavailable' } }) + '\n');
    childRef.emit('close', 1);
    assert.equal(bridgeEvents.some(e => e.type === 'tool' || e.type === 'toolResult'), false);
    assert.deepEqual(bridgeEvents.filter(e => e.type === 'done'), [
      { requestId: 'req-err-01', type: 'done', ok: false, sessionId: 'conv-err-2', message: 'model unavailable' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live AntigravityBridge status, models, usage, and SESSION_SETTINGS compatibility', { skip: process.env.MRGOOSE_LIVE_TESTS !== '1' }, async () => {
  const dir = makeTempDir('mg-agy-live-');
  const settingsPath = path.join(dir, 'settings.json');
  try {
    const bridge = new AntigravityBridge({
      directory: dir,
      mcpServer: () => null,
      emit: () => {},
      platform: 'linux',
    });
    const status = await bridge.status();
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, true);
    assert.ok(typeof status.account === 'string' && status.account.length > 0);
    assert.ok(typeof status.authMethod === 'string' && status.authMethod.length > 0);
    assert.equal(status.mcpConfigured, true);
    assert.ok(status.version);

    const usage = await bridge.usage();
    assert.equal(usage.ok, true);
    assert.ok(Array.isArray(usage.groups) && usage.groups.length > 0);

    const models = await bridge.models();
    assert.equal(models.ok, true);
    assert.ok(models.models.length > 0);

    // Verify agy accepts our exact dynamic buildSessionSettings schema with zero quota cost.
    const dynamicSettings = buildSessionSettings(['browsermcp']);
    fs.writeFileSync(settingsPath, JSON.stringify(dynamicSettings));
    const perm = await bridge.exec(status.path, ['--no-server', '--output-format', 'json', '--settings', settingsPath, '--print=/permissions'], 15000);
    assert.equal(perm.error, null);
    const parsed = JSON.parse(perm.stdout);
    assert.equal(parsed.status, 'SUCCESS');
    const globalScope = parsed.command.data.permissions.find(p => p.scope === 'global');
    assert.deepEqual(globalScope.allow, dynamicSettings.permissions.allow);
    assert.deepEqual(globalScope.deny, dynamicSettings.permissions.deny);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
