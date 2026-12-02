// Workflow drift (bin/drift.mjs): steps of a GitHub Actions workflow by indentation, and the difference of two states.

/**
 * Steps of a GitHub Actions workflow, by indentation (no YAML library): `[{ job, key, label, text }]`. `key` is stable
 * across edits of the step body (job + name, else id/uses/first run line, numbered when repeated); `text` is the block.
 */
export function stepsOf(src) {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const ind = (l) => l.length - l.trimStart().length;
  const out = [];
  let job = null, jobsIndent = -1, jobIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], t = l.trim();
    if (!t || t.startsWith('#')) continue;
    if (/^jobs:\s*$/.test(t) && ind(l) === 0) { jobsIndent = 0; jobIndent = -1; continue; }
    if (jobsIndent === 0 && ind(l) > 0 && (jobIndent < 0 || ind(l) === jobIndent) && /^[A-Za-z0-9_-]+:\s*$/.test(t)) { jobIndent = ind(l); job = t.slice(0, -1); continue; }
    if (job && /^steps:\s*$/.test(t)) {
      const sIndent = ind(l);
      let j = i + 1;
      while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
      if (j >= lines.length || !lines[j].trimStart().startsWith('- ')) continue;
      const itemIndent = ind(lines[j]);
      let cur = null;
      for (; j < lines.length; j++) {
        const m = lines[j], mt = m.trim();
        if (mt && !mt.startsWith('#') && ind(m) <= sIndent && !(ind(m) === itemIndent && mt.startsWith('- '))) break;
        if (mt && ind(m) < itemIndent) break;
        if (ind(m) === itemIndent && mt.startsWith('- ')) { cur = { job, body: [] }; out.push(cur); }
        if (cur && !(mt.startsWith('#') && ind(m) <= itemIndent)) cur.body.push(m.trimEnd());
      }
      i = j - 1;
    }
  }
  const seen = {};
  return out.map((s) => {
    const text = s.body.join('\n').replace(/\n+$/, '');
    const field = (k) => new RegExp(`^\\s*-?\\s*${k}:\\s*(.+)$`, 'm').exec(text)?.[1]?.trim().replace(/^['"]|['"]$/g, '');
    const label = field('name') ?? field('id') ?? field('uses') ?? (field('run') ?? text.split('\n')[0]).slice(0, 80);
    const base = `${s.job}/${label}`;
    seen[base] = (seen[base] ?? 0) + 1;
    return { job: s.job, label, key: seen[base] > 1 ? `${base}#${seen[base]}` : base, text };
  });
}

/** A file map without one repo side (`data:` when the old line cannot be read — its absence is no drift). */
export const withoutSide = (files, side) => Object.fromEntries(Object.entries(files ?? {}).filter(([f]) => !f.startsWith(`${side}:`)));

/** Differences between a baseline and the current state, per file. */
export function driftOf(base, cur, labelOf = (f, k) => k) {
  const changes = [];
  for (const f of new Set([...Object.keys(base.files ?? {}), ...Object.keys(cur.files)])) {
    const b = base.files?.[f], c = cur.files[f];
    if (!b) { changes.push({ file: f, kind: 'new file', steps: Object.keys(c.steps).length }); continue; }
    if (!c) { changes.push({ file: f, kind: 'removed file' }); continue; }
    if (b.sha === c.sha) continue;
    const added = Object.keys(c.steps).filter((k) => !(k in b.steps)).map((k) => labelOf(f, k));
    const changed = Object.keys(c.steps).filter((k) => k in b.steps && b.steps[k] !== c.steps[k]).map((k) => labelOf(f, k));
    const removed = Object.keys(b.steps).filter((k) => !(k in c.steps)).map((k) => `${k} (removed)`);
    changes.push({ file: f, kind: added.length || changed.length || removed.length ? 'steps' : 'outside steps (triggers, env, crons)', added, changed, removed });
  }
  return changes;
}
