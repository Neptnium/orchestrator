{{- define "orch.serverName" -}}
{{- printf "orch-%s" .Release.Name -}}
{{- end -}}

{{- define "orch.serverSelector" -}}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
app.kubernetes.io/name: {{ .Chart.Name }}
orch.role: server
{{- end -}}

{{- define "orch.sandboxNamespace" -}}
{{- default .Release.Namespace .Values.sandbox.namespace -}}
{{- end -}}

{{- define "orch.instanceId" -}}
{{- $identity := printf "%s/%s" .Release.Namespace .Release.Name -}}
{{- default (printf "%s-%s" .Release.Name (sha256sum $identity | trunc 8)) .Values.sandbox.instanceId -}}
{{- end -}}

{{- define "orch.publicOrigin" -}}
{{- if .Values.server.publicOrigin -}}
{{- .Values.server.publicOrigin -}}
{{- else if .Values.ingress.enabled -}}
{{- printf "%s://%s" (ternary "https" "http" (not (empty .Values.ingress.tlsSecret))) .Values.ingress.host -}}
{{- end -}}
{{- end -}}
