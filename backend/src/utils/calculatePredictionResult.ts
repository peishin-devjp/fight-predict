import Decimal from "decimal.js";
import { calculateSupportRateDecimal } from "./calculateSupportRate";
import { calculateDifficultyMultiplierDecimal } from "./difficultyMultiplier";
import { calculateEarnedPointDecimal } from "./calculateEarnedPoint";

type PredictionForResult = {
  id: number;
  fightId: number;
  predictedWinnerId: number;
  point: number;
};

type FightForResult = {
  id: number;
  status: string;
  cancelReason: string | null;
  winnerId: number | null;
};

type PredictionForSupportRate = {
  predictedWinnerId: number;
};

export type PredictionResult = {
  predictionId: number;
  fightId: number;
  result: "HIT" | "MISS" | "REFUND" | "VOID" | "NOT_SETTLED";
  supportRate: number | null;
  multiplier: number | null;
  earnedPoint: number | null;
};

export const calculatePredictionResult = (
  prediction: PredictionForResult,
  fight: FightForResult,
  fightPredictions: PredictionForSupportRate[],
  fixed?: { supportRate: number; multiplierHundredths: number } | null
): PredictionResult => {
  const legacyRate = fixed === undefined
    ? calculateSupportRateDecimal(fightPredictions, prediction.predictedWinnerId)
    : null;
  const supportRate = legacyRate?.toNumber() ?? fixed?.supportRate ?? null;
  const multiplierDecimal = legacyRate !== null
    ? calculateDifficultyMultiplierDecimal(legacyRate)
    : fixed ? new Decimal(fixed.multiplierHundredths).div(100) : null;
  const multiplier = multiplierDecimal?.toNumber() ?? null;

  let result: PredictionResult["result"];
  let earnedPoint: number | null;

  switch (fight.status) {
    case "finished":
      if (prediction.predictedWinnerId === fight.winnerId) {
        result = multiplierDecimal === null ? "NOT_SETTLED" : "HIT";
        earnedPoint = multiplierDecimal === null ? null : calculateEarnedPointDecimal(
          prediction.point,
          multiplierDecimal
        ).toNumber();
      } else {
        result = "MISS";
        earnedPoint = 0;
      }
      break;

    case "draw":
    case "no_contest":
      result = "REFUND";
      earnedPoint = prediction.point;
      break;

    case "cancelled":
      if (fight.cancelReason === "REPLACED_BEFORE_DEADLINE") {
        result = "VOID";
        earnedPoint = null;
      } else {
        result = "REFUND";
        earnedPoint = prediction.point;
      }
      break;

    case "scheduled":
      result = "NOT_SETTLED";
      earnedPoint = null;
      break;

    default:
      throw new Error(`Unsupported fight status: ${fight.status}`);
  }

  return {
    predictionId: prediction.id,
    fightId: fight.id,
    result,
    supportRate,
    multiplier,
    earnedPoint,
  };
};