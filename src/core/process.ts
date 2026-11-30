import { execFileSync } from 'node:child_process';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

const DESKTOP_MAIN_PATTERN = '/Applications/Antigravity.app/Contents/MacOS/Antigravity';
const DESKTOP_LS_PATTERN = '/Applications/Antigravity.app/Contents/Resources/bin/language_server';
const AGY_CLI_PATTERN = '/.gemini/antigravity-cli/bin/';

function listMatchingPids(pattern: string): number[] {
  try {
    const out = execFileSync('/usr/bin/pgrep', ['-f', pattern], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out
      .split('\n')
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

export function isAntigravityDesktopRunning(): boolean {
  return (
    listMatchingPids(DESKTOP_MAIN_PATTERN).length > 0 ||
    listMatchingPids(DESKTOP_LS_PATTERN).length > 0
  );
}

export function countRunningAgyCliProcesses(): number {
  return listMatchingPids(AGY_CLI_PATTERN).length;
}

export function stopAntigravityDesktop(timeoutMs = 8000): boolean {
  if (!isAntigravityDesktopRunning()) {
    return true;
  }

  try {
    execFileSync('/usr/bin/osascript', ['-e', 'tell application "Antigravity" to quit'], {
      stdio: 'ignore',
    });
  } catch {
    // App may already be quitting; still wait for processes to exit.
  }

  // Wait for Electron helpers and bundled language_server to exit before mutating Keychain,
  // preventing in-memory tokens from being flushed back and overwriting the switched account.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isAntigravityDesktopRunning()) {
    sleepMs(200);
  }
  sleepMs(400);
  return !isAntigravityDesktopRunning();
}

export function startAntigravityDesktop(): void {
  execFileSync('/usr/bin/open', ['-a', 'Antigravity'], { stdio: 'ignore' });
}

export function restartAntigravityDesktop(): void {
  stopAntigravityDesktop();
  startAntigravityDesktop();
}
