// Echoes the env vars the container saw. The integ asserts each Fn::GetAtt
// value is the deployed one (go-to-k/cdk-local#1063).
exports.handler = async () => ({
  queueArn: process.env.QUEUE_ARN ?? 'unset',
  queueName: process.env.QUEUE_NAME ?? 'unset',
  queueUrlRef: process.env.QUEUE_URL_REF ?? 'unset',
});
