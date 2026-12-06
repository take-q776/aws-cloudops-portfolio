import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

test.each([
  ['healthy', 0, 1], ['third-attempt', 0, 3], ['bad-body', 1, 3], ['bad-status', 1, 3],
  ['connection-failed', 1, 3], ['config-failed', 1, 0], ['start-failed', 1, 0], ['inactive', 1, 0],
])('復旧スクリプト: %sの場合の終了コードとHTTP検証回数', (scenario, expectedExit, expectedCurlCalls) => {
  // OSのApacheを変更せず、実際のシェルスクリプトを模擬コマンドで実行する。
  const directory = mkdtempSync(path.join(tmpdir(), 'cloudops-recovery-test-'));
  const log = path.join(directory, 'calls.log');
  const mock = (name: string, script: string) => writeFileSync(path.join(directory, name), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o755 });
  writeFileSync(log, '');
  mock('apachectl', `echo "apachectl $*" >> "$RECOVERY_TEST_LOG"
[ "$RECOVERY_TEST_SCENARIO" != config-failed ]`);
  mock('systemctl', `echo "systemctl $*" >> "$RECOVERY_TEST_LOG"
case "$RECOVERY_TEST_SCENARIO:$1" in start-failed:start|inactive:is-active) exit 1 ;; esac`);
  mock('sleep', 'echo "sleep $*" >> "$RECOVERY_TEST_LOG"');
  mock('curl', `echo curl >> "$RECOVERY_TEST_LOG"
count_file="$RECOVERY_TEST_LOG.count"
count=0
if [ -f "$count_file" ]; then count=$(cat "$count_file"); fi
count=$((count + 1))
echo "$count" > "$count_file"
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then shift; output="$1"; fi
  shift
done
if [ "$RECOVERY_TEST_SCENARIO" = connection-failed ]; then exit 7; fi
if [ "$RECOVERY_TEST_SCENARIO" = bad-body ]; then
  echo BROKEN > "$output"
else
  echo OK > "$output"
fi
if [ "$RECOVERY_TEST_SCENARIO" = bad-status ] || { [ "$RECOVERY_TEST_SCENARIO" = third-attempt ] && [ "$count" -lt 3 ]; }; then
  printf 503
else
  printf 200
fi`);
  try {
    const result = spawnSync('bash', [path.join(__dirname, '../assets/recover-apache.sh')], {
      env: {
        ...process.env, PATH: `${directory}:${process.env.PATH}`,
        RECOVERY_TEST_LOG: log, RECOVERY_TEST_SCENARIO: scenario,
      },
      encoding: 'utf8', timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(expectedExit);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.filter(call => call === 'curl')).toHaveLength(expectedCurlCalls);
    expect(calls.some(call => call.includes('systemctl stop'))).toBe(false);
    if (expectedExit === 0) {
      expect(calls.slice(0, 3)).toEqual(['apachectl configtest', 'systemctl start httpd', 'systemctl is-active --quiet httpd']);
      expect(result.stdout).toContain('HTTP 200, body OK');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
