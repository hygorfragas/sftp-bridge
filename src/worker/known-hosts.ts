import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { HostKeyPolicy } from './ssh-config.ts'

/**
 * Host key verification against the user's OpenSSH known_hosts files, for the pure-JS ssh2 path.
 *
 * The verdict (`checkHostKey`) is turned into a decision by `hostKeyDecision`, which mirrors
 * OpenSSH's `StrictHostKeyChecking` (see ssh_config(5) and sshconnect.c):
 * - key listed for the host                       -> accept
 * - host not listed: `yes` -> reject; `accept-new`/`no` -> accept and record the key
 * - known host with another key, or key `@revoked`: `yes`/`accept-new` -> reject;
 *   `no` -> OpenSSH continues but disables password and keyboard-interactive authentication, so
 *   the plugin accepts only when it does not authenticate with a password, and records nothing.
 */

const DEFAULT_SSH_PORT = 22

export interface KnownHostEntry {
  /** 1-based line number in the file. */
  line: number
  marker: 'revoked' | null
  /** Comma-separated host patterns, or a single `|1|salt|hash` entry. */
  hosts: string
  keyType: string
  /** Base64 of the SSH wire-format public key blob. */
  keyBase64: string
}

export type HostKeyVerdict =
  | { status: 'match'; line: number }
  | { status: 'revoked'; line: number }
  | { status: 'changed'; line: number }
  | { status: 'unknown' }

/** Thrown when a host key is rejected; callers must not fall back to another transport. */
export class HostKeyVerificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostKeyVerificationError'
  }
}

export function defaultKnownHostsPath(): string {
  return join(homedir(), '.ssh', 'known_hosts')
}

/** The name OpenSSH looks up and records: `host`, or `[host]:port` for a non-default port. */
export function knownHostsName(host: string, port: number = DEFAULT_SSH_PORT): string {
  const h = host.toLowerCase()
  return port && port !== DEFAULT_SSH_PORT ? `[${h}]:${port}` : h
}

/** Key type from an SSH wire-format public key blob (`string keytype` prefix). */
export function sshKeyType(blob: Buffer): string | null {
  if (blob.length < 4) return null
  const len = blob.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > blob.length) return null
  return blob.subarray(4, 4 + len).toString('latin1')
}

export function parseKnownHosts(text: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const fields = trimmed.split(/\s+/)
    let marker: KnownHostEntry['marker'] = null
    if (fields[0].startsWith('@')) {
      const m = fields.shift()
      if (m === '@revoked') marker = 'revoked'
      // `@cert-authority` (and unknown markers) do not vouch for a plain host key.
      else continue
    }
    if (fields.length < 3) continue
    const [hosts, keyType, keyBase64] = fields
    entries.push({ line: i + 1, marker, hosts, keyType, keyBase64 })
  }
  return entries
}

/** OpenSSH `match_pattern`: `*` and `?` wildcards, whole-string match. */
function matchPattern(name: string, pattern: string): boolean {
  let regex = '^'
  for (const ch of pattern) {
    if (ch === '*') regex += '.*'
    else if (ch === '?') regex += '.'
    else regex += ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&')
  }
  return new RegExp(`${regex}$`, 's').test(name)
}

/**
 * OpenSSH's hashed known_hosts name (`HashKnownHosts yes`): `|1|base64(salt)|base64(HMAC-SHA1(salt, name))`
 * with a fresh 20-byte salt; `name` is what `knownHostsName` returns (`[host]:port` for other ports).
 */
export function hashKnownHostName(name: string, salt: Buffer = randomBytes(20)): string {
  const hash = createHmac('sha1', salt).update(name).digest()
  return `|1|${salt.toString('base64')}|${hash.toString('base64')}`
}

function matchHashedHost(name: string, entry: string): boolean {
  // |1|base64(salt)|base64(HMAC-SHA1(salt, name))
  const parts = entry.split('|')
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') return false
  const salt = Buffer.from(parts[2], 'base64')
  const expected = Buffer.from(parts[3], 'base64')
  if (salt.length === 0 || expected.length !== 20) return false
  const actual = createHmac('sha1', salt).update(name).digest()
  return timingSafeEqual(actual, expected)
}

/** OpenSSH `match_hostname`: comma list, `!` negation wins, case-insensitive. */
export function hostMatches(name: string, hosts: string): boolean {
  if (hosts.startsWith('|')) return matchHashedHost(name, hosts)
  const lower = name.toLowerCase()
  let positive = false
  for (const raw of hosts.split(',')) {
    const negated = raw.startsWith('!')
    const pattern = (negated ? raw.slice(1) : raw).toLowerCase()
    if (!pattern) continue
    if (matchPattern(lower, pattern)) {
      if (negated) return false
      positive = true
    }
  }
  return positive
}

export function checkHostKey(entries: KnownHostEntry[], name: string, keyBlob: Buffer): HostKeyVerdict {
  const keyBase64 = keyBlob.toString('base64')
  let firstKnown: KnownHostEntry | null = null
  let match: KnownHostEntry | null = null
  for (const entry of entries) {
    if (!hostMatches(name, entry.hosts)) continue
    if (entry.marker === 'revoked') {
      if (entry.keyBase64 === keyBase64) return { status: 'revoked', line: entry.line }
      continue
    }
    if (!firstKnown) firstKnown = entry
    if (!match && entry.keyBase64 === keyBase64) match = entry
  }
  if (match) return { status: 'match', line: match.line }
  if (firstKnown) return { status: 'changed', line: firstKnown.line }
  return { status: 'unknown' }
}

/** Key types recorded (not revoked) for a host, in file order, without duplicates. */
export function knownKeyTypes(entries: KnownHostEntry[], name: string): string[] {
  const types: string[] = []
  for (const entry of entries) {
    if (entry.marker === 'revoked' || types.includes(entry.keyType)) continue
    if (hostMatches(name, entry.hosts)) types.push(entry.keyType)
  }
  return types
}

/**
 * Orders the client's host key algorithms so that algorithms for already-known key types come
 * first (as OpenSSH does), so a server that still has its recorded key presents that one.
 */
export function orderHostKeyAlgorithms(knownTypes: string[], available: readonly string[]): string[] {
  const preferred: string[] = []
  for (const type of knownTypes) {
    const algos = type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [type]
    for (const algo of algos) {
      if (available.includes(algo) && !preferred.includes(algo)) preferred.push(algo)
    }
  }
  return [...preferred, ...available.filter((algo) => !preferred.includes(algo))]
}

async function readKnownHosts(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

/**
 * Appends `name keytype base64` to known_hosts, creating `~/.ssh` (0700) and the file (0600).
 * With `hashName` the name is written hashed, like OpenSSH with `HashKnownHosts yes`.
 */
export async function appendKnownHost(path: string, name: string, keyBlob: Buffer, hashName = false): Promise<void> {
  const keyType = sshKeyType(keyBlob)
  if (!keyType) throw new Error('Invalid SSH host key blob')
  // The umask can only clear bits, so new files never end up more permissive than this.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const existing = await readKnownHosts(path)
  const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
  const recordedName = hashName ? hashKnownHostName(name) : name
  await appendFile(path, `${prefix}${recordedName} ${keyType} ${keyBlob.toString('base64')}\n`, { mode: 0o600 })
}

export type HostKeyDecision =
  | { accept: true; record: boolean }
  | { accept: false; reason: 'unknown' | 'changed' | 'revoked' }

/** Applies the effective `StrictHostKeyChecking` policy to a verdict (see the header comment). */
export function hostKeyDecision(verdict: HostKeyVerdict, policy: HostKeyPolicy, passwordAuth: boolean): HostKeyDecision {
  switch (verdict.status) {
    case 'match':
      return { accept: true, record: false }
    case 'unknown':
      return policy === 'yes' ? { accept: false, reason: 'unknown' } : { accept: true, record: true }
    default:
      if (policy === 'no' && !passwordAuth) return { accept: true, record: false }
      return { accept: false, reason: verdict.status }
  }
}

export interface HostKeyCheck {
  /** Name as looked up in known_hosts (`host` or `[host]:port`). */
  name: string
  /** File new keys are recorded in (the first `UserKnownHostsFile`). */
  path: string
  /** Host key algorithms to offer, known key types first. */
  serverHostKeyAlgorithms: string[]
  /** Checks the presented key against all known_hosts files. */
  verify(keyBlob: Buffer): HostKeyVerdict
  /** Records the key for this host in `path` (name hashed when `hashNames` was requested). */
  record(keyBlob: Buffer): Promise<void>
}

/**
 * Reads the known_hosts files for a connection. `files` lists every file to look keys up in
 * (user files first, then global ones); new keys go to the first one, like OpenSSH.
 */
export async function prepareHostKeyCheck(
  host: string,
  port: number,
  availableAlgorithms: readonly string[],
  files: string | readonly string[] = defaultKnownHostsPath(),
  options: { hashNames?: boolean } = {}
): Promise<HostKeyCheck> {
  const paths = typeof files === 'string' ? [files] : files.length ? [...files] : [defaultKnownHostsPath()]
  const name = knownHostsName(host, port)
  const entries: KnownHostEntry[] = []
  for (const file of paths) {
    let text = ''
    try {
      text = await readKnownHosts(file)
    } catch (err) {
      // An unreadable additional file (e.g. a global one without permission) only lacks entries,
      // as in OpenSSH; the file new keys are written to must be readable.
      if (file === paths[0]) throw err
    }
    entries.push(...parseKnownHosts(text))
  }
  return {
    name,
    path: paths[0],
    serverHostKeyAlgorithms: orderHostKeyAlgorithms(knownKeyTypes(entries, name), availableAlgorithms),
    verify: (keyBlob) => checkHostKey(entries, name, keyBlob),
    async record(keyBlob) {
      try {
        await appendKnownHost(paths[0], name, keyBlob, options.hashNames === true)
      } catch {
        // Like OpenSSH ("Failed to add the host to the list of known hosts"), a key that
        // cannot be recorded does not block a first connection.
      }
    }
  }
}
