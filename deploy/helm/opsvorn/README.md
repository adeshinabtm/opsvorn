# opsvorn

Runs [Opsvorn](https://opsvorn.com) on Kubernetes: the server, a volume for screenshots and, if you want, a small PostgreSQL.

To *monitor* a cluster, use the [`opsvorn-k8s`](../opsvorn-k8s) chart.

## Install

```bash
helm install opsvorn oci://ghcr.io/adeshinabtm/charts/opsvorn \
  --namespace opsvorn --create-namespace \
  --set baseUrl=https://opsvorn.example.com \
  --set postgresql.enabled=true
```

The chart uses `ghcr.io/adeshinabtm/opsvorn`, which is published with every release. To run your own build, push it to a registry your cluster can read and set `image.repository` and `image.tag`:

```bash
docker build -t registry.example.com/opsvorn:my-build .
docker push registry.example.com/opsvorn:my-build
```

`baseUrl` is the address people open. The chart needs exactly one database: `postgresql.enabled=true`, `database.url` or `database.existingSecret`.

## A production installation

```yaml
# values.yaml
baseUrl: https://opsvorn.example.com
secretKey:
  existingSecret: opsvorn-secret      # key: secret
database:
  existingSecret: opsvorn-database    # key: url
ingress:
  enabled: true
  className: nginx
  tlsSecretName: opsvorn-tls
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt
    nginx.ingress.kubernetes.io/proxy-body-size: 64m
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
```

```bash
kubectl create namespace opsvorn
kubectl -n opsvorn create secret generic opsvorn-secret --from-literal=secret="$(openssl rand -hex 32)"
kubectl -n opsvorn create secret generic opsvorn-database --from-literal=url='postgres://user:password@host:5432/opsvorn'
helm install opsvorn oci://ghcr.io/adeshinabtm/charts/opsvorn --namespace opsvorn -f values.yaml
```

The two nginx annotations allow large telemetry uploads and keep live updates open. Other ingress controllers have their own names for these.

## Values

| Value | Default | Meaning |
|---|---|---|
| `baseUrl` | – | Public address, without a path. Required. |
| `image.repository`, `image.tag` | `ghcr.io/adeshinabtm/opsvorn`, the chart's app version | The Opsvorn image |
| `replicas` | `1` | Several replicas need `persistence.enabled=false` or a volume that allows ReadWriteMany |
| `secretKey.value`, `secretKey.existingSecret` | generated once | `OPSVORN_SECRET` |
| `secretKey.previous` | – | The value from before you changed it |
| `database.url`, `database.existingSecret` | – | An existing PostgreSQL 14 or later |
| `postgresql.enabled` | `false` | Run a small PostgreSQL in the cluster |
| `postgresql.storage`, `postgresql.storageClassName` | `20Gi`, cluster default | Its volume |
| `postgresql.resources.limits.memory` | `2Gi` | Includes the 256Mi memory-backed `/dev/shm`; keep the limit above that when changing it |
| `persistence.*` | `5Gi` | The volume for browser check screenshots |
| `service.*` | `ClusterIP`, port 80 | The service in front of Opsvorn |
| `ingress.*` | off | Ingress for the host in `baseUrl` |
| `env`, `envFrom` | – | [Any other setting](../../../docs/self-hosting.md#all-settings) |
| `resources` | 500m CPU and 1 Gi, up to 3 Gi | Browser checks need the memory |

With Argo CD, Flux or `helm template`, set `secretKey.*` and `postgresql.password` yourself. Those tools render the chart without looking into the cluster, so generated values would change every time.

## Backup

With `postgresql.enabled=true`:

```bash
kubectl -n opsvorn exec opsvorn-postgresql-0 -- pg_dump -U opsvorn -Fc opsvorn > opsvorn.dump
```

Restore into an empty installation:

```bash
kubectl -n opsvorn scale deployment/opsvorn --replicas=0
kubectl -n opsvorn exec -i opsvorn-postgresql-0 -- pg_restore -U opsvorn -d opsvorn --clean --if-exists < opsvorn.dump
kubectl -n opsvorn scale deployment/opsvorn --replicas=1
```

Keep a copy of the secret key too. Saved credentials can't be read without it.

## Uninstall

`helm uninstall opsvorn -n opsvorn` keeps the PostgreSQL volume (`data-opsvorn-postgresql-0`), but deletes the generated secret key. Save the key first if you want to use the data again.
