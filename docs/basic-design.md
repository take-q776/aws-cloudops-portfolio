# 基本設計書｜監視・復旧の責任分担
設計版 1.5 ｜ 対象要件 R1〜R10、拡張 X1

## 現在の実装と将来計画
今回の実装は基盤、3資源指標の監視とSNSメール通知、Apacheのアクセス／エラーログ転送、Dashboard、復旧専用SSM文書、手動起動とSchedulerからの定期起動で共用するStep Functions Standard。Schedulerは常設・既定DISABLEDとする。HTTP死活監視、停止専用SSM文書、CloudWatchアラーム起点のEventBridgeルールは将来計画として残す。2026年12月5日にT01（Run Command手動復旧）、T02（CPUしきい値0.5%の通知試験）、T03（Step Functions手動起動による復旧）を各1回分確認した。CPUメトリクス表示とCPU通知は確認済みだが、メモリ・ディスクの実系列／通知、ApacheログのCloudWatch到着・7日保持、Scheduler定期起動、復旧失敗・タイムアウト通知は未確認。今回のIAM変更後の実機回帰は未実施。実績と計測区間は[試験結果](test-results.md)に記録する。

## 構成と採用理由
| 層 | 設計 | 判断理由・制約 |
|---|---|---|
| ネットワーク | 東京の1 AZ、専用VPCとパブリックサブネット各1個。ルートをIGWへ設定。EC2に自動割当のパブリックIPv4を1個付与 | EC2からAWS公開エンドポイントとパッケージ配布先へ発信できる。NATや複数の有料Interface Endpointを常設せずに済む。IPv4自体には時間料金がかかる |
| アクセス | SG受信0件。送信はHTTPS。SSM Agentが開始する通信を利用。Apacheはループバックで待受 | 管理ポートとWebポートの受信開放を避け、SSMから同じ手順で検証できる |
| サーバー | AL2023、t3.micro、暗号化gp3、Apache、SSM Agent、CloudWatch Agent | 1ページを返す検証に限定し、OS・プロセス・HTTPを同一ホストで切り分ける。ホスト喪失時はCDKで再作成 |
| 監視 | CPUはEC2基本監視。メモリとルートディスクはAgent。CPU・メモリ・ディスクに80%以上の継続超過アラームを設定。HTTP死活監視は将来計画 | CPUの重複収集と余分な系列を避ける。現時点では資源使用率を監視し、Apache停止そのものは判定しない |
| 通知 | CloudWatchアラームからSNSメール。宛先はNotificationEmailパラメータで受け取り、購読確認後に配信。Step Functionsも同じトピックへ復旧成功・失敗を通知 | 通知先は1か所。件名とアラーム名で資源異常、HTTP異常、復旧結果を区別 |
| 操作 | 復旧専用SSM文書でApacheの起動・active確認・HTTP 200/OK確認を行う。停止専用文書は将来計画、現状の障害試験はSession Managerから停止 | 復旧ロールに停止や任意シェル実行を許さず、手動試験とワークフローで同じ復旧条件を使える |
| 制御 | 手動起動のStep Functions StandardがRun Commandを発行し、WaitとChoiceで実行完了を確認。5秒間隔・最大24回、処理期限3分、各API 10秒、全体5分 | コマンド受付と復旧完了を区別でき、履歴から失敗箇所と時間を説明できる |
| 定期起動 | aws-schedulerのCfnScheduleで既存stateMachineArnを参照。入力{}、FlexibleTimeWindow=OFF、再試行0回。recoveryScheduleEnabled=trueだけENABLED。recoveryScheduleExpressionで式を上書き、既定cron(0 9 * * ? *)・Asia/Tokyo | 未指定／falseでもScheduleは作成しDISABLED。専用ロールはscheduler.amazonaws.comを信頼し、SourceAccountと実際に使うdefault Schedule GroupのSourceArnを条件にする。対象へのstates:StartExecutionだけを許可。定期起動は障害有無に関係なく復旧処理を開始する |
| 可視化 | CloudWatch Dashboardに3資源指標のグラフと3アラームの状態を表示 | アラームと同一のMetricオブジェクトを利用して次元・周期の不一致を避ける |
| 設定反映 | Agent設定JSONをGit管理し、UserDataと既存EC2向け生成スクリプトで共用 | UserData変更だけでは既存EC2に再適用されない。Session Managerから同じ設定を適用する |
| IaC | CDK v2 TypeScript、アプリ用スタック1つ。シェル・Agent設定もGit管理 | 構成・権限・しきい値をdiffでレビューでき、不要時に一括撤去できる |

## 障害別の動作
| 観測 | 一次対応 | 復旧完了の判定 |
|---|---|---|
| CPU・メモリ・ディスク高騰 | SNS通知後、運用者がSSMで負荷や容量を調査。Apacheの自動操作は行わない | 当該指標がしきい値を下回りOK |
| 手動で確認したApache停止・HTTP異常 | 運用者がステートマシンを空入力で起動。HTTP死活アラームとアラーム起点のEventBridge起動は未実装 | SSM文書でactive・HTTP 200/OKを確認し、GetCommandInvocationがSuccessかつResponseCode=0。成功SNS通知後Succeed |
| Apache起動・HTTP確認失敗 | 失敗メールとCommand IDを確認。journalctlとApache設定を確認 | 原因修正後に再実行、上と同じ条件を確認 |
| 復旧コマンドの未完了・タイムアウト | API Taskの10秒上限、SSMの配信待ち60秒・実行45秒、24回または3分の照会上限で失敗通知しFail | Command ID・最終状態・失敗段階から原因を調査し、状態確認後に手動再実行 |
| EC2停止・データ欠損 | 欠損からApacheを起動しない。最終データ時刻、EC2状態、SSM接続、Agentを確認。HTTP監視timerは将来計画 | 新しいサンプルが継続到着。基本版では欠損の専用メールは対象外 |


Apacheのアクセスログとエラーログを、それぞれ /portfolio/apache/access と /portfolio/apache/error に転送し、両方の保持期間を7日とする。CDKで保持を管理し、Agentにはロググループの作成・保持変更権限を与えない。1週間の試験を振り返れる長さに絞り、取り込み量と保存量を抑える。費用見積もりにはログ取り込み・保存料金も加える。

## コストの見方
東京・Linuxオンデマンド、無料枠とクレジットを見込まず試算する。EC2は検証日に起動し、設定を残す間は停止、最終日に削除する。EBSは停止中も課金対象。自動割当IPv4は停止時に解放される。T3はStandardクレジットを指定する。

| 見積項目 | 1週間試験の入力例 |
|---|---|
| EC2・IPv4 | 合計12時間稼働なら「t3.micro東京時間単価 × 12」。IPv4は0.005 USD/時 × 12 ＝ 0.06 USD |
| EBS | gp3 10 GiBを7日保持。容量月単価 × 10 × 7/30で概算 |
| CloudWatch | 現実装はカスタム系列2本（メモリ、ルートディスク）、標準アラーム3個、Dashboard 1個、Apacheの2ロググループ。メトリクス送信期間、ログ取り込み・保存量を見積もる。HTTP系列と4個目のアラームは将来計画 |
| その他 | Step Functions Standardの状態遷移、SNS配信、Schedulerの呼び出し、必要に応じデータ転送等。Schedulerを有効化すると正常時も起動するため、定期実行回数を費用見積もりに含める |
デプロイ前にPricing Calculatorで東京を指定して総額を控え、撤去後に請求データの反映を待って実績と比較する。固定の総費用は想定しない。

## 公式資料
- [SSM Agentの通信要件](https://docs.aws.amazon.com/systems-manager/latest/userguide/troubleshooting-ssm-agent.html)
- [CloudWatch料金](https://aws.amazon.com/cloudwatch/pricing/)・[IPv4料金](https://aws.amazon.com/vpc/pricing/)・[見積もり](https://calculator.aws/)
- [Step Functions AWS SDK統合](https://docs.aws.amazon.com/step-functions/latest/dg/supported-services-awssdk.html)

## 構成図
現在実装した構成を示す。CPUの点線はEC2サービス側からの基本メトリクス配信。SSMへの矢印は接続を開始する側を示す。手動復旧と既定無効のSchedulerを含む。HTTP死活監視・アラーム起点のEventBridgeルールは将来計画で含めない。
```mermaid
flowchart TD
  subgraph Tokyo["東京 ap-northeast-1"]
    subgraph Net["VPC 10.0.0.0/16"]
      subgraph Pub["パブリックサブネット 10.0.1.0/24・1 AZ"]
        EC["EC2 / AL2023 / Apache / CloudWatch Agent"]
        Disk[("暗号化 EBS gp3 10 GiB")]
        EC --- Disk
      end
      EC -->|外向き HTTPS| IGW["Internet Gateway"]
    end
    IGW -->|アクセスログ・エラーログ| LOG["CloudWatch Logs / 2グループ / 7日保持"]
    IGW -->|メモリ・ルートディスク| CW["CloudWatch Metrics / 3 Alarms"]
    EC -. CPU 基本監視 .-> CW
    IGW -->|Agent が接続| SSM["Systems Manager"]
    CW -->|80%以上の継続超過| SNS["SNS / パラメータで通知先指定"]
    CW --> DASH["CloudWatch Dashboard / 3指標・アラーム状態"]
    SCH["EventBridge Scheduler / 既定DISABLED / JST 09:00"] -->|専用IAMロール / StartExecution / 入力空JSON| SF
    SF["Step Functions Standard / 手動・定期起動で共用"] -->|SendCommand・GetCommandInvocation| SSM
    SF -->|復旧成功・失敗| SNS
  end
  SNS -->|メール / 購読承認後| OP["運用者"]
  OP -->|Session Manager / Agent設定・障害試験| SSM
  OP -->|空入力で復旧開始| SF
```
