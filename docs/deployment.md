# 環境構築・動作確認・削除手順

[README](../README.md) / [設計](design.md) / [運用](operations.md) / [試験結果](test-results.md)

ローカルPCのBashで順に実行する。

## 目次

[前提](#prerequisites) · [取得](#clone) · [ローカル検証](#local-validation) · [AWS認証](#authentication) · [デプロイ](#deploy) · [動作確認](#verify) · [削除](#cleanup) · [エラー調査](#troubleshooting)

<a id="prerequisites"></a>
## 1. 必要なツールと前提条件

| 導入方法 | ツール | 確認済みバージョン |
|---|---|---|
| 事前 | Node.js / npm | 26.14.0 / 11.21.3 |
| 事前 | AWS CLI | 2.43.2 |
| 事前 | Git / Bash | 2.53.0 / 5.3.9 |
| npm ci | CDK CLI / aws-cdk-lib | 2.1149.0 / 2.278.0 |
| npm ci | TypeScript / Jest | 7.0.2 / 30.5.2 |

CDKはnpxで実行する。検証用アカウント・デプロイ権限・通知先が必要。EC2等は課金対象。

<a id="clone"></a>
## 2. リポジトリ取得

```bash
git clone https://github.com/take-q776/aws-cloudops-portfolio.git
cd aws-cloudops-portfolio
npm ci
```

<a id="local-validation"></a>
## 3. ローカル検証（AWSリソースを作らない）

```bash
npm run build # 型検査
npm run test -- --runInBand # テスト
npx cdk synth CloudOpsLabStack --lookups=false
```

期待結果：終了コード0、cdk.outへテンプレート生成。

<a id="authentication"></a>
## 4. AWS CLI認証と対象確認

認証は`aws login`を使用。AWS CLI 2.32.0以降と`SignInLocalDevelopmentAccess`相当のIAM権限が必要。[公式手順](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html)

```bash
aws configure set region ap-northeast-1 --profile portfolio
aws login --profile portfolio
aws sts get-caller-identity --profile portfolio
aws configure get region --profile portfolio
```

ブラウザでIAM主体を選び、Account・Arn・リージョンを確認する。期限切れは同じログインを再実行。出力は公開しない。

**IAM Identity Center利用時は、上のaws loginだけを次に置き換える：**

```bash
aws configure sso --profile portfolio  # 初回設定
aws sso login --profile portfolio
```

リージョン設定・対象確認は共通。期限切れはsso loginを再実行する。

<a id="deploy"></a>
## 5. Bootstrap・差分確認・デプロイ（AWSを変更する）

### 5.1 初回のBootstrap

CDKToolkit未作成の場合のみ実行する。

```bash
portfolio_account_id=$(aws sts get-caller-identity --profile portfolio --query Account --output text)
npx cdk bootstrap "aws://$portfolio_account_id/ap-northeast-1" --profile portfolio
unset portfolio_account_id
```

CDKToolkitは別スタック。既定のCloudFormation実行ロールはAdministratorAccess。既存共有基盤の変更を避け、共有利用の権限は別途設計する。

### 5.2 差分と入力の確認

```bash
npx cdk diff CloudOpsLabStack --profile portfolio --method template
```

IAM拡大・削除、AMI・UserData更新によるEC2再起動／置換を確認。変更セットを作らないため置換判定は概算。

### 5.3 デプロイ

必須のNotificationEmailを入力し、差分・承認内容を確認する。

```bash
read -r -s -p '通知先メール: ' portfolio_email
printf '\n'
npx cdk deploy CloudOpsLabStack --profile portfolio \
  --parameters "CloudOpsLabStack:NotificationEmail=$portfolio_email" \
  --require-approval broadening
unset portfolio_email
```

<details>
<summary>任意：Schedulerを有効化する</summary>

既定はDISABLED・毎日09:00 JST。recoveryScheduleEnabled=trueで有効化し、recoveryScheduleExpressionで式を変更できる。

```bash
# 例：18:30起動のテンプレート生成
npx cdk synth CloudOpsLabStack --lookups=false \
  -c recoveryScheduleEnabled=true \
  -c 'recoveryScheduleExpression=cron(30 18 * * ? *)' \
  --output /tmp/cloudops-scheduler-enabled
```

適用時は同じcontextをdiff・deployに指定。正常時も起動・通知する。contextを省くとデプロイ時に無効へ戻る。

</details>

<a id="verify"></a>
## 6. デプロイ後の追加作業・動作確認

1. CloudFormationのCREATE_COMPLETE／UPDATE_COMPLETEとOutputsを確認する。
2. SNS購読確認メールを承認する。
3. [SSM接続](operations.md#connect)後、EC2内で`sudo cloud-init status --wait`の完了を待ち、以下を確認する。

| 確認対象・手順 | 期待結果 |
|---|---|
| [Apache](operations.md#health) | active、HTTP 200、本文OK |
| [メトリクス・Dashboard](operations.md#monitoring) | 対象EC2の3系列とアラーム状態を表示 |
| [ログ](operations.md#logs) | access・errorの到着、保持7日 |
| [復旧ワークフロー](operations.md#recovery) | Success・終了コード0、HTTP正常、成功メール |

既存EC2の更新時のみ[Agent設定を反映](operations.md#agent)する。

<a id="cleanup"></a>
## 7. 環境の削除と残存リソースの確認

証跡を保存し、対象アカウント・スタックを確認する。

```bash
npx cdk destroy CloudOpsLabStack --profile portfolio
# 削除履歴を確認。同名履歴は時刻も照合
aws cloudformation list-stacks --profile portfolio --region ap-northeast-1 \
  --stack-status-filter DELETE_COMPLETE \
  --query "StackSummaries[?StackName=='CloudOpsLabStack'].[StackName,StackStatus,DeletionTime]" \
  --output table
```

失敗時はCloudFormationイベントを調べ、完了後も以下を照合する。

| 対象 | 確認点 |
|---|---|
| アプリ資源 | EC2終了・EBS削除・IPv4解放、VPC一式・アラーム・Dashboard・ログ・SNS・SSM文書・ワークフロー・Schedule・アプリIAMの削除 |
| CDKToolkit | 別管理のS3・ECR等が残る。共有基盤は削除しない |

停止中もEBS等は課金され、ログ保持7日は自動撤去ではない。請求反映後も対象期間・サービスの費用を確認する。

<a id="troubleshooting"></a>
## 8. 構築時のエラー

| 症状 | 対処 |
|---|---|
| npm ci・build失敗 | Node/npmとロックファイルを確認し、npm ciで再取得 |
| 認証期限切れ | `aws login --profile portfolio`で再認証。SSO方式は4章参照 |
| AccessDenied | プロファイル・ロール・IAM権限を確認 |
| 固定名の競合 | 競合する資源の所属スタックを確認 |
| SSM・Apacheの異常 | [初期化・接続を調査](operations.md#troubleshooting)。cloud-init完了も確認 |
