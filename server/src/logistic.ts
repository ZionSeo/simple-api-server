import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GROUP_DISPLAY, normalizeGroup, type CohortGroup } from "./cohort.js";
import { getDataDir } from "./store.js";

type DomainName =
  | "movement_capacity"
  | "muscle_activation"
  | "movement_dynamics"
  | "compensation_context";

type ExerciseModel = {
  mean: number[];
  scale: number[];
  coef: number[];
  intercept: number;
};

type ExerciseSpec = {
  n: number;
  n_patient: number;
  n_control: number;
  model: ExerciseModel;
};

type ExerciseBundle = {
  method: string;
  C: number;
  domains: DomainName[];
  grades: { low: number; high: number };
  exercises: Record<string, ExerciseSpec>;
};

type Mq3Domain = "qualitative" | "self_rom" | "coordination";

type Mq3Domains = Record<Mq3Domain, number>;

type InitialSubject = {
  subject_id: string;
  institution: string;
  initial_group: CohortGroup;
  exercises: Partial<Record<string, Record<DomainName, number>>>;
  mq3?: Partial<Record<string, Partial<Mq3Domains> & { partial?: boolean }>>;
  missing_exercises?: Record<string, string>;
};

type DomainComputation = {
  label: string;
  value: number;
  z: number;
  term: number;
};

type Mq3Prediction = {
  probability: number;
  predicted: CohortGroup;
  predicted_label: string;
  matches_group: boolean;
  grade: string;
  grade_label: string;
  components: Record<Mq3Domain, DomainComputation>;
};

type ExercisePrediction = {
  probability: number;
  predicted: CohortGroup;
  predicted_label: string;
  matches_group: boolean;
  grade: string;
  grade_label: string;
  components: Record<DomainName, DomainComputation>;
  mq3?: Mq3Prediction;
};

type Prediction = {
  exercises: Record<string, ExercisePrediction>;
};

type OverrideFile = {
  groups: Record<string, CohortGroup>;
  predictions: Record<string, Prediction>;
};

const dataDir = path.dirname(fileURLToPath(import.meta.url));

function readJson<T>(fileName: string): T {
  const file = path.join(dataDir, "..", "data", fileName);
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

type Mq3ExerciseSpec = {
  model: ExerciseModel;
};

type Mq3Bundle = {
  domains: Mq3Domain[];
  grades: { low: number; high: number };
  domain_labels_ko?: Record<string, string>;
  exercises: Record<string, Mq3ExerciseSpec>;
};

const model = readJson<ExerciseBundle>("exercise-models.json");
const mq3Model = readJson<Mq3Bundle>("mq3-models.json");
const initialSubjects = readJson<InitialSubject[]>("initial-subjects.json");
const MQ3_DOMAINS: Mq3Domain[] = ["qualitative", "self_rom", "coordination"];
const MQ3_LABELS = ["질적요소", "자체ROM", "협응성"];

const EXERCISE_ORDER = [
  "chest_press",
  "shoulder_press",
  "seated_row",
  "arm_curl",
  "overhead_triceps_extension",
  "flexibility",
];

const EXERCISE_LABELS: Record<string, string> = {
  chest_press: "체스트프레스",
  shoulder_press: "숄더프레스",
  seated_row: "시티드로우",
  arm_curl: "암컬",
  overhead_triceps_extension: "오버헤드트라이셉스",
  flexibility: "유연성",
};

const DOMAIN_LABELS = ["가동", "근활성", "동작역학", "보상맥락"];

function exerciseNames() {
  return EXERCISE_ORDER.filter(
    (name) => model.exercises[name] && initialSubjects.some((person) => person.exercises[name])
  );
}

function overridePath() {
  return path.join(path.dirname(getDataDir()), "reference-groups.json");
}

function loadOverrides(): OverrideFile {
  const file = overridePath();
  if (!fs.existsSync(file)) return { groups: {}, predictions: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as OverrideFile;
    return {
      groups: parsed.groups ?? {},
      predictions: parsed.predictions ?? {},
    };
  } catch {
    return { groups: {}, predictions: {} };
  }
}

function saveOverrides(overrides: OverrideFile) {
  const file = overridePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(overrides, null, 2), "utf8");
}

function sigmoid(value: number) {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

const INDICATOR_FORMULAS = {
  reference: [
    "기준 집단은 한동대 정상 기준군입니다. 같은 운동, 같은 쪽(왼쪽 또는 오른쪽)끼리 중심과 척도를 구합니다.",
    "정상 기준군 본인의 점수를 계산할 때는 그 사람을 기준에서 뺍니다. 기관 환자군은 정상 기준군 전체를 사용합니다.",
    "기준 인원이 8명 미만이거나 척도를 만들지 못하면 그 특징은 빠집니다.",
  ],
  scale: [
    "중심 = median(정상 기준군 측정값)",
    "MAD = median(|측정값 - 중심|)",
    "척도 = 1.4826 × MAD",
    "척도가 0이면 척도 = (Q3 - Q1) / 1.349",
    "그래도 0이면 척도 = 표본 표준편차(자유도 1)",
  ],
  deviation: [
    "signed_z = (측정값 - 중심) / 척도",
    "작을수록 문제(low_bad): 편차 = max(-signed_z, 0)",
    "클수록 문제(high_bad): 편차 = max(signed_z, 0)",
    "양방향(two_sided): 편차 = |signed_z|",
    "편차는 5를 넘기면 5로 자릅니다. 단위는 무차원 robust z입니다.",
  ],
  aggregation: [
    "동작마다 모델을 따로 적용합니다. 다섯 동작을 하나로 합친 뒤 넣지 않습니다.",
    "한 동작·한쪽의 영역값 = 그 영역 특징 편차의 평균(mean)",
    "그 동작의 입력 = (왼쪽 영역값 + 오른쪽 영역값) / 2",
    "체스트프레스, 숄더프레스, 시티드로우, 암컬, 오버헤드트라이셉스가 각각 계수 네 개를 가집니다.",
    "유연성은 다섯 저항운동 점수에 없어 모델 적용 대상이 아닙니다. 검증용으로 빼 둔 동작이 아닙니다.",
    "더조은/2. 조세경의 암컬은 검증용 제외가 아닙니다. session_100.zip 골격 seq가 한 번 끊겨 가동 지표가 비어 결측 처리했습니다.",
  ],
  indicators: [
    {
      name: "가동",
      key: "movement_capacity_deviation_z",
      direction: "low_bad",
      meaning: "정상 기준군보다 가동 범위나 도달량이 작을 때만 편차로 셉니다.",
      features: [
        "어깨 가동범위 shoulder_rom_deg (도)",
        "팔꿈치 가동범위 elbow_rom_deg (도)",
        "동작 끝 위치 task_endpoint_value_deg (도)",
        "동작 이동량 task_endpoint_excursion_deg (도)",
        "손 뻗기 95백분위 reach_p95_shoulder_width (어깨너비 배)",
      ],
      task: [
        "shoulder_press: 어깨 최대 굽힘, 어깨 양의 이동량",
        "arm_curl: 팔꿈치 굽힘량, 팔꿈치 굽힘 이동량",
        "overhead_triceps_extension: 팔꿈치 폄 끝 각도, 팔꿈치 폄 이동량",
        "chest_press: 팔꿈치 폄 끝 각도, 팔꿈치 폄 이동량",
        "seated_row: 팔꿈치 굽힘량, 팔꿈치 굽힘 이동량",
      ],
    },
    {
      name: "근활성",
      key: "muscle_activation_deviation_z",
      direction: "two_sided",
      meaning: "정상 기준군 중심보다 크거나 작은 근활성 모두 편차로 셉니다.",
      features: [
        "활성 비율 emg_active_fraction (0~1)",
        "RMS emg_rms_adc (ADC)",
        "초당 파형 길이 emg_waveform_length_per_s",
      ],
      task: [],
    },
    {
      name: "동작역학",
      key: "movement_dynamics_deviation_z",
      direction: "two_sided",
      meaning: "정상 기준군 중심보다 크거나 작은 움직임 모두 편차로 셉니다.",
      features: [
        "각속도 95백분위 imu_angular_speed_p95_deg_s (도/초)",
        "동적 가속도 RMS imu_acceleration_dynamic_rms",
        "동적 가속도 95백분위 imu_acceleration_dynamic_p95",
        "동적 가속도 사분위 범위 imu_acceleration_dynamic_iqr",
        "동적 가속도 왜도 imu_acceleration_dynamic_skewness (무차원)",
      ],
      task: [],
    },
    {
      name: "보상맥락",
      key: "compensation_context_deviation_z",
      direction: "high_bad",
      meaning: "정상 기준군보다 몸통이나 가슴의 보상 움직임이 클 때만 편차로 셉니다.",
      features: [
        "몸통 흔들림 skeleton_trunk_sway_rom_deg (도)",
        "견갑 기울기 skeleton_scapular_tilt_rom_deg (도)",
        "중심선 이동 skeleton_centerline_rom_shoulder_width (어깨너비 배)",
        "가슴 롤 imu_chest_roll_rom_deg (도)",
        "가슴 피치 imu_chest_pitch_rom_deg (도)",
      ],
      task: [],
    },
  ],
};

function gradeOf(probability: number) {
  if (probability < model.grades.low) return { grade: "low", grade_label: "낮음" };
  if (probability < model.grades.high) return { grade: "moderate", grade_label: "중간" };
  return { grade: "high", grade_label: "높음" };
}

export function modelInfo() {
  const names = exerciseNames();
  return {
    method: model.method,
    threshold: 0.5,
    grades: model.grades,
    domains: model.domains,
    mq3_domains: MQ3_DOMAINS,
    mq3_domain_labels_ko: mq3Model.domain_labels_ko ?? {
      qualitative: "질적요소",
      self_rom: "자체ROM",
      coordination: "협응성",
    },
    exercises: names.map((name) => ({
      name,
      label: EXERCISE_LABELS[name] ?? name,
      n: model.exercises[name].n,
      coef: model.exercises[name].model.coef,
      intercept: model.exercises[name].model.intercept,
    })),
    formulas: {
      ...INDICATOR_FORMULAS,
      overview: [
        "이 화면의 위험도는 임상 진단이 아니라, 한동대 정상 기준군(28명) 대비 기관 환자군(28명) 운동패턴 유사도를 동작별로 본 연구용 지표입니다.",
        "한 사람·한 동작 칸에는 두 묶음이 같이 나옵니다.",
        "① 질적 4영역: 가동 · 근활성 · 동작역학 · 보상맥락",
        "② MQ3 추가 3종: 질적요소 · 자체ROM · 협응성 (최종보고서 정의)",
        "각 숫자는 대체로 ‘정상에서 나쁜 쪽으로 얼마나 벗어났는지’(robust z 편차)입니다. 클수록 그 축에서 정상과 더 다릅니다.",
        "등급(낮음/중간/높음)은 로지스틱 확률을 0.35 · 0.65 기준으로 나눈 화면용 구간입니다.",
      ],
      reading_guide: [
        "0에 가까움: 그 축에서는 정상 기준군과 크게 다르지 않음(또는 문제 방향 편차가 없음).",
        "1~2 근처: 정상 분포에서 꽤 벗어난 편.",
        "3 이상(최대 5): 해당 축 편차가 매우 큼. 5는 상한으로 자른 값입니다.",
        "자체ROM = 0: 결측이 아닙니다. 주관절(또는 어깨) 가동범위가 정상 중앙값 이상이라 ‘작아서 문제’ 방향 편차가 0인 상태입니다.",
        "자체ROM > 0: 주 동작 ROM이 정상보다 작아 low_bad 편차가 생긴 상태입니다.",
        "협응성 > 0: 머리-견갑 협응 저하(CoordImpair)나 견갑·몸통 흔들림이 정상보다 큰 쪽입니다.",
        "질적요소 > 0: 네 영역 편차의 전체 평균과 보상 편차를 묶어 본 값이 큽니다.",
        "같은 사람이라도 동작마다 값이 다릅니다. 모델과 기준(중앙값·MAD)이 동작별로 따로입니다.",
      ],
      mq3_overview: [
        "MQ3는 최종보고서의 운동질(Motor Quality) 축을 따라 만든 두 번째 모델입니다.",
        "입력 3개: 질적요소, 자체ROM, 협응성 → 동작별 로지스틱 → 확률/등급.",
        "ROM 원시값은 P95-P5(전처리: ≤0.5s 보간, 3프레임 중앙값, ≤2Hz 저역통과)입니다.",
        "협응 손상 CoordImpair = 1 - |Pearson(견갑선, 두부축)| 입니다. 1에 가까울수록 협응이 약합니다.",
        "흔들림(견갑·몸통)도 P95-P5로 재고, 정상군 median/MAD(×1.4826)로 편차화한 뒤 평균합니다.",
        "편차 방향: 자체ROM=low_bad, 협응 성분=high_bad, 질적요소는 이미 편차값이라 high_bad로 사용합니다.",
      ],
      mq3_indicators: [
        {
          name: "질적요소",
          key: "qualitative",
          direction: "high_bad",
          meaning: "질적 4영역 편차를 한 줄로 요약한 MQ3 축입니다. 값이 클수록 전반·보상 쪽 편차가 큽니다.",
          features: [
            "전체편차 = (가동 + 근활성 + 동작역학 + 보상맥락) / 4",
            "질적요소 = mean(전체편차, 보상맥락편차)",
            "즉 네 영역이 고르게 크거나, 특히 보상이 크면 질적요소가 커집니다.",
            "이미 MAD 편차(무차원)이므로 화면의 질적요소는 추가 median/MAD를 다시 씌우지 않고 모델 입력으로 씁니다.",
          ],
          task: [],
        },
        {
          name: "자체ROM",
          key: "self_rom",
          direction: "low_bad",
          meaning: "그 동작의 주 관절 가동범위가 정상보다 작을 때만 커지는 지표입니다. 크거나 같으면 0입니다.",
          features: [
            "원시 ROM = P95 - P5 (좌·우 평균)",
            "shoulder_press: 어깨 ROM(L/R 평균)",
            "chest_press / seated_row / arm_curl / overhead_triceps_extension: 팔꿈치 ROM(L/R 평균)",
            "signed_z = (ROM - 정상군 median) / (1.4826×MAD)",
            "자체ROM 편차 = max(-signed_z, 0), 상한 5",
            "해석: 0 = 정상 중앙값 이상(문제 방향 없음). >0 = 가동이 정상보다 작음.",
          ],
          task: [
            "예) 시티드로우 정상 중앙값이 약 45°인데 ROM이 110°이면 자체ROM=0 (결측 아님).",
            "예) 같은 동작에서 ROM이 20°로 작으면 자체ROM이 커집니다.",
          ],
        },
        {
          name: "협응성",
          key: "coordination",
          direction: "high_bad",
          meaning: "머리-견갑 협응 저하와 견갑·몸통 흔들림이 정상보다 클수록 커집니다.",
          features: [
            "CoordImpair = 1 - |Pearson(견갑선 각도, 두부축 각도)|",
            "scapular_rom = 견갑 기울기 P95-P5",
            "trunk_rom = 몸통 기울기 P95-P5",
            "각 값을 정상군 median/MAD로 high_bad 편차화한 뒤 평균 = 협응성",
            "값이 클수록 머리와 어깨선이 따로 움직이거나, 견갑·몸통 흔들림이 큽니다.",
          ],
          task: [],
        },
      ],
      dual_models: [
        "질적 4영역 모델(qual4): 가동·근활성·동작역학·보상맥락 네 입력으로 근감소 위험(연구용) 확률을 냅니다.",
        "MQ3 모델: 질적요소·자체ROM·협응성 세 입력으로 보고서 정의 운동질 축 확률을 냅니다.",
        "두 확률은 같은 사람·같은 동작에서도 다를 수 있습니다. 보는 축이 다르기 때문입니다.",
        "앱/API도 동일하게 feedback(질적4)와 mq3_feedback(MQ3)를 따로 돌려줍니다.",
      ],
      logistic: [
        "동작마다 z = (그 동작의 영역값 - 그 동작 학습 평균) / 그 동작 학습 표준편차",
        "logit = 그 동작의 절편 + 가동z·계수 + 근활성z·계수 + 동작역학z·계수 + 보상맥락z·계수",
        "기관 환자군 운동패턴 유사도 = 1 / (1 + exp(-logit))",
        "0.5는 기관 그룹 라벨 일치율을 계산하기 위한 연구용 분류 경계입니다.",
        `화면의 유사도 수준은 ${model.grades.low} 미만 낮음, ${model.grades.high} 미만 중간, 그 이상 높음입니다.`,
        "이 값과 구간은 임상적 근감소증 진단 확률 또는 진단 기준이 아닙니다.",
        ...names.map((name) => {
          const spec = model.exercises[name].model;
          const terms = spec.coef
            .map((coef, index) => `${DOMAIN_LABELS[index]} ${coef}`)
            .join(", ");
          return `${EXERCISE_LABELS[name] ?? name}: 절편 ${spec.intercept}, ${terms}`;
        }),
      ],
    },
  };
}

export function scoreExercise(exercise: string, domains: Record<DomainName, number>) {
  const spec = model.exercises[exercise]?.model;
  if (!spec) throw new Error(`동작 모델이 없습니다: ${exercise}`);
  let logit = spec.intercept;
  const components = {} as Record<DomainName, DomainComputation>;
  model.domains.forEach((name, index) => {
    const scale = spec.scale[index] || 1;
    const z = (domains[name] - spec.mean[index]) / scale;
    const term = z * spec.coef[index];
    logit += term;
    components[name] = {
      label: DOMAIN_LABELS[index],
      value: domains[name],
      z,
      term,
    };
  });
  const probability = sigmoid(logit);
  const predicted: CohortGroup = probability >= 0.5 ? "patient" : "control";
  return { logit, probability, predicted, components, ...gradeOf(probability) };
}

function gradeOfMq3(probability: number) {
  if (probability < mq3Model.grades.low) return { grade: "low", grade_label: "낮음" };
  if (probability < mq3Model.grades.high) return { grade: "moderate", grade_label: "중간" };
  return { grade: "high", grade_label: "높음" };
}

export function scoreMq3Exercise(exercise: string, domains: Mq3Domains) {
  const spec = mq3Model.exercises[exercise]?.model;
  if (!spec) throw new Error(`MQ3 동작 모델이 없습니다: ${exercise}`);
  let logit = spec.intercept;
  const components = {} as Record<Mq3Domain, DomainComputation>;
  MQ3_DOMAINS.forEach((name, index) => {
    const scale = spec.scale[index] || 1;
    const z = (domains[name] - spec.mean[index]) / scale;
    const term = z * spec.coef[index];
    logit += term;
    components[name] = {
      label: MQ3_LABELS[index],
      value: domains[name],
      z,
      term,
    };
  });
  const probability = sigmoid(logit);
  const predicted: CohortGroup = probability >= 0.5 ? "patient" : "control";
  return { logit, probability, predicted, components, ...gradeOfMq3(probability) };
}

export function listReferenceSubjects() {
  const overrides = loadOverrides();
  return initialSubjects.map((person) => {
    const group = overrides.groups[person.subject_id] ?? person.initial_group;
    const stored = overrides.predictions[person.subject_id];
    const prediction = stored?.exercises ? stored : null;
    return {
      ...person,
      group,
      group_label: GROUP_DISPLAY[group],
      initial_group_label: GROUP_DISPLAY[person.initial_group],
      adjusted: group !== person.initial_group,
      prediction,
    };
  });
}

export function setReferenceGroup(subjectId: string, group: CohortGroup) {
  const person = initialSubjects.find((item) => item.subject_id === subjectId);
  if (!person) throw new Error("초기 인원 목록에 없는 대상자입니다.");
  const overrides = loadOverrides();
  overrides.groups[subjectId] = group;
  delete overrides.predictions[subjectId];
  saveOverrides(overrides);
  return listReferenceSubjects().find((item) => item.subject_id === subjectId);
}

export function referenceSummary(
  subjects: ReturnType<typeof listReferenceSubjects>
) {
  const by_exercise = exerciseNames().map((name) => {
    const scored = subjects.filter((person) => person.prediction?.exercises[name]);
    const matched = scored.filter(
      (person) => person.prediction?.exercises[name].matches_group
    ).length;
    return {
      name,
      label: EXERCISE_LABELS[name] ?? name,
      n: scored.length,
      matched,
      accuracy: scored.length ? matched / scored.length : null,
    };
  });
  return {
    n: subjects.length,
    n_control: subjects.filter((person) => person.group === "control").length,
    n_patient: subjects.filter((person) => person.group === "patient").length,
    by_exercise,
  };
}

export function applyLogisticModel() {
  const overrides = loadOverrides();
  const subjects = listReferenceSubjects();
  const predictions: Record<string, Prediction> = {};
  const rows = subjects.map((person) => {
    const exercises: Record<string, ExercisePrediction> = {};
    for (const name of exerciseNames()) {
      const domains = person.exercises[name];
      if (!domains) continue;
      const scored = scoreExercise(name, domains);
      const mq3Domains = person.mq3?.[name];
      let mq3: Mq3Prediction | undefined;
      if (
        mq3Domains &&
        Number.isFinite(mq3Domains.qualitative) &&
        Number.isFinite(mq3Domains.self_rom) &&
        Number.isFinite(mq3Domains.coordination)
      ) {
        const mqScored = scoreMq3Exercise(name, {
          qualitative: Number(mq3Domains.qualitative),
          self_rom: Number(mq3Domains.self_rom),
          coordination: Number(mq3Domains.coordination),
        });
        mq3 = {
          probability: mqScored.probability,
          predicted: mqScored.predicted,
          predicted_label: GROUP_DISPLAY[mqScored.predicted],
          matches_group: mqScored.predicted === person.group,
          grade: mqScored.grade,
          grade_label: mqScored.grade_label,
          components: mqScored.components,
        };
      }
      exercises[name] = {
        probability: scored.probability,
        predicted: scored.predicted,
        predicted_label: GROUP_DISPLAY[scored.predicted],
        matches_group: scored.predicted === person.group,
        grade: scored.grade,
        grade_label: scored.grade_label,
        components: scored.components,
        mq3,
      };
    }
    const prediction = { exercises };
    predictions[person.subject_id] = prediction;
    return { ...person, prediction };
  });
  overrides.predictions = predictions;
  saveOverrides(overrides);
  return {
    ok: true,
    model: modelInfo(),
    summary: referenceSummary(rows),
    subjects: rows,
  };
}

export function referenceGroupFromBody(value: unknown) {
  return normalizeGroup(value);
}
