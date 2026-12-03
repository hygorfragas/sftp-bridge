import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

/**
 * A stand-in for the OpenSSH client: it has no configuration for `ssh -G` (callers then keep their
 * defaults) and fails every connection attempt, after reading the SFTP INIT packet the client writes
 * at once, so that write never hits a closed pipe.
 */
const FAKE_SSH = `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-G" ]; then
    echo "fake ssh: no configuration" >&2
    exit 255
  fi
done
head -c 9 >/dev/null
echo "ssh: connect to host port 22: Connection refused" >&2
exit 255
`

/**
 * Import this first in every test file that connects over SSH. Connecting may ask `ssh -G` for the
 * user's SSH settings and record unknown hosts in ~/.ssh/known_hosts. Pointing HOME at a temp dir is
 * not enough on its own: OpenSSH expands `~` from the passwd entry, not from HOME, so the real
 * `ssh -G` still names the real ~/.ssh files. So HOME points at a temp dir and the stand-in `ssh`
 * comes first on PATH; a test that needs its own fake ssh puts it in front of this one. Tests never
 * read or write the real ~/.ssh (node:test runs each test file in its own process).
 */
const root = await mkdtemp(join(tmpdir(), 'sftp-bridge-test-env-'))
const home = join(root, 'home')
const bin = join(root, 'bin')
await mkdir(home)
await mkdir(bin)
await writeFile(join(bin, 'ssh'), FAKE_SSH)
await chmod(join(bin, 'ssh'), 0o755)
process.env.HOME = home
process.env.PATH = `${bin}:${process.env.PATH ?? ''}`
after(async () => {
  await rm(root, { recursive: true, force: true })
})
