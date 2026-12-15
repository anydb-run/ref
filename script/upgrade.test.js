#!/usr/bin/env -S bun
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { dumpNt, parseNt } from './nt.js'
import {
  buildUpgradePrompt,
  cmpVersion,
  flattenManifest,
  parseLsRemoteTags,
  parseVersion,
  pickLatestTag,
  runConverters,
  syncRefRepoAsync
} from './upgrade.js'

const TMP_DIR_LI = [],
  makeTmpDir = (prefix) => {
    const dir = mkdtempSync(join('/tmp', prefix))
    TMP_DIR_LI.push(dir)
    return dir
  },
  gitOk = (args, cwd) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (res.status !== 0)
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

afterAll(() => {
  for (const dir of TMP_DIR_LI) rmSync(dir, { recursive: true, force: true })
})

describe('version parsing and selection across all ref tag formats', () => {
  test('compares semver pre-releases and GA tags properly', () => {
    const re = '^v(\\d+)\\.(\\d+)\\.(\\d+)(?:-(alpha|beta|rc)\\.?(\\d+))?$'
    expect(cmpVersion('v9.0.0', 'v9.0.0-beta.2', re)).toBe(1)
    expect(cmpVersion('v9.0.0-rc.1', 'v9.0.0-beta.2', re)).toBe(1)
    expect(cmpVersion('v9.0.0-beta.1', 'v8.5.8', re)).toBe(1)
    expect(
      pickLatestTag(
        ['v8.5.8', 'v8.5.8-20261117-b2df425', 'v9.0.0-beta.2', 'v9.0.0'],
        re,
        { include_pre: true }
      )
    ).toBe('v9.0.0')
    expect(
      pickLatestTag(['v8.5.8', 'v9.0.0-beta.2'], re, { include_pre: false })
    ).toBe('v8.5.8')
  })

  test('supports postgres, mariadb, ivorysql, valkey, neon, pgadmin4, phpmyadmin tags', () => {
    const cases = [
      [
        '^REL_(\\d+)_(?:(\\d+)|(ALPHA|BETA|RC)(\\d+))$',
        ['REL_18_7', 'REL_19_BETA4', 'REL_19_RC2', 'REL_19_0'],
        'REL_19_0'
      ],
      [
        '^mariadb-(\\d+)\\.(\\d+)\\.(\\d+)$',
        ['mariadb-11.8.2', 'mariadb-11.8.10', 'mariadb-13.2.1'],
        'mariadb-13.2.1'
      ],
      [
        '^IvorySQL_(\\d+)\\.(\\d+)(?:\\.(\\d+))?$',
        ['IvorySQL_4.5.3', 'IvorySQL_5.6', 'IvorySQL_6.0'],
        'IvorySQL_6.0'
      ],
      [
        '^(\\d+)\\.(\\d+)\\.(\\d+)(?:-(alpha|beta|rc)\\.?(\\d+))?$',
        ['9.0.0', '9.2.0-rc2', '9.2.1'],
        '9.2.1'
      ],
      [
        '^release-proxy-(\\d+)$',
        ['release-proxy-8481', 'release-proxy-8853'],
        'release-proxy-8853'
      ],
      [
        '^REL-(\\d+)_(\\d+)$',
        ['REL-9_9', 'REL-9_19'],
        'REL-9_19'
      ],
      [
        '^RELEASE_(\\d+)_(\\d+)_(\\d+)(?:(ALPHA|BETA|RC)(\\d+))?$',
        ['RELEASE_5_2_0RC1', 'RELEASE_5_2_0', 'RELEASE_5_2_3'],
        'RELEASE_5_2_3'
      ],
      [
        '^VERSION_(\\d+)_(\\d+)_(\\d+)$',
        ['VERSION_4_16_0', 'VERSION_4_17_3'],
        'VERSION_4_17_3'
      ],
      [
        '^rel_(\\d+)_(\\d+)_(\\d+)$',
        ['rel_2_0_40', 'rel_2_1_9'],
        'rel_2_1_9'
      ],
      [
        '^flyway-(\\d+)\\.(\\d+)\\.(\\d+)$',
        ['flyway-11.8.0', 'flyway-13.13.0'],
        'flyway-13.13.0'
      ],
      [
        '^redisson-(\\d+)\\.(\\d+)\\.(\\d+)$',
        ['redisson-3.45.0', 'redisson-4.8.0'],
        'redisson-4.8.0'
      ],
      ['^REL(\\d+)\\.(\\d+)\\.(\\d+)$', ['REL42.7.5', 'REL42.7.15'], 'REL42.7.15']
    ]
    for (const [re, tag_li, expected] of cases) {
      expect(pickLatestTag(tag_li, re, { include_pre: true })).toBe(expected)
    }
    expect(parseVersion('unrelated-tag', '^v(\\d+)\\.(\\d+)\\.(\\d+)$')).toBeNull()
  })

  test('parses git ls-remote stdout cleanly', () => {
    const out = [
      'abc123\trefs/tags/v8.5.8',
      'def456\trefs/tags/v8.5.8^{}',
      '999000\trefs/tags/v9.0.0-beta.1'
    ].join('\n')
    expect(parseLsRemoteTags(out)).toEqual(['v8.5.8', 'v9.0.0-beta.1'])
  })

  test('flattens multi-level manifest and filters by prefix group or rel_path', () => {
    const doc = parseNt(
      readFileSync(join(import.meta.dirname, '..', 'manifest.nt'), 'utf8')
    )
    expect(flattenManifest(doc)).toHaveLength(46)
    expect(flattenManifest(doc, { group: 'suite' })).toHaveLength(6)
    expect(flattenManifest(doc, { group: 'bench' })).toHaveLength(5)
    expect(flattenManifest(doc, { group: 'eco' })).toHaveLength(24)
    expect(flattenManifest(doc, { group: 'eco/admin' })).toHaveLength(4)
    expect(flattenManifest(doc, { group: 'competitor', only: 'tidb' })[0].rel_path).toBe(
      'competitor/tidb'
    )
    expect(flattenManifest(doc, { only: 'eco/app/bullmq' })[0].name).toBe('bullmq')
    expect(() => flattenManifest(doc, { only: 'nonexistent' })).toThrow()
  })

  test('builds structured prompt without markdown bold markers', () => {
    const doc = parseNt(
        readFileSync(join(import.meta.dirname, '..', 'manifest.nt'), 'utf8')
      ),
      pg = flattenManifest(doc, { group: 'protocol', only: 'postgres' })[0],
      prompt = buildUpgradePrompt({
        entry: pg,
        from_tag: 'REL_18_0',
        to_tag: 'REL_19_0',
        repo_dir: '/tmp/ref/protocol/postgres',
        diff_summary: {
          commit_log: '1111 Add ON CONFLICT DO SELECT',
          diff_stat: 'src/backend/parser/gram.y | 12 +++',
          patch: '+on_conflict_select',
          truncated: false
        },
        converter_results: [{ cmd: 'pg/tool/pgConvert.js', status: 'ok', detail: 'ok' }]
      })
    expect(prompt).toContain('可借鉴实现')
    expect(prompt).toContain('协议/SQL 语义变更')
    expect(prompt).toContain('新增错误码与元数据')
    expect(prompt).toContain('兼容性回归/测试缺口')
    expect(prompt).toContain('对 AnyDB 无影响可忽略项')
    expect(prompt).not.toContain('**')
  })

  test('marks missing Wave 6 converters as pending_wave6', () => {
    const res_li = runConverters({
      entry: {
        name: 'mariadb',
        rel_path: 'protocol/mariadb',
        converters: ['mariadb/tool/nonexistentConvert.js']
      },
      compat_root: join(import.meta.dirname, '..', '..', 'compat'),
      ref_root: '/tmp'
    })
    expect(res_li).toHaveLength(1)
    expect(res_li[0].status).toBe('pending_wave6')
  })
})

describe('upgrade.js CLI end-to-end checkout and apply on multi-level git fixture', () => {
  test('checks out pinned tag and applies upgrade cleanly', () => {
    const work = makeTmpDir('anydb-ref-test-'),
      upstream = join(work, 'upstream'),
      ref_root = join(work, 'ref'),
      compat_root = join(work, 'compat'),
      prompt_dir = join(work, 'prompts'),
      manifest_path = join(ref_root, 'manifest.nt')

    mkdirSync(join(upstream, 'src'), { recursive: true })
    mkdirSync(ref_root, { recursive: true })
    mkdirSync(join(compat_root, 'tool'), { recursive: true })

    gitOk(['init', '-q'], upstream)
    gitOk(['config', 'user.email', 'test@anydb.run'], upstream)
    gitOk(['config', 'user.name', 'AnyDB Test'], upstream)
    writeFileSync(join(upstream, 'src', 'parser.c'), 'int v = 1;\n')
    gitOk(['add', '.'], upstream)
    gitOk(['commit', '-q', '-m', 'init v1.0.0'], upstream)
    gitOk(['tag', 'v1.0.0'], upstream)

    writeFileSync(
      join(upstream, 'src', 'parser.c'),
      'int v = 2;\n// new SELECT clause\n'
    )
    gitOk(['add', '.'], upstream)
    gitOk(['commit', '-q', '-m', 'feat: support v1.1.0 clause'], upstream)
    gitOk(['tag', 'v1.1.0'], upstream)

    const marker_out = join(compat_root, 'converted.txt')
    writeFileSync(
      join(compat_root, 'tool', 'dummyConvert.js'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker_out)}, process.env.UPSTREAM_SOURCE ?? '')\n`
    )

    writeFileSync(
      manifest_path,
      dumpNt({
        eco: {
          app: {
            demo: {
              repo: upstream,
              tag_re: '^v(\\d+)\\.(\\d+)\\.(\\d+)$',
              pinned: 'v1.0.0',
              focus_paths: ['src/'],
              converters: ['tool/dummyConvert.js', 'tool/futureWave6.js']
            }
          }
        }
      })
    )

    const script_path = join(import.meta.dirname, 'upgrade.js'),
      checkout_run = spawnSync(
        'bun',
        [
          script_path,
          'checkout',
          '--manifest',
          manifest_path,
          '--ref-root',
          ref_root,
          '--json'
        ],
        { encoding: 'utf8' }
      )
    expect(checkout_run.status).toBe(0)
    const co_out = JSON.parse(checkout_run.stdout)
    expect(co_out[0].rel_path).toBe('eco/app/demo')
    expect(readFileSync(join(ref_root, 'eco', 'app', 'demo', 'src', 'parser.c'), 'utf8')).toBe(
      'int v = 1;\n'
    )

    const apply_run = spawnSync(
      'bun',
      [
        script_path,
        'apply',
        '--manifest',
        manifest_path,
        '--ref-root',
        ref_root,
        '--prompt-dir',
        prompt_dir,
        '--compat-root',
        compat_root,
        '--json'
      ],
      { encoding: 'utf8' }
    )
    expect(apply_run.status).toBe(0)
    const report = JSON.parse(apply_run.stdout)
    expect(report).toHaveLength(1)
    expect(report[0].status).toBe('upgraded')
    expect(report[0].rel_path).toBe('eco/app/demo')
    expect(existsSync(report[0].prompt_path)).toBe(true)

    const prompt_text = readFileSync(report[0].prompt_path, 'utf8')
    expect(prompt_text).toContain('v1.0.0 -> v1.1.0')
    expect(prompt_text).toContain('+int v = 2;')
    expect(prompt_text).not.toContain('**')

    expect(readFileSync(marker_out, 'utf8')).toBe(join(ref_root, 'eco', 'app', 'demo'))
    const updated_nt = parseNt(readFileSync(manifest_path, 'utf8'))
    expect(updated_nt.eco.app.demo.pinned).toBe('v1.1.0')
  })
})

test('checks out a pinned SHA after its branch moves, then switches to a tag', async () => {
  const work = makeTmpDir('ref-pin-'),
    repo = join(work, 'upstream'),
    config = { repo, rel_path: 'base/demo', ref_root: join(work, 'ref') },
    commit = (msg) => gitOk(['-c', 'user.name=Test', '-c', 'user.email=test@anydb.run',
      'commit', '--allow-empty', '-m', msg], repo)
  mkdirSync(repo)
  gitOk(['init', '-q'], repo)
  commit('pin')
  const sha = gitOk(['rev-parse', 'HEAD'], repo)
  commit('move')
  gitOk(['tag', 'v2'], repo)
  const path = await syncRefRepoAsync({ ...config, target_tag: sha, shallow: true })
  expect(gitOk(['rev-parse', 'HEAD'], path)).toBe(sha)
  expect(gitOk(['tag'], path)).toBe('')
  await syncRefRepoAsync({ ...config, target_tag: 'v2' })
  expect(gitOk(['rev-parse', 'HEAD'], path)).toBe(gitOk(['rev-parse', 'v2'], repo))
  await syncRefRepoAsync({ ...config, target_tag: sha })
  expect(gitOk(['rev-parse', 'HEAD'], path)).toBe(sha)
})

test('sync keeps master on the reviewed commit, follows new pins and preserves local work', async () => {
  const { syncReference } = await import('./sync.js')
  const root = makeTmpDir('ref-sync-'),
    repo = join(root, 'upstream'),
    dest = join(root, 'base/demo'),
    pin = (sha) => writeFileSync(join(root, 'manifest.nt'), dumpNt({
      base: { demo: { repo, source_ref: 'master', pinned: sha } }
    })),
    commit = (dir, message) => gitOk(['-c', 'user.name=Test', '-c', 'user.email=test@anydb.run',
      'commit', '--allow-empty', '-m', message], dir)
  mkdirSync(repo)
  gitOk(['init', '-q', '-b', 'master'], repo)
  writeFileSync(join(repo, 'tracked'), 'first')
  gitOk(['add', 'tracked'], repo)
  commit(repo, 'first')
  const first = gitOk(['rev-parse', 'HEAD'], repo)
  commit(repo, 'second')
  const second = gitOk(['rev-parse', 'HEAD'], repo)
  pin(first)
  await syncReference(root)
  expect(gitOk(['branch', '--show-current'], dest)).toBe('master')
  expect(gitOk(['rev-parse', 'HEAD'], dest)).toBe(first)
  expect(readFileSync(join(dest, 'tracked'), 'utf8')).toBe('first')
  pin(second)
  const file = join(dest, 'local')
  writeFileSync(file, 'keep')
  await expect(syncReference(root)).rejects.toThrow('local changes')
  expect(readFileSync(file, 'utf8')).toBe('keep')
  expect(gitOk(['rev-parse', 'HEAD'], dest)).toBe(first)
  rmSync(file)
  await syncReference(root)
  await syncReference(root)
  expect(gitOk(['rev-parse', 'HEAD'], dest)).toBe(second)
  commit(dest, 'local')
  const own = gitOk(['rev-parse', 'HEAD'], dest)
  await expect(syncReference(root)).rejects.toThrow('unmanaged branch tip')
  expect(gitOk(['rev-parse', 'HEAD'], dest)).toBe(own)
  expect(gitOk(['rev-parse', 'HEAD'], repo)).toBe(second)
}, 30_000)

test('storage references pin full commits on master', () => {
  const entries = flattenManifest(parseNt(readFileSync(join(import.meta.dir, '../manifest.nt'), 'utf8')))
  for (const path of ['base/pd', 'base/tikv', 'competitor/tidb']) {
    const entry = entries.find(({ rel_path }) => rel_path === path)
    expect(entry.source_ref).toBe('master')
    expect(entry.pinned).toMatch(/^[a-f0-9]{40}$/)
  }
})

test('tag sync rejects edits and retains unreferenced detached commits', async () => {
  const root = makeTmpDir('ref-detached-'), repo = join(root, 'upstream')
  mkdirSync(repo)
  gitOk(['init', '-q'], repo)
  const commit = dir => gitOk(['-c', 'user.name=Test', '-c', 'user.email=test@anydb.run',
    'commit', '--allow-empty', '-m', 'change'], dir)
  commit(repo)
  gitOk(['-c', 'user.name=Test', '-c', 'user.email=test@anydb.run', 'tag', '-a', 'v1', '-m', 'release'], repo)
  const config = { ref_root: root, repo, rel_path: 'base/demo', target_tag: 'v1', shallow: true }
  const dir = await syncRefRepoAsync(config)
  const file = join(dir, 'draft')
  writeFileSync(file, 'local')
  await expect(syncRefRepoAsync(config)).rejects.toThrow('local changes')
  rmSync(file)
  commit(dir)
  const head = gitOk(['rev-parse', 'HEAD'], dir)
  await syncRefRepoAsync(config)
  expect(gitOk(['rev-parse', 'HEAD'], dir)).toBe(gitOk(['rev-parse', 'HEAD'], repo))
  expect(gitOk(['rev-parse', `refs/anydb/saved/${head}`], dir)).toBe(head)
}, 30_000)

test('migrates a clean managed origin to the fork and keeps the reviewed commit', async () => {
  const root = makeTmpDir('ref-fork-')
  const upstream = join(root, 'official')
  const repo = join(root, 'fork')
  const commit = (dir, message) => {
    gitOk(['-c', 'user.name=Test', '-c', 'user.email=test@anydb.run',
      'commit', '--allow-empty', '-m', message], dir)
    return gitOk(['rev-parse', 'HEAD'], dir)
  }
  gitOk(['init', '-q', '-b', 'master', upstream], root)
  const first = commit(upstream, 'official')
  gitOk(['clone', '-q', upstream, repo], root)
  const pinned = commit(repo, 'downstream')
  const latest = commit(repo, 'unreviewed')
  const opts = { ref_root: root, rel_path: 'base/tikv', source_ref: 'master', shallow: true }
  // file:// honors depth even on local clones. Simulate a tracked shallow master.
  const official = 'file://' + upstream
  const dest = await syncRefRepoAsync({ ...opts, repo: official, target_tag: first })
  gitOk(['update-ref', 'refs/remotes/origin/master', first], dest)
  const sync = () => syncRefRepoAsync({
    ...opts, repo: 'file://' + repo, upstream: official, target_tag: pinned
  })
  writeFileSync(join(dest, 'local'), 'keep')
  await expect(sync()).rejects.toThrow('dirty checkout')
  expect(gitOk(['remote', 'get-url', 'origin'], dest)).toBe(official)
  rmSync(join(dest, 'local'))
  await sync()
  await sync()
  expect(gitOk(['remote', 'get-url', 'origin'], dest)).toBe('file://' + repo)
  expect(gitOk(['remote', 'get-url', 'upstream'], dest)).toBe(official)
  expect(gitOk(['rev-parse', 'HEAD'], dest)).toBe(pinned)
  expect(gitOk(['rev-parse', '@{upstream}'], dest)).toBe(latest)
  gitOk(['remote', 'set-url', 'origin', join(root, 'unrelated')], dest)
  await expect(sync()).rejects.toThrow('unexpected origin')
  expect(gitOk(['rev-parse', 'HEAD'], dest)).toBe(pinned)
}, 30_000)
