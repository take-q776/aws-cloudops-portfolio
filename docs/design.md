# 設計書

[README](../README.md) / [構築・削除](deployment.md) / [運用手順](operations.md) / [試験結果](test-results.md)

<a id="目次"></a>
[概要・要件](#requirements) · [構成図](#architecture) · [設計方針](#decisions) · [ネットワーク](#network) · [EC2](#ec2) · [監視・通知](#monitoring) · [運用・復旧](#ssm) · [IAM](#iam) · [コスト・制約](#cost)

<a id="requirements"></a><a id="1-システムの目的要件"></a>
## 1. システム概要・要件

EC2上のApache停止を題材に、監視・調査・復旧を再現し、繰り返す操作をコード化する学習用環境。運用者がStep Functionsを手動開始し、その後の起動・正常性確認・結果通知を自動化する。CloudWatchアラームは資源使用率の監視・通知を担当し、障害検知を起点とした完全自動復旧は実装しない。

要件は、東京の1 AZ・EC2 1台、受信開放なしのSSM管理、3資源監視・Apacheログ転送、復旧完了の確認と通知。待機・実行時間に上限を設ける。

<a id="architecture"></a>
## 2. AWSアーキテクチャ構成図

![AWSサービスの配置と接続](architecture.png)

[編集用draw.io](architecture.drawio) / [拡大PNG](architecture.png) / [AWS公式アイコン](https://aws.amazon.com/architecture/icons/)

処理の順序は[監視・通知フロー](operations.md#monitoring-flow)と[復旧フロー](#workflow)を参照する。

<a id="decisions"></a><a id="3-技術選定とトレードオフ"></a>
## 3. 技術選定と設計方針

| 選定 | 理由・トレードオフ |
|---|---|
| パブリックサブネット＋IGW | NAT Gatewayを省いて外部へ発信。パブリックIPv4とHTTPS経路が必要 |
| SSMと復旧専用文書 | SSH鍵・受信開放を不要にし、対象と操作を固定。Agent・IAM・通信に依存 |
| EC2標準CPU＋CloudWatch Agent | CPUの重複収集を避け、メモリ・ディスク・ログを追加。Agentとアラームの次元を一致させる |
| Standard WorkflowのAWS SDK統合 | Lambdaなしで待機・照会・分岐を定義し、履歴で追跡。状態遷移に課金 |

<a id="12-実装ファイルの対応"></a>
実装：[基盤・監視・IAM](../lib/aws-cloudops-portfolio-stack.ts) / [復旧ワークフロー](../lib/apache-recovery.ts)。

<a id="network"></a>
## 4. ネットワーク設計

| 項目 | 設定 |
|---|---|
| リージョン・AZ | ap-northeast-1、maxAzs=1。AZ名は固定しない |
| VPC・サブネット | 10.0.0.0/16、PUBLIC 1つ・10.0.1.0/24、パブリックIPv4自動割当。DNSサポート・DNSホスト名有効 |
| 経路・NACL | 同一VPC宛local、0.0.0.0/0 → IGW。デフォルトNACL、NAT Gateway・VPC Endpointなし |
| EC2用SG | 受信なし、送信TCP 443 → 0.0.0.0/0。VPC標準DNSを使用。送信先ドメインの限定は行わない |

既定SGは使用せず、`restrictDefaultSecurityGroup=false`で設定変更用カスタムリソースを作らない。

<a id="ec2"></a><a id="5-ec2初期化設計"></a>
## 5. EC2設計

| 項目 | 設定 |
|---|---|
| スタック・タグ | CloudOpsLabStack、Project=aws-cloudops-lab、Environment=lab |
| OS・サイズ | AL2023 x86_64、t3.micro、T3 Standard、EC2基本監視。AMIはデプロイ側で公開SSMパラメータから解決 |
| 管理・EBS | キーペアなし、IMDSv2必須。/dev/xvda、gp3 10 GiB、暗号化、DeleteOnTermination=true |
| Apache | 127.0.0.1:80、/var/www/html/health.txtの本文OK |

UserDataでApache・SSM・CloudWatch Agentを初期設定し、IGW経路・Agent用IAM・ロググループの作成を先行させる。既存EC2はUserData更新だけでは再設定されない。[初期化の確認](deployment.md#verify)と[Agent設定の反映](operations.md#agent)は各手順書を参照する。

<a id="monitoring"></a><a id="6-cloudwatch監視設計"></a>
## 6. 監視・通知設計

| 指標 | 名前空間 / メトリクス名 | 次元 | 周期・統計 | ALARM条件 |
|---|---|---|---|---|
| CPU | AWS/EC2 / CPUUtilization | InstanceId | 300秒・Average | 80%以上が2/2期間 |
| メモリ | CWAgent / mem_used_percent | InstanceId | 60秒・Average | 80%以上が3/3期間 |
| ルートディスク | CWAgent / disk_used_percent | InstanceId、path=/、fstype=xfs | 60秒・Average | 80%以上が3/3期間 |

AgentはInstanceIdを付加し、`omit_hostname=true`・`drop_device=true`でhost・deviceを除外する。ディスクはルートFSだけを収集し、fstypeを`ROOT_FILESYSTEM_TYPE=xfs`と適用時に照合する。設定はローカルファイル（権限600）から読み、rootでログを収集する。

アラームは欠損を`MISSING`とし、ALARM遷移のみ同じSNSへ通知する。OK・欠損専用通知はない。Dashboardは同じMetric定義の3グラフ（80%基準線）と3アラーム状態を表示する。

| ローカルログ | CloudWatch Logsグループ |
|---|---|
| /var/log/httpd/access_log | /portfolio/apache/access |
| /var/log/httpd/error_log | /portfolio/apache/error |

両グループはストリーム名`{instance_id}`、保持7日、`RemovalPolicy.DESTROY`。グループ作成・保持設定はCDKで管理する。

<a id="notifications"></a><a id="7-sns通知設計"></a>
SNS Standardトピック・メール購読各1つをアラームと復旧フローで共用する。`NotificationEmail`は必須・デフォルトなし・NoEcho・メール形式検証付き。購読承認後に配信し、SNS受付とメール到着は別に確認する。復旧件名は`[CloudOps] Apache recovery OK`／`[CloudOps] Apache recovery FAILED`、本文には実行・Command ID、SSM結果、失敗箇所を含める。

<a id="ssm"></a><a id="8-systems-manager復旧コマンド設計"></a>
## 7. 運用・障害復旧設計

Session Managerは調査、Run Commandは復旧に使う。専用文書`Portfolio-RecoverApache`にシェルを埋め込み、単一ステップ`recoverApache`で実行する。更新は`NewVersion`、実行は`$LATEST`。任意コマンド・対象ID・URLは受け付けず、設定やhealth.txtは修復しない。

復旧シェルは設定検証（5秒）→起動（20秒）→active確認（5秒）→HTTP 200／本文OKを検証する。HTTPは各3秒・最大3回・間隔2秒。[操作・失敗調査](operations.md#recovery)は運用手順を参照する。

<a id="workflow"></a><a id="9-step-functions障害復旧設計"></a>
Standard Workflowは外部入力を破棄して対象を固定し、Command ID・実行結果を保持する。SendCommandは二重送信防止のため再送せず、ID未取得時は`UNAVAILABLE`とする。

```mermaid
flowchart TD
    Start["人が開始 / Scheduler"] --> Init["InitializeRecovery<br/>対象固定・期限設定<br/>照会回数0"]
    Init --> Send["SendCommand<br/>復旧文書を送信<br/>Command ID保存"]
    Send --> Gate{"CanPollAgain<br/>24回未満・期限内か"}
    Send -->|"APIエラー・時間超過"| NG["NotifyFailure / SNS"]
    Gate -->|"上限・期限到達"| NG
    Gate -->|"継続可能"| Wait["WaitForCommand / 5秒"]
    Wait --> Deadline{"待機後も期限内か"}
    Deadline -->|"いいえ"| NG
    Deadline -->|"はい"| Get["回数加算 → GetCommandInvocation"]
    Get -->|"結果未反映"| Gate
    Get -->|"その他のAPI失敗"| NG
    Get --> Result{"CommandCompleted<br/>Status と ResponseCode"}
    Result -->|"処理中"| Gate
    Result -->|"Success かつ 0"| OK["NotifySuccess / SNS"]
    Result -->|"失敗・未知・非ゼロ終了"| NG
    OK -->|"通知受付"| Done["RecoverySucceeded"]
    OK -->|"有限リトライ後も失敗"| NG
    NG -->|"通知受付"| Fail["RecoveryFailed"]
    NG -->|"有限リトライ後も失敗"| NotifyFail["FailureNotificationFailed"]
```

| 判定・上限 | 仕様 |
|---|---|
| 成功 | 文書内のactive・HTTP 200／OK確認後、GetCommandInvocationがStatus=SuccessかつResponseCode=0で成功通知 |
| 再照会 | Pending・InProgress・Delayed・Cancelling、またはSsm.InvocationDoesNotExistExceptionのみ。5秒待機・最大24回、180秒の期限を待機前後で判定 |
| 失敗 | Cancelled・TimedOut・Failed・未知状態・非ゼロ終了、その他のAPIエラー、Taskタイムアウト、回数・期限超過は失敗通知へ |
| タイムアウト | SSM配信待ち60秒、文書実行45秒、各API Task 10秒、ワークフロー全体5分 |
| SNS再試行 | 初回＋最大2回（待ち2秒・4秒）。成功通知失敗時も失敗通知を試み、通知失敗も履歴に残してFail |

<a id="parameters"></a><a id="11-パラメータ入出力"></a>
### Schedulerによる起動

既存ワークフローを対象に、入力`{}`、GroupName=default、FlexibleTimeWindow=OFF、再試行0回で開始する。Scheduleは常設し、障害の有無によらず実行する。起動APIの失敗はフロー内SNSの対象外。

| CDK context | 設定 |
|---|---|
| recoveryScheduleEnabled | boolean／文字列のtrueだけENABLED、未指定・その他はDISABLED |
| recoveryScheduleExpression | 既定cron(0 9 * * ? *)、Asia/Tokyo。空でない文字列で上書き可能 |

通知先を含む入力の指定とOutputsは[構築手順](deployment.md#deploy)・[動作確認](deployment.md#verify)を参照する。

<a id="iam"></a><a id="10-iamセキュリティ設計"></a>
## 8. IAM・セキュリティ設計

| 主体 | 信頼先・権限の範囲 |
|---|---|
| EC2ロール | ec2.amazonaws.com。専用ポリシーでSSM通信・文書取得・結果報告。メトリクス送信はCWAgent名前空間、ログ書き込みは2グループ配下に限定。Parameter Store読み取り・ロググループ作成・保持変更は許可しない |
| Step Functionsロール | states.amazonaws.com＋自アカウントのSourceAccount。SendCommandは対象EC2・専用文書、Publishは対象SNSのみ。GetCommandInvocationはResource=*。PassRole・任意文書の実行は許可しない |
| Schedulerロール | scheduler.amazonaws.com。SourceAccountは自アカウント参照、SourceArnは同じリージョン・アカウントのschedule-group/default。既存stateMachineArnへのstates:StartExecutionのみ |
| SNSポリシー | CloudWatchのPublishを自アカウント・3アラームARNに限定 |

`Resource=*`はGetCommandInvocationや一部SSM通信APIがリソース単位制御に非対応のため必要。EC2のSSM管理API群にもAgent互換性のため広い許可が残る。AWS管理ポリシーは使わず、AMIパラメータ解決はデプロイ側で行う。運用者の権限はノードロールと別管理とする。

NoEchoは購読情報・通知本文まで隠さない。公開証跡ではアカウント・ARN・ホスト／セッション識別子・実IP・メール・認証情報をマスクし、結果と時刻を残す。

<a id="cost"></a><a id="13-コスト設計"></a>
## 9. コスト設計・制約事項

単一EC2・10 GiBのEBS、カスタムメトリクス2系列、アラーム3つ、Dashboard 1つ、ロググループ2つに絞る。T3 StandardでCPUクレジット超過課金を避け、Schedulerは既定無効とする。EC2・IPv4・EBS・CloudWatchの使用量と、Step Functions・SNS・Schedulerの実行回数から費用を見積もる。

<a id="limits"></a><a id="14-実装と検証の境界"></a>
- 単一EC2・単一AZのため可用性保証は対象外。EC2・OS・AZ・SSM経路の障害や設定破損は人が切り分ける。
- 全体ハードタイムアウト・手動停止・SNS障害時のメールは保証しない。打ち切り後もSSM処理が続く可能性があり、再実行前に履歴と実機を確認する。CancelCommandや同時実行ロックは設けていない。
- EC2停止中もEBS等の費用は残り、ログ保持7日でリソースは削除されない。[削除時](deployment.md#cleanup)はアプリ資源と別スタックCDKToolkitを区別する。

実機で確認した範囲と未検証事項は[試験結果](test-results.md#scope)に集約する。
