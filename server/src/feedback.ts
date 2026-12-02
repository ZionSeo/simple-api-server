import type { RiskScoreResult } from "./risk-score.js";

export type FeedbackPayload = {
  summary: string;
  points: string[];
};

function gradeSummary(prefix: string, grade?: string): string {
  if (grade === "low") return `${prefix} 위험도는 낮은 편입니다.`;
  if (grade === "moderate") return `${prefix} 위험도는 중간입니다.`;
  if (grade === "high") return `${prefix} 위험도가 높은 편입니다.`;
  return `${prefix} 위험도를 계산했습니다.`;
}

/** ① 질적 4영역 피드백 */
export function buildFeedback(risk: RiskScoreResult): FeedbackPayload {
  if (!risk.sufficient || risk.probability == null) {
    return {
      summary: risk.reason || "질적 4영역 위험도를 계산하지 못했습니다.",
      points: [],
    };
  }
  const summary = gradeSummary("이 동작 기준 질적 4영역", risk.grade);
  const domains = risk.domains;
  if (!domains) return { summary, points: [] };

  const ranked = (
    [
      ["가동", domains.movement_capacity, "어깨·팔꿈치 가동이나 도달이 정상보다 작습니다."],
      ["근활성", domains.muscle_activation, "근활성 패턴이 정상 범위와 다릅니다."],
      ["동작역학", domains.movement_dynamics, "움직임 속도·가속도 패턴이 정상과 다릅니다."],
      ["보상맥락", domains.compensation_context, "몸통·견갑 보상이 커 보입니다."],
    ] as Array<[string, number, string]>
  )
    .filter(([, value]) => Number.isFinite(value) && value > 0)
    .sort((a, b) => b[1] - a[1]);

  const points =
    ranked.length === 0
      ? ["· 네 영역 모두 정상 기준에서 나쁜 쪽 편차가 없습니다."]
      : ranked.slice(0, 2).map(([, , message]) => `· ${message}`);

  return { summary, points };
}

/** ② MQ3(질적·자체ROM·협응) 피드백 */
export function buildMq3Feedback(risk: RiskScoreResult): FeedbackPayload | null {
  const mq3 = risk.mq3;
  if (!mq3) return null;
  if (!mq3.sufficient || mq3.probability == null) {
    return {
      summary: mq3.reason || "MQ3 위험도를 계산하지 못했습니다.",
      points: [],
    };
  }
  const summary = gradeSummary("이 동작 기준 MQ3", mq3.grade);
  const domains = mq3.domains;
  if (!domains) return { summary, points: [] };

  const ranked = (
    [
      ["질적요소", domains.qualitative, "질적 운동 요소 편차가 큽니다."],
      ["자체ROM", domains.self_rom, "자체 가동범위가 정상보다 작습니다."],
      ["협응성", domains.coordination, "머리·견갑·몸통 협응이 약합니다."],
    ] as Array<[string, number | undefined, string]>
  )
    .filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0)
    .sort((a, b) => (b[1] as number) - (a[1] as number));

  const points =
    ranked.length === 0
      ? ["· MQ3 세 축 모두 정상 기준에서 나쁜 쪽 편차가 없습니다."]
      : ranked.slice(0, 2).map(([, , message]) => `· ${message}`);

  return { summary, points };
}
