#!/usr/bin/env -S bun
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseNt } from './nt.js'
import { flattenManifest, syncRefRepoAsync } from './upgrade.js'

// Always install the audited storage sources. Other reference sets are opt-in.
export async function syncReference(root) {
  const manifest = parseNt(await Bun.file(join(root, 'manifest.nt')).text())
  for (const entry of flattenManifest(manifest)) {
    const { rel_path, source_ref, repo, pinned } = entry
    if (!source_ref && !existsSync(join(root, rel_path, '.git'))) continue
    await syncRefRepoAsync({
      rel_path, repo, source_ref, target_tag: pinned, ref_root: root, shallow: true,
      managed: true
    })
    console.log(`ref/${rel_path} @ ${pinned}`)
  }
}

if (import.meta.main) await syncReference(resolve(import.meta.dirname, '..'))
