// Out-of-the-box detection rules. Each has a stable key so catalog updates reach unmodified copies.
import type { SiemRuleInput } from '../../shared/siem';
import { WORKLOAD_RULES } from './workload-rules';

export interface CatalogRule extends SiemRuleInput {
  key: string;
  pack: string;
  tactic: string;
  technique: string;
  description: string;
  triage: string;
}

const WEB = 'source:(nginx OR apache OR alb OR cloudfront)';
const OKTA_LOGIN = 'source:okta @eventType:user.session.start';

export const SIEM_CATALOG: CatalogRule[] = [
  // ------------------------------------------------------------------------------------- AWS
  {
    key: 'aws-root-console-login',
    pack: 'aws-cloudtrail',
    name: 'AWS root account console login',
    severity: 'high',
    tactic: 'TA0001',
    technique: 'T1078.004',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventName:ConsoleLogin @userIdentity.type:Root',
      groupBy: ['@sourceIPAddress'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'Someone signed in to the AWS console as the root user. Root bypasses IAM policies and should only be used for the handful of tasks that require it.',
    triage: `1. Confirm with the account owner whether the sign-in was planned (billing, support plan or account closure tasks).
2. Check \`@responseElements.ConsoleLogin\` and \`@additionalEventData.MFAUsed\`: a successful root sign-in without MFA is critical.
3. Review every API call from \`@sourceIPAddress\` in the following hour.
4. If unexpected, rotate the root password, re-register MFA and review IAM users created during the session.`,
  },
  {
    key: 'aws-console-login-without-mfa',
    pack: 'aws-cloudtrail',
    name: 'AWS console login without MFA',
    severity: 'medium',
    tactic: 'TA0001',
    technique: 'T1078.004',
    definition: {
      type: 'threshold',
      // Federated (SSO) sign-ins always report MFAUsed: No because MFA happens at the identity provider.
      query: 'source:cloudtrail @eventName:ConsoleLogin @userIdentity.type:IAMUser @responseElements.ConsoleLogin:Success @additionalEventData.MFAUsed:No',
      groupBy: ['@userIdentity.arn'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 60,
    },
    suppression: { windowMinutes: 1440 },
    description: 'An IAM user signed in to the console with a password alone. Accounts without MFA are the first target of phishing and password reuse.',
    triage: `1. Check whether the user is expected to have console access at all.
2. Enforce MFA for the user (an IAM policy denying actions when \`aws:MultiFactorAuthPresent\` is false).
3. Look for other sign-ins of the same user from unusual IP addresses or countries.`,
  },
  {
    key: 'aws-console-brute-force',
    pack: 'aws-cloudtrail',
    name: 'AWS console brute force',
    severity: 'medium',
    tactic: 'TA0006',
    technique: 'T1110.001',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventName:ConsoleLogin @responseElements.ConsoleLogin:Failure',
      groupBy: ['@sourceIPAddress'],
      measure: 'count',
      operator: '>',
      threshold: 10,
      windowMinutes: 10,
      cases: [{ threshold: 50, severity: 'high' }],
    },
    description: 'Many failed console sign-ins from one IP address in a short time: password guessing against AWS accounts.',
    triage: `1. List the targeted users (\`@userIdentity.userName\`) and check whether any later signed in successfully from the same IP.
2. Block the IP at the edge if it is not a known corporate egress address.
3. Reset passwords of targeted users that have no MFA.`,
  },
  {
    key: 'aws-cloudtrail-logging-stopped',
    pack: 'aws-cloudtrail',
    name: 'AWS CloudTrail logging stopped or deleted',
    severity: 'high',
    tactic: 'TA0005',
    technique: 'T1562.008',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventName:(StopLogging OR DeleteTrail) -@errorCode:*',
      groupBy: ['@userIdentity.arn'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A CloudTrail trail was stopped or deleted. Attackers turn off audit logging before acting so their activity leaves no trace.',
    triage: `1. Restart logging on the trail (\`aws cloudtrail start-logging\`) right away.
2. Identify the principal and verify the change with its owner.
3. Review the principal's other calls in the surrounding hour; anything after the trail stopped is only visible in other sources.`,
  },
  {
    key: 'aws-guardduty-disabled',
    pack: 'aws-cloudtrail',
    name: 'AWS GuardDuty detector deleted',
    severity: 'high',
    tactic: 'TA0005',
    technique: 'T1562.001',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventSource:guardduty.amazonaws.com @eventName:(DeleteDetector OR DisassociateFromMasterAccount OR DisassociateFromAdministratorAccount) -@errorCode:*',
      groupBy: ['@userIdentity.arn'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'GuardDuty was turned off or detached from the administrator account, blinding threat detection for the account.',
    triage: `1. Re-enable the detector and re-associate the account.
2. Confirm the change with the account owner; this is rarely done outside of account decommissioning.
3. Review the principal's activity for other defence-evasion steps (trails, config recorders, security groups).`,
  },
  {
    key: 'aws-iam-user-with-credentials',
    pack: 'aws-cloudtrail',
    name: 'AWS IAM user created and given credentials',
    severity: 'high',
    tactic: 'TA0003',
    technique: 'T1136.003',
    definition: {
      type: 'sequence',
      steps: [
        { name: 'create user', query: 'source:cloudtrail @eventName:CreateUser -@errorCode:*', entityField: '@requestParameters.userName', minCount: 1 },
        { name: 'credentials', query: 'source:cloudtrail @eventName:(CreateAccessKey OR CreateLoginProfile) -@errorCode:*', entityField: '@requestParameters.userName', minCount: 1 },
      ],
      withinMinutes: 30,
    },
    description: 'A new IAM user was created and given an access key or a console password within 30 minutes: a common way to keep access to a compromised account.',
    triage: `1. Check who created the user (\`@userIdentity.arn\`) and whether it went through your normal provisioning (Terraform, SSO).
2. If unexpected, deactivate the access key and delete the login profile before investigating further.
3. Review policies attached to the new user.`,
  },
  {
    key: 'aws-admin-policy-attached',
    pack: 'aws-cloudtrail',
    name: 'AWS AdministratorAccess policy attached',
    severity: 'high',
    tactic: 'TA0004',
    technique: 'T1098.003',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventName:(AttachUserPolicy OR AttachRolePolicy OR AttachGroupPolicy) @requestParameters.policyArn:*AdministratorAccess -@errorCode:*',
      groupBy: ['@userIdentity.arn'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'The AdministratorAccess managed policy was attached to a user, role or group, granting full control of the account.',
    triage: `1. Identify the target (\`@requestParameters.userName\`, \`roleName\` or \`groupName\`) and confirm the change was approved.
2. Detach the policy if not, and review what the target did since.
3. Prefer narrowly scoped policies; full administrators should be few and use MFA.`,
  },
  {
    key: 'aws-security-group-open-to-world',
    pack: 'aws-cloudtrail',
    name: 'AWS security group opened to the internet',
    severity: 'medium',
    tactic: 'TA0005',
    technique: 'T1562.007',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventName:AuthorizeSecurityGroupIngress (@requestParameters.cidrIp:"0.0.0.0/0" OR @requestParameters.ipPermissions:*0.0.0.0/0* OR @requestParameters.ipPermissions:*::/0*) -@errorCode:*',
      groupBy: ['@userIdentity.arn'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'An ingress rule allowing traffic from any address (0.0.0.0/0 or ::/0) was added to a security group.',
    triage: `1. Check the port range: 22, 3389 and database ports open to the world are critical.
2. Confirm the change with the owner of the security group (\`@requestParameters.groupId\`).
3. Replace the rule with specific source ranges or a load balancer.`,
  },
  {
    key: 'aws-s3-bucket-made-public',
    pack: 'aws-cloudtrail',
    name: 'AWS S3 bucket made public',
    severity: 'high',
    tactic: 'TA0009',
    technique: 'T1530',
    definition: {
      type: 'threshold',
      query:
        'source:cloudtrail -@errorCode:* (@eventName:(DeleteBucketPublicAccessBlock OR DeleteAccountPublicAccessBlock) OR (@eventName:(PutBucketAcl OR PutObjectAcl) @requestParameters:*AllUsers*))',
      groupBy: ['@requestParameters.bucketName'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A public access block was removed or an ACL granting access to everyone was set on an S3 bucket or object.',
    triage: `1. Check what the bucket holds; restore the public access block if it is not a deliberate public website.
2. Review recent \`GetObject\` calls on the bucket from unknown IP addresses (server access logs or data events).
3. Confirm the change with the bucket owner.`,
  },
  {
    key: 'aws-login-new-country',
    pack: 'aws-cloudtrail',
    name: 'AWS console login from a new country',
    severity: 'medium',
    tactic: 'TA0001',
    technique: 'T1078.004',
    definition: {
      type: 'new_value',
      query: 'source:cloudtrail @eventName:ConsoleLogin @responseElements.ConsoleLogin:Success',
      field: '@network.client.geoip.country.iso_code',
      groupBy: ['@userIdentity.arn'],
      learningDays: 1,
      forgetDays: 30,
    },
    description: 'A principal signed in to the console from a country it has not used in the last 30 days. Needs a pipeline that adds the GeoIP country of the caller.',
    triage: `1. Ask the user whether they are travelling or using a VPN.
2. Compare with the user's other recent sign-ins: two countries close together in time point to stolen credentials.
3. If unexplained, revoke the user's sessions and rotate credentials.`,
  },
  {
    key: 'aws-access-denied-discovery',
    pack: 'aws-cloudtrail',
    name: 'AWS discovery through denied API calls',
    severity: 'medium',
    tactic: 'TA0007',
    technique: 'T1580',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @errorCode:(AccessDenied OR UnauthorizedOperation OR "Client.UnauthorizedOperation" OR AccessDeniedException)',
      groupBy: ['@userIdentity.arn'],
      measure: 'cardinality',
      field: '@eventName',
      operator: '>',
      threshold: 10,
      windowMinutes: 15,
    },
    description: 'One principal was denied many different API calls in a short time, typical of stolen credentials being used to find out what they can do.',
    triage: `1. List the denied calls; enumeration tools try many \`List*\`, \`Describe*\` and \`Get*\` calls in a row.
2. Check where the credentials are used from (\`@sourceIPAddress\`, \`@userAgent\`) compared with their usual use.
3. Rotate the access key if the activity is not explained by a misconfigured deployment.`,
  },
  {
    key: 'aws-kms-key-deletion',
    pack: 'aws-cloudtrail',
    name: 'AWS KMS key scheduled for deletion',
    severity: 'medium',
    tactic: 'TA0040',
    technique: 'T1485',
    definition: {
      type: 'threshold',
      query: 'source:cloudtrail @eventSource:kms.amazonaws.com @eventName:(ScheduleKeyDeletion OR DisableKey) -@errorCode:*',
      groupBy: ['@userIdentity.arn'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A KMS key was disabled or scheduled for deletion. Data encrypted with a deleted key is lost for good.',
    triage: `1. Check which data the key protects (\`@requestParameters.keyId\`).
2. Cancel the deletion (\`aws kms cancel-key-deletion\`) during the waiting period if it was not planned.
3. Confirm the change with the key owner.`,
  },

  // ------------------------------------------------------------------------------------- Kubernetes
  {
    key: 'k8s-exec-into-pod',
    pack: 'kubernetes-audit',
    name: 'Kubernetes exec into a pod',
    severity: 'medium',
    tactic: 'TA0002',
    technique: 'T1609',
    definition: {
      type: 'threshold',
      query: 'source:kubernetes.audit @objectRef.resource:pods @objectRef.subresource:(exec OR attach) -@responseStatus.code:(401 OR 403)',
      groupBy: ['@user.username', '@objectRef.namespace'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 30,
    },
    suppression: { windowMinutes: 240 },
    description: 'A user opened a shell in a running container. Interactive access to production pods bypasses deployment controls.',
    triage: `1. Check whether the user is on call or has an open incident that explains the session.
2. Review the commands run in the pod if your runtime security tool records them.
3. Prefer ephemeral debug containers with audit trails for troubleshooting.`,
  },
  {
    key: 'k8s-privileged-pod',
    pack: 'kubernetes-audit',
    name: 'Kubernetes privileged pod created',
    severity: 'high',
    tactic: 'TA0004',
    technique: 'T1611',
    definition: {
      type: 'threshold',
      query: 'source:kubernetes.audit @objectRef.resource:pods @verb:create @requestObject.spec.containers:*privileged*true* -@responseStatus.code:(401 OR 403)',
      groupBy: ['@user.username'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A pod with a privileged container was created. Privileged containers can take over the node they run on.',
    triage: `1. Identify the workload (\`@objectRef.namespace\`, \`@objectRef.name\`) and its owner.
2. System components (CNI, CSI drivers) are often privileged; add a suppression for their service accounts.
3. Delete the pod if it is not expected, and check the node for changes.`,
  },
  {
    key: 'k8s-cluster-admin-binding',
    pack: 'kubernetes-audit',
    name: 'Kubernetes cluster-admin role bound',
    severity: 'high',
    tactic: 'TA0004',
    technique: 'T1098.003',
    definition: {
      type: 'threshold',
      query: 'source:kubernetes.audit @objectRef.resource:(clusterrolebindings OR rolebindings) @verb:(create OR update OR patch) @requestObject.roleRef.name:cluster-admin',
      groupBy: ['@user.username'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A binding to the cluster-admin role was created or changed, granting full control of the cluster.',
    triage: `1. Check the subjects of the binding (\`@requestObject.subjects\`).
2. Confirm the change came from your GitOps pipeline or an approved administrator.
3. Remove the binding if not, and review what the subjects did since.`,
  },
  {
    key: 'k8s-secrets-enumeration',
    pack: 'kubernetes-audit',
    name: 'Kubernetes secrets enumeration',
    severity: 'medium',
    tactic: 'TA0006',
    technique: 'T1552.007',
    definition: {
      type: 'threshold',
      query: 'source:kubernetes.audit @objectRef.resource:secrets @verb:(get OR list) -@user.username:system\\:*',
      groupBy: ['@user.username'],
      measure: 'count',
      operator: '>',
      threshold: 25,
      windowMinutes: 10,
    },
    description: 'A user read many secrets in a short time. Secrets hold database passwords, API tokens and cloud credentials.',
    triage: `1. Check whether the user is a controller or CI job that legitimately syncs secrets; suppress it if so.
2. Review which namespaces were read and whether credentials stored there were used from new places.
3. Rotate secrets that were read by an unexpected identity.`,
  },
  {
    key: 'k8s-anonymous-request',
    pack: 'kubernetes-audit',
    name: 'Kubernetes anonymous request allowed',
    severity: 'high',
    tactic: 'TA0001',
    technique: 'T1078',
    definition: {
      type: 'threshold',
      query: 'source:kubernetes.audit @user.username:"system:anonymous" -@responseStatus.code:(401 OR 403) -@objectRef.resource:*healthz*',
      groupBy: [],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'The API server allowed a request without credentials. Anonymous access combined with permissive RBAC exposes the cluster to anyone who can reach it.',
    triage: `1. Check which resources were accessed and from which IP addresses (\`@sourceIPs\`).
2. Remove RBAC bindings granting rights to \`system:anonymous\` or \`system:unauthenticated\`.
3. Consider starting the API server with \`--anonymous-auth=false\`.`,
  },

  // ------------------------------------------------------------------------------------- Okta
  {
    key: 'okta-impossible-travel',
    pack: 'okta',
    name: 'Okta impossible travel',
    severity: 'high',
    tactic: 'TA0001',
    technique: 'T1078',
    definition: {
      type: 'impossible_travel',
      query: `${OKTA_LOGIN} @outcome.result:SUCCESS`,
      userField: '@actor.alternateId',
      ipField: '@client.ipAddress',
      countryField: '@client.geographicalContext.country',
      latitudeField: '@client.geographicalContext.geolocation.lat',
      longitudeField: '@client.geographicalContext.geolocation.lon',
      maxSpeedKmh: 900,
      minDistanceKm: 500,
      baselineLocations: true,
    },
    description: 'A user signed in from two places too far apart for the time between the sign-ins, which suggests someone else is using the account.',
    triage: `1. Check whether one of the IP addresses is a VPN, a cloud provider or a mobile carrier, which skews location.
2. Ask the user whether they recognise both sign-ins.
3. If not, clear the user's sessions, reset the password and MFA factors, and review what the second session did.`,
  },
  {
    key: 'okta-mfa-push-fatigue',
    pack: 'okta',
    name: 'Okta MFA push fatigue',
    severity: 'medium',
    tactic: 'TA0006',
    technique: 'T1621',
    definition: {
      type: 'threshold',
      query: 'source:okta @eventType:(user.mfa.okta_verify.deny_push OR system.push.send_factor_verify_push)',
      groupBy: ['@actor.alternateId'],
      measure: 'count',
      operator: '>',
      threshold: 5,
      windowMinutes: 10,
      cases: [{ threshold: 15, severity: 'high' }],
    },
    description: 'A user received or denied many MFA push notifications in a short time: an attacker with the password hoping the user approves one.',
    triage: `1. Contact the user out of band: did they trigger the pushes?
2. If not, the password is compromised: reset it and check for an approved push in the same period.
3. Enable number matching for push MFA.`,
  },
  {
    key: 'okta-password-spraying',
    pack: 'okta',
    name: 'Okta password spraying from one IP',
    severity: 'high',
    tactic: 'TA0006',
    technique: 'T1110.003',
    definition: {
      type: 'threshold',
      query: `${OKTA_LOGIN} @outcome.result:FAILURE`,
      groupBy: ['@client.ipAddress'],
      measure: 'cardinality',
      field: '@actor.alternateId',
      operator: '>',
      threshold: 10,
      windowMinutes: 10,
    },
    description: 'Failed sign-ins for many different users from one IP address: a few common passwords tried against many accounts.',
    triage: `1. Check whether any of the targeted users signed in successfully from the same IP.
2. Block the IP or add it to a deny zone.
3. Make sure targeted accounts use MFA.`,
  },
  {
    key: 'okta-brute-force-success',
    pack: 'okta',
    name: 'Okta brute force followed by a successful sign-in',
    severity: 'critical',
    tactic: 'TA0006',
    technique: 'T1110.001',
    definition: {
      type: 'sequence',
      steps: [
        { name: 'failures', query: `${OKTA_LOGIN} @outcome.result:FAILURE`, entityField: '@actor.alternateId', minCount: 5 },
        { name: 'success', query: `${OKTA_LOGIN} @outcome.result:SUCCESS`, entityField: '@actor.alternateId', minCount: 1 },
      ],
      withinMinutes: 30,
    },
    description: 'At least five failed sign-ins for a user followed by a successful one within 30 minutes: the password was probably guessed.',
    triage: `1. Compare the IP addresses of the failures and the success.
2. Contact the user; if they did not sign in, clear their sessions and reset their password and factors.
3. Review what the session accessed after the sign-in.`,
  },
  {
    key: 'okta-mfa-factor-removed',
    pack: 'okta',
    name: 'Okta MFA factor deactivated',
    severity: 'medium',
    tactic: 'TA0003',
    technique: 'T1556.006',
    definition: {
      type: 'threshold',
      query: 'source:okta @eventType:(user.mfa.factor.deactivate OR user.mfa.factor.reset_all)',
      groupBy: ['@actor.alternateId'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'MFA factors were removed from an account, often the step before enrolling an attacker-controlled factor.',
    triage: `1. Check who made the change: the user, an admin or the help desk.
2. Look for a new factor enrolment right after (\`user.mfa.factor.activate\`).
3. Confirm with the user before re-enabling access.`,
  },
  {
    key: 'okta-admin-privilege-granted',
    pack: 'okta',
    name: 'Okta administrator privilege granted',
    severity: 'high',
    tactic: 'TA0004',
    technique: 'T1098.003',
    definition: {
      type: 'threshold',
      query: 'source:okta @eventType:(user.account.privilege.grant OR group.privilege.grant)',
      groupBy: ['@actor.alternateId'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'An administrator role was granted to a user or group in the identity provider.',
    triage: `1. Identify who received the role (\`@target\`) and confirm the change was requested.
2. Admin roles should be granted through an approved workflow; revoke unexpected grants.
3. Review the actor's other admin actions.`,
  },
  {
    key: 'okta-login-new-country',
    pack: 'okta',
    name: 'Okta sign-in from a new country',
    severity: 'low',
    tactic: 'TA0001',
    technique: 'T1078',
    definition: {
      type: 'new_value',
      query: `${OKTA_LOGIN} @outcome.result:SUCCESS`,
      field: '@client.geographicalContext.country',
      groupBy: ['@actor.alternateId'],
      learningDays: 1,
      forgetDays: 30,
    },
    description: 'A user signed in from a country not seen for them in the last 30 days.',
    triage: `1. Check the user's travel plans or VPN use.
2. Look for an impossible-travel signal for the same user.
3. Escalate if the user does not recognise the sign-in.`,
  },

  // ------------------------------------------------------------------------------------- Linux
  {
    key: 'linux-ssh-brute-force',
    pack: 'linux',
    name: 'SSH brute force',
    severity: 'medium',
    tactic: 'TA0006',
    technique: 'T1110.001',
    definition: {
      type: 'threshold',
      query: 'source:sshd @evt.name:authentication @evt.outcome:failure',
      groupBy: ['@network.client.ip'],
      measure: 'count',
      operator: '>',
      threshold: 20,
      windowMinutes: 10,
      cases: [{ threshold: 100, severity: 'high' }],
    },
    description: 'Many failed SSH authentications from one IP address.',
    triage: `1. Check whether any account later authenticated from the same IP (see the "brute force then success" rule).
2. Block the IP with your firewall or fail2ban.
3. Disable password authentication for SSH where possible.`,
  },
  {
    key: 'linux-ssh-brute-force-success',
    pack: 'linux',
    name: 'SSH brute force followed by a successful login',
    severity: 'critical',
    tactic: 'TA0001',
    technique: 'T1078.003',
    definition: {
      type: 'sequence',
      steps: [
        { name: 'failures', query: 'source:sshd @evt.name:authentication @evt.outcome:failure', entityField: '@network.client.ip', minCount: 10 },
        { name: 'success', query: 'source:sshd @evt.name:authentication @evt.outcome:success', entityField: '@network.client.ip', minCount: 1 },
      ],
      withinMinutes: 60,
    },
    description: 'An IP address that failed SSH authentication at least ten times then logged in successfully. The host is probably compromised.',
    triage: `1. Isolate the host and identify the account used (\`@usr.name\`).
2. Review processes started and files changed after the login.
3. Rotate credentials of the account and disable SSH password authentication.`,
  },
  {
    key: 'linux-root-ssh-login',
    pack: 'linux',
    name: 'SSH login as root',
    severity: 'high',
    tactic: 'TA0008',
    technique: 'T1021.004',
    definition: {
      type: 'threshold',
      query: 'source:sshd @evt.name:authentication @evt.outcome:success @usr.name:root',
      groupBy: ['host'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'Someone logged in over SSH directly as root, which leaves no record of the person behind the session.',
    triage: `1. Identify the person through the source IP and key fingerprint.
2. Set \`PermitRootLogin no\` and use personal accounts with sudo.`,
  },
  {
    key: 'linux-reverse-shell',
    pack: 'linux',
    name: 'Reverse shell command executed',
    severity: 'high',
    tactic: 'TA0002',
    technique: 'T1059.004',
    definition: {
      type: 'threshold',
      query: 'source:(auditd OR workload) @evt.name:process_start @process.command_line:(*/dev/tcp/* OR *mkfifo*/tmp/* OR *socat*exec* OR *pty.spawn* OR *nc*-e*/bin/*sh*)',
      groupBy: ['host'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A process command line matches common reverse shell patterns (bash /dev/tcp, mkfifo pipes, socat exec, python pty).',
    triage: `1. Isolate the host and capture the process tree (\`@process.parent_name\`).
2. Find the destination address in the command line and block it.
3. Determine how the attacker got code execution (web app, exposed service).`,
  },
  {
    key: 'linux-crypto-miner',
    pack: 'linux',
    name: 'Cryptocurrency miner started',
    severity: 'high',
    tactic: 'TA0040',
    technique: 'T1496',
    definition: {
      type: 'threshold',
      query: 'source:(auditd OR workload) @evt.name:process_start (@process.name:(xmrig OR minerd OR cpuminer OR "xmr-stak" OR nbminer) OR @process.command_line:*stratum*tcp*)',
      groupBy: ['host'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A known cryptocurrency miner or a process connecting to a mining pool was started.',
    triage: `1. Kill the process and find how it was started (cron, systemd unit, container image).
2. Treat the host as compromised: miners usually arrive through an exploited service or stolen credentials.`,
  },
  {
    key: 'linux-authorized-keys-modified',
    pack: 'linux',
    name: 'SSH authorized_keys modified',
    severity: 'medium',
    tactic: 'TA0003',
    technique: 'T1098.004',
    definition: {
      type: 'threshold',
      query: 'source:(auditd OR workload) @evt.name:(file_write OR file_create) @file.path:*authorized_keys*',
      groupBy: ['host'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'An authorized_keys file was written. Adding a key gives lasting SSH access that survives password changes.',
    triage: `1. Compare the file with configuration management; unexpected keys should be removed.
2. Identify the process and user that wrote the file.`,
  },
  {
    key: 'linux-new-sudo-user',
    pack: 'linux',
    name: 'New user running sudo',
    severity: 'medium',
    tactic: 'TA0004',
    technique: 'T1548.003',
    definition: {
      type: 'new_value',
      query: 'source:sudo @evt.outcome:success',
      field: '@usr.name',
      groupBy: ['host'],
      learningDays: 1,
      forgetDays: 30,
    },
    description: 'A user ran sudo on a host for the first time in 30 days.',
    triage: `1. Check that the user is expected to administer the host.
2. Review the commands run with sudo (\`@process.command_line\`).`,
  },

  // ------------------------------------------------------------------------------------- Web
  {
    key: 'web-sql-injection',
    pack: 'web',
    name: 'SQL injection attempts',
    severity: 'medium',
    tactic: 'TA0001',
    technique: 'T1190',
    definition: {
      type: 'threshold',
      query: `${WEB} @http.url:(*union*select* OR *information_schema* OR *pg_sleep* OR *waitfor*delay* OR *xp_cmdshell* OR *sleep%28*)`,
      groupBy: ['@network.client.ip'],
      measure: 'count',
      operator: '>',
      threshold: 5,
      windowMinutes: 10,
      cases: [{ threshold: 50, severity: 'high' }],
    },
    description: 'Requests with SQL injection payloads in the URL from one client.',
    triage: `1. Check the response codes: 200 responses to injection payloads deserve a closer look at the endpoint.
2. Look for errors from the application or database at the same time.
3. Block the client at the WAF.`,
  },
  {
    key: 'web-scanner-user-agent',
    pack: 'web',
    name: 'Vulnerability scanner detected',
    severity: 'low',
    tactic: 'TA0043',
    technique: 'T1595.002',
    definition: {
      type: 'threshold',
      query: `${WEB} @http.useragent:(*sqlmap* OR *nikto* OR *nuclei* OR *masscan* OR *zgrab* OR *gobuster* OR *dirbuster* OR *wpscan* OR *nmap*)`,
      groupBy: ['@network.client.ip'],
      measure: 'count',
      operator: '>=',
      threshold: 5,
      windowMinutes: 10,
    },
    suppression: { windowMinutes: 720 },
    description: 'Requests with the user agent of a known vulnerability scanner.',
    triage: `1. Check whether the scan is your own (pentest, external attack surface monitoring); suppress those IP addresses.
2. Otherwise, block the IP and review what the scanner found (2xx responses to unusual paths).`,
  },
  {
    key: 'web-path-traversal',
    pack: 'web',
    name: 'Path traversal attempts',
    severity: 'medium',
    tactic: 'TA0001',
    technique: 'T1190',
    definition: {
      type: 'threshold',
      query: `${WEB} @http.url:(*../* OR *..%2f* OR *%2e%2e%2f* OR */etc/passwd* OR *win.ini*)`,
      groupBy: ['@network.client.ip'],
      measure: 'count',
      operator: '>',
      threshold: 3,
      windowMinutes: 10,
    },
    description: 'Requests trying to escape the web root (../ sequences, /etc/passwd).',
    triage: `1. Check for 200 responses: a successful traversal leaks files from the server.
2. Block the client and check the affected endpoints for unsanitised file paths.`,
  },
  {
    key: 'web-client-error-anomaly',
    pack: 'web',
    name: 'Anomalous rate of client errors',
    severity: 'medium',
    tactic: 'TA0043',
    technique: 'T1595',
    definition: {
      type: 'anomaly',
      query: `${WEB} @http.status_code:[400 TO 499]`,
      groupBy: ['service'],
      measure: 'count',
      bucketMinutes: 10,
      baselineHours: 24,
      sensitivity: 4,
      minValue: 50,
    },
    description: 'Far more 4xx responses than usual for a service: content discovery, credential attacks or a broken client release.',
    triage: `1. Break the errors down by status, client IP and path to tell an attack from a bad deploy.
2. 401 and 403 spikes point to credential attacks; 404 spikes to content discovery.`,
  },
  {
    key: 'web-data-exfiltration',
    pack: 'web',
    name: 'Unusual volume of data sent to one client',
    severity: 'high',
    tactic: 'TA0010',
    technique: 'T1567',
    definition: {
      type: 'anomaly',
      query: WEB,
      groupBy: ['@network.client.ip'],
      measure: 'sum',
      field: '@network.bytes_written',
      bucketMinutes: 15,
      baselineHours: 24,
      sensitivity: 5,
      minValue: 50 * 1024 * 1024,
    },
    description: 'One client downloaded far more data than usual: a scraper or bulk export of data.',
    triage: `1. Identify what was downloaded (paths, user) and whether the client is a known integration.
2. Rate-limit or block the client and check for a compromised API token.`,
  },
  {
    key: 'web-shell-request',
    pack: 'web',
    name: 'Web shell request',
    severity: 'high',
    tactic: 'TA0003',
    technique: 'T1505.003',
    definition: {
      type: 'threshold',
      query: `${WEB} @http.url:(*.php?cmd=* OR *.jsp?cmd=* OR *.aspx?cmd=* OR *c99.php* OR *r57.php* OR *webshell* OR *shell.php*) -@http.status_code:404`,
      groupBy: ['host'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'Requests to a script that looks like a web shell, answered with something other than 404.',
    triage: `1. Check whether the file exists on the server; if it does, the server is compromised.
2. Find how it was uploaded and remove it; rotate credentials stored on the server.`,
  },

  // ------------------------------------------------------------------------------------- Opsvorn
  {
    key: 'opsvorn-admin-created',
    pack: 'opsvorn',
    name: 'Opsvorn administrator added',
    severity: 'high',
    tactic: 'TA0003',
    technique: 'T1136',
    definition: {
      type: 'threshold',
      query: 'source:opsvorn-audit @evt.name:(user.create OR user.update OR user.role_change) @opsvorn.meta.role:(admin OR owner)',
      groupBy: ['@usr.email'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'A user was given the admin or owner role in your Opsvorn organization.',
    triage: `1. Confirm the change with the person who made it (\`@usr.email\`).
2. Admins can change paging and disable rules; keep them few.`,
  },
  {
    key: 'opsvorn-api-key-burst',
    pack: 'opsvorn',
    name: 'Opsvorn API keys created in bulk',
    severity: 'medium',
    tactic: 'TA0003',
    technique: 'T1098.001',
    definition: {
      type: 'threshold',
      query: 'source:opsvorn-audit @evt.name:api_key.create',
      groupBy: ['@usr.email'],
      measure: 'count',
      operator: '>=',
      threshold: 3,
      windowMinutes: 30,
    },
    description: 'One person created several API keys in a short time. API keys keep working after a password reset.',
    triage: `1. Check what the keys are for and revoke unexpected ones in Settings → API keys.
2. Review the person's other recent changes.`,
  },
  {
    key: 'opsvorn-login-brute-force',
    pack: 'opsvorn',
    name: 'Opsvorn sign-in brute force',
    severity: 'high',
    tactic: 'TA0006',
    technique: 'T1110',
    definition: {
      type: 'threshold',
      query: 'source:opsvorn-audit @evt.name:user.login_failed',
      groupBy: ['@network.client.ip'],
      measure: 'count',
      operator: '>',
      threshold: 10,
      windowMinutes: 10,
    },
    description: 'Many failed sign-ins to your Opsvorn organization from one IP address.',
    triage: `1. Check the targeted accounts and whether any later signed in from the same IP.
2. Block the IP in front of Opsvorn.`,
  },
  {
    key: 'opsvorn-mass-deletion',
    pack: 'opsvorn',
    name: 'Opsvorn mass deletion',
    severity: 'high',
    tactic: 'TA0040',
    technique: 'T1485',
    definition: {
      type: 'threshold',
      query: 'source:opsvorn-audit @evt.name:*.delete',
      groupBy: ['@usr.email'],
      measure: 'count',
      operator: '>',
      threshold: 10,
      windowMinutes: 10,
    },
    description: 'One person deleted many monitors, services or other objects in a few minutes.',
    triage: `1. Confirm the clean-up was intended.
2. If not, suspend the account and restore the objects from backup or configuration as code.`,
  },

  // ------------------------------------------------------------------------------------- Threat intel
  {
    key: 'intel-ip-match',
    pack: 'threat-intel',
    name: 'Traffic from a threat intel IP',
    severity: 'high',
    tactic: 'TA0011',
    technique: 'T1071.001',
    definition: {
      type: 'threat_intel',
      query: '*',
      fields: ['@network.client.ip', '@network.destination.ip', '@sourceIPAddress', '@client.ipAddress', '@sourceIPs', '@http.client_ip'],
      listIds: [],
    },
    description: 'A log contains an IP address from one of your enabled threat intel lists.',
    triage: `1. Check what the address did: sign-in attempts, API calls, requests and their response codes.
2. Block it at the edge if it is not already, and look for successful activity.`,
  },
  {
    key: 'intel-domain-match',
    pack: 'threat-intel',
    name: 'Request involving a threat intel domain',
    severity: 'high',
    tactic: 'TA0011',
    technique: 'T1071.001',
    definition: {
      type: 'threat_intel',
      query: '*',
      fields: ['@dns.question.name', '@http.host', '@url.full', '@http.url', '@http.referer'],
      listIds: [],
    },
    description: 'A log contains a domain (or a URL or host name under it) from one of your enabled threat intel lists.',
    triage: `1. Find the host or user that contacted the domain.
2. Malware callbacks repeat: check for regular intervals and block the domain at your resolver or proxy.`,
  },
  ...WORKLOAD_RULES,
];

export const CATALOG_BY_KEY = new Map(SIEM_CATALOG.map((r) => [r.key, r]));
