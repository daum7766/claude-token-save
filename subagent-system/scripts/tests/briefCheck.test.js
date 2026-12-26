import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(SUB, 'hooks', 'brief-check.js');
const { parseRoutingTable, launchedInSession, reReviewProblem } = createRequire(import.meta.url)(HOOK);

const TABLE = [
  '| | low | medium | high | xhigh |',
  '|:---|:---|:---|:---|:---|',
  '| **Haiku** | 파일 탐색과 검색 | 번역 키 반영 | | |',
  '| **Sonnet** | 분석과 가공「(시험: 다음 1건 `haiku-high`)」, 코드 정리 검토(/simplify, 찾기만) | 문서 작성, 구현과 문서 | 리뷰 지적 수정 | |',
  '| **Opus** | 데이터 가공 | 영향 범위 조사(바뀌는 코드와 컴포넌트를 쓰는 곳 전수) 「(고정)」 | 최종 코드 리뷰 「(고정)」 | 다시 보내는 일 |',
].join('\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-check-'));
const tableFile = path.join(dir, 'ROUTING_TABLE.md');
fs.writeFileSync(tableFile, `# 라우팅 표\n\n${TABLE}\n`);

// 설정 폴더는 기본으로 비어 있는 임시 폴더라 시험이 이 컴퓨터의 설정에 기대지 않는다(결정어는 기본 「사용자」).
function run(toolInput, { routing = tableFile, toolName = 'Agent', hook = HOOK, records = path.join(dir, 'no-records'), transcript, configDir = path.join(dir, 'no-config') } = {}) {
  const env = { ...process.env, SUBAGENT_RECORDS_DIR: records, CLAUDE_CONFIG_DIR: configDir };
  if (routing === null) delete env.BRIEF_CHECK_ROUTING_FILES;
  else env.BRIEF_CHECK_ROUTING_FILES = routing;
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, ...(transcript ? { transcript_path: transcript } : {}) }), encoding: 'utf8', env });
  return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null };
}

const FILLER = '세부 지시: 아래 파일들을 읽고 요구대로 고친다. '.repeat(40);
const GOAL = '목표: 훅이 입력표대로 막고 통과시키는 것.\n';
const DOC = '결정 문서: /work/docs/decision.md\n';
const brief = (head) => head + FILLER;
const medium = { subagent_type: 'sonnet-medium', description: '문서 작성' };

function reason(r) {
  assert.equal(r.out.hookSpecificOutput.permissionDecision, 'deny');
  return r.out.hookSpecificOutput.permissionDecisionReason;
}

describe('지시문 검사 훅 brief-check', () => {
  it('목표 줄이 없는 600자 넘는 지시는 deny하고 목표 줄이 빠졌다고 알린다', () => {
    assert.match(reason(run({ ...medium, prompt: brief(DOC) })), /`목표:` 줄이 없다/);
  });

  it('목표 줄과 결정 문서 경로가 있으면 통과한다', () => {
    assert.equal(run({ ...medium, prompt: brief(GOAL + DOC) }).out, null);
  });

  it('결정 문서: 없음(까닭)이 있으면 통과한다', () => {
    assert.equal(run({ ...medium, prompt: brief(GOAL + '결정 문서: 없음(이번 일은 대화에서 정한 것이 없다)\n') }).out, null);
  });

  it('결정 문서 경로도 없음 표시도 없으면 deny한다', () => {
    assert.match(reason(run({ ...medium, prompt: brief(GOAL) })), /결정 문서 경로가 없다/);
  });

  it('까닭이 빈 「결정 문서: 없음()」은 deny한다', () => {
    assert.match(reason(run({ ...medium, prompt: brief(GOAL + '결정 문서: 없음()\n') })), /결정 문서 경로가 없다/);
  });

  it('목표와 결정 문서가 모두 빠지면 둘 다 알린다', () => {
    const msg = reason(run({ ...medium, prompt: brief('') }));
    assert.match(msg, /`목표:` 줄/);
    assert.match(msg, /결정 문서 경로/);
  });

  it('deny 메시지에 왜와 전제가 들어 있다', () => {
    const msg = reason(run({ ...medium, prompt: brief('') }));
    assert.match(msg, /왜:/);
    assert.match(msg, /전제:/);
  });

  it('haiku 정의는 목표 줄이 없어도 통과한다', () => {
    assert.equal(run({ subagent_type: 'haiku-low', description: '파일 탐색과 검색', prompt: brief('') }).out, null);
  });

  it('prompt가 599자면 통과하고 600자면 검사한다', () => {
    assert.equal(run({ ...medium, prompt: 'a'.repeat(599) }).out, null);
    assert.match(reason(run({ ...medium, prompt: 'a'.repeat(600) })), /`목표:` 줄/);
  });

  it('표 칸보다 높은 정의로 보내면서 높임이 없으면 deny한다', () => {
    assert.match(reason(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief(GOAL + DOC) })), /높임:/);
  });

  it('prompt나 description에 높임 까닭이 있으면 통과한다', () => {
    assert.equal(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief(GOAL + DOC + '높임: 판단이 갈려 놓치면 신호가 없다\n') }).out, null);
    assert.equal(run({ subagent_type: 'opus-high', description: '문서 작성 높임: 범위가 넓다', prompt: brief(GOAL + DOC) }).out, null);
    assert.equal(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief(GOAL + DOC + '- **높임:** 「판정」이 갈린다\n') }).out, null, '굵은 글씨로 적은 까닭도 까닭이다');
  });

  it('올림 줄이 있으면 표 칸보다 높은 정의여도 통과하고, 거절 문구가 올림 길도 알린다', () => {
    const up = { subagent_type: 'sonnet-medium', description: '분석과 가공' };
    assert.match(reason(run({ ...up, prompt: brief(GOAL + DOC) })), /올림:/);
    assert.equal(run({ ...up, prompt: brief(GOAL + DOC + '올림: sonnet-low에서 파일을 빠뜨려 올림\n') }).out, null);
    assert.equal(run({ subagent_type: 'opus-xhigh', description: '문서 작성', prompt: brief(GOAL + DOC + '올림: opus-high 실패, Fable 단계\n') }).out, null);
  });

  it('올림 줄이 있어도 목표와 결정 문서 검사는 그대로 한다', () => {
    const msg = reason(run({ subagent_type: 'opus-xhigh', description: '문서 작성', prompt: brief('올림: 앞 실패\n') }));
    assert.match(msg, /`목표:` 줄/);
    assert.match(msg, /결정 문서 경로/);
  });

  it('높임이 「없음」이거나 비었으면 까닭이 아니라 표 칸보다 높은 정의를 막고, 표 칸의 정의면 지나간다', () => {
    for (const v of ['높임: 없음', '높임:없음(표대로)', '높임:', '**높임:** 없음', '높임: (없음)', '높임: `없음`', '높임: -', '높임: 해당 없음']) {
      assert.match(reason(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief(GOAL + DOC + v + '\n') })), /까닭으로 보지 않는다/, v);
    }
    assert.equal(run({ subagent_type: 'sonnet-medium', description: '문서 작성', prompt: brief(GOAL + DOC + '높임: 없음\n') }).out, null);
  });

  it('표 칸과 같거나 낮은 정의는 높임이 없어도 통과한다', () => {
    assert.equal(run({ ...medium, prompt: brief(GOAL + DOC) }).out, null);
    assert.equal(run({ subagent_type: 'sonnet-low', description: '리뷰 지적 수정', prompt: brief(GOAL + DOC) }).out, null);
  });

  it('괄호 안 쉼표가 있는 일 이름도 표 칸으로 찾는다', () => {
    assert.match(reason(run({ subagent_type: 'sonnet-high', description: '코드 정리 검토', prompt: brief(GOAL + DOC) })), /sonnet-low 칸/);
  });

  it('쪼갠 두 칸(일[기준] 둘)은 다른 일로 읽어 쉬운 쪽을 표보다 높게 보내면 deny한다', () => {
    const split = [
      '| | low | medium | high | xhigh |',
      '|:---|:---|:---|:---|:---|',
      '| **Sonnet** | | 버그 원인 찾기[재현 있음] | | |',
      '| **Opus** | | | 버그 원인 찾기[재현 없음] 「(고정)」, 「무조건 Opus」 영역 판단 | |',
    ].join('\n');
    const names = parseRoutingTable(split).map((x) => x.name);
    assert.deepEqual(names, ['버그 원인 찾기[재현 있음]', '버그 원인 찾기[재현 없음]', '「무조건 Opus」 영역 판단']);
    const file = path.join(dir, 'ROUTING_SPLIT.md');
    fs.writeFileSync(file, split);
    const input = { subagent_type: 'opus-high', description: '버그 원인 찾기[재현 있음]', prompt: brief(GOAL + DOC) };
    assert.match(reason(run(input, { routing: file })), /sonnet-medium 칸/);
    assert.equal(run({ ...input, description: '버그 원인 찾기[재현 없음]' }, { routing: file }).out, null);
  });

  it('표에서 일 종류를 못 찾거나 정의 이름이 표 형식이 아니면 정의 비교를 건너뛴다', () => {
    assert.equal(run({ subagent_type: 'opus-xhigh', description: '표에 없는 일: 새 조사', prompt: brief(GOAL + DOC) }).out, null);
    assert.equal(run({ subagent_type: 'general-purpose', description: '아무 설명', prompt: brief(GOAL + DOC) }).out, null);
  });

  it('description에 표의 일 이름도 「표에 없는 일:」도 없으면 deny하고 꼴을 알린다', () => {
    assert.match(reason(run({ subagent_type: 'sonnet-high', description: '9회차 막음 고침', prompt: brief(GOAL + DOC) })), /표에 없는 일: <이름>/);
    // 후보: 보낸 정의가 맡는 칸의 일 이름만 싣는다(sonnet-high는 「리뷰 지적 수정」 한 칸, 다른 칸 이름은 없다)
    const hi = reason(run({ subagent_type: 'sonnet-high', description: '9회차 막음 고침', prompt: brief(GOAL + DOC) }));
    assert.match(hi, /sonnet-high가 맡는 칸의 일 이름: 리뷰 지적 수정\./);
    assert.doesNotMatch(hi, /문서 작성|최종 코드 리뷰/);
    const med = reason(run({ subagent_type: 'sonnet-medium', description: '9회차 막음 고침', prompt: brief(GOAL + DOC) }));
    assert.match(med, /일 이름: 문서 작성, 구현과 문서\./);
    assert.equal(run({ subagent_type: 'sonnet-high', description: '리뷰 지적 수정: 9회차 막음 고침', prompt: brief(GOAL + DOC) }).out, null);
    assert.equal(run({ subagent_type: 'sonnet-high', description: '표에 없는 일: 막음 고침, 9회차', prompt: brief(GOAL + DOC) }).out, null);
    assert.match(reason(run({ subagent_type: 'sonnet-high', description: '9회차 막음 고침', prompt: brief(GOAL + DOC + '표에 없는 일: 막음 고침\n') })), /description에 라우팅 표/);
  });

  it('표를 읽지 못하면 description 일 이름 검사도 건너뛴다', () => {
    assert.equal(run({ subagent_type: 'sonnet-high', description: '9회차 막음 고침', prompt: brief(GOAL + DOC) }, { routing: path.join(dir, 'none.md') }).out, null);
  });

  it('표 파일을 읽지 못하면 정의 비교만 건너뛰고 목표 검사는 그대로 한다', () => {
    const missing = path.join(dir, 'none.md');
    assert.equal(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief(GOAL + DOC) }, { routing: missing }).out, null);
    assert.match(reason(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief(DOC) }, { routing: missing })), /`목표:` 줄/);
  });

  it('Agent가 아닌 도구 입력과 깨진 입력은 막지 않고 통과한다', () => {
    assert.equal(run({ prompt: brief('') }, { toolName: 'Bash' }).out, null);
    const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  it('환경 변수가 없으면 훅 옆 설치본 docs/ROUTING_TABLE.md의 표로 정의 비교를 한다', () => {
    const installed = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-check-installed-'));
    fs.mkdirSync(path.join(installed, 'hooks'));
    fs.mkdirSync(path.join(installed, 'docs'));
    fs.copyFileSync(HOOK, path.join(installed, 'hooks', 'brief-check.js'));
    fs.copyFileSync(path.join(SUB, 'hooks', 'package.json'), path.join(installed, 'hooks', 'package.json'));
    fs.writeFileSync(path.join(installed, 'docs', 'ROUTING_TABLE.md'), TABLE);
    const copy = path.join(installed, 'hooks', 'brief-check.js');
    const input = { subagent_type: 'opus-high', description: '문서 작성', prompt: brief(GOAL + DOC) };
    assert.match(reason(run(input, { routing: null, hook: copy })), /높임:/);
  });

  it('본문을 brief 파일에 두고 가리키기만 한 짧은 지시문도 그 파일까지 합쳐 묶음 검사를 한다', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-file-'));
    const file = path.join(d, 'brief.md');
    const short = { subagent_type: 'sonnet-medium', description: '문서 작성', prompt: `공통 지시 ${file} 를 읽고 묶음 03을 적용한다.` };
    fs.writeFileSync(file, GOAL + DOC + FILLER + '\n사용자가 정한 기능은 빼지 않는다.\n');
    assert.match(reason(run(short)), /부딪힐 때/);
    fs.writeFileSync(file, GOAL + DOC + FILLER + '\n지킬 결정: 사용자가 정한 기능은 빼지 않는다.\n부딪힐 때: 결정 문서가 먼저다.\n');
    assert.equal(run(short).out, null);
  });

  describe('묶음 판정 검사는 번호가 이름표로 선 꼴만 묶음 표시로 본다', () => {
    const { isBatchJudging } = createRequire(import.meta.url)(HOOK);
    it('이름표 꼴은 묶음 표시다', () => {
      assert.equal(isBatchJudging('PLAN.md의 「묶음 2. 설정 화면」를 적용한다.', '구현'), true);
      assert.equal(isBatchJudging('구현을 적용한다.', '구현과 문서: 설정 화면(묶음 3, 저장 함수)'), true);
      assert.equal(isBatchJudging('표의 묶음 01을 채워 판정한다.', '문서 점검'), true);
      assert.equal(isBatchJudging('맡은 묶음(묶음 1, 흐름 문서)을 점검한다.', '점검'), true);
      assert.equal(isBatchJudging('docs/apply/packet-02.md를 적용한다.', '문서 갱신'), true);
      assert.equal(isBatchJudging('검수한다.', '문서 검토 묶음 2 보고'), true);
    });
    it('개수, 차례, 단위, 이상이 붙은 셈 말은 묶음 표시가 아니다', () => {
      for (const t of ['효과 표 묶음 6개는 이름만 바뀌었다.', '겹친 묶음 291개를 센다.', '겹친 묶음 3 이상이고 가리킴이 아닌 것.', '정답 묶음 2차를 만든다.', '첫 묶음 13건 반영.', '고침 묶음 5c046f32를 점검한다.']) {
        assert.equal(isBatchJudging(`${t} 판정한다.`, '문서 검토'), false, t);
      }
      assert.equal(isBatchJudging('판정한다.', '용어 점검 첫 묶음 13건 반영'), false);
    });
    it('판정, 적용, 검수, 점검 낱말이 없으면 이름표가 있어도 보지 않는다', () => {
      assert.equal(isBatchJudging('「묶음 2. 설정 화면」를 만든다.', '구현(묶음 2)'), false);
    });
    it('셈 말만 있는 긴 지시는 지킬 결정 줄이 없어도 막지 않는다', () => {
      const p = brief(GOAL + DOC + '효과 표 묶음 6개를 판정한다.\n');
      assert.equal(run({ subagent_type: 'opus-medium', description: '문서 내용 검토: 판정', prompt: p }, { routing: null }).out, null);
    });
    it('이름표가 있는 나눈 묶음 일은 지킬 결정 줄이 없으면 막는다', () => {
      const p = brief(GOAL + DOC + 'PLAN.md의 「묶음 2. 설정 화면」를 적용한다.\n');
      assert.match(reason(run({ subagent_type: 'sonnet-medium', description: '구현과 문서: 설정 화면(묶음 2)', prompt: p })), /부딪힐 때/);
    });
  });

  describe('조회용 기본 정의는 목표 줄과 결정 문서를 요구하지 않는다', () => {
    const lookup = FILLER + '공식 문서에서 훅 입력 필드를 찾아 인용해 답하라.';
    it('web-fetch와 claude-code-guide의 긴 물음은 통과한다', () => {
      for (const type of ['web-fetch', 'claude-code-guide', 'Explore']) assert.equal(run({ subagent_type: type, description: '공식 문서 확인', prompt: lookup }).out, null, type);
    });
    it('일을 맡기는 정의와 정의를 안 밝힌 지시는 그대로 요구한다', () => {
      assert.match(reason(run({ subagent_type: 'sonnet-medium', description: '문서 작성', prompt: lookup })), /목표/);
      assert.match(reason(run({ description: '문서 작성', prompt: lookup })), /목표/);
      assert.match(reason(run({ subagent_type: 'general-purpose', description: '문서 작성', prompt: lookup })), /목표/);
    });
  });

  describe('결정어', () => {
    const configWith = (words) => {
      const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-cfg-'));
      fs.mkdirSync(path.join(cfg, 'subagent-system'));
      fs.writeFileSync(path.join(cfg, 'subagent-system', 'config.json'), JSON.stringify({ decisionWords: words }));
      return cfg;
    };
    const batchBrief = (decided) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-word-'));
      const file = path.join(d, 'brief.md');
      fs.writeFileSync(file, GOAL + DOC + FILLER + `\n${decided} 기능은 빼지 않는다.\n부딪힐 때: 결정 문서가 먼저다.\n`);
      return { subagent_type: 'sonnet-medium', description: '문서 작성', prompt: `공통 지시 ${file} 를 읽고 묶음 03을 적용한다.` };
    };

    it('config 결정어가 팀장이면 「팀장이 정한」을 지킬 결정 줄로 받는다', () => {
      const cfg = configWith(['팀장']);
      assert.equal(run(batchBrief('팀장이 정한'), { configDir: cfg }).out, null);
      assert.match(reason(run(batchBrief('대표가 정한'), { configDir: cfg })), /지킬 결정/);
    });

    it('config 결정어가 대표와 사용자이면 「대표가 정한」과 「사용자가 정한」을 받는다', () => {
      const cfg = configWith(['대표', '사용자']);
      assert.equal(run(batchBrief('대표가 정한'), { configDir: cfg }).out, null);
      assert.equal(run(batchBrief('사용자가 정한'), { configDir: cfg }).out, null);
    });

    it('설정이 없으면 기본 결정어 「사용자」만 받는다', () => {
      assert.equal(run(batchBrief('사용자가 정한')).out, null);
      assert.match(reason(run(batchBrief('팀장이 정한'))), /지킬 결정/);
    });
  });

  describe('회사 규칙 묶음 없음', () => {
    // 깐 상태 기록을 만든다. 묶음 이름만 적고 조각은 비운다(훅은 이름만 본다).
    const lockedConfig = (names) => {
      const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-lock-'));
      fs.mkdirSync(path.join(cfg, 'subagent-system'));
      fs.writeFileSync(path.join(cfg, 'subagent-system', 'bundles.lock.json'), JSON.stringify({ lockVersion: 1, installed: Object.fromEntries(names.map((n) => [n, { options: [], parts: {} }])) }));
      return cfg;
    };
    const routingOnly = lockedConfig(['routing']);
    const batchFile = (decided) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-nocompany-'));
      const file = path.join(d, 'brief.md');
      fs.writeFileSync(file, FILLER + `\n${decided}\n`);
      return { subagent_type: 'sonnet-medium', description: '문서 작성', prompt: `공통 지시 ${file} 를 읽고 묶음 03을 적용한다.` };
    };

    it('회사 규칙이 안 깔리면 목표 줄과 결정 문서 줄 검사를 쉰다', () => {
      assert.equal(run({ ...medium, prompt: brief('') }, { configDir: routingOnly }).out, null);
    });

    it('회사 규칙이 안 깔리면 지킬 결정 줄 검사도 쉰다', () => {
      assert.equal(run(batchFile('사용자가 정한 기능은 빼지 않는다.'), { configDir: routingOnly }).out, null);
    });

    it('회사 규칙이 안 깔려도 라우팅 꼴(높임, 표에 없는 일)은 그대로 막는다', () => {
      assert.match(reason(run({ subagent_type: 'opus-high', description: '문서 작성', prompt: brief('') }, { configDir: routingOnly })), /높임:/);
      assert.match(reason(run({ subagent_type: 'sonnet-high', description: '9회차 막음 고침', prompt: brief('') }, { configDir: routingOnly })), /표에 없는 일: <이름>/);
    });

    it('회사 규칙이 깔린 기록이면 목표 줄 검사를 지금과 같이 한다', () => {
      const withCompany = lockedConfig(['routing', 'company']);
      assert.match(reason(run({ ...medium, prompt: brief('') }, { configDir: withCompany })), /`목표:` 줄/);
      assert.match(reason(run(batchFile('사용자가 정한 기능은 빼지 않는다.'), { configDir: withCompany })), /부딪힐 때/);
    });

    it('기록이 없거나 깨졌으면 깔린 것으로 보고 목표 줄 검사를 한다', () => {
      assert.match(reason(run({ ...medium, prompt: brief('') })), /`목표:` 줄/);
      const broken = lockedConfig(['routing']);
      fs.writeFileSync(path.join(broken, 'subagent-system', 'bundles.lock.json'), '{ 깨진 기록');
      assert.match(reason(run({ ...medium, prompt: brief('') }, { configDir: broken })), /`목표:` 줄/);
    });
  });

  describe('시험 표시 칸', () => {
    const rec = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-check-rec-'));
    const usage = (lines) => fs.writeFileSync(path.join(rec, 'subagent-usage.tsv'), lines.join('\n') + '\n');
    const row = (def, kind, memo) => ['2026-10-31', '/p', def, kind, '1', '1', '1', 'ok', memo].join('\t');
    const low = { subagent_type: 'sonnet-low', description: '분석과 가공', prompt: brief(GOAL + DOC) };

    it('표에서 시험 정의를 읽는다', () => {
      assert.equal(parseRoutingTable(TABLE).find((x) => x.name === '분석과 가공').trial, 'haiku-high');
    });

    it('회고 뒤 시험 정의로 보낸 건이 2건 아래인데 칸 정의로 보내면 deny한다', () => {
      usage(['회고\t-\t회고', row('haiku-high', '분석과 가공', 'a1111111111 첫 시험')]);
      assert.match(reason(run(low, { records: rec })), /시험 건너뜀:/);
    });

    it('같은 agentId 두 줄은 1건으로 세고, 회고 앞 줄은 세지 않는다', () => {
      usage([row('haiku-high', '분석과 가공', 'a2222222222'), '회고\t-\t회고', row('haiku-high', '분석과 가공', 'a1111111111 표에서 찾음'), row('haiku-high', '분석과 가공', 'a1111111111 요지')]);
      assert.match(reason(run(low, { records: rec })), /1건이다/);
    });

    it('사용 기록에 아직 없어도 이 세션에서 띄운 시험 정의는 센다(한꺼번에 띄우거나 앞 시험이 도는 중)', () => {
      usage(['회고\t-\t회고']);
      const t = path.join(rec, 'session.jsonl');
      const launch = (id) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'haiku-high', description: '분석과 가공', prompt: 'x' } }] } });
      fs.writeFileSync(t, [launch('t1'), launch('t2')].join('\n') + '\n');
      assert.equal(run(low, { records: rec, transcript: t }).out, null);
      fs.writeFileSync(t, launch('t1') + '\n');
      assert.match(reason(run(low, { records: rec, transcript: t })), /1건이다/);
    });

    it('대화 기록을 한 문자열로 읽지 않는다(약 512MB를 넘으면 오류가 나고, 훅은 그 오류를 통과로 친다)', () => {
      const t = path.join(rec, 'whole-read.jsonl');
      const call = (def, description) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: def, description, prompt: '앞 지시' } }] } });
      fs.writeFileSync(t, [call('haiku-high', '분석과 가공'), call('opus-medium', '최종 코드 리뷰: 가')].join('\n') + '\n');
      const real = fs.readFileSync;
      fs.readFileSync = (f, ...rest) => { if (String(f).endsWith('.jsonl')) throw new Error('통째로 읽음'); return real(f, ...rest); };
      try {
        assert.equal(launchedInSession(t, 'haiku-high', '분석과 가공'), 1);
        assert.match(reReviewProblem('다시 리뷰: 고친 커밋만 본다', '최종 코드 리뷰: 나', t), /새 리뷰어/);
      } finally { fs.readFileSync = real; }
    });

    it('이 세션에서 띄운 시험이라도 마지막 회고 경계 앞의 것은 세지 않는다', () => {
      usage(['회고\t-\t회고\t2026-11-07T20:08:35.776Z\t1\t0\t-']);
      const t = path.join(rec, 'session-old.jsonl');
      const launch = (id, ts) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'haiku-high', description: '분석과 가공', prompt: 'x' } }] } });
      fs.writeFileSync(t, [launch('t1', '2026-11-07T15:19:06.499Z'), launch('t2', '2026-11-07T15:55:28.752Z')].join('\n') + '\n');
      assert.match(reason(run(low, { records: rec, transcript: t })), /0건이다/);
      fs.appendFileSync(t, launch('t3', '2026-11-08T01:10:38.328Z') + '\n');
      assert.match(reason(run(low, { records: rec, transcript: t })), /1건이다/);
    });

    it('시험 정의로 2건 보냈으면 칸 정의로 보내도 통과한다', () => {
      usage(['회고\t-\t회고', row('haiku-high', '분석과 가공', 'a1111111111'), row('haiku-high', '분석과 가공', 'a3333333333')]);
      assert.equal(run(low, { records: rec }).out, null);
    });

    it('시험 건너뜀이나 높임 줄이 있으면 통과한다', () => {
      usage(['회고\t-\t회고']);
      assert.equal(run({ ...low, prompt: brief(GOAL + DOC + '시험 건너뜀: 판단이 갈리는 묶음\n') }, { records: rec }).out, null);
      assert.equal(run({ ...low, description: '분석과 가공 높임: 범위가 넓다', subagent_type: 'sonnet-medium' }, { records: rec }).out, null);
    });

    it('원래 칸이 haiku인 시험 표시도 haiku 칸 정의로 보내면 deny한다(짧은 지시도 같다)', () => {
      // haiku 정의를 통째로 건너뛰어 haiku-high 칸의 시험 표시가 8건 동안 한 번도 걸리지 않았다.
      const haikuTable = path.join(rec, 'haiku-table.md');
      fs.writeFileSync(haikuTable, TABLE.replace('| **Haiku** | 파일 탐색과 검색 | 번역 키 반영 | | |', '| **Haiku** | 파일 탐색과 검색 | 번역 키 반영 | 계획 구현「(시험: 2건 이상 `haiku-medium`)」 | |'));
      usage(['회고\t-\t회고']);
      const high = { subagent_type: 'haiku-high', description: '계획 구현: 예산 조건', prompt: brief(GOAL + DOC) };
      assert.match(reason(run(high, { records: rec, routing: haikuTable })), /시험 건너뜀:/);
      assert.match(reason(run({ ...high, prompt: '짧은 지시' }, { records: rec, routing: haikuTable })), /0건이다/);
      assert.equal(run({ ...high, subagent_type: 'haiku-medium' }, { records: rec, routing: haikuTable }).out, null);
      assert.equal(run({ ...high, prompt: brief('시험 건너뜀: 단계가 길다\n') }, { records: rec, routing: haikuTable }).out, null);
    });

    it('사용 기록을 못 읽으면 시험 검사만 건너뛴다', () => {
      assert.equal(run(low).out, null);
    });
  });

  describe('짝 표시 칸', () => {
    const rec = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-check-pair-'));
    const table = path.join(rec, 'pair-table.md');
    fs.writeFileSync(table, TABLE.replace('최종 코드 리뷰 「(고정)」', '최종 코드 리뷰 「(고정)」 (짝: `opus-medium`)'));
    const pairs = (n, ids = true) => fs.writeFileSync(path.join(rec, 'pair-trials.tsv'), ['시각\t칸', ...Array.from({ length: n }, (_, i) => ['t', '최종 코드 리뷰', 'x', 'opus-high', '2', '통과', 'opus-medium', '1', '통과', '', ...(ids ? [`a${i}`, `b${i}`] : [])].join('\t'))].join('\n') + '\n');
    const t = path.join(rec, 'session.jsonl');
    const launched = (...defs) => fs.writeFileSync(t, defs.map((d) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Agent', input: { subagent_type: d, description: '최종 코드 리뷰: 묶음', prompt: 'x' } }] } })).join('\n') + '\n');
    const review = { subagent_type: 'opus-high', description: '최종 코드 리뷰: 묶음', prompt: brief(GOAL + DOC) };
    const go = (input = review) => run(input, { records: rec, routing: table, transcript: t }).out;

    it('칸의 정의로 처음 보낼 때 막지 않고 짝 시험을 알린다', () => {
      pairs(1);
      launched('opus-high');
      const out = go().hookSpecificOutput;
      assert.equal(out.permissionDecision, undefined);
      assert.match(out.additionalContext, /opus-medium.*1\/3건/);
    });

    it('이 세션에서 이미 알렸거나 아래 정의로도 보냈으면 알리지 않는다', () => {
      pairs(1);
      launched('opus-high', 'opus-high');
      assert.equal(go(), null);
      launched('opus-high', 'opus-medium');
      assert.equal(go(), null);
    });

    it('짝 시험 세 건이 적혔으면 알리지 않고, agentId 없는 옛 줄은 세지 않는다', () => {
      launched('opus-high');
      pairs(3);
      assert.equal(go(), null);
      pairs(3, false);
      assert.match(go().hookSpecificOutput.additionalContext, /0\/3건/);
    });

    it('아래 정의로 보내는 짝 자체와 짝 표시가 없는 칸은 알리지 않는다', () => {
      pairs(0);
      launched('opus-medium');
      assert.equal(go({ ...review, subagent_type: 'opus-medium' }), null);
      assert.equal(go({ ...medium, prompt: brief(GOAL + DOC) }), null);
    });
  });

  // 설치본의 표는 사용자 것이라 키트 원본에서만 본다.
  it('키트의 라우팅 표에서 표 행을 뽑는다', { skip: fs.existsSync(path.join(SUB, 'rules')) ? false : '설치본 배치' }, () => {
    const rows = parseRoutingTable(fs.readFileSync(path.join(SUB, 'docs', 'ROUTING_TABLE.md'), 'utf8'));
    assert.ok(rows.find((x) => x.name === '최종 코드 리뷰' && x.model === 'opus' && x.effort === 'high'));
    assert.ok(rows.find((x) => x.name === '코드 정리 검토' && x.model === 'sonnet' && x.effort === 'medium'));
  });
});

describe('실무자에게 커밋을 시키는 지시 가르기', () => {
  const { gitStateAsk } = createRequire(import.meta.url)(HOOK);
  it('하지 말라는 문장과 「」 인용 안의 커밋 말은 시키는 것으로 보지 않는다', () => {
    // 오탐 두 건: 금지 문장 속 명령 이름, 만들 훅이 찍을 안내 문구.
    assert.equal(gitStateAsk('임시 폴더에 `git worktree add --detach x`로 만들지 말고 함수를 걸어 본다.'), false);
    assert.equal(gitStateAsk('안내 「새 자리로 고친 뒤 다시 커밋한다」를 찍는다.'), false);
    assert.equal(gitStateAsk('결정 문서 a.md 를 읽되 `git commit`은 쓰지 않는다.'), false);
  });
  it('지시문에 커밋은 메인이 한다고 적혀 있으면 다른 문장의 커밋 말도 통과한다', () => {
    assert.equal(gitStateAsk('고친 뒤 커밋한다.\n커밋은 메인이 한다.'), false);
  });
  it('실무자에게 커밋이나 워크트리 만들기를 시키면 잡는다', () => {
    assert.equal(gitStateAsk('다 고치면 `git commit -m x`로 남긴다.'), true);
    assert.equal(gitStateAsk('끝나면 커밋한다.'), true);
    // 커밋은 메인이 한다고 적어도 워크트리 만들기를 시키면 잡는다(실제 지시문 두 건).
    assert.equal(gitStateAsk('세션 워크트리: `git worktree add -q .claude/worktrees/x -b wt/x main`\n커밋은 메인이 한다.'), true);
  });
});

describe('다른 세션에 일을 넘기는 메시지', () => {
  const { handoffProblems } = createRequire(import.meta.url)(HOOK);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  it('넘김 문서의 넘김 절에 목표 줄이 없으면 막는다', () => {
    const f = path.join(tmp, 'a.md');
    fs.writeFileSync(f, '목표: 앞 절의 목표\n## 넘김\n할 일: 1. 고친다\n');
    assert.equal(handoffProblems({ to: 'kit-session', message: `정리를 넘깁니다. 넘김 문서: ${f}` }).length, 1);
  });
  it('넘김 절이나 메시지에 목표 줄이 있으면 통과한다', () => {
    const f = path.join(tmp, 'b.md');
    fs.writeFileSync(f, '## 넘김\n목표: 두 벌이 갈리지 않게 한다\n할 일: 1.\n');
    assert.deepEqual(handoffProblems({ to: 'kit-session', message: `넘깁니다: ${f}` }), []);
    assert.deepEqual(handoffProblems({ to: 'kit-session', message: '넘깁니다.\n목표: 끝낸다' }), []);
  });
  it('이 세션이 이름을 붙여 띄운 실무자에게 보내는 이어 말은 넘김이 아니다', () => {
    const t = path.join(tmp, 'session.jsonl');
    const launch = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'Agent', input: { description: '고치기', subagent_type: 'opus-high', name: 'sample-fix', prompt: '목표: x' } }] } });
    const other = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '"name":"sample-fix" 라고 적은 글' }] } });
    fs.writeFileSync(t, `${other}\n`);
    const msg = { to: 'sample-fix', message: '끝나면 메인이 따로 맡깁니다. 다시 확인해 주세요.' };
    assert.equal(handoffProblems(msg, { transcriptPath: t }).length, 1);
    fs.writeFileSync(t, `${other}\n${launch}\n`);
    assert.deepEqual(handoffProblems(msg, { transcriptPath: t }), []);
    assert.deepEqual(handoffProblems({ to: 'sample-fix [pane 2]', message: msg.message }, { transcriptPath: t }), []);
    // 세션 이름으로 보낸 넘김은 그대로 막는다.
    assert.equal(handoffProblems({ to: 'other-session', message: msg.message }, { transcriptPath: t }).length, 1);
    // 대화 기록을 못 읽으면 지금처럼 검사한다.
    assert.equal(handoffProblems(msg, { transcriptPath: path.join(tmp, 'none.jsonl') }).length, 1);
  });
  it('실무자에게 보내는 이어 말과 넘김이 아닌 메시지는 보지 않는다', () => {
    assert.deepEqual(handoffProblems({ to: 'a4444444444444444', message: '넘김 절을 고쳐라' }), []);
    assert.deepEqual(handoffProblems({ to: 'kit-session', message: '오탐 두 건을 알립니다' }), []);
  });
});

describe('고치는 일의 끝난 기준에 전체 시험만 주는 지시', () => {
  const { fullTestOnly } = createRequire(import.meta.url)(HOOK);
  const base = '할 일: 훅을 고친다.\n끝난 기준: 키트 시험(`node --test tests/*.test.js`) EXIT=0.';
  it('중간 확인도 끝에 한 번도 없으면 잡는다', () => {
    // 전체 시험 명령만 주면 실무자가 고칠 때마다 한 번에 10분짜리를 돌린다.
    assert.equal(fullTestOnly(base, '구현과 문서: 훅 고치기'), true);
  });
  it('전체는 끝에 한 번이라고 적었거나 고친 파일의 시험을 따로 적으면 통과한다', () => {
    assert.equal(fullTestOnly(base + '\n작업 중에는 고친 파일의 시험만 돌리고 전체는 끝에 한 번.', '구현과 문서: 훅 고치기'), false);
  });
  it('조사를 뺀 「고친 시험 파일만」과 「전체 시험은 메인이 돌린다」도 범위를 준 것으로 본다', () => {
    // 여러 세션이 함께 일할 때 전체 시험은 메인이 돌리는데, 그렇게 적은 지시가 두 번 헛막혔다.
    for (const scope of ['작업 중에는 고친 시험 파일만 돌린다. 전체 시험은 돌리지 않는다.', '끝에도 고친 파일 시험을 돌린다.', '전체 시험은 메인이 push 전에 돌린다.', '고치는 동안에는 그 파일만 돌리고, 끝에 설치 시험을 뺀 묶음을 한 번 돌린다.', '설치 시험까지 넣은 전체는 메인이 돌린다.']) {
      assert.equal(fullTestOnly(`${base}\n${scope}`, '구현과 문서: 훅 고치기'), false, scope);
    }
  });
  it('시험을 돌리는 것이 일인 지시와 고치지 않는 지시는 보지 않는다', () => {
    assert.equal(fullTestOnly(base, '시험 실행과 결과 정리: 키트'), false);
    assert.equal(fullTestOnly('끝난 기준: 전체 시험 결과를 표로 낸다.', '분석과 가공: 결과'), false);
  });
  it('파일을 고치지 않는다고 밝혔거나 판정 파일만 쓰게 한 지시는 일 종류와 상관없이 보지 않는다', () => {
    // 일 종류가 문서 내용 검토인 판정 지시가 제약의 전체 시험 말과 「판정 대상에 넣는다」에 걸려 헛막혔다.
    const review = '목표: 바퀴 5를 판정한다. 끝난 기준: 판정 파일에 막음 표를 쓴다.\n판정 대상에 넣는다.\n하지 말 것:\n- 파일을 고치지 않는다(판정 파일만 쓴다).\n- 키트 전체 시험(`node --test tests/*.test.js`)은 메인이 이미 돌렸다.';
    assert.equal(fullTestOnly(review, '문서 내용 검토: 바퀴 5 판정'), false);
    assert.equal(fullTestOnly('할 일: 훅을 고친다.\n끝난 기준: 판정 파일만 쓴다. 전체 시험은 보지 않는다.', '구현과 문서: 판정'), false);
    assert.equal(fullTestOnly('할 일: 문서를 넣는다.\n끝난 기준: 결과 파일 경로를 답한다.\n제약: 파일은 결과 파일 말고 고치지 않는다. 코드는 읽기만. pytest는 돌려도 된다.', '문서 내용 검토: 4회차'), false);
  });
  it('앞에 말이 붙어 범위를 줄이는 「고치지 않는다」는 고치지 않는 지시로 보지 않는다', () => {
    for (const limit of ['그 밖의 파일은 고치지 않는다.', '너는 문서를 고치지 않는다. 시험 파일은 고쳐도 된다.', '개발 DB에 이미 들어간 앞 회차 파일은 고치지 않는다.']) {
      assert.equal(fullTestOnly(`${base}\n${limit}`, '구현과 문서: 훅 고치기'), true, limit);
    }
  });
});

describe('뒤에서 돌리는 실무자 이름 막기', () => {
  const ok = { subagent_type: 'sonnet-medium', description: '문서 작성', prompt: brief(GOAL + DOC) };
  it('name과 run_in_background: true가 함께 있으면 막고 agentId로 보내라고 알린다', () => {
    const r = reason(run({ ...ok, name: 'worker-a', run_in_background: true }));
    assert.match(r, /name을 빼고/);
    assert.match(r, /agentId로 SendMessage/);
  });
  it('짧은 지시문과 haiku 정의여도 막는다', () => {
    assert.match(reason(run({ subagent_type: 'haiku-low', description: '파일 탐색과 검색', prompt: '찾아라', name: 'w', run_in_background: true })), /name을 빼고/);
  });
  it('이름만 있거나(앞에서 돌림), 뒤에서 돌리되 이름이 없거나, 팀원(team_name)이면 막지 않는다', () => {
    assert.match(reason(run({ ...ok, name: 'worker-a', run_in_background: 'true' })), /name을 빼고/);
    assert.equal(run({ ...ok, name: 'worker-a', run_in_background: 'false' }).out, null);
    assert.equal(run({ ...ok, name: 'worker-a' }).out, null);
    assert.equal(run({ ...ok, name: 'worker-a', run_in_background: false }).out, null);
    assert.equal(run({ ...ok, run_in_background: true }).out, null);
    assert.equal(run({ ...ok, name: 'mate', team_name: 't', run_in_background: true }).out, null);
  });
});

describe('보고 .md 파일 쓰기 지시(10)', () => {
  const { reportFileLine } = createRequire(import.meta.url)(HOOK);
  it('보고를 scratchpad의 .md에 쓰게 하는 줄을 잡는다', () => {
    assert.match(reportFileLine('판정만 한다. 보고 파일은 `/private/tmp/x/scratchpad/backlog-tidy/report-B.md`에 쓴다(폴더가 없으면 만든다).'), /report-B\.md/);
    assert.match(reportFileLine('판정표는 /tmp/s/scratchpad/judge.md로 저장한다'), /judge\.md/);
  });
  it('읽을 보고와 자료 파일, 답 본문 보고는 잡지 않는다', () => {
    assert.equal(reportFileLine('반영할 보고(그대로 따른다): /private/tmp/s/scratchpad/docs-tidy/doc-drift.md (막음 5)'), '');
    assert.equal(reportFileLine('보고는 /tmp/s/scratchpad/a.md를 읽고 답 본문으로 낸다'), '');
    assert.equal(reportFileLine('분류 결과는 /tmp/s/scratchpad/labels.tsv에 쓴다'), '');
    assert.equal(reportFileLine('보고는 답 본문으로 받는다'), '');
  });
});

describe('큰 diff 파일을 통째로 넘기는 지시', () => {
  const { bigDiffProblem } = createRequire(import.meta.url)(HOOK);
  const big = path.join(dir, 'all.diff');
  const small = path.join(dir, 'one.patch');
  fs.writeFileSync(big, '+x\n'.repeat(20_000));
  fs.writeFileSync(small, '+x\n'.repeat(100));

  it('한 번에 읽히지 않는 크기의 diff 경로를 주면 막는다', () => {
    assert.match(bigDiffProblem(`리뷰할 diff는 ${big} 이다`), /all\.diff, 60KB/);
  });
  it('잘리는 크기 바로 아래는 두고 바로 위부터 막는다', () => {
    const edge = path.join(dir, 'edge.diff');
    fs.writeFileSync(edge, 'x'.repeat(30_000));
    assert.equal(bigDiffProblem(`리뷰할 diff는 ${edge} 이다`), '');
    fs.writeFileSync(edge, 'x'.repeat(30_001));
    assert.match(bigDiffProblem(`리뷰할 diff는 ${edge} 이다`), /edge\.diff/);
  });
  it('작은 diff, 없는 파일, 그 줄에서 줄 범위를 준 지시는 막지 않는다', () => {
    assert.equal(bigDiffProblem(`리뷰할 diff는 ${small} 이다`), '');
    assert.equal(bigDiffProblem(`리뷰할 diff는 ${dir}/none.diff 이다`), '');
    assert.equal(bigDiffProblem(`리뷰할 diff는 ${big} 이고 줄 범위 1~800, 801~1600으로 나눠 읽는다`), '');
    assert.match(bigDiffProblem(`스크롤 offset 결함을 고쳤다.\n리뷰할 diff는 ${big} 이다`), /all\.diff/);
  });
});

describe('다시 리뷰를 새 리뷰어로 띄우는 지시', () => {
  const { reReviewProblem } = createRequire(import.meta.url)(HOOK);
  const log = (prompts) => {
    const f = path.join(dir, `rereview-${Math.random().toString(16).slice(2)}.jsonl`);
    fs.writeFileSync(f, prompts.map((p) => JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'opus-high', description: '최종 코드 리뷰', prompt: p } }] } })).join('\n'));
    return f;
  };
  const ASK = '앞 리뷰 지적을 고친 커밋만 다시 리뷰한다. 범위는 abc..def';

  it('앞서 띄운 최종 코드 리뷰가 있으면 막는다', () => {
    assert.match(reReviewProblem(ASK, '최종 코드 리뷰', log(['첫 리뷰 지시'])), /SendMessage/);
  });
  it('기록에 이번 호출만 있으면 막지 않는다', () => {
    assert.equal(reReviewProblem(ASK, '최종 코드 리뷰', log([ASK])), '');
  });
  it('까닭 줄이 있거나 다른 일이거나 다시 리뷰가 아니면 막지 않는다', () => {
    const f = log(['첫 리뷰 지시']);
    assert.equal(reReviewProblem(`${ASK}\n새 리뷰어 까닭: 앞 리뷰와 범위가 다르다`, '최종 코드 리뷰', f), '');
    assert.equal(reReviewProblem(ASK, '코드 정리 검토', f), '');
    assert.equal(reReviewProblem('diff 전체를 리뷰한다', '최종 코드 리뷰', f), '');
    assert.equal(reReviewProblem(ASK, '최종 코드 리뷰', ''), '');
  });
  it('description이 그냥 최종 코드 리뷰여도 본문의 다시 리뷰 표지로 잡고, 등급 풀이와 제품 동작 낱말은 막음 고침으로 읽지 않는다', () => {
    const f = log(['첫 리뷰 지시']);
    for (const p of [
      '앞 리뷰의 권장 3건을 고친 커밋 abc를 다시 본다. 중간 확인은 고친 시험 파일만 돌린다.',
      '앞 리뷰 고칠 것 2건과 사소 1건을 고친 커밋을 본다. 헛막음을 줄이려고 정규식을 고쳤다',
      '다시 리뷰: 권장 2건 고침. 심각도는 높음, 중간, 낮음으로 적고 위치를 붙인다',
      '재리뷰: 훅이 차단한 명령은 쪼개지 않는다. 고친 파일 시험만 돌린다',
      '앞 리뷰 지적 고친 커밋을 본다. 지적마다 등급(높음: 머지 막음, 중간: 머지 전 고침, 낮음: 뒤에 고쳐도 됨)을 붙인다',
      '앞 리뷰 지적 고친 커밋을 본다. 판정(운영에 넣어도 됨, 막음 N건을 고친 뒤 넣음)을 적는다',
      '앞 리뷰 지적 고친 커밋을 본다. 심각도(막음, 고침, 사소함)를 적는다',
      '앞 리뷰 권장을 고친 커밋이다. 이번 범위는 목록 저장(실패하면 저장을 막음)의 고침이다',
      '앞 리뷰 권장을 고친 커밋이다. 11번 판정(다시 리뷰 표지, 막음 고침 표지)을 본다',
      '이 일은 앞 최종 코드 리뷰(막음 0, 권장 7)의 고침 커밋을 다시 리뷰하는 것이다',
      '앞선 최종 코드 리뷰(막음 0건)와 재리뷰 뒤에 들어간 화면 고침만 본다',
    ]) assert.match(reReviewProblem(p, '최종 코드 리뷰', f), /SendMessage/, p);
  });
  it('앞 리뷰나 번호에 붙은 막음을 고쳤다는 말이 있으면 새 리뷰어로 둔다', () => {
    const f = log(['첫 리뷰 지시']);
    for (const p of [
      '앞 리뷰 막음 1, 3을 고친 커밋 abc..def를 다시 리뷰한다',
      '리뷰 반영 커밋이 앞 리뷰의 막음(빈 목록에서 오류가 나는 것)을 실제로 풀고 새 결함을 들이지 않았는지 본다',
      '앞 최종 코드 리뷰의 막음 지적 고침이 지적을 풀었는지 본다',
      '리뷰 지적(막음 1, 권장 6)을 빠짐없이 바르게 고쳤는지 본다',
      '앞 리뷰의 중간 지적 셋(목록 화면과 상세 화면의 폭이 달라 열 때 제목 줄이 옮겨 감, 좁은 화면 틀이 화면보다 좁음, 문서 옛 꼴)을 고친 것이다',
      '앞 최종 코드 리뷰가 짚은 막는 문제 넷을 고친 커밋을 본다',
    ]) assert.equal(reReviewProblem(p, '최종 코드 리뷰', f), '', p);
  });
  it('첫 리뷰라고 밝힌 지시와 리뷰와 무관한 고침 커밋은 다시 리뷰로 보지 않는다', () => {
    const f = log(['다른 묶음 첫 리뷰']);
    for (const p of [
      '앞 리뷰들과 다른 새 갈래의 첫 리뷰다',
      '앞 리뷰와 겹치지 않게 새 커밋만 본다',
      '리뷰 반영 방식을 새로 만든 커밋을 처음 본다',
      '최종 코드 리뷰 뒤 고침 흐름을 바꾼 커밋의 첫 리뷰',
      '목록 화면 줄을 고친 커밋 하나가 결정대로 동작하는지 본다',
      '옮겨 온 것: 없음(앞 리뷰어의 결론을 넘기지 않는다. 독립으로 본다)',
    ]) assert.equal(reReviewProblem(p, '최종 코드 리뷰', f), '', p);
    assert.match(reReviewProblem('앞 리뷰 권장 고친 커밋을 처음 보는 눈으로 본다', '최종 코드 리뷰', f), /SendMessage/);
  });
});

describe('지시문에 실무자 대화 기록 경로를 주는 지시', () => {
  const { notices } = createRequire(import.meta.url)(HOOK);
  const base = `${GOAL}결정 문서: 없음(작은 판정)\n${FILLER}`;
  it('tasks/*.output 경로가 있으면 마지막 보고를 .md로 주라고 알린다', () => {
    const out = notices({ subagent_type: 'opus-low', description: '디자인 리뷰', prompt: `${base}\n앞 회차 지적은 /private/tmp/x/tasks/a1b2.output 에 있다` }, { company: true });
    assert.ok(out.some((n) => /대화 기록 경로/.test(n) && /tasks\/a1b2\.output/.test(n)));
  });
  it('경로가 없으면 알리지 않는다', () => {
    const out = notices({ subagent_type: 'opus-low', description: '디자인 리뷰', prompt: `${base}\n앞 회차 지적은 /private/tmp/x/r3.md 에 있다` }, { company: true });
    assert.ok(!out.some((n) => /대화 기록 경로/.test(n)));
  });
});
