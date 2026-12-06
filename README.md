# AWS CloudOps ポートフォリオ

AWS CDK v2・TypeScriptで、EC2上のApacheを監視し、障害対応を自動化する環境を構築しました。Step FunctionsがSSM Run Commandの実行完了とHTTP応答を確認し、復旧結果をSNSで通知します。

**実機では、Run Commandによる手動復旧、CPUアラームのメール通知、手動起動したStep Functionsによる復旧を確認しました。** [試験結果と証跡](docs/test-results.md)に、実測値と確認範囲をまとめています。

## 作成目的

AWSの設計・構築に加え、監視、調査、復旧、正常性確認、通知までの運用を経験し、繰り返す作業をコード化するために作成しました。特に「コマンドの受付」と「サービスの復旧完了」を区別して判定する設計に取り組みました。

## AWS構成図

![AWS CloudOpsのネットワーク・監視・通知・復旧構成](docs/architecture.png)

[拡大表示（SVG）](docs/architecture.svg) / [編集用draw.io](docs/architecture.drawio) / [構成図の説明](docs/architecture.md)

東京リージョンの単一AZ・EC2 1台の学習環境です。資源アラームはSNSへ通知し、Apache復旧は運用者がワークフローを開始します。Schedulerによる定期起動も実装していますが、既定では無効です。アラームを起点にワークフローを開始する構成は含みません。

## 使用技術

| 技術 | 用途 |
|---|---|
| AWS CDK v2・TypeScript・CloudFormation | インフラ、権限、監視、復旧フローのコード化 |
| VPC・EC2・EBS・Amazon Linux 2023・Apache | 単一サーバーの基盤と障害試験対象 |
| CloudWatch・CloudWatch Agent・CloudWatch Logs | CPU・メモリ・ディスク監視、Apacheログ収集、Dashboard |
| Systems Manager | Session Managerによる管理、Run Commandによる復旧 |
| Step Functions Standard・SNS | AWS SDK統合による復旧制御とメール通知 |
| EventBridge Scheduler・IAM | 任意の定期起動と用途別の権限制御 |
| Jest | 合成テンプレート、復旧フロー、シェル処理のローカル検証 |

## 実装した機能

- VPC、パブリックサブネット1つ、Internet Gateway、EC2 `t3.micro`、暗号化EBS `gp3 10 GiB`。
- UserDataによるApache・CloudWatch Agentの設定。インバウンドなし、SSM接続、IMDSv2必須。
- CPU・メモリ・ルートディスクの80%以上の継続超過アラームとSNSメール通知。
- Apacheのアクセス／エラーログ収集（保持7日）と、3指標・アラームを表示するDashboard。
- Apacheの起動、正常性確認、実行結果の照会、成功／失敗通知を行うStandard Workflow。
- 同じワークフローを起動するScheduler。既定は毎日09:00（Asia/Tokyo）、状態は`DISABLED`。

実装した監視・通知機能のうち、実機証跡がある範囲は下記の試験結果に限定します。

## 設計上の工夫

- **管理ポートを開けない**：Apacheはループバックで待ち受け、操作はSSM経由に統一。EC2の送信はHTTPSに限定しました。
- **復旧完了まで判定する**：`SendCommand`の受付後に5秒待機し、`GetCommandInvocation`で`Status=Success`かつ`ResponseCode=0`を確認。SSM文書内で`active`・HTTP 200・本文`OK`も確認します。
- **処理を打ち切れるようにする**：照会は最大24回、処理期限3分、ワークフロー全体5分。二重送信を避けるため、SendCommandは自動再送しません。
- **権限と設定の範囲を絞る**：復旧対象のEC2・SSM文書・SNSトピックを固定し、Schedulerには対象ワークフローの開始だけを許可。メールアドレスは`NotificationEmail`パラメータで受け取ります。
- **監視設定を共用する**：Agent設定を新規EC2と既存EC2で共用し、アラームとDashboardも同じメトリクス定義を使います。NAT Gateway・Lambdaを追加せず構成を抑えました。

## 障害検知から復旧までの流れ

1. 資源使用率の継続超過をCloudWatchが検知し、SNSで運用者へ通知します。
2. 運用者がSSMで状況を調査します。資源アラームはApache停止を直接検知するものではありません。
3. Apacheの停止を確認した場合、運用者がStep Functionsを空入力`{}`で開始します。
4. ワークフローが復旧用SSM文書を実行し、待機・結果照会・成否判定を繰り返します。
5. 正常性確認を通過すると成功通知へ、コマンド失敗や照会上限などでは失敗通知へ進みます。

定期起動を有効にした場合は、障害の有無にかかわらず同じ処理を開始します。実機試験T03では手動で起動しました。

## 実施済みの試験結果

2026年12月5日、`ap-northeast-1`で各1回実施した記録です。

| 試験 | 実測結果 |
|---|---|
| T01 Apache停止・Run Command手動復旧 | `inactive`・HTTP接続失敗から、手動コマンド成功後に`active`・HTTP 200へ復旧。ログ上の停止→サービス起動は約3分5秒。 |
| T02 しきい値変更による通知試験 | CPUアラームを一時的に0.5%へ変更し、`OK → ALARM`とSNSメール受信を確認。 |
| T03 Apache停止・Step Functions復旧 | 手動開始後、SSM結果`Success`・終了コード0、HTTP 200／本文`OK`、`RecoverySucceeded`、成功メールを確認。ワークフロー実行時間は5.653秒。 |

T01とT03は計測区間が異なるため、短縮率は算出していません。[試験結果](docs/test-results.md)には12枚の証跡と計測根拠を掲載しています。メモリ・ディスクの実データ表示／通知、CloudWatchへのログ到着／保持、Dashboard表示、Scheduler定期起動、失敗・タイムアウト通知の実機確認は実績に含めていません。IAM見直し後の実機回帰試験も未実施です。

## 設計書・運用手順

- [要件定義書](docs/requirements.md)
- [基本設計書](docs/basic-design.md)
- [詳細設計書](docs/detailed-design.md)
- [構成図と編集方法](docs/architecture.md)
- [監視設定の適用・確認手順](docs/monitoring-operations.md)
- [Apache復旧の実行・調査手順](docs/recovery-operations.md)
- [障害試験結果・証跡](docs/test-results.md)

ローカル検証は`npm ci`、`npm run build`、`npm run test -- --runInBand`、`npx cdk synth`の順に実行できます。AWSへのデプロイは別途必要で、EC2・EBS・パブリックIPv4・CloudWatchなどには料金が発生します。

## 学んだこと

- サービスが起動していることと、HTTPが正常に応答することは別の確認が必要だと学びました。
- 非同期APIでは受付だけで完了とせず、結果照会と終了条件を含めて運用手順を設計する必要があると分かりました。
- メトリクスの名前・次元・周期を一致させることと、表示確認・通知確認・ログ収集確認を分けることが、監視の検証に役立ちました。
- 手動対応のうち実行結果の確認・成否判定・通知をワークフローへ移せました。一方、計測条件が異なる結果から性能向上を主張せず、証跡に基づいて成果を説明する大切さも学びました。
