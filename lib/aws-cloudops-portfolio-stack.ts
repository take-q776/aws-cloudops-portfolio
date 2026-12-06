import * as cdk from 'aws-cdk-lib/core';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import { Construct } from 'constructs';
import { agentConfiguration, renderAgentSetup, ROOT_FILESYSTEM_TYPE } from './monitoring-config';
import { ApacheRecovery } from './apache-recovery';

export class AwsCloudopsPortfolioStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('Project', 'aws-cloudops-lab');
    cdk.Tags.of(this).add('Environment', 'lab');

    // PUBLIC指定によりIGWとデフォルトルートを作成し、NATは作成しない。
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.0.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      enableDnsSupport: true,
      enableDnsHostnames: true,
      // デフォルトSGは使用しない。変更用のカスタムリソースも作成しない。
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{
        name: 'Public',
        subnetType: ec2.SubnetType.PUBLIC,
        cidrMask: 24,
        mapPublicIpOnLaunch: true,
      }],
    });
    // CDKの自動割当CIDRを詳細設計の固定値に合わせる。
    const subnet = vpc.publicSubnets[0].node.defaultChild as ec2.CfnSubnet;
    subnet.cidrBlock = '10.0.1.0/24';

    // インバウンドは許可せず、SSM・パッケージ取得用HTTPSだけ送信する。
    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'No ingress; HTTPS egress only',
      allowAllOutbound: false,
    });
    securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS to AWS services and package repositories');

    // 管理ポリシーを置き換え、不要なParameter Store読み取りを付与しない。
    // UserDataとCloudWatch Agentはローカル設定を使う。AMI解決はデプロイ側の役割。
    const role = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      inlinePolicies: {
        ManagedNodeCore: new iam.PolicyDocument({
          statements: [
            // SSM Agentのノード登録・文書取得・実行結果報告などを維持する。
            new iam.PolicyStatement({
              actions: [
                'ssm:DescribeAssociation', 'ssm:GetDeployablePatchSnapshotForInstance',
                'ssm:GetDocument', 'ssm:DescribeDocument', 'ssm:GetManifest',
                'ssm:ListAssociations', 'ssm:ListInstanceAssociations',
                'ssm:PutInventory', 'ssm:PutComplianceItems', 'ssm:PutConfigurePackageResult',
                'ssm:UpdateAssociationStatus', 'ssm:UpdateInstanceAssociationStatus',
                'ssm:UpdateInstanceInformation',
              ],
              resources: ['*'],
            }),
            // Session ManagerとRun Commandのメッセージチャネルを維持する。
            new iam.PolicyStatement({
              actions: [
                'ssmmessages:CreateControlChannel', 'ssmmessages:CreateDataChannel',
                'ssmmessages:OpenControlChannel', 'ssmmessages:OpenDataChannel',
              ],
              resources: ['*'],
            }),
            // SSM Agentの従来のメッセージ経路との互換性を維持する。
            new iam.PolicyStatement({
              actions: [
                'ec2messages:AcknowledgeMessage', 'ec2messages:DeleteMessage',
                'ec2messages:FailMessage', 'ec2messages:GetEndpoint',
                'ec2messages:GetMessages', 'ec2messages:SendReply',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    // 必要な名前空間と2つのロググループにだけAgentの書き込みを許可する。
    const metricPolicy = new iam.Policy(this, 'AgentMetricPolicy', {
      statements: [new iam.PolicyStatement({
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': agentConfiguration.metrics.namespace } },
      })],
    });
    metricPolicy.attachToRole(role);
    // ロググループの作成・保持設定はAgentに任せずCloudFormationで管理する。
    const logGroups = agentConfiguration.logs.logs_collected.files.collect_list.map((entry, index) => {
      const group = new logs.LogGroup(this, index === 0 ? 'ApacheAccessLogGroup' : 'ApacheErrorLogGroup', {
        logGroupName: entry.log_group_name,
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      return group;
    });
    const logPolicy = new iam.Policy(this, 'AgentLogPolicy', {
      statements: [new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: logGroups.map(group => group.logGroupArn),
      })],
    });
    logPolicy.attachToRole(role);

    // 初期化の失敗を検知し、Apacheはlocalhostにだけ公開する。
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euo pipefail',
      'dnf install -y httpd',
      'command -v aws',
      'rpm -q amazon-ssm-agent',
      'systemctl enable --now amazon-ssm-agent',
      "sed -i 's/^Listen 80$/Listen 127.0.0.1:80/' /etc/httpd/conf/httpd.conf",
      "printf 'OK\\n' > /var/www/html/health.txt",
      'apachectl configtest',
      'systemctl enable --now httpd',
      "test \"$(curl -fsS --max-time 3 http://127.0.0.1/health.txt)\" = OK",
      renderAgentSetup(),
    );

    // AL2023のAMIはデプロイ時に公開SSMパラメータから解決する。
    const instance = new ec2.Instance(this, 'Instance', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.X86_64 }),
      securityGroup,
      role,
      associatePublicIpAddress: true,
      requireImdsv2: true,
      creditSpecification: ec2.CpuCredits.STANDARD,
      detailedMonitoring: false,
      userData,
      blockDevices: [{
        deviceName: '/dev/xvda',
        volume: ec2.BlockDeviceVolume.ebs(10, {
          volumeType: ec2.EbsDeviceVolumeType.GP3,
          encrypted: true,
          deleteOnTermination: true,
        }),
      }],
    });
    // 初回起動時のパッケージ取得に必要なIGWルートの作成を先行させる。
    instance.node.addDependency(vpc.internetConnectivityEstablished);
    // 初回起動時からログ転送とメトリクス送信に必要な権限を利用できる順序にする。
    instance.node.addDependency(metricPolicy, logPolicy, ...logGroups);

    // CPUは基本監視を利用し、Agentで重複してCPU系列を作らない。
    const cpuMetric = new cloudwatch.Metric({
      namespace: 'AWS/EC2', metricName: 'CPUUtilization',
      dimensionsMap: { InstanceId: instance.instanceId },
      period: cdk.Duration.minutes(5), statistic: 'Average',
    });
    const memoryMetric = new cloudwatch.Metric({
      namespace: agentConfiguration.metrics.namespace,
      metricName: `mem_${agentConfiguration.metrics.metrics_collected.mem.measurement[0]}`,
      dimensionsMap: { InstanceId: instance.instanceId },
      period: cdk.Duration.seconds(agentConfiguration.metrics.metrics_collected.mem.metrics_collection_interval),
      statistic: 'Average',
    });
    // device・host次元はAgent設定で除外し、ルートFSの実系列に合わせる。
    const diskMetric = new cloudwatch.Metric({
      namespace: agentConfiguration.metrics.namespace,
      metricName: `disk_${agentConfiguration.metrics.metrics_collected.disk.measurement[0]}`,
      dimensionsMap: {
        InstanceId: instance.instanceId,
        path: agentConfiguration.metrics.metrics_collected.disk.resources[0],
        fstype: ROOT_FILESYSTEM_TYPE,
      },
      period: cdk.Duration.seconds(agentConfiguration.metrics.metrics_collected.disk.metrics_collection_interval),
      statistic: 'Average',
    });

    // メールはデプロイ時に指定し、ソースやOutputsには実アドレスを残さない。
    const notificationEmail = new cdk.CfnParameter(this, 'NotificationEmail', {
      type: 'String', noEcho: true,
      description: 'Email address for CloudWatch alarms; confirm the SNS subscription after deployment',
      allowedPattern: '[^\\s@]+@[^\\s@]+\\.[^\\s@]+',
      constraintDescription: 'Specify a valid notification email address.',
    });
    const topic = new sns.Topic(this, 'AlarmTopic');
    topic.addSubscription(new subscriptions.EmailSubscription(notificationEmail.valueAsString));

    const monitoredMetrics = [
      { id: 'Cpu', title: 'CPU使用率', metric: cpuMetric, periods: 2 },
      { id: 'Memory', title: 'メモリ使用率', metric: memoryMetric, periods: 3 },
      { id: 'Disk', title: 'ルートディスク使用率', metric: diskMetric, periods: 3 },
    ];
    const alarms = monitoredMetrics.map(({ id: alarmId, title, metric, periods }) => {
      const alarm = new cloudwatch.Alarm(this, `${alarmId}Alarm`, {
        metric, threshold: 80,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: periods, datapointsToAlarm: periods,
        treatMissingData: cloudwatch.TreatMissingData.MISSING,
        alarmDescription: `${title}が80%以上で継続。SSMで状況を調査してください。`,
      });
      alarm.addAlarmAction(new cloudwatchActions.SnsAction(topic));
      return alarm;
    });
    // CloudWatchからの通知を自アカウント・今回の3アラームに制限する。
    topic.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['sns:Publish'], resources: [topic.topicArn],
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnEquals: { 'aws:SourceArn': alarms.map(alarm => alarm.alarmArn) },
      },
    }));

    // アラームと同じMetricオブジェクトを使い、Dashboardの表示条件も揃える。
    const dashboard = new cloudwatch.Dashboard(this, 'MonitoringDashboard');
    dashboard.addWidgets(...monitoredMetrics.map(({ title, metric }) => new cloudwatch.GraphWidget({
      title, width: 8, height: 6, left: [metric],
      leftYAxis: { min: 0, max: 100 },
      leftAnnotations: [{ value: 80, label: '80%' }],
    })));
    dashboard.addWidgets(new cloudwatch.AlarmStatusWidget({ alarms, width: 24, height: 3 }));

    // 復旧処理は手動起動とSchedulerで共用し、既存EC2・SNSを使用する。
    const recovery = new ApacheRecovery(this, 'ApacheRecovery', {
      instanceId: instance.instanceId, topic,
    });

    // CLI contextは文字列、プログラムからのcontextはbooleanでも受け取る。
    // falseという文字列をtruthy判定で有効扱いしないよう明示的に比較する。
    const scheduleEnabled = this.node.tryGetContext('recoveryScheduleEnabled');
    const scheduleExpression = this.node.tryGetContext('recoveryScheduleExpression') ?? 'cron(0 9 * * ? *)';
    if (typeof scheduleExpression !== 'string' || scheduleExpression.trim().length === 0) {
      throw new Error('recoveryScheduleExpressionには空でないスケジュール式を指定してください。');
    }
    // 実際に使う既定グループを明示し、信頼条件も同じグループARNへ限定する。
    const scheduleGroupName = 'default';
    const scheduleGroupArn = this.formatArn({
      service: 'scheduler', resource: 'schedule-group', resourceName: scheduleGroupName,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    // Scheduler専用ロールには、このステートマシンの起動権限だけを付与する。
    const scheduleRole = new iam.Role(this, 'RecoveryScheduleRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnEquals: { 'aws:SourceArn': scheduleGroupArn },
        },
      }),
      inlinePolicies: {
        StartRecoveryExecution: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            actions: ['states:StartExecution'],
            resources: [recovery.stateMachine.stateMachineArn],
          })],
        }),
      },
    });
    // 常にリソースを作り、明示的にtrueを指定した場合だけ定期起動を有効にする。
    new scheduler.CfnSchedule(this, 'RecoverySchedule', {
      groupName: scheduleGroupName,
      scheduleExpression,
      scheduleExpressionTimezone: 'Asia/Tokyo',
      flexibleTimeWindow: { mode: 'OFF' },
      state: scheduleEnabled === true || scheduleEnabled === 'true' ? 'ENABLED' : 'DISABLED',
      target: {
        arn: recovery.stateMachine.stateMachineArn,
        roleArn: scheduleRole.roleArn,
        input: '{}',
        retryPolicy: { maximumRetryAttempts: 0 },
      },
    });

    new cdk.CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'DashboardName', { value: dashboard.dashboardName });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: recovery.stateMachine.stateMachineArn });
    new cdk.CfnOutput(this, 'RecoveryDocumentName', { value: recovery.document.ref });
  }
}
