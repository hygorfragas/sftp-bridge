import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { shellQuotePosix } from '../shared/file-utils.ts'
import type { CommandOptions, CommandOutcome, RunningCommand } from './running-command.ts'

/** One remote command on its own exec channel. */
export interface ExecChannel {
  onStdout(cb: (chunk: Buffer) => void): void
  onStderr(cb: (chunk: Buffer) => void): void
  /** Called once, when the channel is closed (exit status, or null when unknown). */
  onClose(cb: (code: number | null) => void): void
  /**
   * Closes the channel. This does NOT stop the remote command: without a tty, sshd sends it no
   * SIGHUP, and a command that writes only to files (tar, zip) never notices the closed channel.
   */
  close(): void
}

/** Starts `command` with the remote user's shell (`$SHELL -c command`). */
export type ExecOpener = (command: string) => Promise<ExecChannel>

/** Upper bound for the short helper command that stops a cancelled command (a protocol limit). */
const KILL_COMMAND_LIMIT_MS = 30_000
/** How long to wait for the cancelled command's channel to close after the kill helper ran. */
const CLOSE_WAIT_MS = 5000

/**
 * Shell code run on a second exec channel to stop a running command whose shell has PID `pid`.
 *
 * sshd (OpenSSH session.c) calls setsid() before it runs `$SHELL -c command`, so that shell leads
 * its own process group, and everything it starts (tar, gzip, zip, pipelines) is in that group:
 * SIGTERM goes to the whole group (`kill -TERM -<pgid>`, the form dash, bash and busybox all
 * accept), SIGKILL to what is left after a grace period. If the shell is not a group leader (a
 * server that does not call setsid), the shell and its descendants are signalled one by one
 * (`pgrep -P`). Afterwards the command's temp files are removed, also when SIGKILL left no chance
 * for the command's own cleanup trap.
 */
export function buildRemoteKillScript(pid: number, tempPaths: string[] = []): string {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`invalid pid ${pid}`)
  const lines = [
    `sftpb_p=${pid}`,
    `sftpb_tree() { for sftpb_c in $(pgrep -P "$2" 2>/dev/null); do sftpb_tree "$1" "$sftpb_c"; done; kill "-$1" "$2" 2>/dev/null; }`,
    `if kill -0 "-$sftpb_p" 2>/dev/null; then`,
    `  sftpb_sig() { kill "-$1" "-$sftpb_p" 2>/dev/null; }`,
    `  sftpb_alive() { kill -0 "-$sftpb_p" 2>/dev/null; }`,
    `else`,
    `  sftpb_sig() { sftpb_tree "$1" "$sftpb_p"; }`,
    `  sftpb_alive() { kill -0 "$sftpb_p" 2>/dev/null; }`,
    `fi`,
    `sftpb_sig TERM`,
    `sftpb_i=0`,
    `while sftpb_alive && [ "$sftpb_i" -lt 10 ]; do sleep 0.5 2>/dev/null || sleep 1; sftpb_i=$((sftpb_i + 1)); done`,
    `if sftpb_alive; then sftpb_sig KILL; fi`
  ]
  if (tempPaths.length) {
    lines.push(`rm -f -- ${tempPaths.map((p) => shellQuotePosix(p)).join(' ')}`)
  }
  lines.push('exit 0')
  return lines.join('\n')
}

/**
 * Runs `command` remotely without a time limit and makes it cancellable. The command is prefixed
 * with a line that prints its shell's PID (`$$`) behind a random marker; `cancel()` then stops
 * the command's process group with `buildRemoteKillScript` over a second exec channel, removes
 * its temp files and closes the channel. Closing the channel alone would leave the remote
 * archiver running.
 */
export function startRemoteCommand(open: ExecOpener, command: string, options: CommandOptions = {}): RunningCommand {
  const maxBuffer = options.maxBuffer ?? 1024 * 1024
  const marker = `${randomBytes(8).toString('hex')} PID `
  const wrapped = `printf '%s%s\\n' '${marker}' "$$"\n${command}`

  let channel: ExecChannel | null = null
  let stdout = ''
  let stderr = ''
  let head = ''
  let headDone = false
  let overflow = false
  let cancelled = false
  let ended = false
  let pid: number | null = null
  let resolvePid: (pid: number | null) => void = () => undefined
  const pidKnown = new Promise<number | null>((resolve) => {
    resolvePid = resolve
  })
  let resolveClosed: (code: number | null) => void = () => undefined
  const closed = new Promise<number | null>((resolve) => {
    resolveClosed = resolve
  })
  let cancelPromise: Promise<void> | null = null
  // Decoders keep a UTF-8 character that is split across two chunks intact.
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')

  const appendStdout = (text: string): void => {
    if (overflow || !text) return
    stdout += text
    if (stdout.length > maxBuffer) {
      overflow = true
      void cancelOnce()
    }
  }

  /**
   * Finds the PID line. Output a login script prints before it (a noisy ~/.bashrc) is passed on as
   * normal output; without a PID line within the first 64 KiB the command cannot be cancelled.
   */
  const onStdout = (chunk: Buffer): void => {
    const text = stdoutDecoder.write(chunk)
    if (headDone) {
      appendStdout(text)
      return
    }
    head += text
    let at = head.startsWith(marker) ? 0 : head.indexOf(`\n${marker}`)
    if (at > 0) at += 1
    const nl = at === -1 ? -1 : head.indexOf('\n', at)
    if (nl === -1) {
      if (head.length > 64 * 1024) {
        headDone = true
        appendStdout(head)
        head = ''
        resolvePid(null)
      }
      return
    }
    headDone = true
    const m = /^(\d+)$/.exec(head.slice(at + marker.length, nl).trim())
    if (m) pid = Number(m[1])
    const before = head.slice(0, at)
    const rest = head.slice(nl + 1)
    head = ''
    appendStdout(before + rest)
    resolvePid(pid)
  }

  const finish = (code: number | null): void => {
    if (ended) return
    ended = true
    if (!headDone && head) {
      headDone = true
      appendStdout(head)
    }
    resolvePid(pid)
    resolveClosed(code)
  }

  void open(wrapped).then(
    (ch) => {
      channel = ch
      ch.onStdout(onStdout)
      ch.onStderr((d) => {
        if (stderr.length < maxBuffer) stderr += stderrDecoder.write(d)
      })
      ch.onClose(finish)
    },
    (err: unknown) => {
      stderr += err instanceof Error ? err.message : String(err)
      finish(null)
    }
  )

  const stop = async (): Promise<void> => {
    // (bounded: if the channel never opened, there is nothing to stop)
    const knownPid = await Promise.race([pidKnown, closed.then(() => null), delay(KILL_COMMAND_LIMIT_MS)])
    if (knownPid && !ended) {
      await runKillHelper(open, buildRemoteKillScript(knownPid, options.tempPaths))
    }
    channel?.close()
    await Promise.race([closed, delay(CLOSE_WAIT_MS)])
    finish(null)
  }

  const cancelOnce = (): Promise<void> => {
    if (ended) return Promise.resolve()
    if (!overflow) cancelled = true
    cancelPromise ??= stop()
    return cancelPromise
  }

  const outcome = closed.then((code) => ({ code, stdout, stderr, cancelled, overflow }) satisfies CommandOutcome)

  return {
    outcome,
    async cancel() {
      await cancelOnce()
      await outcome
    }
  }
}

/** Runs the kill helper and waits until it has finished (bounded, as the connection may be gone). */
async function runKillHelper(open: ExecOpener, script: string): Promise<void> {
  let ch: ExecChannel | null = null
  try {
    const done = new Promise<void>((resolve, reject) => {
      open(script).then((c) => {
        ch = c
        c.onStdout(() => undefined)
        c.onStderr(() => undefined)
        c.onClose(() => resolve())
      }, reject)
    })
    await Promise.race([done, delay(KILL_COMMAND_LIMIT_MS)])
  } catch {
    // connection gone: nothing more can be done remotely
  } finally {
    ;(ch as ExecChannel | null)?.close()
  }
}

/**
 * Collects the output lines of a command (a search) for at most `budgetMs`, or until `signal`
 * aborts; then the command is stopped for real. Returns the complete lines found so far, and
 * whether the time budget cut the command off.
 */
export async function collectLinesWithBudget(
  command: RunningCommand,
  budgetMs: number,
  signal?: AbortSignal
): Promise<{ lines: string[]; cutOff: boolean }> {
  let cutOff = false
  const budget = setTimeout(() => {
    cutOff = true
    void command.cancel()
  }, budgetMs)
  const onAbort = (): void => void command.cancel()
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort)
  const outcome = await command.outcome.finally(() => {
    clearTimeout(budget)
    signal?.removeEventListener('abort', onAbort)
  })
  let stdout = outcome.code === 0 || outcome.cancelled ? outcome.stdout : ''
  // A stopped command may have been cut off in the middle of a line.
  if (outcome.cancelled && !stdout.endsWith('\n')) stdout = stdout.slice(0, stdout.lastIndexOf('\n') + 1)
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return { lines, cutOff: cutOff && outcome.cancelled }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Exec channels over the system OpenSSH client: one `ssh <args> -- <command>` process per command.
 * Closing a channel ends that local ssh process (the remote command keeps running; see
 * `ExecChannel.close`).
 */
export function openSshExecOpener(sshArgs: string[], binary = 'ssh'): ExecOpener {
  return async (command) => {
    const proc = spawn(binary, [...sshArgs, '--', command], { stdio: ['ignore', 'pipe', 'pipe'] })
    let closeCb: ((code: number | null) => void) | null = null
    let closedWith: { code: number | null } | null = null
    let spawnError = ''
    const stderrCbs: Array<(chunk: Buffer) => void> = []
    proc.on('error', (err) => {
      spawnError = err.message
      for (const cb of stderrCbs) cb(Buffer.from(spawnError))
      if (proc.pid === undefined && !closedWith) {
        // ssh could not be started at all: no 'close' follows
        closedWith = { code: null }
        closeCb?.(null)
      }
    })
    proc.on('close', (code) => {
      if (closedWith) return
      closedWith = { code }
      closeCb?.(code)
    })
    return {
      onStdout: (cb) => {
        proc.stdout.on('data', cb)
      },
      onStderr: (cb) => {
        stderrCbs.push(cb)
        proc.stderr.on('data', cb)
        if (spawnError) cb(Buffer.from(spawnError))
      },
      onClose: (cb) => {
        closeCb = cb
        if (closedWith) cb((closedWith as { code: number | null }).code)
      },
      close: () => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
      }
    }
  }
}
