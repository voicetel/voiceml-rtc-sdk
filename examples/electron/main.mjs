// Electron main process: one window, microphone access for it, and the
// token fetch.
//
// The renderer asks for a token over IPC (see preload.cjs) instead of
// calling the token server itself, so the server's address and any
// credentials it needs stay in the main process.

import { app, BrowserWindow, ipcMain, session } from 'electron';
import { fileURLToPath } from 'node:url';

// Where to get tokens: the token-server example by default.
const TOKEN_URL = process.env.VOICEML_TOKEN_URL || 'http://localhost:3000/api/voiceml/token';

ipcMain.handle('voiceml:token', async (_event, identity) => {
  const url = new URL(TOKEN_URL);
  url.searchParams.set('identity', String(identity));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Token server answered ${response.status}`);
  const { token } = await response.json();
  return token;
});

function createWindow() {
  const window = new BrowserWindow({
    width: 720,
    height: 520,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      // The defaults, spelled out: the page gets no Node.js access.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.loadFile(fileURLToPath(new URL('./dist/index.html', import.meta.url)));
}

app.whenReady().then(() => {
  // Grant the microphone (and nothing else) to the app's own pages.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission === 'media' && webContents.getURL().startsWith('file://'));
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
