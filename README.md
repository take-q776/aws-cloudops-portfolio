# AWS CloudOps ポートフォリオ

## プロジェクト概要

AWS CDK・TypeScriptで、EC2上のApacheを監視し、**手動開始後の復旧操作・正常性確認・結果通知を自動化**した運用検証環境です。東京リージョンのEC2 1台を対象に、SSMで起動処理を実行し、Step Functionsが完了を判定します。

実機試験で、Run Commandによる手動復旧、CPUアラームのメール通知、Step Functionsによる復旧を確認しました。

## 作成目的

AWSの設計・構築から監視、調査、復旧までの運用を実践するために作成しました。コマンド受付とサービス復旧を分けて確認し、繰り返す結果確認・成否判定・通知をワークフローへまとめました。

## AWSアーキテクチャ構成図

![AWS CloudOpsのサービス配置と接続](docs/architecture.png)

[拡大PNG](docs/architecture.png) / [編集用draw.io](docs/architecture.drawio) / [図の説明](docs/design.md#architecture)

EC2への受信は許可せず、SSM（Systems Manager）で管理します。CloudWatch等のマネージドサービスはVPCの外にあります。IGWは外向き通信の出口です。処理の順序は下記のフロー図で示します。

## 使用技術と各サービスの役割

| 技術 | このシステムでの役割 |
|---|---|
| CDK v2・TypeScript・CloudFormation | ネットワーク、IAM、監視、復旧フローの構成管理 |
| VPC・IGW・EC2・EBS | Apache用の単一サーバー基盤と外向きHTTPS経路 |
| AL2023・Apache・シェル | ローカルHTTP応答と起動・正常性確認 |
| CloudWatch・Agent・Logs | 資源監視、Apacheログ転送、Dashboard |
| Systems Manager | Session Managerで接続、Run Commandで復旧コマンド実行 |
| Step Functions Standard・SNS | 待機・結果照会・分岐の制御とメール通知 |
| Scheduler・IAM・Jest | 任意の定期起動、用途別権限、ローカル検証 |

AgentはEC2内でメモリ・ディスク・ログを収集するプログラムです。

## 実装した機能

- **基盤**：1 AZ（リージョン内の独立した設備群）、パブリックサブネット1つ、t3.micro 1台、暗号化gp3 10 GiB。UserDataでApacheと監視Agentを設定。
- **監視**：CPU・メモリ・ルートディスク80%以上の継続超過アラーム、Apacheの2ログを7日保持、Dashboard。
- **運用自動化**：専用SSM文書で復旧し、Step Functionsが成功・失敗を通知。Schedulerは実装済み・既定無効。

## 技術選定理由・設計上の工夫

| 判断 | 利点 | 制約 |
|---|---|---|
| SSM管理＋受信ポートなし | SSH鍵や外部HTTP公開が不要 | Agent・IAM・通信経路に依存 |
| SendCommand後に結果照会 | 受付だけで成功とせず、HTTP 200と本文OKまで確認 | 待機回数・時間・失敗処理が必要 |
| Standard WorkflowのSDK統合 | Lambdaなしで待機と成否分岐を定義、履歴で追跡 | 状態遷移に課金、全体停止時の通知は保証しない |
| 単一EC2＋NAT Gatewayなし | 小規模な検証構成に絞れる | 単一障害点とパブリックIPv4が残る |

[詳細な設定値・権限・設計根拠](docs/design.md)

## 監視・障害対応・復旧処理の流れ

**監視・通知**：資源使用率の継続超過を通知します。Apache停止の直接検知ではありません。

```mermaid
flowchart LR
    Metrics["EC2標準CPU<br/>Agentのメモリ・ディスク"] --> Alarm["CloudWatch Alarm"]
    Alarm -->|"ALARM遷移"| SNS["SNSメール"]
    SNS --> Human["運用者が調査"]
```

**障害復旧**：人がApache停止を確認し、手動で開始します。アラームからワークフローへの自動起動はありません。

```mermaid
flowchart TD
    Human["運用者が開始"] --> SF["Step Functions"]
    SF --> SSM["SSMで起動・HTTP確認"]
    SSM --> Poll["待機・実行結果照会"]
    Poll --> Judge{"成否判定"}
    Judge -->|"成功"| OK["SNS成功通知"]
    Judge -->|"失敗・上限到達"| NG["SNS失敗通知"]
```

照会は5秒間隔・最大24回、処理期限3分、全体上限5分。[監視フローと操作手順](docs/operations.md) / [成功・失敗判定の詳細](docs/design.md#workflow)

## 障害試験結果

2026年12月5日、ap-northeast-1で各1回記録しました。

| 試験 | 確認した結果 |
|---|---|
| [T01 手動復旧](docs/test-results.md#t01) | Run Command成功後、active・HTTP 200へ復旧。サービス停止→起動は約3分5秒 |
| [T02 しきい値変更による通知試験](docs/test-results.md#t02) | CPUしきい値を0.5%へ変更し、OK → ALARMとメール受信を確認 |
| [T03 Step Functions復旧](docs/test-results.md#t03) | 手動開始後、SSMのSuccess・終了コード0、HTTP 200／OK、成功メールを確認。実行時間5.653秒 |

T01はサービス停止から起動、T03はワークフローの開始から終了を計測しています。[試験結果と12枚の証跡](docs/test-results.md)に、計測の根拠をまとめています。

ローカルでは、AWSを呼ばないJest 37件（テンプレート・復旧分岐・模擬シェル）が成功しています。

## 環境構築・デプロイ・動作確認手順

[構築・削除手順](docs/deployment.md)で、ツール、AWS認証、パラメータ、コマンドの意味を確認できます。

<details>
<summary>ローカル検証コマンドと構築の流れ</summary>

```bash
# 取得とローカル検証（AWSリソースを作らない）
git clone https://github.com/take-q776/aws-cloudops-portfolio.git
cd aws-cloudops-portfolio
npm ci
npm run build
npm run test -- --runInBand
npx cdk synth
```

AWS認証後にbootstrap → diff → NotificationEmailを指定してdeploy → SNS購読承認 → SSM・HTTP・監視の確認を行います。環境が不要になったらdestroyし、残存リソースを確認します。AWSに変更するコマンドと注意点は[構築手順](docs/deployment.md#deploy)・[削除手順](docs/deployment.md#cleanup)を参照してください。

</details>

## セキュリティ対策

EC2の受信なし・送信TCP 443、IMDSv2必須、EBS暗号化、SSH鍵なし。復旧対象と通知先を固定し、Schedulerには対象ワークフローの開始だけを許可します。実通知先はソースへ書かず、証跡の識別情報はマスクしています。[IAM設計](docs/design.md#iam)

## コスト最適化

EC2 1台、カスタムメトリクス2系列、ログ保持7日、T3 Standardとし、NAT Gatewayを省いて構成と保存量を抑えています。EC2停止中も残るEBS等の費用と、検証終了後の削除対象は[コスト設計](docs/design.md#cost)・[削除手順](docs/deployment.md#cleanup)にまとめています。

## ディレクトリ構成

```text
bin/        CDKアプリの入口
lib/        基盤・監視・IAM・復旧ワークフロー
assets/     Agent設定と復旧シェル
scripts/    既存EC2向けAgent設定スクリプトの生成
test/       テンプレート・制御・シェルのテスト
docs/       設計・構築・運用・試験結果、構成図、evidence/
```

## 詳細資料へのリンク

| 確認したいこと | 資料 |
|---|---|
| なぜこの構成か、設定値・権限は何か | [設計書](docs/design.md) |
| 同じ環境を構築・削除するには | [構築・削除手順](docs/deployment.md) |
| 接続、監視、復旧、失敗調査を行うには | [運用手順](docs/operations.md) |
| 実機で何を確認したか | [試験結果・証跡](docs/test-results.md) |

## 構成上の制約

単一AZ・単一EC2の学習用構成です。可用性や通知に関する制約は[設計書](docs/design.md#limits)、実機で確認した範囲は[試験結果](docs/test-results.md#scope)に記載しています。
