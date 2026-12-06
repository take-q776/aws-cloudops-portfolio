# CloudWatch監視の設定反映・受入手順

2026年12月5日にT01（Run Command手動復旧）、T02（CPUしきい値0.5%の通知試験）、T03（Step Functions手動起動による復旧）を各1回分確認した。CPUメトリクス表示とCPU通知は確認済みだが、メモリ・ディスクの実系列／通知、ApacheログのCloudWatch到着・7日保持、Scheduler定期起動、復旧失敗・タイムアウト通知は未確認。今回のIAM変更後の実機回帰は未実施。実績と計測区間は[試験結果](test-results.md)に記録する。

以下のAWS手順は今後の再確認用で、今回のローカル修正では実行しない。

## 設定ファイルと監視対象

- `assets/cloudwatch-agent.json`：メモリ・ルートディスクとApacheの2ログの収集設定。
- `lib/monitoring-config.ts`：同じJSONから新規EC2のUserDataと既存EC2向け適用スクリプトを生成。ルートFSの想定は`ROOT_FILESYSTEM_TYPE=xfs`。
- `lib/aws-cloudops-portfolio-stack.ts`：IAM、ログ保持、アラーム、SNS、Dashboard。CPUはEC2基本監視を利用し、Agentでは収集しない。

| 指標 | 名前空間／メトリクス名 | 次元（これだけで完全一致） | 統計・周期 | ALARM条件 |
|---|---|---|---|---|
| CPU | AWS/EC2 / CPUUtilization | InstanceId | Average・300秒 | 80%以上が2/2期間 |
| メモリ | CWAgent / mem_used_percent | InstanceId | Average・60秒 | 80%以上が3/3期間 |
| ルートディスク | CWAgent / disk_used_percent | InstanceId、path=/、fstype=xfs | Average・60秒 | 80%以上が3/3期間 |

いずれも欠損はMISSING、ALARM遷移だけを同一SNSトピックへ通知する。復旧時のOK通知・欠損専用通知は設定しない。Dashboardも同じ3系列とアラーム状態を表示する。80%を一度超えただけでは通知せず、上表の継続超過を条件とする。

## ローカル検証とスクリプト生成

リポジトリのルートで実行する。AWSへの変更は発生しない。

```bash
npm run build
npm run test -- --runInBand
npx cdk synth
npm run --silent agent:render > /tmp/portfolio-agent-setup.sh
bash -n /tmp/portfolio-agent-setup.sh
```

`agent:render`は監視設定だけの自己完結したスクリプトを生成する。Apacheの再インストール・再設定、EC2の作成、AWS APIの呼び出しは生成時には行わない。生成内容を実行前に確認する。

## AWS環境側の準備（将来実行）

1. AWS CLIの対象アカウントと東京リージョンを確認する。既存スタックの差分で、EC2・サブネット・SGの論理IDと意図しない置換の有無を確認する。UserData変更によって既存のEBS-backed EC2が停止・再起動する可能性があるため、適用は停止可能な時間に行う。最新AMIのSSMパラメータが変わっている場合はEC2置換の可能性もある。
2. EC2のルートFSをSession Managerで`findmnt -n -o FSTYPE /`により確認する。標準AL2023は想定値`xfs`。異なる場合は`ROOT_FILESYSTEM_TYPE`を実機値に変更し、build・test・synthと適用スクリプトの生成をやり直す。Agentは実際のfstypeを送るため、アラーム側だけがxfsのままだと一致しない。
3. IAM・2ロググループ・SNS・アラーム・Dashboardの変更をデプロイする。通知先をソースに書かず、デフォルト値なしの`NotificationEmail`パラメータで指定する。実アドレスをファイルやコマンド履歴に直接書かない例は以下。今回は実行しない。

```bash
read -r -s -p '通知先メール: ' notification_email
printf '\n'
npx cdk deploy CloudOpsLabStack --parameters "NotificationEmail=$notification_email"
unset notification_email
```

4. 受信したSNSの購読確認メールのリンクを開き、購読を承認する。承認前にはアラーム通知は配信されない。実アドレスはOutputsに出力しない。`TopicArn`と`DashboardName`を控える。

ロググループ作成と保持期間設定はCDKが行う。Agentロールにロググループ作成・保持変更権限はないので、既存EC2で適用スクリプトを実行する前にIAMとロググループの更新を完了させる。

## 既存EC2へのAgent設定反映

既存のインスタンスではUserDataの更新だけで初回起動スクリプトは再実行されない。新規作成時はUserDataが同じ設定を適用する。

1. ローカルで生成した`/tmp/portfolio-agent-setup.sh`を開き、内容を確認する。
2. 対象EC2にSession Managerで接続する。初回起動中なら`sudo cloud-init status --wait`の完了を待つ。Apacheが稼働し、`curl -fsS http://127.0.0.1/health.txt`が`OK`を返すことを確認する。
3. Session Manager内で以下のように生成ファイルの全文を保存する。`PORTFOLIO_AGENT_SCRIPT`の間に入れる内容は、生成ファイルの全文に置き換える。

```bash
cat > /tmp/portfolio-agent-setup.sh <<'PORTFOLIO_AGENT_SCRIPT'
# ここにローカルで生成したスクリプトの全文を貼り付ける
PORTFOLIO_AGENT_SCRIPT
bash -n /tmp/portfolio-agent-setup.sh
sudo bash /tmp/portfolio-agent-setup.sh
```

スクリプトはルートFSの照合後、Agentのインストール、設定保存、`fetch-config -m ec2 -s`による設定検証・再起動、自動起動の有効化、状態確認を行う。`${aws:InstanceId}`は引用付きheredocで展開せず保存し、AgentがIMDSv2経由で解決する。既存のAgent収集設定は今回の構成で置き換える。このEC2以外のAgent設定に転用する場合は既存設定を確認する。

再実行してもApacheの設定・ログ・データを削除しない。Agentは再起動するため短い監視欠損が生じ得る。設定更新後は必ず次の確認を行う。

## 反映後の受入確認

EC2内で次を実行する。

```bash
sudo systemctl is-enabled amazon-cloudwatch-agent
sudo systemctl is-active amazon-cloudwatch-agent
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a status
findmnt -n -o FSTYPE /
curl -fsS http://127.0.0.1/health.txt
sudo tail -n 5 /var/log/httpd/access_log /var/log/httpd/error_log
```

CloudWatchで確認する。

1. メトリクス画面で上表の3系列の新しいサンプルを確認する。メモリとディスクの初回送信には数分、CPUの基本監視には5分単位の待ち時間を見込む。`host`・`device`・`ImageId`・`InstanceType`等が余分についていないことを確認する。
2. `DashboardName`のDashboardで3つのグラフとアラーム状態を確認する。CPUは300秒、他は60秒のAverageで、アラームと同じEC2・次元を参照する。
3. `/portfolio/apache/access`と`/portfolio/apache/error`でストリーム名が対象のInstanceIdであること、両方の保持が7日であることを確認する。直前のcurlのアクセス行とApache起動時のエラー／起動メッセージが届くことを確認する。アクセスログにはIPやURLを含み得るため公開証跡はマスキングする。
4. 受入試験では実データ到着後、アラームのしきい値を1つずつ一時的に実値以下に変更し、所定期間を待ってALARMとSNSメール受信を確認する。その都度80へ戻しOKへの復帰を確認する。これは通知経路の設定変更試験であり、実負荷80%の試験とは区別して記録する。

設定適用に成功しても、実データ・両ログの到着とメール受信の確認までは受入完了としない。今回のIAM変更後の実機回帰は未実施として記録し、変更前の確認済み項目は上記の試験結果と区別する。

## データが届かない場合

- `sudo tail -n 100 /opt/aws/amazon-cloudwatch-agent/logs/configuration-validation.log`と`amazon-cloudwatch-agent.log`、`sudo journalctl -u amazon-cloudwatch-agent -n 100 --no-pager`で設定エラー・AccessDenied・通信エラーを調べる。
- `InstanceRole`にCWAgent名前空間へのPutMetricDataと2ロググループへのCreateLogStream／PutLogEventsが付いていること、SGの443送信・IGW経路・パブリックIPv4・SSM接続を確認する。
- ディスクだけ欠損する場合は`findmnt`のfstypeとアラーム次元を照合する。メトリクスがある場合は名前空間、InstanceId、次元の組合せ、周期を完全一致で確認する。
- ログだけ届かない場合はApacheのローカルログへの書き込みとAgentのroot実行、対象グループの存在・IAMを確認する。保持期間はCDK側で修正する。

## 公式資料

- [CloudWatch Agent設定項目](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Agent-Configuration-File-Details.html)
- [Agent設定の適用・再起動](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Agent-common-scenarios.html)
