#!/usr/bin/env -S bun
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dumpNt, parseNt } from './nt.js'

describe('nt parser and serializer', () => {
  test('parses nested dicts, lists, and ignores comments/blanks', () => {
    const src = [
        '# leading comment',
        '',
        'protocol:',
        '  postgres:',
        '    repo: https://github.com/postgres/postgres.git',
        '    pinned: REL_18_0',
        '    focus_paths:',
        '      # comment inside list',
        '      - src/backend/parser/',
        '      - src/backend/utils/errcodes.txt',
        ''
      ].join('\n'),
      parsed = parseNt(src)

    expect(parsed).toEqual({
      protocol: {
        postgres: {
          repo: 'https://github.com/postgres/postgres.git',
          pinned: 'REL_18_0',
          focus_paths: [
            'src/backend/parser/',
            'src/backend/utils/errcodes.txt'
          ]
        }
      }
    })
  })

  test('round-trips manifest.nt cleanly across all multi-level groups', () => {
    const raw = readFileSync(join(import.meta.dirname, '..', 'manifest.nt'), 'utf8'),
      doc = parseNt(raw),
      dumped = dumpNt(doc),
      reparsed = parseNt(dumped)

    expect(reparsed).toEqual(doc)
    expect(Object.keys(doc)).toEqual([
      'base',
      'protocol',
      'competitor',
      'suite',
      'bench',
      'eco'
    ])
    expect(Object.keys(doc.base)).toHaveLength(2)
    expect(Object.keys(doc.protocol)).toHaveLength(4)
    expect(Object.keys(doc.competitor)).toHaveLength(5)
    expect(Object.keys(doc.suite)).toHaveLength(6)
    expect(Object.keys(doc.bench)).toHaveLength(5)
    expect(Object.keys(doc.eco.admin)).toHaveLength(4)
    expect(Object.keys(doc.eco.app)).toHaveLength(20)
  })

  test('rejects tabs in indentation', () => {
    expect(() => parseNt('base:\n\ttikv: ok\n')).toThrow(SyntaxError)
  })
})
