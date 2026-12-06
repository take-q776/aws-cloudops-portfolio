# 監視設定の適用・確認手順

監視の定義は[詳細設計](detailed-design.md)、実機で確認した結果は[試験結果](test-results.md)を参照する。以下は設定反映と確認のための手順であり、実施済みの試験結果とは分けて扱う。

## ローカルでの準備

```bash
npm ci
npm run build
npm run test -- --runInBand
npx cdk synth
npm run --silent agent:render > /tmp/portfolio-agent-setup.sh
bash -n /tmp/portfolio-agent-setup.sh
```

`agent:render`は新規EC2のUserDataと同じ監視設定を生成し、生成時にはAWSを操作しない。Agentは設定JSONをローカルファイルから読むため、Parameter Storeの読み取り権限は不要。

## 既存EC2へのAgent設定反映

1. 適用先のアカウント・リージョン・EC2を確認し、IAM・2ロググループなど必要なCDKリソースを先に反映する。SNSメール購読も承認する。UserData変更や最新AMIの更新はEC2の再起動・置換を伴う可能性があるため、変更差分を確認する。
2. Session Managerで`findmnt -n -o FSTYPE /`を確認する。想定は`xfs`。異なる場合は`ROOT_FILESYSTEM_TYPE`とアラーム次元を実機に合わせ、スクリプトを再生成する。
3. 初期化中なら`sudo cloud-init status --wait`を待ち、Apacheの`/health.txt`が`OK`を返すことを確認する。
4. 生成したスクリプトを開いて確認し、全文をSession Manager経由でEC2の`/tmp/portfolio-agent-setup.sh`へ保存する。`bash -n`で構文確認後、`sudo bash /tmp/portfolio-agent-setup.sh`を実行する。

既存EC2はUserDataの変更だけでは再設定されない。スクリプトはAgentを導入し、`/opt/aws/amazon-cloudwatch-agent/etc/portfolio.json`を置き換え、設定検証・再起動・自動起動の有効化を行う。既存のAgent設定を上書きし、短い監視欠損が生じ得るため、この検証用EC2に限定する。

## 反映後の確認

```bash
sudo systemctl is-active amazon-ssm-agent amazon-cloudwatch-agent
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a status
findmnt -n -o FSTYPE /
curl -fsS http://127.0.0.1/health.txt
sudo tail -n 5 /var/log/httpd/access_log /var/log/httpd/error_log
```

確認は次の項目に分け、同じ意味として扱わない。

| 項目 | 確認する内容 |
|---|---|
| メトリクス表示 | 新しい時刻のCPUUtilization、mem_used_percent、disk_used_percent。詳細設計の名前空間・次元・周期と一致すること |
| Dashboard | 同じEC2の3系列と3アラーム状態が表示されること |
| ログ収集 | ローカルのaccess・errorの新しいイベントが対応するCloudWatch Logsへ届くこと。両グループの設定上の保持期間が7日であることも別に確認 |
| アラーム通知 | 試験用しきい値へ1個ずつ変更し、ALARMとメール受信を確認。毎回80%へ戻し、設定復元とOK復帰を記録。実負荷試験とは区別する |

## IAM変更後の回帰確認

最新IAMへの変更後の実機回帰は未実施。適用する場合は、実際のロールの全ポリシーと外部Association・Session Manager設定に依存がないことを確認し、広いParameter Store読み取り許可が残っていないことを照合する。その後、**新規Session Manager接続**、復旧文書のRun Command完了、上表のメトリクス・ログ・通知をそれぞれ確認する。ワークフローは[復旧手順](recovery-operations.md)に従う。

データが届かない場合はAgentの`configuration-validation.log`・`amazon-cloudwatch-agent.log`とjournalを確認し、AccessDenied、443送信、IGW経路、パブリックIPv4、ロググループの存在、fstypeと次元を照合する。古いグラフが見えるだけでは現在の送信成功と判定しない。
