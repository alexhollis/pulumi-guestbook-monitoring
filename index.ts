import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const config = new pulumi.Config();
const namespace       = config.get("namespace")      ?? "guestbook";
const grafanaPassword = config.getSecret("grafanaPassword") ?? pulumi.secret("admin");
const grafanaServiceType = config.get("grafanaServiceType") ?? "LoadBalancer"; // or NodePort

// ---------------------------------------------------------------------------
// Namespaces
// ---------------------------------------------------------------------------
const appNamespace = new k8s.core.v1.Namespace("guestbook-ns", {
    metadata: { name: namespace },
});

const monitoringNamespace = new k8s.core.v1.Namespace("monitoring-ns", {
    metadata: {
        name: "monitoring",
        labels: { "app.kubernetes.io/managed-by": "pulumi" },
    },
});

// ---------------------------------------------------------------------------
// ── GUESTBOOK APPLICATION ──────────────────────────────────────────────────
// ---------------------------------------------------------------------------

// ── Redis Leader ──────────────────────────────────────────────────────────
const redisLeaderLabels = { app: "redis", role: "leader", tier: "backend" };

const redisLeaderDeployment = new k8s.apps.v1.Deployment("redis-leader", {
    metadata: {
        name: "redis-leader",
        namespace: namespace,
        labels: redisLeaderLabels,
    },
    spec: {
        selector: { matchLabels: redisLeaderLabels },
        replicas: 1,
        template: {
            metadata: {
                labels: redisLeaderLabels,
                annotations: {
                    // Prometheus scrape annotations for Redis
                    "prometheus.io/scrape": "true",
                    "prometheus.io/port":   "9121",
                },
            },
            spec: {
                containers: [
                    {
                        name:  "redis-leader",
                        image: "redis:7-alpine",
                        resources: {
                            requests: { cpu: "100m", memory: "100Mi" },
                            limits:   { cpu: "200m", memory: "200Mi" },
                        },
                        ports: [{ containerPort: 6379, name: "redis" }],
                    },
                    // Redis Exporter sidecar – exposes /metrics for Prometheus
                    {
                        name:  "redis-exporter",
                        image: "oliver006/redis_exporter:v1.58.0-alpine",
                        ports: [{ containerPort: 9121, name: "metrics" }],
                        resources: {
                            requests: { cpu: "50m", memory: "32Mi" },
                            limits:   { cpu: "100m", memory: "64Mi" },
                        },
                    },
                ],
            },
        },
    },
}, { dependsOn: [appNamespace] });

const redisLeaderService = new k8s.core.v1.Service("redis-leader-svc", {
    metadata: {
        name: "redis-leader",
        namespace: namespace,
        labels: redisLeaderLabels,
    },
    spec: {
        selector: redisLeaderLabels,
        ports: [
            { port: 6379, targetPort: 6379, name: "redis" },
            { port: 9121, targetPort: 9121, name: "metrics" },
        ],
    },
}, { dependsOn: [redisLeaderDeployment] });

// ── Redis Follower ─────────────────────────────────────────────────────────
const redisFollowerLabels = { app: "redis", role: "follower", tier: "backend" };

const redisFollowerDeployment = new k8s.apps.v1.Deployment("redis-follower", {
    metadata: {
        name: "redis-follower",
        namespace: namespace,
        labels: redisFollowerLabels,
    },
    spec: {
        selector: { matchLabels: redisFollowerLabels },
        replicas: 2,
        template: {
            metadata: {
                labels: redisFollowerLabels,
                annotations: {
                    "prometheus.io/scrape": "true",
                    "prometheus.io/port":   "9121",
                },
            },
            spec: {
                containers: [
                    {
                        name:  "redis-follower",
                        image: "redis:7-alpine",
                        command: ["redis-server", "--replicaof", "redis-leader", "6379"],
                        resources: {
                            requests: { cpu: "100m", memory: "100Mi" },
                            limits:   { cpu: "200m", memory: "200Mi" },
                        },
                        ports: [{ containerPort: 6379, name: "redis" }],
                    },
                    {
                        name:  "redis-exporter",
                        image: "oliver006/redis_exporter:v1.58.0-alpine",
                        ports: [{ containerPort: 9121, name: "metrics" }],
                        resources: {
                            requests: { cpu: "50m", memory: "32Mi" },
                            limits:   { cpu: "100m", memory: "64Mi" },
                        },
                    },
                ],
            },
        },
    },
}, { dependsOn: [redisLeaderService] });

const redisFollowerService = new k8s.core.v1.Service("redis-follower-svc", {
    metadata: {
        name: "redis-follower",
        namespace: namespace,
        labels: redisFollowerLabels,
    },
    spec: {
        selector: redisFollowerLabels,
        ports: [
            { port: 6379, targetPort: 6379, name: "redis" },
            { port: 9121, targetPort: 9121, name: "metrics" },
        ],
    },
}, { dependsOn: [redisFollowerDeployment] });

// ── Guestbook Frontend ─────────────────────────────────────────────────────
const frontendLabels = { app: "guestbook", tier: "frontend" };

const frontendDeployment = new k8s.apps.v1.Deployment("frontend", {
    metadata: {
        name: "frontend",
        namespace: namespace,
        labels: frontendLabels,
    },
    spec: {
        selector: { matchLabels: frontendLabels },
        replicas: 3,
        template: {
            metadata: {
                labels: frontendLabels,
                annotations: {
                    // Prometheus will scrape the nginx-exporter sidecar
                    "prometheus.io/scrape": "true",
                    "prometheus.io/port":   "9113",
                    "prometheus.io/path":   "/metrics",
                },
            },
            spec: {
                containers: [
                    {
                        name:  "php-redis",
                        image: "gcr.io/google-samples/gb-frontend:v5",
                        resources: {
                            requests: { cpu: "100m", memory: "100Mi" },
                            limits:   { cpu: "250m", memory: "256Mi" },
                        },
                        ports: [{ containerPort: 80, name: "http" }],
                        env: [
                            { name: "GET_HOSTS_FROM", value: "dns" },
                            { name: "REDIS_LEADER_SERVICE_HOST",   value: "redis-leader" },
                            { name: "REDIS_FOLLOWER_SERVICE_HOST", value: "redis-follower" },
                        ],
                    },
                    // nginx-prometheus-exporter sidecar
                    {
                        name:  "nginx-exporter",
                        image: "nginx/nginx-prometheus-exporter:1.1.0",
                        args:  ["-nginx.scrape-uri=http://localhost/nginx_status"],
                        ports: [{ containerPort: 9113, name: "metrics" }],
                        resources: {
                            requests: { cpu: "25m", memory: "16Mi" },
                            limits:   { cpu: "50m",  memory: "32Mi" },
                        },
                    },
                ],
            },
        },
    },
}, { dependsOn: [redisFollowerService] });

const frontendService = new k8s.core.v1.Service("frontend-svc", {
    metadata: {
        name: "frontend",
        namespace: namespace,
        labels: frontendLabels,
    },
    spec: {
        type: "LoadBalancer",
        selector: frontendLabels,
        ports: [
            { port: 80,   targetPort: 80,   name: "http" },
            { port: 9113, targetPort: 9113, name: "metrics" },
        ],
    },
}, { dependsOn: [frontendDeployment] });

// ---------------------------------------------------------------------------
// ── PROMETHEUS ─────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

const prometheusClusterRole = new k8s.rbac.v1.ClusterRole("prometheus-cr", {
    metadata: { name: "prometheus" },
    rules: [
        {
            apiGroups: [""],
            resources: ["nodes", "nodes/proxy", "services", "endpoints", "pods"],
            verbs: ["get", "list", "watch"],
        },
        {
            apiGroups: ["extensions", "networking.k8s.io"],
            resources: ["ingresses"],
            verbs: ["get", "list", "watch"],
        },
        {
            nonResourceURLs: ["/metrics"],
            verbs: ["get"],
        },
    ],
});

const prometheusServiceAccount = new k8s.core.v1.ServiceAccount("prometheus-sa", {
    metadata: { name: "prometheus", namespace: "monitoring" },
}, { dependsOn: [monitoringNamespace] });

const prometheusClusterRoleBinding = new k8s.rbac.v1.ClusterRoleBinding("prometheus-crb", {
    metadata: { name: "prometheus" },
    roleRef: {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: "prometheus",
    },
    subjects: [{
        kind:      "ServiceAccount",
        name:      "prometheus",
        namespace: "monitoring",
    }],
}, { dependsOn: [prometheusClusterRole, prometheusServiceAccount] });

// Prometheus scrape configuration
const prometheusConfig = `
global:
  scrape_interval: 15s
  evaluation_interval: 15s

scrape_configs:

  # Scrape Prometheus itself
  - job_name: 'prometheus'
    static_configs:
      - targets: ['localhost:9090']

  # Auto-discover pods with prometheus.io/scrape="true" annotation
  - job_name: 'kubernetes-pods'
    kubernetes_sd_configs:
      - role: pod
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
        action: keep
        regex: true
      - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_path]
        action: replace
        target_label: __metrics_path__
        regex: (.+)
      - source_labels: [__address__, __meta_kubernetes_pod_annotation_prometheus_io_port]
        action: replace
        regex: ([^:]+)(?::\\d+)?;(\\d+)
        replacement: $1:$2
        target_label: __address__
      - action: labelmap
        regex: __meta_kubernetes_pod_label_(.+)
      - source_labels: [__meta_kubernetes_namespace]
        action: replace
        target_label: kubernetes_namespace
      - source_labels: [__meta_kubernetes_pod_name]
        action: replace
        target_label: kubernetes_pod_name

  # Auto-discover services with prometheus.io/scrape="true" annotation
  - job_name: 'kubernetes-service-endpoints'
    kubernetes_sd_configs:
      - role: endpoints
    relabel_configs:
      - source_labels: [__meta_kubernetes_service_annotation_prometheus_io_scrape]
        action: keep
        regex: true
      - source_labels: [__meta_kubernetes_service_annotation_prometheus_io_path]
        action: replace
        target_label: __metrics_path__
        regex: (.+)
      - source_labels: [__address__, __meta_kubernetes_service_annotation_prometheus_io_port]
        action: replace
        regex: ([^:]+)(?::\\d+)?;(\\d+)
        replacement: $1:$2
        target_label: __address__
      - action: labelmap
        regex: __meta_kubernetes_service_label_(.+)
      - source_labels: [__meta_kubernetes_namespace]
        action: replace
        target_label: kubernetes_namespace
      - source_labels: [__meta_kubernetes_service_name]
        action: replace
        target_label: kubernetes_name

  # Kubernetes API server metrics
  - job_name: 'kubernetes-apiservers'
    kubernetes_sd_configs:
      - role: endpoints
    scheme: https
    tls_config:
      ca_file: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
    bearer_token_file: /var/run/secrets/kubernetes.io/serviceaccount/token
    relabel_configs:
      - source_labels: [__meta_kubernetes_namespace, __meta_kubernetes_service_name, __meta_kubernetes_endpoint_port_name]
        action: keep
        regex: default;kubernetes;https

  # Node metrics via kubelet
  - job_name: 'kubernetes-nodes'
    scheme: https
    tls_config:
      ca_file: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
    bearer_token_file: /var/run/secrets/kubernetes.io/serviceaccount/token
    kubernetes_sd_configs:
      - role: node
    relabel_configs:
      - action: labelmap
        regex: __meta_kubernetes_node_label_(.+)
      - target_label: __address__
        replacement: kubernetes.default.svc:443
      - source_labels: [__meta_kubernetes_node_name]
        regex: (.+)
        target_label: __metrics_path__
        replacement: /api/v1/nodes/$1/proxy/metrics
`;

const prometheusConfigMap = new k8s.core.v1.ConfigMap("prometheus-config", {
    metadata: {
        name:      "prometheus-config",
        namespace: "monitoring",
    },
    data: { "prometheus.yml": prometheusConfig },
}, { dependsOn: [monitoringNamespace] });

const prometheusDeployment = new k8s.apps.v1.Deployment("prometheus", {
    metadata: {
        name:      "prometheus",
        namespace: "monitoring",
        labels:    { app: "prometheus" },
    },
    spec: {
        replicas: 1,
        selector: { matchLabels: { app: "prometheus" } },
        template: {
            metadata: { labels: { app: "prometheus" } },
            spec: {
                serviceAccountName: "prometheus",
                containers: [{
                    name:  "prometheus",
                    image: "prom/prometheus:v2.51.2",
                    args: [
                        "--config.file=/etc/prometheus/prometheus.yml",
                        "--storage.tsdb.path=/prometheus",
                        "--storage.tsdb.retention.time=15d",
                        "--web.console.libraries=/usr/share/prometheus/console_libraries",
                        "--web.console.templates=/usr/share/prometheus/consoles",
                        "--web.enable-lifecycle",
                    ],
                    ports: [{ containerPort: 9090, name: "http" }],
                    resources: {
                        requests: { cpu: "200m", memory: "512Mi" },
                        limits:   { cpu: "500m", memory: "1Gi" },
                    },
                    volumeMounts: [
                        { name: "config", mountPath: "/etc/prometheus" },
                        { name: "storage", mountPath: "/prometheus" },
                    ],
                    readinessProbe: {
                        httpGet: { path: "/-/ready", port: 9090 },
                        initialDelaySeconds: 5,
                        periodSeconds: 5,
                    },
                    livenessProbe: {
                        httpGet: { path: "/-/healthy", port: 9090 },
                        initialDelaySeconds: 15,
                        periodSeconds: 15,
                    },
                }],
                volumes: [
                    {
                        name: "config",
                        configMap: { name: "prometheus-config" },
                    },
                    {
                        name: "storage",
                        emptyDir: {},   // replace with a PVC for production
                    },
                ],
            },
        },
    },
}, { dependsOn: [prometheusConfigMap, prometheusClusterRoleBinding] });

const prometheusService = new k8s.core.v1.Service("prometheus-svc", {
    metadata: {
        name:      "prometheus",
        namespace: "monitoring",
        labels:    { app: "prometheus" },
    },
    spec: {
        selector: { app: "prometheus" },
        ports: [{ port: 9090, targetPort: 9090, name: "http" }],
    },
}, { dependsOn: [prometheusDeployment] });

// ---------------------------------------------------------------------------
// ── GRAFANA ────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

// Dashboard JSON – Guestbook overview
const guestbookDashboard = JSON.stringify({
    title: "Guestbook Application",
    uid:   "guestbook-overview",
    schemaVersion: 38,
    version: 1,
    refresh: "30s",
    panels: [
        {
            id: 1,
            title: "Frontend – HTTP Requests/sec",
            type: "timeseries",
            gridPos: { h: 8, w: 12, x: 0, y: 0 },
            targets: [{
                expr: "rate(nginx_http_requests_total{kubernetes_namespace=\"" + namespace + "\"}[1m])",
                legendFormat: "{{kubernetes_pod_name}}",
            }],
        },
        {
            id: 2,
            title: "Frontend – Active Connections",
            type: "timeseries",
            gridPos: { h: 8, w: 12, x: 12, y: 0 },
            targets: [{
                expr: "nginx_connections_active{kubernetes_namespace=\"" + namespace + "\"}",
                legendFormat: "{{kubernetes_pod_name}}",
            }],
        },
        {
            id: 3,
            title: "Redis Leader – Connected Clients",
            type: "timeseries",
            gridPos: { h: 8, w: 12, x: 0, y: 8 },
            targets: [{
                expr: "redis_connected_clients{kubernetes_namespace=\"" + namespace + "\",role=\"leader\"}",
                legendFormat: "{{kubernetes_pod_name}}",
            }],
        },
        {
            id: 4,
            title: "Redis – Commands Processed/sec",
            type: "timeseries",
            gridPos: { h: 8, w: 12, x: 12, y: 8 },
            targets: [{
                expr: "rate(redis_commands_processed_total{kubernetes_namespace=\"" + namespace + "\"}[1m])",
                legendFormat: "{{role}} – {{kubernetes_pod_name}}",
            }],
        },
        {
            id: 5,
            title: "Pod CPU Usage",
            type: "timeseries",
            gridPos: { h: 8, w: 12, x: 0, y: 16 },
            targets: [{
                expr: "rate(container_cpu_usage_seconds_total{namespace=\"" + namespace + "\",container!=\"\"}[1m])",
                legendFormat: "{{pod}} / {{container}}",
            }],
        },
        {
            id: 6,
            title: "Pod Memory Usage (MB)",
            type: "timeseries",
            gridPos: { h: 8, w: 12, x: 12, y: 16 },
            targets: [{
                expr: "container_memory_working_set_bytes{namespace=\"" + namespace + "\",container!=\"\"} / 1024 / 1024",
                legendFormat: "{{pod}} / {{container}}",
            }],
        },
    ],
    templating: { list: [] },
    time: { from: "now-1h", to: "now" },
});

const grafanaConfigMap = new k8s.core.v1.ConfigMap("grafana-config", {
    metadata: {
        name:      "grafana-config",
        namespace: "monitoring",
        labels:    { app: "grafana" },
    },
    data: {
        // Grafana INI
        "grafana.ini": `
[server]
root_url = %(protocol)s://%(domain)s:%(http_port)s/

[security]
admin_user     = admin
allow_embedding = true

[auth.anonymous]
enabled = false

[dashboards]
default_home_dashboard_path = /var/lib/grafana/dashboards/guestbook.json
`,
        // Auto-provision the Prometheus datasource
        "datasources.yaml": `
apiVersion: 1
datasources:
  - name: Prometheus
    type: prometheus
    access: proxy
    url: http://prometheus.monitoring.svc.cluster.local:9090
    isDefault: true
    editable: false
`,
        // Auto-provision the dashboard
        "dashboards.yaml": `
apiVersion: 1
providers:
  - name: 'default'
    orgId: 1
    folder: 'Guestbook'
    type: file
    disableDeletion: false
    updateIntervalSeconds: 30
    options:
      path: /var/lib/grafana/dashboards
`,
        "guestbook.json": guestbookDashboard,
    },
}, { dependsOn: [monitoringNamespace] });

const grafanaDeployment = new k8s.apps.v1.Deployment("grafana", {
    metadata: {
        name:      "grafana",
        namespace: "monitoring",
        labels:    { app: "grafana" },
    },
    spec: {
        replicas: 1,
        selector: { matchLabels: { app: "grafana" } },
        template: {
            metadata: { labels: { app: "grafana" } },
            spec: {
                securityContext: { fsGroup: 472, runAsUser: 472 },
                containers: [{
                    name:  "grafana",
                    image: "grafana/grafana:10.4.2",
                    ports: [{ containerPort: 3000, name: "http" }],
                    env: [
                        { name: "GF_SECURITY_ADMIN_PASSWORD",
                          valueFrom: {
                              secretKeyRef: { name: "grafana-secret", key: "admin-password" },
                          },
                        },
                    ],
                    resources: {
                        requests: { cpu: "100m", memory: "128Mi" },
                        limits:   { cpu: "250m", memory: "256Mi" },
                    },
                    volumeMounts: [
                        { name: "grafana-ini",        mountPath: "/etc/grafana/grafana.ini",                             subPath: "grafana.ini" },
                        { name: "grafana-datasources", mountPath: "/etc/grafana/provisioning/datasources/datasources.yaml", subPath: "datasources.yaml" },
                        { name: "grafana-dashboards",  mountPath: "/etc/grafana/provisioning/dashboards/dashboards.yaml",  subPath: "dashboards.yaml" },
                        { name: "grafana-dashboard-files", mountPath: "/var/lib/grafana/dashboards" },
                        { name: "grafana-storage",    mountPath: "/var/lib/grafana" },
                    ],
                    readinessProbe: {
                        httpGet: { path: "/api/health", port: 3000 },
                        initialDelaySeconds: 10,
                        periodSeconds: 5,
                    },
                }],
                volumes: [
                    { name: "grafana-ini",             configMap: { name: "grafana-config", items: [{ key: "grafana.ini",       path: "grafana.ini" }] } },
                    { name: "grafana-datasources",     configMap: { name: "grafana-config", items: [{ key: "datasources.yaml",  path: "datasources.yaml" }] } },
                    { name: "grafana-dashboards",      configMap: { name: "grafana-config", items: [{ key: "dashboards.yaml",   path: "dashboards.yaml" }] } },
                    { name: "grafana-dashboard-files", configMap: { name: "grafana-config", items: [{ key: "guestbook.json",    path: "guestbook.json" }] } },
                    { name: "grafana-storage",         emptyDir: {} },
                ],
            },
        },
    },
}, { dependsOn: [grafanaConfigMap, prometheusService] });

// Admin password secret (Pulumi encrypts this in state)
const grafanaSecret = new k8s.core.v1.Secret("grafana-secret", {
    metadata: {
        name:      "grafana-secret",
        namespace: "monitoring",
    },
    stringData: {
        "admin-password": grafanaPassword,
    },
}, { dependsOn: [monitoringNamespace] });

const grafanaService = new k8s.core.v1.Service("grafana-svc", {
    metadata: {
        name:      "grafana",
        namespace: "monitoring",
        labels:    { app: "grafana" },
    },
    spec: {
        type: grafanaServiceType,
        selector: { app: "grafana" },
        ports: [{
            port:       3000,
            targetPort: 3000,
            nodePort:   grafanaServiceType === "NodePort" ? 30300 : undefined,
            name:       "http",
        }],
    },
}, { dependsOn: [grafanaDeployment, grafanaSecret] });

// ---------------------------------------------------------------------------
// ── OUTPUTS ────────────────────────────────────────────────────────────────
// ---------------------------------------------------------------------------

// Guestbook frontend URL
export const guestbookUrl = frontendService.status.apply(s => {
    const ing = s?.loadBalancer?.ingress;
    if (ing && ing.length > 0) {
        const i = ing[0];
        return `http://${i.hostname ?? i.ip}`;
    }
    return "Pending – run: kubectl get svc frontend -n " + namespace;
});

// Grafana URL
export const grafanaUrl = pulumi.all([grafanaService.spec, grafanaService.status]).apply(([spec, status]) => {
    if (spec?.type === "LoadBalancer") {
        const ing = status?.loadBalancer?.ingress;
        if (ing && ing.length > 0) {
            const i = ing[0];
            return `http://${i.hostname ?? i.ip}:3000`;
        }
        return "Pending – run: kubectl get svc grafana -n monitoring";
    }
    // NodePort
    return "http://<NODE_IP>:30300  (replace <NODE_IP> with any cluster node IP)";
});

export const grafanaAdminUser     = "admin";
export const grafanaAdminPassword = grafanaPassword;    // Pulumi marks this as secret

export const prometheusUrl = "http://prometheus.monitoring.svc.cluster.local:9090  (cluster-internal)";

export const verifyMetricsCmd = pulumi.interpolate`
kubectl port-forward svc/prometheus 9090:9090 -n monitoring &
# Then open: http://localhost:9090/targets
# All guestbook pods should appear as UP under kubernetes-pods
`;
