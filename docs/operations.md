# 監視・障害対応・復旧の運用手順

[README](../README.md) / [設計](design.md) / [構築・削除](deployment.md) / [試験結果](test-results.md)

検証用EC2の接続、監視、Apache復旧、障害調査の手順をまとめる。各手順に操作対象と実行場所を示す。

## 目次

[接続](#connect) · [状態確認](#health) · [監視フロー](#monitoring-flow) · [メトリクス](#monitoring) · [ログ](#logs) · [アラーム・SNS](#alarms) · [Run Command](#run-command) · [Step Functions復旧](#recovery) · [失敗調査](#troubleshooting) · [既存EC2のAgent反映](#agent) · [IAM回帰確認](#regression) · [Scheduler](#scheduler)

<a id="connect"></a>
## 1. AWS環境への接続

**目的・前提**：対象を取り違えずにEC2を管理する。CloudOpsLabStackを配置済みで、操作する人にSSM接続権限があり、CLIを使う場合は[認証設定](deployment.md#authentication)を済ませる。以下のAWS画面は東京リージョンで開く。

1. CloudFormation → CloudOpsLabStack → Outputsで対象InstanceId等を確認する。
2. EC2 → 対象インスタンスで「実行中」とステータスチェックを確認する。
3. Systems Manager → Session Manager → セッション開始で同じEC2を選ぶ。ノードがOnlineであることを確認する。

期待結果はEC2内のシェルが開くこと。SSH接続・外部HTTPは使用しない。CLI接続を使う場合はローカルPCへSession Manager pluginも必要。

```bash
# ローカルPC：確認したInstanceIdを入力してSSMセッションを開く
read -r -p 'InstanceId: ' portfolio_instance_id
aws ssm start-session --profile portfolio --region ap-northeast-1 \
  --target "$portfolio_instance_id"
```

接続できない場合は[接続障害の切り分け](#troubleshooting)へ進み、受信ルールを開けて回避しない。作業終了時はEC2シェルで`exit`してセッションを終了する。

<a id="health"></a>
## 2. EC2・Apacheの状態確認

以下は**EC2内のSession Managerシェル**で実行する。

```bash
# 初回起動処理が終わるまで待つ
sudo cloud-init status --wait
# OS上の管理・監視AgentとApacheの稼働状態を確認する
sudo systemctl is-active amazon-ssm-agent amazon-cloudwatch-agent httpd
# Apacheの設定と待受を調べる
sudo apachectl configtest
sudo ss -lntp | head -n 15
# HTTPコードと本文を確認する
curl -sS --max-time 3 -w '\nHTTP %{http_code}\n' http://127.0.0.1/health.txt
```

期待結果はcloud-init完了、3サービスのactive、Syntax OK、Apacheの127.0.0.1:80待受、本文OKとHTTP 200。`000`はHTTPステータスではなく、接続失敗時のcurl表示。エラーなら`/var/log/cloud-init-output.log`、Apache設定・journalを確認する。

<a id="monitoring-flow"></a>
## 3. 通常時の監視と通知の流れ

```mermaid
flowchart TD
    CPU["EC2標準CPU / 5分"] --> Metrics["CloudWatch Metrics"]
    Agent["CloudWatch Agent<br/>メモリ・ディスク / 60秒"] --> Metrics
    Apache["Apache access / error"] --> LogAgent["Agentのログ転送"]
    LogAgent --> Logs["CloudWatch Logs<br/>Apache 2ログ・保持7日"]
    Metrics --> Dash["Dashboard<br/>3指標とアラーム状態"]
    Metrics --> Alarm{"CloudWatch Alarm<br/>80%以上が所定期間続くか"}
    Alarm -->|"ALARMへ遷移"| Topic["SNS"]
    Topic --> Mail["購読承認済み宛先へメール"]
    Mail --> Human["人が負荷・容量等を調査"]
```

CPUはEC2側の標準メトリクス、メモリとディスクはOS内Agentが送る。ログ転送とアラーム通知は別経路。資源アラームはApache停止を直接検知せず、復旧ワークフローも起動しない。

<a id="monitoring"></a>
## 4. CloudWatchメトリクスとDashboardの確認

**操作場所**：CloudWatchコンソール。対象InstanceIdと新しい時刻のデータを確認する。

| 指標 | 選ぶ名前空間・メトリクス | 次元 | 表示・評価 |
|---|---|---|---|
| CPU | AWS/EC2、CPUUtilization | InstanceId | Average・5分、80%以上2/2期間 |
| メモリ | CWAgent、mem_used_percent | InstanceId | Average・1分、80%以上3/3期間 |
| ディスク | CWAgent、disk_used_percent | InstanceId、path=/、fstype=xfs | Average・1分、80%以上3/3期間 |

1. 「すべてのメトリクス」で上表と完全一致する系列を選ぶ。Agent側に余分なhost・device次元がないことも確認する。
2. CPUは5分単位、Agentは1分単位で新しい値が到着していることを確認する。古い履歴だけで送信成功としない。
3. OutputsのDashboardNameを開き、同じEC2の3グラフと3アラーム状態を確認する。

表示されない場合は時間範囲、リージョン、対象ID、Agent状態、次元を確認する。ディスクだけ欠損する場合はEC2内の`findmnt -n -o FSTYPE /`とxfsの一致を確認する。

<a id="logs"></a>
## 5. CloudWatch Logsの確認

**目的**：ローカルにログがあることと、転送先へ到着していることを別々に確認する。

1. EC2内で`curl -fsS http://127.0.0.1/health.txt`を実行し、`sudo tail -n 5 /var/log/httpd/access_log /var/log/httpd/error_log`で新しいアクセス行とApacheの起動メッセージ等を確認する。
2. CloudWatch Logsで`/portfolio/apache/access`と`/portfolio/apache/error`を開き、対象InstanceIdのストリームに対応する時刻・内容が届いていることを確認する。
3. 両グループの保持設定が7日であることを確認する。

未到着ならローカルログへの書き込み、Agentの設定・root実行、対象グループとIAMを調べる。公開する画面ではIP・URL・識別子もマスクする。

<a id="alarms"></a>
## 6. アラームとSNS通知の確認

**前提**：SNSのTopicArnに対応するメール購読がConfirmedであり、上表の実データが届いていること。

CloudWatch → アラームで対象メトリクス、しきい値80%、評価期間、SNSアクション、履歴を確認する。ALARMは資源の継続超過、INSUFFICIENT_DATAはデータ不足として切り分ける。メールには対象、理由、時刻が含まれる。

通知経路を試す場合は検証用環境で1アラームずつ、元の設定を記録してから一時的にしきい値を実値以下へ下げる。所定期間の評価後にALARMとメール受信を確認し、**必ず80%へ戻して設定値とOK復帰を記録**する。T02はCPUの0.5%によるこの試験であり、実負荷80%の試験ではない。

届かない場合は、SNS購読承認、アラームアクションの有効状態・遷移履歴、宛先・迷惑メール、リージョンを確認する。

<a id="run-command"></a>
## 7. Run CommandでApacheを復旧する

**目的・前提**：人が復旧を実行して結果を確認する。対象EC2がSSM Onlineで、専用文書Portfolio-RecoverApacheがあり、運用者に対象へのSendCommandと結果閲覧権限が必要。

コンソールではSystems Manager → Run Command → コマンド実行で専用文書を選び、対象EC2だけを指定する。CLIを使う場合は次を**ローカルPC**で実行する。

```bash
read -r -p 'InstanceId: ' portfolio_instance_id
read -r -p 'RecoveryDocumentName: ' portfolio_recovery_document
# 受付で返るCommand IDを保存する（まだ復旧成功ではない）
portfolio_command_id=$(aws ssm send-command \
  --profile portfolio --region ap-northeast-1 \
  --document-name "$portfolio_recovery_document" --document-version '$LATEST' \
  --instance-ids "$portfolio_instance_id" --timeout-seconds 60 \
  --query 'Command.CommandId' --output text)
# 実行結果を照会する。送信直後はまだ反映されていない場合がある
aws ssm get-command-invocation \
  --profile portfolio --region ap-northeast-1 \
  --command-id "$portfolio_command_id" --instance-id "$portfolio_instance_id" \
  --plugin-name recoverApache
```

Status=Success・ResponseCode=0と標準出力のactive・HTTP 200・body OKを確認する。処理中ならコンソール履歴で完了まで確認し、コマンドを再送しない。手動Run Command自体から復旧メールを送る処理はなく、メール通知は次節のワークフローが担当する。

<a id="recovery"></a>
## 8. Step Functionsで復旧する

**操作対象**：OutputsのStateMachineArnに対応するStandard Workflow。対象EC2は固定で、入力から変更できない。

1. 検証用EC2でApacheが停止していることを確認する。障害を再現する場合だけ、Session Managerで`sudo systemctl stop httpd`を行い、停止時刻・状態・HTTP応答を記録する。
2. Step Functionsコンソールで対象を開き、入力`{}`で実行を開始する。CLIの場合はローカルPCで以下を実行する。

```bash
read -r -p 'StateMachineArn: ' portfolio_state_machine_arn
portfolio_execution_arn=$(aws stepfunctions start-execution \
  --profile portfolio --region ap-northeast-1 \
  --state-machine-arn "$portfolio_state_machine_arn" --input '{}' \
  --query executionArn --output text)
# 完了状態を確認する。RUNNINGならコンソールで履歴と完了を確認する
aws stepfunctions describe-execution --profile portfolio --region ap-northeast-1 \
  --execution-arn "$portfolio_execution_arn"
```

3. 実行履歴でWaitForCommand、GetCommandInvocation、CommandCompleted、NotifySuccess、RecoverySucceededを確認する。成功条件と失敗分岐は[詳細フロー](design.md#workflow)を参照する。
4. SSMのSuccess・ResponseCode=0、標準出力のHTTP 200／body OK、ワークフローのSUCCEEDED、同じ実行の成功メールを照合する。
5. Session Managerで[状態確認](#health)を再実行し、activeとHTTP 200／OKを確認する。時刻を保存し、変更した試験用設定を元に戻す。

ワークフロー開始→終了と、サービス停止→HTTP復帰は別に計測する。実行ARN、Command ID、時刻・タイムゾーンを内部記録し、公開時は識別子をマスクする。

<a id="troubleshooting"></a>
## 9. 復旧失敗・接続障害の切り分け

| 症状・場所 | 調査と次の操作 |
|---|---|
| EC2に接続できない | EC2実行状態、SSM Online、IAM、443送信、パブリックIPv4とIGWルートを確認。接続可能ならSSM Agentのjournalと/var/log/amazon/ssm/amazon-ssm-agent.logを調べる |
| 初期化失敗 | EC2内の/var/log/cloud-init-output.logでdnf、Apache、Agent設定の最初の失敗を確認 |
| Apache起動失敗 | `sudo apachectl configtest`、`sudo journalctl -u httpd -n 50 --no-pager`、error_log。設定を直してから再実行 |
| activeだがHTTP異常 | Listen、/health.txt、本文OKを確認。ワークフローは設定・ファイルを自動修復しない |
| ワークフローFAILED | phase、error、Command ID、invocationの状態・ResponseCode・標準出力を確認。上限や期限も調べる |
| 復旧済みなのにFAILED | 成功通知の失敗経路もあり得る。EC2の状態とNotifySuccess／NotifyFailureの履歴を分けて確認 |
| タイムアウト・送信結果不明 | 受理済みSSMコマンドが継続する場合がある。Run Command履歴と実機を確認してから再実行。二重送信を避ける |
| 復旧結果メールがない | 実行状態とSNS購読・送信Taskを確認。全体5分のハードタイムアウト、手動停止、SNS障害ではフロー内メールを保証しない |
| 監視だけ届かない | Agentのconfiguration-validation.log、amazon-cloudwatch-agent.log、journalでAccessDenied・通信・次元不一致を確認 |

起動失敗やSSM切断の原因を確認せず再実行を繰り返さない。検証で退避したファイル・変更したしきい値・Scheduleの状態は復元し、状態とHTTPを再確認する。

<a id="agent"></a>
## 10. 既存EC2へAgent設定を反映する

UserDataだけでは既存EC2を再設定しないため、同じJSONからスクリプトを生成して適用する。対象はこの検証用EC2に限定する。

```bash
# ローカルPC：生成と構文確認だけを行う
npm run --silent agent:render > /tmp/portfolio-agent-setup.sh
bash -n /tmp/portfolio-agent-setup.sh
```

1. 対象のIAMと2ロググループをCDKで先に配置し、EC2のcloud-init完了とApache正常を確認する。
2. EC2内で`findmnt -n -o FSTYPE /`を実行し、xfsであることを確認する。不一致なら適用を止め、ROOT_FILESYSTEM_TYPEとアラーム次元を実機に合わせて再生成する。
3. ローカルの生成内容を確認し、Session Manager内で次の引用付きheredocに全文を貼り付ける。コメント行だけで実行しない。

```bash
# EC2内：heredocの間を、生成したファイルの全文に置き換える
cat > /tmp/portfolio-agent-setup.sh <<'PORTFOLIO_AGENT_SCRIPT'
# ここにローカルで生成したスクリプトの全文を貼り付ける
PORTFOLIO_AGENT_SCRIPT
bash -n /tmp/portfolio-agent-setup.sh
sudo bash /tmp/portfolio-agent-setup.sh
```

4. Agentの状態、メトリクスの新しい値、Dashboard、両ログ到着、保持7日をそれぞれ確認する。

スクリプトはAgent設定を上書きして再起動するため、既存設定を確認してから実行する。Apacheの設定・ログを削除しないが、短い監視欠損は生じ得る。失敗時はAgentの検証ログとIAMを確認し、適用前設定へ戻す場合も状態・送信を再確認する。

<a id="regression"></a>
## 11. IAM変更後の動作確認

IAM変更後は、新規SSM接続、コマンド実行、監視・通知を確認する。実機での確認状況は[試験結果](test-results.md#scope)を参照する。

1. 実際のインスタンスプロファイル・全ポリシーを照合し、古い管理ポリシーやParameter Store読み取り許可が残っていないことを確認する。外部Association・Session Manager設定の依存も調べる。
2. 継続中セッションだけで済ませず、SSM Onlineと新規セッション接続を確認する。
3. 専用文書のRun Command完了と、手動開始したStep Functionsの成否判定・HTTP・成功メールを確認する。
4. 3メトリクスの新しいデータ、両ログ到着・保持設定、Dashboard表示を確認する。
5. アラームごとの通知・80%への復元を確認する。失敗・タイムアウト通知やSchedulerは別試験として記録し、検証用の変更を戻す。

<a id="scheduler"></a>
## 12. Schedulerの確認

既定状態はDISABLED、時刻は毎日09:00 JST。定期起動を使う場合は[パラメータ](design.md#parameters)と[適用手順](deployment.md#deploy)を確認する。

Schedulerコンソールでdefaultグループ、対象ワークフロー、入力`{}`、実行ロール、OFFのFlexibleTimeWindow、再試行0回を確認する。検証で有効化した場合は同じワークフローの開始履歴を確認し、無効へ戻して状態を記録する。正常時も起動し、開始API失敗はフロー内メールで通知できない。
