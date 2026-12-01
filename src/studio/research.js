/* JARVIS Studio - Research and Knowledge views.
 * Registers both views with the Studio shell (like code/code.js):
 *   window.JarvisStudio.registerView('research', mountResearch)
 *   window.JarvisStudio.registerView('knowledge', mountKnowledge)
 * All text is written with textContent (never innerHTML): sources and answers are untrusted data.
 * Nothing is learned from here without the owner approving a pending proposal.
 */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var TIER_NAMES = { 1: 'Official docs', 2: 'Government', 3: 'Vendor docs', 4: 'Organization', 5: 'Academic', 6: 'Tech blog', 7: 'Community', 8: 'Social', 9: 'Unclassified' };
  var TYPE_COLORS = {
    Role: '#8a5cf6', Team: '#8a5cf6', User: '#8a5cf6', Project: '#2f55d4', Repository: '#0f8b8d', Document: '#6b7a99', API: '#d9822b',
    DataDomain: '#17794b', Terminology: '#b3261e', BusinessProcess: '#a0409f', Episode: '#7a6a2f', ResearchSource: '#4b7bb5'
  };

  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === undefined || value === null || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.slice(0, 2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    (children || []).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function api(ctx, path, options) { return ctx.api(path, options || {}); }
  function stepUp(path, body) { return window.JarvisStudio.stepUpPost(path, body || {}); }
  function fmtDate(value) { if (!value) return 'unknown'; var d = new Date(value); return isNaN(d.getTime()) ? 'unknown' : d.toISOString().slice(0, 10); }
  function loadStyles() {
    if (document.getElementById('research-styles')) return;
    var link = document.createElement('link');
    link.id = 'research-styles'; link.rel = 'stylesheet'; link.href = '/studio/research.css';
    document.head.appendChild(link);
  }
  function card(title, children) { return el('section', { class: 'rk-card' }, [el('h3', { text: title })].concat(children || [])); }
  function badge(text, kind) { return el('span', { class: 'rk-badge ' + (kind || ''), text: text }); }
  function button(text, onclick, cls) { return el('button', { type: 'button', class: 'btn small ' + (cls || ''), text: text, onclick: onclick }); }
  function field(label, control) { return el('label', { class: 'rk-field' }, [el('span', { text: label }), control]); }

  // =====================================================================================
  // Research view
  // =====================================================================================
  function mountResearch(container, ctx) {
    loadStyles();
    clear(container);
    var state = { session: null, busy: false };

    var question = el('textarea', { rows: '3', maxlength: '1000', placeholder: 'Ask a research question. The answer is written by your local model from the gathered sources only.' });
    var urls = el('textarea', { rows: '2', maxlength: '2000', placeholder: 'Optional: URLs to read, one per line (only allowlisted hosts are fetched)' });
    var external = el('input', { type: 'checkbox', checked: true });
    var planBox = el('div', { class: 'rk-plan', 'aria-live': 'polite' });
    var resultBox = el('div', { class: 'rk-result', 'aria-live': 'polite' });
    var historyBox = el('div', { class: 'rk-history' });
    var providersBox = el('div', { class: 'rk-providers' });
    var askBtn = button('Research', function () { ask(); }, 'primary');
    var planBtn = button('Preview plan', function () { plan(); });

    function urlList() {
      return urls.value.split(/\s+/).map(function (u) { return u.trim(); }).filter(Boolean).slice(0, 5);
    }
    function setBusy(busy) { state.busy = busy; askBtn.disabled = busy; planBtn.disabled = busy; askBtn.textContent = busy ? 'Researching...' : 'Research'; }

    function plan() {
      var text = question.value.trim();
      if (text.length < 3) { ctx.notice('Type a question first.', 'error'); return; }
      api(ctx, '/api/research/plan', { method: 'POST', body: { query: text } }).then(function (data) { renderPlan(data.plan, data.sensitivity, data.freshnessWindowDays); })
        .catch(function (error) { ctx.notice(error.message, 'error'); });
    }

    function renderPlan(items, sensitivity, windowDays) {
      clear(planBox);
      planBox.appendChild(card('Search plan', [
        el('p', { class: 'muted small', text: 'Topic sensitivity: ' + sensitivity + (windowDays ? ' (sources older than ' + windowDays + ' days count as stale)' : '') }),
        el('ol', {}, items.map(function (item) { return el('li', { text: item.question }); }))
      ]));
    }

    function ask() {
      var text = question.value.trim();
      if (text.length < 3) { ctx.notice('Type a question first.', 'error'); return; }
      ctx.notice('');
      setBusy(true);
      clear(resultBox);
      resultBox.appendChild(el('p', { class: 'muted', text: 'Planning, gathering sources, comparing claims and asking the local model...' }));
      api(ctx, '/api/research/plan', { method: 'POST', body: { query: text } }).then(function (data) { renderPlan(data.plan, data.sensitivity, data.freshnessWindowDays); }).catch(function () {});
      api(ctx, '/api/research/ask', { method: 'POST', body: { query: text, urls: urlList(), external: external.checked } })
        .then(function (data) { state.session = data.session; renderSession(data.session); loadHistory(); })
        .catch(function (error) { clear(resultBox); ctx.notice(error.message, 'error'); })
        .then(function () { setBusy(false); });
    }

    function scoreCell(source) {
      var details = el('div', { class: 'rk-breakdown', hidden: true }, [
        el('p', { class: 'small', text: source.score.explanation }),
        el('table', { class: 'rk-mini' }, [el('tbody', {}, Object.keys(source.score.components).map(function (key) {
          var c = source.score.components[key];
          return el('tr', {}, [el('th', { text: key }), el('td', { text: Math.round(c.value * 100) + '%' }), el('td', { text: '+' + c.points }), el('td', { class: 'muted', text: c.note })]);
        }))]),
        el('p', { class: 'small muted', text: 'Classification: ' + source.classificationReason })
      ]);
      var toggle = el('button', { type: 'button', class: 'rk-score', 'aria-expanded': 'false', text: String(source.score.total) + ' / 100', onclick: function () {
        details.hidden = !details.hidden; toggle.setAttribute('aria-expanded', String(!details.hidden));
      } });
      return el('td', {}, [toggle, details]);
    }

    function verifyButtons(source) {
      function mark(status) {
        return button(status === 'verified' ? 'Verify' : 'Dispute', function () {
          stepUp('/api/research/verify', { sessionId: state.session.id, sourceId: source.id, status: source.validation === status ? 'unverified' : status })
            .then(function () { source.validation = source.validation === status ? 'unverified' : status; ctx.notice('Saved. It applies to future research that gathers this source.', 'ok'); renderSession(state.session); })
            .catch(function (error) { ctx.notice(error.message, 'error'); });
        });
      }
      return el('div', { class: 'rk-actions' }, [mark('verified'), mark('disputed')]);
    }

    function sourcesTable(session) {
      if (!session.sources.length) return el('p', { class: 'muted', text: 'No sources were gathered.' });
      var head = el('thead', {}, [el('tr', {}, ['#', 'Source', 'Tier', 'Reliability', 'Date', 'Flags', 'Your validation'].map(function (t) { return el('th', { scope: 'col', text: t }); }))]);
      var body = el('tbody', {}, session.sources.map(function (source) {
        var title = source.url && /^https?:\/\//.test(source.url) ? el('a', { href: source.url, target: '_blank', rel: 'noopener noreferrer nofollow', text: source.title }) : el('span', { text: source.title });
        var flags = [];
        if (source.outdated) flags.push(badge('outdated', 'warn'));
        session.conflicts.forEach(function (c) { if ((c.a.sourceId === source.id || c.b.sourceId === source.id) && !flags.some(function (f) { return f.textContent.indexOf('conflict') === 0; })) flags.push(badge('conflict', 'bad')); });
        if (!source.n) flags.push(badge('not used', 'muted'));
        return el('tr', {}, [
          el('td', { text: source.n ? '[' + source.n + ']' : '-' }),
          el('td', {}, [title, el('div', { class: 'small muted', text: source.origin + (source.outdatedReason ? ' - ' + source.outdatedReason : '') })]),
          el('td', {}, [badge('T' + source.tier, 'tier' + source.tier), el('span', { class: 'small', text: ' ' + (TIER_NAMES[source.tier] || '') })]),
          scoreCell(source),
          el('td', { text: fmtDate(source.date) }),
          el('td', {}, flags),
          el('td', {}, [badge(source.validation, source.validation === 'verified' ? 'ok' : source.validation === 'disputed' ? 'bad' : 'muted'), verifyButtons(source)])
        ]);
      }));
      return el('div', { class: 'rk-table-wrap' }, [el('table', { class: 'rk-table' }, [head, body])]);
    }

    function conflictsList(session) {
      if (!session.conflicts.length) return el('p', { class: 'muted small', text: 'No conflicting statements were detected between sources.' });
      var byId = {}; session.sources.forEach(function (s) { byId[s.id] = s; });
      return el('ul', { class: 'rk-conflicts' }, session.conflicts.map(function (c) {
        var a = byId[c.a.sourceId], b = byId[c.b.sourceId];
        var newer = c.possiblySupersededSourceId && byId[c.possiblySupersededSourceId];
        return el('li', {}, [
          el('strong', { text: c.kind + ': ' + c.detail }),
          el('div', { class: 'small', text: (a && a.n ? '[' + a.n + '] ' : '') + c.a.text }),
          el('div', { class: 'small', text: (b && b.n ? '[' + b.n + '] ' : '') + c.b.text }),
          newer ? el('div', { class: 'small muted', text: 'The older source (' + newer.title + ') may be superseded.' }) : null
        ]);
      }));
    }

    function answerView(session) {
      if (session.status !== 'answered' || !session.answer) {
        return card('Answer', [el('div', { class: 'notice', text: session.insufficientReason || 'There was not enough evidence to answer.' }),
          el('p', { class: 'muted small', text: 'JARVIS will not answer from memory or invent sources. Try adding URLs, approving more documents, or narrowing the question.' })]);
      }
      var byN = {}; session.sources.forEach(function (s) { if (s.n) byN[s.n] = s; });
      var sentences = session.answer.sentences.map(function (s) {
        var parts = [el('span', { text: s.text.replace(/\s*\[\d+\]/g, '') + ' ' })];
        s.citations.forEach(function (n) {
          var src = byN[n];
          parts.push(el('a', { class: 'rk-cite', href: '#', title: src ? src.title : '', text: '[' + n + ']', onclick: function (event) { event.preventDefault(); ctx.notice('[' + n + '] ' + (src ? src.title + (src.url ? ' - ' + src.url : '') : ''), 'ok'); } }));
        });
        parts.push(badge(s.level + ' ' + Math.round(s.confidence * 100) + '%', s.level === 'high' ? 'ok' : s.level === 'medium' ? 'warn' : 'bad'));
        if (s.flags.length) parts.push(el('span', { class: 'small muted', text: ' ' + s.flags.join('; ') }));
        return el('p', { class: 'rk-sentence' }, parts);
      });
      var saveBtn = button(session.proposalId ? 'Saved for approval' : 'Save to knowledge', function () {
        api(ctx, '/api/research/sessions/' + session.id + '/save', { method: 'POST', body: {} })
          .then(function (data) { session.proposalId = data.proposal.id; ctx.notice('Saved as a pending proposal. Approve it on the Knowledge page before it is used.', 'ok'); renderSession(session); })
          .catch(function (error) { ctx.notice(error.message, 'error'); });
      }, 'primary');
      saveBtn.disabled = Boolean(session.proposalId);
      return card('Answer', sentences.concat([
        el('p', { class: 'muted small', text: 'Model: ' + session.answer.model + '. Confidence comes from source reliability, agreement and how closely each sentence matches its cited text, not from the model.' }),
        saveBtn
      ]));
    }

    function renderSession(session) {
      clear(resultBox);
      renderPlan(session.plan, session.sensitivity);
      resultBox.appendChild(card('Sources (' + session.sources.length + ')', [
        el('p', { class: 'muted small', text: 'Providers used: ' + (session.providersUsed.join(', ') || 'none') + (session.providersSkipped.length ? '. Skipped: ' + session.providersSkipped.map(function (p) { return p.id + ' (' + p.reason + ')'; }).join(', ') : '') }),
        session.notes.length ? el('ul', { class: 'small muted' }, session.notes.map(function (n) { return el('li', { text: n }); })) : null,
        sourcesTable(session)
      ]));
      resultBox.appendChild(card('Conflicts and outdated statements', [conflictsList(session)]));
      resultBox.appendChild(answerView(session));
    }

    function loadHistory() {
      api(ctx, '/api/research/sessions').then(function (data) {
        clear(historyBox);
        historyBox.appendChild(card('History', data.sessions.length ? [el('ul', { class: 'rk-list' }, data.sessions.slice(0, 20).map(function (s) {
          return el('li', {}, [
            el('button', { type: 'button', class: 'rk-link', text: s.query, onclick: function () {
              api(ctx, '/api/research/sessions/' + s.id).then(function (d) { state.session = d.session; question.value = d.session.query; renderSession(d.session); }).catch(function (e) { ctx.notice(e.message, 'error'); });
            } }),
            el('span', { class: 'small muted', text: ' ' + fmtDate(s.createdAt) + ' - ' + s.status + ' - ' + s.sourceCount + ' sources' })
          ]);
        }))] : [el('p', { class: 'muted small', text: 'No research yet.' })]));
      }).catch(function () {});
    }

    function loadProviders() {
      api(ctx, '/api/research/providers').then(function (data) {
        clear(providersBox);
        providersBox.appendChild(card('Providers', [
          el('p', { class: 'muted small', text: 'Zero cost by default. Web search is a pluggable provider that stays off until you choose a search API. Search-engine result pages are never scraped.' }),
          el('ul', { class: 'rk-list' }, data.providers.map(function (p) {
            return el('li', {}, [badge(p.enabled ? 'on' : 'off', p.enabled ? 'ok' : 'muted'), el('strong', { text: ' ' + p.label }),
              el('span', { class: 'small muted', text: (p.external ? ' - contacts a public host' : ' - local only') + (p.cost === 'owner-chosen' ? ' - cost depends on the backend you choose' : '') })]);
          }))
        ]));
      }).catch(function () {});
    }

    var form = el('form', { class: 'rk-form', onsubmit: function (event) { event.preventDefault(); ask(); } }, [
      field('Question', question), field('URLs (optional)', urls),
      el('label', { class: 'rk-check' }, [external, el('span', { text: 'Use public sources (the question text, with secrets removed, is sent to Wikipedia, Wikidata, MDN and data.gov). Untick to stay fully local.' })]),
      el('div', { class: 'rk-actions' }, [askBtn, planBtn])
    ]);
    container.appendChild(el('div', { class: 'rk-wrap' }, [
      el('h2', { text: 'Research' }),
      el('p', { class: 'muted', text: 'Sources are ranked by tier, agreement, freshness and relevance. If the evidence is not enough, JARVIS says so.' }),
      form, planBox, resultBox, providersBox, historyBox
    ]));
    loadProviders();
    loadHistory();
  }

  // =====================================================================================
  // Knowledge view
  // =====================================================================================
  function mountKnowledge(container, ctx) {
    loadStyles();
    clear(container);
    var statsBox = el('div', { class: 'rk-stats' });
    var searchInput = el('input', { type: 'search', placeholder: 'Search entities (project, role, contract, data domain, term...)', 'aria-label': 'Search the knowledge graph' });
    var resultsBox = el('div', { class: 'rk-results' });
    var entityBox = el('div', { class: 'rk-entity' });
    var proposalsBox = el('div', { class: 'rk-proposals' });

    function loadStats() {
      api(ctx, '/api/knowledge/stats').then(function (s) {
        clear(statsBox);
        var types = Object.keys(s.byType).map(function (t) { return t + ' ' + s.byType[t]; }).join(', ');
        statsBox.appendChild(el('p', { class: 'muted', text: s.nodes + ' entities, ' + s.edges + ' relations' + (types ? ' (' + types + ')' : '') + '. Pending proposals: ' + s.proposals.pending + '.' }));
        statsBox.appendChild(el('div', { class: 'rk-actions' }, [
          s.registryConfigured ? button('Import from organization', function () { runImport('/api/knowledge/import/organization', 'Organization registry imported.'); }, 'primary') : el('span', { class: 'muted small', text: 'Organization registry directory not configured (JARVIS_ORG_REGISTRY_DIR).' }),
          button('Import approved episodes', function () { runImport('/api/knowledge/import/episodes', 'Approved episodes imported.'); }),
          button('Import approved documents', function () { runImport('/api/knowledge/import/documents', 'Approved documents imported.'); })
        ]));
      }).catch(function (error) { ctx.notice(error.message, 'error'); });
    }
    function runImport(path, done) {
      stepUp(path, {}).then(function () { ctx.notice(done, 'ok'); loadStats(); }).catch(function (error) { ctx.notice(error.message, 'error'); });
    }

    function search() {
      var q = searchInput.value.trim();
      if (!q) { clear(resultsBox); return; }
      api(ctx, '/api/knowledge/search?q=' + encodeURIComponent(q)).then(function (data) {
        clear(resultsBox);
        resultsBox.appendChild(data.results.length ? el('ul', { class: 'rk-list' }, data.results.map(function (r) {
          return el('li', {}, [el('button', { type: 'button', class: 'rk-link', text: r.name, onclick: function () { openEntity(r.id); } }), el('span', { class: 'small muted', text: ' ' + r.type })]);
        })) : el('p', { class: 'muted', text: 'Nothing matches. Import the organization registry or approve some knowledge first.' }));
      }).catch(function (error) { ctx.notice(error.message, 'error'); });
    }

    function openEntity(id) {
      Promise.all([api(ctx, '/api/knowledge/entity?id=' + encodeURIComponent(id)), api(ctx, '/api/knowledge/neighbours?id=' + encodeURIComponent(id) + '&depth=1')]).then(function (res) {
        renderEntity(res[0], res[1]);
      }).catch(function (error) { ctx.notice(error.message, 'error'); });
    }

    function renderEntity(data, hood) {
      clear(entityBox);
      var e = data.entity;
      var props = Object.keys(e.props).filter(function (k) { var v = e.props[k]; return v !== null && v !== '' && !(Array.isArray(v) && !v.length); });
      entityBox.appendChild(card(e.name, [
        el('p', { class: 'small' }, [badge(e.type, ''), el('span', { class: 'muted', text: ' ' + e.id })]),
        props.length ? el('dl', { class: 'rk-props' }, props.reduce(function (acc, k) { acc.push(el('dt', { text: k }), el('dd', { text: Array.isArray(e.props[k]) ? e.props[k].join(', ') : String(e.props[k]) })); return acc; }, [])) : null,
        el('p', { class: 'small muted', text: 'Provenance: ' + e.provenance.map(function (p) { return p.kind + ':' + String(p.ref).slice(0, 24); }).join(', ') }),
        data.owners.length ? el('div', {}, [el('h4', { text: 'Who owns this' }), el('ul', { class: 'rk-list' }, data.owners.map(function (o) {
          return el('li', {}, [el('button', { type: 'button', class: 'rk-link', text: o.name, onclick: function () { openEntity(o.id); } }), el('span', { class: 'small muted', text: ' ' + o.relation + (o.via ? ' via ' + o.via : '') })]);
        }))]) : null,
        data.dependents.length ? el('div', {}, [el('h4', { text: 'What depends on this' }), el('ul', { class: 'rk-list' }, data.dependents.map(function (d) {
          return el('li', {}, [el('button', { type: 'button', class: 'rk-link', text: d.name, onclick: function () { openEntity(d.id); } }), el('span', { class: 'small muted', text: ' depth ' + d.depth })]);
        }))]) : null,
        el('h4', { text: 'Relations (' + data.relations.length + ')' }),
        data.relations.length ? el('ul', { class: 'rk-list' }, data.relations.slice(0, 40).map(function (r) {
          var otherId = r.direction === 'out' ? r.to : r.from;
          var otherName = r.direction === 'out' ? r.toName : r.fromName;
          return el('li', {}, [el('span', { class: 'small muted', text: (r.direction === 'out' ? r.type + ' -> ' : r.type + ' <- ') }), el('button', { type: 'button', class: 'rk-link', text: otherName || otherId, onclick: function () { openEntity(otherId); } })]);
        })) : el('p', { class: 'muted small', text: 'No relations.' }),
        el('h4', { text: 'Neighbourhood' }),
        neighbourhoodSvg(hood)
      ]));
    }

    function neighbourhoodSvg(hood) {
      var width = 520, height = 360, cx = width / 2, cy = height / 2, radius = 125;
      var svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      svg.setAttribute('class', 'rk-graph');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', 'Node-link view of the selected entity and its direct neighbours');
      var others = hood.nodes.filter(function (n) { return n.id !== hood.center; }).slice(0, 24);
      var positions = {};
      positions[hood.center] = { x: cx, y: cy };
      others.forEach(function (n, i) {
        var angle = (2 * Math.PI * i) / Math.max(others.length, 1) - Math.PI / 2;
        positions[n.id] = { x: cx + radius * Math.cos(angle) * 1.6, y: cy + radius * Math.sin(angle) };
      });
      hood.edges.forEach(function (edge) {
        var a = positions[edge.from], b = positions[edge.to];
        if (!a || !b) return;
        var line = document.createElementNS(SVG_NS, 'line');
        line.setAttribute('x1', a.x); line.setAttribute('y1', a.y); line.setAttribute('x2', b.x); line.setAttribute('y2', b.y);
        line.setAttribute('class', 'rk-edge');
        var title = document.createElementNS(SVG_NS, 'title'); title.textContent = edge.type; line.appendChild(title);
        svg.appendChild(line);
      });
      hood.nodes.forEach(function (n) {
        var p = positions[n.id];
        if (!p) return;
        var g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', 'rk-node'); g.setAttribute('tabindex', '0'); g.setAttribute('role', 'button');
        g.setAttribute('aria-label', n.type + ' ' + n.name);
        var circle = document.createElementNS(SVG_NS, 'circle');
        circle.setAttribute('cx', p.x); circle.setAttribute('cy', p.y); circle.setAttribute('r', n.id === hood.center ? 16 : 11);
        circle.setAttribute('fill', TYPE_COLORS[n.type] || '#6b7a99');
        var label = document.createElementNS(SVG_NS, 'text');
        label.setAttribute('x', p.x); label.setAttribute('y', p.y + (n.id === hood.center ? 30 : 24)); label.setAttribute('text-anchor', 'middle');
        label.textContent = n.name.length > 20 ? n.name.slice(0, 19) + '...' : n.name;
        var tip = document.createElementNS(SVG_NS, 'title'); tip.textContent = n.type + ': ' + n.name;
        g.appendChild(tip); g.appendChild(circle); g.appendChild(label);
        if (n.id !== hood.center) {
          g.addEventListener('click', function () { openEntity(n.id); });
          g.addEventListener('keydown', function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openEntity(n.id); } });
        }
        svg.appendChild(g);
      });
      return svg;
    }

    // ---- proposals ----
    function decide(proposal, action) {
      var path = '/api/knowledge/proposals/' + proposal.id + '/' + action;
      var run = action === 'reject' ? api(ctx, path, { method: 'POST', body: {} }) : stepUp(path, {});
      run.then(function (data) {
        var extra = action === 'revoke' ? ' Removed ' + data.nodesRemoved + ' graph entities and ' + data.edgesRemoved + ' relations.' : '';
        ctx.notice('Proposal ' + (action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'revoked') + '.' + extra, 'ok');
        loadProposals(); loadStats();
      }).catch(function (error) { ctx.notice(error.message, 'error'); });
    }

    function proposalItem(p) {
      var actions = [];
      if (p.status === 'pending') actions.push(button('Approve', function () { decide(p, 'approve'); }, 'primary'), button('Reject', function () { decide(p, 'reject'); }));
      if (p.status === 'approved') actions.push(button('Revoke', function () { decide(p, 'revoke'); }));
      return el('li', { class: 'rk-proposal' }, [
        el('div', {}, [badge(p.kind, ''), badge(p.status, p.status === 'approved' ? 'ok' : p.status === 'pending' ? 'warn' : 'muted'), el('strong', { text: ' ' + p.title })]),
        el('p', { class: 'small', text: p.content.length > 400 ? p.content.slice(0, 400) + '...' : p.content }),
        p.original ? el('p', { class: 'small muted', text: 'Original answer: ' + (p.original.length > 200 ? p.original.slice(0, 200) + '...' : p.original) }) : null,
        el('p', { class: 'small muted', text: 'Provenance: proposed by this device' + (p.provenance.conversationId ? ', chat ' + p.provenance.conversationId.slice(0, 8) : '') + (p.provenance.sessionId ? ', research ' + p.provenance.sessionId.slice(0, 8) : '') + ' on ' + fmtDate(p.createdAt) }),
        el('div', { class: 'rk-actions' }, actions)
      ]);
    }

    function loadProposals() {
      api(ctx, '/api/knowledge/proposals').then(function (data) {
        clear(proposalsBox);
        var pending = data.proposals.filter(function (p) { return p.status === 'pending'; });
        var approved = data.proposals.filter(function (p) { return p.status === 'approved'; });
        proposalsBox.appendChild(card('Pending approval (' + pending.length + ')', [
          el('p', { class: 'muted small', text: 'Corrections, saved answers, terms and research results wait here. Nothing is used until you approve it, and rejected items are never used.' }),
          pending.length ? el('ul', { class: 'rk-list' }, pending.map(proposalItem)) : el('p', { class: 'muted', text: 'Nothing is waiting.' })
        ]));
        proposalsBox.appendChild(card('Approved knowledge (' + approved.length + ')', [
          approved.length ? el('ul', { class: 'rk-list' }, approved.map(proposalItem)) : el('p', { class: 'muted', text: 'Nothing approved yet. Revoking removes the item from the graph and the index.' })
        ]));
      }).catch(function (error) { ctx.notice(error.message, 'error'); });
    }

    var termName = el('input', { type: 'text', maxlength: '80', placeholder: 'Term' });
    var termDef = el('textarea', { rows: '2', maxlength: '4000', placeholder: 'Definition' });
    var termForm = el('form', { class: 'rk-form', onsubmit: function (event) {
      event.preventDefault();
      api(ctx, '/api/knowledge/terms', { method: 'POST', body: { term: termName.value.trim(), definition: termDef.value.trim() } })
        .then(function () { termName.value = ''; termDef.value = ''; ctx.notice('Term proposed for approval.', 'ok'); loadProposals(); })
        .catch(function (error) { ctx.notice(error.message, 'error'); });
    } }, [field('Propose a terminology definition', termName), termDef, el('div', { class: 'rk-actions' }, [el('button', { type: 'submit', class: 'btn small', text: 'Propose term' })])]);

    searchInput.addEventListener('input', (function () { var timer = 0; return function () { clearTimeout(timer); timer = setTimeout(search, 250); }; })());
    container.appendChild(el('div', { class: 'rk-wrap' }, [
      el('h2', { text: 'Knowledge' }),
      el('p', { class: 'muted', text: 'A local, encrypted graph of your organization: projects, roles, repositories, contracts, data domains, terms and approved learning. Every item records where it came from.' }),
      statsBox, field('Search', searchInput), resultsBox, entityBox, termForm, proposalsBox
    ]));
    loadStats();
    loadProposals();
  }

  if (window.JarvisStudio && typeof window.JarvisStudio.registerView === 'function') {
    window.JarvisStudio.registerView('research', mountResearch);
    window.JarvisStudio.registerView('knowledge', mountKnowledge);
  }
}());
