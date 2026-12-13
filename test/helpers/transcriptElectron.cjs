const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const root = process.argv[2]
app.setPath('userData', root)
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 960, height: 720, webPreferences: { backgroundThrottling: false } })
  await win.loadFile(path.join(root, 'index.html'))
  const result = await win.webContents.executeJavaScript('window.benchmark()')
  const memory = app.getAppMetrics().find(m => m.pid === win.webContents.getOSProcessId()).memory
  console.log(process.versions.electron, result, memory)
  app.quit()
}).catch(error => {
  console.error(error)
  app.exit(1)
})
