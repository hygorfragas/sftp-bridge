import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

/**
 * Import this first in every test file that connects over SSH. Connecting may read the user's SSH
 * configuration and record unknown hosts in ~/.ssh/known_hosts: HOME points at a temp dir, so tests
 * never read or write the real ~/.ssh (node:test runs each test file in its own process).
 */
const home = await mkdtemp(join(tmpdir(), 'sftp-bridge-test-home-'))
process.env.HOME = home
after(async () => {
  await rm(home, { recursive: true, force: true })
})
