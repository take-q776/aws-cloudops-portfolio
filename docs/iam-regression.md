# IAM変更の判断と実機回帰手順

2026年12月6日の変更はローカル修正のみ。AWSへのデプロイ・照会・削除は行っていない。**IAM変更後の実機回帰試験は未実施**であり、2026年12月5日のT01〜T03の成功を変更後の実績として扱わない。

## Parameter Store読み取りを外す理由

| 確認した設定 | 依存関係の判断 |
|---|---|
| UserData | dnfによる導入とローカルファイル設定のみ。ssm get-parameter等の呼び出しはない |
| CloudWatch Agent | assets/cloudwatch-agent.jsonをローカルへ配置し、fetch-config -c file:で適用。-c ssm:を使用しない |
| Agentの次元と認証 | InstanceIdはIMDSv2、認証はインスタンスロール。Parameter Storeに設定や認証情報を保存しない |
| Run Command復旧文書 | シェルを文書内に埋め込み、Parameter Store参照を持たない |
| SSM Agent | ノード情報更新、文書取得、メッセージチャネル、結果報告の権限は維持する。外部のAssociation・Session Manager設定の実アカウント側の状態は未確認 |
| AL2023の公開AMIパラメータ | デプロイ側がCloudFormation経由で解決する。EC2インスタンスロールのParameter Store読み取り権限とは別 |

このリポジトリの構成にはParameter Store読み取りの用途がないと判断し、AmazonSSMManagedInstanceCoreを外した。専用のManagedNodeCoreポリシーで元のノード通信・文書取得・結果報告等を維持し、ssm:GetParameterとssm:GetParametersを除いた。GetParametersByPathも追加していない。広いAWS管理ポリシーと狭いAllowを重ねる対応にはしていない。

CloudWatchのPutMetricDataはCWAgent名前空間限定、ログのCreateLogStream・PutLogEventsは2ロググループ限定のまま維持する。ノード通信の一部APIはResource=*を使うが、Parameter Storeの読み取りAllowは残さない。

## Schedulerの信頼条件

ScheduleのGroupNameは実際に使う`default`を明示する。実行ロールはscheduler.amazonaws.comを信頼し、SourceAccountはCDKのアカウントトークン、SourceArnは同じリージョン・アカウントのschedule-group/defaultのARNをCDKで構築する。個別ScheduleのARNや実アカウントIDを直書きしない。

操作権限は既存ApacheRecoveryのstateMachineArnに対するstates:StartExecutionのみ。Scheduler用ロールにSSMやSNS権限は付与しない。Scheduleは既定DISABLEDで、従来の手動起動、SSM復旧、SNS通知、NotificationEmailは維持する。

## ローカル検証

```bash
npm run build
npm run test -- --runInBand
npx cdk synth
```

生成されたCloudFormationで以下を確認する。

- InstanceRoleにManagedPolicyArnsがなく、ManagedNodeCoreとAgent用の2ポリシー以外に広い読み取りAllowを持たないこと。
- InstanceRoleに適用されるインライン／別リソースのポリシーを合わせても、GetParameter・GetParameters・GetParametersByPath・ssm:*・全アクションの許可がないこと。
- SSMのUpdateInstanceInformation、文書取得、ssmmessagesの4チャネル操作、ec2messagesのメッセージ操作を維持すること。
- CloudWatchの名前空間条件とログの対象限定を維持すること。
- SchedulerのGroupName=defaultと信頼条件のSourceArnが同じグループを指すこと。SourceAccountがAWS::AccountId参照であること。
- states:StartExecutionのResourceが既存ステートマシンのみであること。

これはコードから合成した権限の検証であり、実アカウントに手動追加されたポリシー、Permissions Boundary、SCP、外部Association等は確認していない。

## 将来の適用後に実施する回帰試験

以下は手順の提示のみで、今回は実行しない。対象InstanceId・StateMachineArnをCloudFormation Outputsから確認し、IAMの反映を待ってから行う。公開用の記録ではIDやARNをマスクする。

1. **実効権限と外部依存の確認**：EC2に実際に付いているインスタンスプロファイル・ロールと全ポリシーを確認し、古いAWS管理ポリシーや別のParameter Store読み取りAllowが残っていないことを確認する。IAM Policy Simulator等でGetParameter・GetParameters・GetParametersByPathの不許可を確認する。機密パラメータを実際に読み出して試験しない。AssociationやSession Manager文書にParameter Store参照が見つかった場合は依存する名前・操作を調査し、必要なARNだけの許可を別途設計する。
2. **Session Managerの新規接続**：SSMノードがOnlineであることを確認し、既存セッションの継続だけで済ませず、新しいセッションで接続する。接続できなければAgentのjournalと/var/log/amazon/ssm/amazon-ssm-agent.logでAccessDenied等を確認する。広い読み取り許可を一律に戻さない。
3. **Run Command**：Portfolio-RecoverApacheを対象EC2へ実行し、受付だけでなくGetCommandInvocationのStatus=Success・ResponseCode=0、active、HTTP 200と本文OKを確認する。試験の前後でCommand IDと時刻を記録する。
4. **手動Step Functions復旧**：Session ManagerでApacheを停止し、空入力でワークフローを手動起動する。Wait／Get／Choiceを経てRecoverySucceeded、実機のactive・HTTP 200/OK、成功メール受信を確認する。[復旧試験手順](recovery-operations.md)も参照する。
5. **メトリクス表示**：変更後の新しい時刻のCPUUtilization、mem_used_percent、disk_used_percentを、InstanceId・path・fstypeを合わせて確認する。過去のグラフやアラーム一覧のOK表示だけで確認済みにしない。
6. **ログ収集と保持**：ローカルApacheログの新しいイベントとCloudWatch Logs到着をaccess・errorそれぞれで照合し、両グループの保持7日を確認する。必要に応じて検証環境でcurlによるアクセスやApache reloadを行い、対応する時刻のイベントを記録する。journalの表示とCloudWatchへの転送は別に判定する。
7. **アラーム通知**：CPU・メモリ・ディスクを1つずつ試験用しきい値に変更し、ALARMとメール受信を確認する。その都度80%へ戻し、復元値とOK復帰の証跡を保存する。しきい値変更による試験と実負荷試験は区別する。
8. **Scheduler**：適用されたScheduleのGroupName、RoleArn、DISABLED状態、信頼条件、対象限定を確認する。将来の定期起動試験では決めた検証時刻だけ有効化し、同じワークフローの開始を確認してから無効へ戻す。今回は有効化・実行をしない。
9. **異常経路**：復旧失敗・タイムアウト通知は未確認として残す。将来、専用の検証環境で既存の失敗試験手順を実施し、元の設定・ファイルの復元も確認する。ローカル分岐テストの成功を実機SNS通知の実績に置き換えない。

| 回帰項目 | 実施日 | 結果 |
|---|---|---|
| 実効権限・外部依存 | 未確認 | 未実施 |
| 新規Session Manager接続 | 未確認 | 未実施 |
| Run Commandの完了・HTTP結果 | 未確認 | 未実施 |
| 手動Step Functions復旧・成功通知 | 未確認 | 未実施 |
| 3メトリクスの新規データ | 未確認 | 未実施 |
| access/errorログ到着・保持 | 未確認 | 未実施 |
| 各アラーム通知・しきい値復元 | 未確認 | 未実施 |
| Scheduler定期起動・無効化への復元 | 未確認 | 未実施 |
| 失敗・タイムアウト通知 | 未確認 | 未実施 |

## 公式資料

- [AmazonSSMManagedInstanceCoreの元ポリシー](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/AmazonSSMManagedInstanceCore.html)
- [Session Manager用カスタムロール](https://docs.aws.amazon.com/systems-manager/latest/userguide/getting-started-create-iam-instance-profile.html)
- [CloudWatch Agentの設定元](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Agent-Configuration-File-Details.html)
- [Scheduler信頼条件とSchedule Group](https://docs.aws.amazon.com/scheduler/latest/UserGuide/cross-service-confused-deputy-prevention.html)
