import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { statusSchema } from '../src/desktop/computer/nativeSchema.ts'

const protocol = statusSchema.shape.protocol.value

export function checkComputerProtocolDocs(readme) {
  const versions = readme.match(/\bhanekawa-computer\/\d+\b/g)
  if (!versions?.length || versions.some(version => version !== protocol)) {
    throw new Error(`Computer protocol mismatch: README.md must document ${protocol}`)
  }
}

/** Build our native helper as a real executable outside ASAR. */
export function copyComputerAssets(destRoot, run = execFileSync) {
  checkComputerProtocolDocs(readFileSync(new URL('../README.md', import.meta.url), 'utf8'))
  const dest = join(destRoot, 'desktop', 'computer', 'native')
  if (process.platform !== 'darwin') {
    rmSync(dest, { recursive: true, force: true })
    return
  }
  const parent = dirname(dest)
  mkdirSync(parent, { recursive: true })
  const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
  const scratch = mkdtempSync(join(parent, '.native-build-'))
  const name = 'hanekawa-computer'
  try {
    const executable = join(scratch, name)
    run('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.0`, '-module-cache-path', scratch,
      join(root, 'native/computer/ComputerBridge.swift'), join(root, 'native/computer/BridgeOutput.swift'), join(root, 'native/computer/AppResolver.swift'), join(root, 'native/computer/ElementIdentity.swift'), join(root, 'native/computer/Observation.swift'),
      join(root, 'native/computer/TargetProbe.swift'), join(root, 'native/computer/ObservationScope.swift'), join(root, 'native/computer/ObservationSemantics.swift'), join(root, 'native/computer/ReadText.swift'), join(root, 'native/computer/TextSelection.swift'), join(root, 'native/computer/KeyboardInput.swift'),
      join(root, 'native/computer/ProcessIdentity.swift'), join(root, 'native/computer/ApplicationBinding.swift'),
      join(root, 'native/computer/MouseInput.swift'), join(root, 'native/computer/PointerInput.swift'), join(root, 'native/computer/SyntheticFocus.swift'),
      join(root, 'native/computer/TakeoverMonitor.swift'), join(root, 'native/computer/PasteboardGuard.swift'),
      join(root, 'native/computer/VirtualCursorWindow.swift'), join(root, 'native/computer/WindowPreviewStreamer.swift'),
      join(root, 'native/computer/ElectronDragRelay.swift'),
      // The standalone helper has no .lproj of its own. Let AppKit resolve
      // default AX role descriptions in the user's language.
      '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist',
      '-Xlinker', join(root, 'native/computer/Info.plist'),
      '-framework', 'CoreServices', '-o', executable], { stdio: 'inherit', timeout: 120_000 })
    chmodSync(executable, 0o755)
    const result = JSON.parse(run(executable, ['--self-test'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }))
    if (result.passed !== true || result.scope !== 'protocol helpers only; no GUI access') throw new Error('Computer helper self-test did not pass')
    if (result.protocol !== protocol) throw new Error(`Computer protocol mismatch: helper reports ${result.protocol}, host expects ${protocol}`)
    // Keep the current helper spawnable until the replacement passes self-test.
    mkdirSync(dest, { recursive: true })
    renameSync(executable, join(dest, name))
    for (const entry of readdirSync(dest)) {
      if (entry !== name) rmSync(join(dest, entry), { recursive: true, force: true })
    }
  } catch (error) {
    rmSync(dest, { recursive: true, force: true })
    throw error
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}
