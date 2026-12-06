# 障害試験結果

[README](../README.md) / [設計](design.md) / [再確認の操作手順](operations.md)

実施日：**2026年12月5日** ／ リージョン：**ap-northeast-1** ／ 記録した回数：**T01・T02・T03それぞれ1回**。

| ID | 試験内容 | 証跡で確認した動作 | 合否の記録 |
|---|---|---|---|
| [T01](#t01) | Run Commandによる手動復旧 | 停止からactive・HTTP 200へ復旧 | 未確認 |
| [T02](#t02) | しきい値変更による通知試験 | CPUのOK → ALARM・メール受信 | 未確認 |
| [T03](#t03) | 手動開始したStep Functionsによる復旧 | 結果照会・成功判定・HTTP 200／OK・成功メール | 未確認 |

成功動作は実測結果として記録する一方、元の記録にない正式な合否判定を推測で追加しない。各試験の期待結果と実測結果を分け、スクリーンショットは説明付きで以下に掲載する。画像の識別情報は不透明な単色でマスク済みで、結果・時刻・しきい値は保持している。

<a id="t01"></a>
## T01 Apache停止・Run Commandでの手動復旧

| 項目 | 内容 |
|---|---|
| 目的 | Apache停止後、人がRun Commandを実行して復旧できることを確認する |
| 前提条件 | EC2・Apacheが稼働し、Session Manager接続とRun Command実行が可能 |
| 試験内容・手順 | 停止前を確認 → Session ManagerでApache停止 → 状態とHTTP確認 → Run Commandで起動 → 実行結果と実機HTTPを確認 |
| 期待結果 | 停止時はinactive・HTTP接続失敗。起動コマンド成功後はactive・HTTP 200 |
| 実測結果 | 停止前active・HTTP 200、停止後inactive・curl表示000。Run Commandは成功・ResponseCode=0。復旧後active・HTTP 200 |
| 合否 | 未確認（判定記録なし。上記の成功動作は証跡で確認） |
| 復旧時間 | ログ上のサービス停止→起動は約3分5秒。停止→担当者のHTTP確認は未計測 |
| 考察 | 人が停止操作、Run Commandの起動、実行結果確認、復旧後HTTP確認を担当した |

<details>
<summary>T01の証跡3枚：停止、手動コマンド成功、復旧確認</summary>

**停止前後の比較**：Apacheの稼働状態とHTTP 200を確認し、停止操作後にinactive・接続失敗（000）となった画面。

![T01 停止前後のApache状態とcurl結果](evidence/t01-apache-stopped.png)

**Run Commandの実行結果**：運用者が実行したコマンドのステータス成功、ResponseCode 0、開始・終了時刻を確認。

![T01 手動Run Commandの成功と終了コード](evidence/t01-run-command-success.png)

**復旧後の状態とログ**：active・HTTP 200を確認。journalの停止・起動時刻を所要時間の根拠とした。

![T01 復旧後HTTP 200とサービス停止起動のjournal](evidence/t01-http-recovered.png)

</details>

<a id="t02"></a>
## T02 しきい値変更による通知試験

| 項目 | 内容 |
|---|---|
| 目的 | CPUアラームからSNSメールまでの通知経路を確認する |
| 前提条件 | CPU実データ、CPUアラーム、承認済みSNSメール購読がある |
| 試験内容・手順 | 通常設定80%・OKを確認 → しきい値を一時的に0.5%へ変更 → 状態遷移とメールを確認 |
| 期待結果 | 5分平均の2点が試験しきい値以上となり、OK → ALARM、メール受信 |
| 実測結果 | 5分平均の2点（約0.933%、約0.908%）が0.5%以上となりOK → ALARM。メールを受信。遷移時刻は13:54:36日本時間（メール記載04:54:36 UTC） |
| 合否 | 未確認（判定記録なし。上記の通知動作は証跡で確認） |
| 復旧時間 | 未計測。サービス復旧を対象としない通知試験 |
| 考察 | しきい値変更による通知試験であり、CPU実負荷80%以上の試験ではない。試験後の80%への復元は証跡上確認できない |

<details>
<summary>T02の証跡4枚：通常設定、0.5%への変更、ALARM、メール受信</summary>

**通常設定**：CPUしきい値80%とOK状態、CPUグラフを確認。

![T02 CPUアラームの通常しきい値80%とOK状態](evidence/t02-cpu-alarm-baseline.png)

**通知試験の設定**：しきい値0.5%、5分平均・2データ点による評価条件を確認。

![T02 一時的なしきい値0.5%の設定](evidence/t02-cpu-alarm-test-threshold.png)

**アラーム遷移**：試験用条件を満たしALARMとなったCPUアラームを確認。他アラームのOK表示は、それらの通知試験の証跡には含めない。

![T02 CPUアラームのALARM遷移](evidence/t02-cloudwatch-alarm.png)

**SNSメール受信**：OKからALARMへの遷移、0.5%の条件、評価値と遷移時刻を確認。

![T02 CPUアラームのSNS通知メール](evidence/t02-alarm-email.png)

</details>

<a id="t03"></a>
## T03 Apache停止・Step Functionsによる復旧

| 項目 | 内容 |
|---|---|
| 目的 | 手動開始後のコマンド実行・結果確認・成否判定・通知をワークフローで行えることを確認する |
| 前提条件 | 専用SSM文書・Standard Workflow・SNSが配置済みで、対象EC2がSSMから操作可能 |
| 試験内容・手順 | Session ManagerでApache停止・状態確認 → Step Functionsを手動開始 → 実行履歴・SSM結果・実機HTTP・成功メールを確認 |
| 期待結果 | Wait・GetCommandInvocation・Choiceを経て、SuccessかつResponseCode=0で成功通知。active・HTTP 200・本文OK |
| 実測結果 | 停止時inactive・curl表示000。SSMはStatus=Success・ResponseCode=0、標準出力はactive・HTTP 200・body OK。ワークフロー成功・RecoverySucceeded。実機のactive・HTTP 200と成功メール受信も確認 |
| 合否 | 未確認（判定記録なし。上記の成功経路は証跡で確認） |
| 復旧時間 | 停止→HTTP復帰は未計測 |
| ワークフロー実行時間 | 5.653秒（約6秒）、14:47:34.898 → 14:47:40.551日本時間 |
| 考察 | 人は停止とワークフロー開始を担当。その後はStep Functionsが実行結果の確認・成否判定・通知を担当し、SendCommandの受付だけで成功としていないことを確認した |

<details>
<summary>T03の証跡5枚：停止、結果照会、成功実行、HTTP復帰、成功メール</summary>

**Apache停止**：停止操作後のinactiveとHTTP接続失敗を確認。

![T03 Apache停止後の状態とcurlの000表示](evidence/t03-apache-stopped.png)

**成功経路**：WaitForCommand、GetCommandInvocation、CommandCompleted、NotifySuccessを経てRecoverySucceededに到達したグラフ。

![T03 待機と結果照会を経由した成功経路](evidence/t03-get-command-invocation-success.png)

**実行詳細**：ワークフロー実行時間5.653秒、SSM Status・ResponseCode・標準出力を確認。

![T03 実行時間とSSMのSuccess終了コード0](evidence/t03-step-functions-success.png)

**復旧後の実機確認**：Session Managerでactive・HTTP 200を確認。手動HTTP確認の時刻は記録していない。

![T03 復旧後のApache状態とHTTP 200](evidence/t03-http-recovered.png)

**成功メール**：同じ実行の復旧成功通知と、本文内のSSM実行結果を照合。

![T03 復旧成功のSNSメール](evidence/t03-recovery-email.png)

</details>

## 計測区間の整理

| 試験 | 復旧時間 | 根拠 |
|---|---|---|
| T01 | 約3分5秒（サービス停止→起動） | journalのStopped 05:39:56とStarted 05:43:01の差。起動完了はRun Command終了時刻とも一致 |
| T03 | 未計測（停止→HTTP復帰） | 停止時刻と担当者のHTTP確認時刻を特定できない |

| 別計測 | 実測値 | 区間 |
|---|---|---|
| T03 ワークフロー実行時間 | 5.653秒 | Step Functions開始→終了。この処理内でHTTP 200と本文OKを確認 |

T01・T03とも担当者がHTTP 200を確認した時刻は記録していない。計測区間が異なり各1回のため、両者から短縮率や一般的な復旧性能を算出しない。curlの000はHTTPステータスではなく接続失敗時の表示。

<a id="scope"></a>
## 検証範囲と制約

証跡があるのはCPUメトリクス表示、CPUアラームの通知、手動／ワークフローによるApache復旧成功。以下は実装していても、既存の実機試験では確認していない。

- メモリ・ディスクの実系列表示と通知、Dashboardの実データ表示。
- Apache両ログのCloudWatch到着と7日保持設定。ローカルログ表示とは区別する。
- Scheduler定期起動、復旧失敗・タイムアウト時のメール通知。
- 試験後のCPUしきい値80%への復元、IAM見直し後の実機回帰。

T01〜T03は2026年12月5日の構成に対する記録。現行コードの全動作を保証するものではない。[IAM回帰の確認手順](operations.md#regression)に沿って別の試験として記録する。
