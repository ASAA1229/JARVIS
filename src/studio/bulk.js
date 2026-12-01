// JARVIS Studio: bulk approval, batches and memory layers (E3:D4.26). Vanilla ES module.
// Attaches "Approve all" / "Reject all" to existing pending lists. Every action is previewed, needs an
// explicit confirmation showing the count, runs as ONE audited batch and (for memory/learning items) can be
// undone for 24 hours. Task approvals need one fresh authenticator code and exclude high-risk items by default.
// Rendering uses textContent only; nothing from the server is ever put in innerHTML.

const MAX_PREVIEW_LINES = 8;

function dayStart(value) { return value ? new Date(value + 'T00:00:00').getTime() : undefined; }
function dayEnd(value) { return value ? new Date(value + 'T23:59:59.999').getTime() : undefined; }

function describeFilter(filter) {
  const parts = [];
  if (filter.source) parts.push('source "' + filter.source + '"');
  if (filter.project) parts.push('project "' + filter.project + '"');
  if (filter.from) parts.push('from ' + new Date(filter.from).toLocaleDateString());
  if (filter.to) parts.push('to ' + new Date(filter.to).toLocaleDateString());
  return parts.length ? ' matching ' + parts.join(', ') : '';
}

/**
 * Run preview -> confirm -> execute for one queue. Returns the result, or null when cancelled.
 * ctx: { api, stepUpPost, confirmAction, askText, notice }
 */
export async function runBulk(ctx, queueId, action, filter = {}, options = {}) {
  const includeHighRisk = options.includeHighRisk === true;
  const preview = await ctx.api('/api/approvals/bulk/preview', { method: 'POST', body: { queueId, action, filter, includeHighRisk } });
  if (!preview.count) {
    ctx.notice(preview.excluded ? 'Nothing to ' + action + ' except ' + preview.excluded.count + ' high-risk item(s), which are excluded.' : 'Nothing matches that filter.', '');
    return null;
  }
  const verb = action === 'approve' ? 'Approve' : 'Reject';
  const lines = preview.sample.slice(0, MAX_PREVIEW_LINES).map((item) => '- ' + item.title + (item.risk ? ' [' + item.risk + ']' : ''));
  if (preview.count > lines.length) lines.push('... and ' + (preview.count - lines.length) + ' more');
  let body = verb + ' ' + preview.count + ' item(s)' + describeFilter(filter) + ' in "' + preview.label + '" as one batch.\n\n' + lines.join('\n') + '\n\n' + preview.note;
  if (preview.excluded) body += '\n\n' + preview.excluded.count + ' high-risk item(s) are NOT included.';
  if (preview.requiresStepUp) body += '\n\nYou will be asked for ONE fresh authenticator code for the whole batch.';
  if (!await ctx.confirmAction(verb + ' all (' + preview.count + ')?', body, verb + ' ' + preview.count)) return null;
  const payload = { queueId, action, filter, expectedCount: preview.count, confirm: true, includeHighRisk };
  if (includeHighRisk && preview.highRiskCount > 0) {
    const phrase = 'APPROVE ' + preview.highRiskCount + ' HIGH-RISK';
    const typed = await ctx.askText({ title: 'Second confirmation: high-risk items', body: preview.highRiskCount + ' high-risk or destructive item(s) are included. These may delete data, reveal keys or build models. Type exactly: ' + phrase, okLabel: 'Include high-risk' });
    if (typed !== phrase) { ctx.notice('Cancelled: the confirmation text did not match.', 'error'); return null; }
    payload.highRiskConfirmation = typed;
  }
  const result = preview.requiresStepUp
    ? await ctx.stepUpPost('/api/approvals/bulk/execute', payload)
    : await ctx.api('/api/approvals/bulk/execute', { method: 'POST', body: payload });
  return result;
}

async function undoBatch(ctx, batchId) {
  const done = await ctx.api('/api/approvals/batches/undo', { method: 'POST', body: { batchId } });
  ctx.notice('Undone: ' + done.restored + ' item(s) returned to pending' + (done.failed ? '; ' + done.failed + ' could not be undone' : '') + '.', done.failed ? 'error' : 'ok');
}

/**
 * Add a bulk toolbar to a card that lists a queue. spec: { queueId, label }.
 * ctx adds { h, refresh } where refresh() re-renders the page.
 */
export async function attachBulkControls(ctx, card, spec) {
  const { h } = ctx;
  let items = [];
  try { items = (await ctx.api('/api/approvals/items?queue=' + encodeURIComponent(spec.queueId))).items; } catch { return; }
  if (!items.length) return;
  const sources = [...new Set(items.map((item) => item.source).filter(Boolean))];
  const source = h('select', { 'aria-label': 'Filter by source' }, [h('option', { value: '', text: 'All sources' }), ...sources.map((name) => h('option', { value: name, text: name }))]);
  const project = h('input', { type: 'text', placeholder: 'Project (exact)', 'aria-label': 'Filter by project', maxlength: '120' });
  const from = h('input', { type: 'date', 'aria-label': 'From date' });
  const to = h('input', { type: 'date', 'aria-label': 'To date' });
  const status = h('p', { class: 'muted small', role: 'status', 'aria-live': 'polite' });
  const filterNow = () => {
    const filter = {};
    if (source.value) filter.source = source.value;
    if (project.value.trim()) filter.project = project.value.trim();
    const f = dayStart(from.value); if (f) filter.from = f;
    const t = dayEnd(to.value); if (t) filter.to = t;
    return filter;
  };
  const act = (action) => async () => {
    try {
      const result = await runBulk(ctx, spec.queueId, action, filterNow());
      if (!result) return;
      ctx.notice(verbPast(action) + ' ' + result.succeeded + ' item(s)' + (result.failed ? ', ' + result.failed + ' failed' : '') + '. Batch ' + result.batchId.slice(0, 8) + (result.reversible ? '. Undo it from Batches within 24 hours.' : '.'), 'ok');
      ctx.refresh();
    } catch (error) { ctx.notice(error.message, 'error'); }
  };
  card.append(h('div', { class: 'stack' }, [
    h('div', { class: 'row' }, [source, project, from, to]),
    h('div', { class: 'row' }, [
      h('button', { type: 'button', class: 'btn small primary', text: 'Approve all (' + items.length + ')', onclick: act('approve') }),
      h('button', { type: 'button', class: 'btn small', text: 'Reject all', onclick: act('reject') }),
      h('span', { class: 'muted small', text: 'Filters narrow the batch. You confirm the exact count first and can undo for 24 hours.' }),
    ]),
    status,
  ]));
}

const verbPast = (action) => (action === 'approve' ? 'Approved' : 'Rejected');

/** Task approvals: safe items in bulk, high-risk items separately. */
export async function mountTaskApprovals(ctx, root) {
  const { h } = ctx;
  const card = h('div', { class: 'card stack' }, [h('h3', { text: 'Actions awaiting approval' })]);
  root.append(card);
  let data;
  try { data = await ctx.api('/api/approvals/items?queue=task-approvals'); } catch (error) { card.append(h('p', { class: 'muted', text: error.message })); return; }
  if (!data.items.length) { card.append(h('p', { class: 'muted', text: 'No actions are waiting for approval.' })); return; }
  const safe = data.items.filter((item) => item.risk !== 'high' && item.risk !== 'critical');
  const risky = data.items.filter((item) => item.risk === 'high' || item.risk === 'critical');
  card.append(h('p', { class: 'muted small', text: 'Approve all needs one fresh authenticator code for the whole batch. High-risk and destructive actions are never included unless you add them with a second confirmation. Executed actions cannot be rolled back: undo exists only for memory and learning items.' }));
  const list = (items) => items.slice(0, 50).map((item) => h('div', { class: 'row' }, [
    h('span', { class: 'badge', text: item.risk || 'unknown' }), h('strong', { text: item.title }), h('span', { class: 'muted small', text: item.summary || '' }),
    ...(item.riskReasons && item.riskReasons.length ? [h('span', { class: 'muted small', text: item.riskReasons.join(' ') })] : []),
  ]));
  card.append(h('h4', { text: 'Safe to approve in bulk (' + safe.length + ')' }), ...list(safe));
  const run = async (action, includeHighRisk) => {
    try {
      const result = await runBulk(ctx, 'task-approvals', action, {}, { includeHighRisk });
      if (!result) return;
      ctx.notice(verbPast(action) + ' ' + result.succeeded + ' action(s)' + (result.failed ? ', ' + result.failed + ' failed' : '') + (result.excluded ? '; ' + result.excluded + ' high-risk left for individual approval' : '') + '. These cannot be rolled back.', 'ok');
      ctx.refresh();
    } catch (error) { ctx.notice(error.status === 403 && error.data?.code === 'step_up_unavailable' ? 'Enroll an authenticator first: bulk task approval needs a fresh code.' : error.message, 'error'); }
  };
  if (safe.length) card.append(h('div', { class: 'row' }, [
    h('button', { type: 'button', class: 'btn small primary', text: 'Approve all safe (' + safe.length + ')', onclick: () => run('approve', false) }),
    h('button', { type: 'button', class: 'btn small', text: 'Reject all', onclick: () => run('reject', false) }),
  ]));
  if (risky.length) {
    card.append(h('h4', { text: 'High-risk, approved one by one (' + risky.length + ')' }));
    for (const item of risky.slice(0, 50)) {
      card.append(h('div', { class: 'row' }, [
        h('span', { class: 'badge', text: item.risk }), h('strong', { text: item.title }), h('span', { class: 'muted small', text: item.summary || '' }),
        h('span', { class: 'topbar-spacer' }),
        h('button', { type: 'button', class: 'btn small', text: 'Approve this one', onclick: async () => {
          if (!await ctx.confirmAction('Approve high-risk action?', item.title + '\n' + (item.summary || '') + '\n' + (item.riskReasons || []).join(' '), 'Approve')) return;
          try { await ctx.stepUpPost('/api/approval/approve', { approvalId: item.id }); ctx.refresh(); } catch (error) { ctx.notice(error.message, 'error'); }
        } }),
        h('button', { type: 'button', class: 'btn small', text: 'Reject', onclick: async () => { try { await ctx.api('/api/approval/reject', { method: 'POST', body: { approvalId: item.id } }); ctx.refresh(); } catch (error) { ctx.notice(error.message, 'error'); } } }),
      ]));
    }
    card.append(h('div', { class: 'row' }, [h('button', { type: 'button', class: 'btn small', text: 'Include high-risk in a batch (second confirmation)...', onclick: () => run('approve', true) })]));
  }
}

/** Recent batches with Undo. */
export async function mountBatchesPanel(ctx, root) {
  const { h } = ctx;
  const card = h('div', { class: 'card stack' }, [h('h3', { text: 'Batches' })]);
  root.append(card);
  let batches;
  try { batches = (await ctx.api('/api/approvals/batches')).batches; } catch (error) { card.append(h('p', { class: 'muted', text: error.message })); return; }
  if (!batches.length) { card.append(h('p', { class: 'muted', text: 'No bulk approvals yet.' })); return; }
  for (const batch of batches.slice(0, 15)) {
    card.append(h('div', { class: 'row' }, [
      h('span', { class: 'badge', text: batch.action }),
      h('span', { text: batch.queue + ' - ' + batch.succeeded + ' item(s)' + (batch.failed ? ', ' + batch.failed + ' failed' : '') }),
      h('span', { class: 'muted small', text: new Date(batch.createdAt).toLocaleString() + ' - ' + batch.note }),
      h('span', { class: 'topbar-spacer' }),
      ...(batch.canUndo ? [h('button', { type: 'button', class: 'btn small', text: 'Undo', onclick: async () => {
        if (!await ctx.confirmAction('Undo this batch?', 'Returns ' + batch.succeeded + ' item(s) to pending and removes what they added to memory and indexes.', 'Undo')) return;
        try { await undoBatch(ctx, batch.id); ctx.refresh(); } catch (error) { ctx.notice(error.message, 'error'); }
      } })] : []),
    ]));
  }
}

/** Memory layers with counts and the learning loop. */
export async function mountMemoryPanel(ctx, root) {
  const { h } = ctx;
  const card = h('div', { class: 'card stack' }, [h('h3', { text: 'Memory' })]);
  root.append(card);
  let data;
  try { data = await ctx.api('/api/memory-layers/summary'); } catch (error) { card.append(h('p', { class: 'muted', text: error.message })); return; }
  const names = { short_term: 'Short-term', long_term: 'Long-term', preference: 'Preferences', project: 'Project', organizational: 'Organization' };
  card.append(h('div', { class: 'stat-grid' }, [
    ...data.layers.map((layer) => ctx.stat(names[layer] || layer, String(data.counts[layer] ?? 0))),
    ctx.stat('Pending approval', String(data.counts.pending)),
  ]));
  if (data.learning) {
    card.append(h('p', { class: 'muted small', text: 'Learning events: ' + Object.entries(data.learning.events).map(([kind, n]) => kind.replace(/_/g, ' ') + ' ' + n).join(', ') + '. Waiting: ' + data.learning.waiting + '. Candidates proposed: ' + data.learning.candidatesProposed + '. Nothing is learned without your approval.' }));
  }
  const out = h('p', { class: 'muted small', role: 'status', 'aria-live': 'polite' });
  card.append(h('div', { class: 'row' }, [
    h('button', { type: 'button', class: 'btn small', text: 'Propose from learning events', onclick: async () => {
      try { const r = await ctx.api('/api/memory-layers/learn', { method: 'POST', body: {} }); out.textContent = r.proposed + ' candidate(s) proposed (pending), ' + r.duplicates + ' duplicate(s), ' + r.skipped + ' skipped.'; ctx.refresh(); } catch (error) { out.textContent = error.message; }
    } }),
    h('button', { type: 'button', class: 'btn small', text: 'Back up database', onclick: async () => {
      try { const r = await ctx.api('/api/memory-layers/storage/backup', { method: 'POST', body: {} }); out.textContent = 'Backup written (' + r.bytes + ' bytes). Sensitive columns stay encrypted.'; } catch (error) { out.textContent = error.message; }
    } }),
    h('button', { type: 'button', class: 'btn small', text: 'Copy existing stores into database', onclick: async () => {
      if (!await ctx.confirmAction('Copy existing memory?', 'Copies approved memory and episodes into the structured database. The original encrypted stores are not changed. Safe to repeat.', 'Copy')) return;
      try { const r = await ctx.api('/api/memory-layers/storage/migrate', { method: 'POST', body: { confirm: true } }); out.textContent = 'Copied ' + r.memory.imported + ' memory item(s) and ' + r.episodes.imported + ' episode(s).'; ctx.refresh(); } catch (error) { out.textContent = error.message; }
    } }),
  ]), out);
}
