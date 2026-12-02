import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type CoordDomain =
  | "coordination_proxy"
  | "scapular_rom"
  | "trunk_rom"
  | "primary_rom";

type Direction = "low_bad" | "high_bad" | "two_sided";

type ReferenceRule = {
  center: number;
  scale: number;
  direction: Direction;
};

type ExerciseSpec = {
  model: {
    mean: number[];
    scale: number[];
    coef: number[];
    intercept: number;
  };
  reference?: Record<string, ReferenceRule>;
};

type Bundle = {
  domains: CoordDomain[];
  grades: { low: number; high: number };
  exercises: Record<string, ExerciseSpec>;
};

const CLIP = 5.0;
const DOMAINS: CoordDomain[] = [
  "coordination_proxy",
  "scapular_rom",
  "trunk_rom",
  "primary_rom",
];

const PRIMARY_BY_EXERCISE: Record<string, "shoulder" | "elbow"> = {
  shoulder_press: "shoulder",
  chest_press: "elbow",
  seated_row: "elbow",
  arm_curl: "elbow",
  overhead_triceps_extension: "elbow",
};

const dataDir = path.dirname(fileURLToPath(import.meta.url));
const modelPath = path.join(dataDir, "..", "data", "coord-rom-models.json");

function loadModel(): Bundle | null {
  try {
    return JSON.parse(fs.readFileSync(modelPath, "utf8")) as Bundle;
  } catch {
    return null;
  }
}

const model = loadModel();

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function numberOf(features: Record<string, unknown>, key: string): number {
  const value = features[key];
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : Number.NaN;
}

function meanPair(a: number, b: number): number {
  const vals = [a, b].filter((v) => Number.isFinite(v));
  if (!vals.length) return Number.NaN;
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

function sumPair(a: number, b: number): number {
  if (Number.isFinite(a) && Number.isFinite(b)) return a + b;
  if (Number.isFinite(a)) return a;
  if (Number.isFinite(b)) return b;
  return Number.NaN;
}

function deviation(
  value: number,
  center: number,
  scale: number,
  direction: Direction
): number {
  if (!Number.isFinite(value) || !Number.isFinite(center) || !Number.isFinite(scale) || scale <= 1e-12) {
    return Number.NaN;
  }
  const signed = (value - center) / scale;
  let amount = Math.abs(signed);
  if (direction === "low_bad") amount = Math.max(-signed, 0);
  if (direction === "high_bad") amount = Math.max(signed, 0);
  return Math.min(amount, CLIP);
}

function extractRaw(exercise: string, features: Record<string, unknown>) {
  const scap = numberOf(features, "skeleton_scapular_tilt_rom_deg");
  const trunk = numberOf(features, "skeleton_trunk_sway_rom_deg");
  const kind = PRIMARY_BY_EXERCISE[exercise] ?? "elbow";
  const left =
    kind === "shoulder"
      ? numberOf(features, "skeleton_arm_l_shoulder_rom_deg")
      : numberOf(features, "skeleton_arm_l_elbow_rom_deg");
  const right =
    kind === "shoulder"
      ? numberOf(features, "skeleton_arm_r_shoulder_rom_deg")
      : numberOf(features, "skeleton_arm_r_elbow_rom_deg");
  return {
    coordination_proxy: sumPair(scap, trunk),
    scapular_rom: scap,
    trunk_rom: trunk,
    primary_rom: meanPair(left, right),
  } as Record<CoordDomain, number>;
}

function gradeOf(probability: number, grades: { low: number; high: number }) {
  if (probability < grades.low) return { grade: "low", grade_label: "낮음" };
  if (probability < grades.high) return { grade: "moderate", grade_label: "중간" };
  return { grade: "high", grade_label: "높음" };
}

function sigmoid(value: number): number {
  if (value >= 0) {
    const z = Math.exp(-value);
    return 1 / (1 + z);
  }
  const z = Math.exp(value);
  return z / (1 + z);
}

export type CoordRomResult = {
  model: "coord_rom4";
  sufficient: boolean;
  probability?: number;
  grade?: string;
  grade_label?: string;
  domains?: Record<CoordDomain, number>;
  reason?: string;
};

export function scoreCoordRom(
  exercise: string,
  features: Record<string, unknown> | null
): CoordRomResult | null {
  if (!model || !model.exercises[exercise]) return null;
  if (!features) {
    return {
      model: "coord_rom4",
      sufficient: false,
      reason: "협응·ROM 계산용 features가 없습니다.",
    };
  }
  const spec = model.exercises[exercise];
  const reference = spec.reference;
  if (!reference) {
    return {
      model: "coord_rom4",
      sufficient: false,
      reason: "협응·ROM 기준값이 없습니다.",
    };
  }
  const raw = extractRaw(exercise, features);
  const domains = {} as Record<CoordDomain, number>;
  for (const name of DOMAINS) {
    const rule = reference[name];
    if (!rule) {
      return {
        model: "coord_rom4",
        sufficient: false,
        reason: "협응·ROM 기준값이 없습니다.",
      };
    }
    const value = deviation(raw[name], rule.center, rule.scale, rule.direction);
    if (!finite(value)) {
      return {
        model: "coord_rom4",
        sufficient: false,
        reason: "협응·ROM 입력이 부족해 보조 위험도를 계산하지 못했습니다.",
      };
    }
    domains[name] = value;
  }

  let logit = spec.model.intercept;
  DOMAINS.forEach((name, index) => {
    const scale = spec.model.scale[index] || 1;
    const z = (domains[name] - spec.model.mean[index]) / scale;
    logit += z * spec.model.coef[index];
  });
  const probability = sigmoid(logit);
  const graded = gradeOf(probability, model.grades);
  return {
    model: "coord_rom4",
    sufficient: true,
    probability: Number(probability.toFixed(6)),
    grade: graded.grade,
    grade_label: graded.grade_label,
    domains: Object.fromEntries(
      DOMAINS.map((name) => [name, Number(domains[name].toFixed(6))])
    ) as Record<CoordDomain, number>,
  };
}
