/* JARVIS for VS Code chat webview. Plain JS, no libraries. All text is inserted with textContent (never innerHTML). */
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const els = { messages: $('messages'), input: $('input'), send: $('send'), stop: $('stop'), chips: $('chips'), suggest: $('suggest'), convs: $('convs'), banner: $('banner'), mode: $('mode'), hint: $('hint') };

  let state = { conversations: [], activeId: null, messages: [], commands: [], mode: 'chat', keySet: false, busy: false, context: { file: null, selection: null }, indexFiles: 0 };
  let chips = { file: true, selection: true, extra: [] };
  const streams = new Map();
  let suggestions = [];
  let suggestIndex = 0;

  const el = (tag, props, children) => {
    const node = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) { if (k === 'class') node.className = v; else if (k === 'text') node.textContent = v; else if (k.startsWith('on')) node.addEventListener(k.slice(2), v); else node.setAttribute(k, v); }
    for (const child of children || []) node.append(child);
    return node;
  };
  const post = (message) => vscode.postMessage(message);

  // ---------- markdown (safe, DOM-built) ----------
  const SHELL = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'terminal']);

  function inline(text) {
    const frag = document.createDocumentFragment();
    const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\(jarvis-open:[^)\s]+\))/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > last) frag.append(text.slice(last, match.index));
      const token = match[0];
      if (match[1]) frag.append(el('code', { class: 'inline', text: token.slice(1, -1) }));
      else if (match[2]) frag.append(el('strong', { text: token.slice(2, -2) }));
      else if (match[3]) frag.append(el('em', { text: token.slice(1, -1) }));
      else {
        const parts = /^\[([^\]]+)\]\(jarvis-open:([^)\s]+)\)$/.exec(token);
        const target = parts[2];
        const link = el('a', { class: 'open', role: 'link', tabindex: '0', text: parts[1], title: 'Open ' + target });
        const open = () => { const m = /^(.*?)(?::(\d+))?$/.exec(target); post({ type: 'openFile', path: m[1], line: m[2] ? Number(m[2]) : 1 }); };
        link.addEventListener('click', open);
        link.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
        frag.append(link);
      }
      last = match.index + token.length;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function blocks(text, root) {
    const lines = text.split('\n');
    let paragraph = [];
    let list = null;
    const flushP = () => { if (paragraph.length) { const p = el('p'); paragraph.forEach((line, i) => { if (i) p.append(el('br')); p.append(inline(line)); }); root.append(p); paragraph = []; } };
    const flushL = () => { if (list) { root.append(list); list = null; } };
    for (const line of lines) {
      let m;
      if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { flushP(); flushL(); root.append(el('h' + m[1].length, null, [inline(m[2])])); }
      else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { flushP(); if (!list || list.tagName !== 'UL') { flushL(); list = el('ul'); } list.append(el('li', null, [inline(m[1])])); }
      else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) { flushP(); if (!list || list.tagName !== 'OL') { flushL(); list = el('ol'); } list.append(el('li', null, [inline(m[1])])); }
      else if ((m = /^>\s?(.*)$/.exec(line))) { flushP(); flushL(); root.append(el('blockquote', null, [inline(m[1])])); }
      else if (!line.trim()) { flushP(); flushL(); }
      else { flushL(); paragraph.push(line); }
    }
    flushP(); flushL();
  }

  function codeBlock(lang, code, index, message, closed) {
    const isDiff = lang === 'diff' || lang === 'patch' || /^--- .+\n\+\+\+ .+/m.test(code);
    if (lang === 'jarvis-edits') return editsBlock(code, index, message, closed);
    const bar = el('div', { class: 'bar' }, [el('span', { class: 'lang', text: lang || 'code' })]);
    const pre = el('pre');
    const codeEl = el('code');
    if (isDiff) code.split('\n').forEach((line, i) => { const span = el('span', { class: line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : '', text: line }); if (i) codeEl.append('\n'); codeEl.append(span); });
    else codeEl.textContent = code;
    pre.append(codeEl);
    if (closed && message.id) {
      const act = (action) => post({ type: 'blockAction', messageId: message.id, index, action });
      const button = (label, action, title, primary) => bar.append(el('button', { class: primary ? 'primary' : '', text: label, title, onclick: () => act(action) }));
      button('Copy', 'copy', 'Copy to clipboard');
      if (SHELL.has(lang)) {
        button(message.kind === 'deploy' ? 'Run...' : 'Run', 'run', message.kind === 'deploy' ? 'Asks you to confirm this command' : 'Run in a VS Code terminal', true);
      } else {
        if (message.kind === 'commit' && index === message.commitIndex) button('Commit', 'commit', 'Commit the staged changes with this message (asks first)', true);
        else { button('Insert', 'insert', 'Insert at the cursor'); button('Apply', 'apply', isDiff ? 'Review as a diff, then apply' : 'Replace the selection (or file) after a diff review'); }
      }
    }
    return el('div', { class: 'code' }, [bar, pre]);
  }

  function editsBlock(code, index, message, closed) {
    const box = el('div', { class: 'code edits' }, [el('div', { class: 'bar' }, [el('span', { class: 'lang', text: 'proposed changes' })])]);
    let plan = null;
    try { plan = JSON.parse(code); } catch (e) { /* still streaming or malformed */ }
    if (!plan || !Array.isArray(plan.edits)) { box.append(el('p', { class: 'meta', text: closed ? 'The proposal could not be read.' : 'Preparing changes...' })); return box; }
    const list = el('ul');
    for (const edit of plan.edits.slice(0, 30)) list.append(el('li', { text: String(edit.action) + ' ' + String(edit.path) }));
    for (const command of (plan.commands || []).slice(0, 8)) list.append(el('li', { text: 'command (needs approval): ' + String(command.command) }));
    box.append(list);
    if (closed && !message.agent && message.id) box.firstChild.append(el('button', { class: 'primary', text: 'Review changes', onclick: () => post({ type: 'reviewEdits', messageId: message.id }) }));
    return box;
  }

  function renderMarkdown(text, message, streaming) {
    const root = el('div', { class: 'body' });
    const pattern = /```([^\n`]*)\n([\s\S]*?)(```|$)/g;
    let last = 0;
    let index = 0;
    for (const match of text.matchAll(pattern)) {
      const closed = match[3] === '```';
      if (!closed && !streaming) continue;
      if (match.index > last) blocks(text.slice(last, match.index), root);
      const lang = (match[1] || '').trim().split(/\s+/)[0].toLowerCase();
      root.append(codeBlock(lang, match[2].replace(/\n$/, ''), closed ? index : -1, message, closed));
      if (closed) index += 1;
      last = match.index + match[0].length;
    }
    if (last < text.length) blocks(text.slice(last), root);
    return root;
  }

  // ---------- messages ----------
  function messageNode(message, streaming) {
    const kind = message.kind === 'notice' || message.kind === 'error' ? message.kind : '';
    const who = el('div', { class: 'who' }, [el('span', { text: message.role === 'user' ? 'You' : 'JARVIS' })]);
    if (message.role === 'assistant' && message.model) who.append(el('span', { class: 'pill' + (message.local ? ' local' : ''), text: (message.local ? 'local ' : 'cloud ') + message.model }));
    if (message.command) who.append(el('span', { class: 'pill', text: '/' + message.command }));
    const body = message.role === 'user' ? el('div', { class: 'body', text: message.content }) : renderMarkdown(message.content, message, streaming);
    if (streaming) body.classList.add('cursor');
    const node = el('div', { class: 'msg ' + message.role + ' ' + kind, 'data-id': message.id }, [who, body]);
    if (message.sources && message.sources.length) node.append(el('div', { class: 'meta', text: 'Sources: ' + message.sources.join(', ') }));
    return node;
  }

  function renderMessages() {
    els.messages.replaceChildren();
    if (!state.messages.length) {
      els.messages.append(el('div', { class: 'empty' }, [
        el('p', { text: 'Ask about your code, or type / for commands.' }),
        el('p', {}, [document.createTextNode('Try '), el('code', { text: '/explain' }), document.createTextNode(', '), el('code', { text: '/review' }), document.createTextNode(', '), el('code', { text: '/fix' }), document.createTextNode(' or switch to Agent mode for multi-file changes.')]),
        el('p', { text: 'Nothing is applied or run until you approve it.' }),
      ]));
    }
    for (const message of state.messages) els.messages.append(messageNode(message, false));
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function renderConvs() {
    els.convs.replaceChildren();
    for (const c of state.conversations) {
      const row = el('div', { class: 'conv' + (c.id === state.activeId ? ' active' : ''), role: 'button', tabindex: '0' }, [
        el('span', { class: 'title', text: c.title }), el('span', { class: 'when', text: new Date(c.updatedAt).toLocaleDateString() }),
        el('button', { class: 'ghost', title: 'Delete chat', 'aria-label': 'Delete chat ' + c.title, text: 'x', onclick: (e) => { e.stopPropagation(); post({ type: 'deleteConversation', id: c.id }); } }),
      ]);
      const open = () => { els.convs.classList.remove('open'); post({ type: 'openConversation', id: c.id }); };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
      els.convs.append(row);
    }
    if (!state.conversations.length) els.convs.append(el('div', { class: 'empty', text: 'No chats yet.' }));
  }

  function renderChips() {
    els.chips.replaceChildren();
    const toggle = (label, on, flip) => els.chips.append(el('button', { class: 'chip', 'aria-pressed': String(on), title: 'Click to include or exclude', onclick: flip }, [el('span', { text: label })]));
    if (state.context.file) toggle('@ ' + state.context.file, chips.file, () => { chips.file = !chips.file; renderChips(); });
    if (state.context.selection) toggle('selection ' + state.context.selection, chips.selection, () => { chips.selection = !chips.selection; renderChips(); });
    chips.extra.forEach((chip, i) => els.chips.append(el('span', { class: 'chip' }, [el('span', { text: '@' + chip.kind + ' ' + chip.value }), el('button', { class: 'x ghost', 'aria-label': 'Remove ' + chip.value, text: 'x', onclick: () => { chips.extra.splice(i, 1); renderChips(); } })])));
    for (const kind of ['file', 'folder', 'symbol']) els.chips.append(el('button', { class: 'add-chip', text: '+ @' + kind, title: 'Add a ' + kind + ' to the context', onclick: () => post({ type: 'pickChip', kind }) }));
  }

  function renderHeader() {
    for (const button of els.mode.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
    els.banner.classList.toggle('show', !state.keySet);
    els.send.hidden = state.busy;
    els.stop.hidden = !state.busy;
    els.input.disabled = false;
    els.hint.textContent = state.mode === 'agent' ? 'Agent mode: proposes a plan and file changes; you approve each file and each command.' : 'Enter to send, Shift+Enter for a new line. Index: ' + state.indexFiles + ' files.';
  }

  function renderAll() { renderHeader(); renderConvs(); renderChips(); renderMessages(); }

  // ---------- slash suggestions ----------
  function updateSuggest() {
    const value = els.input.value;
    const match = /^\/([a-z0-9-]*)$/i.exec(value);
    suggestions = match ? state.commands.filter((c) => c.id.startsWith(match[1].toLowerCase())).slice(0, 30) : [];
    suggestIndex = 0;
    els.suggest.replaceChildren();
    suggestions.forEach((c, i) => {
      const row = el('div', { class: i === 0 ? 'sel' : '', role: 'option' }, [el('span', { class: 'id', text: '/' + c.id }), el('span', { class: 'desc', text: c.description })]);
      row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); });
      els.suggest.append(row);
    });
    els.suggest.classList.toggle('open', suggestions.length > 0);
  }
  function pick(i) { const c = suggestions[i]; if (!c) return; els.input.value = '/' + c.id + ' '; els.suggest.classList.remove('open'); suggestions = []; els.input.focus(); }
  function moveSuggest(delta) {
    suggestIndex = (suggestIndex + delta + suggestions.length) % suggestions.length;
    [...els.suggest.children].forEach((row, i) => row.classList.toggle('sel', i === suggestIndex));
    els.suggest.children[suggestIndex].scrollIntoView({ block: 'nearest' });
  }

  function send() {
    const text = els.input.value.trim();
    if (!text || state.busy) return;
    post({ type: 'send', text, mode: state.mode, chips });
    els.input.value = '';
    updateSuggest();
  }

  els.input.addEventListener('input', updateSuggest);
  els.input.addEventListener('keydown', (e) => {
    if (suggestions.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSuggest(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveSuggest(-1); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pick(suggestIndex); return; }
      if (e.key === 'Escape') { els.suggest.classList.remove('open'); suggestions = []; return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  els.send.addEventListener('click', send);
  els.stop.addEventListener('click', () => post({ type: 'stop' }));
  $('new').addEventListener('click', () => post({ type: 'newConversation' }));
  $('history').addEventListener('click', () => els.convs.classList.toggle('open'));
  $('setkey').addEventListener('click', () => post({ type: 'setKey' }));
  for (const button of els.mode.querySelectorAll('button')) button.addEventListener('click', () => post({ type: 'setMode', mode: button.dataset.mode }));

  // ---------- host messages ----------
  window.addEventListener('message', (event) => {
    const message = event.data;
    switch (message.type) {
      case 'state': state = Object.assign(state, message.state); renderAll(); break;
      case 'context': state.context = message.context; state.indexFiles = message.indexFiles ?? state.indexFiles; renderChips(); renderHeader(); break;
      case 'addChip': if (!chips.extra.some((c) => c.kind === message.chip.kind && c.value === message.chip.value) && chips.extra.length < 8) chips.extra.push(message.chip); renderChips(); break;
      case 'busy': state.busy = message.value; renderHeader(); break;
      case 'append': state.messages.push(message.message); els.messages.querySelector('.empty')?.remove(); els.messages.append(messageNode(message.message, false)); els.messages.scrollTop = els.messages.scrollHeight; break;
      case 'streamStart': { const m = Object.assign({ role: 'assistant', content: '' }, message.message); streams.set(m.id, m); els.messages.querySelector('.empty')?.remove(); els.messages.append(messageNode(m, true)); els.messages.scrollTop = els.messages.scrollHeight; break; }
      case 'streamDelta': {
        const m = streams.get(message.id); if (!m) break;
        m.content += message.text;
        if (message.meta) Object.assign(m, message.meta);
        const old = els.messages.querySelector('[data-id="' + CSS.escape(message.id) + '"]');
        const near = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 80;
        if (old) old.replaceWith(messageNode(m, true));
        if (near) els.messages.scrollTop = els.messages.scrollHeight;
        break;
      }
      case 'streamEnd': {
        streams.delete(message.message.id);
        const idx = state.messages.findIndex((m) => m.id === message.message.id);
        if (idx >= 0) state.messages[idx] = message.message; else state.messages.push(message.message);
        const old = els.messages.querySelector('[data-id="' + CSS.escape(message.message.id) + '"]');
        const node = messageNode(message.message, false);
        if (old) old.replaceWith(node); else els.messages.append(node);
        break;
      }
      case 'focusInput': els.input.focus(); break;
      case 'prefill': els.input.value = message.text; updateSuggest(); els.input.focus(); break;
      default: break;
    }
  });
  post({ type: 'ready' });
})();
