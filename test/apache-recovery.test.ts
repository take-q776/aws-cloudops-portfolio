import * as cdk from 'aws-cdk-lib/core';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsCloudopsPortfolioStack } from '../lib/aws-cloudops-portfolio-stack';

// 実際に合成したASLを確認し、Send受付だけで成功へ進む回帰を防ぐ。
const app = new cdk.App();
const stack = new AwsCloudopsPortfolioStack(app, 'RecoveryTestStack', { env: { region: 'ap-northeast-1' } });
const template = Template.fromStack(stack);
const machine = Object.values(template.findResources('AWS::StepFunctions::StateMachine'))[0];

function resolveTokens(value: any): any {
  if (Array.isArray(value)) return value.map(resolveTokens);
  if (value && typeof value === 'object') {
    if (value['Fn::Join']) return value['Fn::Join'][1].map(resolveTokens).join(value['Fn::Join'][0]);
    if (value.Ref) return `ref:${value.Ref}`;
    if (value['Fn::GetAtt']) return `att:${value['Fn::GetAtt'].join(':')}`;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveTokens(item)]));
  }
  return value;
}
const definition = JSON.parse(resolveTokens(machine.Properties.DefinitionString));
const states = definition.States;

// AWSを呼ばず、合成されたChoiceの比較条件をテスト入力へ適用する。
function matches(rule: any, data: any): boolean {
  if (rule.And) return rule.And.every((item: any) => matches(item, data));
  if (rule.Or) return rule.Or.some((item: any) => matches(item, data));
  const value = rule.Variable.split('.').slice(1).reduce((current: any, key: string) => current?.[key], data);
  if ('IsPresent' in rule) return (value !== undefined) === rule.IsPresent;
  if ('StringEquals' in rule) return value === rule.StringEquals;
  if ('NumericEquals' in rule) return value === rule.NumericEquals;
  if ('NumericGreaterThanEquals' in rule) return value >= rule.NumericGreaterThanEquals;
  if ('TimestampGreaterThanEqualsPath' in rule) return Date.parse(value) >= Date.parse(data.deadline);
  throw new Error(`Unsupported comparison: ${JSON.stringify(rule)}`);
}
function choose(state: string, data: any): string {
  return states[state].Choices.find((rule: any) => matches(rule, data))?.Next ?? states[state].Default;
}

test('Standard WorkflowはAWS SDKだけで実行し、SSMの実行結果を保持する', () => {
  template.resourceCountIs('AWS::StepFunctions::StateMachine', 1);
  template.resourceCountIs('AWS::SSM::Document', 1);
  template.resourceCountIs('AWS::Lambda::Function', 0);
  template.resourceCountIs('AWS::Events::Rule', 0);
  expect(machine.Properties.StateMachineType).toBe('STANDARD');
  expect(definition.TimeoutSeconds).toBe(300);
  expect(states.SendCommand.Resource).toMatch(/:aws-sdk:ssm:sendCommand$/);
  expect(states.SendCommand.Next).toBe('PreparePolling');
  expect(states.SendCommand.Retry).toBeUndefined();
  expect(states.SendCommand.ResultSelector).toEqual({ 'commandId.$': '$.Command.CommandId' });
  expect(states.SendCommand.ResultPath).toBe('$.command');
  expect(states.GetCommandInvocation.Resource).toMatch(/:aws-sdk:ssm:getCommandInvocation$/);
  expect(states.GetCommandInvocation.Parameters).toEqual({
    'CommandId.$': '$.command.commandId',
    InstanceId: states.SendCommand.Parameters.InstanceIds[0], PluginName: 'recoverApache',
  });
  expect(states.GetCommandInvocation.ResultPath).toBe('$.invocation');
  expect(states.GetCommandInvocation.Next).toBe('CommandCompleted');
  expect(states.InitializeRecovery.Output.command.commandId).toBe('UNAVAILABLE');
});

test.each([
  ['Success', 0, 'PrepareSuccessNotification'], ['Success', 1, 'CommandFailed'],
  ['Success', undefined, 'CommandFailed'], ['Pending', -1, 'CanPollAgain'],
  ['InProgress', -1, 'CanPollAgain'], ['Delayed', -1, 'CanPollAgain'],
  ['Cancelling', -1, 'CanPollAgain'], ['Cancelled', 1, 'CommandFailed'],
  ['TimedOut', -1, 'CommandFailed'], ['Failed', 1, 'CommandFailed'],
  ['UnknownStatus', 0, 'CommandFailed'], [undefined, undefined, 'CommandFailed'],
])('SSM status=%s、終了コード=%sを正しく判定する', (Status, ResponseCode, expected) => {
  expect(choose('CommandCompleted', { invocation: { Status, ResponseCode } })).toBe(expected);
});

test('待機回数・経過時間・各APIとSSM実行に上限を設ける', () => {
  expect(states.WaitForCommand.Seconds).toBe(5);
  expect(states.WaitForCommand.Next).toBe('CheckDeadlineAfterWait');
  expect(states.IncrementPollCount.Parameters).toEqual({ 'count.$': 'States.MathAdd($.poll.count, 1)' });
  expect(states.IncrementPollCount.Next).toBe('GetCommandInvocation');
  expect(states.InitializeRecovery.Output.deadline).toBe('{% $fromMillis($millis() + 180000) %}');
  const beforeDeadline = { State: { EnteredTime: '2026-12-05T00:00:00Z' }, deadline: '2026-12-05T00:03:00Z' };
  expect(choose('CanPollAgain', { ...beforeDeadline, poll: { count: 23 } })).toBe('WaitForCommand');
  expect(choose('CanPollAgain', { ...beforeDeadline, poll: { count: 24 } })).toBe('PollingLimitExceeded');
  const afterDeadline = { State: { EnteredTime: '2026-12-05T00:03:00Z' }, deadline: beforeDeadline.deadline };
  expect(choose('CanPollAgain', { ...afterDeadline, poll: { count: 1 } })).toBe('RecoveryDeadlineExceeded');
  expect(choose('CheckDeadlineAfterWait', afterDeadline)).toBe('RecoveryDeadlineExceeded');
  expect(choose('CheckDeadlineAfterWait', beforeDeadline)).toBe('IncrementPollCount');
  for (const state of Object.values(states) as any[]) {
    if (state.Type === 'Task') expect(state.TimeoutSeconds).toBe(10);
  }
  expect(states.SendCommand.Parameters.TimeoutSeconds).toBe(60);
  const document = Object.values(template.findResources('AWS::SSM::Document'))[0].Properties;
  expect(document.DocumentType).toBe('Command');
  expect(document.Content.schemaVersion).toBe('2.2');
  expect(document.Content.parameters).toBeUndefined();
  expect(document.Content.mainSteps).toHaveLength(1);
  expect(document.Content.mainSteps[0]).toMatchObject({
    name: 'recoverApache', action: 'aws:runShellScript', inputs: { timeoutSeconds: '45' },
  });
});

test('APIエラー・タイムアウト・上限到達は通知し、未反映だけを再照会する', () => {
  expect(states.SendCommand.Catch).toEqual([{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'NotifyFailure' }]);
  expect(states.GetCommandInvocation.Catch).toEqual([
    { ErrorEquals: ['Ssm.InvocationDoesNotExistException'], ResultPath: null, Next: 'CanPollAgain' },
    { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'NotifyFailure' },
  ]);
  for (const name of ['PollingLimitExceeded', 'RecoveryDeadlineExceeded', 'CommandFailed']) {
    expect(states[name].Next).toBe('NotifyFailure');
  }
  for (const [name, subject] of [['NotifySuccess', '[CloudOps] Apache recovery OK'], ['NotifyFailure', '[CloudOps] Apache recovery FAILED']]) {
    expect(states[name].Resource).toMatch(/:aws-sdk:sns:publish$/);
    expect(states[name].Parameters.Subject).toBe(subject);
    expect(states[name].Parameters['Message.$']).toBe('States.JsonToString($)');
    expect(states[name].Retry).toEqual([{ ErrorEquals: ['States.ALL'], IntervalSeconds: 2, MaxAttempts: 2, BackoffRate: 2 }]);
  }
  expect(states.NotifySuccess.Next).toBe('RecoverySucceeded');
  expect(states.NotifySuccess.Catch[0].Next).toBe('NotifyFailure');
  expect(states.NotifyFailure.Next).toBe('RecoveryFailed');
  expect(states.NotifyFailure.Catch[0].Next).toBe('FailureNotificationFailed');
  expect(states.RecoverySucceeded.Type).toBe('Succeed');
  expect(states.RecoveryFailed.Type).toBe('Fail');
  expect(states.FailureNotificationFailed.Type).toBe('Fail');
});

test('復旧ロールは対象文書・EC2と既存SNSだけを操作できる', () => {
  const policy = Object.values(template.findResources('AWS::IAM::Policy')).find(resource =>
    resource.Properties.PolicyDocument.Statement.some((statement: any) => statement.Action === 'ssm:SendCommand'))!;
  const statements = resolveTokens(policy.Properties.PolicyDocument.Statement);
  expect(statements).toHaveLength(3);
  const send = statements.find((statement: any) => statement.Action === 'ssm:SendCommand');
  expect(send.Resource).toHaveLength(2);
  expect(send.Resource).toEqual(expect.arrayContaining([
    expect.stringContaining(':document/ref:ApacheRecoveryRecoveryDocument'),
    expect.stringContaining(':instance/ref:Instance'),
  ]));
  expect(send.Resource.every((arn: string) => !arn.includes('*'))).toBe(true);
  expect(statements.find((statement: any) => statement.Action === 'ssm:GetCommandInvocation').Resource).toBe('*');
  expect(statements.find((statement: any) => statement.Action === 'sns:Publish').Resource)
    .toBe(states.NotifySuccess.Parameters.TopicArn);
});
