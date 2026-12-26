/**
 * 검토 수율: 검토 실무자의 끝 보고에서 막음 수를 읽어, 일 종류별로 비용과 막음 없이 끝난 몫, 막음의 까닭을 낸다(work-metrics.js review-yield가 부른다).
 * 왜: 검토 일이 실무자 비용의 큰 몫인데 무엇을 잡았는지는 보고를 사람이 읽어야만 알 수 있어, 어느 검토를 싸게 돌리거나 기계 검사로 옮길지 가를 근거가 없었다.
 * 전제: 새 기록기는 두지 않고 비용 기록과 실무자 대화 기록의 마지막 글만 읽는다. 보고 꼴이 갈래와 프로젝트마다 달라 낱말로 가르고, 못 가른 건수를 따로 찍는다.
 *   막음 없이 끝난 검토가 헛돈이라는 뜻은 아니다(통과를 확인하는 것도 검토의 일이다). 숫자는 싸게 돌릴 후보를 고르는 실마리로만 쓴다.
 * 뺄 조건: 검토 보고가 한 꼴의 셈 줄을 갖게 되면 낱말 판정을 걷고 그 줄만 읽는다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findAgentTranscript } from './claudeProjectPaths.js';
import { REVIEW_KIND_RE, FIX_KIND_RE } from './conditionScore.js';

export const isReviewKind = (k) => REVIEW_KIND_RE.test(k ?? '') && !FIX_KIND_RE.test(k ?? '');

// 문서 점검의 셈 줄(「막음 2건 (까닭: 가 1, 나 1)」 꼴). 한 보고가 파일 여럿을 보면 줄이 여럿이라 모두 더한다.
const COUNT_LINE_RE = /막음\s*(\d+)\s*건\s*\(까닭:\s*([^;)]*)/g;
// 「막음은 0건」, 「막음 지적은 0건」, 「막는 것은 0건」, 「차단 6건」처럼 조사와 「지적」이 끼어도 읽는다(회고 50: 최종 코드 리뷰 21건 가운데 8건이 이 꼴로 못 가름).
const PLAIN_COUNT_RE = /(?:막음|막는 (?:문제|것|결함)|차단)(?:\s*지적)?(?:은|는|이|가)?[:\s]*(\d+)\s*건?/;
// 화면과 코드 검토의 등급 셈. 높음과 중간(중요와 보통)을 막음으로 센다.
const HIGH_RE = /(?:높음|중요)\)?(?:이|가|은)?\s*(\d+)/;
const MID_RE = /(?:중간|보통)\)?(?:이|가|은)?\s*(\d+)/;
const SOME_RE = /못 이룸|불통과|머지 불가|머지 전 고침 필요|막아야|막음이 (?:나|남)|고친 뒤 (?:통과|내보냄|합치)/;
// 검토자가 스스로 내린 판정 문장. 앞 회차 지적을 되짚는 등급 숫자(「중간 1건이 풀렸다」)보다 먼저 읽는다.
const CLEAR_RE = /머지 가능|막을 (?:결함|것)[은이]?\s*(?:없|0건)|막아야 할 결함은 없|막음[^0-9\n:：\[\]]{0,12}없음|높음 등급 결함은 없|중요와 보통은 없|모두 통과|(?:높음과 중간|막음 등급) 지적[은이]? 0건|#+\s*(?:막음|차단|막는 지적)\s*\n+\s*없음|(?:새로 )?(?:막는 (?:것|지적)|꼭 고칠 곳)은 없|^\s*(?:\*\*)?(?:결과:\s*|판정:\s*)?(?:「?합쳐도 됨|합쳐도 됩니다|켜도 됩니다|통과입니다)/;
const PASS_RE = /\*\*통과|결과: 통과|결함 없음|통과로 판정|통과 기록 \d+장/;
const HEAD_CHARS = 500;

/** 끝 보고 한 편을 읽는다. blocks는 읽은 막음 수(못 읽으면 null), verdict는 「막음 없음」「막음 있음」「못 가름」. */
export function classifyReport(text) {
  const t = String(text ?? '');
  const causes = {};
  let blocks = null;
  const lines = [...t.matchAll(COUNT_LINE_RE)];
  if (lines.length > 0) {
    blocks = 0;
    for (const m of lines) {
      blocks += Number(m[1]);
      for (const c of m[2].matchAll(/([가-힣]+)\s*(\d+)/g)) causes[c[1]] = (causes[c[1]] ?? 0) + Number(c[2]);
    }
  } else {
    const head = t.slice(0, HEAD_CHARS);
    const plain = head.match(PLAIN_COUNT_RE);
    const high = head.match(HIGH_RE);
    const mid = head.match(MID_RE);
    if (CLEAR_RE.test(head)) blocks = 0;
    else if (plain) blocks = Number(plain[1]);
    else if (high || mid) blocks = Number(high?.[1] ?? 0) + Number(mid?.[1] ?? 0);
    else if (SOME_RE.test(head)) return { blocks: null, verdict: '막음 있음', causes };
    else if (PASS_RE.test(head)) blocks = 0;
  }
  if (blocks === null) return { blocks, verdict: '못 가름', causes };
  return { blocks, verdict: blocks === 0 ? '막음 없음' : '막음 있음', causes };
}

/** 대화 기록 한 파일에서 마지막 어시스턴트 글을 꺼낸다. 없거나 못 읽으면 빈 글. */
export function lastReport(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  let last = '';
  for (const line of raw.split('\n')) {
    if (!line.includes('"assistant"')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type !== 'assistant' || !Array.isArray(row.message?.content)) continue;
    const text = row.message.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join('');
    if (text.trim()) last = text;
  }
  return last;
}

/** 비용 기록 한 줄의 실무자 대화 기록 자리. dirs는 그 프로젝트의 대화 기록 폴더들(워크트리 몫 포함). 없으면 null. */
export function agentTranscript(dirs, session, agentId) {
  for (const dir of dirs) {
    const file = findAgentTranscript(path.join(dir, String(session), 'subagents'), agentId);
    if (file) return file;
  }
  return null;
}

/**
 * rows: [{ kind, cost, report }]. report는 끝 보고 글이고 대화 기록을 못 찾았으면 null.
 * 돌려주는 값: { kinds: [{ kind, count, cost, read, none, noneCost, some, unknown, blocks, causes }], total: 같은 꼴의 합 }. 비용이 큰 일 종류부터.
 */
export function reviewYield(rows) {
  const blank = (kind) => ({ kind, count: 0, cost: 0, read: 0, none: 0, noneCost: 0, some: 0, unknown: 0, blocks: 0, causes: {} });
  const by = new Map();
  const total = blank('합계');
  for (const r of rows) {
    if (!isReviewKind(r.kind)) continue;
    if (!by.has(r.kind)) by.set(r.kind, blank(r.kind));
    const cost = Number.isFinite(Number(r.cost)) ? Number(r.cost) : 0;
    const c = r.report ? classifyReport(r.report) : null;
    for (const a of [by.get(r.kind), total]) {
      a.count += 1;
      a.cost += cost;
      if (!c) continue;
      a.read += 1;
      if (c.verdict === '막음 없음') {
        a.none += 1;
        a.noneCost += cost;
      } else if (c.verdict === '막음 있음') a.some += 1;
      else a.unknown += 1;
      a.blocks += c.blocks ?? 0;
      for (const [k, n] of Object.entries(c.causes)) a.causes[k] = (a.causes[k] ?? 0) + n;
    }
  }
  return { kinds: [...by.values()].sort((a, b) => b.cost - a.cost), total };
}

const pct = (n, d) => (d > 0 ? `${Math.round((n / d) * 100)}%` : '-');
const usd = (n) => `$${n.toFixed(0)}`;

export function formatReviewYield({ kinds, total }, { allCost = 0, top = 12 } = {}) {
  const lines = [];
  lines.push(`검토 일 ${total.count}건 ${usd(total.cost)}${allCost > 0 ? `(실무자 비용 ${usd(allCost)}의 ${pct(total.cost, allCost)})` : ''}, 끝 보고를 읽은 ${total.read}건 가운데 막음 없음 ${total.none}건(${usd(total.noneCost)}), 막음 있음 ${total.some}건, 못 가름 ${total.unknown}건`);
  lines.push('일 종류: 건수, 비용, 가른 것 가운데 막음 없이 끝난 몫, 읽은 막음 수, 못 가름');
  for (const k of kinds.slice(0, top)) {
    const judged = k.none + k.some;
    lines.push(`  ${k.kind}: ${k.count}건 ${usd(k.cost)}, 막음 없음 ${pct(k.none, judged)}(${k.none}/${judged}, ${usd(k.noneCost)}), 막음 ${k.blocks}, 못 가름 ${k.unknown}`);
  }
  const causes = Object.entries(total.causes).sort((a, b) => b[1] - a[1]);
  if (causes.length > 0) {
    const sum = causes.reduce((s, [, n]) => s + n, 0);
    lines.push(`막음의 까닭(셈 줄이 있는 보고): ${causes.map(([k, n]) => `${k} ${n}(${pct(n, sum)})`).join(', ')}`);
  }
  lines.push('막음 없이 끝난 검토도 통과를 확인한 것이라 헛돈으로 세지 않는다. 막음 없음이 높고 비싼 일 종류는 싼 정의와 짝 시험을, 같은 까닭이 되풀이되는 막음은 기계 검사로 옮길 후보로 본다.');
  return lines.join('\n');
}
