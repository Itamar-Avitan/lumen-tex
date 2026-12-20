import type { EditorView } from '@codemirror/view'
import { uiText } from '../i18n/index'
import type { Issue, IssueQuickFix, Loc } from '../protocol'
import {
  createBundleModal,
  type BundleModalController,
  type ExportBundleOptionsPayload,
  type ExportBundleResultSummary
} from '../ui/bundle-modal'
import {
  createSshSetupModal,
  type SshSetupModalController,
  type SshSetupState
} from '../ui/ssh-setup-modal'
import {
  createTemplateModal,
  type TemplateCatalogItem,
  type TemplateModalController
} from '../ui/template-modal'

const encoder = new TextEncoder()
const SAFE_TEMPLATE_ID_RE = /^[a-z0-9_-]+$/i
const SAFE_TLMGR_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
const SAFE_LATEX_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/

function fromBase64(data: string): Uint8Array {
  const bin = atob(data)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function downloadBlobFallback(filename: string, mimeType: string, data: string | Uint8Array): void {
  const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data)
  const blob = new Blob([bytes], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function isCancelError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; name?: unknown; message?: unknown }
  if (rec.code === 'cancelled' || rec.name === 'AbortError') return true
  if (typeof rec.message === 'string' && /cancel/i.test(rec.message)) return true
  return false
}

export interface SaveAsResult {
  saved: boolean
  cancelled: boolean
  error?: string
}

export async function saveAsOrDownload(
  filename: string,
  mimeType: string,
  data: string | Uint8Array,
  onError?: (message: string) => void
): Promise<SaveAsResult> {
  if (typeof orca !== 'undefined' && orca.files?.saveAs) {
    try {
      const res = (await orca.files.saveAs({
        suggestedName: filename,
        mimeType,
        data: typeof data === 'string' ? data : new Uint8Array(data)
      })) as unknown as { status?: string } | void
      if (res && typeof res === 'object' && res.status === 'cancelled') {
        return { saved: false, cancelled: true }
      }
      return { saved: true, cancelled: false }
    } catch (err) {
      if (isCancelError(err)) {
        return { saved: false, cancelled: true }
      }
      const msg = err instanceof Error ? err.message : String(err)
      onError?.(msg)
      return { saved: false, cancelled: false, error: msg }
    }
  }
  downloadBlobFallback(filename, mimeType, data)
  return { saved: true, cancelled: false }
}

export async function fetchBundledTemplate(id: string): Promise<string> {
  if (!SAFE_TEMPLATE_ID_RE.test(id)) {
    throw new Error(`Invalid template id: ${id}`)
  }
  const relPath =
    typeof location !== 'undefined' && location.pathname.includes('/editor/')
      ? `../templates/${id}.tex`
      : `templates/${id}.tex`
  const url = new URL(relPath, typeof document !== 'undefined' ? document.baseURI : location.href)
  const response = await fetch(url.toString())
  if (!response.ok) {
    throw new Error(`Failed to fetch template ${id}: HTTP ${response.status}`)
  }
  return await response.text()
}

export function applyUsepackageQuickFix(view: EditorView, pkg: string): { changed: boolean; alreadyPresent: boolean } {
  if (!SAFE_LATEX_PKG_RE.test(pkg)) {
    return { changed: false, alreadyPresent: false }
  }
  const text = view.state.doc.toString()
  const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const alreadyRe = new RegExp(`\\\\(?:usepackage|RequirePackage)\\s*(?:\\[[^\\]]*\\])?\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}`)
  if (alreadyRe.test(text)) {
    return { changed: false, alreadyPresent: true }
  }

  const lineText = `\\usepackage{${pkg}}\n`
  const lines = text.split('\n')
  let insertOffset = 0
  let lastPkgEnd = -1
  let docClassEnd = -1
  let offset = 0
  for (const line of lines) {
    const lineEnd = offset + line.length + 1
    if (/^\s*\\(?:usepackage|RequirePackage)\b/.test(line)) {
      lastPkgEnd = Math.min(text.length, lineEnd)
    } else if (docClassEnd < 0 && /^\s*\\documentclass\b/.test(line)) {
      docClassEnd = Math.min(text.length, lineEnd)
    } else if (/^\s*\\begin\s*\{document\}/.test(line)) {
      break
    }
    offset = lineEnd
  }
  if (lastPkgEnd >= 0) insertOffset = lastPkgEnd
  else if (docClassEnd >= 0) insertOffset = docClassEnd

  const needsLeadingNewline = insertOffset > 0 && text[insertOffset - 1] !== '\n'
  const insert = (needsLeadingNewline ? '\n' : '') + lineText
  view.dispatch({
    changes: { from: insertOffset, to: insertOffset, insert },
    userEvent: 'input.quickfix'
  })
  view.focus()
  return { changed: true, alreadyPresent: false }
}

export interface TemplateExportDeps {
  getLoc: () => Loc
  getActiveView: () => EditorView
  isTexActive: () => boolean
  isPrimaryEmpty: () => boolean
  insertTemplateIntoPrimary: (text: string) => void
  switchToFile: (rel: string) => Promise<void>
  refreshProjectFiles: () => Promise<void>
  compileNow: () => Promise<void>
  openCiteModal?: (opts?: { initialQuery?: string }) => void
  pickFromZotero: (query?: string, insertCite?: boolean) => Promise<string[]>
  getSshInfo?: () => Partial<SshSetupState>
  onAfterEnableRemoteCompile?: () => Promise<void> | void
  onToolsUpdated?: (tools: {
    found: boolean
    distribution: string
    engines: string[]
    message: string | null
  }) => void
  showToast: (message: string, variant?: 'info' | 'success' | 'error') => void
}

export interface TemplateExportController {
  openTemplateModal(): void
  openBundleModal(): void
  runQuickFix(issue: Issue, fix: IssueQuickFix): Promise<void>
  pauseAutoCompile(): Promise<void>
  configureSshCompile(): Promise<void>
  refreshLocale(): void
  destroy(): void
}

function isAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  if (rec.code === 'already_exists' || rec.code === 'EEXIST') return true
  if (typeof rec.message === 'string' && /already_exists|already exists|EEXIST/i.test(rec.message)) return true
  return false
}

const SCAFFOLD_INTRO_TEX = [
  '\\section{Introduction}',
  '',
  'State the research problem, motivation, and key contributions here.',
  'You can cite bibliography entries such as~\\cite{example2025}.',
  ''
].join('\n')

const SCAFFOLD_REFERENCES_BIB = [
  '@article{example2025,',
  '  author  = {Author, First and Coauthor, Second},',
  '  title   = {Starter Reference for Multi-File Paper Project},',
  '  journal = {Journal of Reproducible Research},',
  '  year    = {2025},',
  '  pages   = {1--10}',
  '}',
  ''
].join('\n')

const SCAFFOLD_MAIN_TEX = [
  '\\documentclass[11pt]{article}',
  '\\usepackage[utf8]{inputenc}',
  '\\usepackage[T1]{fontenc}',
  '\\usepackage{amsmath,amssymb,booktabs,graphicx,hyperref}',
  '',
  '\\title{Paper Title}',
  '\\author{Author One \\and Author Two}',
  '\\date{\\today}',
  '',
  '\\begin{document}',
  '\\maketitle',
  '',
  '\\begin{abstract}',
  'Concise summary of the paper.',
  '\\end{abstract}',
  '',
  '\\input{sections/intro}',
  '',
  '\\bibliographystyle{plain}',
  '\\bibliography{references}',
  '\\end{document}',
  ''
].join('\n')

export function createTemplateExportController(deps: TemplateExportDeps): TemplateExportController {
  let templateModal: TemplateModalController | null = null
  let bundleModal: BundleModalController | null = null
  let sshSetupModal: SshSetupModalController | null = null

  function ensureTemplateModal(): TemplateModalController {
    if (templateModal) return templateModal
    templateModal = createTemplateModal({
      onCreateFile: async (tpl: TemplateCatalogItem, filePath: string) => {
        const text = await fetchBundledTemplate(tpl.id)
        const loc = deps.getLoc()
        await orca.plugin.request('project.createFile', {
          ...loc,
          rel: filePath,
          text
        })
        await deps.refreshProjectFiles()
        await deps.switchToFile(filePath)
        deps.showToast(uiText('savedFile', { path: filePath }), 'success')
      },
      onCreateProjectScaffold: async (baseDir: string) => {
        const cleanDir = baseDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        const prefix = cleanDir ? `${cleanDir}/` : ''
        const loc = deps.getLoc()
        const scaffoldFiles: Array<{ rel: string; text: string }> = [
          { rel: `${prefix}sections/intro.tex`, text: SCAFFOLD_INTRO_TEX },
          { rel: `${prefix}references.bib`, text: SCAFFOLD_REFERENCES_BIB },
          { rel: `${prefix}main.tex`, text: SCAFFOLD_MAIN_TEX }
        ]
        const createdFiles: string[] = []
        const skippedExisting: string[] = []
        for (const entry of scaffoldFiles) {
          try {
            await orca.plugin.request('project.createFile', {
              ...loc,
              rel: entry.rel,
              text: entry.text
            })
            createdFiles.push(entry.rel)
          } catch (err) {
            if (!isAlreadyExistsError(err)) throw err
            skippedExisting.push(entry.rel)
          }
        }
        const mainRel = `${prefix}main.tex`
        await deps.refreshProjectFiles()
        await deps.switchToFile(mainRel)
        if (skippedExisting.length === 0) {
          deps.showToast(uiText('savedFile', { path: mainRel }), 'success')
        } else if (createdFiles.length > 0) {
          deps.showToast(
            uiText('scaffoldKeptExistingNote', {
              saved: uiText('savedFile', { path: mainRel }),
              files: skippedExisting.join(', ')
            }),
            'success'
          )
        } else {
          deps.showToast(uiText('scaffoldAllKeptNote', { files: skippedExisting.join(', ') }), 'info')
        }
      },
      onInsertIntoBuffer: async (tpl: TemplateCatalogItem) => {
        const text = await fetchBundledTemplate(tpl.id)
        deps.insertTemplateIntoPrimary(text)
        deps.showToast(`${uiText('newFromTemplate')}: ${tpl.title}`, 'success')
      }
    })
    return templateModal
  }

  async function runBundleExport(opts: ExportBundleOptionsPayload): Promise<ExportBundleResultSummary> {
    const loc = deps.getLoc()
    const startRes = await orca.plugin.request('project.exportBundleStart', {
      ...loc,
      stripComments: opts.stripComments,
      excludeUnused: opts.excludeUnused,
      includeBbl: opts.includeBbl
    })
    if (!startRes.ok) {
      return { ok: false, message: startRes.message || 'Bundle export failed' }
    }
    const totalChunks = Math.max(0, startRes.chunks || 0)
    const parts: Uint8Array[] = []
    let totalBytes = 0
    for (let i = 0; i < totalChunks; i += 1) {
      const chunkRes = await orca.plugin.request('project.exportBundleChunk', {
        exportId: startRes.exportId,
        index: i
      })
      const bytes = fromBase64(chunkRes.data)
      parts.push(bytes)
      totalBytes += bytes.byteLength
    }
    const archive = new Uint8Array(totalBytes)
    let cursor = 0
    for (const part of parts) {
      archive.set(part, cursor)
      cursor += part.byteLength
    }
    const archiveName = startRes.filename || 'submission-bundle.zip'
    const saveRes = await saveAsOrDownload(archiveName, 'application/zip', archive, (msg) => {
      deps.showToast(msg, 'error')
    })
    if (!saveRes.saved && !saveRes.cancelled) {
      return { ok: false, message: saveRes.error || 'Failed to save bundle archive' }
    }
    if (saveRes.saved) {
      deps.showToast(
        uiText('exportBundleDone', { fileCount: startRes.fileCount, filename: archiveName }),
        'success'
      )
    }
    return {
      ok: true,
      filename: archiveName,
      fileCount: startRes.fileCount,
      omittedUnused: startRes.omittedUnused,
      strippedFiles: startRes.strippedFiles,
      includedBbl: startRes.includedBbl,
      warnings: startRes.warnings,
      message: startRes.message
    }
  }

  function ensureBundleModal(): BundleModalController {
    if (bundleModal) return bundleModal
    bundleModal = createBundleModal({
      onExport: runBundleExport
    })
    return bundleModal
  }

  async function runQuickFix(_issue: Issue, fix: IssueQuickFix): Promise<void> {
    switch (fix.kind) {
      case 'usepackage': {
        if (!deps.isTexActive()) {
          deps.showToast(uiText('onlyForTexFiles'), 'info')
          return
        }
        const res = applyUsepackageQuickFix(deps.getActiveView(), fix.value)
        if (res.alreadyPresent) {
          deps.showToast(`\\usepackage{${fix.value}} already present`, 'info')
        } else if (res.changed) {
          deps.showToast(uiText('quickFixAddPkg', { pkg: fix.value }), 'success')
          await deps.compileNow()
        }
        return
      }
      case 'shell-escape': {
        try {
          await orca.settings.set('shellEscape', true)
          deps.showToast(uiText('quickFixEnableShellEscape'), 'success')
          await deps.compileNow()
        } catch (err) {
          deps.showToast(err instanceof Error ? err.message : String(err), 'error')
        }
        return
      }
      case 'cite-resolve': {
        if (deps.openCiteModal) {
          deps.openCiteModal({ initialQuery: fix.value })
        } else {
          await deps.pickFromZotero(fix.value, true)
        }
        return
      }
      case 'tlmgr': {
        const pkg = String(fix.value || '').trim()
        if (!SAFE_TLMGR_PKG_RE.test(pkg)) {
          deps.showToast(`Invalid TeX package name: ${pkg}`, 'error')
          return
        }
        try {
          const res = await orca.plugin.request('tex.installPackage', {
            ...deps.getLoc(),
            package: pkg
          })
          deps.showToast(
            res.ok
              ? res.message || `tlmgr install -- ${pkg}`
              : res.message || `Run: tlmgr install -- ${pkg}`,
            res.ok ? 'success' : 'info'
          )
        } catch (err) {
          deps.showToast(err instanceof Error ? err.message : String(err), 'error')
        }
        return
      }
    }
  }

  async function pauseAutoCompile(): Promise<void> {
    try {
      await orca.settings.set('autoCompile', false)
      deps.showToast(uiText('autoCompilePausedToast'), 'info')
    } catch (err) {
      deps.showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  function ensureSshSetupModal(): SshSetupModalController {
    if (sshSetupModal) return sshSetupModal
    sshSetupModal = createSshSetupModal({
      onEnableRemoteCompile: async () => {
        if (typeof orca !== 'undefined' && orca.settings?.set) {
          await orca.settings.set('remoteCompile', true)
        }
        await deps.onAfterEnableRemoteCompile?.()
        return true
      },
      onRecheckTools: async () => {
        const loc = deps.getLoc()
        const tools = await orca.plugin.request(
          'tex.tools',
          {
            refresh: true,
            ...(loc.sessionId ? { sessionId: loc.sessionId } : {})
          },
          { timeoutMs: 45_000 }
        )
        deps.onToolsUpdated?.(tools)
        return {
          toolsFound: tools.found,
          distribution: tools.distribution,
          engines: tools.engines,
          message: tools.message
        }
      }
    })
    return sshSetupModal
  }

  async function configureSshCompile(): Promise<void> {
    let remoteCompileEnabled = false
    let remoteHostMap: string | Record<string, unknown> | null = '{}'
    if (typeof orca !== 'undefined' && orca.settings?.get) {
      try {
        const all = (await orca.settings.get()) as Record<string, unknown> | null
        if (all && typeof all === 'object') {
          if (typeof all.remoteCompile === 'boolean') remoteCompileEnabled = all.remoteCompile
          if (typeof all.remoteHostMap === 'string' || (all.remoteHostMap && typeof all.remoteHostMap === 'object')) {
            remoteHostMap = all.remoteHostMap as string | Record<string, unknown>
          }
        }
      } catch {
        // Ignore unavailable settings
      }
    }
    const extra = deps.getSshInfo?.() ?? {}
    ensureSshSetupModal().open({
      remoteCompileEnabled,
      remoteHostMap,
      ...extra
    })
  }

  return {
    openTemplateModal() {
      ensureTemplateModal().open({ canInsertIntoBuffer: deps.isPrimaryEmpty() })
    },
    openBundleModal() {
      ensureBundleModal().open()
    },
    runQuickFix,
    pauseAutoCompile,
    configureSshCompile,
    refreshLocale() {
      templateModal?.refreshLocale()
      bundleModal?.refreshLocale?.()
      sshSetupModal?.refreshLocale()
    },
    destroy() {
      templateModal?.destroy()
      templateModal = null
      bundleModal?.destroy()
      bundleModal = null
      sshSetupModal?.destroy()
      sshSetupModal = null
    }
  }
}
