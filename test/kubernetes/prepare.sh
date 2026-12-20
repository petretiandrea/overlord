#!/usr/bin/env bash
# Prepares a kind cluster for the Kubernetes contract suite (ADR 0013, 0014):
#  1. namespace, Role, RoleBinding and ServiceAccount come from `helm template --show-only`
#     of charts/overlord: the same templates the chart installs;
#  2. a ServiceAccount that holds only that Role gives the token the backend runs with.
# Prints the OVERLORD_K8S_* variables for the test on stdout (eval-able); log goes to stderr.
set -euo pipefail
cd "$(dirname "$0")/../.."

release=overlord
runner=overlord-test-controller
runner_namespace=default

kubectl create serviceaccount "$runner" -n "$runner_namespace" --dry-run=client -o yaml | kubectl apply -f - >&2
helm template "$release" charts/overlord --kube-version 1.31.0 \
  --set controllerServiceAccount.name="$runner" \
  --set controllerServiceAccount.namespace="$runner_namespace" \
  --set networkPolicy.enabled=true \
  --set executionPort=8081 \
  --show-only templates/agents-namespace.yaml \
  --show-only templates/agents-serviceaccount.yaml \
  --show-only templates/agents-role.yaml \
  --show-only templates/agents-rolebinding.yaml \
  --show-only templates/agents-networkpolicy.yaml \
  --show-only templates/controller-networkpolicy.yaml | kubectl apply -f - >&2

server=$(kubectl config view --raw --minify -o jsonpath='{.clusters[0].cluster.server}')
ca_file=$(mktemp)
kubectl config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > "$ca_file"
token=$(kubectl create token "$runner" -n "$runner_namespace" --duration=2h)

echo "export OVERLORD_K8S_TEST=1"
echo "export OVERLORD_K8S_SERVER='$server'"
echo "export OVERLORD_K8S_CA_FILE='$ca_file'"
echo "export OVERLORD_K8S_TOKEN='$token'"
echo "export OVERLORD_K8S_NAMESPACE='${release}-agents'"
echo "export OVERLORD_K8S_NETWORK=1"
echo "export OVERLORD_K8S_SERVICE_ACCOUNT=overlord-agents"
echo "export OVERLORD_K8S_IMAGE=overlord-agent-test:ci"
