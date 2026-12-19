# DB設計

SQLiteをPrismaで利用する。C-1fは既存データとIDを維持する追加型Migration `20261213000000_c1f_odds` で導入する。

## ユーザーと認証

- `User` は一意な `email`、`name`、nullableの `passwordHash` と `emailVerifiedAt`、`role`、`createdAt` を持つ。平文パスワード列は設けない。
- `Session`、`EmailVerificationToken`、`PasswordResetToken` は一意な `tokenHash`、`userId`、`expiresAt`、`createdAt` を持ち、関連ユーザー削除時に連動して削除する。メール確認と再設定のトークンはそれぞれ `userId` も一意。

## 大会・試合・予想

- `Event` は `name`、開催日 `date`、締切 `deadline`、`createdAt` を持つ。`oddsManaged=false` は旧方式、`true` は新方式。Migration後も既存大会は旧方式で、新規大会は管理CLIが新方式として作成する。作成後の方式変更はDBで禁止する。
- 新方式の `Event.oddsUpdatedAt` は倍率の更新日時、`oddsFinalizedAt` は大会の確定日時。どちらも初期値はnullで、確定時に同じ時刻を保存する。確定後は両日時と締切を変更できない。
- `Fighter` は `name` と `createdAt` を持ち、試合の各選手・勝者と倍率行から参照される。
- `Fight` は `eventId`、`fighter1Id`、nullableの `fighter2Id` と `fightOrder` を持つ。`eventId` と `fightOrder` の組は一意。順序変更で `id` は変わらない。新方式で締切後に追加する代替試合には `oddsExcluded=true` を設定する。
- 試合結果は `status`（`scheduled`、`finished`、`draw`、`no_contest`、`cancelled`）、nullableの `winnerId` と `method`（`decision`、`finish`）で管理する。`cancelReason` は物理列 `CancelReason` に対応し、`STANDARD`、`REPLACED_BEFORE_DEADLINE`、`REPLACED_AFTER_DEADLINE` を区別する。
- `Prediction` は `userId`、`fightId`、`predictedWinnerId`、`point`、`createdAt` を持つ。`userId` と `fightId` の組は一意。勝者候補と配分の妥当性は保存APIが確認する。

## FightOdds

`fightId` が主キーで1試合につき最大1行。試合と両選手を外部キーで参照し、選手は互いに異なる。`supporterCount1`・`supporterCount2` は非負整数、`multiplier1`・`multiplier2` は倍率の100倍を格納する105〜450の整数で、`updatedAt` は更新日時。

MigrationのCHECK制約とトリガーで倍率範囲、選手の一致、確定状態との整合性を検証する。暫定・確定処理は大会単位のトランザクションで行う。確定時に全対象試合の倍率行、選手ID、更新日時を照合し、確定後の倍率行の追加・変更・削除を拒否する。締切後は選手の直接変更など、対象カードを変える更新からも保護する。通常キャンセルや締切後の置換は締切時点の対象カードを保持する。

倍率の欠損や不整合が検出された場合は対象の精算とランキング掲載を保留する。旧方式の大会は確定倍率行を要求せず、既存精算を維持する。ランキングは対象大会と予想から算出する。

## 運用

締切後に管理CLIの「Odds status / retry」で確定日時と欠損試合IDを確認する。未確定大会は安全に再処理できる。確定済み倍率は上書きしない。

### C-1f 適用前のバックアップを復旧する場合

C-1f 直前の隔離環境の検証基準は commit `61f68161aec7c15371880ecb9b01040004501146` の `backend/prisma/schema.prisma` と `backend/prisma/migrations/`（12件、最終 `20261021125043_add_fight_event_fk`）である。実際のバックアップに別の変更履歴がある場合は、取得時の配布コミット、スキーマ、完了済みMigration一覧を確認し、その組み合わせを使用する。現行には `20261213000000_c1f_odds` が追加される。復元検証器は完了済みMigrationとコード側の一覧の完全一致を要求する。

1. バックアップ原本を保全し、サイズとSHA-256を記録する。原本へMigrationを適用しない。
2. 復旧候補を旧版と一致するスキーマとMigration一覧で検証する。ハッシュ、サイズ、SQLite整合性、必要テーブル、Migrationの完了状態を確認する。
3. 保全した原本から別の作業コピーを作り、適用前の件数・ID・関連・代表得点を記録する。
4. 作業コピーに、現行版が要求する追加Migrationを適用する。
5. 作業コピーのサイズとSHA-256を採取し、現行版の検証条件で再検証する。
6. `PRAGMA integrity_check` が `ok`、`PRAGMA foreign_key_check` が0件であること、既存件数・ID・関連・代表得点が維持されることを確認する。新方式データを含むバックアップでは、確定日時、選手ID、支持者数、確定倍率も照合する。原本のSHA-256も再照合する。
7. すべての検証結果を記録し、承認を受けた後にだけ復旧先を切り替える。

Migration失敗、整合性不一致、検証不能の場合は切り替えない。失敗したコピーには部分DDLや未完了のMigration記録が残ることがある。原因を調査し、再試行が承認された場合は保全した原本から新しい作業コピーを作成する。
