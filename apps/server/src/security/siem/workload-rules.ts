// Detection rules for what the agent sees on machines and in containers (source:workload), and for Falco.
import type { CatalogRule } from './catalog';

type WorkloadRule = Omit<CatalogRule, 'pack' | 'definition'> & { query: string; groupBy?: string[] };

/** One record is enough: the agent tells of the same thing only once in ten minutes. */
const when = ({ query, groupBy = ['host'], ...rule }: WorkloadRule): CatalogRule => ({
  ...rule,
  pack: 'workload',
  definition: { type: 'threshold', query, groupBy, measure: 'count', operator: '>=', threshold: 1, windowMinutes: 10 },
});

const STARTED = 'source:workload @evt.name:process_start';
const FILE = 'source:workload @evt.name:(file_create OR file_write OR file_attributes)';
const SHELL = '@process.name:(sh OR bash OR dash OR ash OR zsh OR ksh OR fish OR busybox)';
const NOT_A_PACKAGE = '-@package_update:true';

export const WORKLOAD_RULES: CatalogRule[] = [
  when({
    key: 'workload-remote-shell',
    name: 'Shell with a network connection as its input',
    severity: 'critical',
    tactic: 'TA0002',
    technique: 'T1059.004',
    query: `${STARTED} @network.destination.ip:* @process.name:(sh OR bash OR dash OR ash OR zsh OR ksh OR busybox OR python* OR perl* OR ruby* OR php* OR lua*)`,
    description: 'A shell or script interpreter takes its input from another machine. That is how a reverse or bind shell works, whatever its command line looks like.',
    triage: `1. Isolate the host. \`@network.destination.ip\` is the other end: block it and search for it on other hosts.
2. \`@process.ancestors\` leads to the service that was exploited.
3. List what the shell started: \`source:workload @process.ancestors:<name of the shell>\` on this host.`,
  }),
  when({
    key: 'workload-web-server-shell',
    name: 'Web server started a shell',
    severity: 'high',
    tactic: 'TA0003',
    technique: 'T1505.003',
    query: `${STARTED} ${SHELL} @process.parent_name:(nginx OR apache2 OR httpd OR lighttpd OR caddy OR haproxy OR php-fpm* OR w3wp)`,
    description: 'A web server ran a shell. Web shells and command injection look like this; a few applications also call shell commands on purpose.',
    triage: `1. Read \`@process.command_line\`: does the application run this command itself? If so, add a suppression for it.
2. Otherwise look at the requests to this host in the same minute and at new files in the web root.
3. Isolate the host and replace it from a clean image.`,
  }),
  when({
    key: 'workload-database-shell',
    name: 'Database started a shell',
    severity: 'high',
    tactic: 'TA0002',
    technique: 'T1059.004',
    query: `${STARTED} ${SHELL} @process.parent_name:(postgres OR mysqld OR mariadbd OR mongod OR redis-server OR valkey-server OR memcached)`,
    description: 'A database server ran a shell, for example through COPY … FROM PROGRAM, a user-defined function or an exposed Redis.',
    triage: `1. Backup commands such as PostgreSQL's \`archive_command\` run this way. Suppress those by their command line.
2. Otherwise find the session that did it in the database log and revoke its credentials.
3. Check whether the database can be reached from the internet.`,
  }),
  when({
    key: 'workload-temporary-program',
    name: 'Program started from a temporary folder',
    severity: 'medium',
    tactic: 'TA0002',
    technique: 'T1204',
    query: `${STARTED} @process.from_temp:true -@process.executable:/tmp/go-build* -@process.ancestors:(dpkg OR apt OR apt-get OR rpm OR dnf OR yum OR pip* OR cargo)`,
    description: 'A program or script in /tmp, /var/tmp or /dev/shm was started. Attackers use these folders because everyone may write there.',
    triage: `1. Find where the file came from: \`@process.parent_command_line\` and the programs started just before it.
2. Compute its hash and look it up.
3. Mount /tmp and /dev/shm with \`noexec\` where nothing needs to run from them.`,
  }),
  when({
    key: 'workload-fileless-program',
    name: 'Program runs without a file on disk',
    severity: 'high',
    tactic: 'TA0005',
    technique: 'T1620',
    query: `${STARTED} @process.deleted:true -@process.executable:(*runc* OR *crun*)`,
    description: 'The file of a started program was already deleted, or it only ever existed in memory. Malware does this to leave nothing behind.',
    triage: `1. Save the program while it runs: \`cp /proc/<pid>/exe /root/evidence\`.
2. Look at its connections and at \`@process.ancestors\`.
3. Treat the host as compromised unless you know the program.`,
  }),
  when({
    key: 'workload-preloaded-library',
    name: 'Library set to load into every program',
    severity: 'critical',
    tactic: 'TA0005',
    technique: 'T1574.006',
    query: `${FILE} @file.path:/etc/ld.so.preload`,
    description: 'A library named in /etc/ld.so.preload is loaded into every program that starts. Rootkits use it to hide files, processes and connections.',
    triage: `1. Read the file from another system or a rescue disk: on this one the tools may be lying.
2. Unless a security product you run put it there, replace the host.`,
  }),
  when({
    key: 'workload-sudo-rights-changed',
    name: 'Sudo rights changed',
    severity: 'high',
    tactic: 'TA0004',
    technique: 'T1548.003',
    query: `${FILE} @file.path:(/etc/sudoers OR /etc/sudoers.d/*) ${NOT_A_PACKAGE}`,
    description: 'The rules that decide who may act as root were changed.',
    triage: `1. Compare the file with your configuration management.
2. Find who did it: programs started on the host in that minute, with \`@usr.login\` as the person who signed in.`,
  }),
  when({
    key: 'workload-accounts-changed',
    name: 'User accounts changed on a host',
    severity: 'low',
    tactic: 'TA0003',
    technique: 'T1136.001',
    query: `${FILE} @file.path:(/etc/passwd OR /etc/shadow OR /etc/group OR /etc/gshadow) ${NOT_A_PACKAGE}`,
    description: 'A user or group was added, removed or got a new password outside of a package installation.',
    triage: `1. Look for \`useradd\`, \`usermod\` or \`passwd\` among the programs started in that minute.
2. Remove accounts nobody asked for, above all those with the user number 0.`,
  }),
  when({
    key: 'workload-sign-in-settings-changed',
    name: 'Sign-in settings of a host changed',
    severity: 'medium',
    tactic: 'TA0006',
    technique: 'T1556.003',
    query: `${FILE} @file.path:(/etc/pam.d/* OR /etc/pam.conf OR /etc/ssh/sshd_config*) ${NOT_A_PACKAGE}`,
    description: 'The settings of the SSH server or of PAM changed. A single line there can let anyone in or record passwords.',
    triage: `1. Compare the file with your configuration management.
2. Look for \`PermitRootLogin\`, \`AuthorizedKeysCommand\` and PAM modules outside the system's library folder.`,
  }),
  when({
    key: 'workload-cron-changed',
    name: 'Scheduled job added or changed',
    severity: 'medium',
    tactic: 'TA0003',
    technique: 'T1053.003',
    query: `${FILE} @file.path:(/etc/cron* OR /etc/anacrontab OR /var/spool/cron/*) ${NOT_A_PACKAGE}`,
    description: 'A cron job was added or changed outside of a package installation. Miners and backdoors come back this way after they are killed.',
    triage: `1. Read the job. Downloads, encoded text and programs in /tmp are bad signs.
2. If it isn't yours, remove it only after you found what else was changed.`,
  }),
  when({
    key: 'workload-service-changed',
    name: 'Service that starts with the machine added or changed',
    severity: 'medium',
    tactic: 'TA0003',
    technique: 'T1543.002',
    query: `${FILE} @file.path:(/etc/systemd/system/* OR /usr/local/lib/systemd/* OR /etc/init.d/* OR /etc/rc.local) ${NOT_A_PACKAGE}`,
    description: 'A systemd unit or start script was added or changed outside of a package installation.',
    triage: `1. Read \`ExecStart\` of the unit and check the program it runs.
2. Deployments do this too: suppress the units you deploy by their path.`,
  }),
  when({
    key: 'workload-shell-profile-changed',
    name: 'Commands added that run when someone signs in',
    severity: 'low',
    tactic: 'TA0003',
    technique: 'T1546.004',
    query: `${FILE} @file.path:(/etc/profile* OR /etc/bash.bashrc OR /etc/bashrc OR /etc/environment OR /root/.bash* OR /root/.profile) ${NOT_A_PACKAGE}`,
    description: 'A file that every shell reads on start was changed. Commands in it run with the rights of whoever signs in.',
    triage: '1. Compare the file with your configuration management and look for commands that download or start something.',
  }),
  when({
    key: 'workload-system-program-replaced',
    name: 'System program changed outside of an update',
    severity: 'high',
    tactic: 'TA0003',
    technique: 'T1554',
    query: `source:workload @evt.name:file_write @file.kind:programs ${NOT_A_PACKAGE} -@file.path:/usr/local/*`,
    description: 'The content of a program in /usr/bin or /usr/sbin changed while no package manager was running.',
    triage: `1. Verify it against its package: \`dpkg --verify\` or \`rpm -Va\`.
2. If it differs, the host can't be trusted: replace it and keep a copy of the file.`,
  }),
  when({
    key: 'workload-setuid-added',
    name: 'Program now runs with the rights of its owner',
    severity: 'high',
    tactic: 'TA0004',
    technique: 'T1548.001',
    query: `source:workload @file.setuid:true ${NOT_A_PACKAGE}`,
    description: 'A program got the setuid bit, so anyone who starts it acts as its owner. On a shell or a tool such as find, that gives root to everyone.',
    triage: `1. Remove it with \`chmod u-s <file>\` unless you know why it is needed.
2. Find who set it: programs named \`chmod\` or \`install\` in that minute.`,
  }),
  when({
    key: 'workload-kernel-module',
    name: 'Unsigned kernel module loaded',
    severity: 'medium',
    tactic: 'TA0003',
    technique: 'T1547.006',
    query: 'source:workload @evt.name:module_load @kernel.unsigned:true',
    description: 'The kernel loaded a module without a valid signature. Drivers built on the machine look the same as a rootkit.',
    triage: `1. Look the module up with \`modinfo <name>\`: drivers for graphics cards, ZFS or VPNs are common and harmless.
2. A module without a file on disk is a rootkit: replace the host.`,
  }),
  when({
    key: 'workload-new-port',
    name: 'New port open to the network',
    severity: 'info',
    tactic: 'TA0011',
    technique: 'T1571',
    query: 'source:workload @evt.name:listen @network.reach:network',
    groupBy: ['host', '@process.name'],
    description: 'A program began to wait for connections from other machines at a port that was not in use on this host during the last day.',
    triage: `1. Check that the program is meant to be reached from outside.
2. Close the port in the firewall or bind the program to 127.0.0.1 if it isn't.`,
  }),
  when({
    key: 'workload-installed-in-container',
    name: 'Package installed in a running container',
    severity: 'low',
    tactic: 'TA0011',
    technique: 'T1105',
    query: `${STARTED} @container.id:* @process.name:(apt OR apt-get OR dpkg OR apk OR yum OR dnf OR microdnf OR rpm OR pip OR pip3)`,
    groupBy: ['host', '@container.id'],
    description: 'A package manager ran in a container after it was started. Containers should only change with their image.',
    triage: `1. Find out whether a person did it while looking for a problem.
2. If not, look for a shell that a service in the container started, and recreate the container from its image.`,
  }),
  when({
    key: 'workload-container-shell',
    name: 'Someone opened a shell in a container',
    severity: 'low',
    tactic: 'TA0002',
    technique: 'T1609',
    query: `${STARTED} ${SHELL} @container.id:* @process.terminal:true`,
    groupBy: ['host', '@container.id'],
    description: 'A shell with a terminal was started in a container, as `docker exec -it` and `kubectl exec -it` do.',
    triage: '1. Match it with the audit log of Kubernetes or of the host to learn who it was.',
  }),
  when({
    key: 'workload-credentials-from-metadata',
    name: 'Cloud credentials requested by hand',
    severity: 'medium',
    tactic: 'TA0006',
    technique: 'T1552.005',
    query: `${STARTED} @process.command_line:(*169.254.169.254* OR *169.254.170.2* OR *metadata.google.internal*) -@process.ancestors:cloud-init`,
    description: "A command asked the cloud provider's metadata address, which hands out the credentials of the machine's role.",
    triage: `1. Check whether the command belongs to a start script.
2. If not, revoke the sessions of the role and look for its use from unknown addresses in the cloud's audit log.
3. On AWS, require IMDSv2 with a hop limit of 1.`,
  }),
  when({
    key: 'workload-traces-removed',
    name: 'Logs or command history removed',
    severity: 'high',
    tactic: 'TA0005',
    technique: 'T1070',
    query: `${STARTED} @process.name:(rm OR shred OR truncate OR ln OR unlink) @process.command_line:(*_history* OR */var/log/auth.log* OR */var/log/secure* OR */var/log/wtmp* OR */var/log/btmp* OR */var/log/audit/*) -@process.ancestors:logrotate`,
    description: 'A command deleted or emptied the command history or the logs of sign-ins.',
    triage: `1. What was sent to Opsvorn before is still there: read this host's logs for the time before.
2. \`@usr.login\` is the account that signed in.`,
  }),
  when({
    key: 'workload-downloaded-script',
    name: 'Downloaded script run at once',
    severity: 'medium',
    tactic: 'TA0011',
    technique: 'T1105',
    query: `${STARTED} @process.command_line:(*curl*http*|*sh* OR *wget*http*|*sh* OR *base64*-d*|*sh*)`,
    description: 'A shell command downloads or decodes something and hands it straight to a shell.',
    triage: `1. Open the address in a safe place and read the script.
2. Installers of well-known tools do this too: suppress their addresses.`,
  }),
  when({
    key: 'workload-attack-tool',
    name: 'Scanner or password cracker started',
    severity: 'medium',
    tactic: 'TA0007',
    technique: 'T1046',
    query: `${STARTED} @process.name:(nmap OR masscan OR zmap OR nikto OR hydra OR medusa OR john OR hashcat OR sqlmap OR chisel OR linpeas* OR pspy*)`,
    description: 'A tool that searches for open ports, weak passwords or ways to become root was started.',
    triage: '1. Ask the person behind `@usr.login`. Without a planned test, treat the host as compromised.',
  }),
  when({
    key: 'workload-falco',
    name: 'Falco raised an alert',
    severity: 'medium',
    tactic: 'TA0002',
    technique: 'T1059',
    query: 'source:falco @priority:(Emergency OR Alert OR Critical OR Error OR Warning)',
    groupBy: ['host', '@rule'],
    description: 'Falco, which watches system calls, matched one of its own rules with a priority of Warning or higher.',
    triage: '1. `@rule`, `@process.command_line` and `@output_fields` tell what happened. Tune rules that fire for normal work in Falco itself.',
  }),
];
