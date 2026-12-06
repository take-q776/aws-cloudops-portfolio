# 環境構築・動作確認・削除手順

[README](../README.md) / [設計](design.md) / [運用](operations.md) / [試験結果](test-results.md)

検証用AWSアカウントで環境を構築・確認・削除する手順。ローカル検証と、AWSリソースを作成・変更・削除する操作を分けて記載する。

## 目次

[前提](#prerequisites) · [取得](#clone) · [ローカル検証](#local-validation) · [AWS認証](#authentication) · [デプロイ](#deploy) · [動作確認](#verify) · [削除](#cleanup) · [エラー調査](#troubleshooting)

<a id="prerequisites"></a>
## 1. 必要なツールと前提条件

コマンドはローカルPCのBash（Linux・macOS・WSL等）から実行する。以下はローカル検証に使用したバージョンで、依存関係はpackage-lock.jsonで固定する。

| ツール | 確認環境・用途 |
|---|---|
| Node.js / npm | 26.14.0 / 11.21.3。CDKアプリ・テストの実行 |
| AWS CDK CLI / aws-cdk-lib | 2.1149.0 / 2.278.0。CLIはプロジェクト内のものをnpxで使用 |
| TypeScript / Jest | 7.0.2 / 30.5.2 |
| AWS CLI | v2（確認環境2.43.2）。認証・アカウント確認・運用操作 |
| Git / Bash | 確認環境2.53.0 / 5.3.9 |

AWSアカウント、東京リージョンの利用権限、SNSメールを受信できる宛先が必要。SSOを使う場合は利用可能なIAM Identity Center設定を事前に用意する。CDKの実行者にはCloudFormation、IAM、各対象サービスの作成・更新権限が必要で、EC2のノードロールとは分離する。

<a id="clone"></a>
## 2. リポジトリ取得

```bash
# リポジトリを取得して、そのルートへ移動する
git clone https://github.com/take-q776/aws-cloudops-portfolio.git
cd aws-cloudops-portfolio
# ロックファイルどおりに依存関係をインストールする
npm ci
```

以降のnpm・CDKコマンドはこのディレクトリから実行する。Node.js・npm・AWS CLIは`node --version`、`npm --version`、`aws --version`で確認できる。

<a id="local-validation"></a>
## 3. ローカル検証（AWSリソースを作らない）

```bash
# TypeScriptを型検査する（noEmit設定）
npm run build
# テンプレート・復旧分岐・模擬コマンドのテストを実行する
npm run test -- --runInBand
# CloudFormationテンプレートをcdk.outへ生成する
npx cdk synth CloudOpsLabStack --lookups=false
```

期待結果は終了コード0。テンプレートの主な確認点はEC2・サブネット各1つ、NATなし、受信ルールなし、アラーム3つ、ロググループ2つ・保持7日、Standard Workflow、復旧SSM文書、SchedulerのDISABLED。メールアドレスの実値はsynthには不要。

ローカルテストは合成テンプレートと制御ロジックを検証する。AWS上の接続・通知は[デプロイ後の動作確認](#verify)で確認する。

<a id="authentication"></a>
## 4. AWS CLI認証と対象確認

既存の認証プロファイルを`portfolio`という名前で用意する。以下はIAM Identity Centerを利用できる環境での例。

```bash
# 初回だけ：SSOの開始URL・リージョン・利用アカウント／ロール等を対話設定する
aws configure sso --profile portfolio
# サインインする。セッション期限切れ時も再実行する
aws sso login --profile portfolio
# 操作リージョンと実際の認証先を確認する
aws configure set region ap-northeast-1 --profile portfolio
aws sts get-caller-identity --profile portfolio
```

SSO以外では、利用可能な一時認証情報で同名のプロファイルを構成する。[AWS CLIの認証設定](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-authentication.html)を参照する。アクセスキー・トークン・CLI設定はリポジトリへ保存しない。`get-caller-identity`のアカウント・ロールが意図した検証先であることを確認し、出力を公開資料へ貼らない。アプリのリージョンはコード上もap-northeast-1で固定している。

<a id="deploy"></a>
## 5. Bootstrap・差分確認・デプロイ（AWSを変更する）

### 5.1 初回のBootstrap

```bash
# 確認済みアカウントを変数へ取得し、東京を明示してCDK基盤を用意する
portfolio_account_id=$(aws sts get-caller-identity --profile portfolio --query Account --output text)
npx cdk bootstrap "aws://$portfolio_account_id/ap-northeast-1" --profile portfolio
unset portfolio_account_id
```

`CDKToolkit`という別スタックに資産用S3等を作る。同一アカウント・リージョンに利用可能なBootstrapがあれば再作成は不要。既定ではCloudFormation実行ロールにAdministratorAccessが付くため、共有・本番環境では実行ポリシーを別途設計する。共有のCDKToolkitの設定を変更しない。[Bootstrapの仕様](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-bootstrap.html)

### 5.2 差分と入力の確認

```bash
# デプロイ済みテンプレートと比較する。変更セットは作らない
npx cdk diff CloudOpsLabStack --profile portfolio --method template
```

初回は新規リソースの一覧、更新時は置換・削除・IAM差分を確認する。`--method template`は置換判定の精度に制約があるため、重要な更新では変更セットも確認する。特に最新AMIの参照、UserData変更、固定名のロググループ・SSM文書の競合に注意する。[diffの仕様](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-diff.html)

| 入力 | 指定方法 | 既定 |
|---|---|---|
| NotificationEmail | CloudFormationパラメータ、必須 | なし |
| recoveryScheduleEnabled | CDK context。trueだけ有効 | DISABLED |
| recoveryScheduleExpression | CDK context | cron(0 9 * * ? *)、Asia/Tokyo |

### 5.3 デプロイ

```bash
# 実通知先をソースやコマンド履歴へ直接書かず、対話入力する
read -r -s -p '通知先メール: ' portfolio_notification_email
printf '\n'
npx cdk deploy CloudOpsLabStack --profile portfolio \
  --parameters "CloudOpsLabStack:NotificationEmail=$portfolio_notification_email" \
  --require-approval broadening
unset portfolio_notification_email
```

このコマンドは実際にAWSリソースを作成・更新する。端末の差分・承認内容を確認して進める。入力した宛先を含む実行ログや購読情報は公開しない。[deployの仕様](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html)

定期起動は手動試験中は無効のままとする。contextの使い方は次のローカル生成で確認できる。

```bash
# 有効化する構成を生成するだけで、AWS上のScheduleは変更しない
npx cdk synth CloudOpsLabStack --lookups=false \
  -c recoveryScheduleEnabled=true \
  -c 'recoveryScheduleExpression=cron(30 18 * * ? *)' \
  --output /tmp/cloudops-scheduler-enabled
```

AWSへ適用する場合は同じcontextをdiff・deployにも指定する。正常時も復旧処理と成功通知が走るため、用途を確認してから有効化する。指定を省いてデプロイすると既定の無効設定へ戻る。

<a id="verify"></a>
## 6. デプロイ後の追加作業・動作確認

1. CloudFormationでCREATE_COMPLETE／UPDATE_COMPLETEを確認し、OutputsのInstanceId、TopicArn、DashboardName、StateMachineArn、RecoveryDocumentNameを確認する。
2. 宛先へ届くSNS購読確認メールを承認する。承認前はアラーム・復旧結果のメールは届かない。
3. [接続手順](operations.md#connect)でSSMからEC2へ接続し、cloud-init完了、Apacheのactive、HTTP 200と本文OKを確認する。パブリックIPのブラウザ表示は確認方法に使わない。
4. [監視確認](operations.md#monitoring)・[ログ確認](operations.md#logs)で、実データと次元、両ログ到着、保持7日、Dashboardを別々に確認する。
5. 既存EC2の更新では[Agent反映](operations.md#agent)を行い、[復旧手順](operations.md#recovery)でコマンド完了・HTTP・メールを確認する。

cloud-initが終わる前に復旧試験を始めない。実行履歴・時刻・期待値・実測を記録し、既存のT01〜T03の記録は上書きせず別試験として残す。

<a id="cleanup"></a>
## 7. 環境の削除と残存リソースの確認

必要な証跡を保存し、対象アカウントとスタックを再確認してから実行する。

```bash
# アプリの管理リソースを削除する。確認プロンプトを読んで実行する
npx cdk destroy CloudOpsLabStack --profile portfolio
# 削除完了の履歴を確認する（同名履歴が複数ある場合は削除時刻も照合する）
aws cloudformation list-stacks --profile portfolio --region ap-northeast-1 \
  --stack-status-filter DELETE_COMPLETE \
  --query "StackSummaries[?StackName=='CloudOpsLabStack'].[StackName,StackStatus,DeletionTime]" \
  --output table
```

削除失敗時はCloudFormationイベントと残ったリソースを調べる。削除完了後も、以下をコンソールの対象ID・名前と照合する。

| 確認対象 | 確認点 |
|---|---|
| EC2・EBS・IPv4・ネットワーク | 対象EC2が終了、ルートEBSが削除、自動割当IPv4が解放、VPC・サブネット・IGW・ルート・専用SGが削除 |
| CloudWatch・SNS | 3アラーム、Dashboard、2ロググループ、トピック・購読が削除。過去のメトリクス履歴表示は残存課金リソースと区別 |
| 復旧・IAM | ステートマシン、専用SSM文書、Schedule、アプリ用ロール・ポリシー・プロファイルが削除 |
| CDKToolkit | アプリとは別管理。資産用S3・ECR等を確認し、他アプリが使う共有基盤は削除しない |

ログの7日保持はリソースの自動削除ではない。既定Schedule Groupもアプリ専用の作成物ではない。請求データには反映遅延があるため、対象期間とサービスを絞って残る費用を確認する。

<a id="troubleshooting"></a>
## 8. 構築時のエラー

| 症状 | 確認すること |
|---|---|
| npm ci・build失敗 | Node/npmバージョンとpackage-lock.jsonを確認し、npm ciで依存関係を再取得 |
| 認証切れ・AccessDenied | SSO再ログイン、対象プロファイル・ロール、Bootstrap・CloudFormation・IAM権限 |
| 固定名の競合 | /portfolio/apache/*やPortfolio-RecoverApacheが競合していないか、既存資源の所属スタックを確認 |
| EC2は作成済みだがSSM・Apacheが使えない | [接続・初期化調査](operations.md#troubleshooting)。UserData失敗でもスタック完了だけでは判定できない |
