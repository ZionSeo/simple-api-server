import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type MqDomain = "qualitative" | "self_rom" | "coordination";
type Direction = "low_bad" | "high_bad" | "two_sided";
type ReferenceRule = {
  center: number;
  scale: number;
  direction: Direction;
  components?: Record<string, ReferenceRule>;
  note?: string;
  source?: string;
};
type ExerciseSpec = {
  model: { mean: number[]; scale: number[]; coef: number[]; intercept: number };
  reference?: Record<string, ReferenceRule>;
};
type Bundle = {
  domains: MqDomain[];
  grades: { low: number; high: number };
  domain_labels_ko?: Record<string, string>;
  exercises: Record<string, ExerciseSpec>;
};

const CLIP = 5.0;
const DOMAINS: MqDomain[] = ["qualitative", "self_rom", "coordination"];
const PRIMARY_BY_EXERCISE: Record<string, "shoulder" | "elbow"> = {
  shoulder_press: "shoulder",
  chest_press: "elbow",
  seated_row: "elbow",
  arm_curl: "elbow",
  overhead_triceps_extension: "elbow",
};

const dataDir = path.dirname(fileURLToPath(import.meta.url));
const modelPath = path.join(dataDir, "..", "data", "mq3-models.json");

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
function meanFinite(...vals: number[]): number {
  const ok = vals.filter((v) => Number.isFinite(v));
  if (!ok.length) return Number.NaN;
  return ok.reduce((a, b) => a + b, 0) / ok.length;
}
function deviation(value: number, center: number, scale: number, direction: Direction): number {
  if (!Number.isFinite(value) || !Number.isFinite(center) || !Number.isFinite(scale) || scale <= 1e-12) {
    return Number.NaN;
  }
  const signed = (value - center) / scale;
  let amount = Math.abs(signed);
  if (direction === "low_bad") amount = Math.max(-signed, 0);
  if (direction === "high_bad") amount = Math.max(signed, 0);
  return Math.min(amount, CLIP);
}
function gradeOf(probability: number, grades: { low: number; high: number }) {
  if (probability < grades.low) return { grade: "low", grade_label: "\uB0AE\uC74C" };
  if (probability < grades.high) return { grade: "moderate", grade_label: "\uC911\uAC04" };
  return { grade: "high", grade_label: "\uB192\uC74C" };
}
function sigmoid(value: number): number {
  if (value >= 0) {
    const z = Math.exp(-value);
    return 1 / (1 + z);
  }
  const z = Math.exp(value);
  return z / (1 + z);
}

export type Mq3Result = {
  model: "mq3";
  sufficient: boolean;
  probability?: number;
  grade?: string;
  grade_label?: string;
  domains?: Record<MqDomain, number>;
  domain_labels_ko?: Record<string, string>;
  reason?: string;
};

export function scoreMq3(
  exercise: string,
  features: Record<string, unknown> | null,
  qualDomains?: Record<string, number> | null
): Mq3Result | null {
  if (!model || !model.exercises[exercise]) return null;
  if (!features && !qualDomains) {
    return { model: "mq3", sufficient: false, reason: "MQ3 features missing" };
  }
  const spec = model.exercises[exercise];
  const reference = spec.reference;
  if (!reference) {
    return { model: "mq3", sufficient: false, reason: "MQ3 reference missing" };
  }

  const feat = features ?? {};
  const move = qualDomains?.movement_capacity;
  const emg = qualDomains?.muscle_activation;
  const dyn = qualDomains?.movement_dynamics;
  const comp = qualDomains?.compensation_context;
  const total = meanFinite(move ?? Number.NaN, emg ?? Number.NaN, dyn ?? Number.NaN, comp ?? Number.NaN);
  const qualitative = meanFinite(total, comp ?? Number.NaN);

  const kind = PRIMARY_BY_EXERCISE[exercise] ?? "elbow";
  const romRaw =
    kind === "shoulder"
      ? meanFinite(
          numberOf(feat, "skeleton_arm_l_shoulder_rom_deg"),
          numberOf(feat, "skeleton_arm_r_shoulder_rom_deg"),
          numberOf(feat, "shoulder_rom_l"),
          numberOf(feat, "shoulder_rom_r")
        )
      : meanFinite(
          numberOf(feat, "skeleton_arm_l_elbow_rom_deg"),
          numberOf(feat, "skeleton_arm_r_elbow_rom_deg"),
          numberOf(feat, "elbow_rom_l"),
          numberOf(feat, "elbow_rom_r")
        );
  const romRule = reference.self_rom;
  const selfRom = romRule
    ? deviation(romRaw, romRule.center, romRule.scale, romRule.direction)
    : Number.NaN;

  const absCorr = numberOf(feat, "abs_corr_head_scap");
  const coordImpair = Number.isFinite(absCorr) ? 1 - Math.abs(absCorr) : numberOf(feat, "coord_impair");
  const scapA = numberOf(feat, "skeleton_scapular_tilt_rom_deg");
  const scap = Number.isFinite(scapA) ? scapA : numberOf(feat, "scapular_rom");
  const trunkA = numberOf(feat, "skeleton_trunk_sway_rom_deg");
  const trunk = Number.isFinite(trunkA) ? trunkA : numberOf(feat, "trunk_rom");
  const comps = reference.coordination?.components;
  const coordVals: number[] = [];
  if (comps?.coord_impair) {
    coordVals.push(
      deviation(coordImpair, comps.coord_impair.center, comps.coord_impair.scale, comps.coord_impair.direction)
    );
  }
  if (comps?.scapular_rom) {
    coordVals.push(deviation(scap, comps.scapular_rom.center, comps.scapular_rom.scale, comps.scapular_rom.direction));
  }
  if (comps?.trunk_rom) {
    coordVals.push(deviation(trunk, comps.trunk_rom.center, comps.trunk_rom.scale, comps.trunk_rom.direction));
  }
  const coordination = meanFinite(...coordVals);

  const domains = {
    qualitative,
    self_rom: selfRom,
    coordination,
  } as Record<MqDomain, number>;
  for (const name of DOMAINS) {
    if (!finite(domains[name])) {
      return {
        model: "mq3",
        sufficient: false,
        reason: "MQ3 report-definition inputs insufficient",
      };
    }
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
    model: "mq3",
    sufficient: true,
    probability: Number(probability.toFixed(6)),
    grade: graded.grade,
    grade_label: graded.grade_label,
    domains: Object.fromEntries(DOMAINS.map((name) => [name, Number(domains[name].toFixed(6))])) as Record<
      MqDomain,
      number
    >,
    domain_labels_ko: model.domain_labels_ko ?? {
      qualitative: "\uC9C8\uC801\uC694\uC18C",
      self_rom: "\uC790\uCCB4ROM",
      coordination: "\uD611\uC751\uC131",
    },
  };
}
