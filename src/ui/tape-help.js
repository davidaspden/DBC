/**
 * AT6 — Collapsed in-app "Tapes & AR — how to" guide (`src/ui/tape-help.js`).
 *
 * Pure DOM builder with zero external dependencies and zero layout impact when closed.
 */

export const TAPE_WORKFLOW_DOC_URL = 'https://github.com/davidaspden/DBC/blob/main/docs/tape-workflow.md';

const HELP_SECTIONS = [
  {
    title: 'A. Plain tapes (?tape=1)',
    steps: [
      'Open index.html?tape=1 or array.html?tape=1 to show Rec Tape and Save sidecar.',
      'Tap Rec Tape (up to 450 frames / 15 s @ 30 fps; auto-stops and saves dbc-<page>-YYYYMMDD-HHMMSS.dbct).',
      'Tap Save sidecar to download <same-stem>.json with decoded payloads and lighting/distance/notes.',
      'Replay & score in Node: node tools/replay.mjs tapes/<name>.dbct --vertical && node tools/gate/tape-score.mjs --dir tapes',
    ],
  },
  {
    title: 'B. AR dotted-wall tapes (ar.html?sim=arWall)',
    steps: [
      'Generate printable wall markers: node tools/ar-markers.mjs --tier B --cols 4 --rows 4 --out ar-markers/',
      'Open ar.html?sim=arWall, confirm layout, record raw .dbct + Download Layout Sidecar.',
      'Replay & score offline: node tools/ar-replay.mjs tapes/<ar>.dbct --layout tapes/<ar>.layout.json --flags=W-fc',
    ],
  },
  {
    title: 'C. Sim tapes (sim.html?sim=simTapePose)',
    steps: [
      'Open sim.html?sim=simTapePose to export synthetic .dbct tapes with pose & truth metadata.',
      'Score with node tools/replay.mjs and node tools/gate/tape-score.mjs.',
    ],
  },
];

/**
 * Mounts a collapsed `<details>` guide ("Tapes & AR — how to") inside `root`.
 *
 * @param {Element|null} root
 * @param {{ document?: Document, page?: string }} [opts]
 * @returns {Element|null}
 */
export function mountTapeHelp(root, opts = {}) {
  const doc = opts.document || (typeof document !== 'undefined' ? document : null);
  if (!root || !doc) return null;

  const page = opts.page ? String(opts.page) : '';
  const details = doc.createElement('details');
  details.className = 'dbc-tape-help';
  if (page) details.setAttribute('data-page', page);
  details.style.fontSize = '11px';
  details.style.color = '#cbd5e1';
  details.style.background = 'rgba(15, 23, 42, 0.82)';
  details.style.border = '1px solid rgba(148, 163, 184, 0.25)';
  details.style.borderRadius = '8px';
  details.style.padding = '4px 8px';

  const summary = doc.createElement('summary');
  summary.textContent = 'Tapes & AR — how to';
  summary.style.cursor = 'pointer';
  summary.style.fontWeight = '700';
  summary.style.color = '#7dd3fc';
  summary.style.userSelect = 'none';
  details.appendChild(summary);

  const body = doc.createElement('div');
  body.style.marginTop = '6px';
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '6px';
  body.style.lineHeight = '1.4';

  for (let i = 0; i < HELP_SECTIONS.length; i++) {
    const sec = HELP_SECTIONS[i];
    const block = doc.createElement('div');
    const heading = doc.createElement('div');
    heading.textContent = sec.title;
    heading.style.fontWeight = '700';
    heading.style.color = '#f8fafc';
    block.appendChild(heading);

    const list = doc.createElement('ul');
    list.style.margin = '2px 0 0 16px';
    list.style.padding = '0';
    for (let j = 0; j < sec.steps.length; j++) {
      const li = doc.createElement('li');
      li.textContent = sec.steps[j];
      list.appendChild(li);
    }
    block.appendChild(list);
    body.appendChild(block);
  }

  const linkWrap = doc.createElement('div');
  const link = doc.createElement('a');
  link.setAttribute('href', TAPE_WORKFLOW_DOC_URL);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  link.textContent = 'Full workflow guide (docs/tape-workflow.md)';
  link.style.color = '#38bdf8';
  link.style.fontWeight = '700';
  linkWrap.appendChild(link);
  body.appendChild(linkWrap);

  details.appendChild(body);
  root.appendChild(details);
  return details;
}
