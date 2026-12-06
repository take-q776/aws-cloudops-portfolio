import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib/core';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';

export interface ApacheRecoveryProps {
  readonly instanceId: string;
  readonly topic: sns.ITopic;
}

export class ApacheRecovery extends Construct {
  readonly document: ssm.CfnDocument;
  readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: ApacheRecoveryProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    this.document = new ssm.CfnDocument(this, 'RecoveryDocument', {
      name: 'Portfolio-RecoverApache',
      documentType: 'Command',
      documentFormat: 'JSON',
      updateMethod: 'NewVersion',
      // 任意シェル文字列・対象ホスト・URLを入力として受け取らない。
      content: {
        schemaVersion: '2.2',
        description: 'Start Apache and verify active status and HTTP 200/OK',
        mainSteps: [{
          action: 'aws:runShellScript',
          name: 'recoverApache',
          inputs: {
            timeoutSeconds: '45',
            runCommand: [readFileSync(path.join(__dirname, '../assets/recover-apache.sh'), 'utf8')],
          },
        }],
      },
    });
    const documentArn = stack.formatArn({
      service: 'ssm', resource: 'document', resourceName: this.document.ref,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    const instanceArn = stack.formatArn({
      service: 'ec2', resource: 'instance', resourceName: props.instanceId,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    const role = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
      }),
    });

    // 呼び出し元の入力は捨て、対象EC2と通知に必要な初期値を固定する。
    // 初期化だけJSONataで期限を算出し、以降の制御はJSONPathを使用する。
    const initialize = sfn.Pass.jsonata(this, 'InitializeRecovery', {
      outputs: {
        instanceId: props.instanceId,
        executionArn: '{% $states.context.Execution.Id %}',
        deadline: '{% $fromMillis($millis() + 180000) %}',
        phase: 'SendCommand',
        command: { commandId: 'UNAVAILABLE' },
        poll: { count: 0 },
        invocation: { Status: 'NotQueried', ResponseCode: -1 },
        error: { Error: 'None', Cause: '' },
      },
    });
    const failed = new sfn.Fail(this, 'RecoveryFailed', {
      errorPath: '$.error.Error', causePath: '$.error.Cause',
    });
    const notificationFailed = new sfn.Fail(this, 'FailureNotificationFailed', {
      error: 'FailureNotificationFailed',
      causePath: sfn.JsonPath.jsonToString(sfn.JsonPath.objectAt('$')),
    });
    const succeeded = new sfn.Succeed(this, 'RecoverySucceeded');

    // 既存SNSトピックを共用し、通知失敗にも有限回のリトライを適用する。
    const publish = (id: string, subject: string) => {
      const task = new tasks.CallAwsService(this, id, {
        service: 'sns', action: 'publish', iamAction: 'sns:Publish',
        iamResources: [props.topic.topicArn],
        parameters: {
          TopicArn: props.topic.topicArn,
          Subject: subject,
          Message: sfn.JsonPath.jsonToString(sfn.JsonPath.objectAt('$')),
        },
        taskTimeout: sfn.Timeout.duration(cdk.Duration.seconds(10)),
        resultPath: sfn.JsonPath.DISCARD,
      });
      task.addRetry({
        errors: ['States.ALL'], interval: cdk.Duration.seconds(2),
        backoffRate: 2, maxAttempts: 2,
      });
      return task;
    };
    const notifyFailure = publish('NotifyFailure', '[CloudOps] Apache recovery FAILED');
    notifyFailure.next(failed);
    notifyFailure.addCatch(notificationFailed, { errors: ['States.ALL'], resultPath: '$.notificationError' });

    const notifySuccess = publish('NotifySuccess', '[CloudOps] Apache recovery OK');
    notifySuccess.next(succeeded);
    // 復旧済みでも成功通知に失敗した場合は失敗通知を試み、履歴をFailで残す。
    notifySuccess.addCatch(notifyFailure, { errors: ['States.ALL'], resultPath: '$.error' });
    const prepareSuccess = new sfn.Pass(this, 'PrepareSuccessNotification', {
      result: sfn.Result.fromString('SuccessNotification'), resultPath: '$.phase',
    }).next(notifySuccess);

    const recordFailure = (id: string, error: string, cause: string) => new sfn.Pass(this, id, {
      result: sfn.Result.fromObject({ Error: error, Cause: cause }), resultPath: '$.error',
    }).next(notifyFailure);
    const pollLimit = recordFailure('PollingLimitExceeded', 'PollingLimitExceeded', 'SSM was not successful within 24 invocations');
    const deadlineExceeded = recordFailure('RecoveryDeadlineExceeded', 'RecoveryDeadlineExceeded', 'Recovery processing exceeded the 180-second deadline');
    const commandFailed = recordFailure('CommandFailed', 'CommandFailed', 'SSM did not return Success with ResponseCode 0; inspect invocation status and output');

    const sendCommand = new tasks.CallAwsService(this, 'SendCommand', {
      service: 'ssm', action: 'sendCommand', iamAction: 'ssm:SendCommand',
      iamResources: [documentArn, instanceArn],
      parameters: {
        InstanceIds: [props.instanceId], DocumentName: this.document.ref,
        DocumentVersion: '$LATEST', TimeoutSeconds: 60,
      },
      // 応答のCommandIdだけを保持し、受付を復旧成功として扱わない。
      resultSelector: { 'commandId.$': '$.Command.CommandId' }, resultPath: '$.command',
      taskTimeout: sfn.Timeout.duration(cdk.Duration.seconds(10)),
    });
    // 応答不明時に二重送信を避けるため、SendCommandの自動リトライはしない。
    sendCommand.addCatch(notifyFailure, { errors: ['States.ALL'], resultPath: '$.error' });
    const preparePolling = new sfn.Pass(this, 'PreparePolling', {
      result: sfn.Result.fromString('GetCommandInvocation'), resultPath: '$.phase',
    });
    const pollGate = new sfn.Choice(this, 'CanPollAgain');
    const wait = new sfn.Wait(this, 'WaitForCommand', { time: sfn.WaitTime.duration(cdk.Duration.seconds(5)) });
    const deadlineAfterWait = new sfn.Choice(this, 'CheckDeadlineAfterWait');
    const increment = new sfn.Pass(this, 'IncrementPollCount', {
      parameters: { count: sfn.JsonPath.mathAdd(sfn.JsonPath.numberAt('$.poll.count'), 1) },
      resultPath: '$.poll',
    });
    const getInvocation = new tasks.CallAwsService(this, 'GetCommandInvocation', {
      service: 'ssm', action: 'getCommandInvocation', iamAction: 'ssm:GetCommandInvocation',
      // このAPIはリソースレベルの権限制御に非対応なので、ここだけ*が必要。
      iamResources: ['*'],
      parameters: {
        CommandId: sfn.JsonPath.stringAt('$.command.commandId'),
        InstanceId: props.instanceId, PluginName: 'recoverApache',
      },
      resultPath: '$.invocation',
      taskTimeout: sfn.Timeout.duration(cdk.Duration.seconds(10)),
    });
    // Send直後の結果未反映だけを待機へ戻し、API失敗・Taskタイムアウトは通知する。
    getInvocation.addCatch(pollGate, {
      errors: ['Ssm.InvocationDoesNotExistException'], resultPath: sfn.JsonPath.DISCARD,
    });
    getInvocation.addCatch(notifyFailure, { errors: ['States.ALL'], resultPath: '$.error' });
    const complete = new sfn.Choice(this, 'CommandCompleted');
    complete.when(sfn.Condition.and(
      sfn.Condition.isPresent('$.invocation.Status'),
      sfn.Condition.stringEquals('$.invocation.Status', 'Success'),
      sfn.Condition.isPresent('$.invocation.ResponseCode'),
      sfn.Condition.numberEquals('$.invocation.ResponseCode', 0),
    ), prepareSuccess);
    complete.when(sfn.Condition.and(
      sfn.Condition.isPresent('$.invocation.Status'),
      sfn.Condition.or(...['Pending', 'InProgress', 'Delayed', 'Cancelling'].map(status =>
        sfn.Condition.stringEquals('$.invocation.Status', status))),
    ), pollGate);
    // Cancelled・TimedOut・Failed・未知の状態・非ゼロ終了はすべて失敗にする。
    complete.otherwise(commandFailed);

    pollGate.when(sfn.Condition.numberGreaterThanEquals('$.poll.count', 24), pollLimit);
    pollGate.when(sfn.Condition.timestampGreaterThanEqualsJsonPath('$$.State.EnteredTime', '$.deadline'), deadlineExceeded);
    pollGate.otherwise(wait);
    wait.next(deadlineAfterWait);
    deadlineAfterWait.when(sfn.Condition.timestampGreaterThanEqualsJsonPath('$$.State.EnteredTime', '$.deadline'), deadlineExceeded);
    deadlineAfterWait.otherwise(increment);
    increment.next(getInvocation).next(complete);

    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      definitionBody: sfn.DefinitionBody.fromChainable(initialize.next(sendCommand).next(preparePolling).next(pollGate)),
      stateMachineType: sfn.StateMachineType.STANDARD,
      queryLanguage: sfn.QueryLanguage.JSON_PATH,
      role,
      // 3分の処理期限の後に通知リトライを行える余裕を残す。
      timeout: cdk.Duration.minutes(5),
    });
  }
}
