#!/usr/bin/env node
'use strict';
/**
 * node doc-section.cjs <문서> "<절 이름>" ["<절 이름>" ...]
 * 문서 머리(첫 절 앞)와 고른 절만 아래 절까지 찍는다. 긴 점검 목록에서 이번 일에 걸리는 절만 읽게 한다.
 * 절 이름은 머리 글과 같거나 머리 글에 든 낱말이다. 같은 이름이나 낱말이 위아래 절에 함께 걸리면 바깥 절을 고른다.
 * 없거나 같은 층 여럿에 걸리는 이름은 있는 절 목록과 함께 stderr로 알리고, 고른 절이 하나도 없을 때만 1로 끝난다
 * (「있으면」 읽으라는 절이 없는 설치에서도 나머지 절은 읽히게).
 * 설치 바닥 묶음에 둔다. 어느 묶음의 문서든 가리킬 수 있게 하려는 것이다.
 */
const fs = require('node:fs');
const path = require('node:path');

function pick(text, names) {
  const lines = text.split('\n');
  const heads = [];
  let fence = '';
  lines.forEach((l, i) => {
    const f = /^\s*(```|~~~)/.exec(l);
    if (f && (!fence || fence === f[1])) fence = fence ? '' : f[1];
    const m = !fence && /^(#{1,6})\s+(.*?)\s*$/.exec(l);
    if (m) heads.push({ i, level: m[1].length, text: m[2] });
  });
  const firstSection = heads.find((h) => h.level >= 2);
  const out = [lines.slice(0, firstSection ? firstSection.i : lines.length).join('\n').trimEnd()];
  const bad = [];
  const picked = new Set();
  const outer = (list) => list.filter((h) => h.level === Math.min(...list.map((x) => x.level)));
  for (const name of [...new Set(names)]) {
    if (!name.trim()) { bad.push('(빈 이름)'); continue; }
    // 설치 값 자리(「이 설치에서 더한 줄」) 아래에 키트 절과 같은 이름의 소절이 있어, 같은 이름도 바깥 층만 고른다.
    const exact = outer(heads.filter((h) => h.text === name));
    const hit = exact.length ? exact : outer(heads.filter((h) => h.text.includes(name)));
    if (hit.length !== 1) { bad.push(`${name}(${hit.length ? `${hit.length}곳에 걸림` : '없음'})`); continue; }
    const h = hit[0];
    if (picked.has(h.i)) continue;
    picked.add(h.i);
    const end = heads.find((x) => x.i > h.i && x.level <= h.level);
    out.push(lines.slice(h.i, end ? end.i : lines.length).join('\n').trimEnd());
  }
  return { text: `${out.filter(Boolean).join('\n\n')}\n`, bad, found: picked.size, sections: heads.filter((h) => h.level >= 2).map((h) => h.text) };
}

if (require.main === module) {
  const [file, ...names] = process.argv.slice(2);
  let text;
  try { text = fs.readFileSync(path.resolve(file || ''), 'utf8'); } catch { process.stderr.write(`문서를 못 읽음: ${file || '(빈 경로)'}\n사용: node doc-section.cjs <문서> "<절 이름>" ...\n`); process.exit(1); }
  const r = pick(text, names);
  if (r.bad.length || !names.length) process.stderr.write(`${names.length ? `못 고른 절: ${r.bad.join(', ')}` : '절 이름을 주어라'}\n있는 절: ${r.sections.join(' | ')}\n`);
  if (!r.found) process.exit(1);
  process.stdout.write(r.text);
}

module.exports = { pick };
