// Imported only for an explicit --live=<fixture> run on macOS.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DesktopComputerHost } from '../src/desktop/computer/host.ts'
import { fixtureBusinessWindows } from './computer-native-observation.mjs'
import { onTestExit } from './test-environment.mjs'

const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const fixtures = join(repo, 'test/fixtures/computer')
const helper = join(repo, 'dist/desktop/computer/native/hanekawa-computer')
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const blocked = code => { throw Object.assign(new Error(code), { code, blocked: true }) }
const command = (program, args, env) => execFileSync(program, args,
  { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, killSignal: 'SIGKILL' }).trim()

function executable(path) {
  if (!existsSync(path)) blocked('BINARY_MISSING')
  assert.equal(realpathSync(path), path)
  assert.ok(statSync(path).isFile())
  accessSync(path, constants.X_OK)
  return path
}

async function until(alive, read, timeout = 4000) {
  const end = performance.now() + timeout
  while (performance.now() < end) {
    assert.ok(alive())
    const value = read()
    if (value) return value
    await delay(30)
  }
  throw new Error('Fixture did not report fresh evidence')
}

// Browser and Electron get the same page and a per-run loopback route.
// The page sends business facts only; no debugger or AX query primes it.
async function servePage(stats) {
  const html = readFileSync(join(fixtures, 'benchmark.html'))
  stats.pageSha256 = createHash('sha256').update(html).digest('hex')
  const route = '/' + randomUUID()
  let origin, sample, sequence = 0, served = false
  const server = createServer({ requestTimeout: 3000, headersTimeout: 3000 }, (req, res) => {
    const reject = () => res.writeHead(403).end()
    if (!origin || req.url !== route || 'http://' + req.headers.host !== origin) return reject()
    if (!served && req.method === 'GET') {
      served = true
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" }).end(html)
      return
    }
    if (!served || req.method !== 'POST' || req.headers.origin !== origin ||
      !/^[1-9]\d{0,2}$/.test(req.headers['content-length'] ?? '')) return reject()
    let body = ''
    req.on('error', () => {})
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      try {
        sample = JSON.parse(body)
        sequence++
        res.writeHead(204).end()
      } catch { reject() }
    })
  })
  server.maxConnections = 8
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  return {
    url: origin + route,
    read: alive => {
      // Two serial POSTs ensure a sample taken after the requested action.
      const goal = sequence + 2
      return until(alive, () => sequence >= goal && sample, 10000)
    },
    close() { server.close(); server.closeAllConnections() },
  }
}

function nativeFixture(root, env, stats) {
  const bundleId = 'org.hanekawa.benchmark.r' + randomUUID().replaceAll('-', '')
  const app = join(root, 'Hanekawa Computer Fixture.app')
  const contents = join(app, 'Contents')
  const binary = join(contents, 'MacOS/ComputerFixture')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(join(contents, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' +
    bundleId + '</string><key>CFBundleExecutable</key><string>ComputerFixture</string>' +
    '<key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
  const source = join(fixtures, 'ComputerFixture.swift')
  stats.fixtureSha256 = hash(source)
  command('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O', '-D', 'COMPUTER_BENCHMARK',
    '-module-cache-path', join(root, 'cache'), source, join(repo, 'native/computer/ProcessIdentity.swift'), '-o', binary], env)
  const state = join(root, 'state.json')
  return { app, binary, bundleId, args: [state], read: async (alive, pid) => {
    const started = Date.now()
    return until(alive, () => {
      if (!existsSync(state)) return
      const data = JSON.parse(readFileSync(state, 'utf8'))
      assert.ok(data.ready && data.pid === pid && data.bundleId === bundleId && data.kernelExecutableMatches)
      if (data.sampledAt > started) return fixtureBusinessWindows(data.windows)
    })
  } }
}

function webFixture(root, env, stats, page) {
  const electron = stats.scenario === 'electron'
  const name = electron ? 'Electron' : 'Chromium'
  const source = electron ? join(realpathSync(join(repo, 'node_modules/electron')), 'dist/Electron.app') : '/Applications/Chromium.app'
  const bundleId = electron ? 'com.github.Electron' : 'org.chromium.Chromium'
  executable(join(source, 'Contents/MacOS', name))
  // Bind by this unique running bundle path, never name, bundle alone,
  // launch fallback, list_apps, or an existing browser profile.
  const app = join(root, name + '.app')
  command('/usr/bin/ditto', [source, app], env)
  const plist = key => command('/usr/bin/plutil', ['-extract', key, 'raw', join(app, 'Contents/Info.plist')], env)
  assert.equal(plist('CFBundleIdentifier'), bundleId)
  assert.equal(plist('CFBundleExecutable'), name)
  const version = plist('CFBundleShortVersionString')
  assert.match(version, /^\d+(?:\.\d+){1,3}$/)
  if (electron) {
    const expected = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).devDependencies.electron
    assert.equal(version, expected)
    env.HANEKAWA_FIXTURE_ROOT = root
    env.HANEKAWA_FIXTURE_URL = page.url
  }
  stats.version = version
  const binary = join(app, 'Contents/MacOS', name)
  const profile = join(root, 'profile')
  mkdirSync(profile)
  mkdirSync(join(root, 'crashes'))
  const flags = ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-sync', '--use-mock-keychain',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  const args = electron ? [...flags, join(fixtures, 'benchmark-electron.cjs')] : [...flags, '--app=' + page.url]
  return { app, bundleId, binary, args, read: page.read }
}

export async function withLiveFixture(scenario, root, environment, stats, measure) {
  assert.ok(process.platform === 'darwin' && ['appkit', 'electron', 'chromium'].includes(scenario))
  assert.equal(root, join(environment.root, scenario))
  assert.equal(realpathSync(root), root)
  const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: environment.home,
    CFFIXED_USER_HOME: environment.home, TMPDIR: environment.env.TMPDIR }
  const host = new DesktopComputerHost({ executable: executable(helper) })
  try {
    if (!(await host.permissions()).accessibility) blocked('AX_REQUIRED')
  } finally { await host.dispose() }
  stats.helperSha256 = hash(helper)
  stats.os = command('/usr/bin/sw_vers', ['-productVersion'], env)
  const page = scenario === 'appkit' ? undefined : await servePage(stats)
  try {
    const spec = page ? webFixture(root, env, stats, page) : nativeFixture(root, env, stats)
    const child = spawn(executable(spec.binary), spec.args, { cwd: root, env, stdio: 'ignore',
      timeout: 90000, killSignal: 'SIGKILL' })
    const exited = new Promise(resolve => child.once('close', resolve))
    const alive = () => !!child.pid && child.exitCode === null && child.signalCode === null
    const stop = () => { if (alive()) child.kill('SIGKILL') }
    const unregister = onTestExit(stop)
    try {
      await once(child, 'spawn')
      const read = () => spec.read(alive, child.pid)
      await read()
      if (scenario === 'electron') {
        const before = join(root, 'ax-before')
        const reported = await until(alive, () => existsSync(before) && readFileSync(before, 'utf8'))
        assert.ok(['true', 'false'].includes(reported))
        stats.axEnabledBeforeBind = reported === 'true'
      }
      await measure({ app: spec.app, executable: helper, processId: child.pid, bundleId: spec.bundleId, alive, read })
    } finally {
      // Only the ChildProcess we started. Never signal a discovered PID.
      if (alive()) child.kill('SIGTERM')
      const force = setTimeout(stop, 1500)
      try { await exited } finally { clearTimeout(force); unregister() }
    }
  } finally { page?.close() }
}
