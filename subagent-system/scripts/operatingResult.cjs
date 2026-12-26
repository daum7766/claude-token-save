'use strict';

// 운영 지도(OPERATING_MODEL.md) 둘째 층 결과 이름. 목표 줄과 실험 기대 칸이 이 가운데 하나를 말해야 위 목표와 이어진다.
// 전제: 문서 쓰기 묶음의 커밋 훅과 라우팅 묶음의 work-metrics.js가 함께 쓰므로 어느 묶음에도 속하지 않게 기본 묶음에 둔다.
// 「비용」, 「시간」만 있어도 이어진 것으로 보면 「실행 시간을 줄인다」 같은 줄이 통과하므로 결과 이름만 본다. 사용자 시간은 호칭이 바뀐 설치(「대표 시간」)도 받는다.
const OPERATING_RESULT_WORDS = ['사용자 시간', '품질', '효율', '서비스 먼저'];

function callWords() {
  try { return require('./userSettings.cjs').decisionWords(); } catch { return []; }
}

const mentionsOperatingResult = (text, calls = callWords()) => {
  const t = String(text ?? '');
  return OPERATING_RESULT_WORDS.some((w) => t.includes(w)) || calls.some((c) => c && t.includes(`${c} 시간`));
};

module.exports = { OPERATING_RESULT_WORDS, mentionsOperatingResult };
