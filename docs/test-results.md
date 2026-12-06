# 障害試験結果

実施日：2026年12月5日 ／ リージョン：`ap-northeast-1` ／ 記録した試験回数：**T01・T02・T03それぞれ1回**。

Apache停止時の状態、復旧後のHTTP応答、アラーム遷移、メール通知を実機で確認した。証跡は識別情報を不透明な単色でマスク済みで、試験結果・実測値は保持している。

## T01 Apache停止・Run Commandでの手動復旧

| 項目 | 内容 |
|---|---|
| 目的 | Apache停止後、人がRun Commandを実行して復旧できることを確認する。 |
| 前提条件 | EC2とApacheが稼働し、Session Manager接続とRun Command実行が可能であること。 |
| 実施手順 | 停止前の状態を確認し、Session ManagerでApacheを停止。状態とHTTP応答を確認後、Run Commandで起動し、出力と実機のHTTP応答を確認した。 |
| 期待結果 | 停止時はinactive・HTTP接続失敗。起動コマンドが成功し、復旧後はactive・HTTP 200となる。 |
| 実測結果 | 停止前はactive・HTTP 200、停止後はinactive・curlの表示000。Run Commandは成功・ResponseCode=0。復旧後はactive・HTTP 200。 |
| 復旧時間 | ログ上のサービス停止→起動は約3分5秒。停止から担当者によるHTTP確認までの時間は未計測。 |
| 考察 | 人が停止操作、Run Commandの起動操作、コマンド結果の確認、復旧後のHTTP確認を担当した。 |

証跡：[停止前後](evidence/t01-apache-stopped.png) ／ [Run Command成功](evidence/t01-run-command-success.png) ／ [復旧後のHTTP・journal](evidence/t01-http-recovered.png)

## T02 しきい値変更による通知試験

| 項目 | 内容 |
|---|---|
| 目的 | CPUアラームからSNSメールまでの通知経路を確認する。 |
| 前提条件 | CPUメトリクスに実データがあり、CPUアラームとSNSメール購読が設定されていること。 |
| 実施手順 | 通常のしきい値80%・状態OKを確認。CPUアラームを一時的に0.5%へ変更し、状態遷移と受信メールを確認した。 |
| 期待結果 | 5分平均の2点が試験しきい値以上になるとOKからALARMへ遷移し、メールが届く。 |
| 実測結果 | CPUの5分平均2点（約0.933%、約0.908%）が0.5%以上となり、OK → ALARM。SNSメールを受信し、遷移時刻13:54:36（日本時間、メール記載04:54:36 UTC）を確認した。 |
| 復旧時間 | 未計測。サービス復旧を対象としない通知試験。 |
| 考察 | しきい値変更による通知試験であり、CPUに80%以上の負荷をかけた試験ではない。試験後に80%へ戻したことは証跡上確認できない。 |

証跡：[通常設定](evidence/t02-cpu-alarm-baseline.png) ／ [試験しきい値0.5%](evidence/t02-cpu-alarm-test-threshold.png) ／ [ALARM](evidence/t02-cloudwatch-alarm.png) ／ [通知メール](evidence/t02-alarm-email.png)

## T03 Apache停止・Step Functionsによる復旧

| 項目 | 内容 |
|---|---|
| 目的 | 手動開始後のコマンド実行、実行結果の確認、成否判定、通知をワークフローで行えることを確認する。 |
| 前提条件 | 復旧SSM文書・Standard Workflow・SNSが配置され、対象EC2がSSMから操作可能であること。 |
| 実施手順 | Session ManagerでApacheを停止し、状態とHTTP応答を確認。Step Functionsを手動起動し、実行履歴・SSM結果・メール・実機のHTTP応答を確認した。 |
| 期待結果 | 待機・GetCommandInvocation・Choiceを経て、Status=SuccessかつResponseCode=0で成功通知へ進む。ApacheはactiveとなりHTTP 200と本文OKを返す。 |
| 実測結果 | 停止時はinactive・curlの表示000。SSM結果はStatus=Success・ResponseCode=0、標準出力はactive・HTTP 200・body OK。ワークフローは成功しRecoverySucceededに到達。実機でもactive・HTTP 200を確認し、成功メールを受信した。 |
| 復旧時間 | 停止からHTTP復帰までの時間は未計測。 |
| ワークフロー実行時間 | 5.653秒（約6秒）。14:47:34.898 → 14:47:40.551（日本時間）。 |
| 考察 | 人は停止とワークフロー開始を担当し、開始後はStep Functionsが実行結果の確認・成否判定・通知を担当した。SendCommandの受付だけで成功としていないことを実行履歴で確認した。 |

証跡：[Apache停止](evidence/t03-apache-stopped.png) ／ [Wait・結果照会を経る成功経路](evidence/t03-get-command-invocation-success.png) ／ [実行時間・SSM結果](evidence/t03-step-functions-success.png) ／ [復旧後HTTP](evidence/t03-http-recovered.png) ／ [復旧成功メール](evidence/t03-recovery-email.png)

## 計測区間と結果の扱い

| 試験 | 復旧時間 | 計測の根拠 |
|---|---|---|
| T01 | 約3分5秒（サービス停止→起動） | 復旧後のjournalのStopped 05:39:56とStarted 05:43:01の差。起動完了はRun Command終了時刻とも一致する。 |
| T03 | 未計測（停止→HTTP復帰） | 停止時刻と担当者のHTTP確認時刻を特定できない。 |

| 別計測 | 実測値 | 区間 |
|---|---|---|
| T03 ワークフロー実行時間 | 5.653秒 | Step Functions開始→終了。処理内でHTTP 200と本文OKを確認。 |

T01・T03とも担当者がHTTP 200を確認した時刻は記録していない。計測区間が異なり、試験も各1回のため、両者から短縮率や一般的な復旧性能は算出しない。curlの`000`はHTTPステータスコードではなく、接続失敗時の表示である。各試験の成功動作は上記の実測として示し、記録のない総合合否は未確認とする。

## 検証範囲

CPUメトリクスのグラフ表示、CPUアラームの通知、Apacheの復旧成功を確認した。メモリ・ディスクの実系列表示／通知、ApacheログのCloudWatch到着／7日保持、Dashboardの実データ表示、Scheduler定期起動、失敗・タイムアウト時のメール通知は実機証跡がなく、実績に含めない。ローカルログ表示やアラーム一覧のOK表示だけでは、ログ収集・通知を確認したことにはしない。

T01〜T03は2026年12月5日の構成に対する記録であり、その後のIAM見直し後の実機回帰試験は未実施。現在のコードの全動作を保証する記録ではない。再確認する項目は[監視手順](monitoring-operations.md)と[復旧手順](recovery-operations.md)に記載する。
