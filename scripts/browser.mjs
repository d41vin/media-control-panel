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
import { rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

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

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const childExited = (child) => child.exitCode !== null || child.signalCode !== null;

/** Wait for one already-spawned child, without turning a pending handle into a detached one. */
async function awaitChildExit(child, timeoutMs) {
  if (!child || typeof child.pid !== 'number' || childExited(child)) return true;
  return new Promise((resolveExit) => {
    const finish = (exited) => {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(childExited(child)), timeoutMs);
    child.once('exit', onExit);
  });
}

/** Close only this rig's socket; never connect to or reuse another browser's endpoint. */
async function releaseWebSocket(ws) {
  if (!ws || ws.readyState === 3) return true;
  let closeError = null;
  const closed = new Promise((resolveClose) => {
    const onClose = () => finish(true);
    const finish = (value) => {
      clearTimeout(timer);
      ws.removeEventListener('close', onClose);
      resolveClose(value);
    };
    const timer = setTimeout(() => finish(ws.readyState === 3), 2000);
    ws.addEventListener('close', onClose, { once: true });
  });
  try {
    if (ws.readyState < 2) ws.close();
  } catch (error) {
    closeError = error;
  }
  const released = await closed;
  if (closeError) console.error(`cleanup: closing the owned browser WebSocket failed: ${closeError.message}`);
  return released && !closeError;
}

/**
 * Terminate only the child owned by this invocation (and, on Windows, its
 * descendants). The PID comes directly from spawn(), never from a port scan.
 */
async function stopOwnedProcess(child, label, gracefulWaitMs = 0) {
  if (!child || typeof child.pid !== 'number' || childExited(child)) return true;
  if (await awaitChildExit(child, gracefulWaitMs)) return true;

  let terminationError = null;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      if (result.error || result.status !== 0) {
        terminationError = result.error ?? new Error(`${result.stderr || result.stdout || `taskkill exited ${result.status}`}`.trim());
      }
    } else {
      child.kill('SIGTERM');
    }
  } catch (error) {
    terminationError = error;
  }

  let stopped = await awaitChildExit(child, 5000);
  if (!stopped && process.platform !== 'win32') {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      terminationError ??= error;
    }
    stopped = await awaitChildExit(child, 5000);
  }
  if (!stopped) {
    const detail = terminationError ? `; termination error: ${terminationError.message}` : '';
    console.error(`cleanup: owned ${label} process tree (PID ${child.pid}) is still running${detail}`);
  }
  return stopped;
}

/** Remove only a direct mcp-* child of the OS temp directory. */
async function removeCreatedProfile(profile) {
  const exactProfile = resolve(profile);
  const unsafe = dirname(exactProfile) !== resolve(tmpdir()) || !basename(exactProfile).startsWith('mcp-');
  if (unsafe) {
    console.error(`cleanup failed for temporary profile ${exactProfile}: refusing a path outside the direct mcp-* temp scope`);
    return false;
  }

  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rm(exactProfile, { recursive: true, force: false });
      console.log(`cleanup: removed temporary profile ${exactProfile}`);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') {
        console.log(`cleanup: temporary profile is already absent ${exactProfile}`);
        return true;
      }
      lastError = error;
      const transientWindowsLock = process.platform === 'win32' && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code);
      if (!transientWindowsLock || attempt === 5) break;
      await delay(200);
    }
  }
  console.error(`cleanup failed for temporary profile ${exactProfile}: ${lastError.code ?? ''} ${lastError.message ?? lastError}`);
  return false;
}

/**
 * Ordered browser-rig shutdown. Cleanup errors are reported and returned as a
 * false outcome so the caller can set a nonzero status without replacing the
 * original test/setup error. No path is removed while an owned handle remains.
 */
export async function cleanupBrowserRig({ browserProcess, cdp = null, ws = null, serverProcess = null, profile }) {
  let clean = true;
  let gracefulCloseAttempted = false;

  if (cdp && ws?.readyState === 1 && browserProcess && !childExited(browserProcess)) {
    gracefulCloseAttempted = true;
    try {
      const request = Promise.resolve(cdp.send('Browser.close')).then(
        () => ({ closed: true }),
        (error) => ({ error }),
      );
      await Promise.race([request, delay(500)]);
    } catch (error) {
      console.warn(`cleanup: Browser.close could not be sent to the owned browser: ${error.message}; falling back to its spawned process tree`);
    }
  }

  const socketReleased = await releaseWebSocket(ws);
  const browserStopped = await stopOwnedProcess(browserProcess, 'browser', gracefulCloseAttempted ? 5000 : 0);
  // Process termination may have completed a socket close that was in flight.
  const finalSocketReleased = socketReleased || await releaseWebSocket(ws);
  const serverStopped = await stopOwnedProcess(serverProcess, 'fixture server');

  if (!browserStopped || !serverStopped || !finalSocketReleased) {
    clean = false;
    if (!finalSocketReleased) console.error('cleanup: the owned browser WebSocket did not close within the bounded wait');
    console.error(`cleanup: retained temporary profile ${resolve(profile)} because owned process/transport handles remain`);
  } else {
    clean = await removeCreatedProfile(profile);
  }
  return clean;
}
