'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Auto-select `gnome-libsecret` on Linux when KDE KWallet is explicitly disabled in `kwalletrc`
 * and a GNOME Keyring / Secret Service control socket is present.
 */
function detectLinuxPasswordStore({
  env = process.env,
  home = os.homedir(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  if (String(env?.MRGOOSE_PASSWORD_STORE || '').trim()) return null;

  const configHome = String(env?.XDG_CONFIG_HOME || '').trim() || path.join(home, '.config');
  const kwalletrcPath = path.join(configHome, 'kwalletrc');
  let raw;
  try {
    raw = readFileSync(kwalletrcPath, 'utf8');
  } catch {
    return null;
  }

  let section = '';
  let kwalletDisabled = false;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }
    if ((!section || section.toLowerCase() === 'wallet') && /^\s*Enabled\s*=\s*false\s*$/i.test(line)) {
      kwalletDisabled = true;
      break;
    }
  }
  if (!kwalletDisabled) return null;

  const runtimeDir = String(env?.XDG_RUNTIME_DIR || '').trim();
  if (!runtimeDir) return null;
  try {
    if (!existsSync(path.join(runtimeDir, 'keyring', 'control'))) return null;
  } catch {
    return null;
  }

  return 'gnome-libsecret';
}

/** Return true on Linux when the operator explicitly opts into native window decorations. */
function shouldUseNativeTitlebar({ platform = process.platform, env = process.env } = {}) {
  return platform === 'linux' && env?.MRGOOSE_NATIVE_TITLEBAR === '1';
}

module.exports = {
  detectLinuxPasswordStore,
  shouldUseNativeTitlebar,
};
