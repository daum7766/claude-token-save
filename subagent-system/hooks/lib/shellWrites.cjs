'use strict';

/**
 * 셸 명령이 쓰는 파일 경로를 절대 경로 목록으로 돌려주는 도우미. 여러 훅이 같은 해석을 쓰려고 한 곳에 둔다.
 *   - 멈춤 검사(hooks/stall-check.js)의 열린 칸 대조: 이번 세션이 고친 진행 기록을 모은다.
 * 풀어 주는 꼴: `cd <폴더> && …`의 cd 뒤 상대경로, `>`와 `>>` 리다이렉트, `python3 - <<EOF` 안의 `p='…'` 뒤 `open(p,'w')`나 `open('…','w')`,
 *   `sed -i`, `tee`, `cp`와 `mv`의 받는 쪽, `~`와 `$HOME`. 해석 자체는 bashTargets.cjs가 하고, 이 파일은 그 결과를 절대 경로로 바꾼다.
 * 왜: 같은 일(셸 명령에서 고친 파일 경로 얻기)을 훅마다 따로 해석하면 한쪽만 고치고 다른 쪽이 남는다. 열린 칸 대조는 `cd ~/.claude && cat >> docs/plan/work/x.md`를
 *   대화 기록의 작업 폴더 기준으로 풀어 없는 경로를 적었다(10일 125번 가운데 19번).
 * 전제: 셸을 실제로 풀지 않는 어림이다. 대상을 모르는 바꿈('*', '?', '§'가 든 것, 따옴표 글 'Q')은 경로가 아니라 버린다. 존재 여부는 보지 않는다(부르는 쪽이 정한다).
 *   해석기(bashTargets.cjs)를 못 불러오면 null을, 불렀으면 빈 목록이라도 배열을 돌려준다.
 */

const path = require('node:path');
const os = require('node:os');
// bashTargets.cjs가 없는 옛 배치에서는 null을 돌려 부르는 쪽이 옛 해석으로 돌아가게 한다.
let bashTargets = null;
try { ({ bashTargets } = require('../bashTargets.cjs')); } catch { bashTargets = null; }

const homeOf = (home) => home || process.env.HOME || os.homedir();

function shellWrittenFiles(cmd, cwd = '', home = '') {
  const h = homeOf(home);
  if (!bashTargets) return null;
  if (typeof cmd !== 'string' || !cmd) return [];
  let targets;
  try { targets = bashTargets(cmd.replace(/\$\{HOME\}|\$HOME\b/g, h), cwd || ''); } catch { return []; }
  const out = new Set();
  for (let t of targets) {
    if (typeof t !== 'string' || !t || t === '*' || t === '?' || t === 'Q' || t.includes('§') || /(?:^|\/)[?*](?:\/|$)/.test(t) || /(?:^|\/)Q(?:\/|$)/.test(t)) continue;
    if (t === '/HOME' || t.startsWith('/HOME/')) t = h + t.slice(5);
    else if (t === '~' || t.startsWith('~/')) t = h + t.slice(1);
    if (!path.isAbsolute(t)) { if (!cwd) continue; t = path.join(cwd, t); }
    out.add(path.normalize(t));
  }
  return [...out];
}

module.exports = { shellWrittenFiles };
