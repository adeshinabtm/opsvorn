import { defineTile } from '../../build';

export default defineTile({
  id: 'argocd',
  name: 'Argo CD',
  category: 'devtools',
  link: '/data-sources/devtools/argocd',
  description: 'Argo CD syncs recorded as deployments through argocd-notifications, failed syncs and degraded health included: on the change timeline, in DORA metrics and next to the alerts they cause.',
  overview: `GitOps deploys happen when Argo CD syncs, not when CI finishes. Opsvorn's Argo CD connection receives argocd-notifications webhooks. A running sync opens a deployment and the application turning Synced and Healthy completes it. A failed sync, or health turning Degraded within an hour of the sync, fails it. So deployment frequency, change failure rate and time to restore count GitOps rollouts too.

Open this tile to connect Argo CD (Data sources → Dev tools → Argo CD), then install the notifications config from the Opsvorn repository as below.`,
  logo: { monogram: 'Ar', color: '#EF7B4D' },
  keywords: ['argo cd', 'argocd', 'gitops', 'kubernetes', 'deployments', 'sync', 'dora'],
  links: [{ label: 'Argo CD notifications', url: 'https://argo-cd.readthedocs.io/en/stable/operator-manual/notifications/' }],
  sources: [
    {
      kind: 'webhook',
      title: 'Send syncs with argocd-notifications',
      steps: [
        { title: 'Connect Argo CD in Opsvorn', body: 'Data sources → Dev tools → Argo CD → Connect. Copy the webhook URL and the bearer token.' },
        {
          title: 'Store the URL and token',
          body: 'Add them to the notifications secret.',
          snippet: {
            language: 'bash',
            code: `kubectl -n argocd patch secret argocd-notifications-secret --type merge \\
  -p '{"stringData": {"opsvorn-url": "<webhook url>", "opsvorn-token": "<token>"}}'`,
          },
        },
        {
          title: 'Add the Opsvorn service, template and triggers',
          body: 'The file adds the opsvorn webhook service, the opsvorn-app template and five opsvorn-* triggers without changing your own triggers.',
          snippet: {
            language: 'bash',
            code: `curl -fsSL {{baseUrl}}/install/argocd-notifications.yaml -o opsvorn-notifications.yaml
kubectl -n argocd patch configmap argocd-notifications-cm --patch-file opsvorn-notifications.yaml`,
          },
        },
        {
          title: 'Subscribe applications',
          body: 'Annotate each application, or set defaultTriggers for a whole project. The opsvorn.com/ annotations name the service and environment when the application name does not.',
          snippet: {
            language: 'bash',
            code: `kubectl -n argocd annotate application checkout-prod \\
  notifications.argoproj.io/subscribe.opsvorn-sync-running.opsvorn= \\
  notifications.argoproj.io/subscribe.opsvorn-sync-succeeded.opsvorn= \\
  notifications.argoproj.io/subscribe.opsvorn-sync-failed.opsvorn= \\
  notifications.argoproj.io/subscribe.opsvorn-health-degraded.opsvorn= \\
  notifications.argoproj.io/subscribe.opsvorn-deployed.opsvorn= \\
  opsvorn.com/service=checkout opsvorn.com/env=production`,
          },
        },
      ],
    },
  ],
});
