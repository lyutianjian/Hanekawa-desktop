const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const root = process.env.HANEKAWA_FIXTURE_ROOT
const url = process.env.HANEKAWA_FIXTURE_URL
app.setPath('userData', join(root, 'profile'))
app.setPath('sessionData', join(root, 'profile'))
app.setPath('crashDumps', join(root, 'crashes'))
let win
app.whenReady().then(async () => {
  win = new BrowserWindow({ width: 800, height: 600, show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  await win.loadURL(url)
  win.showInactive()
  writeFileSync(join(root, 'ax-before'), String(app.isAccessibilitySupportEnabled()), { flag: 'wx' })
}).catch(() => app.exit(1))
