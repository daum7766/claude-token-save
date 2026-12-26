import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'doc-section.cjs');
const DOC = '# 제목\n\n머리 줄\n\n## 1. 가\n가 본문\n### 가 아래\n아래 본문\n## 2. 나\n나 본문\n```\n## 코드 안\n```\n## 3. 다\n다 본문\n';

describe('문서 절 꺼내기', () => {
  it('머리와 고른 절만 아래 절까지 찍고, 낱말이 위아래 절에 함께 걸리면 바깥 절을 고른다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-section-'));
    const f = path.join(dir, 'a.md');
    fs.writeFileSync(f, DOC);
    const out = execFileSync('node', [CLI, f, '가', '3. 다'], { encoding: 'utf8' });
    assert.match(out, /머리 줄/);
    assert.match(out, /아래 본문/);
    assert.match(out, /다 본문/);
    assert.doesNotMatch(out, /나 본문/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('``` 울타리 안의 ~~~ 줄은 울타리를 닫지 않는다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-section-'));
    const f = path.join(dir, 'a.md');
    fs.writeFileSync(f, '# T\n```\n~~~\n## 가짜\n```\n## 진짜\nx\n');
    const r = spawnSync('node', [CLI, f, '가짜'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /있는 절: 진짜\n/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('같은 이름의 절이 다른 층에도 있으면(설치 값 자리의 소절) 바깥 절을 고르고, 같은 절에 걸리는 이름을 여럿 줘도 한 번 찍는다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-section-'));
    const f = path.join(dir, 'a.md');
    fs.writeFileSync(f, '# 제목\n## 셸과 도구\n키트 줄\n## 이 설치에서 더한 줄\n### 셸과 도구\n설치 줄\n');
    const out = execFileSync('node', [CLI, f, '셸과 도구', '셸과 도구', '셸'], { encoding: 'utf8' });
    assert.equal(out.match(/키트 줄/g).length, 1);
    assert.doesNotMatch(out, /설치 줄/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('못 고른 이름은 stderr로 알리고 고른 절은 찍으며, 하나도 못 고르면 있는 절 목록(코드 울타리 안 머리는 뺌)과 함께 1로 끝난다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-section-'));
    const f = path.join(dir, 'a.md');
    fs.writeFileSync(f, DOC);
    const r = (() => { try { execFileSync('node', [CLI, f, '라'], { stdio: 'pipe' }); return null; } catch (e) { return e; } })();
    assert.equal(r.status, 1);
    const some = spawnSync('node', [CLI, f, '3. 다', '라'], { encoding: 'utf8' });
    assert.equal(some.status, 0);
    assert.match(some.stdout, /다 본문/);
    assert.match(some.stderr, /라\(없음\)/);
    const empty = (() => { try { execFileSync('node', [CLI, f, ''], { stdio: 'pipe' }); return null; } catch (e) { return e; } })();
    assert.equal(empty.status, 1);
    assert.match(String(r.stderr), /라\(없음\)[\s\S]*있는 절: 1\. 가 \| 가 아래 \| 2\. 나 \| 3\. 다\n/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
