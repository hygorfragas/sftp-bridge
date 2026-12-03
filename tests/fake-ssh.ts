import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * A stand-in for the OpenSSH client on PATH, so tests never run the real `ssh` (which would read
 * the real ~/.ssh/config and could contact real hosts).
 *
 * - `ssh -G ... <target>` prints `<configDir>/<target>` or else `<configDir>/default`; without
 *   either file it fails like an unusable configuration (exit 255), so callers use defaults.
 * - Any other invocation reads the SFTP INIT packet, prints `<dir>/stderr` (or "Connection
 *   refused") and exits 255.
 * - Every invocation is logged, one line per call, arguments separated by tabs.
 */
export interface FakeSsh {
  binDir: string
  configDir: string
  /** Sets what `ssh -G` prints for `target` (or for every target without its own file: 'default'). */
  setConfig(target: string, lines: string[]): Promise<void>
  clearConfig(target: string): Promise<void>
  /** Sets the stderr a connection attempt prints before failing. */
  setConnectStderr(text: string | null): Promise<void>
  /** Logged invocations, each as its argument list. */
  calls(): Promise<string[][]>
  clearCalls(): Promise<void>
  /** Environment to apply: PATH with the fake first, plus the fake's own settings. */
  env: Record<string, string>
  cleanup(): Promise<void>
}

const SCRIPT = `#!/bin/sh
log_call() {
  first=1
  for a in "$@"; do
    if [ "$first" = 1 ]; then printf '%s' "$a"; first=0; else printf '\\t%s' "$a"; fi
  done >> "$FAKE_SSH_DIR/calls.log"
  printf '\\n' >> "$FAKE_SSH_DIR/calls.log"
}
log_call "$@"
if [ "$1" = "-G" ]; then
  for a in "$@"; do target="$a"; done
  if [ -f "$FAKE_SSH_DIR/config/$target" ]; then cat "$FAKE_SSH_DIR/config/$target"; exit 0; fi
  if [ -f "$FAKE_SSH_DIR/config/default" ]; then cat "$FAKE_SSH_DIR/config/default"; exit 0; fi
  echo "fake ssh: no configuration for $target" >&2
  exit 255
fi
# Read the SFTP INIT packet (9 bytes) the client writes at once, so it never hits a closed pipe.
head -c 9 >/dev/null
if [ -f "$FAKE_SSH_DIR/stderr" ]; then cat "$FAKE_SSH_DIR/stderr" >&2; else echo "ssh: connect to host port 22: Connection refused" >&2; fi
exit 255
`

export async function installFakeSsh(): Promise<FakeSsh> {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-fake-ssh-'))
  const binDir = join(dir, 'bin')
  const configDir = join(dir, 'config')
  await mkdir(binDir)
  await mkdir(configDir)
  await writeFile(join(binDir, 'ssh'), SCRIPT)
  await chmod(join(binDir, 'ssh'), 0o755)
  const logPath = join(dir, 'calls.log')
  return {
    binDir,
    configDir,
    setConfig: (target, lines) => writeFile(join(configDir, target), `${lines.join('\n')}\n`),
    clearConfig: (target) => rm(join(configDir, target), { force: true }),
    setConnectStderr: (text) =>
      text === null ? rm(join(dir, 'stderr'), { force: true }) : writeFile(join(dir, 'stderr'), text),
    async calls() {
      let text = ''
      try {
        text = await readFile(logPath, 'utf8')
      } catch {
        return []
      }
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\t'))
    },
    clearCalls: () => rm(logPath, { force: true }),
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, FAKE_SSH_DIR: dir },
    cleanup: () => rm(dir, { recursive: true, force: true })
  }
}
