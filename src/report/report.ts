import type { AssertionRecord } from '../agent/contract.ts';
import type { Evaluation, Plan } from '../agent/plan.ts';
import { provesCriterion } from '../agent/verdict.ts';
import type { TestSpec } from '../config.ts';
import type { RunStatus, Status } from '../events.ts';
import type { Chapter } from '../postprocess/chapters.ts';
import type { EgressSummary, ExpectResult } from './types.ts';

/** The only escaping function: applied to EVERY string interpolated into report.html. */
export function escapeHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/** Which recordings the run directory actually holds (§15.6). */
export interface RecordedFiles {
  video: boolean;
  raw_video: boolean;
  chapters_vtt: boolean;
}

export interface ReportInput {
  run_id: string;
  status: RunStatus;
  /** Why the run has this status; the agent's own words only when it PASSED. */
  summary: string;
  /** What the agent claimed when it finished; null when it did not get to. */
  agent_summary?: string | null;
  /** The `spec.expect` results; null when there are none. */
  expectations?: ExpectResult[] | null;
  model: string;
  chrome_version: string;
  started_at: string;
  ended_at: string;
  tokens: { input: number; output: number };
  egress: EgressSummary | null;
  spec: TestSpec;
  plan: Plan | null;
  planStatus: Record<string, string>;
  stepNotes: Record<string, string>;
  stepDones: { plan_step: string; status: Status }[];
  assertions: AssertionRecord[];
  evaluation: Evaluation | null;
  chapters: Chapter[];
  /** screenshot paths relative to the run dir, grouped by owning plan step (null key = final/other). */
  screenshots: { plan_step: string | null; path: string }[];
  /** Omitted means all were produced. */
  files?: RecordedFiles;
}

interface CriterionReport {
  id: string;
  description: string;
  verified: boolean;
  evaluator_status: string;
  evidence: string;
  screenshots: string[];
  assertions: Omit<AssertionRecord, 'criterion'>[];
}

/** §15.6 report.json content, built deterministically from run data + evaluator output. */
export function buildReportJson(i: ReportInput) {
  const chapterStart = new Map<string, number>();
  for (const ch of i.chapters) if (ch.plan_step && !chapterStart.has(ch.plan_step)) chapterStart.set(ch.plan_step, ch.start);

  const plan = i.plan
    ? {
        title: i.plan.title,
        steps: i.plan.steps.map((s) => ({
          id: s.id,
          intent: s.intent,
          expected: s.expected,
          outcome: i.planStatus[s.id] ?? 'open',
          notes: i.stepNotes[s.id] ?? null,
          chapter_start: chapterStart.get(s.id) ?? null,
          screenshots: i.screenshots.filter((sh) => sh.plan_step === s.id).map((sh) => sh.path),
        })),
        criteria: i.plan.criteria.map<CriterionReport>((c) => {
          // Any non-MET entry wins, matching the verdict.
          const judged = i.evaluation?.criteria.filter((e) => e.id === c.id) ?? [];
          const ev = judged.find((e) => e.status !== 'MET') ?? judged[0];
          const assertions = i.assertions.filter((a) => a.criterion === c.id);
          const proven = assertions.some(provesCriterion);
          return {
            id: c.id,
            description: c.description,
            verified: proven && ev?.status === 'MET' && assertions.every((a) => a.passed),
            evaluator_status: ev?.status ?? 'UNCLEAR',
            evidence: ev?.evidence ?? '',
            screenshots: ev?.screenshots ?? [],
            assertions: assertions.map((a) => ({ step_id: a.step_id, label: a.label, passed: a.passed, kind: a.kind })),
          };
        }),
      }
    : null;

  return {
    run_id: i.run_id,
    title: i.spec.title ?? i.spec.name,
    status: i.status,
    summary: i.summary,
    agent_summary: i.agent_summary ?? null,
    expectations: i.expectations ?? null,
    model: i.model,
    start_url: i.spec.start_url,
    instructions: i.spec.goal,
    timing: { started_at: i.started_at, ended_at: i.ended_at },
    tokens: i.tokens,
    chrome_version: i.chrome_version,
    egress: i.egress,
    plan,
    issues: i.evaluation?.issues ?? [],
    conclusions: i.evaluation?.conclusions ?? '',
    assertions: i.assertions,
    chapters: i.chapters.map(({ title, status, start }) => ({ title, status, start })),
    artifacts: {
      video: (i.files?.video ?? true) ? 'final.mp4' : null,
      raw_video: (i.files?.raw_video ?? true) ? 'raw.mkv' : null,
      chapters_vtt: (i.files?.chapters_vtt ?? true) ? 'chapters.vtt' : null,
      screenshots: i.screenshots.map((s) => s.path),
    },
  };
}

type ReportJson = ReturnType<typeof buildReportJson>;

/** An evaluator MET without passing assertion evidence must not read as met. */
const criterionLabel = (c: CriterionReport): string => {
  if (c.evaluator_status !== 'NOT_MET' && c.assertions.some((a) => !a.passed)) return 'NOT MET (a check failed)';
  if (c.verified) return 'VERIFIED';
  return c.evaluator_status === 'MET' ? 'UNVERIFIED (evaluator: MET)' : c.evaluator_status;
};

const assertionLine = (a: CriterionReport['assertions'][number]): string =>
  `${a.step_id} ${a.label}: ${a.passed ? 'PASS' : 'FAIL'}${a.kind === 'visual' ? ' (visual, not proof)' : ''}`;

/** The agent's text, when it is not already the summary. */
const agentClaim = (r: ReportJson): string | null => (r.agent_summary && r.agent_summary !== r.summary ? r.agent_summary : null);

/** Harness checks that no criterion lists: every expectation, and the assertions of a run without a plan. */
const checkLines = (r: ReportJson): string[] => [
  ...(r.expectations ?? []).map((e) => `Expected: ${e.check}: ${e.passed ? 'PASS' : 'FAIL'}${e.error ? ` (${e.error})` : ''}`),
  ...(r.plan ? [] : r.assertions.map(assertionLine)),
];

/** Denied hosts a page asked for, then Chrome's own in one line: those are routine and say nothing about the site. */
const deniedLines = (e: EgressSummary): string[] => {
  const line = (d: EgressSummary['denied'][number]) => `${d.host} ×${d.count}`;
  const own = e.denied.filter((d) => d.background);
  return [
    ...e.denied.filter((d) => !d.background).map((d) => `denied: ${line(d)}`),
    ...(own.length ? [`also denied, Chrome's own background traffic: ${own.map(line).join(', ')}`] : []),
  ];
};

const videoTime = (s: number): string => {
  const t = Math.round(s * 10);
  return `${Math.floor(t / 600)}:${((t % 600) / 10).toFixed(1).padStart(4, '0')}`;
};

const SCREEN_NOTICE =
  'The video and the screenshots show the screen as it was, including anything typed into a visible text field. Check them before you share them.';

const recordings = (r: ReportJson): string[] =>
  [r.artifacts.video, r.artifacts.raw_video, r.artifacts.chapters_vtt].filter((f) => f !== null);

/** Model and page text inside one Markdown line: no newlines, links, images, HTML or emphasis. */
const mdText = (s: string): string =>
  s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_[\]<>|~&]/g, '\\$&');

/** Multi-line text as its own block: line breaks kept, leading block markers neutralised. */
const mdBlock = (s: string): string =>
  s
    .split('\n')
    .map((l) =>
      mdText(l)
        .replace(/^[#+\-=]/, '\\$&')
        .replace(/^(\d+)([.)])/, '$1\\$2'),
    )
    .join('  \n');

/** §15.6 report.md — the human-readable markdown rendering of report.json. */
export function renderReportMd(r: ReportJson): string {
  const t = mdText;
  const files = recordings(r);
  const claim = agentClaim(r);
  const checks = checkLines(r);
  const md: string[] = [
    `# ${t(r.title)}`,
    '',
    `**Status:** ${r.status}`,
    `**Summary:** ${t(r.summary)}`,
    ...(claim ? [`**Agent's own summary:** ${t(claim)}`] : []),
    `**Run:** ${t(r.run_id)} · **Model:** ${t(r.model)} · **Chrome:** ${t(r.chrome_version)}`,
    `**Started:** ${r.timing.started_at} · **Ended:** ${r.timing.ended_at} · **Tokens:** ${r.tokens.input} in / ${r.tokens.output} out`,
    '',
    '## Instructions',
    '',
    mdBlock(r.instructions),
    '',
    '## Video',
    '',
    files.length ? `- ${files.map((f) => `[${f}](${f})`).join(' · ')}` : 'No recording.',
    '',
    SCREEN_NOTICE,
    '',
  ];
  if (r.chapters.length) {
    md.push('| Time | Chapter | Result |', '|---|---|---|');
    md.push(...r.chapters.map((c) => `| ${videoTime(c.start)} | ${t(c.title)} | ${t(c.status)} |`), '');
  }
  if (checks.length) md.push('## Checks', '', ...checks.map((c) => `- ${t(c)}`), '');
  if (r.plan) {
    md.push(`## Plan: ${t(r.plan.title)}`, '');
    for (const s of r.plan.steps) {
      const shots = s.screenshots.length ? ` (${s.screenshots.length} screenshot${s.screenshots.length === 1 ? '' : 's'})` : '';
      const at = s.chapter_start !== null ? ` @ ${videoTime(s.chapter_start)}` : '';
      md.push(`- **${t(s.id)}** ${t(s.intent)} — ${t(s.outcome)}${s.notes ? ` — ${t(s.notes)}` : ''}${at}${shots}`);
    }
    md.push('', '### Criteria', '');
    for (const c of r.plan.criteria) {
      md.push(`- **${t(c.id)}** ${t(c.description)} — ${criterionLabel(c)}${c.evidence ? ` (${t(c.evidence)})` : ''}`);
      md.push(...c.assertions.map((a) => `  - ${t(assertionLine(a))}`));
    }
    md.push('');
  }
  if (r.issues.length) {
    md.push('## Issues', '');
    for (const i of r.issues) md.push(`- **${i.severity}** ${t(i.title)}${i.description ? ` — ${t(i.description)}` : ''}`);
    md.push('');
  }
  if (r.conclusions) md.push('## Conclusions', '', mdBlock(r.conclusions), '');
  if (r.egress) {
    md.push('## Egress', '', `- allowed: ${r.egress.allowed}`, ...deniedLines(r.egress).map((l) => `- ${t(l)}`), '');
  }
  if (r.artifacts.screenshots.length) {
    md.push('## Screenshots', '', ...r.artifacts.screenshots.map((s) => `- [${s}](${s})`), '');
  }
  return `${md.join('\n')}\n`;
}

const CSS = `body{font-family:system-ui,-apple-system,sans-serif;max-width:1100px;margin:2em auto;padding:0 1em;color:#222}
h1{font-size:1.6em}.status-PASSED{color:#0a7a2f}.status-FAILED,.status-ERROR{color:#b00}.status-UNVERIFIED,.status-CANCELLED{color:#a60}
table{border-collapse:collapse;width:100%;margin:1em 0}td,th{border:1px solid #ddd;padding:.4em .6em;text-align:left;font-size:.9em}
video{width:100%;background:#000}section{margin:1.5em 0}.gallery{display:flex;flex-wrap:wrap;gap:8px}
.gallery img{max-width:240px;border:1px solid #ddd}.issue-high{border-left:4px solid #b00;padding:.3em .8em}
.issue-medium{border-left:4px solid #a60;padding:.3em .8em}.issue-low{border-left:4px solid #888;padding:.3em .8em}
code{background:#f4f4f4;padding:.1em .3em}.multiline{white-space:pre-wrap}`;

/** §15.6 report.html — self-contained, no scripts; every interpolated string escaped. */
export function renderReportHtml(r: ReportJson): string {
  const e = escapeHtml;
  const claim = agentClaim(r);
  const checks = checkLines(r);
  const html: string[] = [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${e(r.title)} — ${e(r.run_id)}</title>`,
    `<style>${CSS}</style>`,
    '</head><body>',
    `<h1>${e(r.title)}</h1>`,
    `<p><strong class="status-${e(r.status)}">${e(r.status)}</strong> — ${e(r.summary)}</p>`,
    ...(claim ? [`<p>Agent's own summary: ${e(claim)}</p>`] : []),
    `<p>Run <code>${e(r.run_id)}</code> · model <code>${e(r.model)}</code> · Chrome ${e(r.chrome_version)}<br>`,
    `Started ${e(r.timing.started_at)} · Ended ${e(r.timing.ended_at)} · Tokens ${r.tokens.input} in / ${r.tokens.output} out</p>`,
    '<section><h2>Instructions</h2>',
    `<p class="multiline">${e(r.instructions)}</p></section>`,
    '<section><h2>Video</h2>',
  ];
  const { video, raw_video, chapters_vtt } = r.artifacts;
  if (video) {
    const track = chapters_vtt ? `<track kind="chapters" src="${chapters_vtt}" default>` : '';
    html.push(`<video controls src="${video}">${track}</video>`);
  }
  const links = [raw_video, chapters_vtt].filter((f) => f !== null).map((f) => `<a href="${f}">${f}</a>`);
  if (links.length) html.push(`<p>${links.join(' · ')}</p>`);
  if (!recordings(r).length) html.push('<p>No recording.</p>');
  if (r.chapters.length) {
    // A player opened from disk shows no chapters: browsers refuse a <track> over file://.
    const rows = r.chapters.map((c) => `<tr><td>${videoTime(c.start)}</td><td>${e(c.title)}</td><td>${e(c.status)}</td></tr>`);
    html.push(`<table><tr><th>Time</th><th>Chapter</th><th>Result</th></tr>${rows.join('')}</table>`);
  }
  html.push(`<p>${SCREEN_NOTICE}</p>`);
  html.push('</section>');
  if (checks.length) html.push(`<section><h2>Checks</h2><ul>${checks.map((c) => `<li>${e(c)}</li>`).join('')}</ul></section>`);
  if (r.plan) {
    html.push(
      `<section><h2>Plan: ${e(r.plan.title)}</h2><table><tr><th>Step</th><th>Intent</th><th>Expected</th><th>Outcome</th><th>Notes</th><th>Chapter</th></tr>`,
    );
    for (const s of r.plan.steps) {
      html.push(
        `<tr><td>${e(s.id)}</td><td>${e(s.intent)}</td><td>${e(s.expected)}</td><td>${e(s.outcome)}</td><td>${e(s.notes ?? '')}</td><td>${s.chapter_start !== null ? e(videoTime(s.chapter_start)) : ''}</td></tr>`,
      );
    }
    html.push('</table>');
    html.push('<h3>Criteria</h3><table><tr><th>Id</th><th>Description</th><th>Status</th><th>Evidence</th><th>Assertions</th></tr>');
    for (const c of r.plan.criteria) {
      html.push(
        `<tr><td>${e(c.id)}</td><td>${e(c.description)}</td><td>${e(criterionLabel(c))}</td><td>${e(c.evidence)}</td><td>${c.assertions.map((a) => e(assertionLine(a))).join('<br>')}</td></tr>`,
      );
    }
    html.push('</table></section>');
  }
  if (r.issues.length) {
    html.push('<section><h2>Issues</h2>');
    for (const i of r.issues) {
      html.push(
        `<div class="issue-${e(i.severity)}"><strong>${e(i.severity)}</strong> ${e(i.title)}<br>${e(i.description)}${i.plan_step ? ` <em>${e(i.plan_step)}</em>` : ''}</div>`,
      );
    }
    html.push('</section>');
  }
  if (r.conclusions) html.push('<section><h2>Conclusions</h2>', `<p class="multiline">${e(r.conclusions)}</p></section>`);
  if (r.egress) {
    const denied = deniedLines(r.egress)
      .map((l) => `<li>${e(l)}</li>`)
      .join('');
    html.push(`<section><h2>Egress</h2><ul><li>allowed: ${r.egress.allowed}</li>${denied}</ul></section>`);
  }
  if (r.artifacts.screenshots.length) {
    html.push('<section><h2>Screenshots</h2><div class="gallery">');
    for (const s of r.artifacts.screenshots) {
      html.push(`<a href="${e(s)}"><img src="${e(s)}" alt="${e(s)}" loading="lazy"></a>`);
    }
    html.push('</div></section>');
  }
  html.push('</body></html>');
  return html.join('\n');
}
