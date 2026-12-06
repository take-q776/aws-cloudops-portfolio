# 詳細設計書｜CDK実装・障害試験仕様
設計版 1.5 ｜ 個人AWSアカウントの東京リージョン ｜ 値は初期設計値

## 現在の実装範囲
基盤、CPU／メモリ／ルートディスクの3アラーム、SNSトピックとメール購読、アクセス／エラーログの2グループ、Dashboard、復旧専用SSM文書と手動・定期起動で共用するStep Functions Standardと既定無効のSchedulerを実装する。HTTP死活監視、停止専用SSM文書、アラーム起点のEventBridgeルールは未実装の将来計画。2026年12月5日にT01（Run Command手動復旧）、T02（CPUしきい値0.5%の通知試験）、T03（Step Functions手動起動による復旧）を各1回分確認した。CPUメトリクス表示とCPU通知は確認済みだが、メモリ・ディスクの実系列／通知、ApacheログのCloudWatch到着・7日保持、Scheduler定期起動、復旧失敗・タイムアウト通知は未確認。今回のIAM変更後の実機回帰は未実施。実績と計測区間は[試験結果](test-results.md)に記録する。

## 1　スタックとネットワーク
| 項目 | CDK TypeScriptでの設定 |
|---|---|
| スタック | CloudOpsLabStack。env.region は ap-northeast-1 に固定。Project=aws-cloudops-lab、Environment=lab を付与 |
| VPC | ec2.Vpc、10.0.0.0/16、maxAzs: 1、natGateways: 0。subnetConfiguration はPUBLIC・cidrMask: 24 の1項目。DNSサポート・DNSホスト名有効 |
| サブネット | PUBLICサブネットのL1リソース（ec2.CfnSubnet）のcidrBlockを10.0.1.0/24に明示設定する。synthでサブネットが1個であること、CIDRと関連ルートを確認 |
| 経路 | 同一VPC宛はlocal、0.0.0.0/0はIGW。デフォルトNACLを使用 |
| SG | allowAllOutbound: false。受信ルールなし。送信TCP 443を0.0.0.0/0へ。VPC標準DNSを利用。OS・Agentの取得先はHTTPSを使用 |
| EC2 | t3.micro、AL2023標準x86_64、パブリックIPv4自動割当、キーペアなし、IMDSv2必須。T3クレジットStandard。使用したAMI IDを試験記録へ |
| ディスク | ルートEBS gp3 10 GiB、暗号化、DeleteOnTermination=true。カスタムAMI・スナップショットは作らない |
| 入出力 | 通知先メールはNotificationEmail（String、NoEcho=true、デフォルトなし、メール形式のAllowedPattern）で受け取る。OutputsはInstanceId、TopicArn、DashboardName、StateMachineArn、RecoveryDocumentName。autoRecoveryは現時点で実装しない |

## 2　初期化と死活判定
User Dataはエラーで終了する設定にし、以下の順で実行する。初期化失敗時はSSMから /var/log/cloud-init-output.log を確認する。

1. dnfでhttpdを導入。標準AMIのaws CLI、amazon-ssm-agentを確認し、SSM Agentを有効・起動。
2. httpd.confの既存Listen 80をListen 127.0.0.1:80へ置換。DocumentRootにhealth.txtを作り、本文を1行のOKとする。apachectl configtest成功後にsystemctl enable --now httpd。
3. curlでlocalhostのhealth.txtが正常応答し、本文がOKであることを確認する。
4. lib/monitoring-config.ts のrenderAgentSetupで生成した共通スクリプトをUserDataに埋め込む。findmntでルートFSがROOT_FILESYSTEM_TYPE（xfs）と一致することを確認し、不一致なら明示的に失敗させる。dnfでamazon-cloudwatch-agentを導入し、assets/cloudwatch-agent.jsonを /opt/aws/amazon-cloudwatch-agent/etc/portfolio.json に配置（600）、fetch-config -m ec2 -sで適用・起動しsystemctl enableで自動起動を有効にする。AgentはApacheのログを読めるrootで動作する。
5. EC2作成はAgent用IAMポリシー、2ロググループ、IGW経路に依存させる。既存EC2への反映は[監視運用手順](monitoring-operations.md)に従う。UserData変更だけでは既存EC2に設定は再適用されない。

### 将来計画：HTTP死活判定（以下は未実装）
共通のローカル検証スクリプトを配置する。HTTPコードが200かつ本文がOKのときのみ終了0。監視と復旧の両方が同じスクリプトを呼ぶ。

```bash
#!/bin/bash
# /usr/local/bin/check-apache
set -eu
body=$(mktemp)
trap 'rm -f "$body"' EXIT
code=$(curl -sS --max-time 3 -o "$body" -w '%{http_code}' http://127.0.0.1/health.txt)
test "$code" = 200 && test "$(cat "$body")" = OK
```

続いてsystemdのoneshotサービスとtimer（OnBootSec=60s、OnUnitActiveSec=60s、AccuracySec=1s）を登録する。サービスはIMDSv2トークンでInstanceIdを取得し、check-apacheの終了0を値1、それ以外を値0へ変換。AWS CLIで毎回値を送る。InstanceId取得・メトリクス送信失敗はjournalに記録しサービスを異常終了させる。送信経路の失敗をHTTP障害の0として扱わない。

```bash
aws cloudwatch put-metric-data --region ap-northeast-1 \
  --namespace Portfolio/Health --metric-name HttpHealthy \
  --dimensions "InstanceId=$instance_id" --unit Count --value "$healthy"
```

## 3　メトリクスとアラーム
| 指標 | 名前空間・次元 | 周期・統計 | ALARM条件 |
|---|---|---|---|
| CPUUtilization | AWS/EC2、InstanceId | 300秒・Average | 80%以上が2/2期間 |
| mem_used_percent | CWAgent、InstanceId | 60秒・Average | 80%以上が3/3期間 |
| disk_used_percent | CWAgent、InstanceId、path=/、fstype（実機値） | 60秒・Average | 80%以上が3/3期間 |
| HttpHealthy（将来計画） | Portfolio/Health、InstanceId | 60秒・Minimum | 1未満が2/2期間 |

CloudWatch Agentはmetrics.append_dimensionsにInstanceId=${aws:InstanceId}のみを指定。metrics_collected.memはmeasurement=["used_percent"]、diskはmeasurement=["used_percent"]、resources=["/"]、drop_device=true。両者の収集間隔は60秒。agent.omit_hostname=trueでhost次元も除外する。メモリはInstanceIdだけ、ディスクはInstanceId・path=/・fstype=xfsの完全一致で参照する。fstypeは実際のFSからAgentが付加するため、設定適用スクリプトで実機のfindmnt結果とROOT_FILESYSTEM_TYPEを照合する。不一致の場合はこの定数を実機値に修正し、build・synthとスクリプト再生成の後にアラームとAgent設定を反映する。CPU・全マウント・集約系列の追加収集はしない。

現在の3アラームすべてtreatMissingData=MISSING、ALARMアクションは同一SNS Standardトピック。購読者は確認メールのリンクで承認する。データがすべて欠損した場合は評価窓の経過後にINSUFFICIENT_DATAとなり得る。停止・撤去中の欠損で復旧を開始しない。しきい値は検証の初期値で、継続超過を条件に一時スパイクを除く。


### ログ設計と受入確認
CDKでロググループ /portfolio/apache/access と /portfolio/apache/error を作成し、retention=logs.RetentionDays.ONE_WEEK、removalPolicy=DESTROYを指定する。CloudWatch Agentのlogs.logs_collected.files.collect_listで /var/log/httpd/access_log と /var/log/httpd/error_log をそれぞれのグループに転送し、ストリーム名は {instance_id} とする。EC2ロールには対象グループ配下へのlogs:CreateLogStreamとlogs:PutLogEventsを付与する。グループ作成・保持設定はCDK側で行い、Agentにはretention_in_daysを設定しない。curlでアクセスを発生させ、Apacheの起動メッセージと合わせて両グループへの到着を確認する。両グループとも保持期間7日、削除時はDESTROYとする。7日は転送したApacheログの設定で、メトリクスやStep Functionsの実行履歴は対象外。撤去前に試験証跡を保存する。

### Dashboard
CloudWatch Dashboardを1つ作成し、CPU・メモリ・ルートディスクの3グラフ（0〜100%、80%の基準線）と3アラームの状態を表示する。アラームと同じMetricオブジェクトを使用し、CPUは300秒、メモリ・ディスクは60秒、すべてAverageとする。追加の検索・集約系列、ログクエリ、カスタムウィジェット用Lambdaは作成しない。

## 4　SSM文書・IAM
復旧専用のPortfolio-RecoverApacheをssm.CfnDocumentで作成する。Command文書、schemaVersion=2.2、aws:runShellScriptの1ステップrecoverApache。任意のコマンド文字列・URL・対象IDは引数に取らない。assets/recover-apache.shを文書内に埋め込み、既存EC2でも追加ファイルの配布なしで実行できる。更新はNewVersion、SendCommandは$LATESTを指定する。

| 操作順 | 処理と上限 |
|---|---|
| 設定検証 | timeout 5s apachectl configtest。失敗時は起動操作を行わない |
| 起動 | timeout 20s systemctl start httpd。稼働中のstartはサービスを停止しない |
| プロセス確認 | timeout 5s systemctl is-active --quiet httpd |
| HTTP確認 | curl --max-time 3で127.0.0.1/health.txtを要求。HTTP 200かつ本文OKを最大3回、間隔2秒で検証。全失敗はexit 1 |
| 文書全体 | timeoutSeconds=45。set -euo pipefailで途中のエラーも非ゼロ終了。設定・health.txtは修復や上書きをせず人へ戻す |

Portfolio-StopApacheは将来計画で作成しない。障害試験の停止は運用者がSession Managerで行い、ワークフローのロールには停止や任意シェル実行を許さない。

| 主体 | 権限境界 |
|---|---|
| EC2インスタンスロール | AmazonSSMManagedInstanceCoreは外し、同等のノード通信・結果報告・文書取得を維持した専用ポリシーからssm:GetParameter・GetParametersを除外。GetParametersByPathも付与しない。UserDataとAgentはローカル設定を使用し、AMIの公開SSMパラメータ解決はデプロイ側が行う。cloudwatch:PutMetricDataはResource=*・namespace=CWAgent限定。logs:CreateLogStreamとPutLogEventsは2グループ配下のみ。復旧処理のための追加AWS権限は不要 |
| Step Functions実行ロール | states.amazonaws.comが自アカウントから引受可能。ssm:SendCommandは復旧文書ARNと対象EC2 ARNだけ。ssm:GetCommandInvocationはリソースレベル制御非対応のためResource=*。sns:Publishは既存TopicArnだけ。iam:PassRole、停止文書、AWS-RunShellScriptへのSendCommandは付与しない |
| 運用者 | 対象ステートマシンへのStartExecution、DescribeExecution、GetExecutionHistoryと対象EC2へのSession Manager接続。障害試験はSession Managerから行う。運用者向けIAM主体は今回新規作成しない |
| SNSトピック | CloudWatchサービスからのPublishは自アカウント・3アラームARN限定。復旧のPublishは同一アカウントのStep Functions実行ロールに既存TopicArnへの権限を付与 |
| Scheduler専用ロール | scheduler.amazonaws.comを信頼し、aws:SourceAccountを自アカウント、aws:SourceArnを使用するdefault Schedule GroupのARN（CDKで生成）に限定。states:StartExecutionを既存復旧ステートマシンのstateMachineArnだけに許可。復旧実行ロールと分離し、SSM・SNS等の権限は付与しない |
| アラーム起点のEventBridge | 今回はイベントルール・対応ロールを追加しない |

## 5　Step Functionsの状態遷移
Standard、手動またはSchedulerから空のJSONオブジェクトで起動する。初期化で外部入力を破棄し、EC2・文書・SNS宛先をCDKの固定値にする。lib/apache-recovery.tsで定義し、Lambdaは使わない。

| 状態 | 処理と分岐 |
|---|---|
| InitializeRecovery | このPassだけJSONataを使用し、$fromMillis($millis()+180000)で3分後の期限を計算。実行ARN、対象ID、未取得Command ID、照会回数0、初期状態・エラーを設定 |
| SendCommand | AWS SDK ssm:sendCommand。InstanceIds=[対象ID]、DocumentName=復旧文書、TimeoutSeconds=60（配信待ち）。Command.CommandIdを$.commandに保存。APIエラー・States.Timeoutは失敗通知へ。発行結果不明時の二重送信を避けるため自動再送しない |
| CanPollAgain / WaitForCommand | 照会24回以上ならPollingLimitExceeded、3分の期限以降ならRecoveryDeadlineExceeded。それ以外は5秒待つ |
| CheckDeadlineAfterWait / IncrementPollCount | Wait後にも期限を再確認し、超過なら失敗通知。期限内なら回数をStates.MathAddで1増やす |
| GetCommandInvocation | AWS SDK ssm:getCommandInvocationにCommand ID、対象ID、PluginName=recoverApacheを渡す。$.invocationに応答を保存し、Command ID・回数を維持する。Ssm.InvocationDoesNotExistExceptionだけは反映待ちとして上限判定へ戻す。他のAPIエラー・States.Timeoutは失敗通知へ |
| CommandCompleted | Status=SuccessかつResponseCode=0だけを成功通知へ。Pending／InProgress／Delayed／Cancellingは上限判定へ戻す。Cancelled／TimedOut／Failed／未知の状態・非ゼロ終了は失敗通知へ |
| NotifySuccess | AWS SDK sns:publish、件名[CloudOps] Apache recovery OK。受理後Succeed。通知API失敗はリトライ後、失敗通知を試みてFail |
| NotifyFailure | AWS SDK sns:publish、件名[CloudOps] Apache recovery FAILED。受理後Fail。API失敗はリトライ後FailureNotificationFailedでFailとし、元の失敗と通知失敗の両方を履歴に保存 |

各API Taskの上限は10秒。SNSは初回に加え最大2回リトライ（待ち2秒・4秒）。通知本文は実行ARN・対象ID・Command ID（未取得ならUNAVAILABLE）・照会回数・最終SSM状態と出力・失敗段階・エラーを含むJSON。通知成功はSNS Publishの受付であり、メール受信完了とは区別する。

ワークフロー全体の上限は5分。通常の打ち切りは24回または3分で判定し、5分の前に失敗通知の時間を残す。期限到達中のAPI呼び出しは最大10秒、Waitは最大5秒で戻り、次の判定で打ち切る。API Taskのタイムアウト、SSMのTimedOut、照会上限、処理期限はすべてフロー内の失敗通知経路を通る。

全体の5分ハードタイムアウトや手動StopExecution、Step Functions／SNS自体の障害ではフロー内メールを保証できないため実行履歴で確認する。今回は実行状態を監視するEventBridgeルールと全体タイムアウト専用の外部通知は設けない。送信結果不明・打ち切り後も受理済みのSSMコマンドが継続する可能性がある。自動再送やCancelCommandは行わず、運用者がCommand IDと実機の状態を確認してから再実行する。

**将来のアラーム起点の自動起動**　HTTP死活監視と対応アラームを実装後に、対象ALARM遷移からEventBridgeで起動する案を検討する。今回のSchedulerによる定期起動とは別機能とし、アラーム起点のトリガーは作成しない。

### Schedulerによる定期起動
CloudOpsLabStack内でaws-cdk-lib/aws-schedulerのCfnScheduleを使用し、AWS::Scheduler::Scheduleを常に1件作成する。専用Schedule Group・DLQ・Lambda・イベントルールは追加しない。

| 項目 | 設定 |
|---|---|
| Target.Arn | recovery.stateMachine.stateMachineArn。既存ApacheRecoveryのStandard Workflowを直接参照する |
| Target.Input | 文字列の'{}'。手動実行と同じ入力 |
| Target.RoleArn | Scheduler専用IAMロールのARN |
| Target.RetryPolicy.MaximumRetryAttempts | 0。起動APIの再試行を行わない。既存ワークフロー内のSNSリトライは維持する |
| GroupName | default。信頼条件のSourceArnも同じ既定グループを参照する |
| FlexibleTimeWindow.Mode | OFF |
| ScheduleExpressionTimezone | Asia/Tokyo |
| ScheduleExpression | context recoveryScheduleExpression。未指定はcron(0 9 * * ? *)（毎日09:00 JST）。空文字・非文字列はsynth時にエラーとする |
| State | context recoveryScheduleEnabledがboolean trueまたは文字列trueのときだけENABLED。未指定・boolean false・文字列falseではDISABLED。無効時もScheduleとロールを作成する |

定期起動はApache障害の判定を行わず、指定時刻に同じ復旧処理を起動する。正常時も検証・成功通知が発生する。SchedulerがStartExecutionを呼び出すための権限と、ワークフローがSSM・SNSを呼び出すための権限は分離する。StartExecutionの呼び出し失敗はワークフロー内SNS通知の対象外となる。

## 6　構築と確認の順序
1. 依存関係を導入し、npm run build、npm run test -- --runInBand、npx cdk synthを実行する。3アラーム、2ロググループ（7日）、SNSとメール購読、Dashboard、Standard Workflowと復旧SSM文書、Schedulerを確認する。NAT・Lambda・EventBridgeイベントルールは追加しない。通常・有効化・false指定のsynthを別の出力先で生成し、ScheduleのStateがDISABLED／ENABLED／DISABLEDとなることを確認する。
2. 以降は将来のAWS環境での手順であり、今回未実施。対象アカウント・東京リージョンを確認し、差分・IAM・EC2の停止／置換の有無をレビューしてからデプロイする。NotificationEmailを指定しSNS購読を承認する。AMIの最新パラメータが変わるとEC2置換の可能性がある。
3. 新規EC2ではUserDataが設定する。既存EC2では[監視運用手順](monitoring-operations.md)に従い、同じスクリプトをSession Managerから適用する。
4. 3指標の値・時刻・次元、Dashboard、両ログの到着と保持期間を確認する。データがあるのにアラームが欠損なら、名前空間・次元・周期を突き合わせる。
5. [手動復旧手順](recovery-operations.md)に従い、T1〜T5・T8の現実装部分を実施する。HTTP死活アラーム・アラーム起点の自動起動の確認は将来に分ける。Schedulerのローカル確認はT10で行う。未実施欄は空欄のままにする。

## 7　試験仕様と記録
| 試験 | 操作 | 期待結果・取得する証跡 |
|---|---|---|
| T1 基盤 | リソース数とSGを確認。SSMからss -lntとcurl -fsS http://127.0.0.1/health.txtを実行 | 1台・1サブネット・受信0件、127.0.0.1:80のみでApache待受、本文OK・終了0 |
| T2 資源通知 | 実データ到着後、CPU・メモリ・ディスクのしきい値を1個ずつ一時的に実値未満に下げ、評価期間を待つ。その都度元に戻す | 各ALARM・SNS受信・OK復帰。復旧実行0件。設定変更試験である旨を明記 |
| T3 通常復旧 | Session Managerでsystemctl stop httpd。空入力でステートマシン起動 | Sendの後にWait／Getを通り、SSM SuccessかつResponseCode=0、HTTP 200/OK、成功メール、Succeed。HTTPアラームは未実装なので期待しない |
| T4 復旧失敗 | 基本版でhealth.txtを一時退避。手動で復旧開始 | ApacheがactiveでもHTTP確認が失敗し、SSM Failed・フローFail・失敗メール。ファイルを元に戻して再実行し成功 |
| T5 冪等性 | Apache正常時に復旧を2回実行 | どちらも成功、サービスが稼働したまま。停止文書の呼出しなし |
| T6 任意（将来計画） | ルールを有効にし、OK状態からStop文書を実行 | 手動起動0回、対象ALARMから起動してHTTP復帰。実行履歴で時刻を比較 |
| T7 撤去・再現（将来計画） | 証跡保存、npx cdk destroy。再deployしてT1とT3、最後に再destroy | アプリのスタック削除、対象EC2終了、EBS・アラーム・トピック・ルール消滅。再作成時は新規SNS購読の承認を確認 |
| T8 監視反映・可視化 | 既存EC2に生成スクリプトを適用。Agent状態、3系列・3アラーム、Dashboard、curl後のアクセスログと起動時エラーログを確認 | 既存Apache設定を変更せずAgentが稼働。2ロググループに到着し保持7日。データ欠損や想定外の次元がない |
| T9 上限・エラー分岐 | ローカルテストでPending・未反映の再照会、24回と期限の打ち切り、SSM各終端状態・非ゼロ終了、APIタイムアウトのCatch、通知の有限リトライを検証 | 成功以外は適切に待機または失敗通知へ。実機でのタイムアウト・通知確認は別途必要 |
| T10 Scheduler | 通常、recoveryScheduleEnabled=true、false、式の上書きでテンプレートを合成 | 各テンプレートにScheduleが1件。通常／falseはDISABLED、trueはENABLED。ARNは既存StateMachine、入力{}、JST、再試行0回、専用ロールの権限は対象のStartExecutionだけ |

記録欄は「試験ID／日時とタイムゾーン／停止時刻／ALARM遷移／メール受信／フロー開始／HTTP確認成功／OK遷移／期待値／実測／合否／証跡ファイル」とする。検知時間＝ALARM遷移−停止、復旧処理時間＝HTTP確認成功−フロー開始。未実施欄は空欄のままにする。撤去後も過去のメトリクス履歴は一定期間表示される。CDKToolkitはアプリと別管理のため、共用のbootstrapスタックは削除対象に含めない。

## IAM変更後の実機確認

今回のIAM変更はbuild・synth・ローカルテストで検証し、AWSへの適用・実機回帰は未実施。外部のSSM Association、Session Manager設定、実アカウント側の追加ポリシーは未確認。[IAM回帰手順](iam-regression.md)に従い、再接続・Run Command・各メトリクスとログ・通知を分けて確認する。

## 参照
- [CloudWatch Agentの設定](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Agent-Configuration-File-Details.html)
- [SSMコマンド結果・ステータス・結果反映](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_GetCommandInvocation.html)
- [Step Functions SDK統合と例外名](https://docs.aws.amazon.com/step-functions/latest/dg/supported-services-awssdk.html)
- [CloudWatchアラームからのイベント](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/cloudwatch-and-eventbridge.html)
