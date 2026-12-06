# 詳細設計書

現在のCDKコードと設定ファイルに対応する。実機で確認した範囲は[試験結果](test-results.md)に分けて記載する。

## 実装ファイル

| ファイル | 役割 |
|---|---|
| [bin/aws-cloudops-portfolio.ts](../bin/aws-cloudops-portfolio.ts) | Appのエントリーポイント。東京リージョンのCloudOpsLabStackを作成 |
| [lib/aws-cloudops-portfolio-stack.ts](../lib/aws-cloudops-portfolio-stack.ts) | 基盤、監視、通知、IAM、Scheduler |
| [lib/apache-recovery.ts](../lib/apache-recovery.ts) | 復旧SSM文書とStandard Workflow |
| [lib/monitoring-config.ts](../lib/monitoring-config.ts) | Agent設定の共用・適用スクリプト生成 |
| [assets/cloudwatch-agent.json](../assets/cloudwatch-agent.json) | メトリクス・ログ収集設定 |
| [assets/recover-apache.sh](../assets/recover-apache.sh) | 設定検証・Apache起動・正常性確認 |

## 基盤・初期化

| 項目 | 設定 |
|---|---|
| スタック | CloudOpsLabStack、ap-northeast-1。Project=aws-cloudops-lab、Environment=lab |
| VPC | 10.0.0.0/16、1 AZ、DNSサポート・DNSホスト名有効、NAT Gatewayなし |
| サブネット・経路 | PUBLIC 1個、10.0.1.0/24。0.0.0.0/0 → IGW、デフォルトNACL |
| EC2・SG | t3.micro、AL2023 x86_64、パブリックIPv4自動割当、キーペアなし、IMDSv2必須、T3 Standard。受信なし、送信TCP 443のみ |
| ルートEBS | /dev/xvda、暗号化gp3 10 GiB、DeleteOnTermination=true |
| 入力 | NotificationEmail：String、NoEcho、デフォルトなし、メール形式を検証 |
| 出力 | InstanceId、TopicArn、DashboardName、StateMachineArn、RecoveryDocumentName |

UserDataは`httpd`をインストールし、SSM AgentとAWS CLIを確認する。Apacheは`127.0.0.1:80`で待ち受け、`/health.txt`の本文を`OK`にする。設定検証後に起動し、curlで応答を確認する。続いて共通スクリプトでCloudWatch Agentを導入・設定・起動する。EC2はIAM、ロググループ、IGW経路の作成に依存する。

Agentはrootで動作し、設定を`/opt/aws/amazon-cloudwatch-agent/etc/portfolio.json`へ保存する。`fetch-config -c file:`を使用し、Parameter Storeを参照しない。既存EC2のUserDataは更新だけでは再実行されないため、[監視運用手順](monitoring-operations.md)で同じ設定を適用する。

## メトリクス・アラーム・Dashboard

| 指標 | 名前空間 / メトリクス名 | 完全一致する次元 | 周期・統計 | ALARM条件 |
|---|---|---|---|---|
| CPU | AWS/EC2 / CPUUtilization | InstanceId | 300秒・Average | 80%以上が2/2期間 |
| メモリ | CWAgent / mem_used_percent | InstanceId | 60秒・Average | 80%以上が3/3期間 |
| ルートディスク | CWAgent / disk_used_percent | InstanceId、path=/、fstype=xfs | 60秒・Average | 80%以上が3/3期間 |

Agentは`append_dimensions`でInstanceIdだけを追加し、`omit_hostname=true`、ディスクは`resources=["/"]`、`drop_device=true`とする。CPU・全マウント・集約系列は追加収集しない。ディスクのfstypeはAgentが実機から付加するため、適用時に`findmnt`と`ROOT_FILESYSTEM_TYPE=xfs`を照合する。

3アラームは欠損を`MISSING`とし、ALARM遷移のみ同じSNSトピックへ通知する。OK・欠損専用通知は設定しない。Dashboardは同じMetricオブジェクトを使った3グラフ（80%基準線）とアラーム状態を表示する。

## Apacheログ

| ローカルファイル | CloudWatch Logsグループ | ストリーム |
|---|---|---|
| /var/log/httpd/access_log | /portfolio/apache/access | {instance_id} |
| /var/log/httpd/error_log | /portfolio/apache/error | {instance_id} |

両グループはCDKで保持7日・`RemovalPolicy.DESTROY`に設定する。Agentにグループ作成・保持変更を許可しない。7日はApacheログイベントの保存期間であり、メトリクスやStep Functions実行履歴の保持設定ではない。

## 復旧SSM文書とワークフロー

`Portfolio-RecoverApache`はCommand文書、schemaVersion 2.2、`aws:runShellScript`の単一ステップ`recoverApache`。シェルを文書に埋め込み、更新は`NewVersion`、実行は`$LATEST`を指定する。任意コマンド・対象ID・URLを引数に取らず、設定修復や停止は行わない。

1. `apachectl configtest`（上限5秒）。
2. `systemctl start httpd`（上限20秒）。
3. `systemctl is-active --quiet httpd`（上限5秒）。
4. localhostのHTTP 200と本文`OK`を確認（各リクエスト上限3秒、最大3回、間隔2秒）。文書全体は45秒。

Standard Workflowは初期化時に外部入力を破棄し、固定対象と3分後の期限を設定する。`SendCommand`後、5秒待機して`GetCommandInvocation`を照会し、`Choice`で判定する。

| 照会結果・エラー | 動作 |
|---|---|
| Status=Success かつ ResponseCode=0 | 成功SNS通知 → RecoverySucceeded |
| Pending / InProgress / Delayed / Cancelling | 上限・期限を確認して再待機 |
| InvocationDoesNotExistException | 送信直後の反映待ちとして再照会 |
| その他の終端状態、非ゼロ終了、API失敗、個別タイムアウト、上限到達 | 失敗SNS通知 → Fail |

照会は最大24回、処理期限180秒（待機前後に判定）、各API Taskは10秒、SSM配信待ちは60秒、ワークフロー全体は5分。SendCommandは二重送信防止のため再送しない。SNSだけ最大2回再試行（待ち2秒・4秒）する。成功通知の送信失敗時も失敗通知を試み、通知失敗は実行履歴に残す。

通知は実行・対象・コマンド・照会回数・SSM結果・失敗段階を含む。SNS受付とメール受信は別に確認する。全体ハードタイムアウト、手動停止、SNS障害時のメールは保証しない。打ち切り後もSSM処理が続く可能性があるため、再実行前に履歴と実機を確認する。

## IAM

| 主体 | 許可と制約 |
|---|---|
| EC2 | AWS管理ポリシーを使用せず、専用ManagedNodeCoreでSSMの文書取得・ノード報告・メッセージ通信を許可。GetParameter／GetParameters／GetParametersByPathは付与しない。PutMetricDataはCWAgent名前空間限定、CreateLogStream／PutLogEventsは2ロググループ配下だけ |
| Step Functions | SendCommandは対象EC2と復旧文書だけ、SNS Publishは既存トピックだけ。GetCommandInvocationはリソース単位の制御に非対応のためResource=*。PassRoleやAWS-RunShellScriptへの送信権限は付与しない |
| Scheduler | scheduler.amazonaws.comを信頼し、aws:SourceAccountは自アカウント、aws:SourceArnは同じリージョン・アカウントのschedule-group/default。対象stateMachineArnへのstates:StartExecutionのみ |
| SNS | CloudWatchからのPublishは自アカウント・3アラームARNに限定 |

SSM通信などリソース単位の制御ができないAPIにはResource=*を使用する。Agentはローカル設定を使用し、公開AMIのSSMパラメータはデプロイ側が解決するため、EC2のParameter Store読み取りは不要。外部のAssociationやSession Manager設定を追加する場合は依存を再確認する。

## Scheduler

`aws-scheduler.CfnSchedule`で既存復旧ワークフローをターゲットにする。Scheduleは常に作成する。

| 項目 | 値 |
|---|---|
| Target.Arn / Input | 既存stateMachineArn / 文字列`{}` |
| GroupName | default（信頼条件と同じグループ） |
| FlexibleTimeWindow / RetryPolicy | OFF / MaximumRetryAttempts=0 |
| タイムゾーン・既定式 | Asia/Tokyo / cron(0 9 * * ? *) |
| 有効化 | context recoveryScheduleEnabledがboolean trueまたは文字列trueの場合だけENABLED。その他はDISABLED |
| 式の上書き | context recoveryScheduleExpression。空文字・非文字列はエラー |

定期起動は障害判定を伴わない。StartExecution自体が失敗した場合はワークフロー内SNSの対象外となる。

## 検証

`npm run build`、`npm run test -- --runInBand`、`npx cdk synth`でローカル検証する。テストはテンプレート、成功・失敗分岐、照会上限、期限、Scheduler状態、模擬コマンドによるシェルの挙動を対象とする。実AWSの動作・メール配送は[試験結果](test-results.md)と区別する。最新IAMへの変更後の実機回帰は未実施で、再接続・Run Command・監視送信の確認手順は[監視運用手順](monitoring-operations.md)、復旧試験は[復旧運用手順](recovery-operations.md)に記載する。
