# AWS test fixtures

- `fake-aws.ts`: an in-process fake of the AWS APIs the poller calls (STS `GetCallerIdentity` and
  `AssumeRole`, CloudWatch `ListMetrics` and `GetMetricData`, EC2 `DescribeInstances` and Resource
  Groups Tagging `GetResources`). It checks every request's SigV4 signature, answers in each
  service's wire format (XML for the query APIs, JSON for tagging), pages results, and can deny IAM
  actions or make the next calls throttle or fail. Used by `test/aws-poll.test.ts`, `test/aws-api.test.ts` and
  `scripts/dev-aws.ts`.
- `bin/aws`: a stub AWS CLI for `test/aws-cli.test.ts`. It records every call as JSON (on fd 3)
  and prints canned output, so `deploy/aws/opsvorn-aws-setup.sh` can be run end to end without an
  AWS account.
- `sigv4-suite.json`: the AWS Signature Version 4 test suite, used by `test/aws-sigv4.test.ts`.
  It is the content of `tests/aws-signing-test-suite/v4` in
  [awslabs/aws-c-auth](https://github.com/awslabs/aws-c-auth) (context, request, canonical
  request, string to sign and signature of each case), collected into one JSON file.
  Copyright Amazon.com, Inc. or its affiliates; licensed under the
  [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).
