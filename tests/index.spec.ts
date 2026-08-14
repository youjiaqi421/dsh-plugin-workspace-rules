import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it, vi } from 'vitest'
import * as WorkspaceRules from '../src/index.ts'
import {
  apply,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  loadWorkspaceRules,
} from '../src/index.ts'

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-workspace-rules-'))
}

function load(root: string, files: readonly string[], overrides: Partial<{
  maxFileBytes: number
  maxTotalBytes: number
}> = {}): string {
  return loadWorkspaceRules({
    root,
    files,
    maxFileBytes: overrides.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes: overrides.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
  })
}

describe('loadWorkspaceRules', () => {
  it('renders existing non-empty files in configured order', () => {
    const root = workspace()
    mkdirSync(join(root, '.github'))
    writeFileSync(join(root, '.cursorrules'), 'Use pnpm.\n')
    writeFileSync(join(root, 'GEMINI.md'), '\uFEFFPrefer small changes.\n')
    writeFileSync(join(root, '.github/copilot-instructions.md'), 'Run tests.\n')

    expect(load(root, ['GEMINI.md', '.cursorrules', '.github/copilot-instructions.md'])).toBe([
      '# Workspace instructions',
      '',
      '## GEMINI.md',
      '',
      'Prefer small changes.',
      '',
      '## .cursorrules',
      '',
      'Use pnpm.',
      '',
      '## .github/copilot-instructions.md',
      '',
      'Run tests.',
    ].join('\n'))
  })

  it('skips missing and empty files', () => {
    const root = workspace()
    writeFileSync(join(root, 'empty.md'), ' \n')

    expect(load(root, ['missing.md', 'empty.md'])).toBe('')
  })

  it('preserves prompt-like braces as literal file content', () => {
    const root = workspace()
    writeFileSync(join(root, 'GEMINI.md'), 'Keep {{literal_name}} unchanged.')

    expect(load(root, ['GEMINI.md'])).toContain('{{literal_name}}')
  })

  it('rejects absolute, escaping, and duplicate paths', () => {
    const root = workspace()
    writeFileSync(join(root, 'rules.md'), 'rules')

    expect(() => load(root, ['/tmp/rules.md'])).toThrow('must be relative')
    expect(() => load(root, ['../rules.md'])).toThrow('escapes the workspace root')
    expect(() => load(root, ['rules.md', './rules.md'])).toThrow('configured more than once')
  })

  it.skipIf(process.platform === 'win32')('rejects a symlink whose target is outside the workspace', () => {
    const root = workspace()
    const outside = workspace()
    writeFileSync(join(outside, 'rules.md'), 'outside')
    symlinkSync(join(outside, 'rules.md'), join(root, 'linked.md'))

    expect(() => load(root, ['linked.md'])).toThrow('escapes the workspace root')
  })

  it('rejects individual and rendered byte-limit violations', () => {
    const root = workspace()
    writeFileSync(join(root, 'rules.md'), '12345')

    expect(() => load(root, ['rules.md'], { maxFileBytes: 4 })).toThrow('maxFileBytes is 4')
    expect(() => load(root, ['rules.md'], { maxTotalBytes: 10 })).toThrow('maxTotalBytes is 10')
  })

  it('rejects invalid UTF-8 and non-file inputs', () => {
    const root = workspace()
    mkdirSync(join(root, 'directory'))
    writeFileSync(join(root, 'invalid.md'), Buffer.from([0xff]))

    expect(() => load(root, ['directory'])).toThrow('is not a file')
    expect(() => load(root, ['invalid.md'])).toThrow('is not valid UTF-8')
  })
})

describe('apply', () => {
  it('integrates with the Harness system-prompt service', async () => {
    const root = workspace()
    writeFileSync(join(root, 'GEMINI.md'), 'Keep {{literal_name}} unchanged.')
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(WorkspaceRules, {
      root,
      files: ['GEMINI.md'],
      maxFileBytes: 1024,
      maxTotalBytes: 2048,
      order: 20,
    })

    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('# Workspace instructions')
    expect(prompt).toContain('Keep {{literal_name}} unchanged.')
  })

  it('registers a live single-substitution prompt contribution', () => {
    const root = workspace()
    writeFileSync(join(root, 'rules.md'), 'first')
    let registeredProvider: (() => string) | undefined
    const variable = vi.fn((_name: string, provider: () => string) => {
      registeredProvider = provider
      return vi.fn()
    })
    const section = vi.fn((_input: unknown) => vi.fn())
    const effect = vi.fn((register: () => unknown, _label?: string) => register())
    const ctx = { effect, systemPrompt: { variable, section } }

    apply(ctx as never, {
      root,
      files: ['rules.md'],
      maxFileBytes: 1024,
      maxTotalBytes: 2048,
      order: 25,
    })

    expect(variable).toHaveBeenCalledWith('workspace_rules', expect.any(Function))
    expect(section).toHaveBeenCalledWith({
      name: 'workspace:rules',
      order: 25,
      text: '{{workspace_rules}}',
    })

    if (registeredProvider === undefined) throw new Error('variable provider was not registered')
    expect(registeredProvider()).toContain('first')
    writeFileSync(join(root, 'rules.md'), 'second')
    expect(registeredProvider()).toContain('second')
  })
})
