# 公開前修正・ローカル検証記録

確認日：2026年12月6日（Asia/Tokyo）。今回の作業はリポジトリ内の修正とローカル検証だけで、AWSへのデプロイ・照会・削除、コミット・push、公開設定変更、履歴書き換えは行っていない。

## 7件の対応結果

| 項目 | 修正内容 | ローカルで確認した結果 | 残る確認 |
|---|---|---|---|
| 1 公開用証跡 | 元画像12枚をリポジトリ外にバックアップ。URL・アカウント表示・ARN・InstanceId・セッションID・内部ホスト名・メールの識別情報を不透明な黒でマスク。識別情報のないフロー図は数値・内容を保持 | 全12枚を開いて確認。RGBのPNGへ保存し、メタデータなし。マスク領域は完全な単色、領域外の画素は元画像と完全一致。HTTP結果、Status、ResponseCode、時刻、しきい値、実行時間の領域も保持 | Gitの未到達オブジェクトに加工前画像が残る。下記のGit状況を参照。公開用画像とバックアップを取り違えないこと |
| 2 Git除外 | .env、.env.*、.aws/、*.pem、*.keyを追加。.env.exampleを例外とし、WindowsのZone.Identifierも除外。不要な.env.exampleは新規作成しない | git check-ignoreで代表7パスの除外と.env.exampleの非除外を確認 | 将来ファイルを追加する際の最終ステージ内容は別途確認が必要 |
| 3 証跡リンク | test-results.mdの存在しない拡張子・添付時の接尾辞を、実ファイル名のPNGへ修正 | T01〜T03の12リンクをURLデコード後に実在・拡張子・大文字小文字まで確認。文書の全ローカルリンクも検査 | GitHub上の表示・公開は未実施 |
| 4 文書と実績 | README・要件・基本／詳細設計・運用手順を試験結果に合わせて更新。メトリクス表示、通知、ログ収集、Dashboard、Scheduler、異常通知を別項目にした | T01はRun Command手動復旧、T02は0.5%へのしきい値変更による通知試験、T03は手動起動のStep Functions復旧として照合。約3分5秒と5.653秒・計測区間・各1回分の記録を保持し、短縮率は算出しない | メモリ／ディスク表示・通知、ログ到着・保持、Dashboard表示、Scheduler、失敗・タイムアウト通知、試験後しきい値復元は未確認 |
| 5 撤去と費用 | [既存の削除手順](test-results.md#撤去対象と確認記録)に、撤去対象・確認方法・確認日・結果を追加。CloudOpsLabStackとCDKToolkit、保持期間と削除を区別 | 撤去対象と別管理資産を表で確認。現在の稼働・削除、請求額、費用確認日は未確認と記載 | 実アカウントの確認・削除・費用確認は未実施 |
| 6 EC2ロール | AmazonSSMManagedInstanceCoreを外し、Parameter Store読み取りを含まない専用ポリシーへ置換。Agent用権限は維持 | 通常・Scheduler有効時の両テンプレートでManagedPolicyArnsなし、Parameter Store読み取りAllowなし、SSM通信・文書取得・監視権限ありを確認。AMIパラメータのデプロイ側参照も維持 | IAM変更後の実機回帰は未実施。外部Association・追加ポリシー等も未確認。[実機回帰手順](iam-regression.md)を参照 |
| 7 Scheduler信頼条件 | SourceAccountをAWS::AccountId、SourceArnをCDKで生成する実際のdefault Schedule Group ARNへ限定。GroupNameもdefaultを明示 | 通常はDISABLED、有効指定時はENABLED。両方で同じグループ条件・空JSON入力・再試行0回・既存ステートマシンだけへのStartExecutionを確認 | IAM変更後のScheduler定期起動回帰は未実施 |

## 検証結果

- npm run build：成功。
- npm run test -- --runInBand：4スイート・37件成功。模擬コマンドを使い、実際のApache・AWSを操作していない。
- npx cdk synth：通常設定で成功。
- npx cdk synth -c recoveryScheduleEnabled=true：別の出力先で成功。
- 合成テンプレートのIAM・Scheduler・NotificationEmail・AMIパラメータ参照の照合：成功。
- 証跡12リンクと全ローカルリンクの実在・大文字小文字検査：成功。
- マスクの完全不透明性・領域外画素の不変・メタデータ除去・結果領域の保持：成功。
- 既存ファイルが残っていること、Git indexが作業前と一致すること、無関係な既存ファイルを変更していないことを確認。試験値の追加測定・再計算による置換は行っていない。

ローカルの成功は、IAM適用後のSession Manager接続、Run Command、各メトリクス・ログの送信、SNS通知、Scheduler起動の実機成功を意味しない。実機回帰試験は未実施。

## 加工前画像のGit登録状況

ローカルGitのコミット数は0、HEADなし。画像は現在のindexで追跡・ステージされていない。以下の加工前画像12枚とt03-step-functions-success.pngの旧版1枚は、Gitオブジェクト領域に未到達blobとして残存している。実際の識別値はこの文書へ転記しない。

| 対象ファイル | 状況 |
|---|---|
| docs/evidence/t01-apache-stopped.png | 加工前blobが未到達オブジェクトに残存。コミット履歴・現在の追跡なし |
| docs/evidence/t01-run-command-success.png | 同上 |
| docs/evidence/t01-http-recovered.png | 同上 |
| docs/evidence/t02-cloudwatch-alarm.png | 同上 |
| docs/evidence/t02-cpu-alarm-baseline.png | 同上 |
| docs/evidence/t02-cpu-alarm-test-threshold.png | 同上 |
| docs/evidence/t02-alarm-email.png | 同上 |
| docs/evidence/t03-apache-stopped.png | 同上 |
| docs/evidence/t03-get-command-invocation-success.png | 元のフロー図blobが未到達オブジェクトに残存。コミット履歴・現在の追跡なし |
| docs/evidence/t03-step-functions-success.png | 加工前と旧版の計2blobが未到達オブジェクトに残存。コミット履歴・現在の追跡なし |
| docs/evidence/t03-http-recovered.png | 加工前blobが未到達オブジェクトに残存。コミット履歴・現在の追跡なし |
| docs/evidence/t03-recovery-email.png | 同上 |

旧版は過去のtreeにdocs/evidence/t03-step-functions-success.png（下位treeではevidence/t03-step-functions-success.png、t03-step-functions-success.png）として記録されている。未到達オブジェクトは通常のコミット履歴とは異なるが、.gitごとアーカイブして配布しない。今回は履歴書き換え・オブジェクト削除・ステージ更新を行っていない。

確認範囲で実アクセスキー・秘密鍵・認証トークン・実通知先メールアドレスを含む追跡ファイル／コミットは検出していない。indexの初期テンプレートにある12桁のアカウント表記はサンプル値であり、実アカウント値として報告しない。元画像と変更前ファイルのバックアップは、リポジトリ外の所有者のみアクセスできるディレクトリへ保存している。
