{{/*
Common labels
*/}}
{{- define "optio.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{/*
Database URL
*/}}
{{- define "optio.databaseUrl" -}}
{{- if .Values.postgresql.enabled -}}
{{- $auth := .Values.postgresql.auth -}}
{{- /* With auth.existingSecret the password comes from PGPASSWORD (optio.pgPasswordEnv). */ -}}
{{- $userinfo := ternary $auth.username (printf "%s:%s" $auth.username $auth.password) (not (empty $auth.existingSecret)) -}}
{{- $base := printf "postgres://%s@%s-postgres:5432/%s" $userinfo .Release.Name $auth.database -}}
{{- if .Values.postgresql.tls.enabled -}}
{{- printf "%s?sslmode=verify-full&sslrootcert=/etc/optio/pg-ca.crt" $base -}}
{{- else -}}
{{- $base -}}
{{- end -}}
{{- else -}}
{{- required "externalDatabase.url is required when postgresql.enabled=false" .Values.externalDatabase.url -}}
{{- end -}}
{{- end }}

{{/*
The bundled PostgreSQL's major version: "16" or "18". values.yaml says "18";
a release whose values predate the key (`helm upgrade --reuse-values` from an
older chart, whose values have no postgresql.image18) stays on "16".
*/}}
{{- define "optio.postgresMajor" -}}
{{- $major := toString (.Values.postgresql.majorVersion | default "16") -}}
{{- if not (has $major (list "16" "18")) -}}
{{- fail (printf "postgresql.majorVersion must be \"16\" or \"18\" (got %q)" $major) -}}
{{- end -}}
{{- $major -}}
{{- end }}

{{/*
The superuser the bundled PostgreSQL's image makes, and its password: the
server's env, and the upgrade init containers' (the same role and password).
*/}}
{{- define "optio.postgresServerEnv" -}}
- name: POSTGRES_USER
  value: {{ .Values.postgresql.auth.username }}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      {{- include "optio.postgresPasswordSecret" . | nindent 6 }}
{{- end }}

{{/*
"repository:tag" of a PostgreSQL image value (postgresql.image or
postgresql.image18). A missing or null part fails the render instead of
rendering an image named "postgres:<nil>". Call with (list <image> "<key>").
*/}}
{{- define "optio.postgresImage" -}}
{{- $img := index . 0 | default dict -}}
{{- $key := index . 1 -}}
{{- range $part := list "repository" "tag" -}}
{{- $v := index $img $part -}}
{{- if or (kindIs "invalid" $v) (eq (toString $v) "") -}}
{{- fail (printf "%s.%s must be set (got %s)" $key $part (ternary "null" "\"\"" (kindIs "invalid" $v))) -}}
{{- end -}}
{{- end -}}
{{- printf "%s:%s" (toString $img.repository) (toString $img.tag) -}}
{{- end }}

{{/*
The Secret (name and key, for a secretKeyRef) holding the built-in
PostgreSQL / Redis password: auth.existingSecret when set, else the one the
chart renders.
*/}}
{{- define "optio.postgresPasswordSecret" -}}
{{- with .Values.postgresql.auth.existingSecret -}}
name: {{ . | quote }}
key: {{ $.Values.postgresql.auth.existingSecretKey | default "POSTGRES_PASSWORD" | quote }}
{{- else -}}
name: {{ .Release.Name }}-postgres-credentials
key: POSTGRES_PASSWORD
{{- end -}}
{{- end }}

{{- define "optio.redisPasswordSecret" -}}
{{- with .Values.redis.auth.existingSecret -}}
name: {{ . | quote }}
key: {{ $.Values.redis.auth.existingSecretKey | default "REDIS_PASSWORD" | quote }}
{{- else -}}
name: {{ .Release.Name }}-redis-auth
key: REDIS_PASSWORD
{{- end -}}
{{- end }}

{{/*
PGPASSWORD for a container that reads the chart's DATABASE_URL, which carries
no password when postgresql.auth.existingSecret is set (postgres.js and
pg_dump read PGPASSWORD then). Empty otherwise.
*/}}
{{- define "optio.pgPasswordEnv" -}}
{{- if and .Values.postgresql.enabled .Values.postgresql.auth.existingSecret (not (hasKey (.Values.existingSecrets | default dict) "DATABASE_URL")) -}}
- name: PGPASSWORD
  valueFrom:
    secretKeyRef:
      {{- include "optio.postgresPasswordSecret" . | nindent 6 }}
{{- end -}}
{{- end }}

{{/*
Redis URL
Scheme: rediss:// when TLS is enabled, redis:// otherwise.
Auth: embeds password when redis.auth.enabled (password resolved at runtime via env).
*/}}
{{- define "optio.redisUrl" -}}
{{- if .Values.redis.enabled -}}
  {{- $scheme := ternary "rediss" "redis" .Values.redis.tls.enabled -}}
  {{- $scheme -}}://{{ .Release.Name }}-redis:6379
{{- else -}}
{{- required "externalRedis.url is required when redis.enabled=false" .Values.externalRedis.url -}}
{{- end -}}
{{- end }}

{{/*
Validate required values for production deployments.
Called from secrets.yaml to fail early on misconfiguration.
*/}}
{{- define "optio.validateRequired" -}}
{{- $redisMode := .Values.externalRedis.mode | default "standalone" -}}
{{- if and (ne $redisMode "standalone") (ne $redisMode "cluster") -}}
  {{- fail (printf "externalRedis.mode must be \"standalone\" or \"cluster\" (got %q)" $redisMode) -}}
{{- end -}}
{{- if and .Values.redis.enabled (eq $redisMode "cluster") -}}
  {{- fail "externalRedis.mode=cluster needs redis.enabled=false: the chart's built-in Redis is a single server." -}}
{{- end -}}
{{- if and (eq $redisMode "cluster") .Values.externalRedis.queuePrefix (not (regexMatch "\\{[^{}]+\\}" .Values.externalRedis.queuePrefix)) -}}
  {{- fail (printf "externalRedis.queuePrefix must contain a {hash-tag} in cluster mode (got %q)" .Values.externalRedis.queuePrefix) -}}
{{- end -}}
{{- if not .Values.auth.disabled -}}
  {{- if not .Values.publicUrl -}}
    {{- fail "publicUrl is required when auth is enabled. Set to the externally-reachable URL (e.g. https://optio.example.com)." -}}
  {{- end -}}
  {{- /* No OAuth provider is required at install: with none configured, the
         setup wizard's Sign-in step (unlocked by the setup token) configures
         the first one from the browser. */ -}}
{{- end -}}
{{- end }}

{{/*
Whether any OAuth provider is configured by values (else the wizard does it).
*/}}
{{- define "optio.hasAuthProvider" -}}
{{- or .Values.auth.github.clientId (or .Values.auth.google.clientId (or .Values.auth.gitlab.clientId .Values.auth.oidc.issuerUrl)) -}}
{{- end }}

{{/*
Validate that encryption.key is not a known-weak placeholder value.
Called from secrets.yaml to prevent deploying with insecure defaults.
*/}}
{{- define "optio.validateEncryptionKey" -}}
{{- $lower := .Values.encryption.key | lower -}}
{{- $weak := list "change-me-in-production" "changeme" "test" "secret" "password" "default" -}}
{{- if and (not (hasKey (.Values.existingSecrets | default dict) "OPTIO_ENCRYPTION_KEY")) (has $lower $weak) -}}
  {{- fail (printf "encryption.key is set to a known-weak value (%q). Generate a strong key with: openssl rand -hex 32" .Values.encryption.key) -}}
{{- end -}}
{{- end }}

{{/*
Validate that ingress and gatewayAPI are not both enabled.
Called from gateway.yaml / ingress.yaml guards.
*/}}
{{- define "optio.validateNetworking" -}}
{{- if and .Values.ingress.enabled .Values.gatewayAPI.enabled -}}
  {{- fail "ingress.enabled and gatewayAPI.enabled are mutually exclusive. Disable one before enabling the other." -}}
{{- end -}}
{{- end }}


{{/* Independent deployment allowlists, shared by the API and web. */}}
{{- define "optio.featureSettings" -}}
{{- $features := .Values.features | default dict -}}
{{- range $key, $env := dict "runtimes" "OPTIO_RUNTIMES" "gitPlatforms" "OPTIO_GIT_PLATFORMS" "triggers" "OPTIO_TRIGGERS" "ticketSources" "OPTIO_TICKET_SOURCES" "connectionProviders" "OPTIO_CONNECTION_PROVIDERS" -}}
{{- with index $features $key }}
{{ $env }}: {{ join "," . | quote }}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
networkPolicy.internalEgress, checked and flattened for network-policy.yaml
and NOTES.txt (docs/air-gapped.md#agent-network-policy). Every list also takes
comma-separated strings, which is how the Zarf package and a single form field
pass several values. Returns YAML: cidrs (strings), namespaces
({namespace, podLabels}) and ports (ints; empty means every port).
*/}}
{{- define "optio.internalEgress" -}}
{{- $ie := .Values.networkPolicy.internalEgress | default dict -}}
{{- $v4 := "^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])/([0-9]|[12][0-9]|3[0-2])$" -}}
{{- $v6 := "^[0-9a-fA-F:.]*:[0-9a-fA-F:.]*/([0-9]|[1-9][0-9]|1[01][0-9]|12[0-8])$" -}}
{{- $cidrs := list -}}
{{- range ($ie.cidrs | default list) -}}
  {{- range (splitList "," (toString .)) -}}
    {{- $c := trim . -}}
    {{- if $c -}}
      {{- if not (or (regexMatch $v4 $c) (regexMatch $v6 $c)) -}}
        {{- fail (printf "networkPolicy.internalEgress.cidrs: %q isn't a CIDR (address/prefix, e.g. 10.20.0.15/32). NetworkPolicy matches addresses, not host names" $c) -}}
      {{- end -}}
      {{- /* Ranges no internal service lives in. Prefixes of /8 and longer fix
           the first octet (and the first two from /16), so the text checks
           below are complete for what they refuse. */ -}}
      {{- $addr := lower (index (splitList "/" $c) 0) -}}
      {{- $bits := atoi (index (splitList "/" $c) 1) -}}
      {{- if lt $bits 8 -}}
        {{- fail (printf "networkPolicy.internalEgress.cidrs: %q is wider than /8 and would allow most of the internet; list the ranges the services use, e.g. 10.20.0.0/24" $c) -}}
      {{- end -}}
      {{- if contains ":" $addr -}}
        {{- if or (eq $addr "::1") (eq $addr "0:0:0:0:0:0:0:1") (eq $addr "::") -}}
          {{- fail (printf "networkPolicy.internalEgress.cidrs: %q is the IPv6 loopback (::1); agents run in their own pod, so nothing of yours is there" $c) -}}
        {{- end -}}
        {{- if or (regexMatch "^fe[89ab][0-9a-f]:" $addr) (and (hasPrefix "fe" $addr) (lt $bits 10)) -}}
          {{- fail (printf "networkPolicy.internalEgress.cidrs: %q contains the IPv6 link-local range (fe80::/10), which no service outside the node uses" $c) -}}
        {{- end -}}
      {{- else -}}
        {{- $octets := splitList "." $addr -}}
        {{- if eq (index $octets 0) "127" -}}
          {{- fail (printf "networkPolicy.internalEgress.cidrs: %q is in the loopback range (127.0.0.0/8); agents run in their own pod, so nothing of yours is there" $c) -}}
        {{- end -}}
        {{- if and (eq (index $octets 0) "169") (or (lt $bits 16) (eq (index $octets 1) "254")) -}}
          {{- fail (printf "networkPolicy.internalEgress.cidrs: %q contains the link-local range (169.254.0.0/16), where the cloud instance metadata endpoint lives" $c) -}}
        {{- end -}}
      {{- end -}}
      {{- $cidrs = append $cidrs $c -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- $namespaces := list -}}
{{- range ($ie.namespaces | default list) -}}
  {{- $entries := list -}}
  {{- if kindIs "map" . -}}
    {{- range $k, $_ := . -}}
      {{- if not (has $k (list "namespace" "podLabels")) -}}
        {{- fail (printf "networkPolicy.internalEgress.namespaces: unknown key %q (use namespace and podLabels)" $k) -}}
      {{- end -}}
    {{- end -}}
    {{- if and .podLabels (not (kindIs "map" .podLabels)) -}}
      {{- fail "networkPolicy.internalEgress.namespaces: podLabels must be a map" -}}
    {{- end -}}
    {{- $entries = list (dict "namespace" (toString (.namespace | default "")) "podLabels" (.podLabels | default dict)) -}}
  {{- else -}}
    {{- range (splitList "," (toString .)) -}}
      {{- if trim . -}}{{- $entries = append $entries (dict "namespace" (trim .) "podLabels" dict) -}}{{- end -}}
    {{- end -}}
  {{- end -}}
  {{- range $entries -}}
    {{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" .namespace) -}}
      {{- fail (printf "networkPolicy.internalEgress.namespaces: %q isn't a namespace name" .namespace) -}}
    {{- end -}}
    {{- if eq .namespace $.Values.namespace -}}
      {{- fail (printf "networkPolicy.internalEgress.namespaces: %q is Optio's own namespace, where PostgreSQL and Redis run; agents reach the Optio API without it" .namespace) -}}
    {{- end -}}
    {{- $namespaces = append $namespaces . -}}
  {{- end -}}
{{- end -}}
{{- $ports := list -}}
{{- range ($ie.ports | default list) -}}
  {{- range (splitList "," (toString .)) -}}
    {{- $p := trim . -}}
    {{- if $p -}}
      {{- if or (not (regexMatch "^[0-9]+$" $p)) (lt (atoi $p) 1) (gt (atoi $p) 65535) -}}
        {{- fail (printf "networkPolicy.internalEgress.ports: %q isn't a port (1-65535)" $p) -}}
      {{- end -}}
      {{- $ports = append $ports (atoi $p) -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- toYaml (dict "cidrs" $cidrs "namespaces" $namespaces "ports" (uniq $ports)) -}}
{{- end }}

{{/* A label map as "k=v,k=v" (NOTES.txt). */}}
{{- define "optio.labelList" -}}
{{- $out := list -}}
{{- range $k, $v := . }}{{ $out = append $out (printf "%s=%v" $k $v) }}{{ end -}}
{{- join "," $out -}}
{{- end }}

{{/*
The bundled PostgreSQL's TLS certificate, as redis.tls: the chart generates it
unless postgresql.tls.autoGenerateCert is false (unset, as in values kept from
an older release, counts as true); otherwise postgresql.tls.existingSecret names
the Secret holding tls.crt, tls.key and ca.crt, and the render fails without it.
*/}}
{{- define "optio.postgresTlsAutoGenerate" -}}
{{- $auto := .Values.postgresql.tls.autoGenerateCert -}}
{{- if not (and (kindIs "bool" $auto) (not $auto)) }}true{{ end -}}
{{- end }}

{{- define "optio.postgresTlsSecret" -}}
{{- if include "optio.postgresTlsAutoGenerate" . -}}
{{- printf "%s-postgres-tls" .Release.Name -}}
{{- else -}}
{{- required "postgresql.tls.existingSecret is required when postgresql.tls.autoGenerateCert is false (the chart generates no certificate then)" .Values.postgresql.tls.existingSecret -}}
{{- end -}}
{{- end }}

{{/*
The Secret the bundled Redis's TLS certificate is in: redis.tls.existingSecret
when autoGenerateCert is false, else <release>-redis-tls (generated by
redis-tls.yaml, or, with autoGenerateCert false and no existingSecret, a Secret
of that name created by hand).
*/}}
{{- define "optio.redisTlsSecret" -}}
{{- if and .Values.redis.tls.existingSecret (not .Values.redis.tls.autoGenerateCert) -}}
{{- .Values.redis.tls.existingSecret -}}
{{- else -}}
{{- printf "%s-redis-tls" .Release.Name -}}
{{- end -}}
{{- end }}

{{/*
Validate the agent policy's chart values (docs/agent-policy.md): the agent
RuntimeClass name, and every networkPolicy.agentEgress entry. NetworkPolicy
takes addresses, namespaces and pod labels, not host names; an entry with no
destination, or a /0, would allow everything, so both are refused.
Called from secrets.yaml and network-policy.yaml.
*/}}
{{- define "optio.validateAgentPolicy" -}}
{{- $rc := .Values.agent.runtimeClassName | default "" -}}
{{- if and $rc (or (gt (len $rc) 253) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$" $rc))) -}}
  {{- fail (printf "agent.runtimeClassName %q isn't a RuntimeClass name (lowercase letters, digits, \"-\" and \".\")" $rc) -}}
{{- end -}}
{{- $allow := .Values.networkPolicy.agentEgress | default list -}}
{{- if and $allow (not .Values.networkPolicy.enabled) -}}
  {{- fail "networkPolicy.agentEgress needs networkPolicy.enabled: true (the allowlist is a NetworkPolicy)" -}}
{{- end -}}
{{- $v4 := "^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])/([1-9]|[12][0-9]|3[0-2])$" -}}
{{- $v6 := "^[0-9a-fA-F:.]*:[0-9a-fA-F:.]*/([1-9]|[1-9][0-9]|1[01][0-9]|12[0-8])$" -}}
{{- range $i, $e := $allow -}}
  {{- $at := printf "networkPolicy.agentEgress[%d]" $i -}}
  {{- if not (kindIs "map" $e) -}}{{- fail (printf "%s isn't a map" $at) -}}{{- end -}}
  {{- range $k, $_ := $e -}}
    {{- if not (has $k (list "name" "cidr" "cidrs" "except" "namespace" "podLabels" "ports")) -}}
      {{- fail (printf "%s has %q: NetworkPolicy takes addresses and pods, not host names (use cidr, cidrs, namespace, podLabels, except, ports)" $at $k) -}}
    {{- end -}}
  {{- end -}}
  {{- $cidrs := concat (ternary (list $e.cidr) list (not (empty $e.cidr))) ($e.cidrs | default list) -}}
  {{- if not (or $cidrs $e.namespace) -}}
    {{- fail (printf "%s needs cidr, cidrs or namespace: an entry with none would allow every destination" $at) -}}
  {{- end -}}
  {{- range concat $cidrs ($e.except | default list) -}}
    {{- if not (or (regexMatch $v4 (toString .)) (regexMatch $v6 (toString .))) -}}
      {{- fail (printf "%s: %q isn't a CIDR (address/prefix, e.g. 10.20.0.15/32; a /0 would allow every address)" $at (toString .)) -}}
    {{- end -}}
  {{- end -}}
  {{- if and $e.except (not $cidrs) -}}
    {{- fail (printf "%s: except needs cidr or cidrs next to it" $at) -}}
  {{- end -}}
  {{- if and $e.namespace (not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" (toString $e.namespace))) -}}
    {{- fail (printf "%s: namespace %q isn't a namespace name" $at (toString $e.namespace)) -}}
  {{- end -}}
  {{- if and $e.podLabels (not (kindIs "map" $e.podLabels)) -}}
    {{- fail (printf "%s: podLabels must be a map" $at) -}}
  {{- end -}}
  {{- range ($e.ports | default (list 443)) -}}
    {{- if or (not (regexMatch "^[0-9]+$" (toString .))) (lt (int .) 1) (gt (int .) 65535) -}}
      {{- fail (printf "%s: port %v isn't a port (1-65535)" $at .) -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- end }}
