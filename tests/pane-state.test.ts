import { assert, test } from 'orca/testing'
import {
  applyPaneListing,
  beginPaneListing,
  EMPTY_PANE,
  failPaneListing,
  paneActionTarget,
  type PaneState,
  switchPaneEndpoint
} from '../src/panel/pane-state.ts'
import type { FileEntry, PaneEndpoint } from '../src/shared/types.ts'

const staging: PaneEndpoint = { kind: 'remote', hostId: 'staging' }
const prod: PaneEndpoint = { kind: 'remote', hostId: 'prod' }
const local: PaneEndpoint = { kind: 'local' }

function entry(path: string): FileEntry {
  return {
    name: path.split('/').pop() || path,
    path,
    isDirectory: false,
    isSymlink: false,
    size: 1,
    mtimeMs: 0,
    mode: 0o100644,
    permissions: '-rw-r--r--',
    isHidden: false,
    isArchive: false,
    archiveType: null,
    isEditableText: true
  }
}

/** A pane that lists /var/www on staging with index.php selected. */
function stagingPane(): PaneState {
  let pane = switchPaneEndpoint({ ...EMPTY_PANE }, staging, '/home/deploy')
  pane = beginPaneListing(pane, staging, 1)
  pane = applyPaneListing(pane, staging, 1, { path: '/var/www', entries: [entry('/var/www/index.php')] })
  return { ...pane, selected: new Set(['/var/www/index.php']) }
}

test('switching the endpoint drops the old listing, path and selection', () => {
  const before = stagingPane()
  assert.deepEqual(paneActionTarget(before), staging)

  const after = switchPaneEndpoint(before, prod, '/home/deploy')
  assert.deepEqual(after.endpoint, prod)
  assert.deepEqual(after.entries, [])
  assert.equal(after.path, '')
  assert.equal(after.selected.size, 0)
  assert.equal(paneActionTarget(after), null, 'no action may target prod with the staging listing')
})

test('a failed listing on the new endpoint leaves nothing of the old one usable', () => {
  let pane = switchPaneEndpoint(stagingPane(), prod, '/home/deploy')
  pane = beginPaneListing(pane, prod, 2)
  pane = failPaneListing(pane, prod, 2, 'Permission denied')
  assert.equal(pane.error, 'Permission denied')
  assert.equal(pane.loading, false)
  assert.deepEqual(pane.entries, [])
  assert.equal(pane.path, '')
  assert.equal(paneActionTarget(pane), null)
})

test('a listing that answers after the pane switched endpoints is ignored', () => {
  let pane = beginPaneListing(stagingPane(), staging, 2) // refresh on staging, slow to answer
  pane = switchPaneEndpoint(pane, prod, '/home/deploy')
  const late = applyPaneListing(pane, staging, 2, { path: '/var/www', entries: [entry('/var/www/old.php')] })
  assert.equal(late, pane, 'the staging answer must not land in the prod pane')
  assert.equal(failPaneListing(pane, staging, 2, 'boom'), pane, 'nor may its error')
})

test('fast switches back and forth keep only the newest listing', () => {
  let pane = switchPaneEndpoint({ ...EMPTY_PANE }, local, '/Users/me')
  pane = switchPaneEndpoint(pane, staging, '/home/deploy')
  pane = beginPaneListing(pane, staging, 1)
  pane = switchPaneEndpoint(pane, prod, '/home/deploy')
  pane = beginPaneListing(pane, prod, 2)
  pane = switchPaneEndpoint(pane, staging, '/home/deploy')
  pane = beginPaneListing(pane, staging, 3)

  // The first staging request answers last-but-one: same host, but not the request the pane waits for.
  pane = applyPaneListing(pane, staging, 1, { path: '/srv/old', entries: [entry('/srv/old/a')] })
  assert.deepEqual(pane.entries, [])
  pane = applyPaneListing(pane, prod, 2, { path: '/var/www', entries: [entry('/var/www/prod.php')] })
  assert.deepEqual(pane.entries, [])
  pane = applyPaneListing(pane, staging, 3, { path: '/var/www', entries: [entry('/var/www/index.php')] })
  assert.deepEqual(
    pane.entries.map((e) => e.path),
    ['/var/www/index.php']
  )
  assert.deepEqual(paneActionTarget(pane), staging)
})

test('selecting the same endpoint again keeps its listing', () => {
  const pane = switchPaneEndpoint(stagingPane(), { kind: 'remote', hostId: 'staging' }, '/home/deploy')
  assert.equal(pane.path, '/var/www')
  assert.equal(pane.entries.length, 1)
  assert.equal(pane.selected.size, 1)
  assert.deepEqual(paneActionTarget(pane), staging)
})

test('a failed navigation on the same endpoint keeps the current listing', () => {
  let pane = beginPaneListing(stagingPane(), staging, 5)
  pane = failPaneListing(pane, staging, 5, 'No such file')
  assert.equal(pane.path, '/var/www')
  assert.equal(pane.entries.length, 1)
  assert.deepEqual(paneActionTarget(pane), staging)
})

test('actions on entries taken from another endpoint are refused', () => {
  const pane = stagingPane()
  assert.deepEqual(paneActionTarget(pane, staging), staging)
  assert.equal(paneActionTarget(pane, prod), null)
  assert.equal(paneActionTarget(pane, null), null)
})
