// Browser selection for the test rigs.
//
// Google Chrome is the primary target (the user's daily browser); Microsoft
// Edge stays available for comparison. MCP_BROWSER=chrome|edge overrides the
// autodetection. MCP_BROWSER_PATH selects an explicit executable in that
// family (or infers the family from chrome.exe/msedge.exe when MCP_BROWSER is
// unset).
//
// Loading the unpacked extension differs per browser:
//   - Edge: --disable-extensions-except + --load-extension on the command
//     line (with the feature flag that keeps that switch honored).
//   - Branded Chrome 137+ ignores --load-extension. The supported path is the
//     DevTools Extensions domain: launch with
//     --enable-unsafe-extension-debugging and call Extensions.loadUnpacked
//     over the browser-level CDP connection. The returned id is the real
//     extension id (the same id an unpacked load produces).

import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export function assertBrowserNode(version = process.versions.node) {
  if (Number(version.split('.')[0]) < 22) {
    throw new Error(`browser test rigs require Node.js 22+ (global WebSocket); current Node.js ${version}`);
  }
}

// Run before any rig can spawn its fixture server or browser.
assertBrowserNode();

const SYSTEM_CANDIDATES = {
  chrome: [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ],
  edge: [
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ],
};

/** Standard executable candidates, with system installs kept in their original order. */
export function browserCandidates(env = process.env) {
  const candidates = {
    chrome: [...SYSTEM_CANDIDATES.chrome],
    edge: [...SYSTEM_CANDIDATES.edge],
  };
  if (env.LOCALAPPDATA) {
    candidates.chrome.push(join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    candidates.edge.push(join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  return candidates;
}

function overrideName(path) {
  const executable = path?.split(/[\\/]/).pop()?.toLowerCase();
  if (executable === 'chrome.exe') return 'chrome';
  if (executable === 'msedge.exe') return 'edge';
  return null;
}

export function browserName(env = process.env, candidates = browserCandidates(env), exists = existsSync) {
  const forced = (env.MCP_BROWSER || '').toLowerCase();
  if (forced === 'chrome' || forced === 'edge') return forced;
  const selected = overrideName(env.MCP_BROWSER_PATH?.trim());
  if (selected) return selected;
  return candidates.chrome.some(exists) ? 'chrome' : 'edge';
}

export function browserPath(env = process.env, candidates = browserCandidates(env), exists = existsSync) {
  const name = browserName(env, candidates, exists);
  const override = env.MCP_BROWSER_PATH?.trim();
  if (override) {
    const selected = overrideName(override);
    if (!selected) {
      throw new Error(`MCP_BROWSER_PATH must point to chrome.exe or msedge.exe: ${override}`);
    }
    if (selected !== name) {
      throw new Error(`MCP_BROWSER_PATH selects ${selected}, but MCP_BROWSER=${name} requires the ${name} executable: ${override}`);
    }
    if (!exists(override)) {
      throw new Error(`MCP_BROWSER_PATH executable does not exist: ${override}`);
    }
    return override;
  }
  const found = candidates[name].find(exists);
  if (!found) throw new Error(`no ${name} installation found`);
  return found;
}

/** Refuse to attach a new rig to an endpoint left by an earlier browser. */
export async function assertDebugPortFree(port) {
  const free = await fetch(`http://127.0.0.1:${port}/json/version`).then(() => false, () => true);
  if (!free) {
    throw new Error(`debug port ${port} is already in use — kill the leftover test browser first`);
  }
}

/**
 * The browser's own version, or null when unavailable. Never runs the
 * browser: on Windows `chrome.exe --version` hands off to a running session
 * (it can open a tab in the user's profile), so the executable's file
 * version info is read instead.
 */
export function browserVersion(path = browserPath()) {
  try {
    const quoted = path.replace(/'/g, "''");
    const r = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-Item '${quoted}').VersionInfo.ProductVersion`],
      { encoding: 'utf8', timeout: 20000, windowsHide: true },
    );
    const out = `${r.stdout ?? ''}`.trim();
    return /^\d+(\.\d+)+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * Command-line arguments that prepare the browser for the unpacked
 * extension. Chrome takes the CDP path (loadUnpacked after connect); Edge
 * takes the flag path.
 */
export function extensionArgs(extPath) {
  return browserName() === 'chrome'
    ? ['--enable-unsafe-extension-debugging']
    : [
        '--disable-features=DisableLoadExtensionCommandLineSwitch',
        `--disable-extensions-except=${extPath}`,
        `--load-extension=${extPath}`,
      ];
}

/**
 * Make the unpacked extension available. Edge loaded it from the command
 * line already; Chrome needs one browser-level CDP call. `send` is the
 * rig's browser-level CDP sender.
 */
export async function ensureExtension(send, extPath) {
  if (browserName() !== 'chrome') return null;
  const res = await send('Extensions.loadUnpacked', { path: extPath });
  if (!res?.id) throw new Error(`Chrome refused Extensions.loadUnpacked: ${JSON.stringify(res)}`);
  return res.id;
}
