import * as cdk from 'aws-cdk-lib/core';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsCloudopsPortfolioStack } from '../lib/aws-cloudops-portfolio-stack';

function synthesize(context: Record<string, unknown> = {}) {
  const app = new cdk.App({ context });
  const stack = new AwsCloudopsPortfolioStack(app, 'CloudOpsLabStack', { env: { region: 'ap-northeast-1' } });
  return Template.fromStack(stack);
}

test.each([
  [{}, 'DISABLED'],
  [{ recoveryScheduleEnabled: false }, 'DISABLED'],
  [{ recoveryScheduleEnabled: 'false' }, 'DISABLED'],
  [{ recoveryScheduleEnabled: true }, 'ENABLED'],
  [{ recoveryScheduleEnabled: 'true' }, 'ENABLED'],
])('context=%jでもリソースを作成し、状態を%sにする', (context, state) => {
  const template = synthesize(context);
  template.resourceCountIs('AWS::Scheduler::Schedule', 1);
  const machineId = Object.keys(template.findResources('AWS::StepFunctions::StateMachine'))[0];
  const roleId = Object.keys(template.findResources('AWS::IAM::Role')).find(id => id.startsWith('RecoveryScheduleRole'))!;
  template.hasResourceProperties('AWS::Scheduler::Schedule', {
    State: state,
    ScheduleExpression: 'cron(0 9 * * ? *)',
    ScheduleExpressionTimezone: 'Asia/Tokyo',
    FlexibleTimeWindow: { Mode: 'OFF' },
    GroupName: 'default',
    Target: {
      Arn: { Ref: machineId },
      RoleArn: { 'Fn::GetAtt': [roleId, 'Arn'] },
      Input: '{}',
      RetryPolicy: { MaximumRetryAttempts: 0 },
    },
  });
  const role = template.findResources('AWS::IAM::Role')[roleId].Properties;
  expect(role.AssumeRolePolicyDocument.Statement).toEqual([{
    Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' },
    Condition: {
      StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
      ArnEquals: { 'aws:SourceArn': { 'Fn::Join': ['', [
        'arn:', { Ref: 'AWS::Partition' }, ':scheduler:ap-northeast-1:',
        { Ref: 'AWS::AccountId' }, ':schedule-group/default',
      ]] } },
    },
  }]);
  expect(role.ManagedPolicyArns).toBeUndefined();
  expect(role.Policies).toEqual([{
    PolicyName: 'StartRecoveryExecution',
    PolicyDocument: { Version: '2012-10-17', Statement: [{
      Effect: 'Allow', Action: 'states:StartExecution', Resource: { Ref: machineId },
    }] },
  }]);
  // Scheduler起動と従来の手動起動は同じ復旧処理・通知先を利用する。
  template.resourceCountIs('AWS::StepFunctions::StateMachine', 1);
  template.resourceCountIs('AWS::SSM::Document', 1);
  template.resourceCountIs('AWS::SNS::Topic', 1);
  template.hasParameter('NotificationEmail', { Type: 'String', NoEcho: true });
  template.resourceCountIs('AWS::Events::Rule', 0);
});

test('式の上書きは可能で、有効化を指定しなければ無効を維持する', () => {
  const template = synthesize({ recoveryScheduleExpression: 'cron(30 18 * * ? *)' });
  template.hasResourceProperties('AWS::Scheduler::Schedule', {
    ScheduleExpression: 'cron(30 18 * * ? *)', State: 'DISABLED', ScheduleExpressionTimezone: 'Asia/Tokyo',
  });
});
