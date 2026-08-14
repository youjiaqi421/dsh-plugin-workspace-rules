/**
 * Workspace instruction bridge for DeepSeek Harness.
 *
 * @module dsh-plugin-workspace-rules
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Default workspace instruction files, evaluated in this order. */
export const DEFAULT_FILES = [
  '.cursorrules',
  'GEMINI.md',
  '.github/copilot-instructions.md',
] as const

/** Default limit for one instruction file. */
export const DEFAULT_MAX_FILE_BYTES = 64 * 1024

/** Default limit for the complete rendered contribution. */
export const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024

/** Default prompt order, after the deployment persona and before tool guidance. */
export const DEFAULT_ORDER = 20

const VARIABLE_NAME = 'workspace_rules'
const SECTION_NAME = 'workspace:rules'

/** Plugin configuration. */
export interface Config {
  /** Workspace root, resolved from the process working directory. */
  root?: string
  /** Relative instruction-file paths, rendered in the configured order. */
  files?: string[]
  /** Maximum UTF-8 byte length accepted for one file. */
  maxFileBytes?: number
  /** Maximum UTF-8 byte length accepted for the complete rendered contribution. */
  maxTotalBytes?: number
  /** System-prompt order for the workspace-rules section. */
  order?: number
}

/** Runtime configuration schema. */
export const Config: Schema<Config> = Schema.object({
  root: Schema.string().min(1).default('.'),
  files: Schema.array(Schema.string().min(1)).default([...DEFAULT_FILES]),
  maxFileBytes: Schema.number().step(1).min(1).default(DEFAULT_MAX_FILE_BYTES),
  maxTotalBytes: Schema.number().step(1).min(1).default(DEFAULT_MAX_TOTAL_BYTES),
  order: Schema.number().default(DEFAULT_ORDER),
})

/** Cordis plugin name. */
export const name = 'workspace-rules'

/** Services required by this plugin. */
export const inject = ['systemPrompt']

/** Options accepted by {@link loadWorkspaceRules}. */
export interface LoadOptions {
  /** Absolute workspace root. */
  root: string
  /** Relative instruction-file paths. */
  files: readonly string[]
  /** Maximum bytes accepted for one file. */
  maxFileBytes: number
  /** Maximum bytes accepted for the rendered result. */
  maxTotalBytes: number
}

/**
 * Read and render configured instruction files.
 *
 * Missing files and empty files do not contribute. Other filesystem failures,
 * invalid UTF-8, duplicate paths, and size-limit violations fail loudly.
 *
 * @param options - Resolved root, ordered files, and byte limits.
 * @returns Model-facing Markdown, or an empty string when no file contributes.
 */
export function loadWorkspaceRules(options: LoadOptions): string {
  const configuredRoot = resolve(options.root)
  let root: string
  try {
    root = realpathSync(configuredRoot)
  } catch (error) {
    throw contextualError(`cannot resolve workspace root ${JSON.stringify(configuredRoot)}`, error)
  }
  if (!statSync(root).isDirectory()) throw new Error(`workspace root is not a directory: ${JSON.stringify(configuredRoot)}`)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const seenPaths = new Set<string>()
  const seenFiles = new Set<string>()
  const sections: string[] = []

  for (const configuredPath of options.files) {
    const file = resolveInstructionPath(root, configuredPath)
    if (seenPaths.has(file)) throw new Error(`workspace rules path is configured more than once: ${JSON.stringify(configuredPath)}`)
    seenPaths.add(file)

    let stat
    try {
      stat = statSync(file)
    } catch (error) {
      if (isMissing(error)) continue
      throw contextualError(`cannot inspect workspace rules file ${JSON.stringify(configuredPath)}`, error)
    }
    if (!stat.isFile()) throw new Error(`workspace rules path is not a file: ${JSON.stringify(configuredPath)}`)
    let canonicalFile: string
    try {
      canonicalFile = realpathSync(file)
    } catch (error) {
      throw contextualError(`cannot resolve workspace rules file ${JSON.stringify(configuredPath)}`, error)
    }
    assertInsideRoot(root, canonicalFile, configuredPath)
    if (seenFiles.has(canonicalFile)) {
      throw new Error(`workspace rules file is configured through more than one path: ${JSON.stringify(configuredPath)}`)
    }
    seenFiles.add(canonicalFile)
    if (stat.size > options.maxFileBytes) {
      throw new Error(`workspace rules file ${JSON.stringify(configuredPath)} is ${stat.size} bytes; maxFileBytes is ${options.maxFileBytes}`)
    }

    let bytes: Buffer
    try {
      bytes = readFileSync(canonicalFile)
    } catch (error) {
      throw contextualError(`cannot read workspace rules file ${JSON.stringify(configuredPath)}`, error)
    }
    if (bytes.byteLength > options.maxFileBytes) {
      throw new Error(`workspace rules file ${JSON.stringify(configuredPath)} is ${bytes.byteLength} bytes; maxFileBytes is ${options.maxFileBytes}`)
    }

    let text: string
    try {
      text = decoder.decode(bytes).replace(/^\uFEFF/, '').trim()
    } catch (error) {
      throw contextualError(`workspace rules file ${JSON.stringify(configuredPath)} is not valid UTF-8`, error)
    }
    if (text.length === 0) continue
    sections.push(`## ${configuredPath}\n\n${text}`)
  }

  if (sections.length === 0) return ''
  const rendered = `# Workspace instructions\n\n${sections.join('\n\n')}`
  const renderedBytes = Buffer.byteLength(rendered, 'utf8')
  if (renderedBytes > options.maxTotalBytes) {
    throw new Error(`rendered workspace rules are ${renderedBytes} bytes; maxTotalBytes is ${options.maxTotalBytes}`)
  }
  return rendered
}

/**
 * Register workspace rules as a prompt variable and ordered section.
 *
 * The file content is returned by a variable provider because prompt variables
 * are substituted once. Literal `{{...}}` text in an instruction file is
 * therefore preserved instead of being parsed as another prompt variable.
 *
 * @param ctx - Cordis context with the system-prompt service.
 * @param config - Validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const root = resolve(process.cwd(), config.root ?? '.')
  const files = config.files ?? [...DEFAULT_FILES]
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = config.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const order = config.order ?? DEFAULT_ORDER

  validateFinitePositiveInteger(maxFileBytes, 'maxFileBytes')
  validateFinitePositiveInteger(maxTotalBytes, 'maxTotalBytes')
  if (!Number.isFinite(order)) throw new TypeError('workspace rules order must be a finite number')

  const provider = () => loadWorkspaceRules({ root, files, maxFileBytes, maxTotalBytes })
  // Validate paths and current files at load so self-contained misconfiguration fails early.
  provider()

  ctx.effect(() => ctx.systemPrompt.variable(VARIABLE_NAME, provider), 'workspace-rules.variable()')
  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: `{{${VARIABLE_NAME}}}`,
  }), 'workspace-rules.section()')
}

/** Resolve one configured path and reject paths outside the workspace root. */
function resolveInstructionPath(root: string, configuredPath: string): string {
  if (isAbsolute(configuredPath)) {
    throw new Error(`workspace rules path must be relative: ${JSON.stringify(configuredPath)}`)
  }
  const file = resolve(root, configuredPath)
  assertInsideRoot(root, file, configuredPath)
  return file
}

/** Reject a lexical path or resolved symlink target outside the workspace. */
function assertInsideRoot(root: string, file: string, configuredPath: string): void {
  const fromRoot = relative(root, file)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`workspace rules path escapes the workspace root: ${JSON.stringify(configuredPath)}`)
  }
}

/** Identify the only filesystem error that means an optional input is absent. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Add file identity to an operating-system error without hiding its cause. */
function contextualError(message: string, cause: unknown): Error {
  return new Error(message, { cause })
}

/** Defend exported helper callers in addition to schema-validated plugin loads. */
function validateFinitePositiveInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${field} must be a positive safe integer`)
  }
}
