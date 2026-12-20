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
