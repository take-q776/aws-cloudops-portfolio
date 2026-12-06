# 基本設計書

## 構成と設計判断

![AWS構成図](architecture.png)

[編集用draw.io・SVGと図の説明](architecture.md)

| 分野 | 採用した構成 | 理由 |
|---|---|---|
| ネットワーク | VPC、1 AZのパブリックサブネット、IGW、EC2のパブリックIPv4 | AWS公開エンドポイントとパッケージ配布先への発信経路を確保し、NAT Gatewayを常設しない。 |
| アクセス | SG受信なし、送信HTTPSのみ。SSM管理、Apacheはループバック待受 | SSH・HTTPの受信を開けず、障害試験と調査を行う。 |
| サーバー | AL2023、t3.micro、暗号化gp3 10 GiB、IMDSv2、T3 Standard | 単一ホストのプロセス・HTTPの異常を切り分ける学習用途に絞る。 |
| メトリクス | CPUはEC2基本監視、メモリ・ルートディスクはAgent | CPUの重複収集と不要な次元・系列を避ける。アラームとDashboardは同じ指標定義を使う。 |
| ログ | Apacheアクセス／エラーログを2グループへ転送、保持7日 | CDKで保存期間を管理し、Agentにはグループ作成・保持変更権限を与えない。 |
| 通知 | アラームと復旧結果でSNSトピックを共用 | 通知先をパラメータで管理し、メール購読承認後に配信する。 |
| 復旧 | 専用SSM文書とStep Functions StandardのAWS SDK統合 | 任意シェルを受け付けず、起動・正常性確認・完了照会・成否判定・通知をLambdaなしで定義する。 |
| 定期起動 | 既存ワークフローをSchedulerから開始、既定DISABLED | 意図しない継続実行を避け、手動開始と同じ復旧条件を使う。 |
| 設定反映 | Agent設定JSONをUserDataと既存EC2向け生成スクリプトで共用 | 新規・既存で監視設定がずれることを防ぐ。既存EC2への反映は明示的に行う。 |

## 監視と復旧の責任分担

資源アラームはCPU・メモリ・ディスクの継続超過をSNSへ通知する。Apache停止を直接検知したり、復旧ワークフローを開始したりはしない。運用者がSSMで調査し、Apache停止と判断した場合に復旧を開始する。

復旧SSM文書は設定検証、起動、`active`確認、HTTP 200と本文`OK`の確認を行う。Step Functionsは`SendCommand`後に待機し、`GetCommandInvocation`の`Success`・`ResponseCode=0`を確認してから成功通知する。失敗・未完了を無制限に待ち続けないよう、照会上限と期限を設ける。

Schedulerは有効化した場合に定刻で起動し、障害の有無は判定しない。正常時にも成功通知が発生する。

## 権限の分離

EC2はSSM通信と監視送信、Step Functionsは対象EC2・復旧文書へのコマンドとSNS通知、Schedulerは対象ステートマシンへの`StartExecution`を担当する。Schedulerの信頼条件は自アカウントと実際に使う`default` Schedule Groupに限定する。EC2にParameter Storeの読み取り権限は付与しない。詳細は[詳細設計](detailed-design.md)に記載する。

## 制約とコスト

単一AZ・単一EC2のため、ホスト・AZ障害時の継続稼働は対象外。ワークフロー全体のハードタイムアウト、手動停止、SNS障害ではフロー内のメール通知を保証できず、実行履歴で確認する。

EC2、EBS、パブリックIPv4、CloudWatch、Step Functions、SNS等は課金対象になり得る。EC2停止中もEBSは残り、ログ保持7日でもリソースは自動削除されない。アプリの`CloudOpsLabStack`とブートストラップ用`CDKToolkit`は別管理とする。

実機で確認した成果と未検証の境界は[試験結果](test-results.md)に集約する。
