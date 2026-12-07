# 障害試験結果

[README](../README.md) / [設計](design.md) / [運用手順](operations.md)

実施日：**2026年12月5日** ／ リージョン：**ap-northeast-1** ／ 試験回数：**各1回**。

| ID | 試験内容 | 確認結果 | 試験結果 |
|---|---|---|---|
| [T01](#t01) | Run Commandによる手動復旧 | 停止からactive・HTTP 200へ復旧 | 成功 |
| [T02](#t02) | しきい値変更による通知試験 | CPUのOK → ALARM・メール受信 | 成功 |
| [T03](#t03) | 手動開始したStep Functionsによる復旧 | 結果照会・成功判定・HTTP 200／OK・成功メール | 成功 |

各試験の実施手順、期待結果、実測結果および試験証跡を以下に示す。なお、証跡画像の個人情報・識別情報はマスキングしている。

<a id="t01"></a>
## T01 Apache停止・Run Commandでの手動復旧

| 項目 | 内容 |
|---|---|
| 目的 | Apache停止後、Run Commandによる手動復旧が可能であることを確認する |
| 前提条件 | EC2・Apacheが稼働し、Session Manager接続とRun Command実行が可能 |
| 試験手順 | 停止前を確認 → Session ManagerでApache停止 → 状態とHTTP確認 → Run Commandで起動 → 実行結果と実機HTTPを確認 |
| 期待結果 | 停止時はinactive・HTTP接続失敗。起動コマンド成功後はactive・HTTP 200 |
| 実測結果 | 停止前active・HTTP 200、停止後inactive・curl表示000。Run Commandは成功・ResponseCode=0。復旧後active・HTTP 200 |
| 試験結果 | 成功 |
| 復旧時間 | 約3分5秒（Apache停止からサービス起動まで） |
| 考察 | Run Commandを利用することで、EC2に直接ログインせずにApacheを復旧できることを確認した。 |

<details>
<summary>T01の証跡3枚：停止、手動コマンド成功、復旧確認</summary>

**停止前後の比較**：Apacheの稼働状態とHTTP 200を確認し、停止操作後にinactive・接続失敗（000）となった画面。

![T01 停止前後のApache状態とcurl結果](evidence/t01-apache-stopped.png)

**Run Commandの実行結果**：Run Commandの実行成功と終了コード0を確認。

![T01 手動Run Commandの成功と終了コード](evidence/t01-run-command-success.png)

**復旧後の状態とログ**：active・HTTP 200を確認。journalの停止・起動時刻を所要時間の根拠とした。

![T01 復旧後HTTP 200とサービス停止起動のjournal](evidence/t01-http-recovered.png)

</details>

<a id="t02"></a>
## T02 しきい値変更による通知試験

| 項目 | 内容 |
|---|---|
| 目的 | CloudWatchアラームからSNSへの通知動作を確認する |
| 前提条件 | CPUメトリクスの取得、CPUアラームの設定、SNSメール購読の承認が完了していること |
| 試験手順 | 正常状態を確認 → しきい値を80%から0.5%へ一時変更 → アラーム状態とメール受信を確認 |
| 期待結果 | CPU使用率が試験しきい値以上となり、ALARMへの遷移とSNSメール受信を確認できること |
| 実測結果 | CPU使用率の5分平均2点（0.933%、0.908%）がしきい値を超過し、ALARMへ遷移。SNSメール受信を確認 |
| 試験結果 | 成功 |
| 復旧時間 | 対象外（通知試験のため） |
| 考察 | しきい値の一時変更により、CloudWatchからSNSへの通知経路が正常に機能することを確認した。 |

<details>
<summary>T02の証跡4枚：通常設定、0.5%への変更、ALARM、メール受信</summary>

**通常設定**：CPUしきい値80%とOK状態、CPUグラフを確認。

![T02 CPUアラームの通常しきい値80%とOK状態](evidence/t02-cpu-alarm-baseline.png)

**通知試験の設定**：しきい値0.5%、5分平均・2データ点による評価条件を確認。

![T02 一時的なしきい値0.5%の設定](evidence/t02-cpu-alarm-test-threshold.png)

**アラーム遷移**：試験用条件を満たしALARMとなったCPUアラームを確認。

![T02 CPUアラームのALARM遷移](evidence/t02-cloudwatch-alarm.png)

**SNSメール受信**：OKからALARMへの遷移、0.5%の条件、評価値と遷移時刻を確認。

![T02 CPUアラームのSNS通知メール](evidence/t02-alarm-email.png)

</details>

<a id="t03"></a>
## T03 Apache停止・Step Functionsによる復旧

| 項目 | 内容 |
|---|---|
| 目的 | Step FunctionsによるApacheの復旧処理・正常性確認・結果通知の自動化を検証する |
| 前提条件 | SSMドキュメント、Step Functions、SNSが構築済みであり、対象EC2がSSMから操作可能であること |
| 試験手順 | Apache停止 → 停止状態確認 → Step Functionsを手動実行 → 実行結果・正常性・メール通知を確認 |
| 期待結果 | SSMコマンドの実行結果に基づいて成功判定を行い、Apacheのactive・HTTP 200・本文OKおよび成功通知を確認できること |
| 実測結果 | SSM実行成功（Status=Success、ResponseCode=0）。Apacheのactive・HTTP 200・本文OK、ワークフローの正常終了、成功メール受信を確認 |
| 試験結果 | 成功 |
| ワークフロー実行時間 | 5.653秒（約6秒） |
| 考察 | Step Functionsにより、Apacheの復旧処理、コマンド実行結果の確認、成否判定、結果通知を自動化できることを確認した。 |

<details>
<summary>T03の証跡5枚：停止、結果照会、成功実行、HTTP復帰、成功メール</summary>

**Apache停止**：停止操作後のinactiveとHTTP接続失敗を確認。

![T03 Apache停止後の状態とcurlの000表示](evidence/t03-apache-stopped.png)

**成功経路**：WaitForCommand、GetCommandInvocation、CommandCompleted、NotifySuccessを経てRecoverySucceededに到達したグラフ。

![T03 待機と結果照会を経由した成功経路](evidence/t03-get-command-invocation-success.png)

**実行詳細**：ワークフロー実行時間5.653秒、SSM Status・ResponseCode・標準出力を確認。

![T03 実行時間とSSMのSuccess終了コード0](evidence/t03-step-functions-success.png)

**復旧後の実機確認**：Session Managerでactive・HTTP 200を確認。

![T03 復旧後のApache状態とHTTP 200](evidence/t03-http-recovered.png)

**成功メール**：復旧成功通知とSSM実行結果を確認。

![T03 復旧成功のSNSメール](evidence/t03-recovery-email.png)

</details>

## 処理時間の計測結果

| 試験 | 実測時間 | 計測区間 |
|---|---|---|
| T01：Run Commandによる手動復旧 | 約3分5秒 | Apache停止からサービス起動まで |
| T03：Step Functionsによる復旧 | 5.653秒（約6秒） | ワークフロー開始から終了まで |

※ 各試験1回の実測値。計測区間が異なるため、復旧時間の短縮率は算出していない。

<a id="scope"></a>
## 検証範囲と今後の課題

今回の試験では、CPUメトリクスの取得、CloudWatchアラームによる通知、Run Commandによる手動復旧、Step Functionsによる復旧処理の正常動作を確認した。

### 追加検証項目

- メモリ・ディスク監視および通知
- CloudWatch Dashboardの実データ表示
- CloudWatch Logsへのログ収集・保持設定
- Schedulerによる定期実行
- 復旧失敗・タイムアウト時の通知
- CPUアラームのしきい値復元確認
- IAM権限見直し後の回帰試験

※ 試験結果は2026年12月5日時点の構成に基づく。
IAM見直し後の回帰試験は未実施。
詳細は[IAM回帰の確認手順](operations.md#regression)を参照。