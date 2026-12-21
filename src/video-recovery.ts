import type { CanvasNode } from './canvas-store.js'
import { isVideoTerminalFailure, VideoDownloadError, VideoTaskTerminalError, type VideoTaskState } from './client.js'
import { redactSensitiveUrls } from './image-host.js'
import { LyRouterApiError } from './reference-contract.js'

/** A single, non-waiting Agent query must classify the same terminal states as the poller. */
export function videoTerminalFailure(state: VideoTaskState): VideoTaskTerminalError | undefined {
  if (isVideoTerminalFailure(state.status)) {
    return new VideoTaskTerminalError(state.id, state.status, state.errorMessage)
  }
}

/** A local abort, timeout or network error does not cancel a paid remote task. */
export function videoFailurePatch(
  taskId: string,
  error: unknown,
  knownComplete = false,
  aborted = false,
): Partial<CanvasNode> {
  const terminal = error instanceof VideoTaskTerminalError ||
    (error instanceof LyRouterApiError && (error.status === 404 || error.status === 410))
  const download = knownComplete || error instanceof VideoDownloadError
  return {
    taskId,
    status: 'failed',
    progress: undefined,
    errorCode: terminal ? 'GENERIC' : download ? 'VIDEO_DOWNLOAD_FAILED' : 'VIDEO_POLL_FAILED',
    error: aborted && !terminal
      ? (download ? '已停止本地下载，可重新下载原任务。' : '已停止本地查询，云端任务可能仍在进行。')
      : redactSensitiveUrls(error instanceof Error ? error.message : String(error)),
    pendingHostPlanId: undefined,
    missingHostLocalPaths: undefined,
  }
}

export function canRecoverVideo(node: CanvasNode): boolean {
  return node.kind === 'video' && Boolean(node.taskId) &&
    (node.errorCode === 'VIDEO_DOWNLOAD_FAILED' || node.errorCode === 'VIDEO_POLL_FAILED')
}
