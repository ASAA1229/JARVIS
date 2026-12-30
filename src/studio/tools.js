/* JARVIS Studio - Tools view (E3:D4.23).
 * Language tools: JSON <-> English converter, auto-correct playground and the terminology manager.
 * Registers itself with the Studio shell: window.JarvisStudio.registerView('tools', mountFn).
 * Everything is rendered with textContent (no innerHTML), no inline styles, no dependencies.
 * Nothing here executes anything; the server routes are owner-session only and use the local model only.
 */
(function () {
  'use strict';

  function h(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key];
      if (value === undefined || value === null || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.slice(0, 2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    [].concat(children || []).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
    });
    return node;
  }
  function button(label, handler, cls) { return h('button', { type: 'button', class: 'btn small' + (cls ? ' ' + cls : ''), text: label, onclick: handler }); }
  function field(label, control) { return h('label', { class: 'stack' }, [h('span', { class: 'muted small', text: label }), control]); }
  function textarea(rows, placeholder, label) { return h('textarea', { rows: String(rows), placeholder: placeholder || '', 'aria-label': label, spellcheck: 'false' }); }
  function pct(value) { return Math.round(value * 100) + '%'; }

  function mount(container, ctx) {
    var api = ctx.api;
    var notice = ctx.notice;
    var root = h('div', { class: 'view-inner stack' });
    container.replaceChildren(root);
    function fail(error) { notice(error && error.message ? error.message : 'Request failed', 'error'); }
    function card(title, intro) {
      var c = h('div', { class: 'card stack' }, [h('h3', { text: title }), intro ? h('p', { class: 'muted', text: intro }) : null]);
      root.appendChild(c);
      return c;
    }

    // ---------------------------------------------------------------- JSON <-> English
    (function converter() {
      var c = card('JSON and English', 'Describe JSON in plain English, or turn a plain-English description into JSON. Nothing is executed; the local model is used only for English to JSON and optional polish.');
      var input = textarea(8, 'Paste JSON, or describe it in English (for example: Create a user named John, age 25, role admin)', 'Input');
      var detail = h('select', { 'aria-label': 'Detail level' }, [h('option', { value: 'brief', text: 'Brief' }), h('option', { value: 'normal', text: 'Normal', selected: true }), h('option', { value: 'full', text: 'Full' })]);
      var polish = h('input', { type: 'checkbox', 'aria-label': 'Polish with the local model' });
      var schema = textarea(4, 'Optional JSON Schema (type, required, properties, enum, minimum, maximum, items)...', 'JSON Schema');
      var output = h('pre', { class: 'code-block', tabindex: '0', 'aria-live': 'polite' });
      var status = h('p', { class: 'muted small', role: 'status' });
      function parseSchema() {
        var raw = schema.value.trim();
        if (!raw) return undefined;
        return JSON.parse(raw);
      }
      function show(text, message) { output.textContent = text || ''; status.textContent = message || ''; }
      var toEnglish = button('JSON to English', function () {
        api('/api/language/json-to-english', { method: 'POST', body: { json: input.value, detail: detail.value, polish: polish.checked } })
          .then(function (r) { if (r.valid === false) show('', r.error); else show(r.text, r.polished ? 'Polished by the local model.' : 'Deterministic description.'); })
          .catch(fail);
      }, 'primary');
      var toJson = button('English to JSON', function () {
        var body = { text: input.value };
        try { var s = parseSchema(); if (s) body.schema = s; } catch (e) { return show('', 'The schema is not valid JSON.'); }
        show('', 'Asking the local model...');
        api('/api/language/english-to-json', { method: 'POST', body: body })
          .then(function (r) {
            show(r.json === undefined ? '' : JSON.stringify(r.json, null, 2), (r.valid ? 'Valid' : 'Not valid') + ' after ' + r.attempts + ' attempt' + (r.attempts === 1 ? '' : 's') + (r.errors && r.errors.length ? ': ' + r.errors.join('; ') : '.'));
          }).catch(fail);
      }, 'primary');
      var validate = button('Validate JSON', function () {
        var parsed;
        try { parsed = JSON.parse(input.value); } catch (e) { return show('', 'Not valid JSON: ' + e.message); }
        var s; try { s = parseSchema(); } catch (e2) { return show('', 'The schema is not valid JSON.'); }
        if (!s) return show(JSON.stringify(parsed, null, 2), 'Valid JSON.');
        api('/api/language/validate', { method: 'POST', body: { json: parsed, schema: s } })
          .then(function (r) { show(JSON.stringify(parsed, null, 2), r.valid ? 'Valid JSON that matches the schema.' : 'Does not match the schema: ' + r.errors.join('; ')); }).catch(fail);
      });
      var copy = button('Copy output', function (event) { if (output.textContent) ctx.copyText(output.textContent, event.currentTarget); });
      c.append(input, h('div', { class: 'row' }, [h('label', { class: 'inline-check' }, [h('span', { class: 'muted small', text: 'Detail' }), detail]), h('label', { class: 'inline-check' }, [polish, h('span', { text: 'Polish with local model' })])]),
        field('Schema (optional)', schema), h('div', { class: 'row' }, [toEnglish, toJson, validate, copy]), status, output);
    })();

    // ---------------------------------------------------------------- auto-correct playground
    (function playground() {
      var c = card('Auto-correct playground', 'Fixes typos and informal spelling without changing meaning. Code, quotes, links, paths, identifiers and numbers are never touched. Low-confidence guesses are shown as suggestions only.');
      var input = textarea(4, 'Type something with typos, for example: creat a new usr acount', 'Text to correct');
      var project = h('input', { type: 'text', placeholder: 'Project (optional, for project-specific terms)', 'aria-label': 'Project', maxlength: '100' });
      var useModel = h('input', { type: 'checkbox', 'aria-label': 'Use the local model for ambiguous words' });
      var result = h('div', { class: 'stack' });
      function feedback(from, to, accepted, row) {
        api('/api/language/correct/feedback', { method: 'POST', body: { from: from, to: to, accepted: accepted } })
          .then(function () { row.replaceChildren(h('span', { class: 'muted small', text: accepted ? 'Thanks, JARVIS will remember "' + from + '" -> "' + to + '".' : 'Noted, JARVIS will leave "' + from + '" alone.' })); })
          .catch(fail);
      }
      function render(r) {
        result.replaceChildren();
        result.append(h('p', {}, [h('b', { text: 'Corrected: ' }), r.corrected]), h('p', { class: 'muted small', text: 'Overall confidence ' + pct(r.confidence) + '; ' + r.changes.length + ' change' + (r.changes.length === 1 ? '' : 's') + '.' }));
        r.changes.forEach(function (change) {
          var row = h('div', { class: 'row' });
          row.append(h('span', { class: 'badge', text: change.reason }), h('span', { text: change.from + ' -> ' + change.to }), h('span', { class: 'muted small', text: pct(change.confidence) }),
            h('span', { class: 'topbar-spacer' }), button('Good', function () { feedback(change.from, change.to, true, row); }), button('Undo this', function () { feedback(change.from, change.to, false, row); }));
          result.append(row);
        });
        r.suggestions.forEach(function (s) {
          var row = h('div', { class: 'row' }, [h('span', { class: 'muted', text: 'Did you mean for "' + s.word + '":' })]);
          s.alternatives.forEach(function (alt) { row.append(button(alt.to + ' (' + pct(alt.confidence) + ')', function () { feedback(s.word, alt.to, true, row); })); });
          result.append(row);
        });
      }
      var run = button('Correct', function () {
        api('/api/language/correct', { method: 'POST', body: { text: input.value, project: project.value.trim() || undefined, useModel: useModel.checked } }).then(render).catch(fail);
      }, 'primary');
      c.append(input, h('div', { class: 'row' }, [project, h('label', { class: 'inline-check' }, [useModel, h('span', { text: 'Ask the local model about ambiguous words' })]), run]), result);
    })();

    // ---------------------------------------------------------------- terminology manager
    (function terminology() {
      var c = card('Terminology', 'Terms, acronyms and product names. Candidates JARVIS learns stay pending and are never used until you approve them.');
      var tab = 'pending';
      var undoToken = null;
      var confirming = false;
      var list = h('div', { class: 'stack' });
      var bar = h('div', { class: 'row' });
      var query = h('input', { type: 'search', placeholder: 'Search terms', 'aria-label': 'Search terms' });
      query.addEventListener('input', function () { load(); });

      function termRow(t) {
        var row = h('div', { class: 'stack card' });
        var head = h('div', { class: 'row' }, [h('b', { text: t.term }), h('span', { text: '= ' + t.expansion }), h('span', { class: 'badge', text: t.scope + (t.project ? ': ' + t.project : '') }),
          h('span', { class: 'muted small', text: 'used ' + t.usageCount + 'x - ' + t.source })]);
        if (t.synonyms.length) head.append(h('span', { class: 'muted small', text: 'also: ' + t.synonyms.join(', ') }));
        var actions = h('div', { class: 'row' });
        if (t.status === 'pending') actions.append(button('Approve', function () { call('/api/language/terms/' + t.id + '/approve', 'POST'); }, 'primary'), button('Reject', function () { call('/api/language/terms/' + t.id + '/reject', 'POST'); }));
        actions.append(button('Edit', function () { row.replaceChildren(editor(t)); }), button('Delete', function () { call('/api/language/terms/' + t.id, 'DELETE'); }, 'danger'));
        row.append(head);
        if (t.examples.length) row.append(h('p', { class: 'muted small', text: 'e.g. ' + t.examples[0] }));
        row.append(actions);
        return row;
      }

      function editor(t) {
        var term = h('input', { type: 'text', value: t ? t.term : '', placeholder: 'Term (for example EMS)', 'aria-label': 'Term', maxlength: '200' });
        var expansion = h('input', { type: 'text', value: t ? t.expansion : '', placeholder: 'Expansion (for example Employee Management System)', 'aria-label': 'Expansion', maxlength: '400' });
        var synonyms = h('input', { type: 'text', value: t ? t.synonyms.join(', ') : '', placeholder: 'Synonyms, comma separated', 'aria-label': 'Synonyms' });
        var scope = h('select', { 'aria-label': 'Scope' }, ['user', 'project', 'org'].map(function (s) { return h('option', { value: s, text: s, selected: t && t.scope === s }); }));
        var project = h('input', { type: 'text', value: t && t.project ? t.project : '', placeholder: 'Project (needed for project scope)', 'aria-label': 'Project', maxlength: '200' });
        var form = h('div', { class: 'stack' }, [term, expansion, synonyms, h('div', { class: 'row' }, [scope, project])]);
        form.append(h('div', { class: 'row' }, [
          button(t ? 'Save' : 'Add term', function () {
            var body = { term: term.value, expansion: expansion.value, synonyms: synonyms.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean), scope: scope.value, project: project.value.trim() || undefined };
            if (t) call('/api/language/terms/' + t.id, 'PATCH', body); else call('/api/language/terms', 'POST', body);
          }, 'primary'),
          button('Cancel', function () { load(); })]));
        return form;
      }

      function call(path, method, body) {
        return api(path, { method: method, body: body }).then(function (r) { if (r && r.undoToken) undoToken = r.undoToken; load(); return r; }).catch(fail);
      }

      function renderBar(pendingCount) {
        bar.replaceChildren();
        bar.append(button('Pending', function () { tab = 'pending'; load(); }, tab === 'pending' ? 'primary' : ''), button('Approved', function () { tab = 'approved'; load(); }, tab === 'approved' ? 'primary' : ''),
          button('Learn from my work', function () { api('/api/language/terms/learn', { method: 'POST', body: {} }).then(function (r) { notice('Found ' + r.added + ' new candidate' + (r.added === 1 ? '' : 's') + '. They are pending your approval.', 'ok'); load(); }).catch(fail); }));
        if (pendingCount > 0 && !confirming) bar.append(button('Approve all (' + pendingCount + ')', function () { confirming = true; load(); }));
        if (confirming) {
          bar.append(h('span', { text: 'Approve all ' + pendingCount + ' pending terms? JARVIS will start using them.' }),
            button('Yes, approve all', function () { confirming = false; call('/api/language/terms/approve-all', 'POST', {}); }, 'primary'), button('Cancel', function () { confirming = false; load(); }));
        }
        if (undoToken) {
          bar.append(button('Undo last approve-all', function () {
            var token = undoToken; undoToken = null;
            api('/api/language/terms/undo', { method: 'POST', body: { token: token } }).then(function (r) { notice(r.reverted + ' term' + (r.reverted === 1 ? '' : 's') + ' moved back to pending.', 'ok'); load(); }).catch(fail);
          }));
        }
      }

      function load() {
        var q = query.value.trim();
        api('/api/language/terms?status=' + tab + (q ? '&q=' + encodeURIComponent(q) : '')).then(function (r) {
          renderBar(r.pending);
          list.replaceChildren();
          if (!r.terms.length) list.append(h('p', { class: 'muted', text: tab === 'pending' ? 'No pending terms. Use "Learn from my work" or add one below.' : 'No approved terms yet.' }));
          r.terms.forEach(function (t) { list.append(termRow(t)); });
        }).catch(fail);
      }

      var addBox = h('div', { class: 'stack' }, [h('h4', { text: 'Add a term' }), editor(null)]);
      c.append(bar, query, list, addBox);
      load();
    })();
  }

  window.JarvisStudioTools = { mount: mount };
  if (window.JarvisStudio && typeof window.JarvisStudio.registerView === 'function') {
    window.JarvisStudio.registerView('tools', mount);
  }
})();
