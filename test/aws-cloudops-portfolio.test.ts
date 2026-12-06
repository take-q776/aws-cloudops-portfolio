import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AwsCloudopsPortfolioStack } from '../lib/aws-cloudops-portfolio-stack';
import { agentConfiguration, renderAgentSetup, ROOT_FILESYSTEM_TYPE } from '../lib/monitoring-config';

// 公開ポートや課金対象のNATが意図せず追加されないことを確認する。
const app = new cdk.App();
const stack = new AwsCloudopsPortfolioStack(app, 'CloudOpsLabStack', {
  env: { region: 'ap-northeast-1' },
});

test('Agentとアラームは名前空間・メトリクス名・次元を一致させる', () => {
  // Agentの設定自体も確認し、余分なhost/device/集約系列による不一致を防ぐ。
  expect(agentConfiguration.agent.omit_hostname).toBe(true);
  expect(agentConfiguration.metrics.append_dimensions).toEqual({ InstanceId: '${aws:InstanceId}' });
  expect(agentConfiguration.metrics.metrics_collected).toEqual({
    mem: { measurement: ['used_percent'], metrics_collection_interval: 60 },
    disk: { measurement: ['used_percent'], resources: ['/'], drop_device: true, metrics_collection_interval: 60 },
  });
  expect(agentConfiguration.metrics).not.toHaveProperty('aggregation_dimensions');
  const instanceId = Object.keys(template.findResources('AWS::EC2::Instance'))[0];
  for (const { namespace, metricName, dimensions, period, periods } of [
    { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: [], period: 300, periods: 2 },
    { namespace: 'CWAgent', metricName: 'mem_used_percent', dimensions: [], period: 60, periods: 3 },
    { namespace: 'CWAgent', metricName: 'disk_used_percent', dimensions: [
      { Name: 'fstype', Value: ROOT_FILESYSTEM_TYPE }, { Name: 'path', Value: '/' },
    ], period: 60, periods: 3 },
  ]) {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: namespace, MetricName: metricName,
      Dimensions: Match.arrayEquals([
        { Name: 'InstanceId', Value: { Ref: instanceId } },
        ...dimensions,
      ]),
      Period: period, Statistic: 'Average', Threshold: 80,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: periods, DatapointsToAlarm: periods,
      TreatMissingData: 'missing', AlarmActions: [{ Ref: topicId }],
    });
  }
  template.resourceCountIs('AWS::CloudWatch::Alarm', 3);
});

test('2つのロググループを7日保持し、メールはパラメータで受け取る', () => {
  template.resourceCountIs('AWS::Logs::LogGroup', 2);
  for (const entry of agentConfiguration.logs.logs_collected.files.collect_list) {
    expect(entry.log_stream_name).toBe('{instance_id}');
    expect(entry).not.toHaveProperty('retention_in_days');
    template.hasResource('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: entry.log_group_name, RetentionInDays: 7 },
      DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete',
    });
  }
  expect(agentConfiguration.logs.logs_collected.files.collect_list.map(entry => entry.file_path))
    .toEqual(['/var/log/httpd/access_log', '/var/log/httpd/error_log']);
  template.hasParameter('NotificationEmail', { Type: 'String', NoEcho: true, Default: Match.absent() });
  template.resourceCountIs('AWS::SNS::Topic', 1);
  template.resourceCountIs('AWS::SNS::Subscription', 1);
  template.hasResourceProperties('AWS::SNS::Subscription', {
    Protocol: 'email', Endpoint: { Ref: 'NotificationEmail' },
  });
  template.hasResourceProperties('AWS::SNS::TopicPolicy', {
    PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
      Principal: { Service: 'cloudwatch.amazonaws.com' }, Action: 'sns:Publish',
      Condition: {
        StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
        ArnEquals: { 'aws:SourceArn': alarmArns },
      },
    })]), Version: '2012-10-17' },
  });
});

test('Dashboardにもアラームと同じ3系列を表示し不要なリソースを作らない', () => {
  template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
  const dashboard = Object.values(template.findResources('AWS::CloudWatch::Dashboard'))[0];
  const body = JSON.stringify(dashboard.Properties.DashboardBody);
  for (const metric of ['CPUUtilization', 'mem_used_percent', 'disk_used_percent']) {
    expect(body).toContain(metric);
  }
  for (const type of ['AWS::Lambda::Function', 'AWS::SSM::Parameter', 'AWS::S3::Bucket', 'AWS::Events::Rule']) {
    template.resourceCountIs(type, 0);
  }
});

test('新規EC2と既存EC2に同じAgent設定を使い、起動前に権限とロググループを準備する', () => {
  const setup = renderAgentSetup();
  expect(setup).toContain("<<'PORTFOLIO_CLOUDWATCH_CONFIG'");
  expect(setup).toContain('"InstanceId": "${aws:InstanceId}"');
  expect(setup).toContain('findmnt -n -o FSTYPE /');
  expect(setup).toContain(`!= '${ROOT_FILESYSTEM_TYPE}'`);
  expect(setup).toContain(' -a fetch-config -m ec2 -s -c ');
  const instance = Object.values(template.findResources('AWS::EC2::Instance'))[0];
  expect(instance.Properties.UserData['Fn::Base64']).toContain(setup);
  for (const type of ['AWS::IAM::Policy', 'AWS::Logs::LogGroup']) {
    for (const logicalId of Object.keys(template.findResources(type))) {
      if (type === 'AWS::IAM::Policy' && !logicalId.startsWith('Agent')) continue;
      expect(instance.DependsOn).toContain(logicalId);
    }
  }
  // 書き込み先を制限し、Agentにロググループ作成・保持変更権限を与えない。
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: Match.objectLike({ Statement: Match.arrayWith([{
      Effect: 'Allow', Action: 'cloudwatch:PutMetricData', Resource: '*',
      Condition: { StringEquals: { 'cloudwatch:namespace': 'CWAgent' } },
    }]) }),
  });
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: Match.objectLike({ Statement: Match.arrayWith([{
      Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      Resource: logGroupArns,
    }]) }),
  });
});
const template = Template.fromStack(stack);
const topicId = Object.keys(template.findResources('AWS::SNS::Topic'))[0];
const alarmArns = Object.keys(template.findResources('AWS::CloudWatch::Alarm'))
  .map(id => ({ 'Fn::GetAtt': [id, 'Arn'] }));
const logGroupArns = Object.keys(template.findResources('AWS::Logs::LogGroup'))
  .map(id => ({ 'Fn::GetAtt': [id, 'Arn'] }));

test('単一のパブリックサブネットとIGWを作りNATを作らない', () => {
  template.resourceCountIs('AWS::EC2::VPC', 1);
  template.resourceCountIs('AWS::EC2::Subnet', 1);
  template.resourceCountIs('AWS::EC2::InternetGateway', 1);
  template.resourceCountIs('AWS::EC2::NatGateway', 0);
  template.hasResourceProperties('AWS::EC2::Subnet', { CidrBlock: '10.0.1.0/24' });
  template.hasResourceProperties('AWS::EC2::Route', {
    DestinationCidrBlock: '0.0.0.0/0', GatewayId: Match.anyValue(),
  });
});

test('受信を許可せずHTTPSだけ送信する', () => {
  template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
  template.hasResourceProperties('AWS::EC2::SecurityGroup', {
    SecurityGroupIngress: Match.absent(),
    SecurityGroupEgress: [{
      CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
      Description: Match.anyValue(),
    }],
  });
});

test('EC2のIMDSv2・暗号化ルートディスク・SSM権限を維持する', () => {
  template.resourceCountIs('AWS::EC2::Instance', 1);
  template.hasResourceProperties('AWS::EC2::Instance', {
    InstanceType: 't3.micro',
    KeyName: Match.absent(),
    LaunchTemplate: Match.anyValue(),
    CreditSpecification: { CPUCredits: 'standard' },
    NetworkInterfaces: Match.arrayWith([Match.objectLike({ AssociatePublicIpAddress: true })]),
    BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: {
      VolumeSize: 10, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true,
    } }],
  });
  template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
    LaunchTemplateData: Match.objectLike({ MetadataOptions: { HttpTokens: 'required' } }),
  });
  const instanceRole = Object.entries(template.findResources('AWS::IAM::Role'))
    .find(([id]) => id.startsWith('InstanceRole'))![1].Properties;
  expect(instanceRole.ManagedPolicyArns).toBeUndefined();
  const statements = instanceRole.Policies.flatMap((policy: any) => policy.PolicyDocument.Statement);
  const actions = statements.flatMap((statement: any) => statement.Action);
  expect(actions).toEqual(expect.arrayContaining([
    'ssm:UpdateInstanceInformation', 'ssm:GetDocument',
    'ssmmessages:CreateControlChannel', 'ssmmessages:CreateDataChannel',
    'ssmmessages:OpenControlChannel', 'ssmmessages:OpenDataChannel',
    'ec2messages:GetMessages', 'ec2messages:SendReply',
  ]));
  // 広い管理ポリシーを残したまま狭いAllowを追加する回帰を防ぐ。
  const effectiveStatements = [
    ...statements,
    ...Object.values(template.findResources('AWS::IAM::Policy'))
      .filter(policy => policy.Properties.Roles.some((role: any) => role.Ref?.startsWith('InstanceRole')))
      .flatMap(policy => policy.Properties.PolicyDocument.Statement),
  ];
  const effectiveActions = effectiveStatements.flatMap((statement: any) => statement.Action);
  expect(effectiveActions).not.toEqual(expect.arrayContaining(['ssm:GetParameter']));
  expect(effectiveActions).not.toEqual(expect.arrayContaining(['ssm:GetParameters']));
  for (const action of ['ssm:GetParametersByPath', 'ssm:*', '*']) {
    expect(effectiveActions).not.toContain(action);
  }
});
