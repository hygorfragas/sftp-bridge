import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  buildCompressCommand,
  buildExtractCheckCommand,
  buildExtractCommand,
  type ExtractCheckPlan,
  parseExtractCheckOutput,
  resolveArchiveName
} from '../src/worker/archive-commands.ts'

test('buildCompressCommand builds safe zip command with POSIX escaping', () => {
  const plan = buildCompressCommand('/var/www/app', ['my folder', "a'b;$(whoami)"], 'backup', 'zip', { nonce: 'n1' })
  assert.equal(plan.outputPath, '/var/www/app/backup.zip')
  assert.ok(plan.command.includes("cd '/var/www/app'"))
  assert.ok(plan.command.includes(`zip -r -q "$sftpb_tmp" -- 'my folder' 'a'\\''b;$(whoami)'`))
  assert.ok(plan.command.includes("sftpb_tmp='.backup.zip.n1.tmp.zip'"), 'zip writes a temp file that ends in .zip')
  assert.ok(plan.command.includes('mv -f -- "$sftpb_tmp" "$sftpb_out"'))
})

test('buildCompressCommand supports tar.gz, preserves the extension and refuses to replace without permission', () => {
  const plan = buildCompressCommand('/root', ['logs'], 'logs.tar.gz', 'tar.gz')
  assert.equal(plan.outputPath, '/root/logs.tar.gz')
  assert.ok(plan.command.includes(`tar -czf "$sftpb_tmp" -- 'logs'`))
  assert.ok(plan.command.includes('already exists'), 'without replace, an existing target stops the command')
  const replace = buildCompressCommand('/root', ['logs'], 'logs.tar.gz', 'tar.gz', { replace: true })
  assert.ok(!replace.command.includes('already exists'))
})

test('buildCompressCommand rejects traversal names and an archive that equals one of its inputs', () => {
  assert.throws(() => buildCompressCommand('/root', ['../etc'], 'bad', 'zip'))
  assert.throws(() => buildCompressCommand('/root', ['a/b'], 'bad', 'zip'))
  assert.throws(() => resolveArchiveName('/root', ['x.tar.gz'], 'x.tar.gz', 'tar.gz'), /would replace one of the items/)
  assert.throws(() => resolveArchiveName('/root', ['x.tar.gz'], 'x', 'tar.gz'), /would replace one of the items/)
  assert.throws(() => resolveArchiveName('/root', ['x.zip'], 'x', 'zip'), /would replace one of the items/)
  assert.equal(resolveArchiveName('/root', ['x.tar.gz'], 'x', 'zip').finalName, 'x.zip')
})

test('buildExtractCommand picks the keep/overwrite flag per tool and keeps the subfolder option', () => {
  const zipKeep = buildExtractCommand('/tmp/release.zip', '/tmp', true)
  assert.equal(zipKeep.archiveType, 'zip')
  assert.equal(zipKeep.destinationDir, '/tmp/release')
  assert.ok(zipKeep.command.includes("mkdir -p '/tmp/release'"))
  assert.ok(zipKeep.command.includes("unzip -n -q '/tmp/release.zip' -d '/tmp/release'"), 'keep is the default')
  const zipOver = buildExtractCommand('/tmp/release.zip', '/tmp', true, { mode: 'overwrite' })
  assert.ok(zipOver.command.includes("unzip -o -q '/tmp/release.zip' -d '/tmp/release'"))
  assert.equal(buildExtractCommand('/tmp/release.zip', '/tmp', true, { subfolderName: 'release-2' }).destinationDir, '/tmp/release-2')
  assert.throws(() => buildExtractCommand('/tmp/release.zip', '/tmp', true, { subfolderName: '..' }))

  const tgzOver = buildExtractCommand('/data/site.tar.gz', '/data', false, { mode: 'overwrite' })
  assert.equal(tgzOver.archiveType, 'tar.gz')
  assert.equal(tgzOver.destinationDir, '/data')
  assert.ok(tgzOver.command.includes("tar -xzf '/data/site.tar.gz' -C '/data'"))
  const tgzKeep = buildExtractCommand('/data/site.tar.gz', '/data', false, { mode: 'keep' })
  assert.ok(tgzKeep.command.includes('sftpb_keep=--skip-old-files'), 'GNU tar skips silently')
  assert.ok(tgzKeep.command.includes('sftpb_keep=-k'), 'bsdtar/busybox use -k')
  assert.ok(tgzKeep.command.includes(`tar "$sftpb_keep" -xzf '/data/site.tar.gz' -C '/data'`))
  assert.ok(buildExtractCommand('/d/a.tar.bz2', '/d', false, { mode: 'keep' }).command.includes('-xjf'))
  assert.ok(buildExtractCommand('/d/a.tar.xz', '/d', false, { mode: 'keep' }).command.includes('-xJf'))

  assert.ok(buildExtractCommand('/d/a.7z', '/d', false, { mode: 'keep' }).command.includes("7z x -aos -y '/d/a.7z' -o'/d'"))
  assert.ok(buildExtractCommand('/d/a.7z', '/d', false, { mode: 'overwrite' }).command.includes("7z x -y '/d/a.7z' -o'/d'"))
  const rarKeep = buildExtractCommand('/d/a.rar', '/d', false, { mode: 'keep' }).command
  assert.ok(rarKeep.includes("unrar x -o- '/d/a.rar' '/d'/") && rarKeep.includes('7z x -aos -y'))
  const rarOver = buildExtractCommand('/d/a.rar', '/d', false, { mode: 'overwrite' }).command
  assert.ok(rarOver.includes("unrar x -o+ '/d/a.rar' '/d'/") && rarOver.includes('7z x -y'))

  const gzPlan = buildExtractCommand('/data/dump.sql.gz', '/data', false, { mode: 'overwrite', nonce: 'n2' })
  assert.equal(gzPlan.archiveType, 'gz')
  assert.ok(!gzPlan.command.includes("> '/data/dump.sql'"), 'never redirect straight into the target')
  assert.ok(gzPlan.command.includes(`gzip -dc '/data/dump.sql.gz' > "$sftpb_tmp"`))
  assert.ok(gzPlan.command.includes("sftpb_tmp='/data/.dump.sql.n2.part'"))
})

/** Runs a check command with /bin/sh, optionally with a different PATH. */
function runCheck(plan: ExtractCheckPlan, path?: string) {
  const stdout = execFileSync('/bin/sh', ['-c', plan.command], {
    encoding: 'utf8',
    env: path ? { ...process.env, PATH: path } : process.env
  })
  return parseExtractCheckOutput(stdout, plan)
}

/** `7z l -slt` output as printed by 7-Zip 23.01 (the block before "----------" describes the archive). */
const SEVEN_ZIP_SLT = `
7-Zip 23.01 (x64) : Copyright (c) 1999-2023 Igor Pavlov : 2023-06-20
 64-bit locale=C.UTF-8 Threads:16 OPEN_MAX:1048576

Scanning the drive for archives:
1 file, 209 bytes (1 KiB)

Listing archive: a.7z

--
Path = a.7z
Type = 7z
Physical Size = 209
Headers Size = 190
Method = LZMA2:12
Solid = +
Blocks = 1

----------
Path = pkg
Size = 0
Packed Size = 0
Modified = 2026-12-03 16:15:50.6996890
Attributes = D drwxrwxr-x
CRC =
Encrypted = -
Method =
Block =

Path = pkg/keep.txt
Size = 9
Packed Size = 19
Modified = 2026-12-03 16:15:50.6996890
Attributes = A -rw-rw-r--
CRC = 68B368E1
Encrypted = -
Method = LZMA2:12
Block = 0

Path = pkg/sub/fresh.txt
Size = 6
Packed Size =
Modified = 2026-12-03 16:15:50.6996890
Attributes = A -rw-rw-r--
CRC = FBC327C2
Encrypted = -
Method = LZMA2:12
Block = 0
`

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-bridge-archive-cmd-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function linkTools(binDir: string, tools: string[]): Promise<void> {
  await mkdir(binDir, { recursive: true })
  for (const tool of tools) {
    const real = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
    await symlink(real, join(binDir, tool))
  }
}

/** Writes an executable stub that prints `output` and exits with `rc`. */
async function writeStub(binDir: string, name: string, output: string, rc = 0): Promise<void> {
  await mkdir(binDir, { recursive: true })
  await writeFile(join(binDir, `${name}.out`), output)
  const script = `#!/bin/sh\ncat '${join(binDir, `${name}.out`)}'\nexit ${rc}\n`
  await writeFile(join(binDir, name), script)
  await chmod(join(binDir, name), 0o755)
}

test('extract check parses 7z -slt and unrar lb listings (header block skipped) and reports failures', async () => {
  await withTempDir(async (dir) => {
    const bin = join(dir, 'bin')
    const work = join(dir, 'work')
    await mkdir(join(work, 'pkg'), { recursive: true })
    await writeFile(join(work, 'a.7z'), 'x') // named in the header block: must not count as an entry
    await writeFile(join(work, 'a.rar'), 'x')
    await writeFile(join(work, 'pkg', 'keep.txt'), 'local')
    // PATH holds only the stubs and the tools the script itself needs, so installed archivers cannot interfere.
    await linkTools(bin, ['head', 'sed', 'cat'])
    const path = bin

    await writeStub(bin, '7z', SEVEN_ZIP_SLT)
    const seven = runCheck(buildExtractCheckCommand(join(work, 'a.7z'), work, false), path)
    assert.equal(seven.checked, true)
    assert.equal(seven.entriesChecked, 3)
    assert.deepEqual(seven.conflicts, ['pkg/keep.txt'])

    // rar without unrar falls back to 7z, as the extraction does
    const rarVia7z = runCheck(buildExtractCheckCommand(join(work, 'a.rar'), work, false), path)
    assert.deepEqual(rarVia7z.conflicts, ['pkg/keep.txt'])

    await writeStub(bin, 'unrar', 'pkg\npkg/keep.txt\npkg/sub/fresh.txt\n')
    const rar = runCheck(buildExtractCheckCommand(join(work, 'a.rar'), work, false), path)
    assert.equal(rar.checked, true)
    assert.equal(rar.entriesChecked, 3)
    assert.deepEqual(rar.conflicts, ['pkg/keep.txt'])

    await writeStub(bin, '7z', SEVEN_ZIP_SLT.split('----------')[0], 2)
    const broken = runCheck(buildExtractCheckCommand(join(work, 'a.7z'), work, false), path)
    assert.equal(broken.checked, false)
    assert.equal(broken.uncheckedReason, 'listFailed')
  })
})

test('extract check: missing tool, unreadable archive, entry cap, conflict cap and a new target folder', async () => {
  await withTempDir(async (dir) => {
    const src = join(dir, 'src')
    const work = join(dir, 'work')
    await mkdir(src, { recursive: true })
    await mkdir(work, { recursive: true })
    const names = Array.from({ length: 205 }, (_, i) => `f${i}.txt`)
    for (const n of names) {
      await writeFile(join(src, n), 'archived')
      await writeFile(join(work, n), 'local')
    }
    execFileSync('tar', ['-cf', join(work, 'many.tar'), ...names], { cwd: src })
    execFileSync('zip', ['-q', join(work, 'many.zip'), ...names], { cwd: src })

    const all = runCheck(buildExtractCheckCommand(join(work, 'many.tar'), work, false))
    assert.equal(all.checked, true)
    assert.equal(all.conflictCount, 205)
    assert.equal(all.conflicts.length, 200, 'names are capped')
    assert.equal(all.truncated, false)

    const capped = runCheck(buildExtractCheckCommand(join(work, 'many.tar'), work, false, { maxEntries: 3 }))
    assert.equal(capped.checked, true)
    assert.equal(capped.truncated, true)
    assert.equal(capped.entriesChecked, 3)
    assert.equal(capped.conflictCount, 3)

    // Only the tools the script itself needs: no unzip, no python3.
    const bin = join(dir, 'minimal-bin')
    await linkTools(bin, ['head', 'sed'])
    const noTool = runCheck(buildExtractCheckCommand(join(work, 'many.zip'), work, false), bin)
    assert.equal(noTool.checked, false)
    assert.equal(noTool.uncheckedReason, 'toolMissing')

    await writeFile(join(work, 'broken.zip'), 'not a zip')
    const broken = runCheck(buildExtractCheckCommand(join(work, 'broken.zip'), work, false))
    assert.equal(broken.checked, false)
    assert.equal(broken.uncheckedReason, 'listFailed')

    const fresh = runCheck(buildExtractCheckCommand(join(work, 'many.zip'), work, true))
    assert.equal(fresh.checked, true)
    assert.equal(fresh.targetDir, join(work, 'many'))
    assert.equal(fresh.conflictCount, 0)
    assert.equal(fresh.suggestedSubfolder, 'many')
  })
})

test('zip without unzip: python3 lists the archive and "keep" leaves existing files alone', async () => {
  await withTempDir(async (dir) => {
    const src = join(dir, 'src')
    const work = join(dir, 'work')
    await mkdir(join(src, 'pkg'), { recursive: true })
    await mkdir(join(work, 'pkg'), { recursive: true })
    await writeFile(join(src, 'pkg', 'keep.txt'), 'archived')
    await writeFile(join(src, 'pkg', 'new.txt'), 'new')
    await writeFile(join(work, 'pkg', 'keep.txt'), 'local')
    execFileSync('zip', ['-q', '-r', join(work, 'a.zip'), 'pkg'], { cwd: src })
    const bin = join(dir, 'bin')
    await linkTools(bin, ['head', 'sed', 'mkdir', 'python3'])
    const env = { ...process.env, PATH: bin }

    const check = runCheck(buildExtractCheckCommand(join(work, 'a.zip'), work, false), bin)
    assert.equal(check.checked, true)
    assert.deepEqual(check.conflicts, ['pkg/keep.txt'])

    execFileSync('/bin/sh', ['-c', buildExtractCommand(join(work, 'a.zip'), work, false, { mode: 'keep' }).command], { env })
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'local')
    assert.equal(await readFile(join(work, 'pkg', 'new.txt'), 'utf8'), 'new')
    execFileSync('/bin/sh', ['-c', buildExtractCommand(join(work, 'a.zip'), work, false, { mode: 'overwrite' }).command], { env })
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'archived')
  })
})
