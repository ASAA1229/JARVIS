const $ = (id) => document.getElementById(id);
const state = { apiBaseUrl: '', model: '', messages: [], view: 'chat' };

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function announce(message, error = false) {
  const status = $('auth-status');
  status.textContent = message;
  status.classList.toggle('error', error);
}

function showAuthMode(setupRequired) {
  $('setup-form').hidden = !setupRequired;
  $('login-form').hidden = setupRequired;
  announce(setupRequired
    ? 'Create the Studio owner account using the one-time setup code from the PC service.'
    : 'Sign in with the Studio password you created during setup.');
}

async function showWorkspace() {
  const config = await api('/api/standalone-studio/config');
  state.apiBaseUrl = config.apiBaseUrl;
  state.model = config.model;
  $('model-label').textContent = `Local model · ${config.model}`;
  $('auth').hidden = true;
  $('workspace').hidden = false;
  $('api-endpoint').textContent = `API endpoint: ${config.apiBaseUrl}`;
  renderMessages();
  await loadKeys();
}

function renderMessages() {
  const root = $('messages');
  root.replaceChildren();
  if (!state.messages.length) {
    const welcome = document.createElement('div');
    welcome.className = 'welcome';
    const heading = document.createElement('h2');
    heading.textContent = 'How can I help?';
    const text = document.createElement('p');
    text.className = 'muted';
    text.textContent = 'Messages go directly to the local model on your PC. This chat is held only in this page session.';
    welcome.append(heading, text);
    root.append(welcome);
    return;
  }
  for (const message of state.messages) {
    const item = document.createElement('article');
    item.className = `message ${message.role}`;
    item.textContent = message.content;
    root.append(item);
  }
  root.scrollTop = root.scrollHeight;
}

async function loadKeys() {
  const root = $('keys-list');
  root.replaceChildren();
  try {
    const { clients } = await api('/api/standalone-studio/keys');
    if (!clients.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No API keys yet.';
      root.append(empty);
      return;
    }
    for (const client of clients.slice().reverse()) {
      const card = document.createElement('article');
      card.className = 'key-card';
      const details = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = client.name;
      const metadata = document.createElement('small');
      metadata.textContent = `${client.revokedAt ? 'Revoked' : 'Active'} · created ${new Date(client.createdAt).toLocaleString()} · ${client.usage?.requests ?? 0} requests`;
      details.append(name, metadata);
      card.append(details);
      if (!client.revokedAt) {
        const revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.className = 'button';
        revoke.textContent = 'Revoke';
        revoke.addEventListener('click', async () => {
          if (!window.confirm(`Revoke the API key "${client.name}"? This takes effect immediately.`)) return;
          revoke.disabled = true;
          try {
            await api(`/api/standalone-studio/keys/${encodeURIComponent(client.id)}`, { method: 'DELETE' });
            await loadKeys();
          } catch (error) {
            revoke.disabled = false;
            showNotice(error.message, true);
          }
        });
        card.append(revoke);
      }
      root.append(card);
    }
  } catch (error) {
    showNotice(error.message, true);
  }
}

function showNotice(message, error = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = !message;
}

async function authenticate(path, fields) {
  const button = document.querySelector(`#${path.endsWith('/setup') ? 'setup-form' : 'login-form'} button[type="submit"]`);
  button.disabled = true;
  try {
    await api(path, { method: 'POST', body: fields });
    $('setup-password').value = '';
    $('login-password').value = '';
    $('setup-code').value = '';
    await showWorkspace();
  } catch (error) {
    announce(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function initialize() {
  try {
    const { setupRequired } = await api('/api/standalone-studio/auth/status');
    if (setupRequired) {
      showAuthMode(true);
      return;
    }
    const { authenticated } = await api('/api/standalone-studio/auth/session');
    if (authenticated) {
      await showWorkspace();
      return;
    }
    showAuthMode(false);
  } catch (error) {
    announce(`Studio service is unavailable: ${error.message}`, true);
  }
}

$('setup-form').addEventListener('submit', (event) => {
  event.preventDefault();
  authenticate('/api/standalone-studio/auth/setup', {
    setupCode: $('setup-code').value,
    password: $('setup-password').value,
  });
});

$('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  authenticate('/api/standalone-studio/auth/login', { password: $('login-password').value });
});

$('signout').addEventListener('click', async () => {
  try {
    await api('/api/standalone-studio/auth/logout', { method: 'POST' });
    state.messages = [];
    $('workspace').hidden = true;
    $('auth').hidden = false;
    showAuthMode(false);
  } catch (error) {
    showNotice(error.message, true);
  }
});

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  state.view = tab.dataset.view;
  document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item === tab));
  $('chat-view').hidden = state.view !== 'chat';
  $('keys-view').hidden = state.view !== 'keys';
  if (state.view === 'keys') loadKeys();
}));

$('chat-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const prompt = $('prompt');
  const text = prompt.value.trim();
  if (!text) return;
  const send = $('chat-form').querySelector('button[type="submit"]');
  send.disabled = true;
  $('chat-status').textContent = 'Waiting for the local model…';
  state.messages.push({ role: 'user', content: text });
  prompt.value = '';
  renderMessages();
  try {
    const { reply } = await api('/api/standalone-studio/chat', {
      method: 'POST',
      body: { messages: state.messages.slice(-20) },
    });
    state.messages.push({ role: 'assistant', content: reply });
    renderMessages();
    $('chat-status').textContent = '';
  } catch (error) {
    showNotice(error.message, true);
    $('chat-status').textContent = '';
  } finally {
    send.disabled = false;
    prompt.focus();
  }
});

$('create-key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const nameInput = $('key-name');
  const name = nameInput.value.trim().toLowerCase();
  const button = $('create-key-form').querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api('/api/standalone-studio/keys', { method: 'POST', body: { name } });
    $('new-key').textContent = result.apiKey;
    $('key-endpoint').textContent = `API endpoint: ${result.apiBaseUrl}`;
    $('key-dialog').showModal();
    nameInput.value = '';
    await loadKeys();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('copy-key').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('new-key').textContent);
    $('copy-key').textContent = 'Copied';
  } catch {
    showNotice('Clipboard access was blocked. Select and copy the key manually.', true);
  }
});
$('close-key').addEventListener('click', () => {
  $('new-key').textContent = '';
  $('key-dialog').close();
});

initialize();
