#!/usr/bin/env -S bun
// Track upstream/competitor/ecosystem releases in manifest.nt, check out
// read-only source trees under base/protocol/competitor/eco, extract bounded
// git diffs for AI review prompts, and trigger compat converters.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dumpNt, parseNt } from './nt.js'

const REF_ROOT = resolve(import.meta.dirname, '..'),
  DEFAULT_MANIFEST = join(REF_ROOT, 'manifest.nt'),
  DEFAULT_COMPAT_ROOT = resolve(REF_ROOT, '..', 'compat'),
  DEFAULT_PROMPT_DIR = join(REF_ROOT, 'upgrade_prompt'),
  STAGE_RANK = { alpha: 1, beta: 2, rc: 3, ga: 4 },
  HEADER_COMMENT =
    'AnyDB 外部参考与竞品仓库清单 (NestedText 格式)\n按 base / protocol / competitor / eco 分层维护，由 script/upgrade.js 追踪并在 apply 后更新 pinned',
  MAX_DIFF_BYTES = 28_000,
  MAX_LOG_LINES = 60

const execGit = (args, cwd = REF_ROOT) => {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
    return {
      ok: res.status === 0,
      code: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? ''
    }
  },
  execGitAsync = async (args, cwd = REF_ROOT) => {
    const proc = Bun.spawn(['git', ...args], {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
      }),
      [status, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text()
      ])
    return {
      ok: status === 0,
      status,
      stdout,
      stderr
    }
  }

export const parseVersion = (tag, tag_re) => {
  const re = tag_re instanceof RegExp ? tag_re : new RegExp(tag_re),
    m = re.exec(tag)
  if (!m) return null
  const num_li = []
  let stage = 'ga',
    stage_num = 0,
    saw_stage = false
  for (const cap of m.slice(1)) {
    if (cap === undefined) continue
    if (/^\d+$/.test(cap)) {
      const n = Number.parseInt(cap, 10)
      if (saw_stage) stage_num = n
      else num_li.push(n)
    } else {
      const key = cap.toLowerCase()
      if (key in STAGE_RANK) {
        stage = key
        saw_stage = true
      }
    }
  }
  while (num_li.length < 3) num_li.push(0)
  return {
    tag,
    num_li,
    stage,
    stage_rank: STAGE_RANK[stage] ?? STAGE_RANK.ga,
    stage_num,
    is_pre: stage !== 'ga'
  }
}

export const cmpParsedVersion = (a, b) => {
  const len = Math.max(a.num_li.length, b.num_li.length)
  for (let i = 0; i < len; i += 1) {
    const av = a.num_li[i] ?? 0,
      bv = b.num_li[i] ?? 0
    if (av !== bv) return av < bv ? -1 : 1
  }
  if (a.stage_rank !== b.stage_rank) return a.stage_rank < b.stage_rank ? -1 : 1
  if (a.stage_num !== b.stage_num) return a.stage_num < b.stage_num ? -1 : 1
  return 0
}

export const cmpVersion = (a_tag, b_tag, tag_re) => {
  const a = parseVersion(a_tag, tag_re),
    b = parseVersion(b_tag, tag_re)
  if (!a || !b)
    throw new Error(`cannot compare invalid tags: ${a_tag}, ${b_tag}`)
  return cmpParsedVersion(a, b)
}

export const pickLatestTag = (tag_li, tag_re, { include_pre = false } = {}) => {
  const parsed_li = []
  for (const tag of tag_li) {
    const parsed = parseVersion(tag, tag_re)
    if (parsed) parsed_li.push(parsed)
  }
  if (parsed_li.length === 0) return null
  const ga_li = include_pre ? parsed_li : parsed_li.filter((p) => !p.is_pre),
    pool = ga_li.length > 0 ? ga_li : parsed_li
  pool.sort(cmpParsedVersion)
  return pool[pool.length - 1].tag
}

export const parseLsRemoteTags = (stdout) => {
  const tag_li = []
  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    const ref = parts[1]
    if (!ref.startsWith('refs/tags/') || ref.endsWith('^{}')) continue
    tag_li.push(ref.slice('refs/tags/'.length))
  }
  return tag_li
}

export const listRemoteTags = (repo_url) => {
  const res = execGit(['ls-remote', '--tags', '--refs', repo_url])
  if (!res.ok)
    throw new Error(
      `git ls-remote failed for ${repo_url}: ${res.stderr.trim()}`
    )
  return parseLsRemoteTags(res.stdout)
}

const isPlainDict = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const collectEntries = (node, prefix_li, out_li) => {
  if (!isPlainDict(node)) return
  if (typeof node.repo === 'string') {
    const name = prefix_li[prefix_li.length - 1],
      group = prefix_li.slice(0, -1).join('/'),
      rel_path = prefix_li.join('/')
    out_li.push({
      path_parts: prefix_li,
      rel_path,
      group,
      name,
      repo: node.repo,
      upstream: node.upstream,
      upstream_pinned: node.upstream_pinned,
      source_ref: String(node.source_ref ?? ''),
      tag_re: String(node.tag_re ?? ''),
      pinned: String(node.pinned ?? ''),
      focus_paths: Array.isArray(node.focus_paths) ? node.focus_paths : [],
      converters: Array.isArray(node.converters) ? node.converters : []
    })
    return
  }
  for (const [key, child] of Object.entries(node)) {
    collectEntries(child, [...prefix_li, key], out_li)
  }
}

export const flattenManifest = (nt_doc, { group = 'all', only = '' } = {}) => {
  const all_li = []
  collectEntries(nt_doc, [], all_li)

  const by_group =
    group === 'all'
      ? all_li
      : all_li.filter(
          (e) => e.group === group || e.group.startsWith(`${group}/`)
        )

  const only_li = only
    ? String(only)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : []
  if (only_li.length === 0) return by_group

  const only_set = new Set(only_li),
    selected = by_group.filter(
      (e) => only_set.has(e.name) || only_set.has(e.rel_path)
    ),
    matched_set = new Set()
  for (const e of selected) {
    matched_set.add(e.name)
    matched_set.add(e.rel_path)
  }
  const missing = only_li.filter((tok) => !matched_set.has(tok))
  if (missing.length > 0)
    throw new Error(`unknown manifest entries: ${missing.join(', ')}`)
  return selected
}

const setNestedPinned = (nt_doc, path_parts, next_pinned) => {
  let cursor = nt_doc
  for (const key of path_parts) cursor = cursor[key]
  cursor.pinned = next_pinned
}

const initRefRepo = (repo_dir, repo_url) => {
  if (!existsSync(join(repo_dir, '.git'))) {
    mkdirSync(repo_dir, { recursive: true })
    const init = execGit(['init', '-q', repo_dir])
    if (!init.ok) throw new Error(`git init failed: ${init.stderr.trim()}`)
    const add = execGit(['remote', 'add', 'origin', repo_url], repo_dir)
    if (!add.ok) throw new Error(`git remote add failed: ${add.stderr.trim()}`)
    return
  }
}

// Immutable commits can come from a branch or a tag. Never invent local tags.
const isCommit = (ref) => /^[0-9a-f]{40}$/.test(ref),
  revision = (ref) => isCommit(ref) ? ref : `refs/tags/${ref}`,
  fetchSpec = (ref) => isCommit(ref) ? ref : `${revision(ref)}:${revision(ref)}`

const hasLocalRevisionAsync = async (repo_dir, tag) =>
    Boolean(tag) &&
    (
      await execGitAsync(
        ['rev-parse', '--verify', '--quiet', `${revision(tag)}^{commit}`],
        repo_dir
      )
    ).ok,
  fetchRevisionAsync = async (repo_dir, tag, shallow = false) => {
    if (!tag) return
    const refspec = fetchSpec(tag),
      primary = shallow
        ? ['fetch', '--depth', '1', '--no-tags', '--force', 'origin', refspec]
        : [
            'fetch',
            '--filter=blob:none',
            '--no-tags',
            '--force',
            'origin',
            refspec
          ]
    let last_err = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      let res = await execGitAsync(primary, repo_dir)
      if (!res.ok)
        res = await execGitAsync(
          ['fetch', '--no-tags', '--force', 'origin', refspec],
          repo_dir
        )
      if (res.ok) return
      last_err = res.stderr.trim()
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1500))
    }
    throw new Error(`git fetch ${tag} failed: ${last_err}`)
  }

// A shallow checkout cannot prove ancestry. Record only commits installed by
// this tool and never replace a different local branch tip.
const managedRef = 'refs/anydb/pinned'
const gitText = async (dir, ...args) => {
  const result = await execGitAsync(args, dir)
  if (!result.ok) throw new Error(`${dir}: git ${args[0]}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

const branchTip = async (dir, ref) => {
  const result = await execGitAsync(['rev-parse', '--verify', '--quiet', ref], dir)
  if (result.status === 1) return ''
  if (!result.ok) throw new Error(`${dir}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

export const syncRefRepoAsync = async ({
  rel_path, repo, upstream, pinned, target_tag, ref_root, shallow = false, source_ref = ''
}) => {
  const dir = join(ref_root, rel_path)
  const branch = source_ref === 'master' ? source_ref : ''
  if (branch && !isCommit(target_tag))
    throw new Error(`${dir}: invalid pinned commit ${target_tag}`)
  initRefRepo(dir, repo)
  const git = (...args) => gitText(dir, ...args)
  const origin = await git('remote', 'get-url', 'origin')
  if (origin !== repo && origin !== upstream)
    throw new Error(`${dir}: unexpected origin`)
  if (upstream) {
    const remotes = (await git('remote')).split('\n')
    if (remotes.includes('upstream') && await git('remote', 'get-url', 'upstream') !== upstream)
      throw new Error(`${dir}: unexpected upstream`)
    // Only migrate the managed, clean checkout of the former official origin.
    if (origin !== repo) {
      const head = await branchTip(dir, 'HEAD')
      if (!branch || await git('branch', '--show-current') !== branch ||
          !head || head !== await branchTip(dir, managedRef) || await git('status', '--porcelain'))
        throw new Error(`${dir}: refusing to migrate an unmanaged or dirty checkout`)
      await git('remote', 'set-url', 'origin', repo)
    }
    if (!remotes.includes('upstream')) await git('remote', 'add', 'upstream', upstream)
  }
  if (pinned && pinned !== target_tag && !(await hasLocalRevisionAsync(dir, pinned)))
    await fetchRevisionAsync(dir, pinned, shallow)
  if (!(await hasLocalRevisionAsync(dir, target_tag)))
    await fetchRevisionAsync(dir, target_tag, shallow)

  if (upstream && branch) {
    // A depth-one fetch cannot prove ancestry. Mirror only the remote-tracking
    // ref here. The local branch still requires the managed-tip check below.
    const tracking = `refs/remotes/origin/${branch}`
    if (await branchTip(dir, managedRef) !== target_tag || !await branchTip(dir, tracking))
      await git('fetch', '--no-tags', '--depth=1', 'origin', `+refs/heads/${branch}:${tracking}`)
  }

  // Resolve annotated tags and check the worktree after the network round trip.
  const sha = await git('rev-parse', '--verify', `${revision(target_tag)}^{commit}`)
  const head = await branchTip(dir, 'HEAD')
  const current = await git('branch', '--show-current')
  if (await git('status', '--porcelain'))
    throw new Error(`${dir}: local changes, refusing to switch`)
  if (head && current && current !== branch && (branch || head !== sha))
    throw new Error(`${dir}: unexpected branch ${current}`)
  const previous = await branchTip(dir, managedRef)
  if (head && !current && head !== sha && head !== previous) {
    // Legacy clones may be detached at a local commit with no other reference.
    await git('update-ref', `refs/anydb/saved/${head}`, head)
  }
  if (branch) {
    const ref = `refs/heads/${branch}`
    const tip = await branchTip(dir, ref)
    if (tip && tip !== sha && tip !== previous)
      throw new Error(`${dir}: unmanaged branch tip ${tip}`)
    if (tip !== sha) {
      if (current === branch) await git('switch', '--detach', head || sha)
      // Compare and swap instead of resetting a branch another process advanced.
      await git('update-ref', ref, sha, tip)
    }
    if (current !== branch || head !== sha) await git('switch', branch)
    if (upstream && await git('for-each-ref', '--format=%(upstream)', ref) !== `refs/remotes/origin/${branch}`)
      await git('branch', '--set-upstream-to', `origin/${branch}`, branch)
  } else if (head !== sha) {
    await git('switch', '--detach', sha)
  }
  if (await git('rev-parse', 'HEAD') !== sha)
    throw new Error(`${dir}: expected ${sha}`)
  if (previous !== sha) await git('update-ref', managedRef, sha, previous)
  return dir
}

export const collectDiffSummary = ({
  repo_dir,
  from_tag,
  to_tag,
  focus_paths = [],
  max_diff_bytes = MAX_DIFF_BYTES
}) => {
  const range = `${from_tag}..${to_tag}`,
    path_args = focus_paths.length > 0 ? ['--', ...focus_paths] : [],
    log_res = execGit(
      ['log', '--oneline', '-n', String(MAX_LOG_LINES), range, ...path_args],
      repo_dir
    ),
    stat_res = execGit(['diff', '--stat', range, ...path_args], repo_dir),
    patch_res = execGit(['diff', '--unified=2', range, ...path_args], repo_dir)

  let patch = patch_res.stdout.trim(),
    truncated = false
  if (Buffer.byteLength(patch, 'utf8') > max_diff_bytes) {
    const buf = Buffer.from(patch, 'utf8').subarray(0, max_diff_bytes)
    patch = `${buf.toString('utf8')}\n\n[... diff truncated at ${max_diff_bytes} bytes ...]`
    truncated = true
  }
  return {
    commit_log: log_res.stdout.trim() || '(no matching commits in focus_paths)',
    diff_stat: stat_res.stdout.trim() || '(no changed files in focus_paths)',
    patch: patch || '(empty focus diff)',
    truncated
  }
}

export const runConverters = ({
  entry,
  compat_root = DEFAULT_COMPAT_ROOT,
  ref_root = REF_ROOT
}) => {
  const src_dir = join(ref_root, entry.rel_path),
    results = []
  for (const spec of entry.converters) {
    const part_li = spec.trim().split(/\s+/),
      script_rel = part_li[0],
      arg_li = part_li.slice(1),
      script_abs = join(compat_root, script_rel)
    if (!existsSync(script_abs)) {
      results.push({
        cmd: spec,
        status: 'pending_wave6',
        exit_code: null,
        detail: `${script_rel} 尚未实现（将在 Wave 6 补齐）`
      })
      continue
    }
    const env = { ...process.env, UPSTREAM_SOURCE: src_dir }
    if (entry.name === 'postgres') env.PG_SOURCE = src_dir
    env[`${entry.name.toUpperCase()}_SOURCE`] = src_dir
    const res = spawnSync('bun', [script_abs, ...arg_li], {
      cwd: compat_root,
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
    results.push({
      cmd: spec,
      status: res.status === 0 ? 'ok' : 'failed',
      exit_code: res.status ?? 1,
      detail: out.split('\n').slice(-12).join('\n')
    })
  }
  return results
}

export const buildUpgradePrompt = ({
  entry,
  from_tag,
  to_tag,
  repo_dir,
  diff_summary,
  converter_results = []
}) => {
  const today = new Date().toISOString().slice(0, 10),
    focus_md =
      entry.focus_paths.map((p) => `- \`${p}\``).join('\n') || '- *(全仓)*',
    conv_md =
      converter_results.length > 0
        ? converter_results
            .map(
              (r) =>
                `- \`${r.cmd}\`: ${r.status}` +
                (r.detail ? ` — ${r.detail.split('\n')[0]}` : '')
            )
            .join('\n')
        : '- *(无绑定自动转换脚本)*'

  return `# 上游升级分析提示词：${entry.name} (${from_tag} -> ${to_tag})

- 组件分类：\`${entry.group}\`
- 相对路径：\`${entry.rel_path}\`
- 上游仓库：${entry.repo}
- 版本跃迁：\`${from_tag}\` -> \`${to_tag}\`
- 本地只读检出目录：\`${repo_dir}\`
- 生成日期：${today}

## 重点关注路径

${focus_md}

## 自动化转换脚本执行结果

${conv_md}

## 关键提交日志（最多 ${MAX_LOG_LINES} 条）

\`\`\`text
${diff_summary.commit_log}
\`\`\`

## 变更文件统计 (\`git diff --stat\`)

\`\`\`text
${diff_summary.diff_stat}
\`\`\`

## 聚焦 Diff 摘要

\`\`\`diff
${diff_summary.patch}
\`\`\`

---

## 请 AI 执行如下审阅与分类

请结合上方 \`git diff\` 与本地源码 \`${repo_dir}\`，按以下 5 桶结构分析本次升级对 AnyDB 的影响：

1. 可借鉴实现：上游优化器、存储编码、协议解析或并发控制改动中值得 AnyDB 借鉴的设计。
2. 协议/SQL 语义变更：wire protocol、SQL 语法、命令行为、GUC 参数或默认值变化。
3. 新增错误码与元数据：SQLSTATE、错误消息模板、系统表或元数据字段变化。
4. 兼容性回归/测试缺口：上游新增的回归用例或边界条件中 AnyDB 尚未覆盖的部分。
5. 对 AnyDB 无影响可忽略项：与物理堆存储、本地磁盘 WAL、构建打包脚本等无关的内部改动。

输出要求：
- 将第 1~4 桶中需要落地的改进整理为可执行的 \`issue/todo/\` 规划或直接更新对应 \`compat/\` 兼容测试；
- 明确列出已重新生成或仍处于 \`pending_wave6\` 的自动化转换产物。
`
}

const loadManifest = (manifest_path) =>
  parseNt(readFileSync(manifest_path, 'utf8'))

const saveManifest = (manifest_path, nt_doc) => {
  writeFileSync(manifest_path, dumpNt(nt_doc, HEADER_COMMENT))
}

const promptFileName = (name, to_tag) => {
  const day = new Date().toISOString().slice(0, 10),
    safe_tag = String(to_tag).replace(/[^A-Za-z0-9._-]+/g, '_')
  return `${day}-${name}-${safe_tag}.md`
}

const masterTip = repo => {
  const head = execGit(['ls-remote', '--exit-code', repo, 'refs/heads/master'])
  const sha = head.stdout.split('\t')[0]
  if (!head.ok || !isCommit(sha)) throw new Error(head.stderr.trim() || `${repo}: master missing`)
  return sha
}

const cmdCheck = (opts) => {
  const nt_doc = loadManifest(opts.manifest),
    entry_li = flattenManifest(nt_doc, opts),
    row_li = []
  for (const entry of entry_li) {
    try {
      if (entry.source_ref === 'master') {
        const latest = masterTip(entry.repo)
        const upstream_latest = entry.upstream ? masterTip(entry.upstream) : undefined
        const has_update = latest !== entry.pinned || upstream_latest !== entry.upstream_pinned
        row_li.push({ ...entry, latest, upstream_latest, has_update,
          status: has_update ? 'upgrade_available' : 'pinned' })
        continue
      }
      if (entry.source_ref) {
        row_li.push({ ...entry, latest: entry.pinned, status: 'pinned', has_update: false })
        continue
      }
      const tag_li = listRemoteTags(entry.repo),
        latest = pickLatestTag(tag_li, entry.tag_re, { include_pre: opts.pre })
      if (!latest) {
        row_li.push({
          ...entry,
          latest: null,
          status: 'no_matching_tag',
          has_update: false
        })
        continue
      }
      const has_update = cmpVersion(latest, entry.pinned, entry.tag_re) > 0
      row_li.push({
        ...entry,
        latest,
        status: has_update ? 'upgrade_available' : 'up_to_date',
        has_update
      })
    } catch (err) {
      row_li.push({
        ...entry,
        latest: null,
        status: 'error',
        error: err.message,
        has_update: false
      })
    }
  }
  if (row_li.some((row) => row.status === 'error')) process.exitCode = 1
  if (opts.json) {
    process.stdout.write(JSON.stringify(row_li, null, 2) + '\n')
  } else {
    for (const r of row_li) {
      if (r.upstream_latest) {
        const state = (a, b) => a === b ? a : `${a} -> ${b}`
        console.log(`[${r.group}] ${r.name} origin/master ${state(r.pinned, r.latest)} upstream/master ${state(r.upstream_pinned, r.upstream_latest)}`)
        continue
      }
      const mark = r.has_update
        ? `UPGRADE ${r.pinned} -> ${r.latest}`
        : r.status === 'error'
          ? `ERROR (${r.error})`
          : r.status === 'pinned'
            ? `PINNED (${r.source_ref} @ ${r.pinned})`
            : `CURRENT (${r.pinned})`
      process.stdout.write(`[${r.group}] ${r.name.padEnd(12)} ${mark}\n`)
    }
  }
  return row_li
}

const cmdCheckout = async (opts) => {
  const nt_doc = loadManifest(opts.manifest),
    entry_li = flattenManifest(nt_doc, opts),
    out_li = new Array(entry_li.length),
    workers = Math.min(Math.max(1, Number(opts.jobs) || 8), entry_li.length)
  if (opts.to && entry_li.length !== 1) throw new Error('--to requires one repository')
  let next_idx = 0,
    done_cnt = 0
  const worker = async () => {
    while (true) {
      const idx = next_idx++
      if (idx >= entry_li.length) return
      const entry = entry_li[idx],
        tag = opts.to && entry_li.length === 1 ? opts.to : entry.pinned
      try {
        const repo_dir = await syncRefRepoAsync({
          rel_path: entry.rel_path,
          repo: entry.repo,
          upstream: entry.upstream,
          pinned: '',
          target_tag: tag,
          source_ref: opts.to ? '' : entry.source_ref,
          ref_root: opts.refRoot,
          shallow: true
        })
        out_li[idx] = { rel_path: entry.rel_path, tag, repo_dir }
        done_cnt += 1
        if (!opts.json)
          process.stdout.write(
            `[${done_cnt}/${entry_li.length}] checked out ${entry.rel_path}@${tag} -> ${repo_dir}\n`
          )
      } catch (err) {
        process.exitCode = 1
        out_li[idx] = { rel_path: entry.rel_path, tag, error: err.message }
        done_cnt += 1
        if (!opts.json)
          process.stdout.write(
            `[${done_cnt}/${entry_li.length}] FAILED ${entry.rel_path}@${tag}: ${err.message}\n`
          )
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()))
  if (opts.json) {
    process.stdout.write(JSON.stringify(out_li, null, 2) + '\n')
  }
  return out_li
}

const cmdApply = async (opts) => {
  const nt_doc = loadManifest(opts.manifest),
    entry_li = flattenManifest(nt_doc, opts),
    report_li = []
  if (opts.to && entry_li.length !== 1) throw new Error('--to requires one repository')
  let dirty_manifest = false

  for (const entry of entry_li) {
    if (entry.source_ref) {
      report_li.push({ name: entry.name, status: 'pinned', from_tag: entry.pinned })
      continue
    }
    const target_tag =
      opts.to && entry_li.length === 1
        ? opts.to
        : pickLatestTag(listRemoteTags(entry.repo), entry.tag_re, {
            include_pre: opts.pre
          })
    if (!target_tag) {
      report_li.push({ name: entry.name, status: 'no_matching_tag' })
      continue
    }
    const needs_upgrade =
      opts.force || cmpVersion(target_tag, entry.pinned, entry.tag_re) > 0
    if (!needs_upgrade) {
      report_li.push({
        name: entry.name,
        status: 'up_to_date',
        pinned: entry.pinned
      })
      continue
    }
    if (opts.dryRun) {
      report_li.push({
        name: entry.name,
        status: 'dry_run_upgrade',
        from_tag: entry.pinned,
        to_tag: target_tag
      })
      continue
    }
    const repo_dir = await syncRefRepoAsync({
        rel_path: entry.rel_path,
        repo: entry.repo,
        pinned: entry.pinned,
        target_tag,
        ref_root: opts.refRoot
      }),
      diff_summary = collectDiffSummary({
        repo_dir,
        from_tag: entry.pinned,
        to_tag: target_tag,
        focus_paths: entry.focus_paths
      }),
      converter_results = opts.skipConvert
        ? []
        : runConverters({
            entry,
            compat_root: opts.compatRoot,
            ref_root: opts.refRoot
          }),
      prompt_md = buildUpgradePrompt({
        entry,
        from_tag: entry.pinned,
        to_tag: target_tag,
        repo_dir,
        diff_summary,
        converter_results
      })
    mkdirSync(opts.promptDir, { recursive: true })
    const prompt_path = join(
      opts.promptDir,
      promptFileName(entry.name, target_tag)
    )
    writeFileSync(prompt_path, prompt_md)

    const any_failed = converter_results.some((r) => r.status === 'failed')
    if (!any_failed) {
      setNestedPinned(nt_doc, entry.path_parts, target_tag)
      dirty_manifest = true
    } else {
      process.exitCode = 1
    }
    report_li.push({
      name: entry.name,
      rel_path: entry.rel_path,
      status: any_failed ? 'converter_failed' : 'upgraded',
      from_tag: entry.pinned,
      to_tag: target_tag,
      prompt_path,
      converter_results
    })
  }

  if (dirty_manifest) saveManifest(opts.manifest, nt_doc)
  if (opts.json) {
    process.stdout.write(JSON.stringify(report_li, null, 2) + '\n')
  } else {
    for (const r of report_li) {
      const detail = r.prompt_path ? ` -> ${r.prompt_path}` : ''
      process.stdout.write(
        `${r.name.padEnd(12)} ${r.status} ${r.from_tag ?? ''} ${r.to_tag ? '-> ' + r.to_tag : ''}${detail}\n`
      )
    }
  }
  return report_li
}

const cmdConvert = (opts) => {
  const nt_doc = loadManifest(opts.manifest),
    entry_li = flattenManifest(nt_doc, opts),
    report_li = []
  for (const entry of entry_li) {
    const res_li = runConverters({
      entry,
      compat_root: opts.compatRoot,
      ref_root: opts.refRoot
    })
    if (res_li.some((r) => r.status === 'failed')) process.exitCode = 1
    report_li.push({ name: entry.name, converter_results: res_li })
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(report_li, null, 2) + '\n')
  } else {
    for (const r of report_li) {
      for (const c of r.converter_results)
        process.stdout.write(`[${r.name}] ${c.cmd}: ${c.status}\n`)
    }
  }
  return report_li
}

if (import.meta.main) {
  const { default: yargs } = await import('yargs')
  await yargs(process.argv.slice(2))
    .scriptName('upgrade.js')
    .option('manifest', {
      type: 'string',
      default: DEFAULT_MANIFEST,
      describe: 'Path to manifest.nt'
    })
    .option('ref-root', {
      type: 'string',
      default: REF_ROOT,
      describe: 'Root directory of reference repository checkouts'
    })
    .option('prompt-dir', {
      type: 'string',
      default: DEFAULT_PROMPT_DIR,
      describe: 'Output directory for AI review prompts'
    })
    .option('compat-root', {
      type: 'string',
      default: DEFAULT_COMPAT_ROOT,
      describe: 'Compat repository root'
    })
    .option('group', {
      type: 'string',
      choices: [
        'all',
        'base',
        'protocol',
        'competitor',
        'suite',
        'bench',
        'eco',
        'eco/admin',
        'eco/app'
      ],
      default: 'all',
      describe: 'Filter manifest group'
    })
    .option('only', {
      type: 'string',
      default: '',
      describe: 'Comma-separated component names or relative paths'
    })
    .option('pre', {
      type: 'boolean',
      default: false,
      describe: 'Include alpha/beta/rc tags'
    })
    .option('json', {
      type: 'boolean',
      default: false,
      describe: 'Emit JSON output'
    })
    .command(
      'check',
      'Check remote upstream tags against pinned versions in manifest.nt',
      () => {},
      (argv) => cmdCheck(argv)
    )
    .command(
      'checkout',
      'Checkout pinned reference tags under base/protocol/competitor/suite/bench/eco',
      (y) =>
        y
          .option('to', {
            type: 'string',
            describe: 'Explicit tag to checkout (requires single --only entry)'
          })
          .option('jobs', {
            alias: 'j',
            type: 'number',
            default: 8,
            describe: 'Max concurrent repo checkouts'
          }),
      (argv) => cmdCheckout(argv)
    )
    .command(
      'apply',
      'Sync reference checkouts, generate AI review prompts, run converters, and bump manifest.nt',
      (y) =>
        y
          .option('to', {
            type: 'string',
            describe: 'Explicit target tag (requires single --only entry)'
          })
          .option('skip-convert', {
            type: 'boolean',
            default: false,
            describe: 'Skip converter scripts'
          })
          .option('dry-run', {
            type: 'boolean',
            default: false,
            describe: 'Preview upgrades without modifying files'
          })
          .option('force', {
            type: 'boolean',
            default: false,
            describe: 'Apply even when already at target tag'
          }),
      (argv) => cmdApply(argv)
    )
    .command(
      'convert',
      'Re-run converter scripts against current local reference checkouts',
      () => {},
      (argv) => cmdConvert(argv)
    )
    .demandCommand(1, 'Specify one command: check, checkout, apply, or convert')
    .strict()
    .help()
    .parseAsync()
}
