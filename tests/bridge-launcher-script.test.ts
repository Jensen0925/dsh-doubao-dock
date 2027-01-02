import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, vi } from 'vitest'

// These tests spawn actual shells alongside the rest of the suite. Allow process
// startup time under load, including the two launch modes checked in one test.
vi.setConfig({ testTimeout: 40_000 })

const script = resolve('scripts/doubao-bridge.sh')

/** Every process/UI command is a fixture; these tests never touch the real client. */
function launchFixture(options: { running?: boolean; portOpen?: boolean; choice?: string; autoRestart?: string; refuseQuit?: boolean; missingClient?: boolean; platform?: string; dialogMissing?: boolean; mode?: string; port?: string; processQueryError?: 'initial' | 'after-prompt'; zenityExit?: number; portOpens?: 'during-quit' | 'last-readiness-wait'; reopenAfterQuit?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'doubao-launcher-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  stub('uname', 'echo "${FIXTURE_PLATFORM:-Darwin}"')
  stub('curl', 'printf "curl %s\\n" "$*" >> "$FIXTURE_ROOT/calls"\n[ -f "$FIXTURE_ROOT/port-open" ]')
  stub('pgrep', [
    'if [ "${FIXTURE_QUERY_ERROR:-}" = initial ] || [ -f "$FIXTURE_ROOT/query-error" ]; then exit 2; fi',
    'if [ "${FIXTURE_REOPEN_AFTER_QUIT:-0}" = 1 ] && [ "$2" = Doubao ] && [ -f "$FIXTURE_ROOT/quit-requested" ]; then',
    '  count=0; if [ -f "$FIXTURE_ROOT/exit-probes" ]; then read -r count < "$FIXTURE_ROOT/exit-probes"; fi',
    '  count=$((count + 1)); printf "%s\\n" "$count" > "$FIXTURE_ROOT/exit-probes"',
    // stop_client probes twice after the quit command; reopen only after it
    // has confirmed exit, when the caller must avoid a second launch.
    '  if [ "$count" -ge 3 ]; then : > "$FIXTURE_ROOT/running"; fi',
    'fi',
    '[ -f "$FIXTURE_ROOT/running" ]',
  ].join('\n'))
  // Let the asynchronous nohup fixture run before the next readiness probe.
  stub('sleep', [
    'if [ "${FIXTURE_PORT_OPENS:-}" = last-readiness-wait ]; then',
    '  count=0; if [ -f "$FIXTURE_ROOT/waits" ]; then read -r count < "$FIXTURE_ROOT/waits"; fi',
    '  count=$((count + 1)); printf "%s\\n" "$count" > "$FIXTURE_ROOT/waits"',
    '  if [ "$count" -eq 60 ]; then : > "$FIXTURE_ROOT/port-open"; fi',
    'fi',
    '/bin/sleep 0.01',
  ].join('\n'))
  stub('pkill', 'printf "pkill %s\\n" "$*" >> "$FIXTURE_ROOT/calls"\n[ "${FIXTURE_REFUSE_QUIT:-0}" = 1 ] || /bin/rm -f "$FIXTURE_ROOT/running"')
  if (!options.dialogMissing) stub('osascript', [
    'case "$*" in',
    '*\'display dialog\'*) printf \'prompt %s\\n\' "$*" >> "$FIXTURE_ROOT/calls"; if [ "${FIXTURE_QUERY_ERROR:-}" = after-prompt ]; then : > "$FIXTURE_ROOT/query-error"; fi; printf \'%s\\n\' "${FIXTURE_CHOICE:-我自己手动退出}" ;;',
    '*) echo quit >> "$FIXTURE_ROOT/calls"; : > "$FIXTURE_ROOT/quit-requested"; [ "${FIXTURE_REFUSE_QUIT:-0}" = 1 ] || /bin/rm -f "$FIXTURE_ROOT/running"; if [ "${FIXTURE_PORT_OPENS:-}" = during-quit ]; then : > "$FIXTURE_ROOT/port-open"; fi ;;',
    'esac',
  ].join('\n'))
  if (options.zenityExit !== undefined) stub('zenity', 'printf "prompt %s\\n" "$*" >> "$FIXTURE_ROOT/calls"\nexit "${FIXTURE_ZENITY_EXIT:-1}"')
  stub('Doubao', 'printf "launch %s\\n" "$*" >> "$FIXTURE_ROOT/calls"\nif [ "${FIXTURE_PORT_OPENS:-}" != last-readiness-wait ]; then : > "$FIXTURE_ROOT/port-open"; fi')
  stub('nohup', 'printf "nohup %s\\n" "$*" >> "$FIXTURE_ROOT/calls"\nexec "$@" 2>> "$FIXTURE_ROOT/calls"')
  if (options.running) writeFileSync(join(root, 'running'), '')
  if (options.portOpen) writeFileSync(join(root, 'port-open'), '')
  writeFileSync(join(root, 'calls'), '')
  try {
    const result = spawnSync('/bin/sh', [script, options.mode ?? '--ensure'], {
      encoding: 'utf8', timeout: 30_000,
      env: {
        PATH: bin, FIXTURE_ROOT: root,
        FIXTURE_PLATFORM: options.platform ?? 'Darwin',
        FIXTURE_CHOICE: options.choice ?? '我自己手动退出',
        FIXTURE_REFUSE_QUIT: options.refuseQuit ? '1' : '0',
        FIXTURE_QUERY_ERROR: options.processQueryError ?? '',
        FIXTURE_ZENITY_EXIT: String(options.zenityExit ?? 1),
        FIXTURE_PORT_OPENS: options.portOpens ?? '',
        FIXTURE_REOPEN_AFTER_QUIT: options.reopenAfterQuit ? '1' : '0',
        DOUBAO_DOCK_CLIENT_PATH: options.missingClient ? join(root, 'missing-client') : join(bin, 'Doubao'),
        DOUBAO_DOCK_BRIDGE_RESTART: options.autoRestart ?? '',
        DOUBAO_DOCK_BRIDGE_PORT: options.port ?? '9333',
      },
    })
    assert.ifError(result.error)
    return { ...result, calls: readFileSync(join(root, 'calls'), 'utf8') }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('an open debugging endpoint is reused before discovering or touching the client', () => {
  for (const mode of ['start', '--ensure']) {
    const result = launchFixture({ running: true, portOpen: true, missingClient: true, mode })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /reusing/)
    assert.match(result.calls, /curl -fsS --max-time 1 http:\/\/127\.0\.0\.1:9333\/json\/version/)
    assert.doesNotMatch(result.calls, /prompt|quit|pkill|launch/)
  }
})

test('a stopped client starts with a loopback debugging port without showing a dialog', () => {
  const result = launchFixture()
  assert.equal(result.status, 0, result.stderr + result.calls)
  assert.match(result.calls, /launch --remote-debugging-address=127\.0\.0\.1 --remote-debugging-port=9333/)
  assert.doesNotMatch(result.calls, /--remote-allow-origins/)
  assert.doesNotMatch(result.calls, /prompt|quit|pkill/)
})

test('an endpoint opened during the final readiness wait is reported as ready', () => {
  const result = launchFixture({ portOpens: 'last-readiness-wait' })
  assert.equal(result.status, 0, result.stderr + result.calls)
  assert.match(result.stdout, /Doubao started with DevTools port 9333/)
  assert.doesNotMatch(result.stderr, /did not open/)
})

test('both launch modes ask before restarting and the manual choice leaves the running client alone', () => {
  for (const mode of ['start', '--ensure']) {
    const result = launchFixture({ running: true, mode })
    assert.equal(result.status, 1)
    assert.match(result.calls, /检测到豆包已在运行但未开启调试端口/)
    assert.match(result.calls, /退出并重启（带调试端口）/)
    assert.match(result.calls, /我自己手动退出/)
    assert.match(result.calls, /prompt -e activate -e button returned of \(display dialog/)
    assert.match(result.calls, /giving up after 120\)/)
    assert.doesNotMatch(result.calls, /\nquit|pkill|launch/)
    assert.match(result.stderr, /手动退出豆包后重新运行/)
  }
})

test('a timed-out macOS confirmation leaves the client running without a quit or launch', () => {
  const result = launchFixture({ running: true, choice: 'missing value' })
  assert.equal(result.status, 1)
  assert.match(result.calls, /giving up after 120\)/)
  assert.doesNotMatch(result.calls, /\nquit|pkill|launch/)
  assert.match(result.stderr, /手动退出豆包后重新运行/)
})

test('a timed-out Linux Zenity confirmation leaves the client running without a quit or launch', () => {
  const result = launchFixture({ running: true, platform: 'Linux', dialogMissing: true, zenityExit: 5 })
  assert.equal(result.status, 1)
  assert.match(result.calls, /prompt --question.*--default-cancel --timeout=120/)
  assert.doesNotMatch(result.calls, /\nquit|pkill|launch/)
  assert.match(result.stderr, /手动退出豆包后重新运行/)
})

test('explicit restart confirmation requests a normal quit before launching again', () => {
  const result = launchFixture({ running: true, choice: '退出并重启（带调试端口）' })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.calls.indexOf('prompt') < result.calls.indexOf('\nquit'))
  assert.ok(result.calls.indexOf('\nquit') < result.calls.indexOf('\nlaunch'))
  assert.doesNotMatch(result.calls, /pkill/)
})

test('a bridge opened during graceful exit is reused without another launch', () => {
  const result = launchFixture({ running: true, autoRestart: '1', portOpens: 'during-quit' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /already open; reusing/)
  assert.match(result.calls, /\nquit/)
  assert.doesNotMatch(result.calls, /nohup|launch/)
})

test('a client reopened after the exit check is preserved for a new user action', () => {
  const result = launchFixture({ running: true, autoRestart: '1', reopenAfterQuit: true })
  assert.equal(result.status, 1, result.stderr + result.calls)
  assert.match(result.stderr, /退出检查后重新运行，已停止启动/)
  assert.equal(result.calls.match(/\nquit/g)?.length, 1)
  assert.doesNotMatch(result.calls, /nohup|launch/)
})

test('only the explicit restart setting skips confirmation', () => {
  const automatic = launchFixture({ running: true, autoRestart: 'true' })
  assert.equal(automatic.status, 0, automatic.stderr)
  assert.match(automatic.calls, /\nquit/)
  assert.match(automatic.calls, /\nlaunch/)
  assert.doesNotMatch(automatic.calls, /prompt/)
  const disabled = launchFixture({ running: true, autoRestart: '0' })
  assert.equal(disabled.status, 1)
  assert.match(disabled.calls, /prompt/)
  assert.doesNotMatch(disabled.calls, /\nquit|pkill|launch/)
})

test('a client that refuses to quit is never forcibly killed or relaunched', () => {
  const result = launchFixture({ running: true, autoRestart: '1', refuseQuit: true })
  assert.equal(result.status, 1)
  assert.match(result.calls, /\nquit/)
  assert.doesNotMatch(result.calls, /pkill|launch/)
  assert.match(result.stderr, /豆包尚未退出，已停止重启/)
})

test('a noninteractive environment without a dialog prints the manual recovery message and sends no signals', () => {
  const result = launchFixture({ running: true, dialogMissing: true, platform: 'Linux' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /检测到豆包已在运行但未开启调试端口/)
  assert.match(result.stderr, /无法显示确认窗口/)
  assert.doesNotMatch(result.calls, /quit|pkill|launch/)
})

test.each(['initial', 'after-prompt'] as const)('a process-query error %s stops without quitting or launching the client', processQueryError => {
  const result = launchFixture({ running: true, choice: '退出并重启（带调试端口）', processQueryError })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /无法确认豆包是否已在运行，已停止启动/)
  assert.doesNotMatch(result.calls, /\nquit|pkill|launch/)
  if (processQueryError === 'initial') assert.doesNotMatch(result.calls, /prompt/)
  else assert.match(result.calls, /prompt/)
})

test('invalid ports fail without probing, prompting or launching', () => {
  for (const port of ['0', '65536', '9/command']) {
    const result = launchFixture({ port })
    assert.equal(result.status, 2)
    assert.equal(result.calls, '')
  }
})
