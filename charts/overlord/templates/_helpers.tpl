{{- define "overlord.agentsNamespace" -}}
{{- default (printf "%s-agents" .Release.Name) .Values.agents.namespace.name -}}
{{- end -}}

{{- define "overlord.controllerServiceAccount" -}}
{{- default .Release.Name .Values.controllerServiceAccount.name -}}
{{- end -}}

{{- define "overlord.controllerNamespace" -}}
{{- default .Release.Namespace .Values.controllerServiceAccount.namespace -}}
{{- end -}}

{{/* Labels selecting the controller Pods; default is the release instance label. */}}
{{- define "overlord.controllerPodLabels" -}}
{{- if .Values.networkPolicy.controller.podLabels -}}
{{- toYaml .Values.networkPolicy.controller.podLabels -}}
{{- else -}}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
{{- end -}}

{{/* Name stakater/application gives the controller Deployment, Service and PVC prefix. */}}
{{- define "overlord.controllerName" -}}
{{- default .Release.Name .Values.controller.applicationName | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "overlord.executionToolsUrl" -}}
http://{{ include "overlord.controllerName" . }}.{{ .Release.Namespace }}.svc:{{ .Values.executionPort }}
{{- end -}}

{{/* Secret holding OVERLORD_API_TOKEN: the user's or the one the chart generates. */}}
{{- define "overlord.secretName" -}}
{{- default (printf "%s-secrets" .Release.Name) .Values.secrets.existingSecret -}}
{{- end -}}

{{- define "overlord.appVersion" -}}
{{- default .Chart.AppVersion .Values.controller.deployment.image.tag -}}
{{- end -}}

{{- define "overlord.controllerImage" -}}
{{- printf "%s:%s" .Values.controller.deployment.image.repository (include "overlord.appVersion" .) -}}
{{- end -}}

{{- define "overlord.agentImage" -}}
{{- printf "%s:%s" .Values.agents.image.repository (default .Chart.AppVersion .Values.agents.image.tag) -}}
{{- end -}}

{{/* Seconds of a duration written as 1h30m, 30m or 90s; fails on anything else. */}}
{{- define "overlord.drainSeconds" -}}
{{- $text := toString .Values.upgrade.drainTimeout -}}
{{- if not (regexMatch "^([0-9]+h)?([0-9]+m)?([0-9]+s)?$" $text) -}}{{- fail "upgrade.drainTimeout must look like 30m, 1h30m or 90s" -}}{{- end -}}
{{- $seconds := 0 -}}
{{- range $part := regexFindAll "[0-9]+[hms]" $text -1 -}}
{{- $n := int (regexFind "[0-9]+" $part) -}}
{{- $unit := regexFind "[hms]" $part -}}
{{- $seconds = add $seconds (mul $n (ternary 3600 (ternary 60 1 (eq $unit "m")) (eq $unit "h"))) -}}
{{- end -}}
{{- if le $seconds 0 -}}{{- fail "upgrade.drainTimeout must be positive" -}}{{- end -}}
{{- $seconds -}}
{{- end -}}

{{/* Checks that need several values at once; renders nothing. */}}
{{- define "overlord.validate" -}}
{{- if ne (toString .Values.secrets.existingSecret) (toString .Values.global.secrets.existingSecret) -}}
{{- fail "secrets.existingSecret must also be set as global.secrets.existingSecret (subcharts cannot read the parent's values): --set secrets.existingSecret=NAME --set global.secrets.existingSecret=NAME" -}}
{{- end -}}
{{- if or (lt (int .Values.maxConcurrent) 1) (gt (int .Values.maxConcurrent) 32) -}}
{{- fail "maxConcurrent must be between 1 and 32" -}}
{{- end -}}
{{- /* ADR 0029: the controller keeps coordination state in memory, so a second one must never run,
not even for the overlap of a rolling update. The subchart would accept all three. */ -}}
{{- if gt (int .Values.controller.deployment.replicas) 1 -}}
{{- fail "controller.deployment.replicas must be 0 or 1: Overlord runs a single controller (ADR 0029)" -}}
{{- end -}}
{{- if (.Values.controller.autoscaling | default dict).enabled -}}
{{- fail "controller.autoscaling.enabled must stay false: Overlord runs a single controller (ADR 0029)" -}}
{{- end -}}
{{- if ne (toString (.Values.controller.deployment.strategy | default dict).type) "Recreate" -}}
{{- fail "controller.deployment.strategy.type must be Recreate: a rolling update would run two controllers at once (ADR 0029)" -}}
{{- end -}}
{{- $grace := int .Values.controller.deployment.terminationGracePeriodSeconds -}}
{{- $minimum := int (add (include "overlord.drainSeconds" . | int) 60) -}}
{{- if lt $grace $minimum -}}
{{- fail (printf "controller.deployment.terminationGracePeriodSeconds (%d) must be at least %d, 60s more than upgrade.drainTimeout, or Kubernetes kills the Works it is waiting for" $grace $minimum) -}}
{{- end -}}
{{- /* lookup is empty under `helm template` and when the API is unreachable: the check is skipped then. */ -}}
{{- $classes := lookup "storage.k8s.io/v1" "StorageClass" "" "" -}}
{{- if $classes -}}
{{- $known := list -}}
{{- range $classes.items }}{{ $known = append $known .metadata.name }}{{ end -}}
{{- $wanted := dict "controller.persistence.storageClass" (.Values.controller.persistence.storageClass | default "") "agents.workspace.storageClass" (.Values.agents.workspace.storageClass | default "") -}}
{{- if .Values.controller.persistence.existingClaim -}}{{- $_ := set $wanted "controller.persistence.storageClass" "" -}}{{- end -}}
{{- range $key, $name := $wanted -}}
{{- if and $name (ne $name "-") (not (has $name $known)) -}}
{{- fail (printf "StorageClass %q (%s) does not exist in the cluster. Available: %s. Pick one of them or leave the value empty for the cluster default." $name $key (join ", " $known)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
