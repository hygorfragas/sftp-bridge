import { formatBytes, formatEta, formatSpeed } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import type { TransferItem, TransferPriority, TransferSnapshot } from '../../shared/types.ts'
import { Icon } from './Icons.tsx'

export interface TransferPanelProps {
  snapshot: TransferSnapshot
  onAction: (
    action: 'pause' | 'resume' | 'cancel' | 'retry' | 'remove' | 'pauseAll' | 'resumeAll' | 'clearCompleted',
    transferId?: string
  ) => void
  onSetPriority: (transferId: string, priority: TransferPriority) => void
  onReorder: (transferId: string, move: 'top' | 'up' | 'down' | 'bottom') => void
}

function statusLabel(status: TransferItem['status']): string {
  switch (status) {
    case 'running':
      return t('panes.transfer.status.running')
    case 'queued':
      return t('panes.transfer.status.queued')
    case 'paused':
      return t('panes.transfer.status.paused')
    case 'completed':
      return t('panes.transfer.status.completed')
    case 'error':
      return t('panes.transfer.status.error')
    case 'cancelled':
      return t('panes.transfer.status.cancelled')
  }
}

/** Renders a translated count message with its number in bold, e.g. "<strong>3</strong> active". */
function boldCount(text: string, count: number) {
  const n = String(count)
  const i = text.indexOf(n)
  if (i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <strong>{n}</strong>
      {text.slice(i + n.length)}
    </>
  )
}

export function TransferPanel({ snapshot, onAction, onSetPriority, onReorder }: TransferPanelProps) {
  const hasRunningOrQueued = snapshot.activeCount + snapshot.queuedCount > 0
  const hasPaused = snapshot.pausedCount > 0
  const hasCompleted = snapshot.items.some((i) => i.status === 'completed' || i.status === 'cancelled')

  return (
    <div class="transfer-panel">
      <div class="transfer-toolbar">
        <div class="transfer-toolbar-row">
          <div class="transfer-stats">
            <span>
              {boldCount(t('panes.transfer.count.active', { count: snapshot.activeCount }), snapshot.activeCount)}
            </span>
            <span>·</span>
            <span>
              {boldCount(t('panes.transfer.count.queued', { count: snapshot.queuedCount }), snapshot.queuedCount)}
            </span>
            {snapshot.pausedCount > 0 && (
              <>
                <span>·</span>
                <span>
                  {boldCount(t('panes.transfer.count.paused', { count: snapshot.pausedCount }), snapshot.pausedCount)}
                </span>
              </>
            )}
          </div>
        </div>

        <div class="tx-btn-group">
          <button
            class="btn xs"
            disabled={!hasRunningOrQueued}
            onClick={() => onAction('pauseAll')}
            title={t('panes.transfer.pauseAllTitle')}
          >
            <Icon name="pause" size={11} /> {t('panes.transfer.pause')}
          </button>
          <button
            class="btn xs"
            disabled={!hasPaused}
            onClick={() => onAction('resumeAll')}
            title={t('panes.transfer.resumeAllTitle')}
          >
            <Icon name="play" size={11} /> {t('panes.transfer.resume')}
          </button>
          <button
            class="btn xs ghost"
            disabled={!hasCompleted}
            onClick={() => onAction('clearCompleted')}
            title={t('panes.transfer.clearCompletedTitle')}
          >
            {t('panes.common.clear')}
          </button>
        </div>
      </div>

      {snapshot.items.length === 0 ? (
        <div class="empty-state">
          <Icon name="sync" size={24} />
          <h3>{t('panes.transfer.emptyTitle')}</h3>
          <p>{t('panes.transfer.emptyHint')}</p>
        </div>
      ) : (
        <div class="transfer-list">
          {snapshot.items.map((item) => {
            const pct =
              item.status === 'completed'
                ? 100
                : item.totalBytes > 0
                  ? Math.min(100, Math.round((item.bytesTransferred / item.totalBytes) * 100))
                  : 0
            const isQueueable = item.status === 'queued' || item.status === 'paused'
            const canPause = item.status === 'running' || item.status === 'queued'
            const canResume = item.status === 'paused' || item.status === 'error' || item.status === 'cancelled'
            const canStop = item.status === 'running' || item.status === 'queued' || item.status === 'paused'

            return (
              <div key={item.id} class="tx-card">
                <div class="tx-top">
                  <div class="tx-name-wrap">
                    <span
                      class={`tx-dir ${item.direction}`}
                      title={
                        item.direction === 'remote-to-remote'
                          ? t('panes.transfer.direction.remoteToRemote')
                          : item.direction === 'upload'
                            ? t('panes.transfer.direction.upload')
                            : t('panes.transfer.direction.download')
                      }
                    >
                      {item.direction === 'remote-to-remote' ? '⇄' : item.direction === 'upload' ? '↑' : '↓'}
                    </span>
                    <span class="tx-name" title={item.name}>
                      {item.name}
                    </span>
                  </div>
                  <span class={`pill ${item.status}`}>{statusLabel(item.status)}</span>
                </div>

                <div class="tx-paths" title={`${item.sourcePath} → ${item.targetPath}`}>
                  {item.direction === 'remote-to-remote'
                    ? `${item.sourceHostName || t('panes.transfer.remoteA')}:${item.sourcePath} → ${item.targetHostName || t('panes.transfer.remoteB')}:${item.targetPath}`
                    : `${item.hostName} · ${item.sourcePath} → ${item.targetPath}`}
                </div>

                <div class="tx-progress-track">
                  <div class={`tx-progress-fill ${item.status}`} style={{ width: `${pct}%` }} />
                </div>

                <div class="tx-meta">
                  <span>
                    {pct}% · {formatBytes(item.bytesTransferred)}
                    {item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : ''}
                    {item.isDirectory && item.filesTotal > 0
                      ? ` ${t('panes.transfer.fileProgress', { done: item.filesCompleted, count: item.filesTotal })}`
                      : ''}
                  </span>
                  <span>
                    {item.status === 'running'
                      ? t('panes.transfer.speedEta', {
                          speed: formatSpeed(item.speedBps),
                          eta: formatEta(item.etaSeconds)
                        })
                      : item.status === 'paused'
                        ? t('panes.transfer.pausedHint')
                        : ''}
                  </span>
                </div>

                {item.error && (
                  <div style={{ color: 'var(--danger)', fontSize: '11px', wordBreak: 'break-word' }}>
                    {item.error}
                  </div>
                )}

                <div class="tx-controls">
                  <div class="tx-btn-group">
                    {canPause && (
                      <button
                        class="btn xs"
                        title={t('panes.transfer.pauseTitle')}
                        onClick={() => onAction('pause', item.id)}
                      >
                        <Icon name="pause" size={11} /> {t('panes.transfer.pause')}
                      </button>
                    )}
                    {canResume && (
                      <button
                        class="btn xs primary"
                        title={t('panes.transfer.resumeTitle')}
                        onClick={() => onAction('resume', item.id)}
                      >
                        <Icon name="play" size={11} />{' '}
                        {item.status === 'error' ? t('panes.transfer.retry') : t('panes.transfer.start')}
                      </button>
                    )}
                    {canStop && (
                      <button
                        class="btn xs"
                        title={t('panes.transfer.stopTitle')}
                        onClick={() => onAction('cancel', item.id)}
                      >
                        <Icon name="stop" size={11} /> {t('panes.transfer.stop')}
                      </button>
                    )}
                    {!canStop && (
                      <button
                        class="icon-btn"
                        title={t('panes.transfer.removeTitle')}
                        onClick={() => onAction('remove', item.id)}
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    )}
                  </div>

                  {isQueueable && (
                    <div class="tx-btn-group">
                      <select
                        class="priority-select"
                        title={t('panes.transfer.priorityTitle')}
                        value={item.priority}
                        onChange={(e) =>
                          onSetPriority(item.id, (e.target as HTMLSelectElement).value as TransferPriority)
                        }
                      >
                        <option value="high">{t('panes.transfer.priority.high')}</option>
                        <option value="normal">{t('panes.transfer.priority.normal')}</option>
                        <option value="low">{t('panes.transfer.priority.low')}</option>
                      </select>
                      <button
                        class="icon-btn"
                        title={t('panes.transfer.moveTopTitle')}
                        onClick={() => onReorder(item.id, 'top')}
                      >
                        <Icon name="chevrons-up" size={12} />
                      </button>
                      <button
                        class="icon-btn"
                        title={t('panes.transfer.moveUpTitle')}
                        onClick={() => onReorder(item.id, 'up')}
                      >
                        <Icon name="arrow-up" size={12} />
                      </button>
                      <button
                        class="icon-btn"
                        title={t('panes.transfer.moveDownTitle')}
                        onClick={() => onReorder(item.id, 'down')}
                      >
                        <Icon name="arrow-down" size={12} />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
