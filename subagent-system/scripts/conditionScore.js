/**
 * 조건 점수판: 일하는 체계가 지켜야 할 조건의 숫자를 있는 기록에서 주별로 뽑는다(work-metrics.js conditions가 부른다).
 * 왜: 조건마다 확인할 숫자를 적어 놓고도 끝낸 일당 비용, 체계 일의 몫, 고침 방식 분포, 검토 회차, 장치 상한을 한자리에서 볼 길이 없어
 *   조건이 지켜졌는지 가를 수 없었다.
 * 전제: 새 기록기는 두지 않고 고침, 판정, 예산, 회차, 장치 층, 문서 점검 기록만 읽는다. 조건마다 묶을 이름표와 상한은 사용자 값이라
 *   설치본 config.json의 conditions가 채운다. 뺄 조건: 회고의 낭비 보기와 효과 표가 같은 숫자를 주별로 찍게 되면 그쪽으로 합친다.
 */

// 되풀이로 세는 신호. 갈래 셈(fixLogHelpers.js의 labelTrend)과 같은 값이고, 그 파일은 피드백 묶음 몫이라 가져오지 않고 부르는 쪽이 stuck을 넘긴다.
export const REPEAT_SIGNALS = ['정정', '재발'];
export const WEEK_MS = 7 * 24 * 3600 * 1000;
// 고침 방식의 값: 싼 쪽은 빼기와 부를 때만 도는 검사, 비싼 쪽은 늘 읽히거나 말마다 도는 것. 유지, 무관, 물음은 고침이 아니라 뺀다.
export const CHEAP_WAYS = ['되돌림', '스크립트'];
export const COSTLY_WAYS = ['훅', '문장', '체크리스트'];

const zeros = (n) => Array(n).fill(0);
const bare = (s) => String(s ?? '').replace(/\s+/g, '');
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
export function median(list) {
  if (list.length === 0) return null;
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
// 오래된 주가 0번, 가장 최근 주가 마지막 칸. 구간 밖이거나 시각을 못 읽으면 -1.
export function weekSlot(at, now, weeks) {
  const t = typeof at === 'number' ? at : Date.parse(at ?? '');
  if (Number.isNaN(t)) return -1;
  const back = Math.floor((now - t) / WEEK_MS);
  return back < 0 || back >= weeks ? -1 : weeks - 1 - back;
}
const under = (dir, roots) => roots.some((r) => r && (dir === r || String(dir).startsWith(r.replace(/\/+$/, '') + '/')));

/**
 * fixes: parseFixes 결과. budget: 예산 원장 줄(열 이름 키). rounds: [{ date, project, task, round }].
 * deviceHistory: [{ at, hooks, always, injected, days, injectedPerHuman }]. healthTotals: [{ at, total }]. groups: [{ name, labels }]. caps: { hooks, alwaysChars, injectedCharsPerHuman }.
 * systemDirs: 체계 일로 볼 폴더(설정 폴더, 키트 원본). stuck: 되풀이 중 갈래 수(갈래 셈이 없는 설치면 null).
 */
// 검토 일: 일 종류 이름에 앞 낱말이 들고 뒤 낱말(고치는 일)이 없으면 결과물을 만드는 일이 아니라 대 보는 일로 센다. 표의 일 이름이 바뀌어도 따라가게 이름으로 가른다.
export const REVIEW_KIND_RE = /리뷰|검토|점검|판정|검수|대조|어긋남 찾기|시험 실행|review/i;
// 이름에 점검이 들었어도 목업과 화면 그림을 만들어 남기는 일은 판정을 따로 맡기는 결과물 만들기라 검토로 세지 않는다.
export const FIX_KIND_RE = /수정|반영|고침|고치|갱신|목업과 화면/;
const isReviewKind = (k) => REVIEW_KIND_RE.test(k ?? '') && !FIX_KIND_RE.test(k ?? '');
/**
 * workerCosts: 비용 기록 줄 [{ date, agentId, kind, cost }](실무자 하나에 한 줄). usage: 사용 기록 줄 [{ date, result }](재지시와 올림만 센다).
 */
// 줄마다 재는 구간이 회고 사이라 몇 시간뿐일 때가 있어, 마지막 줄 값 하나로는 일이 몰린 시간대에 따라 두 배쯤 흔들린다. 마지막 줄에서 7일 안의 줄을 사람 말 수로 무게를 둬 합친다.
function weekInjectedPerHuman(rows) {
  const last = rows.at(-1);
  let chars = 0;
  let humans = 0;
  for (const d of rows) {
    if (Date.parse(last.at) - Date.parse(d.at) > 7 * 86400000 || (d.days > 7 && d !== last) || !(d.injected > 0 && d.days > 0 && d.injectedPerHuman > 0)) continue;
    const total = d.injected * d.days;
    chars += total;
    humans += total / d.injectedPerHuman;
  }
  return humans ? Math.round(chars / humans) : last.injectedPerHuman;
}

export function conditionScore({ workerCosts = [], usage = [], fixes = [], budget = [], rounds = [], deviceHistory = [], healthTotals = [], groups = [], caps = {}, systemDirs = [], stuck = null, now = Date.now(), weeks = 4 } = {}) {
  const slot = (at) => weekSlot(at, now, weeks);

  const repeat = zeros(weeks);
  const found = { improve: zeros(weeks), corrected: zeros(weeks) };
  const ways = { cheap: zeros(weeks), costly: zeros(weeks) };
  const groupRows = groups.map((g) => ({ name: g.name, keys: new Set((g.labels ?? []).map(bare)), counts: zeros(weeks) }));
  for (const f of fixes) {
    const i = slot(f.at);
    if (i < 0) continue;
    if (REPEAT_SIGNALS.includes(f.signal)) {
      repeat[i] += 1;
      for (const g of groupRows) if (g.keys.has(bare(f.label))) g.counts[i] += 1;
    }
    if (f.signal === '개선') found.improve[i] += 1;
    if (f.signal === '정정') found.corrected[i] += 1;
    if (CHEAP_WAYS.includes(f.how)) ways.cheap[i] += 1;
    else if (COSTLY_WAYS.includes(f.how)) ways.costly[i] += 1;
  }

  const costs = Array.from({ length: weeks }, () => []);
  const secs = Array.from({ length: weeks }, () => []);
  const share = { total: zeros(weeks), system: zeros(weeks) };
  for (const b of budget) {
    if (b['종류'] !== '끝') continue;
    const i = slot(b['시각']);
    if (i < 0) continue;
    const c = num(b['메인 비용']) + num(b['서브 비용']);
    costs[i].push(c);
    secs[i].push(num(b['실제 초']));
    share.total[i] += c;
    if (under(b['프로젝트'], systemDirs)) share.system[i] += c;
  }
  const done = { count: costs.map((l) => l.length), cost: costs.map(median), secs: secs.map(median) };

  const perTask = Array.from({ length: weeks }, () => new Map());
  for (const r of rounds) {
    const i = slot(r.date);
    if (i < 0) continue;
    const key = `${r.project}\t${r.task}`;
    perTask[i].set(key, Math.max(perTask[i].get(key) ?? 0, num(r.round)));
  }
  const roundStats = { tasks: perTask.map((m) => m.size), median: perTask.map((m) => median([...m.values()])), max: perTask.map((m) => (m.size ? Math.max(...m.values()) : null)) };

  // 실무자 수와 검토 몫은 비용 기록(실무자 하나에 한 줄, 실제 비용)으로 센다. 사용 기록은 이어 시킨 줄마다 한 줄씩 늘고 토큰 칸이 마지막 문맥 크기라 부푼다.
  const roles = { workers: zeros(weeks), reviewCost: zeros(weeks), cost: zeros(weeks), reinstruct: zeros(weeks), escalate: zeros(weeks) };
  // 같은 실무자를 이어 시키면 비용 기록에 누적값이 줄마다 더 남아, 실무자마다 마지막 줄을 쓴다.
  const lastByAgent = new Map();
  workerCosts.forEach((c, n) => lastByAgent.set(c.agentId || `#${n}`, c));
  for (const c of lastByAgent.values()) {
    const i = slot(c.date);
    if (i < 0) continue;
    roles.workers[i] += 1;
    roles.cost[i] += num(c.cost);
    if (isReviewKind(c.kind)) roles.reviewCost[i] += num(c.cost);
  }
  for (const u of usage) {
    const i = slot(u.date);
    if (i < 0) continue;
    if (u.result === '재지시') roles.reinstruct[i] += 1;
    if (u.result === '올림') roles.escalate[i] += 1;
  }

  const deviceRows = deviceHistory.filter((d) => !Number.isNaN(Date.parse(d.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lastDevice = deviceRows.length ? { ...deviceRows.at(-1), injectedPerHuman: weekInjectedPerHuman(deviceRows) } : null;
  const over = [];
  if (lastDevice) {
    // 넣은 글자의 상한은 사람 말당이다. 하루 합계는 일이 많은 날 넘었다 내려오는 거짓 신호를 내서 상한과 견주지 않는다.
    for (const [key, capKey, name] of [['hooks', 'hooks', '훅 수'], ['always', 'alwaysChars', '늘 읽는 글자'], ['injectedPerHuman', 'injectedCharsPerHuman', '사람 말당 넣은 글자']]) {
      const cap = caps?.[capKey];
      if (Number.isFinite(cap) && Number.isFinite(lastDevice[key]) && lastDevice[key] > cap) over.push(name);
    }
  }
  const lastHealth = healthTotals.filter((h) => !Number.isNaN(Date.parse(h.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1) ?? null;

  return {
    weeks, stuck, repeat,
    groups: groupRows.map((g) => ({ name: g.name, counts: g.counts })),
    done, share, found, ways, rounds: roundStats, roles,
    device: lastDevice ? { ...lastDevice, caps: caps ?? {}, over } : null,
    docs: lastHealth,
  };
}

const per = (list, fmt = (v) => String(v)) => list.map((v) => (v === null || v === undefined ? '-' : fmt(v))).join('/');
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '-');
const day = (at) => String(at ?? '').slice(0, 10);
const capOf = (v) => (Number.isFinite(v) ? `상한 ${v}` : '상한 없음');

export function formatConditionScore(r) {
  const out = [`조건 점수판(최근 ${r.weeks}주, 오래된 주부터 / 로 나눔)`];
  out.push(`되풀이: ${r.stuck === null ? '되풀이 중 갈래 수 없음(피드백 묶음의 갈래 셈이 없다)' : `되풀이 중 ${r.stuck}갈래`}, 정정과 재발 ${per(r.repeat)}`);
  for (const g of r.groups) out.push(`  ${g.name}: ${per(g.counts)}`);
  if (r.groups.length === 0) out.push('  이름표 묶음 없음(config.json의 conditions.groups에 조건마다 묶을 이름표를 적으면 줄이 생긴다)');
  out.push(`끝낸 일: ${per(r.done.count)}건, 일 하나당 비용 중앙값 ${per(r.done.cost, (v) => `$${v.toFixed(2)}`)}, 걸린 초 중앙값 ${per(r.done.secs, (v) => String(Math.round(v)))}`);
  out.push(`체계 일의 몫: ${r.share.total.map((t, i) => pct(r.share.system[i], t)).join('/')} (비용 ${per(r.share.system, (v) => `$${v.toFixed(0)}`)} / 전체 ${per(r.share.total, (v) => `$${v.toFixed(0)}`)})`);
  out.push(`지적 없이 고침: 개선 ${per(r.found.improve)}, 정정 ${per(r.found.corrected)}`);
  out.push(`고침 방식: 싼 쪽 ${per(r.ways.cheap)}, 비싼 쪽 ${per(r.ways.costly)}, 싼 쪽 비율 ${r.ways.cheap.map((c, i) => pct(c, c + r.ways.costly[i])).join('/')}`);
  if (r.roles) out.push(`역할과 검증: 실무자 ${per(r.roles.workers)}건, 검토 일의 비용 몫 ${r.roles.cost.map((t, i) => pct(r.roles.reviewCost[i], t)).join('/')}, 재지시 ${per(r.roles.reinstruct)}, 올림 ${per(r.roles.escalate)}`);
  out.push(`검토 회차: 회차 일 ${per(r.rounds.tasks)}개, 회차 수 중앙값 ${per(r.rounds.median)}, 최대 ${per(r.rounds.max)}`);
  if (r.device) {
    const c = r.device.caps;
    const round = (v) => (Number.isFinite(v) ? Math.round(v) : '-');
    const legacy = Number.isFinite(c.injectedChars) && !Number.isFinite(c.injectedCharsPerHuman) ? ' (caps.injectedChars는 하루 합계라 견주지 않는다. caps.injectedCharsPerHuman으로 옮긴다)' : '';
    out.push(`장치 총량(${day(r.device.at)}): 훅 ${r.device.hooks}(${capOf(c.hooks)}), 늘 읽는 글자 ${r.device.always}(${capOf(c.alwaysChars)}), 사람 말당 넣은 글자 ${round(r.device.injectedPerHuman)}(${capOf(c.injectedCharsPerHuman)}), 하루 넣은 글자 ${round(r.device.injected)}${r.device.over.length ? `, 넘음: ${r.device.over.join(', ')}` : ''}${legacy}`);
  } else out.push('장치 총량: 기록 없음(work-metrics.js waste --record가 남긴다)');
  out.push(r.docs ? `문서(${day(r.docs.at)}): 문서 점검 합계 ${r.docs.total}` : '문서: 기록 없음(work-metrics.js health --record가 남긴다)');
  return out;
}
