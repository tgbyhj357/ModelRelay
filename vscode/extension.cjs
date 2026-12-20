'use strict';
const vscode = require('vscode');
const http = require('node:http');
function deskAddress() {
  const port = vscode.workspace.getConfiguration('modelRelay').get('port',41931);
  if (!Number.isInteger(port) || port<1 || port>65535) throw Error('无效的 ModelRelay 端口。');
  return 'http://127.0.0.1:' + port;
}

function probe(address) {
  return new Promise(resolve => {
    const request = http.get(address + '/health', { agent: false }, response => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        raw += chunk;
        if (raw.length > 4096) { resolve('occupied'); response.destroy(); }
      });
      response.on('end', () => {
        try {
          const health = JSON.parse(raw);
          resolve(response.statusCode === 200 && health.app === 'modelrelay' && health.version === 1 && health.release===require('./package.json').version ? 'ready' : 'occupied');
        } catch { resolve('occupied'); }
      });
      response.on('error', () => resolve('occupied'));
    });
    const deadline = setTimeout(() => { resolve('occupied'); request.destroy(); }, 900);
    request.on('close', () => clearTimeout(deadline));
    request.on('error', error => resolve(error.code === 'ECONNREFUSED' ? 'missing' : 'occupied'));
  });
}

async function ensureDesk(address) {
  const status = await probe(address);
  if (status!=='ready') throw Error(status==='occupied'?'端口占用或版本不一致，请检查 ModelRelay 服务。':'请先在 ModelRelay 安装目录运行 npm run serve，再打开侧栏。');
}

function activate(context) {
  const address = deskAddress();
  const viewId = 'modelRelay.workspace';
  let connecting, opening, failedView;
  function connect() {
    connecting ??= ensureDesk(address).finally(() => { connecting = undefined; });
    return connecting;
  }
  async function resolveWebviewView(view) {
    const webview = view.webview;
    let disposed = false;
    view.onDidDispose(() => {
      disposed = true;
      if (failedView === view) failedView = undefined;
    });
    webview.options = { enableScripts: true, localResourceRoots: [] };
    const head = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${address}; style-src 'unsafe-inline';">
      <style>body{padding:0}p{padding:12px}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style></head>`;
    webview.html = head + '<body><p>正在连接本机工作台…</p></body></html>';
    try {
      await connect();
    } catch (error) {
      if (disposed) return;
      failedView = view;
      webview.html = head + '<body><p>请先在 ModelRelay 目录运行 npm run serve，再在命令面板再次执行“在右侧栏打开协作台”重试。</p></body></html>';
      void vscode.window.showErrorMessage('ModelRelay：' + error.message);
      return;
    }
    if (disposed) return;
    const dark = [vscode.ColorThemeKind.Dark, vscode.ColorThemeKind.HighContrast].includes(vscode.window.activeColorTheme.kind);
    webview.html = head + `<body><iframe title="ModelRelay" src="${address}/#sidebar-${dark ? 'dark' : 'light'}"
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups" allow="clipboard-write"></iframe></body></html>`;
  }
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(viewId, { resolveWebviewView },
      { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('modelRelay.sidebar', async () => {
      await vscode.commands.executeCommand(viewId + '.focus');
      if (failedView) {
        const view = failedView;
        failedView = undefined;
        await resolveWebviewView(view);
      }
    })
  );
  context.subscriptions.push(vscode.commands.registerCommand('modelRelay.open', async () => {
    if (opening) return opening;
    opening = (async () => {
      try {
        await vscode.window.withProgress({
          location: vscode.ProgressLocation.Window, title: '正在连接ModelRelay',
        }, connect);
        await vscode.commands.executeCommand('simpleBrowser.show', address + '/');
      } catch (error) {
        await vscode.window.showErrorMessage('ModelRelay：' + error.message);
      }
    })().finally(() => { opening = undefined; });
    return opening;
  }));
}

module.exports = { activate };
