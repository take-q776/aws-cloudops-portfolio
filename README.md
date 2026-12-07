# AWS CloudOps｜EC2上のApache復旧を自動化

AWS CDK v2・TypeScriptで、運用者が手動でStep Functionsを開始した後の**Apache起動・正常性確認・SNSでの結果通知を自動化**する環境を構築しました。CloudWatchはEC2のCPU・メモリ・ルートディスク使用率を監視し、アラームをSNSへ通知します。

## 作成目的

これまでのAWS構築・監視運用・運用自動化の実務経験を活かし、要件定義から設計・構築・障害試験までを一貫して実施することを目的としました。

- AWS CDKによるインフラ構築のコード化と再現性の確保
- CloudWatchによるリソース監視・障害通知
- Systems Manager・Step Functionsによる復旧作業の自動化
- セキュリティとコストを考慮したAWS環境の設計
- 実機試験による設計・実装内容の検証

## AWS構成図

![AWS CloudOpsのサービス配置と接続](docs/architecture.png)

運用者が開始 → SSMでApache起動・HTTP応答確認 → Step Functionsで実行結果を判定 → SNSで通知

[構成図を拡大](docs/architecture.png) / [編集用draw.io](docs/architecture.drawio)

## 実機で確認したこと

2026年12月5日、東京リージョンで各1回実施しました。

| 試験 | 確認した結果 |
|---|---|
| [T01 Run Commandによる手動復旧](docs/test-results.md#t01) | Apache停止後、Run Commandが成功し、active・HTTP 200へ復旧。[復旧後の証跡](docs/evidence/t01-http-recovered.png) |
| [T02 CPUしきい値変更による通知試験](docs/test-results.md#t02) | しきい値を0.5%へ変更し、OK → ALARMとSNSメール受信を確認。[通知メールの証跡](docs/evidence/t02-alarm-email.png) |
| [T03 Step Functionsによる復旧](docs/test-results.md#t03) | 手動開始後、終了コード0、HTTP 200、応答本文「OK」、成功メール受信を確認。[実行結果](docs/evidence/t03-step-functions-success.png)・[成功メール](docs/evidence/t03-recovery-email.png) |

ローカル検証：AWSを呼ばないJest 37件（テンプレート・復旧分岐・模擬シェル）が成功しています。

## 設計で工夫した点

- **復旧判定**：SSMのコマンド受付後に実行結果を照会し、復旧文書内でHTTP 200と応答本文「OK」まで検証します。受付やサービス起動だけで復旧完了と誤判定することを防ぎます。
- **アクセス管理**：EC2の受信ポートを開けず、SSMで接続・コマンド実行を行います。SSH鍵の管理や、外部からのSSH接続を不要にするためです。
- **構成と費用**：Apacheの停止・復旧の検証に目的を絞り、EC2を1台とし、NAT Gatewayを省きました。リソース数と費用を抑える一方、EC2・AZの単一障害点は残ります。

## 詳細資料

使用技術：AWS CDK v2（TypeScript）／VPC・EC2・EBS／CloudWatch／Systems Manager／Step Functions Standard／SNS／IAM／EventBridge Scheduler。

- [設計書](docs/design.md)：構成・設定値・技術選定・IAM・制約
- [構築・削除手順](docs/deployment.md)：環境準備からデプロイ・動作確認・撤去まで
- [運用手順](docs/operations.md)：接続・監視・復旧・障害調査
- [試験結果・証跡](docs/test-results.md)：期待結果・実測結果・計測条件・確認範囲