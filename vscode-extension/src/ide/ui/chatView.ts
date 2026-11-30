import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

export const CHAT_VIEW_ID = 'jarvis.chat';

export interface ChatViewHandlers {
  onMessage(message: Record<string, unknown>): void;
  onAttach(post: (message: unknown) => void): void;
  onDetach(): void;
}

/** The chat panel: a webview view in the JARVIS activity-bar container. Scripts run only with a per-load nonce. */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(private readonly extensionUri: vscode.Uri, private readonly handlers: ChatViewHandlers) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((message: unknown) => {
      if (message && typeof message === 'object' && typeof (message as { type?: unknown }).type === 'string') this.handlers.onMessage(message as Record<string, unknown>);
    });
    this.handlers.onAttach((message) => { void view.webview.postMessage(message); });
    view.onDidDispose(() => { if (this.view === view) { this.view = undefined; this.handlers.onDetach(); } });
  }

  get visible(): boolean { return Boolean(this.view?.visible); }

  async reveal(): Promise<void> {
    if (this.view) this.view.show(false);
    else await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', file));
    const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('chat.css')}">
<title>JARVIS</title>
</head>
<body>
<div id="app">
  <header>
    <div class="brand">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity=".45"/><path d="M13.5 6.5v7a3.5 3.5 0 0 1-7 0"/><circle cx="18.2" cy="6.2" r="1.6" fill="currentColor" stroke="none"/></svg>
      <span>JARVIS</span>
    </div>
    <div class="seg" id="mode" role="group" aria-label="Mode">
      <button type="button" data-mode="chat" aria-pressed="true" title="Ask questions and run slash commands">Chat</button>
      <button type="button" data-mode="agent" aria-pressed="false" title="Plan and propose multi-file changes you approve">Agent</button>
    </div>
    <span class="spacer"></span>
    <button type="button" class="ghost" id="history" title="Conversations" aria-label="Show conversations">History</button>
    <button type="button" class="ghost" id="new" title="New chat" aria-label="New chat">New</button>
  </header>
  <div id="convs" role="list"></div>
  <div id="banner" role="status">
    JARVIS needs an IDE key to chat. Create one in JARVIS Studio (Learning page) or run <code>npm run ide-key -- create vscode</code>.
    <br><button type="button" class="primary" id="setkey">Set IDE key</button>
  </div>
  <div id="messages" aria-live="polite"></div>
  <div id="chips"></div>
  <div id="suggest" role="listbox" aria-label="Slash commands"></div>
  <footer>
    <div class="input">
      <textarea id="input" rows="2" placeholder="Ask JARVIS, or type / for commands" aria-label="Message"></textarea>
      <button type="button" class="primary" id="send">Send</button>
      <button type="button" id="stop" hidden>Stop</button>
    </div>
    <div class="hint" id="hint"></div>
  </footer>
</div>
<script nonce="${nonce}" src="${media('chat.js')}"></script>
</body>
</html>`;
  }
}
