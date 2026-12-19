import type { OddsStatus } from "./PredictionForm";

const oddsLabels: Record<OddsStatus, string> = {
  legacy: "予想倍率",
  provisional: "暫定倍率",
  finalized: "確定倍率",
  pending: "倍率確定処理中",
  excluded: "倍率対象外",
  error: "倍率取得異常",
};

type MatchCardProps = {
  fightId: number;
  oddsStatus: OddsStatus;
  matchCard: string;  //試合順(第〇試合)
  playerName1: string;  //選手1の名前
  playerName2: string;  //選手2の名前
  playerId1: number;  //選手1のID
  playerId2: number | null;  //選手2のID
  odds1: number | null;  //選手1のオッズ
  odds2: number | null;  //選手2のオッズ
  selectedWinnerId?: number;  //選択された勝者のID
  point?: number | "";  //配分ポイント
  disabled?: boolean;

  onPointChange: (fightId: number, point: number | "") => void;  //配分ポイントの変更を通知するコールバック関数
  onWinnerChange: (fightId: number, winnerId: number) => void;  //勝者の変更を通知するコールバック関数
};

export default function MatchCard({
  fightId,
  oddsStatus,
  matchCard,
  playerName1,
  playerName2,
  playerId1,
  playerId2,
  odds1,
  odds2,
  selectedWinnerId,
  point,
  onPointChange,
  onWinnerChange,
  disabled = false,
}: MatchCardProps) {
  return (
    <div className="border rounded-lg p-4 text-base mb-4">
      <h3 className="mb-2">{matchCard}</h3>

      <label className="flex items-start mt-1">
        <input
          type="radio"
          name={`fight-${fightId}`}
          className="mt-1"
          checked={selectedWinnerId === playerId1}
          disabled={disabled}
          onChange={() => onWinnerChange(fightId, playerId1)}
        />
        <div className="ml-2">
          <p className="font-bold">{playerName1}</p>
          <p className="px-2">
            {oddsLabels[oddsStatus]}{odds1 !== null && oddsStatus !== "pending" ? `：${odds1.toFixed(2)}` : ""}
          </p>
        </div>
      </label>

      <p className="mx-10 my-3">vs</p>

      <label className="flex items-start mt-1 my-10">
        <input
          type="radio"
          name={`fight-${fightId}`}
          className="mt-1"
          checked={selectedWinnerId === playerId2}
          disabled={disabled}
          onChange={() => { if (playerId2 !== null) onWinnerChange(fightId, playerId2); }}
        />
        <div className="ml-2">
          <p className="font-bold">{playerName2}</p>
          <p className="px-2">
            {oddsLabels[oddsStatus]}{odds2 !== null && oddsStatus !== "pending" ? `：${odds2.toFixed(2)}` : ""}
          </p>
        </div>
      </label>

      <div className="flex items-center mt-4">
        <p>配分ポイント</p>
        <input
          type="number"
          min={0}
          max={50}
          value={point ?? ""}
          className="ml-3 w-20 rounded border p-1"
          disabled={disabled}
          onChange={(e) => {
            const value = e.target.value;
            onPointChange(
              fightId,
              value === "" ? "" : Number(value)
            );
          }}
        />
      </div>

    </div>
  );
}