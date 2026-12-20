{{- define "overlord.agentsNamespace" -}}
{{- default (printf "%s-agents" .Release.Name) .Values.agents.namespace.name -}}
{{- end -}}

{{- define "overlord.controllerServiceAccount" -}}
{{- default .Release.Name .Values.controllerServiceAccount.name -}}
{{- end -}}

{{- define "overlord.controllerNamespace" -}}
{{- default .Release.Namespace .Values.controllerServiceAccount.namespace -}}
{{- end -}}
