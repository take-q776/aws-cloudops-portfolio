# Apacheの手動復旧手順

2026年12月5日にT01（Run Command手動復旧）、T02（CPUしきい値0.5%の通知試験）、T03（Step Functions手動起動による復旧）を各1回分確認した。CPUメトリクス表示とCPU通知は確認済みだが、メモリ・ディスクの実系列／通知、ApacheログのCloudWatch到着・7日保持、Scheduler定期起動、復旧失敗・タイムアウト通知は未確認。今回のIAM変更後の実機回帰は未実施。実績と計測区間は[試験結果](test-results.md)に記録する。

以下の手順は再試験用であり、今回のローカル修正で実行したものではない。

## 前提

- 東京リージョンのCloudOpsLabStackに、既存EC2・SNSと追加の復旧SSM文書・Standard Workflowをデプロイ済みであること。
- EC2が稼働し、SSMマネージドノードがOnlineで、Apacheの初期設定が完了していること。
- `NotificationEmail`で指定した宛先のSNS購読を承認していること。復旧通知には既存のトピックを使用する。
- 運用者に対象ステートマシンのStartExecution・DescribeExecution・GetExecutionHistoryと、試験に必要なSession Manager接続権限があること。ワークフローの実行ロールとは分離する。

HTTP死活監視とアラーム起点のEventBridgeルールは未実装。Schedulerの定期起動は別途実装し、既定では無効。CPU・メモリ・ディスクのアラームからApache復旧は起動しない。EC2停止、SSM切断、OS・AZの障害はこのワークフローでは修復しない。

## 実行の流れ

```mermaid
flowchart TD
  INIT["手動起動 / 対象固定・3分期限を初期化"] --> SEND["SSM SendCommand / 復旧文書"]
  SEND --> GATE{"24回・3分の上限内か"}
  SEND -->|API失敗・タイムアウト| NG["SNS失敗通知"]
  GATE -->|上限到達| NG
  GATE -->|上限内| WAIT["5秒待機 / 期限を再確認"]
  WAIT -->|期限到達| NG
  WAIT --> GET["回数加算 / GetCommandInvocation"]
  GET -->|未反映| GATE
  GET -->|API失敗・タイムアウト| NG
  GET --> CHOICE{"Status / ResponseCode"}
  CHOICE -->|処理中| GATE
  CHOICE -->|Success かつ 0| OK["SNS成功通知"]
  CHOICE -->|失敗・TimedOut・未知の状態| NG
  OK -->|受付成功| DONE["Succeed"]
  OK -->|通知失敗・有限リトライ後| NG
  NG -->|受付成功| FAIL["Fail / 元の失敗を記録"]
  NG -->|通知失敗・有限リトライ後| NF["Fail / 元の失敗と通知エラーを記録"]
```

復旧SSM文書は`assets/recover-apache.sh`を実行する。Apache設定検証、起動、active確認、HTTP 200と本文OKの確認までを単一ステップで行う。停止や設定修正は行わない。HTTPは最大3回・2秒間隔、各リクエスト上限3秒。

## Scheduler設定とローカル確認

Scheduleと専用IAMロールは常に生成する。contextで明示的に有効化した場合だけ、同じStateMachineArnに入力'{}'でStartExecutionを実行する。既定の式はcron(0 9 * * ? *)、タイムゾーンはAsia/Tokyo。FlexibleTimeWindowはOFF、Scheduler側の再試行は0回。

以下はテンプレート生成のみで、AWS環境のスケジュール状態を変更しない。

```bash
# 通常はDISABLED
npx cdk synth
# 有効化指定時はENABLED
npx cdk synth -c recoveryScheduleEnabled=true --output /tmp/cloudops-scheduler-enabled
# 明示falseでもリソースは残り、DISABLED
npx cdk synth -c recoveryScheduleEnabled=false --output /tmp/cloudops-scheduler-disabled
# 式だけの上書きでは無効のまま（以下はJST 18:30）
npx cdk synth -c 'recoveryScheduleExpression=cron(30 18 * * ? *)' --output /tmp/cloudops-scheduler-custom
```

これらのcontext設定がAWS環境に反映されるのは将来のデプロイ時。今回デプロイは実行しない。Schedulerのロールは対象へのstates:StartExecutionだけを持ち、SSMやSNSの権限は持たない。手動実行・復旧文書・通知先NotificationEmailは従来どおり使用する。

有効化するとApacheの障害有無に関係なく実行され、正常時にも成功通知が発生する。Schedulerによる起動APIの失敗は復旧フローが始まっていないためフロー内SNSでは通知できない。再試行0回はScheduler側の設定であり、ワークフロー内SNSの有限リトライは維持する。

## 手動実行（今回は実行しない）

CloudFormation Outputsの`StateMachineArn`、`RecoveryDocumentName`、`InstanceId`を確認する。CLIを使う場合は、対象ARNを変数に設定して空入力で起動する。

```bash
read -r -p 'StateMachineArn: ' recovery_state_machine_arn
aws stepfunctions start-execution \
  --region ap-northeast-1 \
  --state-machine-arn "$recovery_state_machine_arn" \
  --input '{}'
```

入力に別のInstanceIdやコマンドを指定しても使用しない。SendCommandの対象と文書はCDKで固定される。稼働中のApacheに対しても実行可能だが、同一障害への重複起動は避ける。

返されたexecutionArnを使って状態と履歴を確認する。

```bash
read -r -p 'ExecutionArn: ' recovery_execution_arn
aws stepfunctions describe-execution \
  --region ap-northeast-1 --execution-arn "$recovery_execution_arn"
aws stepfunctions get-execution-history \
  --region ap-northeast-1 --execution-arn "$recovery_execution_arn"
```

成功時は`NotifySuccess`を通り、SNS件名`[CloudOps] Apache recovery OK`、実行結果`SUCCEEDED`となる。SSMへの受付だけでは成功にならず、GetCommandInvocationの`Status=Success`かつ`ResponseCode=0`が必要。

失敗時は`NotifyFailure`から`FAILED`となり、件名`[CloudOps] Apache recovery FAILED`で通知する。本文JSONの`executionArn`、`instanceId`、`phase`、`command.commandId`、`poll.count`、`invocation`、`error`を確認する。Sendの応答を得られなかった場合、Command IDは`UNAVAILABLE`となる。

## 待機・タイムアウトの上限

| 対象 | 上限と動作 |
|---|---|
| SSM配信待ち | SendCommandのTimeoutSeconds=60 |
| SSM文書の実行 | timeoutSeconds=45。起動20秒、configtestとis-activeは各5秒、HTTPは各3秒で個別にも制限 |
| AWS SDK API Task | Send・Get・SNSとも10秒。失敗はCatchで通知経路へ |
| 照会回数 | GetCommandInvocationを最大24回。未反映エラーも回数に含める |
| 照会間隔 | 毎回5秒待つ。GetのAPI所要時間は別に加わる |
| 処理期限 | 初期化から180秒。待機前・待機後に判定する。呼び出し中のAPIは最大10秒で戻る |
| SNSリトライ | 初回＋最大2回、待ち2秒・4秒。成功通知失敗時も失敗通知を試みる |
| 全体 | 5分。通常の打ち切りと通知はこの上限より前に行う |

SSMの`TimedOut`、API Taskの`States.Timeout`、照会上限、処理期限はいずれも失敗通知へ進む。送信直後の`Ssm.InvocationDoesNotExistException`だけは結果反映待ちとして再照会する。

全体の5分ハードタイムアウト・手動停止・SNS自体の障害では通知を保証できないため、Step Functions実行履歴を確認する。EventBridgeによる実行状態通知は今回追加しない。SNSのPublish受付はメール受信完了ではなく、受入試験で実際の受信を別途確認する。

SendCommandの応答タイムアウトでもコマンドが受理されている可能性がある。二重送信を避けるため自動再送はしない。打ち切り・実行停止後もSSM側の処理が継続する可能性があり、再実行前にRun Command履歴と実機を確認する。ワークフローにCancelCommand権限は付与しない。

## 受入試験

1. **通常復旧**：Session Managerから`sudo systemctl stop httpd`を実行する。空入力で復旧を起動し、Wait／Get、SSM Success・ResponseCode 0、HTTP 200/OK、成功メール、SUCCEEDEDを確認する。Apache停止用のSSM文書は今回作成しない。
2. **HTTP異常**：検証環境で`health.txt`を一時退避して実行する。activeでもHTTP検証で失敗し、SSM Failed、失敗メール、FAILEDとなることを確認する。退避したファイルを必ず戻し、再実行で成功を確認する。
3. **冪等性**：Apache正常時に2回順番に実行し、サービスが稼働したまま両方が成功することを確認する。
4. **異常分岐**：ローカルテストはSSM各状態、非ゼロ終了・本文異常、未反映エラーのCatch、回数・期限の境界、API Taskの上限、SNSの有限リトライを検証する。実機のタイムアウト・メール配信・IAMの受入試験は別途実施し、ローカルテストと区別する。

実行ARN、Command ID、開始・完了時刻とタイムゾーン、SSM終了コード、HTTP結果、通知受信時刻、期待値・実測・合否を保存する。未実施は空欄とし、公開する証跡ではアカウントID・メールアドレス等をマスキングする。

## 公式資料

- [Step Functions AWS SDK統合と例外名](https://docs.aws.amazon.com/step-functions/latest/dg/supported-services-awssdk.html)
- [GetCommandInvocationと結果の反映遅延](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_GetCommandInvocation.html)
- [SendCommand](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_SendCommand.html)
- [Systems ManagerのIAMアクションとリソース](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html)
