import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The real service must never be touched by this test, including on macOS.
const cli = fileURLToPath(new URL('../scripts/agy-lan', import.meta.url));
const idle = { ok: true, service: 'antigravity-lan', activeCount: 0, pendingCount: 0 };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-launchd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stub = (name, body) => fs.writeFileSync(path.join(root, name), '#!/bin/bash\n' + body, { mode: 0o700 });
  stub('uname', 'echo Darwin');
  stub('sleep', 'exit 0');
  stub('qrencode', 'exit 0');
  stub('curl', 'echo "$HEALTH"');
  stub('launchctl', `
    echo "$*" >> "$HOME/trace"
    case "$1" in
      print) [[ -s "$HOME/pid" ]] || exit 113; echo "pid = $(cat "$HOME/pid")" ;;
      bootout) : > "$HOME/pid"; kill -TERM "$PPID" ;;
      bootstrap) echo 101 > "$HOME/pid" ;;
      kickstart)
        [[ "$FAIL" != 1 ]] || exit 5
        [[ "$2" != -k || -s "$HOME/pid" ]] || exit 113
        if [[ "$FAIL" != same ]]; then echo 102 > "$HOME/pid"; fi
        if [[ "$FAIL" = interrupt ]]; then kill -TERM "$PPID"; fi ;;
      *) exit 1 ;;
    esac`);
  const pid = path.join(root, 'pid');
  const trace = path.join(root, 'trace');
  function run(command, health = idle, fail = '') {
    fs.writeFileSync(trace, '');
    const result = spawnSync('/bin/bash', [cli, command], {
      env: { HOME: root, LANG: 'en_US.UTF-8', PATH: [root, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        XPC_SERVICE_NAME: fail === 'self' ? 'local.antigravity-lan' : '',
        HEALTH: JSON.stringify(health), FAIL: fail }, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    const log = fs.readFileSync(trace, 'utf8');
    assert.doesNotMatch(log, /^bootout/m);
    assert.ok(fs.readFileSync(pid, 'utf8').trim(), 'lost launchd registration');
    return { log, status: result.status, signal: result.signal, stderr: result.stderr };
  }
  return run;
}

test('macOS: bootstrap once, repeated starts preserve the job, idle restart replaces the PID', t => {
  const run = fixture(t);
  const first = run('start');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.log, /^bootstrap /m);
  for (const cmd of ['start', 'install-daemon']) {
    const again = run(cmd);
    assert.equal(again.status, 0, again.stderr);
    assert.doesNotMatch(again.log, /bootstrap|kickstart/);
  }
  const restarted = run('restart');
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.match(restarted.log, /^kickstart -k gui\/\d+\/local\.antigravity-lan$/m);
});

test('macOS: active AW, pending approval, foreign service or missing counters block restart', t => {
  const run = fixture(t);
  assert.equal(run('start').status, 0);
  const self = run('restart', idle, 'self');
  assert.notEqual(self.status, 0);
  assert.doesNotMatch(self.log, /kickstart|bootstrap/);
  for (const patch of [{activeCount: 1}, {pendingCount: 1}, {ok: false}, {service: 'codex-lan'}, {activeCount: undefined}]) {
    const blocked = run('restart', { ...idle, ...patch });
    assert.notEqual(blocked.status, 0);
    assert.doesNotMatch(blocked.log, /kickstart|bootstrap/);
  }
});

test('macOS: restart failure, stale PID and interrupted caller keep the job registered', t => {
  const run = fixture(t);
  assert.equal(run('restart').status, 0);
  for (const fail of ['1', 'same', 'interrupt']) {
    const failed = run('restart', idle, fail);
    assert.match(failed.log, /kickstart -k/);
    assert.notEqual(failed.status, 0);
    if (fail === 'interrupt') assert.equal(failed.signal, 'SIGTERM');
  }
});
