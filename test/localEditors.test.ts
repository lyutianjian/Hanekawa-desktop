import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LocalEditors } from '../src/desktop/localEditors.js'
import { githubFileUrl, githubRepository } from '../src/desktop/githubFile.js'

test('editor selection follows the preference, falls back after uninstall and reuses icons', async () => {
  let installed = ['VS Code', 'Zed']
  const opened: string[] = []
  let reads = 0
  const editors = new LocalEditors(
    async path => { reads++; return path },
    async path => { opened.push(path) },
    async () => installed.map(name => ({ name, command: name, goto: false, iconPath: name })),
  )
  assert.equal((await editors.list()).find(item => item.selected)?.name, 'VS Code')
  assert.equal((await editors.list('Zed')).find(item => item.selected)?.icon, 'Zed')
  assert.equal(reads, 2)
  installed = ['VS Code']
  assert.equal((await editors.list('Zed'))[0].selected, true)
  installed = []
  await editors.open('/project', { path: '/project/file' })
  assert.deepEqual(opened, ['/project/file'])
})

test('GitHub links use a committed path relative to the repository and encode file names', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'editor-git-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('remote', 'add', 'origin', 'git@github.com:org/demo.git')
  await mkdir(join(cwd, 'docs'))
  const file = join(cwd, 'docs', '中文 #1.md')
  await writeFile(file, 'test')
  git('add', 'docs')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture')
  assert.equal(await githubFileUrl(file), `https://github.com/org/demo/blob/${git('rev-parse', 'HEAD')}/docs/${encodeURIComponent('中文 #1.md')}`)
  assert.equal(await githubFileUrl(join(cwd, 'untracked.md')), undefined)
  assert.equal(githubRepository('https://github.com/org/demo.git'), 'https://github.com/org/demo')
  assert.equal(githubRepository('https://github.com.example.org/org/demo.git'), undefined)
})
