# AWS CloudOps ポートフォリオ

東京リージョン（`ap-northeast-1`）に、Apacheを稼働させるEC2の監視・通知・復旧をAWS CDKで構築した。Apacheを意図的に停止させ、**Run Commandでの手動復旧と、Step Functionsでの復旧後にHTTP 200へ戻ること**を確認した。CPUアラームからのSNSメール通知も、しきい値を一時変更して検証した。

## 作成目的

障害の検知、調査、復旧、正常性確認、通知という運用の流れを再現し、復旧手順を実行結果の確認まで含めてコード化する。転職用ポートフォリオとして、構成の選定理由と、試験で確認できた範囲を示す。

## 構成図

```mermaid
flowchart TD
    Operator["運用者"] -->|"手動開始"| SF["Step Functions Standard"]
    Scheduler["EventBridge Scheduler（初期状態は無効）"] -->|"定期起動"| SF
    SF -->|"コマンド送信・実行結果確認"| SSM["Systems Manager Run Command"]
    Operator -->|"手動復旧"| SSM
    Operator -->|"Session Managerで接続"| EC2
    subgraph Network["VPC・パブリックサブネット"]
        EC2["EC2・Amazon Linux 2023・Apache"]
    end
    SSM -->|"Apache起動・ローカルHTTP確認"| EC2
    EC2 -->|"CPU・メモリ・ディスク・Apacheログ"| CW["CloudWatch"]
    CW -->|"アラーム通知"| SNS["SNSメール通知"]
    SF -->|"復旧結果通知"| SNS
```

## 使用技術と選定理由

| 技術 | 役割と選定理由 |
|---|---|
| AWS CDK v2・TypeScript・CloudFormation | インフラと運用フローの定義をコードにまとめ、変更差分を確認してから適用する。 |
| VPC・EC2・Amazon Linux 2023・Apache | EC2 1台でWebサーバーの停止と復旧を再現する。 |
| CloudWatch・CloudWatch Agent・SNS | EC2標準のCPUメトリクスと、Agentが収集するメモリ・ディスクのメトリクスやApacheログを確認し、アラームと復旧結果をメールで通知する。 |
| Systems Manager | Session Managerで調査し、Run Commandで復旧コマンドを実行する。 |
| Step Functions Standard | 待機、結果確認、成否分岐、通知を定義し、実行履歴を確認できる。AWS SDK統合でSSMとSNSを直接呼び出す。 |
| EventBridge Scheduler | 復旧ワークフローを定時に起動するための構成。試験環境で意図せず動き続けることを避けるため、初期状態は無効にする。 |

## 監視と運用自動化の設計

- **監視**。CloudWatchでCPU・メモリ・ディスクを監視する。CPUアラームの設計値は、5分間の平均が2点とも80%以上。ApacheのアクセスログとエラーログはCloudWatch Logsで確認する。
- **復旧手順**。SSMドキュメントにApacheの設定チェック、サービス起動、`systemctl` による稼働確認、`/health.txt` のHTTP 200と本文 `OK` の確認をまとめた。
- **成功判定**。`SendCommand` の受付後、`Wait` と `Choice` で `GetCommandInvocation` を確認し、`Status=Success` かつ `ResponseCode=0` で成功通知へ進む。ポーリング回数と処理時間に上限を設け、失敗・タイムアウトの通知経路を実装した。
- **操作の比較**。手動復旧では人がRun Commandを実行し、結果とHTTP応答を確認する。ワークフローでは、人が開始した後のコマンド実行、正常性確認、成否判定、通知を自動化した。CloudWatchのアラームはSNSに通知し、復旧フローの起動は手動実行またはSchedulerが担う。

## 障害試験結果

2026年12月5日、東京リージョンでの試験記録（各1回分）。証跡は公開用に識別情報を不透明な単色でマスクし、試験結果の画素・実測値は変更していない。

| 試験 | 確認した結果 | 証跡 |
|---|---|---|
| T01 手動復旧 | Apacheは停止前の `active`・HTTP 200から、停止後に `inactive`・接続失敗（curlの表示は `000`）となった。Run Commandは終了コード0で成功し、Session Managerで再び `active`・HTTP 200を確認した。 | [停止前後](evidence/t01-apache-stopped.png)・[Run Command](evidence/t01-run-command-success.png)・[復旧後](evidence/t01-http-recovered.png) |
| T02 しきい値変更による通知試験 | 通常設定はCPUしきい値80%で状態は `OK`。試験用に0.5%へ下げると、5分平均の直近2点（約0.933%、約0.908%）が条件を満たした。SNSメールで13:54:36（日本時間）の `OK → ALARM` 遷移を確認した。 | [通常設定](evidence/t02-cpu-alarm-baseline.png)・[試験設定](evidence/t02-cpu-alarm-test-threshold.png)・[ALARM画面](evidence/t02-cloudwatch-alarm.png)・[通知メール](evidence/t02-alarm-email.png) |
| T03 復旧フロー | Apache停止・HTTP接続失敗を確認してStep Functionsを手動起動。SSMの実行結果は `Status=Success`、`ResponseCode=0`。標準出力に `active, HTTP 200, body OK` が記録され、成功通知を経て `RecoverySucceeded` に到達した。Session ManagerでもHTTP 200を確認し、同じ実行の成功メールを受信した。 | [停止](evidence/t03-apache-stopped.png)・[成功経路](evidence/t03-get-command-invocation-success.png)・[実行詳細・SSM結果](evidence/t03-step-functions-success.png)・[HTTP確認](evidence/t03-http-recovered.png)・[成功メール](evidence/t03-recovery-email.png) |

### ログから確認できる所要時間

| 試験 | 時間 | 計測区間と根拠 |
|---|---:|---|
| T01 手動復旧 | **約3分5秒** | Apacheの停止からサービス起動完了までの概算。復旧後のjournalにある `Stopped`（05:39:56）と、Run Commandの終了時刻に一致する `Started`（05:43:01）の差。 |
| T03 復旧フロー | **5.653秒（約6秒）** | Step Functionsの開始（14:47:34.898）から終了（14:47:40.551）までの実測値（日本時間）。この間にワークフロー内でHTTP 200と本文 `OK` を確認した。 |

T01・T03とも、担当者がSession ManagerでHTTP 200を確認した時刻は記録されていない。T03はApacheの停止時刻も特定できないため、停止から手動でのHTTP確認までの時間と、手動復旧に対する短縮率は算出していない。

**検証範囲**　T02ではしきい値を変更して通知経路を検証した。試験後に80%へ戻したことは証跡上未確認。Schedulerによる定期起動と失敗・タイムアウト時の通知は未確認。

### 実機で確認した範囲

| 項目 | 証跡に基づく結果 | 未確認・未実施の範囲 |
|---|---|---|
| T01 Run Commandによる手動復旧 | 停止・手動コマンド成功・active・HTTP 200 | 人がHTTP 200を確認した時刻は未確認 |
| T02 CPUアラーム・SNSメール通知 | しきい値0.5%でOK → ALARM、メール受信 | 実負荷80%の試験ではない。試験後80%への復元は未確認 |
| T03 Step Functions手動起動による復旧 | Status=Success・ResponseCode=0、HTTP 200/OK、成功通知、RecoverySucceeded、実行時間5.653秒 | 停止からHTTP確認までの復旧時間は未計測 |
| CPUメトリクス表示 | CPUUtilizationのグラフを確認 | メモリ・ルートディスクの実系列と次元の表示は未確認 |
| メモリ・ディスクのアラーム通知 | 未確認 | アラーム一覧のOK表示は通知試験の代わりにならない |
| Apacheアクセスログ収集 | 未確認 | ローカルログ・journalの表示はCloudWatch Logs到着の証跡ではない |
| Apacheエラーログ収集・7日保持 | 未確認 | ログ到着と実リソースの保持期間を別途確認する |
| Dashboardの実データ表示 | 未確認 | コード定義とsynthのみで実績にしない |
| Scheduler定期起動 | 未確認 | 起動と信頼条件変更後の実機回帰は未実施 |
| 復旧失敗・タイムアウトのSNS通知 | 未確認 | ローカル分岐テストと実機通知試験を区別する |
| 今回のIAM変更後の回帰 | 未実施 | 12月5日の成功は変更前の証跡。[実機回帰手順](iam-regression.md)に従う |

現在の稼働・削除状況、請求額、費用確認日は未確認。T01の約3分5秒はログ上のサービス停止から起動完了まで、T03の5.653秒はワークフロー実行時間であり、両者から短縮率は算出しない。

## セキュリティとコスト対策

- **アクセス制御**。EC2のセキュリティグループはインバウンドを開けず、操作にはSession Managerを使う。IMDSv2を必須にし、EBSを暗号化する。
- **IAM**。`ssm:SendCommand` は対象EC2と復旧用SSMドキュメントに、`sns:Publish` は通知先トピックに、Schedulerの `states:StartExecution` は復旧用ステートマシンに絞る。
- **コスト**。EC2は `t3.micro` 1台とし、NAT Gateway・ALB・RDSを作成しない。Apacheのログ保存期間は7日。利用後はスタックを削除し、残存リソースを確認する。主な費用確認先はEC2、EBS、パブリックIPv4、CloudWatch、Step Functions。請求額・費用確認日は未確認。 [AWSのパブリックIPv4料金](https://aws.amazon.com/vpc/pricing/)

## デプロイと削除

AWS CLIの名前付きプロファイル `portfolio` のリージョンを東京に設定し、リポジトリのルートで実行する。CDKのブートストラップは、このアカウントとリージョンへの初回デプロイ時に実行する。

```bash
aws configure set region ap-northeast-1 --profile portfolio
aws sts get-caller-identity --profile portfolio
npm install
npm run build
npx cdk bootstrap --profile portfolio
npx cdk synth CloudOpsLabStack --profile portfolio
```

通知先を指定してCloudFormationの変更セットを作る。実際のデプロイは、既存リソースの変更内容を確認した後、CloudFormationコンソールから変更セットを実行して行う。更新時は `UPDATE_COMPLETE` を確認し、SNSから届く購読確認メールで承認する。 [CDK deploy](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html)

```bash
npx cdk deploy CloudOpsLabStack --profile portfolio \
  --parameters "CloudOpsLabStack:NotificationEmail=your-email@example.com" \
  --method=prepare-change-set \
  --change-set-name ApacheRecoveryWithScheduler
```

検証を終えて環境が不要になったら、次のコマンドでスタックを削除する。削除後は、保持ポリシーで残ったリソースや別スタックのCDKブートストラップリソースを確認する。 [CDK destroy](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-destroy.html)

```bash
npx cdk destroy CloudOpsLabStack --profile portfolio
```

### 撤去対象と確認記録

以下は今後の確認方法であり、今回AWSへの削除・照会は行っていない。確認した証拠がないため、確認日・結果は未確認のまま記録する。実際に確認した際は日時とタイムゾーン、証跡の保存先を追記する。

| 撤去対象 | 確認方法（将来実施） | 確認日 | 結果 |
|---|---|---|---|
| CloudOpsLabStack | CloudFormationでDELETE_COMPLETEまたは削除完了履歴を確認し、残存リソースを個別確認 | 未確認 | 未確認 |
| EC2・ルートEBS・パブリックIPv4 | EC2の終了、対象EBSの消滅、自動割当IPv4の解放を確認 | 未確認 | 未確認 |
| VPC・サブネット・IGW・ルート・SG | CloudFormationリソース一覧とVPC画面で対象の消滅を照合 | 未確認 | 未確認 |
| CloudWatchアラーム・Dashboard | 対象の3アラームとDashboardが削除されたことを確認 | 未確認 | 未確認 |
| Apacheの2ロググループ | /portfolio/apache/access・/portfolio/apache/errorの消滅を確認 | 未確認 | 未確認 |
| SNSトピック・メール購読 | 対象トピックと購読の消滅を確認 | 未確認 | 未確認 |
| Step Functions・復旧SSM文書 | ステートマシンとPortfolio-RecoverApacheの削除を確認 | 未確認 | 未確認 |
| Scheduler・IAMロール・インスタンスプロファイル | Scheduleとアプリ用ロール・ポリシー・プロファイルの消滅を確認。既定Schedule Groupはアプリ専用リソースではない | 未確認 | 未確認 |
| CDKToolkit（別スタック） | アプリ削除とは別にCloudFormationで存在・利用者とS3等の資産を確認。共有の可能性があるためこの手順で削除しない | 未確認 | 未確認 |
| 請求額・費用確認 | 請求データの反映を待ち、対象サービス・期間・リージョンを絞って請求／Cost Explorerを確認 | 未確認 | 未確認 |

ログ保持7日はログイベントの保存期間であり、EC2・EBS・アラーム・Dashboard・ロググループ等が7日後に自動削除される意味ではない。EC2停止中もEBS等は残り、アプリのdestroyだけでは別スタックCDKToolkitの資産は削除されない。現在の稼働状態と削除結果、請求額、費用確認日はすべて未確認。

## 今後の改善点

- 手動復旧とStep Functionsによる復旧を同じ計測条件で複数回実施し、停止からHTTP復帰までの実測値を比較する。
- Schedulerからの定期起動と、復旧失敗・タイムアウト時のSNS通知を検証する。
- Apacheの稼働状態を直接検知する監視を追加し、障害検知を起点とした復旧の起動を検討する。
