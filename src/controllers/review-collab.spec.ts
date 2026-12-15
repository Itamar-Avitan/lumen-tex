import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createReviewCollabController, matchesProjectEvent } from './review-collab'

test('matchesProjectEvent filters by canonical hostKey, workspaceId, and projectDir', () => {
  const current = { hostKey: 'ssh-cluster-1', workspaceId: 'ws-1', projectDir: '/home/user/paper' }
  assert.equal(matchesProjectEvent(current, { hostKey: 'ssh-cluster-1', workspaceId: 'ws-1', projectDir: '/home/user/paper' }), true)
  assert.equal(matchesProjectEvent(current, { projectDir: '/home/user/paper' }), true)
  assert.equal(matchesProjectEvent(current, { hostKey: 'local', workspaceId: 'ws-1', projectDir: '/home/user/paper' }), false)
  assert.equal(matchesProjectEvent(current, { hostKey: 'ssh-cluster-1', workspaceId: 'ws-2', projectDir: '/home/user/paper' }), false)
  assert.equal(matchesProjectEvent(current, { hostKey: 'ssh-cluster-1', workspaceId: 'ws-1', projectDir: '/other' }), false)
})

test('ReviewCollabController drops cross-host events with identical projectDir', () => {
  let reviews = 0
  let agents = 0
  let results = 0
  const ctrl = createReviewCollabController({
    getTarget: () => ({ hostKey: 'local', workspaceId: 'ws-a', projectDir: '/shared/paper' }),
    onReviewChanged: () => {
      reviews += 1
    },
    onCollabChanged: () => {},
    onAgentEdited: () => {
      agents += 1
    },
    onResultsChanged: () => {
      results += 1
    }
  })

  ctrl.handleReviewChanged({ hostKey: 'ssh-b', workspaceId: 'ws-a', projectDir: '/shared/paper' })
  ctrl.handleAgentEdited({
    hostKey: 'local',
    workspaceId: 'ws-other',
    projectDir: '/shared/paper',
    file: 'main.tex',
    rel: 'main.tex',
    agent: 'Claude',
    at: 1
  })
  ctrl.handleResultsChanged({ hostKey: 'local', workspaceId: 'ws-a', projectDir: '/different' })
  assert.equal(reviews, 0)
  assert.equal(agents, 0)
  assert.equal(results, 0)

  ctrl.handleReviewChanged({ hostKey: 'local', workspaceId: 'ws-a', projectDir: '/shared/paper' })
  ctrl.handleAgentEdited({
    hostKey: 'local',
    workspaceId: 'ws-a',
    projectDir: '/shared/paper',
    file: 'main.tex',
    rel: 'main.tex',
    agent: 'Claude',
    at: 2
  })
  ctrl.handleResultsChanged({ hostKey: 'local', workspaceId: 'ws-a', projectDir: '/shared/paper' })
  assert.equal(reviews, 1)
  assert.equal(agents, 1)
  assert.equal(results, 1)
  ctrl.dispose()
})
