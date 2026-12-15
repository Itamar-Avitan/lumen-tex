// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

/**
 * Canonical project-scoped notification filtering and review/collab coordination for Lumen TeX.
 */
import type { CollabStatus } from '../protocol'

export interface ProjectEventTarget {
  hostKey?: string | null
  workspaceId?: string | null
  projectDir: string
}

export interface ProjectScopedEvent {
  hostKey?: string
  workspaceId?: string | null
  projectDir?: string
}

/**
 * Returns true iff `event` belongs to `current` by canonical `(hostKey, workspaceId, projectDir)` identity.
 * When `current.projectDir` is empty (before attach completes), events pass unless `hostKey`/`workspaceId`
 * explicitly conflicts with a known active target.
 */
export function matchesProjectEvent(
  current: ProjectEventTarget,
  event: ProjectScopedEvent | null | undefined
): boolean {
  if (!event) return false
  if (current.projectDir && event.projectDir && event.projectDir !== current.projectDir) {
    return false
  }
  if (
    event.hostKey !== undefined &&
    current.hostKey !== undefined &&
    current.hostKey !== null &&
    event.hostKey !== current.hostKey
  ) {
    return false
  }
  if (
    event.workspaceId !== undefined &&
    current.workspaceId !== undefined &&
    (event.workspaceId ?? '') !== (current.workspaceId ?? '')
  ) {
    return false
  }
  if (!current.projectDir && !event.projectDir) return true
  return !current.projectDir || event.projectDir === current.projectDir
}

export interface ReviewChangedEvent extends ProjectScopedEvent {
  projectDir: string
}

export interface AgentEditedEvent extends ProjectScopedEvent {
  projectDir: string
  file: string
  rel: string
  agent: string
  terminalId?: string
  at: number
}

export interface ResultsChangedEvent extends ProjectScopedEvent {
  projectDir: string
}

export interface ReviewCollabDeps {
  getTarget: () => ProjectEventTarget
  onReviewChanged: (ev: ReviewChangedEvent) => void | Promise<void>
  onCollabChanged: (status: CollabStatus) => void
  onAgentEdited: (ev: AgentEditedEvent) => void
  onResultsChanged: (ev: ResultsChangedEvent) => void | Promise<void>
}

export interface ReviewCollabController {
  handleReviewChanged(ev: ReviewChangedEvent): void
  handleCollabChanged(status: CollabStatus): void
  handleAgentEdited(ev: AgentEditedEvent): void
  handleResultsChanged(ev: ResultsChangedEvent): void
  dispose(): void
}

export function createReviewCollabController(deps: ReviewCollabDeps): ReviewCollabController {
  let disposed = false

  return {
    handleReviewChanged(ev) {
      if (disposed) return
      if (!matchesProjectEvent(deps.getTarget(), ev)) return
      void deps.onReviewChanged(ev)
    },

    handleCollabChanged(status) {
      if (disposed) return
      if (!matchesProjectEvent(deps.getTarget(), status)) return
      deps.onCollabChanged(status)
    },

    handleAgentEdited(ev) {
      if (disposed) return
      if (!matchesProjectEvent(deps.getTarget(), ev)) return
      deps.onAgentEdited(ev)
    },

    handleResultsChanged(ev) {
      if (disposed) return
      if (!matchesProjectEvent(deps.getTarget(), ev)) return
      void deps.onResultsChanged(ev)
    },

    dispose() {
      disposed = true
    }
  }
}
