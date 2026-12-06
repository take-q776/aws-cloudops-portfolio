# Apache復旧の実行・調査手順

この手順は検証用EC2を対象とする。[実機試験T03](test-results.md#t03-apache停止step-functionsによる復旧)ではワークフローを手動開始し、その後の実行結果確認・成否判定・成功通知を確認した。

## 前提

EC2がSSMでOnlineとなり、復旧文書とStandard Workflowが配置され、SNSメール購読が承認されていること。運用者には対象のStartExecution・DescribeExecution・GetExecutionHistoryと、調査用のSession Manager権限が必要。対象はCloudFormation Outputsの`InstanceId`、`StateMachineArn`、`RecoveryDocumentName`で確認する。

Apache停止は資源アラームで直接判定しない。EC2・OS・AZ障害、SSM切断、設定ファイル破損はこの処理による修復の対象外。

## 手動実行と結果確認

1. Session ManagerでApacheの状態と`http://127.0.0.1/health.txt`を確認する。障害試験で停止する場合は検証用EC2に限定して`sudo systemctl stop httpd`を実行し、停止時刻を記録する。
2. Step Functionsコンソールで対象ワークフローを入力`{}`で開始する。入力から別EC2や任意コマンドを指定することはできない。
3. 履歴で`SendCommand → WaitForCommand → GetCommandInvocation → CommandCompleted`を確認する。受付成功だけで復旧完了としない。
4. `Status=Success`かつ`ResponseCode=0`、標準出力の`active`・HTTP 200・本文`OK`、`RecoverySucceeded`、成功メール受信を確認する。実機でも状態とHTTP応答を確認し、それぞれの時刻を記録する。

SSM文書はApacheの設定検証・起動・active確認・HTTP確認を行う。コマンド照会は5秒間隔・最大24回、処理期限3分、ワークフロー全体5分。詳細は[詳細設計](detailed-design.md)を参照する。

## 失敗時の調査

- `NotifyFailure`と実行履歴から失敗段階、Command ID、SSM状態、ResponseCode、標準出力・エラーを確認する。Command ID未取得時は`UNAVAILABLE`となる。
- Session ManagerでApache設定、journal、`/health.txt`、SSM Agent、通信経路を調べる。設定やヘルスページは復旧処理が上書きしないため、原因を直してから再実行する。
- SendCommandの応答が得られなくても受理済みの可能性がある。打ち切り・実行停止後にもSSM処理が続く場合があるため、再実行前にRun Command履歴と実機を確認する。
- 全体ハードタイムアウト、手動停止、SNS障害では失敗メールを保証できない。SNS受付とメール受信も別に確認する。

## Scheduler

Scheduleは常設し、既定では`DISABLED`。`recoveryScheduleEnabled=true`を指定した構成だけ`ENABLED`とする。既定式は`cron(0 9 * * ? *)`、タイムゾーンは`Asia/Tokyo`、入力`{}`、FlexibleTimeWindowはOFF、再試行0回。式は`recoveryScheduleExpression`で上書きできる。

以下はローカルのテンプレート生成だけを行う。

```bash
npx cdk synth
npx cdk synth -c recoveryScheduleEnabled=true --output /tmp/cloudops-scheduler-enabled
npx cdk synth -c recoveryScheduleEnabled=false --output /tmp/cloudops-scheduler-disabled
npx cdk synth -c 'recoveryScheduleExpression=cron(30 18 * * ? *)' --output /tmp/cloudops-scheduler-custom
```

有効化すると正常時も同じ復旧処理・成功通知を実行する。Schedulerの開始APIが失敗した場合はワークフロー内SNSでは通知できない。定期起動の実機試験は実績に含めていない。

## 再検証時の記録

最新IAM適用後の実機回帰は未実施。再検証では新規SSM接続を確認してから手動復旧を行い、実行結果、HTTP応答、成功メールを照合する。失敗・タイムアウト分岐やSchedulerを検証する場合は、成功試験と分けて結果を残し、Schedulerの無効化や試験用設定の復元も確認する。

計測はサービス停止→起動、ワークフロー開始→終了、停止→HTTP復帰を分け、各時刻・タイムゾーンを記録する。公開時はID・ARN・メールアドレス等をマスクする。
