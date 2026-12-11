---
description: Deploy, verify, upgrade, and troubleshoot enterprise VikingDB and OpenViking private deliveries on Kubernetes using ovadmin and Operators.
---

# Enterprise Private Deployment

<p><VPButton text="Contact us for deployment materials" href="https://github.com/volcengine/openviking/#commercial-editions" /></p>

Deploy and operate VikingDB and OpenViking inside your own Kubernetes cluster with the enterprise delivery package (`ovadmin` + Operators). For open-source Python, Docker, or Helm deployments, see [Self-Hosted Deployment](self-hosted.md).

## Prerequisites and Environment

### Versions and Cluster Topology

Confirm compatibility against your delivery package manifest before starting:

| Area | Requirement | Verify |
| --- | --- | --- |
| OS / CPU | Linux, `x86_64` by default | `arm64` requires matching images and binaries |
| Kubernetes | 1.24+ | Actual version, CRDs, CNI, CSI, and RBAC |
| Helm / kubectl | Helm 3.x (not Helm 4); `kubectl` within one minor of the cluster | Tool versions on the deployment host |
| Profile | `standalone` for demos/repro; `cluster` for cluster evaluation | Replicas, scheduling, and recovery per environment |
| Release set | `ovadmin`, VikingDB, OpenViking runtime, and Operators ship as one set | Record `ovadmin version --output json`; archive version ≠ runtime version |

The package's `cluster` planning reference assumes at least three nodes with 32 CPU cores, 256 GiB RAM, and 2 TiB local disk each (a starting point for POCs/evaluation, not a minimum for open-source OpenViking or a capacity guarantee). `cluster` defaults assume those large machines (for example, `viking` defaults to 2 replicas × 16 CPU / 128 GiB). Sum `replicas × requests` across `vdb.yaml` against your node pools before deploying—`setup apply --dry-run` does not validate cluster capacity. Default OpenViking workspace requests/limits are 2 CPU / 4 GiB.

### Cluster Exclusivity and External Dependencies

- **One delivery per Kubernetes cluster:** CRDs are cluster-scoped, VikingDB Operator watches all namespaces, the license webhook is fixed as `vikingdb-license-guard.openviking.ai`, and licensing lives in `viking-system`. Use separate clusters for separate environments.
- **Shared-cluster impact:** The `managed-workload.openviking.ai` webhook validates updates and deletions of **all** Helm-managed Deployments, StatefulSets, and Jobs cluster-wide (`failurePolicy: Fail`). If VikingDB Operator is down, other Helm upgrades/deletes in the cluster are rejected too.
- **External dependencies (`cluster` profile):**

| Component | Recommended | Minimum / Condition |
| --- | --- | --- |
| MySQL | 8.0 | 5.7+ |
| Redis | 6.2.x | — |
| Kafka | 3.x | 3.0+ |
| ZooKeeper | 3.7.2 | — |
| HDFS | 3.3.x | High-availability topology |
| HBase | 2.5.x | Depends on HDFS and ZooKeeper |

Verify databases, topics, namespaces, permissions, and initialization against the bundled infrastructure manual (`viking-docs/基础组件配置要求.md`). Note that `OpenVikingWorkspace.spec.vectordb.dimension` overrides template storage dimensions without changing `embedding.dense.dimension`—check both.

## 1. Sync Delivery Materials and Images

Request the package and trial license through the [commercial editions form](https://github.com/volcengine/openviking/#commercial-editions). Extract it and verify `bin/ovadmin`, `viking-docs/`, and `vikinglist`. Skip image sync if images are already in your registry.

```bash
export VIKING_HOME=/opt/viking-deploy
export CONFIG_DIR=/opt/viking-deploy/conf
export MATERIAL_DIR=/opt/viking-deploy/materials
export IMAGE_REGISTRY='<registry.example.com/team/viking>'
export PATH="${VIKING_HOME}/bin:${PATH}"

ovadmin version --output json

# Download image archives into ${MATERIAL_DIR}/repo
ovadmin material download --listfile "${VIKING_HOME}/vikinglist" \
  --output-dir "${MATERIAL_DIR}"

# Log in (docker login or skopeo login), then import and verify
ovadmin material import-registry --repo-dir "${MATERIAL_DIR}/repo" \
  --registry "${IMAGE_REGISTRY}"
ovadmin material check-registry --listfile "${VIKING_HOME}/vikinglist" \
  --image-registry "${IMAGE_REGISTRY}"
```

Image import notes:

- Signed URLs in `vikinglist` expire (`HTTP 403` → request a fresh list). Download on an internet-connected host and copy `repo` if the deployment host is air-gapped. Without Docker, use `skopeo login` + `--skopeo-bin "$(command -v skopeo)"`. Do not pass `--crane-bin` directly to `.tar.gz` archives (`gunzip` first or use `skopeo`).
- For registries that do not auto-create repositories (such as Amazon ECR), list targets with `import-registry --dry-run` and create repositories first. Reruns safely skip already-imported tags.
- **Flyway initialization images** are public Docker Hub images not listed in `vikinglist`. Sync them (or configure custom images under `spec.global.flywayInitImages` in `vdb.yaml`) before running `setup apply --dry-run`:

```bash
crane copy docker.io/apecloud/mysql:8.0.39 "${IMAGE_REGISTRY}/infra/apecloud/mysql:8.0.39"
crane copy docker.io/apecloud/kafka:3.8.1-debian-12-r2 "${IMAGE_REGISTRY}/infra/apecloud/kafka:3.8.1-debian-12-r2"
crane copy docker.io/apecloud/hbase-hmaster:v2.5.6-1.0.0 "${IMAGE_REGISTRY}/infra/apecloud/hbase-hmaster:v2.5.6-1.0.0"
```

## 2. Generate and Edit Configuration

```bash
ovadmin init config \
  --dir "${CONFIG_DIR}" \
  --profile cluster \
  --image-registry "${IMAGE_REGISTRY}" \
  --image-pull-secret viking-registry-secret \
  --openviking-storage-class '<storage-class-name>'
```

| Object | Responsibility |
| --- | --- |
| `ovadmin.conf` | Cluster access, config directory, OpenViking image, workspace resources and storage |
| `vdb.yaml` | VikingDB images, dependencies, scheduling, storage, and observability |
| ConfigMap / Secret Template | Base OpenViking config and sensitive credentials (`ov.conf.secret`) |
| `OpenVikingWorkspace` | Workspace CR (`spec.vectordb` / `spec.storage` overrides) |
| Generated `*.ovcli.conf` | Client endpoint and Root API Key (treat as credentials) |

Use exact Operator image names from the manifest (`vikingdb_operator`, `openviking_operator` with underscores) and delivery tags. Label nodes (`cluster` needs ≥2 `online` nodes and ≥1 `offline` node; `standalone` uses `online`):

```bash
kubectl label node '<node-name>' nodeLevel=online --overwrite
kubectl label node '<offline-node-name>' nodeLevel=offline --overwrite
kubectl get nodes -L nodeLevel
```

Review and update these fields in `vdb.yaml`:

| Field | Action |
| --- | --- |
| `spec.middleware.hdfs.configMapName` | Add manually (for example `hdfs: {configMapName: hadoop-config}`) so dry-run and runtime load the HDFS ConfigMap |
| `spec.observability.oneAgent.enabled` | Set to `false` if the matching `viking-infra` observability stack is not deployed |
| Component `replicas` & `resources` | Size to match actual node pool allocatable capacity |
| `spec.tbase` scheduling | This release does not render `tolerations` under `spec.tbase`; use `spec.tbase.nodeSelector` to schedule onto untainted nodes |

**HDFS permissions:** `fermat` runs as `root` without setting `HADOOP_USER_NAME`, whereas Flyway creates `/home/vikingdb_data` as `hadoop` (`755`). Grant `root` write access so indexes do not stay stuck in `INIT`:

```bash
hdfs dfs -setfacl -R -m user:root:rwx,default:user:root:rwx,default:user:hadoop:rwx /home/vikingdb_data
# Or, if HDFS ACLs are disabled:
# hdfs dfs -chown -R root /home/vikingdb_data
```

Run preflight checks and create pull Secrets across configured namespaces:

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" init secret --all-namespaces
```

## 3. Deploy VikingDB and Activate Licensing

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply \
  --module vikingdb --dir "${CONFIG_DIR}" --dry-run

ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply \
  --module vikingdb --dir "${CONFIG_DIR}" --yes
```

When licensing is enabled, the first apply creates `VikingDbCluster` and may exit waiting for License Active. Wait for the Operator's first status sync, activate using **either** offline or online mode (never mix both), then re-run `setup apply`:

```bash
# Option A: Offline license (.vlic issued for this exact cluster fingerprint)
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license fingerprint \
  --system-namespace viking-system --out fingerprint.json
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license import \
  --system-namespace viking-system --file '<license.vlic>'
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license status

# Option B: Online license (one-time activation code; never store in files/logs)
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license activate \
  --system-namespace viking-system \
  --code '<activation-code>' \
  --endpoint 'https://<license-endpoint>' \
  --yes
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license status vikingdb
```

While awaiting activation, the CR reason always shows `provide offline .vlic via import secret` even in online mode. After online activation, renewal and telemetry run automatically using `viking-system/viking-license-renewal`.

Verify VikingDB before continuing (smoke tests write test objects):

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" cluster get vikingdb
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" doctor
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest --target vdb --p0
```

## 4. Deploy OpenViking and Create a Workspace

Skip this section for VikingDB-only deliveries. Create `ov.conf.secret` with your VLM and embedding configuration (see [Self-Hosted Deployment](self-hosted.md) for model integration checks), load it into a Kubernetes Secret, then delete the plaintext file:

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "<embedding-api-key>",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-0-lite-260428",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "<vlm-api-key>"
  }
}
```

```bash
kubectl -n vikingdb create secret generic openviking-secrets \
  --from-file=ov.conf.secret=ov.conf.secret \
  --dry-run=client -o yaml | kubectl apply -f -
rm -f ov.conf.secret
```

Install the OpenViking Operator and create the workspace:

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply \
  --module openviking --dir "${CONFIG_DIR}" --dry-run
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply \
  --module openviking --dir "${CONFIG_DIR}" --yes

export WORKSPACE_NAME='<workspace-name>'
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace create "${WORKSPACE_NAME}" \
  --namespace vikingdb \
  --image '<runtime-image-from-delivery-manifest>' \
  --conf-template '<configmap-template-name>' \
  --conf-secret openviking-secrets \
  --wait
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace get "${WORKSPACE_NAME}"
```

Configuration merges in order: ConfigMap Template → Secret Template → Workspace CR `spec.vectordb` / `spec.storage` overrides, mounted at `/app/ov.conf` from `<workspace-name>-ov-conf`. Always edit source templates or CRs, never generated Secrets or Pod files.

## 5. Connect and Run P0 Acceptance

```bash
export OV_CLIENT_CONF="${CONFIG_DIR}/${WORKSPACE_NAME}.ovcli.conf"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace gen-conf "${WORKSPACE_NAME}" \
  --output "${OV_CLIENT_CONF}"
chmod 600 "${OV_CLIENT_CONF}"

ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest \
  --target openviking --p0 --openviking-conf "${OV_CLIENT_CONF}"
```

Use `--endpoint-type service` for in-cluster clients or `--endpoint '<url>'` for external ingress/LB endpoints (`gen-conf` does not provision Ingress or TLS). The generated file puts the Root API Key in `api_key`. Copy it to `root_api_key` for `ov --sudo`, register a User Key, and replace `api_key` with that User Key for daily data operations:

```bash
ov admin register-user default '<user-id>' --sudo
```

### Acceptance Gate

Deployment is complete when all items pass:
- All nodes `Ready`; no application Pod is `Pending`, `ImagePullBackOff`, or crash-looping.
- `check-registry` reports zero missing images; running versions match the manifest.
- `VikingDbCluster` (and `OpenVikingWorkspace`) are `Ready` for their current generation.
- If licensed, `license status vikingdb` shows `Active` and `viking-license-verdict` exists in the app namespace.
- `doctor`, VikingDB P0, and OpenViking P0 all pass, and an application client authenticates, imports, reads, and retrieves through its actual endpoint.

## Configuration Updates and Upgrades

| Change | Source | How to apply |
| --- | --- | --- |
| Model endpoints, keys, embedding config | Secret / ConfigMap Template | `ovadmin workspace restart "${WORKSPACE_NAME}" --namespace vikingdb --yes --wait` |
| Workspace storage or vector backend | Workspace CR & delivery config | `workspace update` (assess data migration first) |
| VikingDB images, scheduling, observability | `vdb.yaml` | `--dry-run`, then `setup apply --module vikingdb` |
| Client endpoint | `workspace gen-conf` | Regenerate client config and verify |

### Upgrade Procedure

1. **Capture baseline:** Save config directory, `ovadmin version --output json`, `ovadmin version --cluster`, CR status, workspace list, and license state. Fix unhealthy states first.
2. **Verify backups:** Back up workspace data, external databases/HDFS, configs, credentials, and license materials. [Snapshots](../../guides/features/snapshots.md) do not back up external infrastructure.
3. **Generate candidate config in a new directory:** Run the new delivery's `ovadmin init config` in a separate folder and port your namespaces, Registry, Secrets, StorageClass, scheduling, and approved resource sizing (do not regress to the 2 CPU / 4 GiB default or mix arbitrary image tags across release sets).
4. **Preview, apply, and verify:** Run `check` and `setup apply --dry-run`, apply in the bundled upgrade order (`viking-docs/Viking升级说明.md`), and re-run CR Ready, license, `doctor`, and P0 acceptance checks.
5. **Rollback discipline:** If an upgrade fails, stop immediately and keep failure events. **Image downgrade does not guarantee data compatibility**—restore backups as required and never manually edit Operator-managed child resources.

## Troubleshooting

Collect state before making changes:

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" version --cluster
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" cluster get vikingdb
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace get "${WORKSPACE_NAME}"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" doctor
kubectl -n vikingdb get pods,pvc,jobs,svc -o wide
kubectl -n vikingdb get events --sort-by=.lastTimestamp
```

| Symptom | Inspect first | Resolution |
| --- | --- | --- |
| `ImagePullBackOff` / image check failure | Full registry prefix, delivery tags, sync status, pull Secrets | Fix config or sync missing images, then re-preview |
| Pod or PVC `Pending` | Node labels, taints, resource requests, StorageClass, RBAC | Separate scheduling vs storage via events; do not delete PVCs blindly |
| `tbase-api` / `tbase-scan` `Pending` | Node taints (`spec.tbase` does not render `tolerations`) | Set `spec.tbase.nodeSelector` to untainted nodes |
| `namespaces "viking-infra" not found` | `spec.observability.oneAgent.enabled` | Set to `false` when the observability stack is not installed |
| License not Active / `checksum mismatch` | Fingerprint match, unmodified `.vlic`, expiry, cluster network to license endpoint | Re-issue `.vlic` for this cluster's fingerprint; for online mode run `license renew <cluster> --yes` |
| VikingDB Ready but indexes stay `INIT` (`VectorDBReady=False`) | `Permission denied: user=root` in fermat `/var/log/tiger/hdfs_upload.log` | Grant `root` write permission on HDFS `/home/vikingdb_data` |
| Deployment edit rejected by webhook | Direct edit on Operator-managed resource | Edit `vdb.yaml` and run `setup apply --module vikingdb` |
| `open /tmp/openviking-operator-install.yaml: permission denied` | Stale file left by another host user | Run with `TMPDIR=<your-own-directory>` |
| Root key fails on data APIs | Key type | Use a User/Admin API Key for data operations |
| Model edits had no effect | Source template vs generated Secret | Edit template and run `workspace restart` |

When escalating to support, share delivery versions, timestamps, CR conditions, events, failing `doctor`/P0 stage, and redacted config diffs—never kubeconfig credentials, API keys, license files, raw Secrets, or signed download URLs. Note that VictoriaMetrics/Grafana monitoring stacks must be provisioned separately per your delivery plan, and offline-licensed deployments must follow their license renewal and telemetry return schedule.
