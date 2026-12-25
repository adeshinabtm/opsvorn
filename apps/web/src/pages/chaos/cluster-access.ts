const NAMESPACE = 'opsvorn';
const ACCOUNT = 'opsvorn-chaos';
const SECRET = 'opsvorn-chaos-token';

const access = (namespace: string) => `---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${ACCOUNT}
  namespace: ${namespace}
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["list", "delete"]
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["list", "patch"]
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    verbs: ["get", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${ACCOUNT}
  namespace: ${namespace}
subjects:
  - kind: ServiceAccount
    name: ${ACCOUNT}
    namespace: ${NAMESPACE}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${ACCOUNT}
`;

/** A service account that can do what Kubernetes faults need, only in the given namespaces. */
export function clusterManifest(namespaces: string[]): string {
  return `apiVersion: v1
kind: Namespace
metadata:
  name: ${NAMESPACE}
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${ACCOUNT}
  namespace: ${NAMESPACE}
---
apiVersion: v1
kind: Secret
type: kubernetes.io/service-account-token
metadata:
  name: ${SECRET}
  namespace: ${NAMESPACE}
  annotations:
    kubernetes.io/service-account.name: ${ACCOUNT}
${(namespaces.length ? namespaces : ['default']).map(access).join('')}`;
}

/** Prints the API server address, the token and the CA certificate. */
export const CLUSTER_VALUES = `kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}{"\\n"}'
kubectl -n ${NAMESPACE} get secret ${SECRET} -o go-template='{{.data.token | base64decode}}{{"\\n"}}'
kubectl -n ${NAMESPACE} get secret ${SECRET} -o go-template='{{index .data "ca.crt" | base64decode}}'`;
