// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import type { Issue, ProjectData, Requirement } from '../../src/protocol'
import { LocalTransport, type LocalTransportDeps } from './local'
import { SshTransport, type SshTransportDeps } from './ssh'
import {
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  STATIC_REMOTE_CMD,
  findAgentSocket,
  resolveControlPath,
  runSshHelper,
  sshArgs,
  validateSshValue,
  type SshTargetSpec
} from './ssh-connection'
import {
  execOrcaCliRaw,
  extractEndpointHostnames,
  findOrcaCli,
  isWorkspaceInHostMap,
  listAllRemoteWorkspaces,
  orcaCliCandidates,
  parseEnvironmentWorkspaceId,
  parseHostMap,
  parseSshConfig,
  resolveSshTarget,
  runtimeTargetId,
  sshTargetId,
  worktreeSelectorForWorkspace
} from './ssh-resolve'

export type EngineName = 'pdflatex' | 'xelatex' | 'lualatex'

export interface RemoteTarget {
  hostId: string
  path: string
  environmentId?: string
  environmentName?: string
  endpoints?: Array<{ endpoint?: string }>
}

export interface WorkspaceEntry {
  id: string
  kind?: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
  environment?: string | null
  environmentId?: string
  environmentName?: string
  endpoints?: Array<{ endpoint?: string }>
  remote?: RemoteTarget
}

export interface TransportContext {
  workspace: WorkspaceEntry | null
  root: string
  rootDir: string
  projectDir: string
  outDir: string
  overlayDir: string
}

export interface BuildStep {
  tool: string
  code: number
  timedOut?: boolean
  missing?: boolean
  output?: string
}

export interface CompileDocumentParams {
  ctx: TransportContext
  engine: EngineName
  useLatexmk: boolean
  fastPass?: boolean
  draftMode?: boolean
  shellEscape: boolean
  trustProjectLatexmkrc: boolean
  precompilePreamble: boolean
  forceRebuild?: boolean
  knownPdfSha256?: string | null
  hostKey?: string
  overlays: Map<string, string>
  outSetting: string
  signal?: AbortSignal
}

export interface CompileDocumentResult {
  ok: boolean
  produced: boolean
  pdfBytes: Buffer | null
  pdfSha256?: string | null
  pdfUnchanged?: boolean
  buildHash?: string
  pdfSize: number
  pdfMtime: number
  synctexGzBytes: Buffer | null
  inputsDigest: string | null
  logText: string
  issues: Issue[]
  requirements: Requirement[]
  steps: BuildStep[]
  engine: string
  usedLatexmk: boolean
  usedPreamble: boolean
  draftMode?: boolean
  durationMs: number
  logTail: string
}

export interface ForwardHit {
  page: number
  line: number
  boxes: Array<{ x: number; y: number; w: number; h: number }>
}

export interface InverseHit {
  file: string | null
  line: number
}

export interface BuildSynctexState {
  root: string
  rootDir: string
  outDir: string
  overlayDir: string
  synctexGzBytes?: Buffer | null
  synctex?: {
    forward(file: string, line: number): Promise<ForwardHit | null>
    inverse(page: number, x: number, y: number): Promise<InverseHit | null>
  }
}

export type HelperOp =
  | 'ping'
  | 'locate'
  | 'list_tex'
  | 'read_tex'
  | 'stat_inputs'
  | 'resolve_root'
  | 'choose_engine'
  | 'compile'
  | 'invalidate_preamble'
  | 'upload_pdf'
  | 'scan_project'
  | 'list_files'
  | 'read_file'
  | 'read_files'
  | 'write_file'
  | 'create_folder'
  | 'create_file'
  | 'move_entry'
  | 'delete_entry'
  | 'stat_binary'
  | 'read_binary'
  | 'write_binary'
  | 'render_picture'
  | 'git_log'
  | 'git_diff'
  | 'git_latexdiff'
  | 'collab_probe'
  | 'git_sync'
  | 'git_merge_state'
  | 'git_resolve_merge'
  | 'git_working_changes'
  | 'git_commit_files'
  | 'git_ignore_read'
  | 'git_ignore_write'
  | 'git_untrack_paths'
  | 'git_remote_set'
  | 'read_out_bbl'
  | 'git_diff_stat'
  | 'git_show_file'
  | 'git_count_lines_batch'
  | 'git_fetch_commit'
  | 'review_tree_read'
  | 'review_tree_write'
  | 'review_migrate'
  | 'git_info_exclude'
  | 'git_commit_paths'
  | 'gh_exec'
  | 'agent_suggestions_read'
  | 'agent_suggestions_consume'

export interface CompileTransport {
  readonly kind: 'local' | 'ssh'
  detectTools(extraDir: string): Promise<{ tools: Record<string, string | null>; dirs: string[]; tex: Record<string, unknown> }>
  locateTex(
    workspace: WorkspaceEntry,
    query: { sha256: string; bytes: number; text?: string }
  ): Promise<{
    exact: Array<{ file: string }>
    scored: Array<{ file: string; score: number }>
  }>
  listTexFiles(workspace: WorkspaceEntry): Promise<{ files: string[]; dirs: string[] }>
  statAndReadTex(
    workspace: WorkspaceEntry,
    file: string,
    maxBytes: number
  ): Promise<{ size: number; sha256: string; text: string } | null>
  readFiles?(
    workspace: WorkspaceEntry,
    relPaths: string[],
    maxBytes?: number
  ): Promise<Record<string, string | null>>
  statInputs(
    workspace: WorkspaceEntry,
    relPaths: string[]
  ): Promise<Record<string, { size: number; mtimeMs: number } | null>>
  statInputsWithReview?(
    workspace: WorkspaceEntry,
    relPaths: string[],
    opts?: { reviewDigest?: boolean; agentSuggestions?: boolean }
  ): Promise<{
    stats: Record<string, { size: number; mtimeMs: number } | null>
    reviewDigest?: string | null
    agentSuggestions?: Array<{ name: string; rel: string; size: number; mtimeMs: number }>
  }>
  resolveRoot(file: string, workspacePath?: string): Promise<string>
  chooseEngine(root: string, setting: string): Promise<EngineName>
  compileDocument(params: CompileDocumentParams): Promise<CompileDocumentResult>
  uploadPdf?(
    workspace: WorkspaceEntry,
    remoteRelPath: string,
    pdfBytes: Buffer,
    signal?: AbortSignal
  ): Promise<{ size: number }>
  scanProject(build: {
    root: string
    rootDir: string
    outDir: string
    outSetting?: string
    workspace?: WorkspaceEntry | null
    overlays: Map<string, string>
  }): Promise<ProjectData>
  synctexForward(build: BuildSynctexState, file: string, line: number): Promise<ForwardHit | null>
  synctexInverse(build: BuildSynctexState, page: number, x: number, y: number): Promise<InverseHit | null>
  execHelper?<T = unknown>(
    op: HelperOp,
    payload: Record<string, unknown>,
    opts?: { signal?: AbortSignal; timeoutMs?: number; workspace?: WorkspaceEntry | null }
  ): Promise<T>
  dispose?(): void
}

export function createTransport(
  workspace: WorkspaceEntry | null,
  settings: Record<string, unknown> = {},
  deps: LocalTransportDeps & SshTransportDeps = {}
): CompileTransport {
  const hostId = workspace?.hostId ?? null
  if (!workspace || !hostId || hostId === 'local') {
    return new LocalTransport({
      extraTexBinDir: String(settings?.texBinDir ?? deps.extraTexBinDir ?? ''),
      ...deps
    })
  }
  const isRemoteHost = hostId.startsWith('ssh:') || hostId.startsWith('runtime:')
  if (!isRemoteHost) {
    return new LocalTransport({
      extraTexBinDir: String(settings?.texBinDir ?? deps.extraTexBinDir ?? ''),
      ...deps
    })
  }
  if (settings?.remoteCompile !== true) {
    return new LocalTransport({
      extraTexBinDir: String(settings?.texBinDir ?? deps.extraTexBinDir ?? ''),
      remoteFallback: true,
      ...deps
    })
  }
  return new SshTransport({ workspace, settings, deps })
}

export {
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  LocalTransport,
  STATIC_REMOTE_CMD,
  SshTransport,
  execOrcaCliRaw,
  extractEndpointHostnames,
  findAgentSocket,
  findOrcaCli,
  isWorkspaceInHostMap,
  listAllRemoteWorkspaces,
  orcaCliCandidates,
  parseEnvironmentWorkspaceId,
  parseHostMap,
  parseSshConfig,
  resolveControlPath,
  resolveSshTarget,
  runSshHelper,
  runtimeTargetId,
  sshArgs,
  sshTargetId,
  validateSshValue,
  worktreeSelectorForWorkspace,
  type SshTargetSpec
}
