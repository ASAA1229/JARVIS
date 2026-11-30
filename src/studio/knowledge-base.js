/* JARVIS Studio - Knowledge base view (E3:D4.24).
 * Upload documents, manage collections (approve / revoke / delete), run the unified index of all
 * approved JARVIS knowledge, try searches with BM25 / vector / fused scores, and configure
 * read-only connectors. Registers itself: window.JarvisStudio.registerView('knowledge', mountFn).
 * DOM nodes only (no innerHTML), so document text and errors can never inject markup.
 */
(function () {
  'use strict';
  var MAX_FILE_BYTES = 15 * 1024 * 1024;

  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === undefined || value === null || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'value') node.value = value;
      else if (key === 'checked') node.checked = Boolean(value);
      else if (key.slice(0, 2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    (children || []).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }
  function card(title, children) { return el('section', { class: 'card' }, [el('h3', { text: title })].concat(children || [])); }
  function badge(text, kind) { return el('span', { class: 'badge' + (kind ? ' ' + kind : ''), text: text }); }
  function num(value, digits) { return typeof value === 'number' ? value.toFixed(digits === undefined ? 3 : digits) : '-'; }
  function table(headers, rows) {
    return el('div', { class: 'table-wrap' }, [el('table', {}, [
      el('thead', {}, [el('tr', {}, headers.map(function (h) { return el('th', { text: h, scope: 'col' }); }))]),
      el('tbody', {}, rows.map(function (row) {
        return el('tr', {}, row.map(function (cell) { return el('td', {}, [cell instanceof Node ? cell : String(cell === null || cell === undefined ? '' : cell)]); }));
      }))
    ])]);
  }
  function field(label, input) { return el('label', { class: 'field' }, [el('span', { class: 'muted small', text: label }), input]); }
  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { var s = String(reader.result || ''); resolve(s.slice(s.indexOf(',') + 1)); };
      reader.onerror = function () { reject(new Error('The file could not be read.')); };
      reader.readAsDataURL(file);
    });
  }

  async function mount(container, ctx) {
    var api = ctx.api;
    var inner = el('div', { class: 'stack' });
    var note = el('div', { class: 'notice', hidden: true, role: 'status' });
    container.replaceChildren(note, inner);
    function say(message, isError) { note.hidden = !message; note.textContent = message || ''; note.className = 'notice' + (isError ? ' error' : ''); }
    async function guarded(button, fn) {
      if (button) button.disabled = true;
      try { await fn(); } catch (error) { say(error.message, true); } finally { if (button) button.disabled = false; }
    }

    // ---------- status ----------
    var statusCard = card('Status', []);
    async function renderStatus() {
      var s = await api('/api/rag/status');
      var emb = s.embedding || {};
      statusCard.replaceChildren(el('h3', { text: 'Status' }),
        el('p', {}, ['Store: ', badge(s.store), ' ', s.health && s.health.ok ? badge('healthy', 'ok') : badge('unhealthy', 'warn'), ' ', String(s.documents) + ' documents, ' + String(s.chunks) + ' chunks']),
        el('p', {}, ['Embeddings: ', badge(emb.model || 'none'), ' ', emb.available ? badge('hybrid search', 'ok') : badge('keyword-only', 'warn')]),
        emb.available ? null : el('p', { class: 'muted small', text: emb.reason || 'Embeddings are unavailable; search falls back to keywords.' }),
        table(['Adapter', 'State', 'Note'], (s.adapters || []).map(function (a) { return [a.kind + (a.selected ? ' (selected)' : ''), a.enabled ? 'enabled' : 'disabled', a.note]; })));
    }

    // ---------- upload ----------
    var fileInput = el('input', { type: 'file', accept: '.pdf,.docx,.md,.markdown,.txt,.html,.htm,.json,.csv' });
    var uploadCollection = el('input', { type: 'text', value: 'documents', 'aria-label': 'Collection', maxlength: '40' });
    var uploadProject = el('input', { type: 'text', 'aria-label': 'Project (optional)', maxlength: '80' });
    var uploadCard = card('Upload', [
      el('p', { class: 'muted small', text: 'PDF, DOCX, Markdown, text, HTML, JSON or CSV up to 15 MB. New collections start pending: approve them below before they are searchable.' }),
      field('File', fileInput), field('Collection', uploadCollection), field('Project', uploadProject),
      el('button', { type: 'button', class: 'btn primary', text: 'Upload', onclick: function (event) {
        guarded(event.target, async function () {
          var file = fileInput.files && fileInput.files[0];
          if (!file) throw new Error('Choose a file first.');
          if (file.size > MAX_FILE_BYTES) throw new Error('The file is larger than 15 MB.');
          var r = await api('/api/rag/ingest', { method: 'POST', body: { sourceName: file.name, collection: uploadCollection.value.trim(), project: uploadProject.value.trim() || undefined, documentBase64: await fileToBase64(file), replace: true } });
          say(r.duplicate ? 'Already indexed (unchanged).' : 'Indexed ' + r.chunkCount + ' chunks' + (r.embedded ? '.' : ' (keyword-only: embeddings unavailable).'));
          await Promise.all([renderCollections(), renderStatus()]);
        });
      } })
    ]);

    // ---------- collections ----------
    var collectionsCard = card('Collections', []);
    async function renderCollections() {
      var data = await api('/api/rag/collections');
      var rows = (data.collections || []).map(function (c) {
        var actions = el('div', { class: 'row' }, [
          c.approved
            ? el('button', { type: 'button', class: 'btn', text: 'Revoke', onclick: function (e) { guarded(e.target, async function () { await api('/api/rag/collections/revoke', { method: 'POST', body: { name: c.name } }); await renderCollections(); }); } })
            : el('button', { type: 'button', class: 'btn', text: 'Approve', onclick: function (e) { guarded(e.target, async function () { await api('/api/rag/collections/approve', { method: 'POST', body: { name: c.name } }); await renderCollections(); }); } }),
          el('button', { type: 'button', class: 'btn danger', text: 'Delete', onclick: function (e) {
            if (!window.confirm('Delete collection "' + c.name + '" and all of its documents?')) return;
            guarded(e.target, async function () { await api('/api/rag/collections/delete', { method: 'POST', body: { name: c.name, confirm: true } }); await Promise.all([renderCollections(), renderStatus()]); });
          } })
        ]);
        return [c.name, c.approved ? badge('approved', 'ok') : badge('pending', 'warn'), c.documents, c.chunks, actions];
      });
      collectionsCard.replaceChildren(el('h3', { text: 'Collections' }),
        el('p', { class: 'muted small', text: 'Only approved collections are ever retrieved. Pending material is never indexed into answers.' }),
        rows.length ? table(['Collection', 'Approval', 'Documents', 'Chunks', ''], rows) : el('p', { class: 'muted', text: 'No collections yet.' }));
    }

    // ---------- unified index ----------
    var indexCard = card('Unified index', []);
    async function renderIndex() {
      var data;
      try { data = await api('/api/rag/index'); } catch (error) { indexCard.replaceChildren(el('h3', { text: 'Unified index' }), el('p', { class: 'muted', text: error.message })); return; }
      var p = data.progress || { sources: [] };
      indexCard.replaceChildren(el('h3', { text: 'Unified index' }),
        el('p', { class: 'muted small', text: 'Indexes every approved source: episodes, browser pages, memory, Studio chats marked for knowledge, documents, approved code folders and the organization registry. Incremental by content hash; revoked or rejected items are removed.' }),
        table(['Source', 'Collection', 'State', 'Progress', 'Added', 'Updated', 'Unchanged', 'Removed', 'Failed'], p.sources.map(function (s) {
          return [s.label, s.collection, s.state + (s.error ? ': ' + s.error : ''), s.done + '/' + s.total, s.added, s.updated, s.unchanged, s.removed, s.failed];
        })),
        el('button', { type: 'button', class: 'btn primary', text: p.running ? 'Indexing...' : 'Reindex all', disabled: p.running, onclick: function (e) {
          guarded(e.target, async function () {
            await api('/api/rag/index/run', { method: 'POST', body: {} });
            var poll = setInterval(async function () {
              try { var d = await api('/api/rag/index'); if (!d.progress.running) { clearInterval(poll); await Promise.all([renderIndex(), renderCollections(), renderStatus()]); } else await renderIndex(); }
              catch (error) { clearInterval(poll); say(error.message, true); }
            }, 1500);
          });
        } }));
    }

    // ---------- search playground ----------
    var query = el('input', { type: 'search', placeholder: 'Ask the knowledge base...', 'aria-label': 'Search query', maxlength: '2000' });
    var kInput = el('input', { type: 'number', value: '5', min: '1', max: '50', 'aria-label': 'Results' });
    var recency = el('input', { type: 'checkbox' });
    var analyze = el('input', { type: 'checkbox' });
    var results = el('div', { class: 'stack' });
    var searchCard = card('Search playground', [
      el('div', { class: 'row' }, [query, field('k', kInput), el('label', {}, [recency, ' recency']), el('label', {}, [analyze, ' compare sources']),
        el('button', { type: 'button', class: 'btn primary', text: 'Search', onclick: function (e) {
          guarded(e.target, async function () {
            var r = await api('/api/rag/search', { method: 'POST', body: { query: query.value, k: Number(kInput.value) || 5, recency: recency.checked, analyze: analyze.checked } });
            var d = r.debug || {};
            var nodes = [el('p', { class: 'muted small', text: 'Mode: ' + d.mode + (d.reason ? ' (' + d.reason + ')' : '') + ' - ' + d.candidates + ' candidates, ' + d.bm25Hits + ' keyword hits, ' + d.vectorHits + ' vector hits.' })];
            if (!r.results.length) nodes.push(el('p', { class: 'muted', text: 'No approved knowledge matched.' }));
            r.results.forEach(function (c) {
              var cite = c.citation;
              nodes.push(el('article', { class: 'card' }, [
                el('b', { text: '[' + cite.n + '] ' + cite.source + (cite.section ? ' - ' + cite.section : '') + ' (chunk ' + cite.chunk + '/' + cite.totalChunks + ')' }),
                el('p', { class: 'muted small', text: 'BM25 ' + num(c.scores.bm25) + ' (rank ' + (c.scores.bm25Rank || '-') + ') | vector ' + num(c.scores.vector) + ' (rank ' + (c.scores.vectorRank || '-') + ') | fused ' + num(c.scores.fused) + ' | final ' + num(c.scores.final) + ' | ' + c.meta.collection }),
                el('pre', { class: 'small', text: c.content })
              ]));
            });
            if (r.analysis) nodes.push(el('pre', { class: 'small', text: r.analysis.promptBlock }));
            results.replaceChildren.apply(results, nodes);
          });
        } })]),
      results
    ]);

    // ---------- connectors ----------
    var connectorsCard = card('Connectors', []);
    var connectorJson = el('textarea', { rows: '7', 'aria-label': 'Connector JSON', spellcheck: 'false' });
    connectorJson.value = JSON.stringify({ id: 'wiki', kind: 'http-api', collection: 'wiki', baseUrl: 'http://127.0.0.1:8080', allowedPaths: ['/api/pages/*'], paths: ['/api/pages/home'], authEnv: 'JARVIS_RAG_CONNECTOR_WIKI_TOKEN' }, null, 2);
    async function renderConnectors() {
      var data = await api('/api/rag/connectors');
      connectorsCard.replaceChildren(el('h3', { text: 'Connectors' }),
        el('p', { class: 'muted small', text: 'Read-only. HTTP: GET only, allowlisted paths, self-hosted hosts, auth from a JARVIS_RAG_CONNECTOR_* environment variable (the value is never stored). SQL: SELECT only; SQLite works today, other drivers need dependency approval.' }),
        (data.connectors || []).length ? table(['Id', 'Kind', 'Collection', ''], data.connectors.map(function (c) {
          return [c.id, c.kind, c.collection, el('div', { class: 'row' }, [
            el('button', { type: 'button', class: 'btn', text: 'Sync', onclick: function (e) { guarded(e.target, async function () { var r = await api('/api/rag/connectors/sync', { method: 'POST', body: { id: c.id } }); var s = r.summary; say('Synced: ' + s.added + ' added, ' + s.updated + ' updated, ' + s.removed + ' removed, ' + s.failed.length + ' failed.'); await renderCollections(); }); } }),
            el('button', { type: 'button', class: 'btn danger', text: 'Remove', onclick: function (e) { guarded(e.target, async function () { await api('/api/rag/connectors/delete', { method: 'POST', body: { id: c.id } }); await renderConnectors(); }); } })
          ])];
        })) : el('p', { class: 'muted', text: 'No connectors configured.' }),
        field('Connector configuration (JSON)', connectorJson),
        el('button', { type: 'button', class: 'btn', text: 'Save connector', onclick: function (e) {
          guarded(e.target, async function () {
            var config;
            try { config = JSON.parse(connectorJson.value); } catch (error) { throw new Error('Connector configuration is not valid JSON.'); }
            await api('/api/rag/connectors', { method: 'POST', body: config });
            say('Connector saved. Its collection starts pending until you approve it.');
            await Promise.all([renderConnectors(), renderCollections()]);
          });
        } }));
    }

    inner.replaceChildren(statusCard, uploadCard, collectionsCard, indexCard, searchCard, connectorsCard);
    var loaders = [renderStatus, renderCollections, renderIndex, renderConnectors];
    await Promise.all(loaders.map(function (fn) { return fn().catch(function (error) { say(error.message, true); }); }));
  }

  if (window.JarvisStudio && window.JarvisStudio.registerView) window.JarvisStudio.registerView('knowledge', mount);
})();
