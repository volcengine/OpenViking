---
description: 使用 ovadmin 与 Operator 在自有 Kubernetes 集群中部署、验收、升级和排查企业私有化 VikingDB 与 OpenViking。
---

# 企业私有化部署

<p><VPButton text="联系我们获取部署物料" href="https://github.com/volcengine/OpenViking/blob/main/docs/repository/README_CN.md#%E5%95%86%E4%B8%9A%E7%89%88%E6%9C%AC" /></p>

使用企业私有交付包（`ovadmin` + Operator）在自有 Kubernetes 集群安装和运维 VikingDB 与 OpenViking。开源版部署见[自建服务部署](self-hosted.md)。

```text
同步镜像 → ovadmin init config & 节点打标 → 部署 VikingDB + 激活 License → 部署 OpenViking Workspace → P0 冒烟验收
```

## 前置条件与集群约束

| 项目 | 要求 |
| --- | --- |
| **OS / K8s / 工具** | Linux（默认 `x86_64`）；K8s 1.24+；Helm 3.x（不支持 Helm 4）；`kubectl` 偏差 ≤ 1 个 minor |
| **Profile 与容量** | `standalone`（演示）或 `cluster`（验收，参考起点 ≥ 3 节点 32C/256G/2T）；部署前核算 `vdb.yaml` 所有组件 `replicas × requests`（`dry-run` 不校验容量） |
| **单集群独占** | CRD、Operator 与 webhook（`vikingdb-license-guard.openviking.ai`、`managed-workload.openviking.ai`）为集群级；后者 `failurePolicy: Fail` 会校验同集群内**所有** Helm 工作负载，多套环境须分集群 |
| **外部依赖（`cluster`）** | MySQL 8.0（5.7+）、Redis 6.2.x、Kafka 3.x、ZooKeeper 3.7.2、HDFS 3.3.x（HA）、HBase 2.5.x（细则见随包 `viking-docs/基础组件配置要求.md`） |

> `OpenVikingWorkspace.spec.vectordb.dimension` 不自动覆盖 `embedding.dense.dimension`，两处须分别核对。

## 1. 获取物料并同步镜像

从[商业版本](https://github.com/volcengine/OpenViking/blob/main/docs/repository/README_CN.md#%E5%95%86%E4%B8%9A%E7%89%88%E6%9C%AC)获取交付包与试用 License（`bin/ovadmin`、`viking-docs/`、`vikinglist`）：

```bash
export VIKING_HOME=/opt/viking-deploy CONFIG_DIR=/opt/viking-deploy/conf MATERIAL_DIR=/opt/viking-deploy/materials
export IMAGE_REGISTRY='<registry.example.com/team/viking>' PATH="${VIKING_HOME}/bin:${PATH}"

ovadmin material download --listfile "${VIKING_HOME}/vikinglist" --output-dir "${MATERIAL_DIR}"
ovadmin material import-registry --repo-dir "${MATERIAL_DIR}/repo" --registry "${IMAGE_REGISTRY}"
ovadmin material check-registry --listfile "${VIKING_HOME}/vikinglist" --image-registry "${IMAGE_REGISTRY}"
```

- 无 Docker 时用 `skopeo login` + `--skopeo-bin`；不自动建仓的 Registry（如 ECR）先 `--dry-run` 预建仓。
- **Flyway 初始化镜像**不在 `vikinglist` 中，需另行同步（`apecloud/mysql:8.0.39`、`apecloud/kafka:3.8.1-debian-12-r2`、`apecloud/hbase-hmaster:v2.5.6-1.0.0`）或在 `vdb.yaml` 的 `spec.global.flywayInitImages` 指定。

## 2. 生成配置、节点打标与 HDFS 权限

```bash
ovadmin init config --dir "${CONFIG_DIR}" --profile cluster \
  --image-registry "${IMAGE_REGISTRY}" --image-pull-secret viking-registry-secret \
  --openviking-storage-class '<storage-class-name>'

# 节点打标（cluster 至少 2 个 online + 1 个 offline）
kubectl label node '<node-name>' nodeLevel=online --overwrite
kubectl label node '<offline-node-name>' nodeLevel=offline --overwrite
```

核对 `vdb.yaml` 关键项：补齐 `spec.middleware.hdfs.configMapName`；未装 `viking-infra` 时设 `spec.observability.oneAgent.enabled: false`；`spec.tbase` 不渲染 `tolerations`，带污点节点须用 `spec.tbase.nodeSelector` 规避。

授予 `fermat` 容器 `root` 对 HDFS `/home/vikingdb_data` 写权限（否则索引停在 `INIT`），并执行预检与 Secret 初始化：

```bash
hdfs dfs -setfacl -R -m user:root:rwx,default:user:root:rwx,default:user:hadoop:rwx /home/vikingdb_data
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" init secret --all-namespaces
```

## 3. 部署 VikingDB 与激活 License

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply --module vikingdb --dir "${CONFIG_DIR}" --dry-run
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply --module vikingdb --dir "${CONFIG_DIR}" --yes
```

二选一激活 License（不可混用），激活后重跑 `setup apply`：

```bash
# 离线 License（.vlic 须由当前集群 fingerprint.json 签发）
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license fingerprint --system-namespace viking-system --out fingerprint.json
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license import --system-namespace viking-system --file '<license.vlic>'

# 在线 License（一次性激活码，切勿落盘或留日志）
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license activate --system-namespace viking-system \
  --code '<activation-code>' --endpoint 'https://<license-endpoint>' --yes
```

验证 Ready 与 VikingDB P0 冒烟：

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" cluster get vikingdb
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" doctor
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest --target vdb --p0
```

## 4. 部署 OpenViking Workspace 与 P0 验收

将模型配置写入 `ov.conf.secret`（含 `embedding.dense` 与 `vlm`，见[服务端配置](../../reference/config/server.md)）并创建 Secret 后删明文：

```bash
kubectl -n vikingdb create secret generic openviking-secrets \
  --from-file=ov.conf.secret=ov.conf.secret --dry-run=client -o yaml | kubectl apply -f -
rm -f ov.conf.secret

ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply --module openviking --dir "${CONFIG_DIR}" --yes
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace create "${WORKSPACE_NAME}" \
  --namespace vikingdb --image '<runtime-image>' \
  --conf-template '<configmap-template>' --conf-secret openviking-secrets --wait
```

生成客户端配置并验收（配置合并顺序：`ConfigMap Template → Secret Template → Workspace CR`；修改须改源模板后 `workspace restart`）：

```bash
export OV_CLIENT_CONF="${CONFIG_DIR}/${WORKSPACE_NAME}.ovcli.conf"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace gen-conf "${WORKSPACE_NAME}" --output "${OV_CLIENT_CONF}"
chmod 600 "${OV_CLIENT_CONF}"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest --target openviking --p0 --openviking-conf "${OV_CLIENT_CONF}"
ov admin register-user default '<user-id>' --sudo   # 将生成的 Root Key 移到 root_api_key，User Key 填回 api_key
```

> 验收标准：节点/Pod/CR 全部 `Ready`、`check-registry` 无缺镜像、`license status` 为 `Active`、`doctor` 与 VikingDB/OpenViking 双 P0 均通过。

## 升级与常见故障排查

- **变更与升级**：模型凭据改模板后 `workspace restart`；VikingDB 变更改 `vdb.yaml` 后 `--dry-run` 再 `setup apply`；大版本升级先记录基线并备份数据与外部基础设施，在新目录 `init config` 迁入配置按随包 `Viking升级说明.md` 执行（**镜像降级不保证数据兼容**）。

| 现象 | 处理方式 |
| --- | --- |
| `ImagePullBackOff` / 镜像校验失败 | 核对前缀、交付 tag、同步结果与 pull Secret |
| `tbase-api` / `tbase-scan` `Pending` | 用 `spec.tbase.nodeSelector` 调度至无污点节点（不渲染 `tolerations`） |
| `namespaces "viking-infra" not found` | 设 `spec.observability.oneAgent.enabled: false` |
| License 非 Active / `checksum mismatch` | 按当前集群 fingerprint 重签 `.vlic`，或在线 `license renew <集群名> --yes` |
| 索引停在 `INIT`（`VectorDBReady=False`） | 查 fermat 日志并授予 `root` 对 HDFS `/home/vikingdb_data` 写权限 |
| 修改 Deployment 被 webhook 拒绝 | 改 `vdb.yaml` 走 `setup apply`，勿直接改受管工作负载 |
| `/tmp/openviking-operator-install.yaml: permission denied` | 指定 `TMPDIR=<自有目录>` 重新执行 |
| Root Key 读数据失败 / 模型修改未生效 | 改用 User/Admin Key；改模板后执行 `workspace restart` |

## 相关文档

- [自建服务部署](self-hosted.md) · [升级与迁移指南](upgrade.md) · [备份与恢复运维手册](../storage/backup-and-restore.md)
