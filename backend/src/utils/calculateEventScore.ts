import { calculatePredictionResult } from "./calculatePredictionResult";
import { isEventSettled } from "./isEventSettled";

type PredictionForEventScore = {
  id: number;
  userId: number;
  fightId: number;
  predictedWinnerId: number;
  point: number;
};

type FightForEventScore = {
  id: number;
  status: string;
  cancelReason: string | null;
  winnerId: number | null;
};

export type EventScoreResult = {
  isSettled: boolean;
  totalEarnedPoint: number | null;
  predictions: ReturnType<typeof calculatePredictionResult>[];
};

export const calculateEventScore = (
  userPredictions: PredictionForEventScore[],
  eventFights: FightForEventScore[],
  allEventPredictions: PredictionForEventScore[],
  fixedOdds?: (fightId: number, fighterId: number) => { supportRate: number; multiplierHundredths: number } | null
): EventScoreResult => {
  // Predictionごとの結果を計算
  const predictionResults = userPredictions.map((prediction) => {
    const fight = eventFights.find(
      (eventFight) => eventFight.id === prediction.fightId
    );

    if (!fight) {
      throw new Error(
        `Fight not found for prediction: ${prediction.id}`
      );
    }

    // 同じFightの全Predictionを支持率計算に使用
    const fightPredictions = allEventPredictions.filter(
      (eventPrediction) =>
        eventPrediction.fightId === prediction.fightId
    );

    return calculatePredictionResult(
      prediction,
      fight,
      fightPredictions,
      fixedOdds?.(fight.id, prediction.predictedWinnerId)
    );
  });

  // Event内の全Fightが確定しているか判定
  const isSettled = isEventSettled(eventFights) &&
    predictionResults.every((result) => result.result !== "NOT_SETTLED");

  if (!isSettled) {
    return {
      isSettled: false,
      totalEarnedPoint: null,
      predictions: predictionResults,
    };
  }

  // Fight単位で丸め済みのearnedPointを合計
  const totalEarnedPoint =
    predictionResults.reduce(
      (total, predictionResult) =>
        total +
        Math.round((predictionResult.earnedPoint ?? 0) * 10),
      0
    ) / 10;

  return {
    isSettled: true,
    totalEarnedPoint,
    predictions: predictionResults,
  };
};