---
description: 使用 ovadmin 与 Operator 在自有 Kubernetes 集群中部署、验收、升级和排查企业私有化 VikingDB 与 OpenViking。
---

# 企业私有化部署

<p><VPButton text="联系我们获取部署物料" href="https://github.com/volcengine/OpenViking/blob/main/docs/repository/README_CN.md#%E5%95%86%E4%B8%9A%E7%89%88%E6%9C%AC" /></p>

使用企业私有交付包（`ovadmin` + Operator）在自有 Kubernetes 集群中安装和运维 VikingDB 与 OpenViking。开源版 Python、Docker 或 Helm 部署请见[自建服务部署](self-hosted.md)。

## 前置条件与环境要求

### 版本与集群规划

部署前核对环境条件，并以交付包的兼容矩阵为准：

| 项目 | 要求 | 核对要点 |
| --- | --- | --- |
| OS / CPU | Linux，默认 `x86_64` | `arm64` 需配套镜像与二进制 |
| Kubernetes | 1.24+ | 实际版本、CRD、CNI、CSI 与 RBAC |
| Helm / kubectl | Helm 3.x（不支持 Helm 4）；`kubectl` 与集群相差不超过 1 个次版本号（minor） | 部署机本地工具版本 |
| Profile | `standalone` 用于演示/复现；`cluster` 用于集群验收 | 核对副本数、调度和故障恢复 |
| 交付组合 | `ovadmin`、VikingDB、OpenViking runtime、Operator 属于同一交付组合 | 记录 `ovadmin version --output json`；包版本号 ≠ runtime 版本号 |

随包 `cluster` 规划参考为至少 3 台节点（每台 32 核、256 GiB 内存、2 TiB 本地盘），仅作为评估或 POC 起点，既非开源 OpenViking 的最低要求，也不构成容量承诺。`cluster` 默认资源按大规格节点生成（例如 `viking` 默认 2 副本 × 16 CPU / 128 GiB），部署前须将 `vdb.yaml` 中所有组件的 `replicas × requests` 汇总并与节点池可分配容量对比——`setup apply --dry-run` 不校验集群容量。OpenViking workspace 默认 requests/limits 均为 2 CPU / 4 GiB。

### 集群独占与外部依赖

- **单集群独占：** CRD 为集群级资源，VikingDB Operator 监听所有 namespace，License 校验 webhook 名称固定为 `vikingdb-license-guard.openviking.ai`，License 资源固定位于 `viking-system`。多套环境必须使用独立集群。
- **共享集群影响：** `managed-workload.openviking.ai` 会校验集群内**所有**带 `app.kubernetes.io/managed-by=Helm` 标签的 Deployment、StatefulSet、Job 的更新与删除（`failurePolicy: Fail`）。VikingDB Operator 不可用时，集群内其他 Helm 应用的升级与删除也会被拒绝。
- **外部基础组件（`cluster` profile）：**

| 组件 | 随包推荐版本 | 最低版本 / 条件 |
| --- | --- | --- |
| MySQL | 8.0 | 5.7+ |
| Redis | 6.2.x | — |
| Kafka | 3.x | 3.0+ |
| ZooKeeper | 3.7.2 | — |
| HDFS | 3.3.x | 高可用形态 |
| HBase | 2.5.x | 依赖 HDFS 与 ZooKeeper |

连通后按随包《基础组件配置要求》（`viking-docs/基础组件配置要求.md`）核对库、Topic、权限与初始化。注意 `OpenVikingWorkspace.spec.vectordb.dimension` 只覆盖模板存储维度，不会同步修改 `embedding.dense.dimension`，两处需分别核对。

## 1. 获取物料并同步镜像

在 [README 商业版本](https://github.com/volcengine/OpenViking/blob/main/docs/repository/README_CN.md#%E5%95%86%E4%B8%9A%E7%89%88%E6%9C%AC)登记邮箱获取交付包与试用 License。解压后核对 `bin/ovadmin`、`viking-docs/` 与 `vikinglist`。镜像已就绪时跳过本节。

```bash
export VIKING_HOME=/opt/viking-deploy
export CONFIG_DIR=/opt/viking-deploy/conf
export MATERIAL_DIR=/opt/viking-deploy/materials
export IMAGE_REGISTRY='<registry.example.com/team/viking>'
export PATH="${VIKING_HOME}/bin:${PATH}"

ovadmin version --output json

# 下载离线镜像包到 ${MATERIAL_DIR}/repo
ovadmin material download --listfile "${VIKING_HOME}/vikinglist" \
  --output-dir "${MATERIAL_DIR}"

# 先登录 Registry（docker login 或 skopeo login），再导入并核验
ovadmin material import-registry --repo-dir "${MATERIAL_DIR}/repo" \
  --registry "${IMAGE_REGISTRY}"
ovadmin material check-registry --listfile "${VIKING_HOME}/vikinglist" \
  --image-registry "${IMAGE_REGISTRY}"
```

同步注意事项：

- `vikinglist` 中签名链接会过期（遇 `HTTP 403` 请重新索取）。离线环境可在联网机器下载后拷贝 `repo` 目录。无 Docker daemon 时使用 `skopeo login` + `--skopeo-bin "$(command -v skopeo)"`；勿对 `.tar.gz` 直接使用 `--crane-bin`（需先 `gunzip` 或改用 `skopeo`）。
- 不会自动建仓库的 Registry（如 Amazon ECR）需先用 `import-registry --dry-run` 列出目标镜像并预先建仓。重复执行会自动跳过已导入 tag。
- **Flyway 初始化镜像**为 Docker Hub 公开镜像，不在 `vikinglist` 中。执行 `setup apply --dry-run` 前需自行同步（或在 `vdb.yaml` 的 `spec.global.flywayInitImages` 指定自备镜像）：

```bash
crane copy docker.io/apecloud/mysql:8.0.39 "${IMAGE_REGISTRY}/infra/apecloud/mysql:8.0.39"
crane copy docker.io/apecloud/kafka:3.8.1-debian-12-r2 "${IMAGE_REGISTRY}/infra/apecloud/kafka:3.8.1-debian-12-r2"
crane copy docker.io/apecloud/hbase-hmaster:v2.5.6-1.0.0 "${IMAGE_REGISTRY}/infra/apecloud/hbase-hmaster:v2.5.6-1.0.0"
```

## 2. 生成并编辑配置

```bash
ovadmin init config \
  --dir "${CONFIG_DIR}" \
  --profile cluster \
  --image-registry "${IMAGE_REGISTRY}" \
  --image-pull-secret viking-registry-secret \
  --openviking-storage-class '<storage-class-name>'
```

| 文件或对象 | 职责 |
| --- | --- |
| `ovadmin.conf` | 集群访问、配置目录、OpenViking 镜像、workspace 资源与存储 |
| `vdb.yaml` | VikingDB 镜像、外部依赖、调度、存储与观测配置 |
| ConfigMap / Secret Template | OpenViking 基础配置与敏感模型凭据（`ov.conf.secret`） |
| `OpenVikingWorkspace` | Workspace CR（`spec.vectordb` / `spec.storage` 覆盖值） |
| 生成的 `*.ovcli.conf` | 客户端入口与 Root API Key（按凭据保管） |

Operator 镜像名必须严格遵循交付清单（`vikingdb_operator`、`openviking_operator`，带下划线）并使用交付组合 tag。为节点打调度标签（`cluster` 至少 2 个 `online` + 1 个 `offline` 节点；`standalone` 仅用 `online`）：

```bash
kubectl label node '<node-name>' nodeLevel=online --overwrite
kubectl label node '<offline-node-name>' nodeLevel=offline --overwrite
kubectl get nodes -L nodeLevel
```

按实际环境补充或修改 `vdb.yaml` 中的关键字段：

| 字段 | 处理方式 |
| --- | --- |
| `spec.middleware.hdfs.configMapName` | 手工补齐（如 `hdfs: {configMapName: hadoop-config}`），否则 dry-run 不会校验 HDFS ConfigMap |
| `spec.observability.oneAgent.enabled` | 未部署配套 `viking-infra` 观测栈时设为 `false` |
| 各组件 `replicas` 与 `resources` | 按节点池实际可分配容量调整 |
| `spec.tbase` 调度 | 本版 Operator 不渲染 `spec.tbase` 下的 `tolerations`，专用节点带污点时用 `spec.tbase.nodeSelector` 调度至无污点节点 |

**HDFS 目录权限：** `fermat` 以容器 `root` 身份写入且不设 `HADOOP_USER_NAME`，而 Flyway 默认以 `hadoop` 创建 `/home/vikingdb_data`（`755`）。须授予 `root` 写权限，否则索引会一直停在 `INIT`：

```bash
hdfs dfs -setfacl -R -m user:root:rwx,default:user:root:rwx,default:user:hadoop:rwx /home/vikingdb_data
# 若未启用 HDFS ACL，可改用：
# hdfs dfs -chown -R root /home/vikingdb_data
```

执行配置预检并在相关 namespace 初始化拉取 Secret：

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" init secret --all-namespaces
```

## 3. 部署 VikingDB 与激活 License

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply \
  --module vikingdb --dir "${CONFIG_DIR}" --dry-run

ovadmin -c "${CONFIG_DIR}/ovadmin.conf" setup apply \
  --module vikingdb --dir "${CONFIG_DIR}" --yes
```

启用 License 时，首次 apply 会创建 `VikingDbCluster`，并可能因等待 License 进入 Active 状态而退出。待 Operator 完成首次状态同步后，按离线或在线方式二选一激活 License（不可混用），再以相同配置重跑 `setup apply`：

```bash
# 方式 A：离线 License（.vlic 必须由当前集群 fingerprint.json 签发）
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license fingerprint \
  --system-namespace viking-system --out fingerprint.json
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license import \
  --system-namespace viking-system --file '<license.vlic>'
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license status

# 方式 B：在线 License（一次性激活码，切勿写入文件或日志）
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license activate \
  --system-namespace viking-system \
  --code '<activation-code>' \
  --endpoint 'https://<license-endpoint>' \
  --yes
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" license status vikingdb
```

等待 License 激活期间，CR 的 `reason` 字段固定显示为 `provide offline .vlic via import secret`（在线 License 同样如此）。在线激活后，Operator 通过 `viking-system/viking-license-renewal` 自动处理续期与遥测。

确认 VikingDB 已就绪（Ready）并通过 P0 冒烟测试（会写入测试对象）：

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" cluster get vikingdb
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" doctor
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest --target vdb --p0
```

## 4. 部署 OpenViking 与 Workspace

仅交付 VikingDB 时跳过本节。先编写 `ov.conf.secret`（模型核对要点见[自建服务部署](self-hosted.md)），导入 Kubernetes Secret 后删除本地明文文件：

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

安装 OpenViking Operator 并创建 workspace：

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

配置合并顺序为：ConfigMap Template → Secret Template → Workspace CR `spec.vectordb` / `spec.storage` 覆盖，最终通过 `<workspace-name>-ov-conf` 挂载至 `/app/ov.conf`。修改配置只能改源模板或 CR，勿直接改生成的 Secret 或 Pod 内文件。

## 5. 连接并执行 P0 验收

```bash
export OV_CLIENT_CONF="${CONFIG_DIR}/${WORKSPACE_NAME}.ovcli.conf"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace gen-conf "${WORKSPACE_NAME}" \
  --output "${OV_CLIENT_CONF}"
chmod 600 "${OV_CLIENT_CONF}"

ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check smoketest \
  --target openviking --p0 --openviking-conf "${OV_CLIENT_CONF}"
```

集群内访问可用 `--endpoint-type service`，集群外需通过 `--endpoint '<url>'` 指定已配置好的 Ingress/LB 地址（`gen-conf` 不创建 Ingress 或 TLS）。生成文件的 `api_key` 为 Root API Key；先复制一份到 `root_api_key` 供 `ov --sudo` 使用，再注册业务用户并将返回的 User Key 写回 `api_key`：

```bash
ov admin register-user default '<user-id>' --sudo
```

### 验收标准

全部满足后方可视为部署完成：
- 所有节点 `Ready`，无业务 Pod 处于 `Pending`、`ImagePullBackOff` 或持续重启。
- `check-registry` 无缺失镜像，运行版本与交付清单一致。
- `VikingDbCluster`（及 `OpenVikingWorkspace`）当前版本（generation）均处于 Ready 状态。
- 启用 License 时，`license status vikingdb` 为 `Active`，业务 namespace 存在 `viking-license-verdict` Secret。
- `doctor`、VikingDB P0 与 OpenViking P0 均通过，业务客户端可通过实际入口完成鉴权、导入、读取与检索。

## 配置更新与升级

| 变更内容 | 修改位置 | 生效方式 |
| --- | --- | --- |
| 模型地址、密钥、Embedding 配置 | Secret / ConfigMap Template | `ovadmin workspace restart "${WORKSPACE_NAME}" --namespace vikingdb --yes --wait` |
| Workspace 存储或向量后端 | Workspace CR 与交付配置 | `workspace update`（先评估数据迁移） |
| VikingDB 镜像、调度、观测 | `vdb.yaml` | `--dry-run` 后执行 `setup apply --module vikingdb` |
| 客户端入口 | `workspace gen-conf` | 重新生成客户端配置并验证 |

### 升级步骤

1. **记录基线：** 保存配置目录、`ovadmin version --output json`、`ovadmin version --cluster`、CR 状态、workspace 清单与 License 状态，先修复异常项。
2. **确认备份与恢复：** 备份 workspace 数据、外部数据库/HDFS、配置、密钥与 License 文件。[快照](../../guides/features/snapshots.md)不能代替外部基础设施备份。
3. **在新目录生成候选配置：** 用新版 `ovadmin init config` 生成到新目录，迁入 namespace、Registry、Secret、StorageClass、调度与已验收的资源规格（勿退回 2 CPU / 4 GiB 默认值，也勿跨交付组合混搭镜像）。
4. **预览、执行与验收：** 执行 `check` 与 `setup apply --dry-run`，按随包 `viking-docs/Viking升级说明.md` 顺序升级，完成后重复 CR Ready、License、`doctor` 与 P0 验收。
5. **回滚原则：** 升级失败立即中止并保留故障现场与集群事件。**镜像降级不保证数据兼容**，必要时结合数据备份恢复，切勿绕开 Operator 手动修改受管子资源。

## 常见故障排查

修复前先收集状态：

```bash
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" version --cluster
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" check
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" cluster get vikingdb
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" workspace get "${WORKSPACE_NAME}"
ovadmin -c "${CONFIG_DIR}/ovadmin.conf" doctor
kubectl -n vikingdb get pods,pvc,jobs,svc -o wide
kubectl -n vikingdb get events --sort-by=.lastTimestamp
```

| 现象 | 优先检查 | 处理方式 |
| --- | --- | --- |
| `ImagePullBackOff` / 镜像校验失败 | 完整前缀、交付 tag、同步结果、pull Secret | 修正配置或补齐镜像后重新预览 |
| Pod 或 PVC `Pending` | 节点标签、污点、资源 requests、StorageClass、RBAC | 根据事件区分调度与存储问题，勿盲目删 PVC |
| `tbase-api` / `tbase-scan` `Pending` | 节点污点（`spec.tbase` 不渲染 `tolerations`） | 用 `spec.tbase.nodeSelector` 调度至无污点节点 |
| `namespaces "viking-infra" not found` | `spec.observability.oneAgent.enabled` | 未安装配套观测栈时设为 `false` |
| License 非 Active / `checksum mismatch` | fingerprint 一致性、`.vlic` 未改动、有效期、集群到 License 服务端的网络 | 用本集群 fingerprint 重新签发 `.vlic`；在线模式可执行 `license renew <集群名> --yes` |
| VikingDB Ready 但索引停在 `INIT`（`VectorDBReady=False`） | fermat `/var/log/tiger/hdfs_upload.log` 中 `Permission denied: user=root` | 给 `root` 授予 HDFS `/home/vikingdb_data` 写权限 |
| 修改 Deployment 被 webhook 拒绝 | 是否直接编辑了受管工作负载 | 改 `vdb.yaml` 并执行 `setup apply --module vikingdb` |
| `open /tmp/openviking-operator-install.yaml: permission denied` | 宿主机 `/tmp` 残留其他用户的同名文件 | 指定 `TMPDIR=<自有目录>` 重新执行 |
| Root Key 数据访问失败 | 密钥类型 | 改用 User/Admin Key |
| 修改模型配置未生效 | 是否改在源模板并重启 | 修改模板后执行 `workspace restart` |

向支持人员反馈时，提供交付版本、时间点、CR 条件、事件、`doctor`/P0 失败阶段及脱敏配置差异，切勿附带 kubeconfig 凭据、API Key、License 文件、原始 Secret 或带签名下载链接。VictoriaMetrics / Grafana 监控栈需按交付方案单独准备，离线 License 环境需按策略安排续期与遥测回传。
