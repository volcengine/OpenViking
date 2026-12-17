---
description: Deploy, validate, upgrade, and troubleshoot enterprise private VikingDB and OpenViking on Kubernetes using ovadmin and Operators.
---

# Enterprise Private Deployment

<p><VPButton text="Contact us for deployment packages" href="https://github.com/volcengine/openviking/#commercial-editions" /></p>

Deploy and operate private-delivery VikingDB and OpenViking on Kubernetes with `ovadmin` and Operators. For open-source self-hosting, see [Self-Hosted Deployment](self-hosted.md).

```text
Sync images → ovadmin init config & label nodes → Deploy VikingDB + License → Deploy OpenViking Workspace → P0 smoke tests
```

## Prerequisites and Cluster Constraints

| Area | Requirement |
| --- | --- |
| **OS / K8s / CLI** | Linux (`x86_64` default); K8s 1.24+; Helm 3.x (Helm 4 unsupported); `kubectl` within 1 minor version |
| **Profile & sizing** | `standalone` (demo) or `cluster` (acceptance; reference baseline ≥ 3 nodes 32C/256G/2T); verify sum of `vdb.yaml` `replicas × requests` (`dry-run` does not check capacity) |
| **Dedicated cluster** | CRDs, Operators, and webhooks (`vikingdb-license-guard.openviking.ai`, `managed-workload.openviking.ai` with `failurePolicy: Fail` on **all** Helm workloads) are cluster-scoped — dedicate one cluster per environment |
| **External infra (`cluster`)** | MySQL 8.0 (5.7+), Redis 6.2.x, Kafka 3.x, ZooKeeper 3.7.2, HDFS 3.3.x (HA), HBase 2.5.x (see packaged `viking-docs`) |

> `OpenVikingWorkspace.spec.vectordb.dimension` does not update `embedding.dense.dimension`; verify both separately.

## 1. Sync Images

Request the package and trial license via [commercial editions](https://github.com/volcengine/openviking/#commercial-editions) and verify `bin/ovadmin`, `viking-docs/`, and `vikinglist`:

```bash
export VIKING_HOME=/opt/viking-deploy CONFIG_DIR=/opt/viking-deploy/conf MATERIAL_DIR=/opt/viking-deploy/materials
export IMAGE_REGISTRY='<registry.example.com/team/viking>' PATH="${VIKING_HOME}/bin:${PATH}"

ovadmin material download --listfile "${VIKING_HOME}/vikinglist" --output-dir "${MATERIAL_DIR}"
ovadmin material import-registry --repo-dir "${MATERIAL_DIR}/repo" --registry "${IMAGE_REGISTRY}"
ovadmin material check-registry --listfile "${VIKING_HOME}/vikinglist" --image-registry "${IMAGE_REGISTRY}"
```

- Without Docker, use `skopeo login` + `--skopeo-bin`; on registries without auto-repo creation (e.g. ECR), preview with `--dry-run` first.
- **Flyway init images** are not in `vikinglist`; sync `apecloud/mysql:8.0.39`, `apecloud/kafka:3.8.1-debian-12-r2`, and `apecloud/hbase-hmaster:v2.5.6-1.0.0` (or override `spec.global.flywayInitImages` in `vdb.yaml`).

## 2. Generate Config, Label Nodes, and Set HDFS Permissions

```bash
ovadmin init config --dir "${CONFIG_DIR}" --profile cluster \
  --image-registry "${IMAGE_REGISTRY}" --image-pull-secret viking-registry-secret \
  --openviking-storage-class '<storage-class-name>'

# Label nodes (cluster needs ≥ 2 online + 1 offline)
kubectl label node '<node-name>' nodeLevel=online --overwrite
kubectl label node '<offline-node-name>' nodeLevel=offline --overwrite
```

Review `vdb.yaml`: set `spec.middleware.hdfs.configMapName`; set `spec.observability.oneAgent.enabled: false` if `viking-infra` is absent; use `spec.tbase.nodeSelector` to avoid tainted nodes (`spec.tbase` does not render `tolerations`).

Grant `root` write access on HDFS `/home/vikingdb_data` for `fermat` (otherwise indexes stall in `INIT`), then run preflight and Secret setup:

```bash
hdfs dfs -setfacl -R -m user:root:rwx,default:user:root:rwx,default:user:hadoop:rwx /home/vikingdb_data
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" init secret --all-namespaces
```

## 3. Deploy VikingDB and Activate License

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply --module vikingdb --dir "${CONFIG_DIR}" --dry-run
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply --module vikingdb --dir "${CONFIG_DIR}" --yes
```

Activate either offline or online license (never mix), then rerun `setup apply`:

```bash
# Offline license (.vlic signed for this cluster's fingerprint.json)
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license fingerprint --system-namespace viking-system --out fingerprint.json
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license import --system-namespace viking-system --file '<license.vlic>'

# Online license (one-time code; never write to files or logs)
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license activate --system-namespace viking-system \
  --code '<activation-code>' --endpoint 'https://<license-endpoint>' --yes
```

Verify readiness and VikingDB P0 smoke tests:

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" cluster get vikingdb
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" doctor
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest --target vdb --p0
```

## 4. Deploy OpenViking Workspace and Run P0 Acceptance

Put `embedding.dense` and `vlm` into `ov.conf.secret` (see [Server Configuration](../../reference/config/server.md)), load into Kubernetes Secret, and delete the plaintext file:

```bash
kubectl -n vikingdb create secret generic openviking-secrets \
  --from-file=ov.conf.secret=ov.conf.secret --dry-run=client -o yaml | kubectl apply -f -
rm -f ov.conf.secret

ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply --module openviking --dir "${CONFIG_DIR}" --yes
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace create "${WORKSPACE_NAME}" \
  --namespace vikingdb --image '<runtime-image>' \
  --conf-template '<configmap-template>' --conf-secret openviking-secrets --wait
```

Generate client config and verify (merge order: `ConfigMap Template → Secret Template → Workspace CR`; edit source templates then `workspace restart`):

```bash
export OV_CLIENT_CONF="${CONFIG_DIR}/${WORKSPACE_NAME}.ovcli.conf"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace gen-conf "${WORKSPACE_NAME}" --output "${OV_CLIENT_CONF}"
chmod 600 "${OV_CLIENT_CONF}"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest --target openviking --p0 --openviking-conf "${OV_CLIENT_CONF}"
ov admin register-user default '<user-id>' --sudo   # Move Root key to root_api_key; store User key in api_key
```

> Acceptance gate: all nodes/Pods/CRs `Ready`, `check-registry` clean, `license status` `Active`, and `doctor` + both P0 smoke tests pass.

## Upgrades and Troubleshooting

- **Updates & upgrades**: update templates then `workspace restart`; update `vdb.yaml` then `--dry-run` + `setup apply`; for version upgrades, capture baselines and back up data + external infra, generate candidate configs in a new dir, and follow the packaged upgrade notes (**image downgrades are not guaranteed data-compatible**).

| Symptom | Resolution |
| --- | --- |
| `ImagePullBackOff` / registry check fails | Verify image prefix, delivery tag, sync status, and pull Secret |
| `tbase-api` / `tbase-scan` `Pending` | Target untainted nodes with `spec.tbase.nodeSelector` (`tolerations` not rendered) |
| `namespaces "viking-infra" not found` | Set `spec.observability.oneAgent.enabled: false` |
| License not Active / `checksum mismatch` | Re-sign `.vlic` with current fingerprint, or run `license renew <cluster> --yes` |
| Index stuck in `INIT` (`VectorDBReady=False`) | Check fermat logs; grant `root` write access to HDFS `/home/vikingdb_data` |
| Webhook rejects manual Deployment edit | Edit `vdb.yaml` and run `setup apply` instead of mutating managed workloads |
| `/tmp/openviking-operator-install.yaml: permission denied` | Re-run with `TMPDIR=<private-dir>` |
| Root key data failure / model edit ignored | Use a User/Admin key; run `workspace restart` after editing templates |

## Related Documentation

- [Self-Hosted Deployment](self-hosted.md) · [Upgrade Guide](upgrade.md) · [Backup & Restore Runbook](../storage/backup-and-restore.md)
