# 設計書

[README](../README.md) / [構築・削除](deployment.md) / [運用手順](operations.md) / [実機試験](test-results.md)

現行CDKの構成、設定値、設計判断をまとめる。実機で確認した結果は[試験結果](test-results.md)に記載する。

## 目次

[目的・要件](#requirements) · [構成図](#architecture) · [技術選定](#decisions) · [ネットワーク](#network) · [EC2](#ec2) · [監視](#monitoring) · [通知](#notifications) · [SSM](#ssm) · [復旧フロー](#workflow) · [IAM・セキュリティ](#iam) · [パラメータ](#parameters) · [コスト](#cost) · [制約](#limits)

<a id="requirements"></a>
## 1. システムの目的・要件

EC2上のApacheを意図的に停止させ、調査、復旧、正常性確認、通知までの運用を再現する。構築者兼運用者1名の学習環境とし、インフラと繰り返す復旧操作をCDK・シェル・ワークフローで管理する。

| 機能要件 | 実装 |
|---|---|
| サーバー基盤 | 東京の1 AZ、VPC、パブリックサブネット1つ、IGW、EC2 1台、暗号化EBS |
| 管理経路 | 受信ポートを開けず、SSMのSession Managerで接続、Run Commandでコマンド実行 |
| 資源監視 | CPU・メモリ・ルートディスク使用率の80%以上の継続超過を検知 |
| ログ・表示 | Apacheの2ログをCloudWatch Logsへ転送、7日保持。Dashboardに3指標とアラーム状態を表示 |
| 復旧制御 | 手動開始したStandard Workflowが起動・正常性確認を実行し、コマンド完了を照会して成否を通知 |
| 任意の定期起動 | 同じワークフローをSchedulerから開始。Scheduleは常設、既定はDISABLED |

非機能要件は、SSH不要の管理、IMDSv2、用途別IAM、処理時間と待機回数の上限、IaCによる再現性、必要なリソースだけを使う構成とする。外部Web公開・高可用性・SLA・業務データの永続保存は対象外。復旧対象はApache停止であり、EC2・OS・AZ・SSM経路の障害や設定破損は人が切り分ける。

<a id="architecture"></a>
## 2. AWSアーキテクチャ構成図

![AWSサービスの配置と接続](architecture.png)

[編集用draw.io](architecture.drawio) / [表示用PNG](architecture.png)

AWS Cloud、東京リージョン、VPC、AZ、サブネットを分け、CloudWatch・SSM・Step Functions等はVPC外に配置する。灰色矢印はネットワーク、青・青緑は監視データ、緑はAPI呼び出し、橙はSNS通知を表す。矢印なしの線はルートEBSのアタッチで、EBS自体にサブネット内のIPを割り当てる構成ではない。SSMの通信はEC2側Agentが開始し、コマンドの実行方向とネットワーク接続開始の方向を区別する。CPUの矢印はEC2サービス側の標準メトリクス配信を含む論理的なデータの流れである。

構成図には[AWS公式アイコン](https://aws.amazon.com/architecture/icons/)を使用し、draw.ioで編集できる。監視・通知の順序は[運用フロー](operations.md#monitoring-flow)、成功・失敗判定は[復旧フロー](#workflow)に示す。

<a id="decisions"></a>
## 3. 技術選定とトレードオフ

| 選定 | この構成で得られる点 | 制約・代償 |
|---|---|---|
| パブリックサブネット＋IGW | パッケージ配布先とAWS公開エンドポイントへの発信を確保し、NAT Gatewayを省ける | パブリックIPv4が必要。送信先はTCP 443の全IPv4で、ドメイン単位には限定していない |
| SSMによる管理 | SSH鍵・受信ルールを用意せず、接続とコマンド実行を管理できる | SSM Agent・IAM・HTTPS経路が正常であることに依存 |
| EC2標準CPU＋Agent | CPUを重複収集せず、OS内でしか取れないメモリ・ディスクを追加できる | CPUは5分周期。Agent設定とアラーム次元を完全に合わせる必要がある |
| Step Functions StandardのAWS SDK統合 | Lambdaなしで待機・照会・分岐と履歴を定義できる | 状態遷移に課金。全体停止時のメール保証や重複起動防止は別途必要 |
| 復旧専用SSM文書 | 対象・操作を固定し、設定検証とHTTP確認を同じ手順で行える | 設定ファイルやhealth.txtの修復には対応しない |
| 単一AZ・t3.micro・T3 Standard | 小規模に障害対応を検証し、CPUクレジット超過課金を避ける | ホスト・AZ障害時の継続稼働はなく、クレジット不足時にCPU性能が制限される |

<a id="network"></a>
## 4. ネットワーク設計

| 項目 | 設定 |
|---|---|
| リージョン・AZ | ap-northeast-1、maxAzs=1。特定AZ名は固定しない |
| VPC | 10.0.0.0/16、DNSサポート・DNSホスト名有効 |
| サブネット | PUBLIC 1つ、10.0.1.0/24、パブリックIPv4自動割当 |
| 経路 | 同一VPC宛local、0.0.0.0/0 → Internet Gateway |
| EC2用SG | インバウンドなし、アウトバウンドTCP 443 → 0.0.0.0/0。VPC標準DNSを使用 |
| その他 | デフォルトNACL。NAT Gateway・VPC Endpointなし |

既定SGはEC2に使用しない。`restrictDefaultSecurityGroup=false`として、既定SGを変更するためのカスタムリソースを作らない。EC2用SGの受信制限とは別の設定である。

<a id="ec2"></a>
## 5. EC2・初期化設計

| 項目 | 設定 |
|---|---|
| スタック・タグ | CloudOpsLabStack、Project=aws-cloudops-lab、Environment=lab |
| OS・サイズ | Amazon Linux 2023 x86_64、t3.micro、T3 Standard、EC2基本監視 |
| AMI | AL2023の公開SSMパラメータをデプロイ側で解決。AMI IDは固定しない |
| 管理・メタデータ | キーペアなし、IMDSv2必須（CDKがLaunch Templateを生成） |
| ルートEBS | /dev/xvda、gp3 10 GiB、暗号化、DeleteOnTermination=true |
| Apache | 127.0.0.1:80待受、/var/www/html/health.txtの本文はOK |

UserDataは`set -euo pipefail`で、httpd導入 → AWS CLI・SSM Agent確認 → SSM有効化 → Apache設定・起動 → localhostのHTTP確認 → CloudWatch Agent導入・設定の順に実行する。EC2の作成はIGW経路、Agent用IAM、ロググループに依存させる。

Agentはrootでログを読み、設定を`/opt/aws/amazon-cloudwatch-agent/etc/portfolio.json`へ権限600で保存する。`fetch-config -m ec2 -s -c file:...`で適用し、自動起動を有効化する。UserData変更だけでは既存EC2へ再適用されないため、[既存EC2への反映手順](operations.md#agent)で同じ設定を適用する。CloudFormation完了後もcloud-initの完了とHTTPを別に確認する。

<a id="monitoring"></a>
## 6. CloudWatch監視設計

| 指標 | 名前空間 / メトリクス名 | 次元（完全一致） | 周期・統計 | ALARM条件 |
|---|---|---|---|---|
| CPU | AWS/EC2 / CPUUtilization | InstanceId | 300秒・Average | 80%以上が2/2期間 |
| メモリ | CWAgent / mem_used_percent | InstanceId | 60秒・Average | 80%以上が3/3期間 |
| ルートディスク | CWAgent / disk_used_percent | InstanceId、path=/、fstype=xfs | 60秒・Average | 80%以上が3/3期間 |

Agentは`append_dimensions`に`${aws:InstanceId}`だけを指定し、`omit_hostname=true`、diskは`resources=["/"]`・`drop_device=true`とする。CPU・全マウント・集約系列は追加収集しない。fstypeは実機から付加されるため、適用スクリプトで`findmnt`と`ROOT_FILESYSTEM_TYPE=xfs`を照合する。

全アラームは欠損を`MISSING`として扱い、ALARM遷移のみ同じSNSへ通知する。データ欠損はCPU等の異常値やApache停止と同じ意味にしない。OK通知・欠損専用通知は設定しない。CPUの2期間は5分平均2点であり、停止の検知時間を保証する設定ではない。

Dashboardはアラームと同じMetricオブジェクトで、3グラフ（0〜100%、80%基準線）と3アラーム状態を表示する。

| ローカルログ | 転送先グループ | ストリーム・保持 |
|---|---|---|
| /var/log/httpd/access_log | /portfolio/apache/access | {instance_id}、7日 |
| /var/log/httpd/error_log | /portfolio/apache/error | {instance_id}、7日 |

ロググループの作成・保持はCDKで管理し、Agentには任せない。両グループは`RemovalPolicy.DESTROY`。7日はApacheログイベントの保存期間であり、グループの削除期限やメトリクス・Step Functions履歴の保持期間ではない。

<a id="notifications"></a>
## 7. SNS通知設計

SNS Standardトピック1つとメール購読1つを作る。通知先は`NotificationEmail`（デフォルトなし、NoEcho、メール形式検証）で受け取る。購読確認メールの承認後に配信する。CloudWatchと復旧フローで同じ宛先を使う。

| 通知 | 発生条件 |
|---|---|
| 資源アラーム | 3アラームのALARM遷移 |
| 復旧成功 | SSM成功・終了コード0の後、件名`[CloudOps] Apache recovery OK` |
| 復旧失敗 | コマンド失敗、通常のAPIエラー・Taskタイムアウト、照会上限・処理期限到達等。件名`[CloudOps] Apache recovery FAILED` |

復旧通知本文は実行ARN、対象ID、Command ID、照会回数、SSM状態・出力、失敗段階・エラーを含むJSON。SNS Publish受付とメール受信完了は別に確認する。NoEchoはパラメータの表示抑制であり、SNS購読情報や通知本文まで匿名化する機能ではない。

<a id="ssm"></a>
## 8. Systems Manager・復旧コマンド設計

Session Managerは調査と障害試験、Run Commandは復旧操作に使用する。運用者用IAM主体はこのスタックで新設しない。

`Portfolio-RecoverApache`はCommand文書、schemaVersion 2.2、`aws:runShellScript`の単一ステップ`recoverApache`。シェルを文書へ埋め込み、更新は`NewVersion`、実行は`$LATEST`を指定する。任意コマンド・対象ID・URLを引数に取らない。

| 順序 | 実行内容 | 上限・判定 |
|---|---|---|
| 1 | apachectl configtest | 5秒。失敗時は起動しない |
| 2 | systemctl start httpd | 20秒。稼働中でも停止・再起動はしない |
| 3 | systemctl is-active --quiet httpd | 5秒 |
| 4 | curlで127.0.0.1/health.txtを要求 | HTTP 200かつ本文OK。各3秒、最大3回、間隔2秒 |
| 文書全体 | set -euo pipefail | 45秒。途中の失敗も非ゼロ終了 |

設定やhealth.txtは書き換えない。T01の証跡は運用者による手動Run Command、T03はこの専用文書をワークフローが実行した記録として区別する。

<a id="workflow"></a>
## 9. Step Functions・障害復旧設計

Standard WorkflowをAWS SDK統合で定義する。初期化だけJSONataで3分後の期限を計算し、その後の制御はJSONPathを使う。入力を破棄し、対象EC2・文書・通知先をCDKの固定値にする。手動開始またはSchedulerから空入力`{}`で実行する。照会回数は0から始め、Command ID未取得時は`UNAVAILABLE`として通知に残す。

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

図の「結果未反映」は`Ssm.InvocationDoesNotExistException`だけ。「処理中」はPending・InProgress・Delayed・Cancelling。SuccessでもResponseCodeが0以外なら失敗とし、Cancelled・TimedOut・Failed・未知の状態も失敗へ進む。

| 制御 | 設定・理由 |
|---|---|
| SendCommand | 配信待ちTimeoutSeconds=60、Task上限10秒。応答不明時の二重送信を避けて自動再送しない |
| GetCommandInvocation | Command ID・対象ID・PluginName=recoverApacheで照会。未反映も回数に含め、結果とCommand IDを保持 |
| ポーリング | 毎回5秒待ち、最大24回。180秒の処理期限を待機前後で確認。実行中のAPIは最大10秒で戻る |
| SNS | Task上限10秒。初回＋最大2回リトライ、待ち2秒・4秒。成功通知に失敗した場合も失敗通知を試す |
| 全体 | 上限5分。通常の期限到達後に通知する余裕を残す |

成功条件はSSM文書内の設定・プロセス・HTTP確認と、ワークフローの実行結果確認を組み合わせる。SendCommand受付だけでは成功にならない。通知失敗もFailとし、復旧失敗と通知失敗を履歴で見分ける。

全体ハードタイムアウト、手動停止、SNS自体の障害ではフロー内メールを保証できない。外部から実行状態を通知するルールはない。打ち切り後もSSMコマンドが続く可能性があるため、再実行前に履歴と実機を確認する。CancelCommand権限や同時実行ロックは設けていない。

### Schedulerによる起動

`aws-scheduler.CfnSchedule`を常に1つ作り、既存のstateMachineArnを直接参照する。GroupNameは`default`、入力は文字列`{}`、FlexibleTimeWindowはOFF、MaximumRetryAttemptsは0。タイムゾーンはAsia/Tokyo、既定式は`cron(0 9 * * ? *)`。

`recoveryScheduleEnabled`がboolean trueまたは文字列trueのときだけENABLED。それ以外はDISABLED。`recoveryScheduleExpression`は空でない文字列のみ受け付け、式の有効性はAWS側でも検証される。障害判定をせず正常時も起動する。開始APIの失敗はワークフロー内SNSの対象外。専用Group・DLQ・Lambda・イベントルールは追加しない。

<a id="iam"></a>
## 10. IAM・セキュリティ設計

| 主体 | 許可・信頼条件 |
|---|---|
| EC2ロール | ec2.amazonaws.comを信頼。下記ManagedNodeCoreとAgent用2ポリシー。AWS管理ポリシーは付けない |
| Step Functions実行ロール | states.amazonaws.com、自アカウントのSourceAccount。SendCommandは対象EC2 ARNと専用文書ARN、Publishは対象TopicArn。GetCommandInvocationはリソース単位制御に非対応のためResource=* |
| Scheduler実行ロール | scheduler.amazonaws.com。aws:SourceAccountはCDKのアカウント参照、aws:SourceArnは実際に使う同一アカウント・リージョンのschedule-group/default。対象stateMachineArnへのstates:StartExecutionのみ |
| SNSトピックポリシー | CloudWatchからのPublishを自アカウントと3アラームARNに限定 |
| 運用者 | 対象EC2へのSession Manager、Run Command、対象ワークフローの実行・履歴確認、CloudWatch閲覧等を用途に応じ別途用意。ノードロールとは分離 |

EC2のManagedNodeCoreはSSM Agent互換性を維持するため、以下をResource=*で許可する。

- `ssm:` DescribeAssociation、GetDeployablePatchSnapshotForInstance、GetDocument、DescribeDocument、GetManifest、ListAssociations、ListInstanceAssociations、PutInventory、PutComplianceItems、PutConfigurePackageResult、UpdateAssociationStatus、UpdateInstanceAssociationStatus、UpdateInstanceInformation。
- `ssmmessages:` CreateControlChannel、CreateDataChannel、OpenControlChannel、OpenDataChannel。
- `ec2messages:` AcknowledgeMessage、DeleteMessage、FailMessage、GetEndpoint、GetMessages、SendReply。

SSMの管理APIにもResource=*が残るため、すべての権限を個別リソースに絞った設計ではない。Parameter StoreのGetParameter・GetParameters・GetParametersByPathは付与しない。UserDataとAgentはローカル設定を使い、AMIパラメータはデプロイ側が解決する。外部Association等を追加する場合は依存を再確認する。

AgentのPutMetricDataはResource=*かつ名前空間CWAgent限定。CreateLogStream・PutLogEventsは2ロググループ配下に限定し、グループ作成・保持変更は許可しない。復旧ロールにPassRole、任意AWS-RunShellScript、停止専用文書への権限は付与しない。

公開証跡はHTTP結果・Status・ResponseCode・時刻・しきい値を残し、アカウントID、ARN内のID、実IP、InstanceId、セッションID、内部ホスト名、メールアドレス、認証情報を不透明な単色で隠す。URL・画面右上・メール本文も対象とする。

<a id="parameters"></a>
## 11. パラメータ・入出力

| 区分 | 名前 | 値・用途 |
|---|---|---|
| CloudFormation入力 | NotificationEmail | 必須String、NoEcho、デフォルトなし、メール形式のAllowedPattern |
| CDK context | recoveryScheduleEnabled | 未指定は無効。trueだけ定期起動を有効化 |
| CDK context | recoveryScheduleExpression | 既定cron(0 9 * * ? *)、Asia/Tokyo |
| ソース定数 | ROOT_FILESYSTEM_TYPE | xfs。アラーム次元と適用時チェックで共用 |
| ソース設定 | しきい値80、収集間隔、ログ設定 | CDKとassets/cloudwatch-agent.jsonで管理。任意のcontext上書き項目ではない |
| 自動AMI入力 | AL2023の公開SSMパラメータ | CDKが生成するAMI参照。通知先と違い利用者の独自パラメータではない |
| Outputs | InstanceId、TopicArn、DashboardName、StateMachineArn、RecoveryDocumentName | 接続先・確認画面・復旧対象の特定 |

## 12. 実装ファイルの対応

| ファイル | 責務 |
|---|---|
| [bin/aws-cloudops-portfolio.ts](../bin/aws-cloudops-portfolio.ts) | App・スタック・リージョン |
| [lib/aws-cloudops-portfolio-stack.ts](../lib/aws-cloudops-portfolio-stack.ts) | 基盤・IAM・監視・SNS・Scheduler |
| [lib/apache-recovery.ts](../lib/apache-recovery.ts) | SSM文書・復旧状態遷移 |
| [lib/monitoring-config.ts](../lib/monitoring-config.ts)・[Agent設定](../assets/cloudwatch-agent.json) | 新規／既存EC2で共用する監視設定 |
| [復旧シェル](../assets/recover-apache.sh) | Apacheの起動・正常性確認 |
| [生成スクリプト](../scripts/render-agent-setup.ts) | 既存EC2向けAgent設定反映用スクリプトの出力 |
| [test/](../test/) | テンプレート・分岐・照会上限・模擬コマンドの検証 |

<a id="cost"></a>
## 13. コスト設計

EC2は1台、EBSは10 GiB、カスタムメトリクスはメモリ・ディスクの2系列、アラーム3つ、Dashboard 1つ、ロググループ2つに絞る。NAT Gateway・ALB・RDS・Lambdaを作らず、T3 Standardを選択する。Schedulerは既定無効とする。

費用の確認単位は、EC2稼働時間、パブリックIPv4使用時間、EBS保持量・期間、CloudWatchの系列・アラーム・Dashboard・ログ取り込み／保存、Step Functions状態遷移、SNS配信、Scheduler呼び出し。無料枠を前提に総額を断定しない。[AWS Pricing Calculator](https://calculator.aws/)でリージョン・稼働時間・実際の利用量から見積もる。

EC2停止中もEBS等は残る。ログ保持7日でリソースは消えない。検証終了後は[削除手順](deployment.md#cleanup)でアプリ資源と別スタックCDKToolkitを区別して確認する。

<a id="limits"></a>
## 14. 実装と検証の境界

HTTP死活監視と、ALARM起点のEventBridgeルールは実装していない。人による開始後の復旧処理を自動化した構成であり、障害検知からの完全自動復旧ではない。

実機試験は2026年12月5日のT01〜T03（各1回）。確認済みの範囲は[試験結果](test-results.md#scope)に記載する。IAM見直し後の実機回帰は未実施で、確認項目は[動作確認手順](operations.md#regression)にまとめる。
