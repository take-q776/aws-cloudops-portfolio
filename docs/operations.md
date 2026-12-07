# 監視・障害対応・復旧の運用手順

[README](../README.md) / [設計](design.md) / [構築・削除](deployment.md) / [試験結果](test-results.md)

<a id="目次"></a>

<a id="connect"></a>
## 1. AWS環境への接続

前提：[認証](deployment.md#authentication)・SSM接続権限。対象は東京のCloudOpsLabStack。

**コンソール：** CloudFormation → CloudOpsLabStack → OutputsでInstanceIdを確認。EC2の「実行中」・ステータスチェック正常を確認し、Systems Manager → Session Managerで同じOnlineノードへ接続する。

**ローカルPCのCLI（Session Manager pluginが必要）：**

```bash
read -r -p 'InstanceId: ' lab_instance_id
aws ssm start-session --profile portfolio --region ap-northeast-1 \
  --target "$lab_instance_id"
```

EC2シェルが開けば接続成功。終了は`exit`。

<a id="health"></a>
## 2. EC2・Apacheの状態確認

**EC2内：**

```bash
sudo cloud-init status --wait
sudo systemctl is-active amazon-ssm-agent amazon-cloudwatch-agent httpd
sudo apachectl configtest
sudo ss -lntp | head -n 15
curl -sS --max-time 3 -w '\nHTTP %{http_code}\n' http://127.0.0.1/health.txt
```

期待結果：cloud-init完了、3サービスactive、Syntax OK、127.0.0.1:80待受、HTTP 200・本文OK。000は接続失敗時のcurl表示。

<a id="monitoring-flow"></a><a id="3-通常時の監視と通知の流れ"></a>
## 3. CloudWatch監視・通知の確認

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

<a id="monitoring"></a><a id="4-cloudwatchメトリクスとdashboardの確認"></a>
**CloudWatchコンソール：** 対象InstanceIdの新しいデータを選ぶ。

| 名前空間 / メトリクス | 次元 | 表示 |
|---|---|---|
| AWS/EC2 / CPUUtilization | InstanceId | Average・5分 |
| CWAgent / mem_used_percent | InstanceId | Average・1分 |
| CWAgent / disk_used_percent | InstanceId、path=/、fstype=xfs | Average・1分 |

余分なhost・device次元がないこと、OutputsのDashboardNameで3グラフ・3アラームの状態を確認する。[評価条件](design.md#monitoring)

<a id="logs"></a><a id="5-cloudwatch-logsの確認"></a>
**EC2内でログを発生・確認：**

```bash
curl -fsS http://127.0.0.1/health.txt
sudo tail -n 5 /var/log/httpd/access_log /var/log/httpd/error_log
```

**CloudWatch Logsコンソール：** /portfolio/apache/access・/portfolio/apache/errorのInstanceIdストリームで、同時刻の行・起動メッセージと保持7日を確認する。

<a id="alarms"></a><a id="6-アラームとsns通知の確認"></a>
**通知試験：** アラームの評価条件・SNSアクション・購読Confirmedを確認。しきい値を1件ずつ実値以下へ下げ、ALARM・メール受信後、**80%へ戻してOK復帰を確認する。** 実負荷試験とは区別する。

<a id="run-command"></a><a id="7-run-commandでapacheを復旧する"></a>
## 4. Run Commandによる手動復旧

SendCommand・結果閲覧権限が必要。コンソールかCLIのどちらかで1回実行する。

**コンソール：** Systems Manager → Run Command → コマンド実行でPortfolio-RecoverApache（$LATEST）と対象のOnlineノードを選んで実行する。

**ローカルPCのCLI：** 文書名はOutputsと照合する。

```bash
read -r -p 'InstanceId: ' lab_instance_id
lab_command_id=$(aws ssm send-command \
  --profile portfolio --region ap-northeast-1 \
  --document-name Portfolio-RecoverApache --document-version '$LATEST' \
  --instance-ids "$lab_instance_id" --timeout-seconds 60 \
  --query 'Command.CommandId' --output text)
aws ssm get-command-invocation \
  --profile portfolio --region ap-northeast-1 \
  --command-id "$lab_command_id" --instance-id "$lab_instance_id" \
  --plugin-name recoverApache
```

受付だけで成功とせず、Status=Success・ResponseCode=0、出力のactive・HTTP 200／body OKを確認する。InvocationDoesNotExistや処理中の場合はGetCommandInvocationだけ再照会し、SendCommandは再送しない。単独のRun Commandからメール通知は送られない。

<a id="recovery"></a><a id="8-step-functionsで復旧する"></a>
## 5. Step Functionsによる復旧

**運用者が手動開始する（アラーム起動なし）。** 障害再現時のみ、EC2内で`sudo systemctl stop httpd`を実行し、2章で停止を確認する。

**コンソール：** Step FunctionsでOutputsのStateMachineArnに対応するワークフローを選び、入力`{}`で開始する。CLIは代わりに次を実行する。

**ローカルPCのCLI：**

```bash
read -r -p 'StateMachineArn: ' lab_machine_arn
lab_execution_arn=$(aws stepfunctions start-execution \
  --profile portfolio --region ap-northeast-1 \
  --state-machine-arn "$lab_machine_arn" --input '{}' \
  --query executionArn --output text)
aws stepfunctions describe-execution --profile portfolio --region ap-northeast-1 \
  --execution-arn "$lab_execution_arn"
```

RUNNINGなら再照会する。コンソールの実行履歴でWaitForCommand・GetCommandInvocationを経たRecoverySucceededとSUCCEEDEDを確認。対応するRun CommandのSuccess・ResponseCode=0・HTTP 200／本文OKと成功メールを照合し、2章で実機も確認する。[分岐・上限](design.md#workflow)

<a id="troubleshooting"></a><a id="9-復旧失敗接続障害の切り分け"></a>
## 6. トラブルシューティング

| 症状 | 確認項目・EC2内の調査 |
|---|---|
| 接続不能 | EC2・SSM Online、IAM、443送信・IPv4・IGW。SSM Agentのjournalと/var/log/amazon/ssm/amazon-ssm-agent.log |
| 初期化・HTTP異常 | /var/log/cloud-init-output.log、2章の確認、`sudo journalctl -u httpd -n 50 --no-pager`、error_log。設定・health.txtは自動修復しない |
| 復旧FAILED | phase・error・Command ID・SSM状態・ResponseCode・標準出力／エラー、期限・回数 |
| 復旧済みだがFAILED | EC2の状態とNotifySuccess／NotifyFailureの履歴を分け、通知失敗を切り分ける |
| メールなし | 購読・アラーム履歴・SNS Task・迷惑メール。全体5分のタイムアウト・手動停止・SNS障害では通知を保証しない |
| データ欠損 | Agentのjournalと/opt/aws/amazon-cloudwatch-agent/logs/配下のconfiguration-validation.log・amazon-cloudwatch-agent.log、IAM・次元。ディスクは`findmnt -n -o FSTYPE /`とxfsを照合 |

タイムアウト後もSSM処理が続く場合がある。結果不明時は履歴・実機を確認してから再実行し、試験用設定は復元する。INSUFFICIENT_DATAはデータ不足として調べる。

<a id="regression"></a><a id="11-iam変更後の動作確認"></a>
## 7. IAM変更後の動作確認

IAM見直し後の実機回帰は未実施。実施済みT01〜T03とは区別する。[試験結果](test-results.md#scope)

- [ ] 実ロール・全ポリシー・外部依存、不要なParameter Store読み取り権限の有無
- [ ] SSM Online・新規Session Manager接続
- [ ] Run Commandの完了・正常性（4章）
- [ ] Step Functionsの手動実行・成功メール（5章）
- [ ] 3メトリクス・Dashboard、両ログ到着・保持7日
- [ ] アラームのメール通知・80%への復元

<a id="optional"></a>
## 8. 任意の運用手順

<a id="agent"></a><a id="10-既存ec2へagent設定を反映する"></a>
<details>
<summary>既存EC2へのCloudWatch Agent設定反映（更新時のみ）</summary>

**ローカルPC：**

```bash
npm run --silent agent:render > /tmp/portfolio-agent-setup.sh
bash -n /tmp/portfolio-agent-setup.sh
```

IAM・2ロググループの配置と2章の正常性を確認する。**EC2内：** xfs以外なら中断し、ROOT_FILESYSTEM_TYPE・アラーム次元を合わせて再生成する。既存Agent設定を保存し、heredoc部分を生成ファイル全文に置き換えて実行する。

```bash
findmnt -n -o FSTYPE / # xfsを確認してから次へ進む
cat > /tmp/portfolio-agent-setup.sh <<'PORTFOLIO_AGENT_SCRIPT'
# 生成済みスクリプトの全文に置き換える
PORTFOLIO_AGENT_SCRIPT
bash -n /tmp/portfolio-agent-setup.sh
sudo bash /tmp/portfolio-agent-setup.sh
```

設定は上書き・再起動される。Agentのactiveと3章を確認する。反映中は監視欠損が生じる場合がある。

</details>

<a id="scheduler"></a><a id="12-schedulerの確認"></a>
<details>
<summary>Schedulerの確認（定期起動を使う場合のみ）</summary>

既定DISABLED・毎日09:00 JST。Schedulerコンソールでdefaultグループの対象・ロール、入力`{}`、FlexibleTimeWindow=OFF、再試行0回を確認する。[設定](design.md#parameters)・[適用](deployment.md#deploy)

有効化時は履歴を確認し、試験後は無効へ戻す。正常時も起動し、開始API失敗はSNS通知の対象外。

</details>
