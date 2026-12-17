'use strict';

// The order in which the MRs of a run (and the MRs they depend on) have to be merged: one chain per dependency tree, numbered steps,
// the MRs hanging from the same base in one step, and the independent ones last. It is built from what GitLab says (state, Draft,
// target) and the branches that exist, not from what the run remembers; without that answer the list says it is not verified.

const IID = /\/merge_requests\/(\d+)/;
const TASK_IN_NAME = /(?:^|[^A-Za-z0-9])([A-Z]+-[A-Z]*\d[A-Z0-9]*)(?![A-Za-z0-9])/i;
const MAX_NODES = 60;

const iidOf = (url) => { const match = IID.exec(String(url || '')); return match ? Number(match[1]) : null; };
const taskOf = (branch) => { const match = TASK_IN_NAME.exec(String(branch || '')); return match ? match[1].toUpperCase() : null; };

// lookup: { getMr(iid) -> { iid, state, draft, sourceBranch, targetBranch, url } | null, findBySource(branch) -> [same] } or null.
// results: the run's results ({ taskId, branch, status, mrLink, dependsOn }). Returns { nodes, verified }.
async function collectMergeRequests({ results, lookup, stagingBranch }) {
  const nodes = new Map();
  let verified = Boolean(lookup);
  for (const result of results) {
    const iid = iidOf(result.mrLink);
    if (!iid || !['PROCEDE', 'RESOLVED-BY-AI'].includes(result.status)) continue;
    let info = null;
    if (lookup) {
      try { info = await lookup.getMr(iid); } catch { info = null; }
    }
    if (!info) {
      verified = false;
      const base = (result.dependsOn || []).slice(-1)[0];
      info = { iid, state: 'opened', draft: result.status === 'RESOLVED-BY-AI', sourceBranch: result.branch, targetBranch: base ? base.branch : stagingBranch, url: result.mrLink };
    }
    nodes.set(iid, { ...info, tasks: [result.taskId], inRun: true });
  }
  // The MRs the run's MRs are stacked on, found by their source branch (also ones from an earlier run or without a task)
  const queue = [...nodes.values()];
  while (queue.length > 0 && nodes.size < MAX_NODES) {
    const node = queue.shift();
    if (node.targetBranch === stagingBranch || !lookup) continue;
    if ([...nodes.values()].some(other => other.sourceBranch === node.targetBranch)) continue;
    let found = [];
    try { found = await lookup.findBySource(node.targetBranch); } catch { verified = false; }
    const pick = found.find(mr => mr.state === 'opened') || found.find(mr => mr.state === 'merged') || found[0];
    if (!pick || nodes.has(pick.iid)) continue;
    const added = { ...pick, tasks: [taskOf(pick.sourceBranch)].filter(Boolean), inRun: false };
    nodes.set(pick.iid, added);
    queue.push(added);
  }
  return { nodes: [...nodes.values()].sort((a, b) => a.iid - b.iid), verified };
}

// nodes -> { chains: [{ name, steps: [{ groups: [{ after: iid|null, retarget: boolean, items }] }] }], independents, verified }
function buildMergeOrder({ nodes, stagingBranch, verified = true }) {
  const parentOf = (node) => {
    if (node.targetBranch === stagingBranch) return null;
    const candidates = nodes.filter(other => other.iid !== node.iid && other.sourceBranch === node.targetBranch);
    return candidates.find(other => other.state === 'opened') || candidates[0] || null;
  };
  const parents = new Map(nodes.map(node => [node.iid, parentOf(node)]));
  const depthOf = (node) => {
    let depth = 0;
    const seen = new Set([node.iid]);
    for (let current = parents.get(node.iid); current && !seen.has(current.iid); current = parents.get(current.iid)) { depth++; seen.add(current.iid); }
    return depth;
  };
  const rootOf = (node) => {
    const seen = new Set([node.iid]);
    let current = node;
    while (parents.get(current.iid) && !seen.has(parents.get(current.iid).iid)) { current = parents.get(current.iid); seen.add(current.iid); }
    return current;
  };
  const trees = new Map();
  for (const node of nodes) {
    const root = rootOf(node);
    if (!trees.has(root.iid)) trees.set(root.iid, []);
    trees.get(root.iid).push(node);
  }
  const chains = [];
  const independents = [];
  for (const [rootIid, members] of [...trees].sort((a, b) => a[0] - b[0])) {
    if (members.length === 1) { independents.push(members[0]); continue; }
    const byDepth = new Map();
    for (const node of members) {
      const depth = depthOf(node);
      if (!byDepth.has(depth)) byDepth.set(depth, []);
      byDepth.get(depth).push(node);
    }
    const steps = [...byDepth].sort((a, b) => a[0] - b[0]).map(([, level]) => {
      const groups = new Map();
      for (const node of level) {
        const parent = parents.get(node.iid);
        const key = parent ? parent.iid : 0;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node);
      }
      return { groups: [...groups].map(([after, items]) => ({ after: after || null, items, retarget: Boolean(after) })) };
    });
    chains.push({ root: rootIid, steps });
  }
  return { chains, independents, verified, stagingBranch };
}

const WORDS = {
  en: {
    title: 'Merge order', legend: '✅ = MR to the base branch (or already merged); ⭕ = stacked MR, waits for its base.', unverified: 'NOT verified against GitLab (no token or no answer): states and Draft come from this run only.',
    chain: 'Chain', first: 'Goes first.', after: 'Goes after', anyOrder: 'in any order among themselves', because: 'because it points at its branch', independents: 'Independent (→ staging, any order)',
    noTask: 'no task', notInRun: 'was not in this run', draft: 'Draft', merged: 'already merged', retarget: 'When !{iid} is merged, retarget {them} to {base}.', notes: 'Notes', stacked: 'Hangs from', to: '→'
  },
  es: {
    title: 'Orden de merge', legend: '✅ = MR a la rama base (o ya mergeado); ⭕ = MR apilado, espera a su base.', unverified: 'SIN verificar contra GitLab (sin token o sin respuesta): los estados y el Draft salen solo de esta corrida.',
    chain: 'Cadena', first: 'Va primero.', after: 'Va después de', anyOrder: 'en cualquier orden entre sí', because: 'porque apunta a su rama', independents: 'Independientes (→ staging, cualquier orden)',
    noTask: 'sin tarea', notInRun: 'no estaba en esta corrida', draft: 'Draft', merged: 'ya mergeado', retarget: 'Al mergear !{iid}, reapuntar {them} a {base}.', notes: 'Notas', stacked: 'Cuelga de', to: '→'
  }
};

const letter = (index) => String.fromCharCode(65 + (index % 26)) + (index >= 26 ? String(Math.floor(index / 26)) : '');

function render(order, language = 'en') {
  const w = WORDS[language === 'es' ? 'es' : 'en'];
  const staging = order.stagingBranch;
  const mark = (node) => (node.targetBranch === staging || node.state === 'merged' ? '✅' : '⭕');
  const label = (node) => {
    const tasks = node.tasks.length > 0 ? node.tasks.join(', ') : `${node.sourceBranch}, ${w.noTask}`;
    const flags = [node.draft ? w.draft : null, node.state === 'merged' ? w.merged : null, !node.inRun && node.tasks.length > 0 ? w.notInRun : null].filter(Boolean);
    return `${tasks} (!${node.iid}${node.targetBranch === staging ? ` ${w.to} ${staging}` : ''}${flags.length ? `, ${flags.join(', ')}` : ''})`;
  };
  const lines = [`# ${w.title}`, '', w.legend];
  if (!order.verified) lines.push('', w.unverified);
  const notes = [];
  order.chains.forEach((chain, index) => {
    lines.push('', `${w.chain} ${letter(index)}.`);
    chain.steps.forEach((step, number) => {
      const ordinal = `    ${number + 1}.`;
      step.groups.forEach((group, position) => {
        const prefix = position === 0 ? ordinal : ' '.repeat(ordinal.length);
        const items = group.items.map(node => `${mark(node)} ${label(node)}`).join(', ');
        const tail = group.after
          ? `${w.after} !${group.after}${group.items.length > 1 ? `, ${w.anyOrder}` : ''}.`
          : w.first;
        lines.push(`${prefix} ${items}. ${tail}`);
        if (group.after) notes.push(w.retarget.replace('{iid}', group.after).replace('{them}', group.items.map(node => `!${node.iid}`).join(', ')).replace('{base}', staging));
      });
    });
  });
  if (order.independents.length > 0) {
    lines.push('', w.independents);
    for (const node of order.independents) lines.push(`    - ${mark(node)} ${label(node)}${node.targetBranch !== staging && node.state !== 'merged' ? ` — ${w.stacked} ${node.targetBranch}` : ''}`);
  }
  if (notes.length > 0) lines.push('', w.notes, ...[...new Set(notes)].map(note => `    - ${note}`));
  return `${lines.join('\n')}\n`;
}

module.exports = { collectMergeRequests, buildMergeOrder, render, iidOf };
