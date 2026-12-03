import './helpers/isolated-home.ts'
import { generateKeyPairSync } from 'node:crypto'
import { chmod, lstat, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Server as Ssh2ServerType } from 'ssh2'
import '../src/protocol.ts'
import * as workerMod from '../dist/worker.mjs'
import {
  editEditorBuffer,
  isEditorBufferDirty,
  loadEditorBuffer,
  markEditorBufferSaved,
  syncEditorBuffer
} from '../src/panel/editor-buffer.ts'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server } = require('ssh2') as { Server: typeof Ssh2ServerType }
const { STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js') as { STATUS_CODE: Record<string, number> }

const CRLF_TEXT = 'first line\r\nsecond line\r\n'
const LATIN1_BYTES = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a]) // "café naïve\n" in Latin-1
const BOM = Buffer.from([0xef, 0xbb, 0xbf])

/** What a browser textarea hands back: every CRLF / CR becomes LF. */
const asTextareaValue = (text: string) => text.replace(/\r\n?/g, '\n')

function workerHost() {
  return mockHost({
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
}

/** Runs `fn` with a fresh worker and a temp folder; both are cleaned up even when `fn` throws. */
async function withLocal(
  fn: (ctx: { worker: Awaited<ReturnType<typeof mountWorker>>; dir: string }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-editor-'))
  try {
    const worker = await mountWorker(workerMod, { host: workerHost() })
    try {
      await fn({ worker, dir })
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------
// Panel: typing during a save

test('editor buffer: text typed while a save runs survives the save and stays dirty', () => {
  const payload = { content: 'a' }
  let buf = loadEditorBuffer(payload)
  buf = editEditorBuffer(buf, 'ab')
  const saving = buf.content // Ctrl+S: the save starts with "ab"
  buf = editEditorBuffer(buf, 'abc') // typed while the save is on the wire
  buf = markEditorBufferSaved(buf, payload, saving)
  // The parent re-renders with the very same payload after the save: nothing may reload.
  buf = syncEditorBuffer(buf, payload)
  assert.equal(buf.content, 'abc')
  assert.equal(buf.saved, 'ab')
  assert.equal(isEditorBufferDirty(buf), true)

  buf = markEditorBufferSaved(buf, payload, 'abc')
  assert.equal(isEditorBufferDirty(buf), false)
})

test('editor buffer: only a new load replaces the text, and a late save cannot mark it saved', () => {
  const first = { content: 'old' }
  let buf = editEditorBuffer(loadEditorBuffer(first), 'old+typed')
  const reloaded = { content: 'from disk' }
  buf = syncEditorBuffer(buf, reloaded)
  assert.equal(buf.content, 'from disk')
  assert.equal(isEditorBufferDirty(buf), false)
  buf = editEditorBuffer(buf, 'from disk!')
  // A save started before the reload finishes now: it must not touch the new buffer.
  buf = markEditorBufferSaved(buf, first, 'old+typed')
  assert.equal(buf.saved, 'from disk')
  assert.equal(isEditorBufferDirty(buf), true)
})

// ---------------------------------------------------------------------------------------------
// Local files

test('local editor: CRLF file keeps CRLF (and its BOM) after an edit', async () => {
  await withLocal(async ({ worker, dir }) => {
    const file = join(dir, 'win.txt')
    await writeFile(file, Buffer.concat([BOM, Buffer.from(CRLF_TEXT)]))
    const doc = await worker.request('editor.read', { side: 'local', path: file })
    const edited = `${asTextareaValue(doc.content)}third line\n`
    await worker.request('editor.write', { side: 'local', path: file, content: edited, lineEnding: doc.lineEnding })
    const bytes = await readFile(file)
    assert.deepEqual(bytes, Buffer.concat([BOM, Buffer.from(`${CRLF_TEXT}third line\r\n`)]))
    assert.equal(doc.lineEnding, 'crlf')
  })
})

test('local editor: a Latin-1 file opens read-only instead of being saved back as U+FFFD', async () => {
  await withLocal(async ({ worker, dir }) => {
    const latin = join(dir, 'latin1.txt')
    const utf8 = join(dir, 'utf8.txt')
    await writeFile(latin, LATIN1_BYTES)
    await writeFile(utf8, 'café naïve\n')
    const latinDoc = await worker.request('editor.read', { side: 'local', path: latin })
    assert.equal(latinDoc.readonly, true)
    const utf8Doc = await worker.request('editor.read', { side: 'local', path: utf8 })
    assert.equal(utf8Doc.readonly, undefined)
    assert.equal(utf8Doc.content, 'café naïve\n')
    assert.deepEqual(await readFile(latin), LATIN1_BYTES)
  })
})

test('local editor: saving replaces the file atomically, keeps its mode and a symlink stays a link', async () => {
  await withLocal(async ({ worker, dir }) => {
    const file = join(dir, 'script.sh')
    await writeFile(file, 'echo old\n')
    await chmod(file, 0o750)
    const before = await stat(file)

    await worker.request('editor.write', { side: 'local', path: file, content: 'echo new\n', lineEnding: 'lf' })
    const after = await stat(file)
    assert.equal(await readFile(file, 'utf8'), 'echo new\n')
    // A new inode means the content arrived by rename, so the old file was never truncated.
    assert.notEqual(after.ino, before.ino)
    assert.equal(after.mode & 0o7777, 0o750)

    const link = join(dir, 'link.sh')
    await symlink(file, link)
    await worker.request('editor.write', { side: 'local', path: link, content: 'echo via link\n', lineEnding: 'lf' })
    assert.ok((await lstat(link)).isSymbolicLink())
    assert.equal(await realpath(link), await realpath(file))
    assert.equal(await readFile(file, 'utf8'), 'echo via link\n')
    assert.equal((await stat(file)).mode & 0o7777, 0o750)

    assert.deepEqual((await readdir(dir)).sort(), ['link.sh', 'script.sh'])
  })
})

// ---------------------------------------------------------------------------------------------
// Remote files over a real in-process SFTP v3 server

interface MemFile {
  data: Buffer
  mode: number
  mtimeSec: number
}

interface ServerOptions {
  /** Advertise and serve posix-rename@openssh.com, as OpenSSH does. */
  posixRename: boolean
}

/**
 * In-process SSH2 + SFTP v3 server. RENAME refuses to overwrite, as OpenSSH's sftp-server does;
 * OPEN ignores requested attributes (the client must set the mode itself). `failWritesFrom`
 * makes every WRITE at or past that offset fail, like a connection dropping mid-save.
 */
async function startServer(options: ServerOptions) {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const password = 'editor-test-pass'
  const files = new Map<string, MemFile>()
  const dirs = new Set<string>(['/root'])
  const state = { failWritesFrom: Number.POSITIVE_INFINITY, posixRenames: 0 }
  const now = () => Math.floor(Date.now() / 1000)
  const normalize = (p: string) => (!p || p === '.' ? '/root' : p.replace(/\/+$/, '') || '/')
  const dirAttrs = () => ({ mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: now() })
  const fileAttrs = (f: MemFile) => ({ mode: f.mode, size: f.data.length, uid: 0, gid: 0, atime: f.mtimeSec, mtime: f.mtimeSec })

  const server = new Ssh2Server({ hostKeys: [privateKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === password) ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          if (options.posixRename) advertiseExtension(sftp, 'posix-rename@openssh.com', '1')
          const handles = new Map<string, { kind: 'dir' | 'file'; path: string; readOnce?: boolean }>()
          let nextH = 1
          const ok = (id: number) => sftp.status(id, STATUS_CODE.OK)
          const fail = (id: number, code = STATUS_CODE.NO_SUCH_FILE) => sftp.status(id, code)

          sftp.on('REALPATH', (id, path) => {
            const p = normalize(path)
            sftp.name(id, [{ filename: p, longname: p, attrs: dirAttrs() }])
          })
          const statHandler = (id: number, path: string) => {
            const p = normalize(path)
            if (dirs.has(p)) return sftp.attrs(id, dirAttrs())
            const f = files.get(p)
            if (!f) return fail(id)
            sftp.attrs(id, fileAttrs(f))
          }
          sftp.on('STAT', statHandler)
          sftp.on('LSTAT', statHandler)
          sftp.on('OPENDIR', (id, path) => {
            const p = normalize(path)
            if (!dirs.has(p)) return fail(id)
            const h = Buffer.from(`d${nextH++}`)
            handles.set(h.toString(), { kind: 'dir', path: p })
            sftp.handle(id, h)
          })
          sftp.on('READDIR', (id, handle) => {
            const entry = handles.get(handle.toString())
            if (!entry || entry.readOnce) return sftp.status(id, STATUS_CODE.EOF)
            entry.readOnce = true
            const prefix = `${entry.path}/`
            const items = [...files]
              .filter(([fp]) => fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/'))
              .map(([fp, f]) => ({ filename: fp.slice(prefix.length), longname: fp.slice(prefix.length), attrs: fileAttrs(f) }))
            sftp.name(id, items)
          })
          sftp.on('OPEN', (id, filename, flags) => {
            const p = normalize(filename)
            const exists = files.has(p)
            if (exists && flags & 0x20) return fail(id, STATUS_CODE.FAILURE) // EXCL
            if (!exists) {
              if (!(flags & 0x08)) return fail(id)
              files.set(p, { data: Buffer.alloc(0), mode: 0o100644, mtimeSec: now() })
            } else if (flags & 0x02 && flags & 0x10) {
              files.get(p)!.data = Buffer.alloc(0) // TRUNC
            }
            const h = Buffer.from(`f${nextH++}`)
            handles.set(h.toString(), { kind: 'file', path: p })
            sftp.handle(id, h)
          })
          sftp.on('READ', (id, handle, offset, length) => {
            const entry = handles.get(handle.toString())
            const f = entry && files.get(entry.path)
            if (!f || offset >= f.data.length) return sftp.status(id, STATUS_CODE.EOF)
            sftp.data(id, f.data.subarray(offset, Math.min(f.data.length, offset + length)))
          })
          sftp.on('WRITE', (id, handle, offset, data) => {
            const entry = handles.get(handle.toString())
            const f = entry && files.get(entry.path)
            if (!f) return fail(id, STATUS_CODE.FAILURE)
            if (offset >= state.failWritesFrom) return fail(id, STATUS_CODE.CONNECTION_LOST ?? STATUS_CODE.FAILURE)
            const needed = offset + data.length
            const next = needed > f.data.length ? Buffer.concat([f.data, Buffer.alloc(needed - f.data.length)]) : Buffer.from(f.data)
            data.copy(next, offset)
            f.data = next
            f.mtimeSec = now()
            ok(id)
          })
          sftp.on('CLOSE', (id, handle) => {
            handles.delete(handle.toString())
            ok(id)
          })
          sftp.on('REMOVE', (id, path) => {
            if (!files.delete(normalize(path))) return fail(id)
            ok(id)
          })
          sftp.on('RENAME', (id, oldPath, newPath) => {
            const o = normalize(oldPath)
            const n = normalize(newPath)
            const f = files.get(o)
            if (!f || files.has(n)) return fail(id, STATUS_CODE.FAILURE) // no overwrite, like OpenSSH
            files.set(n, f)
            files.delete(o)
            ok(id)
          })
          sftp.on('EXTENDED', (id, name, data) => {
            if (!options.posixRename || name !== 'posix-rename@openssh.com') return fail(id, STATUS_CODE.OP_UNSUPPORTED)
            const oldLen = data.readUInt32BE(0)
            const o = normalize(data.subarray(4, 4 + oldLen).toString('utf8'))
            const newLen = data.readUInt32BE(4 + oldLen)
            const n = normalize(data.subarray(8 + oldLen, 8 + oldLen + newLen).toString('utf8'))
            const f = files.get(o)
            if (!f) return fail(id)
            files.set(n, f)
            files.delete(o)
            state.posixRenames++
            ok(id)
          })
          sftp.on('SETSTAT', (id, path, attrs) => {
            const f = files.get(normalize(path))
            if (!f) return fail(id)
            if (typeof attrs.mode === 'number') f.mode = (f.mode & ~0o7777) | (attrs.mode & 0o7777)
            ok(id)
          })
        })
      })
    })
  })

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  return {
    port: (server.address() as { port: number }).port,
    password,
    files,
    state,
    close: () => new Promise<void>((res) => server.close(() => res()))
  }
}

/** ssh2's server answers INIT with a bare VERSION; append one extension pair to that packet. */
function advertiseExtension(sftp: unknown, name: string, value: string): void {
  const proto = (sftp as { _protocol: { channelData: (id: number, data: Buffer) => void } })._protocol
  const original = proto.channelData
  proto.channelData = function (id: number, data: Buffer) {
    if (data.length === 9 && data[4] === 2 /* SSH_FXP_VERSION */) {
      proto.channelData = original
      const ext = Buffer.concat([lenPrefixed(name), lenPrefixed(value)])
      const packet = Buffer.concat([data.subarray(4), ext])
      const len = Buffer.alloc(4)
      len.writeUInt32BE(packet.length)
      return original.call(this, id, Buffer.concat([len, packet]))
    }
    return original.call(this, id, data)
  }
}

function lenPrefixed(s: string): Buffer {
  const b = Buffer.from(s, 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}

async function withRemote(
  options: ServerOptions,
  fn: (ctx: {
    worker: Awaited<ReturnType<typeof mountWorker>>
    srv: Awaited<ReturnType<typeof startServer>>
  }) => Promise<void>
): Promise<void> {
  const srv = await startServer(options)
  try {
    const worker = await mountWorker(workerMod, { host: workerHost() })
    const saved = await worker.request('hosts.save', {
      name: 'Editor Test Server',
      hostname: '127.0.0.1',
      port: srv.port,
      username: 'tester',
      authMethod: 'password',
      password: srv.password,
      defaultRemotePath: '/root'
    })
    await worker.request('connection.connect', { hostId: saved.host.id })
    try {
      await fn({ worker, srv })
    } finally {
      await worker.request('connection.disconnect', {})
      await worker.deactivate()
    }
  } finally {
    await srv.close()
  }
}

const leftovers = (files: Map<string, MemFile>) => [...files.keys()].filter((p) => p.includes('sftp-bridge'))

test('remote editor: CRLF file keeps CRLF after an edit', async () => {
  await withRemote({ posixRename: true }, async ({ worker, srv }) => {
    srv.files.set('/root/win.txt', { data: Buffer.from(CRLF_TEXT), mode: 0o100644, mtimeSec: 1 })
    const doc = await worker.request('editor.read', { side: 'remote', path: '/root/win.txt' })
    const edited = `${asTextareaValue(doc.content)}third line\n`
    await worker.request('editor.write', { side: 'remote', path: '/root/win.txt', content: edited, lineEnding: doc.lineEnding })
    assert.equal(srv.files.get('/root/win.txt')?.data.toString('utf8'), `${CRLF_TEXT}third line\r\n`)
    assert.equal(doc.lineEnding, 'crlf')
  })
})

test('remote editor: a Latin-1 file opens read-only and stays byte-identical', async () => {
  await withRemote({ posixRename: true }, async ({ worker, srv }) => {
    srv.files.set('/root/latin1.txt', { data: Buffer.from(LATIN1_BYTES), mode: 0o100644, mtimeSec: 1 })
    const doc = await worker.request('editor.read', { side: 'remote', path: '/root/latin1.txt' })
    assert.equal(doc.readonly, true)
    assert.deepEqual(srv.files.get('/root/latin1.txt')?.data, LATIN1_BYTES)
  })
})

test('remote editor: a save that fails midway leaves the original file intact', async () => {
  for (const posixRename of [true, false]) {
    await withRemote({ posixRename }, async ({ worker, srv }) => {
      const original = Buffer.from('precious data\n'.repeat(10_000)) // > one 64 KiB write chunk
      srv.files.set('/root/big.txt', { data: Buffer.from(original), mode: 0o100600, mtimeSec: 1 })
      srv.state.failWritesFrom = 64 * 1024 // the second chunk never arrives
      const next = 'replacement\n'.repeat(10_000)
      await assert.rejects(() =>
        worker.request('editor.write', { side: 'remote', path: '/root/big.txt', content: next, lineEnding: 'lf' })
      )
      // Compare bytes without assert's diff, which takes minutes on 140 KB buffers.
      const after = srv.files.get('/root/big.txt')?.data
      assert.ok(after?.equals(original), `posixRename=${posixRename}: ${after?.length} of ${original.length} bytes left`)
      assert.deepEqual(leftovers(srv.files), [])
    })
  }
})

test('remote editor: a save replaces the file by rename and keeps its permission bits', async () => {
  for (const posixRename of [true, false]) {
    await withRemote({ posixRename }, async ({ worker, srv }) => {
      srv.files.set('/root/run.sh', { data: Buffer.from('echo old\n'), mode: 0o100750, mtimeSec: 1 })
      await worker.request('editor.write', { side: 'remote', path: '/root/run.sh', content: 'echo new\n', lineEnding: 'lf' })
      const f = srv.files.get('/root/run.sh')
      assert.equal(f?.data.toString('utf8'), 'echo new\n')
      assert.equal(f?.mode, 0o100750, `posixRename=${posixRename}`)
      assert.equal(srv.state.posixRenames, posixRename ? 1 : 0)
      assert.deepEqual(leftovers(srv.files), [])
    })
  }
})
