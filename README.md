# Kubernetes Guestbook with Prometheus & Grafana Monitoring

A production-ready extension of the [Pulumi Kubernetes Guestbook example](https://github.com/pulumi/examples/blob/master/kubernetes-ts-guestbook/README.md) that adds full observability via **Prometheus** and **Grafana**, including a pre-built Guestbook dashboard.

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│  Namespace: guestbook                                   │
│                                                         │
│  ┌──────────────┐     ┌──────────────────────────────┐  │
│  │   Frontend   │     │  Redis Leader                │  │
│  │  (3 pods)    │────▶│  + redis-exporter sidecar    │  │
│  │  + nginx-    │     └──────────────────────────────┘  │
│  │    exporter  │     ┌──────────────────────────────┐  │
│  │    sidecar   │────▶│  Redis Followers (2 pods)    │  │
│  └──────┬───────┘     │  + redis-exporter sidecar    │  │
│         │             └──────────────────────────────┘  │
└─────────┼───────────────────────────────────────────────┘
          │  /metrics (port 9113 / 9121)
┌─────────┼───────────────────────────────────────────────┐
│  Namespace: monitoring       ▼                          │
│                                                         │
│  ┌─────────────────────┐   pod/service annotation       │
│  │   Prometheus        │◀──────────────────────────     │
│  │   (auto-discovery)  │                                │
│  └──────────┬──────────┘                                │
│             │  datasource                               │
│  ┌──────────▼──────────┐                                │
│  │   Grafana           │  LoadBalancer / NodePort        │
│  │   (pre-provisioned  │◀────────────────────────────── │
│  │    dashboard)       │     browser access              │
│  └─────────────────────┘                                │
└─────────────────────────────────────────────────────────┘
```

---

## Prerequisites

| Tool | Version |
|------|---------|
| Node.js | ≥ 18 |
| Pulumi CLI | ≥ 3.x |
| kubectl | ≥ 1.28 |
| A Kubernetes cluster | (local: minikube / kind, or cloud: EKS / GKE / AKS) |

---

## Quick Start

### 1. Clone & install

```bash
git clone <your-repo-url> guestbook-monitoring
cd guestbook-monitoring
npm install
```

### 2. Configure a Pulumi stack

```bash
pulumi stack init dev
```

### 3. (Optional) Customise configuration

| Key | Default | Description |
|-----|---------|-------------|
| `namespace` | `guestbook` | Kubernetes namespace for the app |
| `grafanaServiceType` | `LoadBalancer` | `LoadBalancer` or `NodePort` |
| `grafanaPassword` | `admin` | Grafana admin password (stored as a Pulumi secret) |

```bash
# Example – use NodePort (good for minikube/kind)
pulumi config set grafanaServiceType NodePort

# Set a strong password (encrypted in Pulumi state)
pulumi config set --secret grafanaPassword MySuperSecretPw!
```

### 4. Deploy

```bash
pulumi up
```

Pulumi will show a preview. Confirm with **yes**. The deploy takes ~2 minutes.

### 5. Access the Guestbook

```bash
pulumi stack output guestbookUrl
```

Open the URL in your browser to use the guestbook.

---

## Grafana Access

### URL

```bash
pulumi stack output grafanaUrl
```

**LoadBalancer** – the output contains the full URL (e.g. `http://1.2.3.4:3000`).

**NodePort** – replace `<NODE_IP>` with any cluster node IP:

```bash
# minikube
minikube ip           # e.g. 192.168.49.2  → http://192.168.49.2:30300

# kind
kubectl get nodes -o wide | awk 'NR>1 {print $6}'
```

### Admin credentials

| Field | Value |
|-------|-------|
| Username | `admin` |
| Password | value of `pulumi stack output --show-secrets grafanaAdminPassword` |

> ⚠️  The password output is marked **secret** by Pulumi and redacted by default. Append `--show-secrets` to reveal it.

### Pre-built Guestbook Dashboard

After login, navigate to **Dashboards → Guestbook → Guestbook Application**.

The dashboard includes:

| Panel | Metric |
|-------|--------|
| Frontend HTTP Requests/sec | `rate(nginx_http_requests_total[1m])` |
| Frontend Active Connections | `nginx_connections_active` |
| Redis Leader – Connected Clients | `redis_connected_clients` |
| Redis Commands Processed/sec | `rate(redis_commands_processed_total[1m])` |
| Pod CPU Usage | `rate(container_cpu_usage_seconds_total[1m])` |
| Pod Memory Usage (MB) | `container_memory_working_set_bytes / 1MB` |

---

## Verifying Prometheus Scraping

### Option A – Prometheus UI

```bash
kubectl port-forward svc/prometheus 9090:9090 -n monitoring
```

Open [http://localhost:9090/targets](http://localhost:9090/targets).

You should see target groups:

| Job | Expected state |
|-----|---------------|
| `kubernetes-pods` | All guestbook pods **UP** |
| `kubernetes-service-endpoints` | Services with scrape annotations **UP** |
| `kubernetes-apiservers` | API server **UP** |
| `prometheus` | Self-scrape **UP** |

### Option B – Query metrics directly

```bash
kubectl port-forward svc/prometheus 9090:9090 -n monitoring &

# Check nginx request counts from frontend pods
curl -s 'http://localhost:9090/api/v1/query?query=nginx_http_requests_total' | jq '.data.result'

# Check Redis connected clients
curl -s 'http://localhost:9090/api/v1/query?query=redis_connected_clients' | jq '.data.result'
```

### Option C – Check scrape annotations on pods

```bash
kubectl get pods -n guestbook -o jsonpath=\
  '{range .items[*]}{.metadata.name}{"\t"}{.metadata.annotations.prometheus\.io/scrape}{"\n"}{end}'
```

All guestbook pods should print `true`.

---

## How Metrics Are Collected

### Annotation-based auto-discovery

Every guestbook pod carries these annotations, which the Prometheus scrape job `kubernetes-pods` uses to auto-discover targets:

```yaml
annotations:
  prometheus.io/scrape: "true"
  prometheus.io/port:   "9113"   # nginx-exporter (frontend)
  prometheus.io/path:   "/metrics"
```

Redis pods use port `9121` (redis-exporter sidecar).

### Sidecar exporters

| Component | Sidecar image | Port | Key metrics |
|-----------|--------------|------|-------------|
| Frontend (nginx) | `nginx/nginx-prometheus-exporter:1.1.0` | 9113 | `nginx_http_requests_total`, `nginx_connections_*` |
| Redis Leader | `oliver006/redis_exporter:v1.58.0-alpine` | 9121 | `redis_connected_clients`, `redis_commands_processed_total`, `redis_memory_used_bytes` |
| Redis Followers | same | 9121 | same |

---

## Tear Down

```bash
pulumi destroy
```

---

## Extending the Stack

### Add a PersistentVolumeClaim for Prometheus

Replace `emptyDir: {}` in the Prometheus volume with:

```typescript
{
    name: "storage",
    persistentVolumeClaim: { claimName: "prometheus-pvc" },
}
```

And create the PVC resource with the desired `storageClassName` and `storage` size.

### Upgrade to kube-prometheus-stack (Helm)

For a production-grade setup, replace the raw manifests with the official Helm chart:

```typescript
const prometheusStack = new k8s.helm.v3.Release("kube-prometheus-stack", {
    chart: "kube-prometheus-stack",
    repositoryOpts: { repo: "https://prometheus-community.github.io/helm-charts" },
    namespace: "monitoring",
    values: {
        grafana: { adminPassword: grafanaPassword },
    },
});
```

---

## File Structure

```
.
├── index.ts        # Pulumi program – all resources defined here
├── package.json
├── tsconfig.json
├── Pulumi.yaml
└── README.md
```
